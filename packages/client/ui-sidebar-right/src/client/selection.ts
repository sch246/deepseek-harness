/** Cancelable selected-Session ownership resolution; pending ownership never creates a layout. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { Config } from '../config.ts'
import type { SidebarRightGrouping } from './grouping.ts'
import { sessionLayoutGroup, workspaceLayoutGroup, type SidebarRightLayoutGroupId } from './layout-group.ts'

/** Selection readiness before the native layout owner may create or select a group. */
export type SidebarRightSelection =
  | { readonly status: 'absent' }
  | { readonly status: 'pending'; readonly sessionId: SessionId }
  | { readonly status: 'unavailable'; readonly sessionId: SessionId; readonly error: unknown }
  | { readonly status: 'ready'; readonly sessionId: SessionId; readonly groupId: SidebarRightLayoutGroupId }

/** Root-owned selection with no layouts or content state of its own. */
export class SidebarRightSelectionOwner {
  private readonly snapshot = createSnapshotStore<SidebarRightSelection>({ status: 'absent' })
  /** Ready ownership or an explicit waiting/failure state. */
  readonly source: ObservableSnapshot<SidebarRightSelection> = this.snapshot
  private sessionId: SessionId | undefined
  private provider: SidebarRightGrouping | undefined
  private unsubscribe: (() => void) | undefined
  private request: AbortController | undefined
  private disposed = false

  /** @param mode - validated deployment ownership choice. */
  constructor(private readonly mode: Config['grouping']) {}

  /**
   * Change the command's default source and resolve its layout ownership.
   * @param sessionId - selected source, or absence.
   */
  select(sessionId: SessionId | undefined): void {
    if (this.disposed || this.sessionId === sessionId) return
    this.sessionId = sessionId
    this.resolve()
  }

  /**
   * Adopt an independently activated workspace provider.
   * @param provider - ready service, whose resolver may still await registry readiness.
   * @returns an idempotent disposer that cannot remove a newer provider.
   */
  provide(provider: SidebarRightGrouping): () => void {
    if (this.disposed) return () => {}
    this.unsubscribe?.()
    this.provider = provider
    this.unsubscribe = provider.revision.subscribe(() => { this.resolve() })
    this.resolve()
    return () => {
      if (this.provider !== provider) return
      this.unsubscribe?.()
      this.unsubscribe = undefined
      this.provider = undefined
      this.resolve()
    }
  }

  /** Release readiness waits and provider subscriptions without deleting native layouts. */
  dispose(): void {
    this.disposed = true
    this.request?.abort()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.provider = undefined
    this.snapshot.set({ status: 'absent' })
  }

  private resolve(): void {
    this.request?.abort()
    this.request = undefined
    const sessionId = this.sessionId
    if (sessionId === undefined) { this.snapshot.set({ status: 'absent' }); return }
    if (this.mode === 'session') {
      this.snapshot.set({ status: 'ready', sessionId, groupId: sessionLayoutGroup(sessionId) })
      return
    }
    this.snapshot.set({ status: 'pending', sessionId })
    const provider = this.provider
    if (provider === undefined) return
    const request = new AbortController()
    this.request = request
    void Promise.resolve().then(() => {
      request.signal.throwIfAborted()
      return provider.resolve(sessionId, { signal: request.signal })
    }).then((result) => {
      if (request.signal.aborted || this.disposed) return
      this.snapshot.set({ status: 'ready', sessionId,
        groupId: result.status === 'workspace' ? workspaceLayoutGroup(result.workspaceId) : sessionLayoutGroup(sessionId) })
    }, (error: unknown) => {
      if (!request.signal.aborted && !this.disposed) this.snapshot.set({ status: 'unavailable', sessionId, error })
    })
  }
}
