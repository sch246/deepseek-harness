/** Web opening aggregation over one observation and a shared transforming buffer. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { HistoryController } from '../history/controller.ts'
import { addressId, rejectNotFound } from '../history.ts'
import { EventListener, ListenerBuffer } from '../history/listener.ts'
import { history, projections, resolveHistoryRequest, validateObservationAddress } from '../history/controller.ts'
import type {
  SessionAssistantStreamFrame,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionProjectionBaseline,
} from '../types.ts'

/** Default fallback disk-tail polling interval (ms) while a retiring Host generation owns a session. */
export const DEFAULT_CROSS_GEN_TAIL_POLL_MS = 300

const MAX_HANDOFF_CATCHUP_RETRIES = 6

/** Live cross-generation follow frame streamed directly from a retiring owner Host generation. */
export type CrossGenFollowFrame =
  | { readonly type: 'events'; readonly events: readonly SessionEvent[] }
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }
  | { readonly type: 'handoff'; readonly finalCursor: number }

/** Bridge that tails live and durable Session updates while a retiring generation owns the writer lock. */
export interface WebCrossGenBridge {
  readonly isDrainingCrossGenRunning: (sessionId: SessionId) => boolean
  readonly onDrainingCrossGenRunningChange: (listener: (sessionId: SessionId, running: boolean) => void) => () => void
  readonly publishExternalProjections?: (sessionId: SessionId, baseline: SessionProjectionBaseline) => void
  readonly openOwnerFollow?: (
    sessionId: SessionId,
    afterSeq: number,
    assistantStream: boolean,
    signal: AbortSignal,
  ) => AsyncIterable<CrossGenFollowFrame>
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  const code = remoteErrorOf(error)?.code
  return code === 'gateway/cancelled'
}

/** Combines opening data and consumes transformed listener output from one queue. */
export class WebController {

