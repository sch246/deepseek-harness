// @vitest-environment jsdom
/** Native source leases tolerate synchronous Session catalog publication. */
import { expect, onTestFinished, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { ok } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { FOLLOW, followScript } from '../../../api/session-controller/tests/remote/session.client.ts'
import { SidebarSessionViews } from '../src/client/session-views.ts'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'

const A = SessionId('retention-a')
const B = SessionId('retention-b')
// The native composition pays the cold transform of its full service cone during start().
const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-client-ui-sidebar-right']) })

it('acquires one source View across catalog reentry and releases native tab leases once', async ({ mock, start }) => {
  mock.remote.session.list.mockResolvedValue(ok({ items: [A, B].map(sessionId => ({
    sessionId, updatedAt: 1, running: false, blank: true, agentAvailable: true,
  })) }))
  mock.stream(FOLLOW, followScript(ok({ records: [], hasMore: false })))
  const client = await start()
  const sessions = client.ctx.sessions
  await sessions.refresh()
  const errors = vi.spyOn(console, 'error')
  onTestFinished(() => { errors.mockRestore() })

  // Two different tab leases enter the same source while retain() is still publishing.
  const views = new SidebarSessionViews(sessions)
  const lifetime = new AbortController()
  let reentered = false
  const unsubscribe = sessions.list.subscribe(() => {
    if (reentered) return
    reentered = true
    views.hold(B, 'second-tab' as TabId, lifetime.signal)
  })
  onTestFinished(() => { unsubscribe(); views.dispose() })
  views.hold(B, 'first-tab' as TabId, lifetime.signal)
  unsubscribe()
  expect(reentered).toBe(true)
  expect(sessions.retainInfo(B).getSnapshot().retainedBy.sidebarView).toBe(1)
  expect(views.source.getSnapshot()).toHaveLength(1)
  await views.source.getSnapshot()[0]!.reference.ready
  lifetime.abort()
  expect(views.source.getSnapshot()).toEqual([])
  expect(sessions.retainInfo(B).getSnapshot().referenceCount).toBe(0)

  const main = sessions.retain(A, { source: 'mainView' })
  onTestFinished(() => { main.release() })
  await main.ready
  const native = client.ctx.sidebarRight
  const initialTarget = native.commandTarget(null)
  if (initialTarget === undefined) throw new Error('Expected selected native group')
  await native.openToTarget({ type: 'tab', kind: 'guide' }, initialTarget)
  client.ctx.sidebarRightTabs.register({ id: 'retention/text', kind: 'text', title: () => 'Text', patterns: ['dsh-resource://file/**'] })
  const target = native.commandTarget(null)
  if (target === undefined) throw new Error('Expected selected native group')
  const result = await native.openToTarget({ type: 'resource', address: 'dsh-resource://file/retention-b/test.txt' }, target, {
    sourceSessionId: B,
  })
  expect(result.status).toBe('opened')
  if (result.status !== 'opened') throw new Error('Expected committed source tab')
  expect(sessions.retainInfo(B).getSnapshot().retainedBy.sidebarView).toBe(1)
  const groupId = result.occurrence.groupId
  if (groupId === undefined) throw new Error('Expected committed native group')
  const closeTarget = native.targetForTab(groupId, result.tabId)
  if (closeTarget === undefined) throw new Error('Expected exact native occurrence')
  expect(await native.requestClose(closeTarget)).toBe('closed')
  expect(sessions.retainInfo(B).getSnapshot().referenceCount).toBe(0)
  expect(errors).not.toHaveBeenCalled()
}, 60_000)
