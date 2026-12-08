/** One dispatch owns cancellation, accepted failures and native fallback. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { openWorkspaceFile } from '../src/client/open-workspace-file.ts'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })
function fixture(workingDirectory?: string | null) {
  const ctx = new Context()
  contexts.push(ctx)
  const native = vi.fn<ClientRemote['session']['openWorkspacePath']>(async () => ({ ok: true, value: { opened: true } }))
  ctx.provide('sessions', {
    list: { getSnapshot: () => ({ byId: { source: { cwd: '/work' } } }) },
    binding: workingDirectory === undefined
      ? () => undefined
      : () => ({ session: { projections: { faceOf: () => ({ getSnapshot: () => workingDirectory }) } } }),
  } as never)
  ctx.provide('remote', { session: { openWorkspacePath: native } } as never)
  return { ctx, native, request: { sessionId: 'source' as SessionId, path: 'a.txt' } }
}
it('delegates once with the addressed path and caller signal', async () => {
  const { ctx, native, request } = fixture()
  const signal = new AbortController().signal
  ctx.on('chat/open-workspace-file', async (_request, next) => { await next() })
  await openWorkspaceFile(ctx, { ...request, signal })
  expect(native).toHaveBeenCalledExactlyOnceWith({ path: '/work/a.txt' }, signal)
})
it('keeps the original accepted request and error without native fallback', async () => {
  const { ctx, native, request } = fixture()
  const failure = new Error('viewer refused')
  ctx.on('chat/open-workspace-file', async (received) => { expect(received).toBe(request); throw failure })
  await expect(openWorkspaceFile(ctx, request)).rejects.toBe(failure)
  expect(native).not.toHaveBeenCalled()
})
it('system policy bypasses handlers and its disposal restores dispatch', async () => {
  const { ctx, native, request } = fixture()
  const handler = vi.fn(async () => {})
  const registration = ctx.on('chat/open-workspace-file', handler)
  const policy = ctx.plugin((child) => { child.provide('workspaceFileOpenPolicy', { mode: 'system' }) })
  await policy
  await openWorkspaceFile(ctx, request)
  expect(handler).not.toHaveBeenCalled()
  await policy.dispose()
  await openWorkspaceFile(ctx, request)
  expect(handler).toHaveBeenCalledOnce()
  registration()
  await openWorkspaceFile(ctx, request)
  expect(native).toHaveBeenCalledTimes(2)
})
it('cancellation before dispatch and while delegating prevents native effects', async () => {
  const { ctx, native, request } = fixture()
  await expect(openWorkspaceFile(ctx, { ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  const controller = new AbortController()
  ctx.on('chat/open-workspace-file', async (_request, next) => { controller.abort(); await next() })
  await expect(openWorkspaceFile(ctx, { ...request, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(native).not.toHaveBeenCalled()
})
it('native transport failures remain the original rejection', async () => {
  const { ctx, native, request } = fixture()
  const failure = new Error('native unavailable')
  native.mockRejectedValueOnce(failure)
  await expect(openWorkspaceFile(ctx, request)).rejects.toBe(failure)
  expect(native).toHaveBeenCalledOnce()
})

it('restores shipped Sidebar preview when a provider policy unloads', async () => {
  const { ctx, native, request } = fixture()
  const preview = vi.fn()
  ctx.provide('sidebarRight', { openResource: preview } as never)
  await openWorkspaceFile(ctx, { ...request, line: 12 })
  expect(preview).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('a.txt'), { params: { line: 12 } })
  expect(native).not.toHaveBeenCalled()
  const policy = ctx.plugin((child) => { child.provide('workspaceFileOpenPolicy', { mode: 'preview' }) })
  await policy
  await openWorkspaceFile(ctx, request)
  expect(native).toHaveBeenCalledOnce()
  await policy.dispose()
  await openWorkspaceFile(ctx, request)
  expect(preview).toHaveBeenCalledTimes(2)
  expect(native).toHaveBeenCalledOnce()
})

it('rejects a native Remote failure without replacing its reason', async () => {
  const { ctx, native, request } = fixture()
  const failure = Object.assign(new Error('native refused'), {
    isDSHRemoteError: true as const, code: 'gateway/internal' as const, details: {},
  })
  native.mockResolvedValueOnce({ ok: false, error: failure })
  await expect(openWorkspaceFile(ctx, request)).rejects.toBe(failure)
  expect(native).toHaveBeenCalledOnce()
})

it('an explicit system request bypasses both preview handlers and the shipped Sidebar', async () => {
  const { ctx, native, request } = fixture()
  const preview = vi.fn()
  const handler = vi.fn(async () => {})
  ctx.provide('sidebarRight', { openResource: preview } as never)
  ctx.on('chat/open-workspace-file', handler)
  await openWorkspaceFile(ctx, { ...request, mode: 'system' })
  expect(native).toHaveBeenCalledExactlyOnceWith({ path: '/work/a.txt' }, undefined)
  expect(handler).not.toHaveBeenCalled()
  expect(preview).not.toHaveBeenCalled()
})

it('uses a source selection line ahead of the optional fallback line in shipped previews', async () => {
  const { ctx, native, request } = fixture()
  const preview = vi.fn()
  ctx.provide('sidebarRight', { openResource: preview } as never)
  await openWorkspaceFile(ctx, { ...request, line: 3, textSelection: { line: 12, column: 8 } })
  expect(preview).toHaveBeenCalledExactlyOnceWith('dsh-resource://file/session/source/a.txt', { params: { line: 12 } })
  expect(native).not.toHaveBeenCalled()
})

it('prefers the live workingDirectory projection over cwd for relative paths', async () => {
  const { ctx, native, request } = fixture('/work/nested')
  const preview = vi.fn()
  ctx.provide('sidebarRight', { openResource: preview } as never)
  await openWorkspaceFile(ctx, request)
  expect(preview).toHaveBeenCalledExactlyOnceWith('dsh-resource://file/session/source/nested/a.txt')
  await openWorkspaceFile(ctx, { ...request, mode: 'system' })
  expect(native).toHaveBeenCalledExactlyOnceWith({ path: '/work/nested/a.txt' }, undefined)
})