  /**
   * @param ctx - Host context carrying Session queries and identity projections.
   * @param historyController - passive reading and listener construction.
   * @param promote - background activation requested before an opening snapshot is delivered.
   * @param crossGen - optional cross-generation bridge for sessions still running on a draining generation.
   * @param crossGenTailPollMs - validated fallback disk-tail poll interval in milliseconds.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: HistoryController,
    private readonly promote: (observation: SessionObservation) => void,
    private readonly crossGen?: WebCrossGenBridge,
    private readonly crossGenTailPollMs: number = DEFAULT_CROSS_GEN_TAIL_POLL_MS,
  ) {}

  /**
   * Open a history snapshot and follow uncovered history and assistant notifications.
   * @param request - Session identity, page budget, assistant output and optional activation (default false).
   * @param signal - cancellation for opening and streaming.
   * @returns an opening snapshot followed by uncovered queued increments.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    const sessionId = addressId(request.address)
    const spec = resolveHistoryRequest(request)
    using queue = new ListenerBuffer<SessionFollowFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined
    const externalAssistantInput = request.assistantStream === true
      ? queue.createInput<SessionAssistantStreamFrame>(frame => [{ type: 'assistant-stream', frame }])
      : undefined
    const drainingOwnedAtStart = this.crossGen?.isDrainingCrossGenRunning(sessionId) === true
    let ownerObservedDuringOpening = drainingOwnedAtStart
    const stopOpeningWatch = !drainingOwnedAtStart
      ? this.crossGen?.onDrainingCrossGenRunningChange((changedId, running) => {
        if (changedId === sessionId && running) ownerObservedDuringOpening = true
      })
      : undefined
    // While a retiring Host generation actively owns this session's writer lock,
    // read the exact physical committed log without appending synthetic
    // `interruptedTurnClosers`, so opening history, projections, and cursor align
    // with the real committed sequence and never skip subsequent events.
    const openObservation = async (includeInterruptedClosers: boolean): Promise<SessionObservation> =>
      await this.historyController.usingObservation(
        {
          sessionId,
          projection: true,
          ...(includeInterruptedClosers ? {} : { includeInterruptedClosers: false }),
        },
        signal,
      )
        .catch((error: unknown) => {
          if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
          throw error
        })
    let observation: SessionObservation
    try {
      observation = await openObservation(!drainingOwnedAtStart)
      const ownerArrivedDuringOpening = !drainingOwnedAtStart
        && (ownerObservedDuringOpening || this.crossGen?.isDrainingCrossGenRunning(sessionId) === true)
      if (ownerArrivedDuringOpening && !signal.aborted) {
        // Owner sync landed while we were reading the cold log with synthetic
        // interruptedTurnClosers; discard that synthetic snapshot and re-read
        // the exact physical committed prefix so cursor never jumps ahead of real events.
        observation[Symbol.dispose]()
        observation = await openObservation(false)
      }
    } finally {
      stopOpeningWatch?.()
    }
    let opening: SessionFollowFrame
    let observationDisposed = false
    try {
      validateObservationAddress(request.address, observation)
      opening = {
        type: 'snapshot',
        header: { ...observation.header },
        projections: projections(observation),
        ...history(observation, spec),
      }
      listener.setCursor(opening.cursor)
      if (assistantListener !== undefined) {
        const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
        opening = { ...opening, assistantStream }
        assistantListener.setOrdinalCut(ordinal)
      }
      const stillDrainingOwned = ownerObservedDuringOpening
        || this.crossGen?.isDrainingCrossGenRunning(sessionId) === true
      // Increments come from the queue, so the opening ends this lease in every branch;
      // activation continues on its own retained lease. Promotion starts before the opening is
      // delivered, so a consumer that stops after the snapshot still gets the activation it asked for.
      // While a retiring Host generation owns the active turn/lock, defer promotion so this active
      // generation does not collide with `session.lock` or emit spurious `session/writer-held` errors.
      if (!stillDrainingOwned && request.activate === true && !signal.aborted
        && observation.header.origin !== 'subagent' && observation.source === 'prepared') {
        const promotion = observation.retain()
        observation[Symbol.dispose]()
        observationDisposed = true
        try {
          this.promote(promotion)
        } catch (error: unknown) {
          promotion[Symbol.dispose]()
          throw error
        }
      } else {
        observation[Symbol.dispose]()
        observationDisposed = true
      }
    } finally {
      if (!observationDisposed) observation[Symbol.dispose]()
    }
    const stopCrossGenTail = this.attachCrossGenTailer(
      sessionId,
      opening.cursor,
      listener,
      externalAssistantInput,
      request.assistantStream === true,
      signal,
    )
    queue.own(stopCrossGenTail)
    yield opening
    yield* queue.items()
  }

  /**
   * Follow live committed events and assistant stream updates directly from the
   * owning retiring generation when available, falling back to physical-prefix
   * disk reads (without `interruptedTurnClosers`) and bounded handoff retries
   * until the exact final committed cursor is reached.
   */
  private attachCrossGenTailer(
    sessionId: SessionId,
    initialCursor: number,
    listener: EventListener,
    externalAssistantInput: { append(frame: SessionAssistantStreamFrame): void } | undefined,
    includeAssistantStream: boolean,
    signal: AbortSignal,
  ): () => void {
    const bridge = this.crossGen
    if (bridge === undefined) return () => {}
    let closed = false
    let emittedCursor = initialCursor
    let lastProjectionSeq = initialCursor
    let timer: ReturnType<typeof setTimeout> | undefined
    let polling = false
    let pollQueued = false
    let ownerStreamActive = false
    let ownerStreamAbort: AbortController | undefined
    let handoffPending = false
    let handoffEpoch = 0
    let handoffTargetCursor: number | undefined
    let handoffRetries = 0

    const clearTimer = (): void => {
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
    }

    const stopOwnerStream = (): void => {
      ownerStreamActive = false
      if (ownerStreamAbort !== undefined) {
        ownerStreamAbort.abort()
        ownerStreamAbort = undefined
      }
    }

    const pushCommittedSlice = (events: readonly SessionEvent[]): void => {
      if (closed || signal.aborted || this.ctx.sessions.get(sessionId) !== undefined) return
      const uncovered = events.filter(event => event.seq > emittedCursor)
      if (uncovered.length === 0) return
      listener.pushExternalEvents(uncovered)
      const last = uncovered.at(-1)
      if (last !== undefined && last.seq > emittedCursor) {
        emittedCursor = last.seq
      }
    }

    const schedulePoll = (delayMs: number): void => {
      if (closed || signal.aborted) return
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void runPoll()
      }, delayMs)
      timer.unref?.()
    }

    const scheduleNext = (): void => {
      if (closed || signal.aborted) return
      if (this.ctx.sessions.get(sessionId) !== undefined) return
      if (handoffPending) {
        if (handoffTargetCursor !== undefined && emittedCursor >= handoffTargetCursor) {
          handoffPending = false
          handoffRetries = 0
          return
        }
        if (handoffRetries < MAX_HANDOFF_CATCHUP_RETRIES) {
          schedulePoll(Math.min(this.crossGenTailPollMs, 200))
        }
        return
      }
      if (!bridge.isDrainingCrossGenRunning(sessionId)) return
      if (ownerStreamActive) return
      schedulePoll(this.crossGenTailPollMs)
    }

    const runPoll = async (): Promise<void> => {
      if (closed || signal.aborted) return
      if (polling) {
        pollQueued = true
        return
      }
      polling = true
      const startHandoffEpoch = handoffEpoch
      let readSucceeded = false
      try {
        // Once the Session attaches locally in this generation, local EventListener
        // owns all live notifications directly.
        if (this.ctx.sessions.get(sessionId) !== undefined) {
          handoffPending = false
          stopOwnerStream()
          return
        }
        await this.historyController.usingObservation(
          { sessionId, projection: true, includeInterruptedClosers: false },
          signal,
          (obs) => {
            if (closed || signal.aborted || this.ctx.sessions.get(sessionId) !== undefined) return
            if (obs.cursor > emittedCursor) {
              const uncovered = obs.events.slice(emittedCursor + 1, obs.cursor + 1)
              pushCommittedSlice(uncovered)
            }
            if (obs.projections !== undefined && obs.projections.asOfSeq > lastProjectionSeq) {
              lastProjectionSeq = obs.projections.asOfSeq
              bridge.publishExternalProjections?.(sessionId, projections(obs))
            }
          },
        )
        readSucceeded = true
      } catch (error: unknown) {
        if (closed || signal.aborted || isAbortLikeError(error)) return
        if (handoffPending) {
          handoffRetries += 1
          this.ctx.logger.warn(
            `session-controller: cross-gen handoff catch-up failed for "${sessionId}" (attempt ${String(handoffRetries)}/${String(MAX_HANDOFF_CATCHUP_RETRIES)}): ${error instanceof Error ? error.message : String(error)}`,
          )
        } else {
          this.ctx.logger.warn(
            `session-controller: cross-gen disk tail failed for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } finally {
        polling = false
        // Only a poll that started AFTER the latest handoff signal may satisfy
        // `handoffPending`; an older in-flight poll can see a pre-handoff cut.
        if (readSucceeded && handoffPending && startHandoffEpoch === handoffEpoch) {
          if (handoffTargetCursor === undefined || emittedCursor >= handoffTargetCursor) {
            handoffPending = false
            handoffRetries = 0
          } else {
            handoffRetries += 1
          }
        }
        if (!closed && !signal.aborted) {
          if (pollQueued) {
            pollQueued = false
            void runPoll()
          } else {
            scheduleNext()
          }
        }
      }
    }

    const startOwnerStream = (): void => {
      if (closed || signal.aborted || ownerStreamActive) return
      if (bridge.openOwnerFollow === undefined) {
        scheduleNext()
        return
      }
      if (this.ctx.sessions.get(sessionId) !== undefined) return
      ownerStreamActive = true
      const localAbort = new AbortController()
      ownerStreamAbort = localAbort
      const combinedSignal = AbortSignal.any([signal, localAbort.signal])
      void (async () => {
        try {
          for await (const frame of bridge.openOwnerFollow!(
            sessionId,
            emittedCursor,
            includeAssistantStream,
            combinedSignal,
          )) {
            if (closed || combinedSignal.aborted || this.ctx.sessions.get(sessionId) !== undefined) break
            if (frame.type === 'events') {
              pushCommittedSlice(frame.events)
              // Refresh projections from disk asynchronously when new events arrive.
              if (!polling) void runPoll()
            } else if (frame.type === 'assistant-stream') {
              externalAssistantInput?.append(frame.frame)
            } else if (frame.type === 'handoff') {
              handoffPending = true
              handoffEpoch += 1
              handoffRetries = 0
              handoffTargetCursor = handoffTargetCursor === undefined
                ? frame.finalCursor
                : Math.max(handoffTargetCursor, frame.finalCursor)
              break
            }
          }
        } catch (error: unknown) {
          if (!closed && !combinedSignal.aborted && !isAbortLikeError(error)) {
            this.ctx.logger.warn(
              `session-controller: cross-gen owner follow stream ended for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        } finally {
          if (ownerStreamAbort === localAbort) {
            ownerStreamAbort = undefined
            ownerStreamActive = false
          }
          if (!closed && !signal.aborted) {
            if (handoffPending) {
              clearTimer()
              void runPoll()
            } else if (bridge.isDrainingCrossGenRunning(sessionId)) {
              scheduleNext()
            }
          }
        }
      })()
    }

    const unsubscribe = bridge.onDrainingCrossGenRunningChange((changedId, running) => {
      if (closed || changedId !== sessionId) return
      if (running) {
        handoffPending = false
        handoffRetries = 0
        startOwnerStream()
        void runPoll()
      } else {
        stopOwnerStream()
        clearTimer()
        handoffPending = true
        handoffEpoch += 1
        handoffRetries = 0
        // Final catch-up read once the draining owner finishes so every committed
        // turn/event reaches connected activeGen browsers without gaps.
        void runPoll()
      }
    })

    if (bridge.isDrainingCrossGenRunning(sessionId)) {
      startOwnerStream()
    }

    return () => {
      closed = true
      stopOwnerStream()
      clearTimer()
      unsubscribe()
    }
  }
}
