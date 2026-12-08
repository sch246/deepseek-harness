/** Workspace ownership resolution independent of the sidebar's layout service. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** Only a resolved absence of workspace ownership permits a Session layout. */
export type SidebarRightGroupingResult =
  | { readonly status: 'workspace'; readonly workspaceId: WorkspaceId }
  | { readonly status: 'none' }

/** Provider-owned workspace membership and Session ancestry, with explicit readiness. */
export interface SidebarRightGrouping {
  /** Changes when readiness, membership or Session ancestry invalidates a resolution. */
  readonly revision: ObservableSnapshot<number>
  /**
   * Resolve source ownership after the required registries become ready.
   * Unknown sources, missing ancestors, ancestry cycles and registry failures reject.
   * @param sourceSessionId - original business source, including a child Session.
   * @param options - cancellation while waiting for readiness or resolving ownership.
   * @returns workspace ownership, or known absence for a registered root Session.
   */
  resolve(sourceSessionId: SessionId, options: { readonly signal: AbortSignal }): Promise<SidebarRightGroupingResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional independent ownership provider, required by workspace grouping mode. */
    sidebarRightGrouping: SidebarRightGrouping
  }
}
