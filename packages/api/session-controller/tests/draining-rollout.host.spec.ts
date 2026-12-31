import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import {
  SessionId,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceRevision,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import SessionController from '../src/index.ts'
import type { CrossGenFollowFrame } from '../src/web/controller.ts'
import { createSessionTestController, createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

function clearDrainingGlobals(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('dsh.kernel.draining'))
  Reflect.deleteProperty(globalThis, Symbol.for('dsh.kernel.closingAdmissions'))
  Reflect.deleteProperty(globalThis, Symbol.for('dsh.kernel.admissionWaiters'))
  Reflect.deleteProperty(globalThis, Symbol.for('dsh.kernel.pendingAdmissionSessions'))
  Reflect.deleteProperty(globalThis, Symbol.for('dsh.kernel.pendingPromptSessions'))
}

describe('SessionController draining rollout safety', () => {
  it('suppresses api-session/removed when session/disposed fires during dual-generation draining', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    await createSessionTestController(ctx, defaults)

    const removed: SessionId[] = []
    ctx.on('api-session/removed', (id) => { removed.push(id) })

    // Normal disposal (not draining) still emits api-session/removed.
    const normalId = SessionId('normal-dispose')
    const normalSession = ctx.sessions.prepare(normalId, { meta: { cwd: '/workspace' } })
    const detachNormal = ctx.sessions.enter(normalSession)
    ctx.sessions.announce(normalSession)
    detachNormal()
    expect(removed).toEqual([normalId])

    // During draining, idle-agent eviction detaches sessions to free session.lock
    // for the incoming generation; it must NOT broadcast api-session/removed.
    const drainingId = SessionId('draining-detach')
    const drainingSession = ctx.sessions.prepare(drainingId, { meta: { cwd: '/workspace' } })
    const detachDraining = ctx.sessions.enter(drainingSession)
    ctx.sessions.announce(drainingSession)
    ;(globalThis as Record<PropertyKey, unknown>)[Symbol.for('dsh.kernel.draining')] = true
    detachDraining()
    expect(removed).toEqual([normalId])
  })

  it('rejects session.create and session.fork before creating any orphan session while draining', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    const remote = await createSessionTestRemote(ctx, defaults)

    // Create one baseline session before draining starts.
    const baseline = await remote.create({ cwd: '/workspace' })
    expect(baseline.ok).toBe(true)
    const beforeAgents = [...ctx.agents.list()].map(agent => agent.id)
    const beforeSessions = [...ctx.sessions.list()].map(session => session.id)
    expect(beforeAgents).toHaveLength(1)
    expect(beforeSessions).toHaveLength(1)

    // Enter draining via global symbol: both create and fork fail fast with session/host-draining
    // and leave zero extra agents/sessions created.
    ;(globalThis as Record<PropertyKey, unknown>)[Symbol.for('dsh.kernel.draining')] = true

    const createdWhileDraining = await remote.create({ cwd: '/workspace' })
    expect(createdWhileDraining).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'session/host-draining',
        details: { operation: 'create' },
      }),
    })

    const forkedWhileDraining = await remote.fork({ sessionId: beforeAgents[0]! })
    expect(forkedWhileDraining).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'session/host-draining',
        details: { operation: 'fork' },
      }),
    })

    // Validation errors (bad-request) still surface before the draining guard.
    const badCreate = await remote.create({ cwd: '/workspace', workspaceId: 'ws-1' as never })
    expect(badCreate).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'gateway/bad-request' }),
    })

    expect([...ctx.agents.list()].map(agent => agent.id)).toEqual(beforeAgents)
    expect([...ctx.sessions.list()].map(session => session.id)).toEqual(beforeSessions)

    // Also respects ctx.get('kernel').isDraining when the global symbol is cleared.
    clearDrainingGlobals()
    ctx.provide('kernel' as never, { isDraining: true } as never)
    const createdViaKernelFlag = await remote.create({ cwd: '/workspace' })
    expect(createdViaKernelFlag).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'session/host-draining',
        details: { operation: 'create' },
      }),
    })
    expect([...ctx.agents.list()].map(agent => agent.id)).toEqual(beforeAgents)
    expect([...ctx.sessions.list()].map(session => session.id)).toEqual(beforeSessions)
  })

  it('lets in-flight session.create finish workspace.attachSession under two-phase admission barrier while blocking new admissions', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)

    const attachedSessionIds: SessionId[] = []
    let releaseAttach!: () => void
    let attachEntered!: () => void
    const attachStarted = new Promise<void>((resolve) => { attachEntered = resolve })
    const attachGate = new Promise<void>((resolve) => { releaseAttach = resolve })

    const fakeWorkspace = {
      id: 'ws-1',
      path: '/workspace',
      sessionIds: attachedSessionIds,
      attachSession: async (sessionId: SessionId) => {
        // Simulates storage-json rejecting writes only after Phase 2 draining flips.
        const g = globalThis as Record<PropertyKey, unknown>
        if (g[Symbol.for('dsh.kernel.draining')] === true) {
          throw new Error('StorageError: unit workspace rejected write because this host generation is draining')
        }
        attachEntered()
        await attachGate
        if (g[Symbol.for('dsh.kernel.draining')] === true) {
          throw new Error('StorageError: unit workspace rejected write because this host generation is draining')
        }
        attachedSessionIds.push(sessionId)
      },
    }
    ctx.provide('workspaceRegistry' as never, {
      archivedSessionIds: [],
      get: (id: string) => (id === 'ws-1' ? fakeWorkspace : undefined),
    } as never)

    const remote = await createSessionTestRemote(ctx, defaults)

    // Start create({ workspaceId: 'ws-1' }) before draining begins; it pauses mid-await in attachSession.
    const inFlightCreate = remote.create({ workspaceId: 'ws-1' as never })
    await attachStarted

    // Phase 1 of enterDraining(): stop admitting new create/fork while waiting on admissionWaiters.
    const g = globalThis as Record<PropertyKey, unknown>
    g[Symbol.for('dsh.kernel.closingAdmissions')] = true

    const waiters = g[Symbol.for('dsh.kernel.admissionWaiters')] as Set<Promise<unknown>> | undefined
    expect(waiters?.size ?? 0).toBeGreaterThan(0)

    // Concurrent create/fork arriving during Phase 1 fails fast with zero orphans.
    const blockedCreate = await remote.create({ workspaceId: 'ws-1' as never })
    expect(blockedCreate).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'session/host-draining',
        details: { operation: 'create' },
      }),
    })

    // Simulate enterDraining waiting for admissionWaiters before enabling Phase 2 storage barrier.
    let phase2DrainingEnabled = false
    const drainTransition = (async () => {
      const pending = g[Symbol.for('dsh.kernel.admissionWaiters')] as Set<Promise<unknown>> | undefined
      if (pending && pending.size > 0) {
        await Promise.allSettled([...pending])
      }
      g[Symbol.for('dsh.kernel.draining')] = true
      phase2DrainingEnabled = true
    })()

    // Phase 2 must NOT flip while in-flight attachSession is still running.
    await Promise.resolve()
    expect(phase2DrainingEnabled).toBe(false)

    // Unblock attachSession -> in-flight create succeeds cleanly, THEN Phase 2 flips!
    releaseAttach()
    const created = await inFlightCreate
    await drainTransition

    expect(created.ok).toBe(true)
    expect(phase2DrainingEnabled).toBe(true)
    if (created.ok) {
      expect(attachedSessionIds).toEqual([created.value.sessionId])
      expect([...ctx.sessions.list()].map(s => s.id)).toEqual([created.value.sessionId])
    }
  })

  it('preserves open turns without synthetic interrupted closers, bridges live assistant/events/queue/archive hooks across generations, and retries transient handoff reads', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)

    const coldId = SessionId('sess-draining-owned')
    const drainingCtx = new Context()
    onTestFinished(async () => { await drainingCtx.fiber.dispose() })
    await mountAgentLoopTestDependencies(drainingCtx)
    const writerSession = drainingCtx.sessions.prepare(coldId, { meta: { cwd: '/workspace' } })
    drainingCtx.sessions.enter(writerSession)
    drainingCtx.sessions.announce(writerSession)
    // Open turn on disk: turn/start(0), step/start(1), user/message(2) — NO turn/end yet!
    const ev0 = writerSession.append('turn/start', { turn: 1 })
    const ev1 = writerSession.append('step/start', { turn: 1, step: 1 })
    const ev2 = writerSession.append('user/message', createMessage({
      role: 'user',
      content: [{ type: 'text', text: 'initial turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const header = writerSession.header
    const diskEvents: SessionEvent[] = [ev0, ev1, ev2]
    let rev = 1
    let failNextInspect = false
    const persistence = testSessionPersistence(ctx, {
      list: async () => [header],
      inspect: async (id) => {
        if (id !== coldId) return undefined
        if (failNextInspect) {
          failNextInspect = false
          throw new Error('EAGAIN transient read error')
        }
        return { meta: header, events: [...diskEvents] }
      },
      stat: async (id): Promise<SessionPersistenceSnapshot | undefined> => (
        id === coldId ? { header, revision: SessionPersistenceRevision(`rev-${rev}`) } : undefined
      ),
    })
    ctx.provide('sessionPersistence' as never, persistence as never)

    const controller = await createSessionTestController(ctx, defaults)
    const remote = await createSessionTestRemote(ctx, defaults)

    const errors: Array<{ id: SessionId; message: string }> = []
    ctx.on('api-session/error', (id, message) => { errors.push({ id, message }) })

    // Live cross-gen follow stream controller (G1 -> G2).
    const pushedFrames: CrossGenFollowFrame[] = []
    let wakeFollow: (() => void) | undefined
    let closeFollow = false
    const pushFrame = (frame: CrossGenFollowFrame): void => {
      pushedFrames.push(frame)
      const wake = wakeFollow
      wakeFollow = undefined
      wake?.()
    }
    const openOwnerFollow = vi.fn(async function *(
      _sessionId: SessionId,
      _afterSeq: number,
      _assistantStream: boolean,
      signal: AbortSignal,
    ): AsyncIterable<CrossGenFollowFrame> {
      while (!signal.aborted) {
        if (pushedFrames.length > 0) {
          yield pushedFrames.shift()!
          continue
        }
        if (closeFollow) return
        await new Promise<void>((resolve) => {
          wakeFollow = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    })

    const archiveActivity = vi.fn(async (_sessionId: SessionId) => [
      { kind: 'turn' as const },
      { kind: 'subagent' as const, activeCount: 1 },
    ])
    const archiveStop = vi.fn(async (_sessionId: SessionId) => {})
    const readExternalState = vi.fn(async () => ({
      cursor: 2,
      active: true,
      running: true,
      queue: [
        { id: MessageId('q-turn'), placement: 'queued' as const, content: [{ type: 'text' as const, text: 'queued-1' }] },
        { id: MessageId('q-steer'), placement: 'steering' as const, content: [{ type: 'text' as const, text: 'steer-1' }] },
      ],
      pendingInput: ['approval' as const],
    }))
    controller.setDrainingCrossGenRunning([coldId], {
      uncertain: false,
      hasLiveDrainingGenerations: true,
      archiveActivity,
      archiveStop,
      readExternalState,
      openOwnerFollow,
    })

    // 1. Cold session list reports running: true while draining gen owns the turn,
    //    and live state merges owner queue + pendingInput.
    const listed = await remote.list({})
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      const entry = listed.value.items.find(s => s.sessionId === coldId)
      expect(entry?.running).toBe(true)
    }
    const state = await controller.state({ sessionId: coldId }, new AbortController().signal)
    expect(state.running).toBe(true)
    expect(state.queue).toEqual([
      { id: 'q-turn', placement: 'queued', content: [{ type: 'text', text: 'queued-1' }] },
      { id: 'q-steer', placement: 'steering', content: [{ type: 'text', text: 'steer-1' }] },
    ])
    expect(state.pendingInput).toEqual(['approval'])

    // 2. Authentic archive hooks delegate full cross-gen activity (including subagent/job)
    //    even for a parent session ID not in runningSessionIds, and propagate stop failures.
    const activities = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId: coldId },
      () => Promise.resolve([]),
    )
    expect(activities).toEqual([{ kind: 'turn' }, { kind: 'subagent', activeCount: 1 }])
    const idleParentId = SessionId('sess-idle-parent-with-subagent')
    const parentActivities = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId: idleParentId },
      () => Promise.resolve([]),
    )
    expect(parentActivities).toEqual([{ kind: 'turn' }, { kind: 'subagent', activeCount: 1 }])
    await ctx.parallel('workspace/session-stop', { sessionId: coldId })
    expect(archiveStop).toHaveBeenCalledWith(coldId)

    // 3. WebController.follow opens the physical committed log WITHOUT synthetic interruptedTurnClosers:
    //    opening cursor MUST be 2 (NOT 4), so real assistant(3), step/end(4), turn/end(5) are never skipped!
    const abort = new AbortController()
    const stream = remote.follow(
      { address: { kind: 'session', sessionId: coldId }, activate: true, assistantStream: true },
      abort.signal,
    )[Symbol.asyncIterator]()

    const first = await stream.next()
    expect(first.done).toBe(false)
    if (!first.done && first.value.type === 'snapshot') {
      expect(first.value.cursor).toBe(2)
      const recordEventTypes = first.value.records.map(r => (r.type === 'event' ? r.event.type : r.type))
      expect(recordEventTypes).toEqual(['turn/start', 'step/start', 'user/message'])
      expect(recordEventTypes.some(t => t === 'turn/end' || t === 'step/end')).toBe(false)
    } else {
      throw new Error(`expected snapshot frame, got ${JSON.stringify(first)}`)
    }
    expect(errors).toEqual([])
    expect(openOwnerFollow).toHaveBeenCalledWith(coldId, 2, true, expect.any(AbortSignal))

    // 4. Live assistant-stream chunk arrives directly from owner G1 before turn finishes.
    pushFrame({
      type: 'assistant-stream',
      frame: {
        kind: 'delta',
        turnId: 'turn-1' as never,
        stepId: 'step-1' as never,
        channel: 'content',
        text: 'Hello from G1',
      } as never,
    })
    const liveChunk = await stream.next()
    expect(liveChunk.done).toBe(false)
    expect(liveChunk.value).toMatchObject({
      type: 'assistant-stream',
      frame: { kind: 'delta', text: 'Hello from G1' },
    })

    // 5. Real assistant/message(3), step/end(4), turn/end(5) arrive in exact sequence — ZERO skipped!
    const ev3 = writerSession.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello from G1' }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const ev4 = writerSession.append('step/end', { turn: 1, step: 1 })
    const ev5 = writerSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    diskEvents.push(ev3, ev4)
    rev += 1

    pushFrame({ type: 'events', events: [ev3, ev4] })
    const gotEv3 = await stream.next()
    const gotEv4 = await stream.next()
    expect(gotEv3.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 3, type: 'assistant/message' }) })
    expect(gotEv4.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 4, type: 'step/end' }) })

    // 6. Handoff with one transient disk read error: retries boundedly and still delivers ev5!
    diskEvents.push(ev5)
    rev += 1
    failNextInspect = true
    pushFrame({ type: 'handoff', finalCursor: 5 })
    closeFollow = true
    controller.setDrainingCrossGenRunning([], { uncertain: false, hasLiveDrainingGenerations: false })

    const gotEv5 = await stream.next()
    expect(gotEv5.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 5, type: 'turn/end' }) })
    abort.abort()
    await stream.return?.()

    // 7. Uncertain or unreachable draining port must NOT block archiving unrelated idle sessions,
    //    while sessions known to be running on the draining gen still report active turn & fail stop loudly.
    controller.setDrainingCrossGenRunning([], { uncertain: true })
    await expect(
      ctx.waterfall('workspace/session-activity', { sessionId: coldId }, () => Promise.resolve([])),
    ).resolves.toEqual([])

    controller.setDrainingCrossGenRunning([coldId], {
      uncertain: false,
      hasLiveDrainingGenerations: true,
      archiveActivity: async () => { throw new Error('draining port offline') },
      archiveStop: async () => { throw new Error('stop failed on G1') },
    })
    await expect(
      ctx.waterfall('workspace/session-activity', { sessionId: coldId }, () => Promise.resolve([])),
    ).resolves.toEqual([{ kind: 'turn' }])
    await expect(
      ctx.waterfall('workspace/session-activity', { sessionId: SessionId('unrelated-idle') }, () => Promise.resolve([])),
    ).resolves.toEqual([])
    let stopErr: unknown
    try {
      await ctx.parallel('workspace/session-stop', { sessionId: coldId })
    } catch (error: unknown) {
      stopErr = error
    }
    expect(stopErr).toBeDefined()
    const stopMessages = stopErr instanceof AggregateError
      ? stopErr.errors.map(e => (e instanceof Error ? e.message : String(e)))
      : [stopErr instanceof Error ? stopErr.message : String(stopErr)]
    expect(stopMessages.some(msg => msg.includes('stop failed on G1'))).toBe(true)
  })

  it('retains idle agents across draining while an AgentRegistry activity lease is held, then releases on lease end', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)

    const remote = await createSessionTestRemote(ctx, defaults)
    const created = await remote.create({ cwd: '/workspace' })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const sessionId = created.value.sessionId
    expect(ctx.agents.get(sessionId) !== undefined).toBe(true)

    // Acquire an activity lease (as prompt/upload preparation does) before entering draining.
    const releaseLease = ctx.agents.retainActivity(sessionId)
    expect(ctx.agents.hasActivityLease(sessionId)).toBe(true)
    expect(ctx.agents.activeLeaseSessionIds()).toContain(sessionId)

    // Enter real kernel draining: agent-loop must NOT dispose the leased idle agent.
    ctx.kernel.enterDraining('test-rollout')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(ctx.agents.get(sessionId) !== undefined).toBe(true)

    // Releasing the last lease triggers onActivityLeaseReleased -> idle agent disposes cleanly.
    releaseLease()
    expect(ctx.agents.hasActivityLease(sessionId)).toBe(false)
    await vi.waitFor(() => {
      expect(ctx.agents.get(sessionId) === undefined).toBe(true)
    })
  })

  it('re-reads the physical committed prefix when cross-gen owner sync arrives mid-opening so real events are never skipped', async () => {
    const ctx = new Context()
    onTestFinished(async () => {
      clearDrainingGlobals()
      await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)

    const coldId = SessionId('sess-late-owner-sync')
    const drainingCtx = new Context()
    onTestFinished(async () => { await drainingCtx.fiber.dispose() })
    await mountAgentLoopTestDependencies(drainingCtx)
    const writerSession = drainingCtx.sessions.prepare(coldId, { meta: { cwd: '/workspace' } })
    drainingCtx.sessions.enter(writerSession)
    drainingCtx.sessions.announce(writerSession)
    const ev0 = writerSession.append('turn/start', { turn: 1 })
    const ev1 = writerSession.append('step/start', { turn: 1, step: 1 })
    const ev2 = writerSession.append('user/message', createMessage({
      role: 'user',
      content: [{ type: 'text', text: 'race-test' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const diskEvents: SessionEvent[] = [ev0, ev1, ev2]
    const header = writerSession.header

    let inspectCalls = 0
    let onFirstInspectStarted: (() => void) | undefined
    const firstInspectStarted = new Promise<void>((resolve) => { onFirstInspectStarted = resolve })
    let releaseFirstInspect: (() => void) | undefined
    const firstInspectGate = new Promise<void>((resolve) => { releaseFirstInspect = resolve })

    const persistence = testSessionPersistence(ctx, {
      list: async () => [header],
      inspect: async (id) => {
        if (id !== coldId) return undefined
        inspectCalls += 1
        if (inspectCalls === 1) {
          onFirstInspectStarted?.()
          await firstInspectGate
        }
        return { meta: header, events: [...diskEvents] }
      },
      stat: async (id): Promise<SessionPersistenceSnapshot | undefined> => (
        id === coldId ? { header, revision: SessionPersistenceRevision('rev-1') } : undefined
      ),
    })
    ctx.provide('sessionPersistence' as never, persistence as never)

    const controller = await createSessionTestController(ctx, defaults)
    const remote = await createSessionTestRemote(ctx, defaults)

    let observedAfterSeq: number | undefined
    const openOwnerFollow = vi.fn(async function *(
      _sessionId: SessionId,
      afterSeq: number,
      _assistantStream: boolean,
      _signal: AbortSignal,
    ): AsyncIterable<CrossGenFollowFrame> {
      observedAfterSeq = afterSeq
      const ev3 = writerSession.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: 'never-skipped' }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture-model' },
        }),
        stream: [],
      }, { surfaceOp: 'append' })
      const ev4 = writerSession.append('step/end', { turn: 1, step: 1 })
      const ev5 = writerSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      diskEvents.push(ev3, ev4, ev5)
      yield { type: 'events', events: [ev3, ev4, ev5] }
      yield { type: 'handoff', finalCursor: 5 }
    })

    // Start follow() BEFORE owner sync has arrived.
    const abort = new AbortController()
    const stream = remote.follow(
      { address: { kind: 'session', sessionId: coldId }, activate: true, assistantStream: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    const firstPromise = stream.next()

    // While first inspect() is paused in-flight, late owner sync lands!
    await firstInspectStarted
    controller.setDrainingCrossGenRunning([coldId], {
      uncertain: false,
      hasLiveDrainingGenerations: true,
      openOwnerFollow,
    })
    releaseFirstInspect?.()

    // WebController must discard the synthetic interrupted-closer snapshot and re-read
    // the physical committed prefix (cursor === 2, NO synthetic turn/end or step/end).
    const first = await firstPromise
    expect(first.done).toBe(false)
    if (!first.done && first.value.type === 'snapshot') {
      expect(first.value.cursor).toBe(2)
      const recordEventTypes = first.value.records.map(r => (r.type === 'event' ? r.event.type : r.type))
      expect(recordEventTypes).toEqual(['turn/start', 'step/start', 'user/message'])
      expect(recordEventTypes.some(t => t === 'turn/end' || t === 'step/end')).toBe(false)
    } else {
      throw new Error(`expected snapshot frame, got ${JSON.stringify(first)}`)
    }
    expect(inspectCalls).toBe(2)
    expect(observedAfterSeq).toBe(2)

    const gotEv3 = await stream.next()
    const gotEv4 = await stream.next()
    const gotEv5 = await stream.next()
    expect(gotEv3.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 3, type: 'assistant/message' }) })
    expect(gotEv4.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 4, type: 'step/end' }) })
    expect(gotEv5.value).toMatchObject({ type: 'event', event: expect.objectContaining({ seq: 5, type: 'turn/end' }) })
    abort.abort()
    await stream.return?.()
  })
})
