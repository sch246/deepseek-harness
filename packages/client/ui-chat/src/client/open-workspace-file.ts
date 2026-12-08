/** Common Client file dispatch with native Host fallback. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { fileAddressFor, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { ChatFileOpenRequest } from './contract/slots.ts'

/**
 * Dispatch once; without deployment policy the shipped Sidebar preview stays the default.
 * System policy bypasses handlers; accepted failures never invoke another opener.
 * @param ctx - Client context with sessions and remote.session.
 * @param request - Addressed path and presentation intent.
 * @returns completion of a handler or native opening.
 */
export async function openWorkspaceFile(ctx: Context, request: ChatFileOpenRequest): Promise<void> {
  request.signal?.throwIfAborted()
  const policy = ctx.get('workspaceFileOpenPolicy')
  const native = async (): Promise<void> => {
    request.signal?.throwIfAborted()
    const cwd = ctx.sessions.list.getSnapshot().byId[request.sessionId]?.cwd
    const workingDirectory = ctx.sessions.binding(request.sessionId)?.session.projections.faceOf('workingDirectory').getSnapshot() as string | null | undefined
    const resolvedPath = resolveWorkspacePath(workingDirectory ?? cwd, request.path)
    const sidebar = ctx.get('sidebarRight')
    if (policy === undefined && request.mode !== 'system' && sidebar !== undefined) {
      const address = fileAddressFor(request.sessionId, cwd, resolvedPath)
      const line = request.textSelection?.line ?? request.line
      if (line === undefined) sidebar.openResource(address)
      else sidebar.openResource(address, { params: { line } })
      return
    }
    const result = await ctx.remote.session.openWorkspacePath({ path: resolvedPath }, request.signal)
    if (!result.ok) throw result.error
  }
  if (request.mode === 'system' || policy?.mode === 'system') await native()
  else await ctx.waterfall('chat/open-workspace-file', request, native)
}
