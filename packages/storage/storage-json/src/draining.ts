/**
 * Dual-generation draining barrier and in-flight write drain registry for
 * `storage-json`.
 *
 * When a retiring Host generation enters `draining` mode:
 * 1. All new JSON unit writes fail closed with `StorageError('draining', ...)`
 *    before mutating in-memory state or touching disk, so callers never receive
 *    a false success while their mutation is discarded.
 * 2. Writes that were already admitted before draining flipped remain tracked
 *    in each unit's `inFlight` set and are exposed via a process-wide
 *    `Symbol.for('dsh.kernel.drainWaiters')` registry so `enterDraining()` can
 *    await their completion before confirming generation cutover.
 * @module @deepseek-ai/dsh-storage-json/src/draining
 */

import { StorageError } from '@deepseek-ai/dsh-storage'

const KERNEL_DRAINING_KEY = Symbol.for('dsh.kernel.draining')
const KERNEL_DRAIN_WAITERS_KEY = Symbol.for('dsh.kernel.drainWaiters')
const KERNEL_CLOSING_ADMISSIONS_KEY = Symbol.for('dsh.kernel.closingAdmissions')

type DrainWaiter = () => Promise<unknown>

function getDrainWaiters(): Set<DrainWaiter> {
  const g = globalThis as Record<PropertyKey, unknown>
  let waiters = g[KERNEL_DRAIN_WAITERS_KEY] as Set<DrainWaiter> | undefined
  if (!(waiters instanceof Set)) {
    waiters = new Set<DrainWaiter>()
    g[KERNEL_DRAIN_WAITERS_KEY] = waiters
  }
  return waiters
}

/**
 * Report whether the current Host generation has closed new session admissions (Phase 1 of draining).
 * @returns `true` while Phase 1 admission closure is active.
 */
export function isKernelClosingAdmissions(): boolean {
  return (globalThis as Record<PropertyKey, unknown>)[KERNEL_CLOSING_ADMISSIONS_KEY] === true
}

/**
 * Report whether the current Host generation has entered dual-generation draining mode (Phase 2: storage writes blocked).
 * @returns `true` once Phase 2 storage draining is active.
 */
export function isKernelDraining(): boolean {
  return (globalThis as Record<PropertyKey, unknown>)[KERNEL_DRAINING_KEY] === true
}

/**
 * Report whether new multi-step session creation/fork admissions must be rejected.
 * @returns `true` when either Phase 1 admission closure or Phase 2 draining is active.
 */
export function isKernelDrainingOrClosing(): boolean {
  return isKernelClosingAdmissions() || isKernelDraining()
}

/**
 * Reject writes once the retiring generation has yielded leadership to its
 * successor, preventing stale JSON publishes from clobbering the active
 * generation or silently losing mutations.
 * @param unitName - Storage unit name for diagnostic context.
 */
export function assertWritableWhileNotDraining(unitName: string): void {
  if (isKernelDraining()) {
    throw new StorageError(
      'draining',
      `unit '${unitName}' rejected write because this host generation is draining`,
    )
  }
}

/**
 * Register a unit's in-flight write set with the process-wide draining barrier
 * using a WeakRef so even unclosed test handles can be garbage-collected.
 * @param inFlight - Active atomic write promises owned by the unit.
 * @returns idempotent unregister callback (called on unit close).
 */
export function registerStorageDrainWaiter(inFlight: Set<Promise<void>>): () => void {
  const waiters = getDrainWaiters()
  const ref = new WeakRef(inFlight)
  let active = true
  const unregister = (): void => {
    if (!active) return
    active = false
    waiters.delete(waiter)
  }
  const waiter: DrainWaiter = () => {
    const current = ref.deref()
    if (current === undefined) {
      unregister()
      return Promise.resolve()
    }
    if (current.size === 0) return Promise.resolve()
    return Promise.allSettled([...current])
  }
  waiters.add(waiter)
  return unregister
}
