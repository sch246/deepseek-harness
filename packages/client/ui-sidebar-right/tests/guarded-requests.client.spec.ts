/** Confirmations retain dirty records until one attributed native commit settles. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { dockPaneIds, findTabPane, getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import { createSidebarRightController } from '../src/client/service.ts'
import type { SidebarRightCloseGuard } from '../src/client/service.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import { createSidebarRightStore } from '../src/client/stores.ts'

const SESSION = 'guard-owner' as SessionId
const OTHER = 'other-owner' as SessionId
const ADDRESS = 'dsh-resource://file/source-session/dirty.txt'
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function harness() {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const tabs = new SidebarRightTabRegistry(ctx)
  for (const kind of ['guide', 'files', 'terminal']) tabs.register({ id: `test/${kind}`, kind, title: () => kind })
  const unregisterText = tabs.register({ id: 'test/text', kind: 'text', patterns: ['dsh-resource://file/**'], title: () => 'dirty' })
  const { controller, adopt, show } = createSidebarRightController(tabs, vi.fn(), {
    seed: () => ({ kind: 'guide', title: 'seed' }),
    autoFullscreen: () => false,
    openWithFocus: (_session, open) => { open() },
    closeWithFocus: (_session, _pane, close) => { close() },
  })
  cleanups.push(() => { controller.dispose() })
  const store = createSidebarRightStore(() => ({ kind: 'guide', title: 'guide' })).create()
  const unadopt = adopt(SESSION, store)
  cleanups.push(unadopt)
  store.actions.open(SESSION)
  show(SESSION)
  const surface = () => store.getSnapshot().byGroup[SESSION]!
  const target = () => controller.commandTarget(null)!
  const open = () => { controller.openResource(ADDRESS); return target() }
  const closed = vi.fn()
  const cleanup = vi.fn()
  controller.registerCloseHandler('text', cleanup)
  return { controller, tabs, store, adopt, unadopt, show, surface, target, open, closed, cleanup, unregisterText }
}

it.each([true, false])('awaits a dirty close confirmation (%s) before any cleanup or native commit', async (allow) => {
  const h = harness()
  const original = h.open()
  const before = h.surface()
  const decision = Promise.withResolvers<boolean>()
  const guard = vi.fn(() => decision.promise)
  const release = h.controller.registerCloseGuard('text', guard, { onClosed: h.closed })
  const pending = h.controller.requestClose(original)
  expect(h.surface()).toBe(before)
  expect(h.cleanup).not.toHaveBeenCalled()
  expect(guard).toHaveBeenCalledExactlyOnceWith(SESSION, before.layout.tabs[original.tabId!], expect.objectContaining({ reason: 'close' }))
  decision.resolve(allow)
  expect(await pending).toBe(allow ? 'closed' : 'vetoed')
  expect(h.cleanup).toHaveBeenCalledTimes(allow ? 1 : 0)
  expect(h.closed).toHaveBeenCalledTimes(allow ? 1 : 0)
  expect(original.occurrence!.signal.aborted).toBe(allow)
  if (!allow) expect(h.surface()).toBe(before)
  else expect(h.closed).toHaveBeenCalledExactlyOnceWith(SESSION, before.layout.tabs[original.tabId!], 'close')
  release()
})

it.each(['selection', 'round-trip selection', 'layout', 'navigation', 'unadopt', 'new adoption', 'type unload', 'guard unload', 'provider unload'] as const)(
  'aborts an unresolved confirmation after %s without a removal or close notification', async (change) => {
    const h = harness()
    const original = h.open()
    const decision = Promise.withResolvers<boolean>()
    let signal: AbortSignal | undefined
    const release = h.controller.registerCloseGuard('text', (_session, _tab, context) => { signal = context.signal; return decision.promise }, { onClosed: h.closed })
    const pending = h.controller.requestClose(original)
    if (change === 'selection') h.show(OTHER)
    else if (change === 'round-trip selection') { h.show(OTHER); h.show(SESSION) }
    else if (change === 'layout') h.store.actions.setMode(SESSION, 'fullscreen')
    else if (change === 'navigation') h.controller.tabDomain.navigate(SESSION, original.tabId!, { address: ADDRESS, params: undefined })
    else if (change === 'unadopt') h.unadopt()
    else if (change === 'new adoption') h.adopt(SESSION, createSidebarRightStore(() => ({ kind: 'guide', title: 'guide' })).create())
    else if (change === 'type unload') h.unregisterText()
    else if (change === 'guard unload') release()
    else h.controller.dispose()
    expect(await pending).toBe('stale')
    expect(signal!.aborted).toBe(true)
    expect(h.surface().layout.tabs[original.tabId!]).toBeDefined()
    expect(h.cleanup).not.toHaveBeenCalled()
    expect(h.closed).not.toHaveBeenCalled()
    decision.resolve(true)
    await decision.promise
    expect(h.surface().layout.tabs[original.tabId!]).toBeDefined()
  },
)

it('rejects cancellation with its original reason and suppresses a late confirmation', async () => {
  const h = harness(), original = h.open()
  const decision = Promise.withResolvers<boolean>()
  const abort = new AbortController()
  const reason = new Error('caller canceled')
  h.controller.registerCloseGuard('text', () => decision.promise, { onClosed: h.closed })
  const pending = h.controller.requestClose(original, { signal: abort.signal })
  abort.abort(reason)
  await expect(pending).rejects.toBe(reason)
  decision.resolve(true)
  await decision.promise
  expect(h.surface().layout.tabs[original.tabId!]).toBeDefined()
  expect(h.cleanup).not.toHaveBeenCalled()
  expect(h.closed).not.toHaveBeenCalled()
})

it('lets the later request supersede an unresolved close and performs cleanup only once', async () => {
  const h = harness(), original = h.open()
  const first = Promise.withResolvers<boolean>(), second = Promise.withResolvers<boolean>()
  h.controller.registerCloseGuard('text', vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), { onClosed: h.closed })
  const previous = h.controller.requestClose(original)
  const latest = h.controller.openToTarget({ type: 'tab', kind: 'files', options: { replaceTab: original.tabId! } }, original)
  expect(await previous).toBe('stale')
  second.resolve(true)
  const result = await latest
  expect(result.status).toBe('opened')
  expect(h.surface().layout.tabs[original.tabId!]).toBeUndefined()
  expect(h.cleanup).toHaveBeenCalledOnce()
  expect(h.closed).toHaveBeenCalledOnce()
  first.resolve(true)
  await first.promise
  expect(h.cleanup).toHaveBeenCalledOnce()
})

it('awaits asynchronous cleanup and shares it when a replacing request supersedes a pending close', async () => {
  const h = harness(), original = h.open()
  const done = Promise.withResolvers<undefined>()
  // A fresh kind keeps this fixture's cleanup ownership explicit.
  h.tabs.register({ id: 'test/async', kind: 'async', title: () => 'async' })
  h.controller.openTab('async', { replaceTab: original.tabId! })
  const target = h.target()
  const cleanup = vi.fn(() => done.promise)
  h.controller.registerCloseHandler('async', cleanup)
  h.controller.registerCloseGuard('async', () => true, { onClosed: h.closed })
  const previous = h.controller.requestClose(target)
  const latest = h.controller.openToTarget({ type: 'tab', kind: 'files', options: { replaceTab: target.tabId! } }, target)
  expect(await previous).toBe('stale')
  expect(cleanup).toHaveBeenCalledOnce()
  expect(h.surface().layout.tabs[target.tabId!]).toBeDefined()
  done.resolve(undefined)
  expect((await latest).status).toBe('opened')
  expect(cleanup).toHaveBeenCalledOnce()
  expect(h.closed).toHaveBeenCalledOnce()
})

it('replaces a guide in its strip position with the exact committed occurrence and one history entry', async () => {
  const h = harness()
  h.controller.openTab('guide')
  h.controller.openTab('terminal')
  const guide = Object.values(h.surface().layout.tabs).find(tab => tab.kind === 'guide')!
  h.controller.focus(guide.id)
  const original = h.target()
  const pane = getPane(h.surface().layout, original.paneId)
  const position = pane.tabs.indexOf(guide.id)
  const before = h.surface().history.entries.length
  const decision = Promise.withResolvers<boolean>()
  h.controller.registerCloseGuard('guide', () => decision.promise, { onClosed: h.closed })
  const pending = h.controller.openToTarget({ type: 'resource', address: ADDRESS }, original)
  expect(h.surface().layout.tabs[guide.id]).toBeDefined()
  decision.resolve(true)
  const result = await pending
  if (result.status !== 'opened') throw new Error('expected committed open')
  expect(result.sessionId).toBe(SESSION)
  expect(result.paneId).toBe(original.paneId)
  expect(getPane(h.surface().layout, result.paneId).tabs[position]).toBe(result.tabId)
  expect(result.occurrence).toBe(h.controller.tabDomain.occurrence(SESSION, { id: result.tabId }))
  expect(result.occurrence.navigation.getSnapshot().address).toBe(ADDRESS)
  expect(findTabPane(h.surface().layout, result.tabId).id).toBe(result.paneId)
  expect(h.surface().history.entries.length).toBe(before + 1)
  expect(h.closed).toHaveBeenCalledExactlyOnceWith(SESSION, guide, 'replace')
})

it('guards deduplicated navigation before commit, leaving every record intact on veto', async () => {
  const h = harness(), destination = h.open()
  h.controller.openTab('terminal')
  const source = h.target()
  const before = h.surface()
  const cleanup = vi.fn()
  h.controller.registerCloseHandler('terminal', cleanup)
  h.controller.registerCloseGuard('terminal', () => true, { onClosed: h.closed })
  h.controller.registerCloseGuard('text', (_session, _tab, context) => { expect(context.reason).toBe('navigate'); return false })
  const result = await h.controller.openToTarget({ type: 'resource', address: ADDRESS, options: { replaceTab: source.tabId! } }, source)
  expect(result).toEqual({ status: 'vetoed' })
  expect(h.surface()).toBe(before)
  expect(cleanup).not.toHaveBeenCalled()
  expect(destination.occurrence!.signal.aborted).toBe(false)
  expect(h.closed).not.toHaveBeenCalled()
})

it('reveals an existing resource in one commit while keeping the replaced tab open', async () => {
  const h = harness(), destination = h.open()
  h.controller.openTab('terminal')
  const source = h.target()
  const before = h.surface().history.entries.length
  const cleanup = vi.fn()
  h.controller.registerCloseHandler('terminal', cleanup)
  h.controller.registerCloseGuard('terminal', () => true, { onClosed: h.closed })
  const result = await h.controller.openToTarget({ type: 'resource', address: ADDRESS, options: { replaceTab: source.tabId! } }, source)
  expect(result).toMatchObject({ status: 'opened', tabId: destination.tabId, occurrence: destination.occurrence })
  expect(h.surface().history.entries.length).toBe(before + 1)
  expect(h.surface().layout.tabs[source.tabId!]).toBeDefined()
  expect(cleanup).not.toHaveBeenCalled()
  expect(h.closed).not.toHaveBeenCalled()
  expect(destination.occurrence!.signal.aborted).toBe(false)
})

it('confirms same-record navigation without cleanup or a closed notification', async () => {
  const h = harness(), original = h.open()
  const before = h.surface()
  const revision = original.navigationRevision
  const decision = Promise.withResolvers<boolean>()
  const guard = vi.fn<SidebarRightCloseGuard>((_session, _tab, context) => { expect(context.reason).toBe('navigate'); return decision.promise })
  h.controller.registerCloseGuard('text', guard, { onClosed: h.closed })
  const pending = h.controller.openToTarget({ type: 'resource', address: ADDRESS, options: { replaceTab: original.tabId! } }, original)
  expect(h.surface()).toBe(before)
  decision.resolve(true)
  const result = await pending
  expect(result).toMatchObject({ status: 'opened', tabId: original.tabId, occurrence: original.occurrence })
  expect(original.occurrence!.navigation.getSnapshot().revision).toBe(revision! + 1)
  expect(h.cleanup).not.toHaveBeenCalled()
  expect(h.closed).not.toHaveBeenCalled()
})

it.each(['guard', 'cleanup'] as const)('preserves the original record when asynchronous %s rejects', async (phase) => {
  const h = harness(), original = h.open()
  const failure = new Error('owner refused')
  h.tabs.register({ id: 'test/reject', kind: 'reject', title: () => 'reject' })
  h.controller.openTab('reject', { replaceTab: original.tabId! })
  const target = h.target(), before = h.surface()
  if (phase === 'guard') h.controller.registerCloseGuard('reject', () => Promise.reject(failure), { onClosed: h.closed })
  else h.controller.registerCloseHandler('reject', () => Promise.reject(failure))
  await expect(h.controller.requestClose(target)).rejects.toBe(failure)
  expect(h.surface()).toBe(before)
  expect(h.surface().layout.tabs[target.tabId!]).toBeDefined()
  expect(h.closed).not.toHaveBeenCalled()
})

it('retains feature-owned drafts on provider unload and contains committed observer failures', async () => {
  const h = harness(), original = h.open()
  const drafts = new Map([[original.tabId!, { text: 'unsaved' }]])
  const closed = vi.fn<NonNullable<import('../src/client/service.ts').SidebarRightCloseGuardOptions['onClosed']>>((_session, tab) => { drafts.delete(tab.id); throw new Error('observer failed') })
  h.controller.registerCloseGuard('text', () => true, { onClosed: closed })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await h.controller.requestClose(original)).toBe('closed')
    expect(closed).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('Sidebar close observer failed:', expect.any(Error))
    expect(drafts.has(original.tabId!)).toBe(false)
    const next = h.open()
    drafts.set(next.tabId!, { text: 'retained draft' })
    h.controller.dispose()
    expect(closed).toHaveBeenCalledOnce()
    expect(drafts.get(next.tabId!)?.text).toBe('retained draft')
  } finally { log.mockRestore() }
})

it('collapses the sole guide without removing its occurrence or notifying a close observer', async () => {
  const h = harness()
  h.controller.openTab('guide')
  const original = h.target()
  h.controller.registerCloseGuard('guide', () => false, { onClosed: h.closed })
  expect(await h.controller.requestClose(original)).toBe('closed')
  expect(h.surface().layout.expanded).toBe(false)
  expect(original.occurrence!.signal.aborted).toBe(false)
  expect(h.closed).not.toHaveBeenCalled()
})

it.each(['close', 'replace'] as const)('routes a legacy void %s through confirmation and retains the record on veto', async (gesture) => {
  const h = harness(), original = h.open()
  const before = h.surface()
  const decision = Promise.withResolvers<boolean>()
  h.controller.registerCloseGuard('text', () => decision.promise, { onClosed: h.closed })
  if (gesture === 'close') original.occurrence!.tabActions.close()
  else original.occurrence!.tabActions.openTab('files', { replaceTab: true })
  expect(h.surface()).toBe(before)
  decision.resolve(false)
  await decision.promise
  await Promise.resolve()
  expect(h.surface()).toBe(before)
  expect(h.cleanup).not.toHaveBeenCalled()
  expect(h.closed).not.toHaveBeenCalled()
})

it('prevents retired occurrence actions from modifying the surviving Session surface', async () => {
  const h = harness(), original = h.open()
  await h.controller.requestClose(original)
  const before = h.surface()
  original.occurrence!.tabActions.openTab('files')
  original.occurrence!.tabActions.openResource(ADDRESS)
  original.occurrence!.tabActions.close()
  expect(h.surface()).toBe(before)
})

it.each(['place', 'drop', 'dock'].flatMap(gesture => [true, false].map(allow => ({ gesture, allow }))))('confirms native $gesture merge removal ($allow) before cleanup', async ({ gesture, allow }) => {
  const h = harness()
  h.controller.openTab('guide')
  const source = h.target()
  h.controller.split()
  const destination = dockPaneIds(h.surface().layout).find(id => id !== source.paneId)!
  if (gesture === 'dock') h.controller.float(source.tabId!)
  const before = h.surface()
  const decision = Promise.withResolvers<boolean>()
  const cleanup = vi.fn()
  h.controller.registerCloseHandler('guide', cleanup)
  h.controller.registerCloseGuard('guide', () => decision.promise, { onClosed: h.closed })
  const moves = h.controller.moveIntents(SESSION)
  if (gesture === 'place') moves.placeTab(source.tabId!, destination, 0)
  else if (gesture === 'drop') moves.dropTab(source.tabId!, destination, 'center')
  else h.controller.dock(findTabPane(before.layout, source.tabId!).id)
  expect(h.surface()).toBe(before)
  expect(cleanup).not.toHaveBeenCalled()
  decision.resolve(allow)
  await decision.promise
  // The void gesture awaits guard and cleanup before its single native commit.
  await Promise.resolve()
  expect(h.surface().layout.tabs[source.tabId!]).toBe(allow ? undefined : before.layout.tabs[source.tabId!])
  expect(cleanup).toHaveBeenCalledTimes(allow ? 1 : 0)
  expect(h.closed).toHaveBeenCalledTimes(allow ? 1 : 0)
  expect(h.surface().history.entries.length).toBe(before.history.entries.length + (allow ? 1 : 0))
})
