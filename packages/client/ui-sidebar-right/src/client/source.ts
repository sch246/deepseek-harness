/** Exact source readiness for native preparation; catalog absence never borrows another Session. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Require a loaded source catalog and an opened exact Session generation.
 * @param sessions - independent source registry and retention owner.
 * @param sourceSessionId - original business source.
 * @param signal - native transaction cancellation.
 * @returns synchronous readiness for an already opened source, or its cancellable wait.
 */
export function prepareSidebarSource(sessions: Pick<ISessions, 'list' | 'binding' | 'retain'>, sourceSessionId: SessionId, signal: AbortSignal): void | Promise<void> {
  signal.throwIfAborted()
  const list = sessions.list.getSnapshot()
  if (list.phase === 'ready') {
    if (list.byId[sourceSessionId] === undefined) throw new Error('Sidebar source Session is unavailable')
    if (sessions.binding(sourceSessionId)?.session.getSnapshot().openState === 'open') return
    const reference = sessions.retain(sourceSessionId, { source: 'sidebarView', signal })
    return reference.ready.then(() => { signal.throwIfAborted() }).finally(() => { reference.release() })
  }
  return new Promise<void>((resolve, reject) => {
    const release = sessions.list.subscribe(check)
    function stop(): void { release(); signal.removeEventListener('abort', abort) }
    function abort(): void {
      stop()
      // Cancellation preserves the caller's original reason, including non-Error values.
      reject(signal.reason)
    }
    function check(): void {
      if (sessions.list.getSnapshot().phase !== 'ready') return
      stop()
      try { resolve(prepareSidebarSource(sessions, sourceSessionId, signal)) }
      catch (error) {
        // Source readiness propagates the original failure without replacing its identity.
        reject(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else check()
  })
}

/**
 * Retain the exact ready source until the native transaction releases its lease.
 * @param sessions - independent source registry and retention owner.
 * @param sourceSessionId - original business source.
 * @param signal - transaction cancellation.
 * @returns idempotent release after readiness; failure releases the reference.
 */
export async function retainSidebarSource(sessions: Pick<ISessions, 'list' | 'binding' | 'retain'>, sourceSessionId: SessionId,
  signal: AbortSignal): Promise<() => void> {
  await prepareSidebarSource(sessions, sourceSessionId, signal)
  signal.throwIfAborted()
  const reference = sessions.retain(sourceSessionId, { source: 'sidebarView', signal })
  try { await reference.ready; signal.throwIfAborted() }
  catch (error) { reference.release(); throw error }
  let released = false
  return () => { if (!released) { released = true; reference.release() } }
}
