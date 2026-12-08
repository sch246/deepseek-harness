/** Native layout identities distinguish ownership from each tab's business source. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** Identity of one native docking layout, independent of selected and source Sessions. */
export type SidebarRightLayoutGroupId = Branded<'SidebarRightLayoutGroupId'>

/**
 * Resolve the native group owned by a Session without workspace ownership.
 * @param sessionId - known source Session.
 * @returns its stable native layout group.
 */
export function sessionLayoutGroup(sessionId: SessionId): SidebarRightLayoutGroupId {
  return `session:${encodeURIComponent(sessionId)}` as SidebarRightLayoutGroupId
}

/**
 * Resolve the native group shared by a workspace's Sessions.
 * @param workspaceId - validated workspace ownership.
 * @returns the workspace's stable native layout group.
 */
export function workspaceLayoutGroup(workspaceId: WorkspaceId): SidebarRightLayoutGroupId {
  return `workspace:${encodeURIComponent(workspaceId)}` as SidebarRightLayoutGroupId
}
