/** Native transaction failures preserve feature state, exact ownership and durable records. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { dockPaneIds } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSidebarRightController, type SidebarRightOpenResourceOptions } from '../src/client/service.ts'
import { createSidebarRightStore } from '../src/client/stores.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import { defaultSeed } from '../src/client/contract/seed.ts'
import { workspaceLayoutGroup } from '../src/client/layout-group.ts'
import { inspectSidebarLayout } from '../src/client/persistence.ts'
import type { SidebarRightContentCallbacks, SidebarRightRestoreContext, SidebarRightRestoredContent } from '../src/client/content.ts'

const A = 'a' as SessionId, B = 'b' as SessionId
const GROUP = workspaceLayoutGroup('one' as WorkspaceId)
const ADDRESS = 'dsh-resource://test/one'
const disposers: (() => void | Promise<void>)[] = []
beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } })
})
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.unstubAllGlobals()
})

function fixture() {
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  const tabs = new SidebarRightTabRegistry(ctx)
  tabs.register({ id: 'guide', kind: 'guide', title: () => 'guide' })
  tabs.register({ id: 'feature', kind: 'feature', prepared: true, title: () => 'feature', patterns: ['dsh-resource://test/**'],
    guide: [{ id: 'open', order: 0, title: () => 'feature' }] })
  const summary = (id: SessionId) => ({ id, displayTitle: id, running: false, blank: false, updatedAt: 0, retainedBy: {} })
  const catalog = createSnapshotStore<SessionListState>({ phase: 'ready', byId: { [A]: summary(A), [B]: summary(B) },
    ids: [A, B], projectionsBySession: {} })
  const seed = () => ({ kind: 'guide', title: 'guide' })
  const store = createSidebarRightStore(seed, () => A).create()
  const releaseSource = vi.fn()
  const focus = vi.fn()
  const openWithFocus = vi.fn((_source: SessionId, apply: () => PaneId | undefined) => {
    const pane = apply()
    if (pane !== undefined) focus(pane)
  })
  const h = createSidebarRightController(tabs, vi.fn(), { seed, autoFullscreen: () => false, sourceCatalog: catalog,
    retainSource: async (_source, signal) => { signal.throwIfAborted(); return releaseSource },
    openWithFocus, closeWithFocus: (_source, _pane, apply) => { apply() } })
  disposers.push(() => { h.controller.dispose() })
  disposers.push(h.adoptGroup(GROUP, store))
  h.bind(A, GROUP); h.bind(B, GROUP); store.actions.open(GROUP); h.show(A)
  const target = () => h.controller.commandTarget(null)!
  const open = async (callbacks: SidebarRightContentCallbacks = {}, options: SidebarRightOpenResourceOptions = {}, address = ADDRESS) => {
    const token = await h.controller.beginSourceNavigation(B)
    const result = await token.open({ type: 'resource', address, options }, { content: { metadata: { document: 1 }, callbacks } })
    if (result.status !== 'opened') throw new Error('Expected committed native open')
    return result
  }
  return { ...h, tabs, store, catalog, target, open, releaseSource, openWithFocus, focus }
}

it.each(['throw', 'reenter'] as const)('rolls back partial feature publication after %s without native metadata or history', async (failure) => {
  const h = fixture(), before = h.store.getSnapshot(), changed = vi.fn()
  h.store.subscribe(changed)
  let feature = 'previous'
  const rollback = vi.fn(() => { feature = 'previous' })
  const token = await h.controller.beginSourceNavigation(B)
  await expect(token.open({ type: 'resource', address: ADDRESS }, { content: { metadata: { document: 1 }, publication: {
    apply: () => { feature = 'partial'; if (failure === 'reenter') h.controller.openTab('guide'); else throw new Error('apply failed') }, rollback,
  } } })).rejects.toThrow(failure === 'reenter' ? 'cannot reenter' : 'apply failed')
  expect(feature).toBe('previous'); expect(rollback).toHaveBeenCalledOnce()
  expect(h.store.getSnapshot()).toBe(before); expect(changed).not.toHaveBeenCalled()
  expect(h.controller.openTabs.getSnapshot()).toHaveLength(0)
  expect(h.releaseSource).toHaveBeenCalled()
})

it('reuses one captured native request, commits source metadata/history, and restores exact undo/redo records', async () => {
  const h = fixture(), request = {}, apply = vi.fn()
  const first = h.controller.beginSourceNavigation(B, { request })
  expect(h.controller.beginSourceNavigation(B, { request })).toBe(first)
  const token = await first
  expect(token.groupId).toBe(GROUP)
  expect(defaultSeed(h.tabs)).toEqual({ kind: 'guide', title: 'guide' })
  expect(h.controller.resolvePaneTarget(GROUP, token.groupId)).toBeUndefined()
  const initial = await token.open({ type: 'resource', address: ADDRESS }, { content: { metadata: { document: 1 },
    title: 'initial', resourceMissing: true, callbacks: {},
    publication: { apply: (destination) => {
      expect(token.current()).toBe(true); expect(destination.sourceSessionId).toBe(B); apply()
    }, rollback: vi.fn() } } })
  expect(initial.status).toBe('opened'); expect(apply).toHaveBeenCalledOnce()
  const initialRecord = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[h.target().tabId!]
  expect(initialRecord).toMatchObject({ title: 'initial', resourceMissing: true })
  expect(h.controller.resolvePaneTarget(GROUP, h.target().paneId)).toEqual(h.target())
  const next = await h.controller.beginSourceNavigation(B, { target: h.target() })
  expect((await next.commit({ metadata: { document: 2 }, title: 'two' })).status).toBe('opened')
  const record = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[h.target().tabId!]!
  expect(h.store.getSnapshot().byGroup[GROUP]!.navigationHistory).toMatchObject({ cursor: 1,
    entries: [{ metadata: { document: 1 } }, { metadata: { document: 2 } }] })
  h.controller._undo()
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[record.id]).toEqual(initialRecord)
  h.controller._redo()
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[record.id]).toEqual(record)
  const cold = inspectSidebarLayout(GROUP)
  expect(cold.status).toBe('saved')
  if (cold.status !== 'saved') throw new Error('Expected valid persisted layout')
  expect(cold.surface.navigationHistory).toBeUndefined()
  expect(record.contentHistory).toBeUndefined()
})

it('cancels dirty preview replacement without feature publication or deletion, while pinned previews remain', async () => {
  const h = fixture(), decision = Promise.withResolvers<boolean>(), closed = vi.fn(), apply = vi.fn()
  const initial = await h.open({ onClose: () => decision.promise, onClosed: closed })
  const tab = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[initial.tabId]!
  h.store.actions.commitPrepared(GROUP, { ...h.store.getSnapshot().byGroup[GROUP]!, layout: {
    ...h.store.getSnapshot().byGroup[GROUP]!.layout, tabs: { [tab.id]: { ...tab, preview: true } },
  } })
  const before = h.store.getSnapshot(), token = await h.controller.beginSourceNavigation(B)
  const pending = token.open({ type: 'resource', address: 'dsh-resource://test/two', options: { preview: true } },
    { content: { callbacks: {}, metadata: { document: 2 }, publication: { apply, rollback: vi.fn() } } })
  const reason = new Error('feature unloaded'); token.cancel(reason)
  await expect(pending).rejects.toBe(reason)
  decision.resolve(true); await decision.promise
  expect(h.store.getSnapshot()).toBe(before); expect(apply).not.toHaveBeenCalled(); expect(closed).not.toHaveBeenCalled()
  expect(h.controller.pin(h.target())).toBe(true)
  const newToken = await h.controller.beginSourceNavigation(B)
  expect((await newToken.open({ type: 'resource', address: 'dsh-resource://test/two', options: { preview: true } },
    { content: { metadata: { document: 2 }, callbacks: {} } })).status).toBe('opened')
  expect(Object.keys(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs)).toHaveLength(2)
})

it('replaces an inactive preview beside a pinned tab in one publication without growing the pane', async () => {
  const h = fixture(), closed = vi.fn()
  const preview = await h.open({ onClosed: closed }, { preview: true })
  const fixed = await h.open({}, {}, 'dsh-resource://test/fixed')
  expect(h.controller.pin(h.controller.targetForTab(GROUP, fixed.tabId)!)).toBe(true)
  const fixedRecord = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[fixed.tabId]
  for (const address of ['dsh-resource://test/two', 'dsh-resource://test/three']) {
    h.controller.focus(fixed.tabId)
    const before = h.store.getSnapshot().byGroup[GROUP]!, changed = vi.fn(), apply = vi.fn()
    const unsubscribe = h.store.subscribe(changed)
    try {
      const token = await h.controller.beginSourceNavigation(B)
      const result = await token.open({ type: 'resource', address, options: { preview: true } },
        { content: { metadata: { document: address }, callbacks: {}, publication: { apply, rollback: vi.fn() } } })
      if (result.status !== 'opened') throw new Error('Expected committed native open')
      const after = h.store.getSnapshot().byGroup[GROUP]!
      expect(result.paneId).toBe(preview.paneId)
      expect(Object.values(after.layout.tabs).map(tab => tab.contentId)).toEqual(['dsh-resource://test/fixed', address])
      expect(after.layout.tabs[fixed.tabId]).toBe(fixedRecord)
      expect(after.layout.tabs[result.tabId]).toMatchObject({ preview: true, metadata: { document: address } })
      expect(after.history.entries).toHaveLength(before.history.entries.length + 1)
      expect(changed).toHaveBeenCalledOnce(); expect(apply).toHaveBeenCalledOnce()
    } finally { unsubscribe() }
  }
  expect(preview.occurrence.signal.aborted).toBe(true)
  expect(closed).toHaveBeenCalledOnce()
})

it('reuses the requested pane preview while another pane is active', async () => {
  const h = fixture(), initial = await h.open({}, { preview: true })
  h.store.actions.splitPane(GROUP, initial.paneId)
  const guard = vi.fn(() => false)
  const other = await h.open({ onClose: guard }, { preview: true }, 'dsh-resource://test/other')
  const otherRecord = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[other.tabId]
  expect(h.target().paneId).toBe(other.paneId)
  const token = await h.controller.beginSourceNavigation(B)
  const result = await token.open({ type: 'resource', address: 'dsh-resource://test/two', options: {
    preview: true, paneId: initial.paneId,
  } }, { content: { metadata: { document: 2 }, callbacks: {} } })
  expect(result).toMatchObject({ status: 'opened', paneId: initial.paneId })
  const after = h.store.getSnapshot().byGroup[GROUP]!.layout
  expect(after.tabs[initial.tabId]).toBeUndefined()
  expect(after.tabs[other.tabId]).toBe(otherRecord)
  expect(Object.keys(after.tabs)).toHaveLength(2)
  expect(guard).not.toHaveBeenCalled()
})

it('preserves an inactive dirty preview and pinned selection when replacement is vetoed', async () => {
  const h = fixture(), guard = vi.fn(() => false), closed = vi.fn(), apply = vi.fn()
  const preview = await h.open({ onClose: guard, onClosed: closed }, { preview: true })
  const fixed = await h.open({}, {}, 'dsh-resource://test/fixed')
  h.controller.pin(h.target())
  const before = h.store.getSnapshot(), token = await h.controller.beginSourceNavigation(B)
  expect(await token.open({ type: 'resource', address: 'dsh-resource://test/two', options: { preview: true } },
    { content: { metadata: { document: 2 }, publication: { apply, rollback: vi.fn() } } })).toEqual({ status: 'vetoed' })
  expect(guard).toHaveBeenCalledOnce()
  expect(h.store.getSnapshot()).toBe(before); expect(h.target().tabId).toBe(fixed.tabId)
  expect(preview.occurrence.signal.aborted).toBe(false)
  expect(apply).not.toHaveBeenCalled(); expect(closed).not.toHaveBeenCalled()
})

it('reveals an existing resource without replacing another preview', async () => {
  const h = fixture(), existing = await h.open(), guard = vi.fn(() => false), closed = vi.fn()
  const preview = await h.open({ onClose: guard, onClosed: closed }, { preview: true }, 'dsh-resource://test/two')
  const before = h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[preview.tabId]
  const token = await h.controller.beginSourceNavigation(B)
  const result = await token.open({ type: 'resource', address: ADDRESS, options: { preview: true } })
  expect(result).toMatchObject({ status: 'opened', tabId: existing.tabId })
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[preview.tabId]).toBe(before)
  expect(Object.keys(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs)).toHaveLength(2)
  expect(guard).not.toHaveBeenCalled(); expect(closed).not.toHaveBeenCalled()
})

it.each([true, false])('places a new preview according to measured split availability (%s)', async (canSplit) => {
  const h = fixture(), guard = vi.fn(() => !canSplit), closed = vi.fn()
  const preview = await h.open({ onClose: guard, onClosed: closed }, { preview: true })
  expect(h.controller.adjacentPaneTarget(GROUP, preview.paneId, 'right')).toBeUndefined()
  h.measure(A, () => canSplit)
  const before = h.store.getSnapshot().byGroup[GROUP]!, token = await h.controller.beginSourceNavigation(B)
  const result = await token.open({ type: 'resource', address: 'dsh-resource://test/two', options: {
    preview: true, preferNewPane: true, paneId: preview.paneId, splitDirection: 'right',
  } }, { content: { metadata: { document: 2 }, callbacks: {} } })
  if (result.status !== 'opened') throw new Error('Expected committed native open')
  const after = h.store.getSnapshot().byGroup[GROUP]!
  expect(dockPaneIds(after.layout)).toHaveLength(canSplit ? 2 : 1)
  expect(result.paneId === preview.paneId).toBe(!canSplit)
  expect(after.layout.tabs[preview.tabId]).toBe(canSplit ? before.layout.tabs[preview.tabId] : undefined)
  expect(preview.occurrence.signal.aborted).toBe(!canSplit)
  expect(guard).toHaveBeenCalledTimes(canSplit ? 0 : 1)
  expect(closed).toHaveBeenCalledTimes(canSplit ? 0 : 1)
  expect(after.history.entries).toHaveLength(before.history.entries.length + 1)
})

it('commits content back/forward through the native guard and retains checkpoints without focusing', async () => {
  const h = fixture(), callbacks: SidebarRightContentCallbacks = {
    onNavigate: async (metadata, navigation) => (await navigation.commit({ metadata })).status === 'opened',
  }
  await h.open(callbacks)
  const token = await h.controller.beginSourceNavigation(B, { target: h.target() })
  await token.commit({ metadata: { document: 2 } })
  expect((await h.controller.navigateHistory(h.target(), 'back')).status).toBe('opened')
  const read = () => h.store.getSnapshot().byGroup[GROUP]!.layout.tabs[h.target().tabId!]!
  expect(read()).toMatchObject({ metadata: { document: 1 } })
  expect(h.store.getSnapshot().byGroup[GROUP]!.navigationHistory?.cursor).toBe(0)
  expect((await h.controller.navigateHistory(h.target(), 'forward')).status).toBe('opened')
  const history = h.store.getSnapshot().byGroup[GROUP]!.history
  expect(h.controller.checkpoint(h.target(), { metadata: { document: 3 }, title: 'checkpoint' })).toBe(true)
  expect(h.store.getSnapshot().byGroup[GROUP]!.history).toBe(history)
  expect(read()).toMatchObject({ metadata: { document: 3 } })
  expect(h.store.getSnapshot().byGroup[GROUP]!.navigationHistory?.cursor).toBe(1)
})

it('reveals and pins an existing preview with content in one reversible native entry', async () => {
  const h = fixture(), first = await h.controller.beginSourceNavigation(B)
  const opened = await first.open({ type: 'resource', address: ADDRESS, options: { preview: true } },
    { content: { metadata: { document: 1 }, callbacks: {} } })
  if (opened.status !== 'opened') throw new Error('Expected committed native open')
  h.store.actions.splitPane(GROUP)
  h.store.actions.setExpanded(GROUP, false)
  const before = h.store.getSnapshot().byGroup[GROUP]!
  const target = h.controller.targetForTab(GROUP, opened.tabId)!
  h.openWithFocus.mockClear(); h.focus.mockClear()
  const token = await h.controller.beginSourceNavigation(B, { target })
  expect((await token.commit({ metadata: { document: 2 }, pin: true, reveal: true })).status).toBe('opened')
  const after = h.store.getSnapshot().byGroup[GROUP]!
  expect(after.layout).toMatchObject({ expanded: true, activePaneId: opened.paneId,
    nodes: { [opened.paneId]: { activeTabId: opened.tabId } },
    tabs: { [opened.tabId]: { metadata: { document: 2 }, pinned: true, preview: false } } })
  expect(after.history.cursor).toBe(before.history.cursor + 1)
  expect(after.history.entries).toHaveLength(before.history.entries.length + 1)
  expect(h.openWithFocus).toHaveBeenCalledOnce(); expect(h.focus).toHaveBeenCalledWith(opened.paneId)
  h.controller._undo()
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout).toEqual(before.layout)
  h.controller._redo()
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout).toEqual(after.layout)
})

it.each([true, false])('preserves focus and tab flags when content commit omits reveal and pin (preview=%s)', async (preview) => {
  const h = fixture(), first = await h.controller.beginSourceNavigation(B)
  const opened = await first.open({ type: 'resource', address: ADDRESS, options: { preview } },
    { content: { metadata: { document: 1 }, callbacks: {} } })
  if (opened.status !== 'opened') throw new Error('Expected committed native open')
  h.store.actions.splitPane(GROUP)
  h.store.actions.setExpanded(GROUP, false)
  const before = h.store.getSnapshot().byGroup[GROUP]!.layout
  h.openWithFocus.mockClear()
  const token = await h.controller.beginSourceNavigation(B, { target: h.controller.targetForTab(GROUP, opened.tabId)! })
  expect((await token.commit({ metadata: { document: 2 } })).status).toBe('opened')
  const after = h.store.getSnapshot().byGroup[GROUP]!.layout
  expect(after.expanded).toBe(false); expect(after.activePaneId).toBe(before.activePaneId)
  expect(after.tabs[opened.tabId]).toMatchObject({ preview, pinned: before.tabs[opened.tabId]!.pinned })
  expect(h.openWithFocus).not.toHaveBeenCalled()
})

it.each(['veto', 'stale', 'rollback'] as const)('leaves selection unchanged when existing content reveal ends with %s', async (outcome) => {
  const h = fixture(), opened = await h.open({ onClose: () => outcome !== 'veto' })
  h.store.actions.splitPane(GROUP)
  h.store.actions.setExpanded(GROUP, false)
  const token = await h.controller.beginSourceNavigation(B, { target: h.controller.targetForTab(GROUP, opened.tabId)! })
  if (outcome === 'stale') h.store.actions.setMode(GROUP, 'fullscreen')
  const before = h.store.getSnapshot(), apply = vi.fn(() => { throw new Error('apply failed') }), rollback = vi.fn()
  h.openWithFocus.mockClear(); h.focus.mockClear()
  const result = token.commit({ metadata: { document: 2 }, pin: true, reveal: true }, { apply, rollback })
  if (outcome === 'rollback') {
    await expect(result).rejects.toThrow('apply failed')
    expect(rollback).toHaveBeenCalledOnce()
  } else {
    expect((await result).status).toBe(outcome === 'veto' ? 'vetoed' : 'stale')
    expect(apply).not.toHaveBeenCalled(); expect(h.openWithFocus).not.toHaveBeenCalled()
  }
  expect(h.store.getSnapshot()).toBe(before); expect(h.focus).not.toHaveBeenCalled()
})

it('waits for late restoration, aborts unloaded preparation, and only notifies real removal', async () => {
  const h = fixture(), old = Promise.withResolvers<never>(), restored = vi.fn(), closed = vi.fn(), apply = vi.fn()
  await h.controller.openToTarget({ type: 'resource', address: ADDRESS }, h.target(), { sourceSessionId: B, content: { metadata: { document: 1 } } })
  const tabId = h.target().tabId!
  expect(h.controller.contentStatus.getSnapshot().get(tabId)).toBe('unavailable')
  let previous: SidebarRightRestoreContext | undefined
  const remove = h.controller.registerContentRestorer('feature', (context) => { previous = context; return old.promise })
  await vi.waitFor(() => { expect(previous).toBeDefined() })
  expect(previous?.sourceSessionId).toBe(B)
  remove(); expect(previous?.signal.aborted).toBe(true)
  h.controller.registerContentRestorer('feature', () => ({ callbacks: { onRestored: restored, onClosed: closed }, publication: { apply, rollback: vi.fn() } }))
  await vi.waitFor(() => { expect(restored).toHaveBeenCalledOnce() })
  expect(apply).toHaveBeenCalledOnce()
  old.resolve(undefined as never); await old.promise
  expect(h.controller.contentStatus.getSnapshot().get(tabId)).toBe('ready')
  expect(await h.controller.requestClose(h.target())).toBe('closed')
  expect(closed).toHaveBeenCalledOnce()
  h.controller.dispose(); expect(closed).toHaveBeenCalledOnce()
})

it('rejects a source change that disappears while dirty confirmation awaits', async () => {
  const h = fixture(), decision = Promise.withResolvers<boolean>(), apply = vi.fn()
  await h.open({ onClose: () => decision.promise })
  const before = h.store.getSnapshot(), token = await h.controller.beginSourceNavigation(B, { target: h.target() })
  const pending = token.commit({ metadata: { document: 2 }, sourceSessionId: A }, { apply, rollback: vi.fn() })
  await Promise.resolve()
  h.catalog.set({ ...h.catalog.getSnapshot(), byId: { [B]: h.catalog.getSnapshot().byId[B]! }, ids: [B] })
  expect(await pending).toEqual({ status: 'stale' })
  decision.resolve(true); await decision.promise
  expect(h.store.getSnapshot()).toBe(before); expect(apply).not.toHaveBeenCalled()
})

it('publishes replacement membership and prepared callbacks before source-release observers', async () => {
  const h = fixture(), errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const initial = await h.open()
    let duringRelease: unknown
    initial.occurrence.signal.addEventListener('abort', () => {
      h.catalog.set({ ...h.catalog.getSnapshot() })
      const tab = Object.values(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs)[0]!
      duringRelease = h.controller.contentStatus.getSnapshot().get(tab.id)
    }, { once: true })
    const token = await h.controller.beginSourceNavigation(B)
    const result = await token.open({ type: 'resource', address: 'dsh-resource://test/replacement',
      options: { replaceTab: initial.tabId } }, { content: { metadata: { document: 2 }, callbacks: {} } })
    expect(result.status).toBe('opened')
    expect(initial.occurrence.signal.aborted).toBe(true)
    expect(duringRelease).toBe('ready')
    expect(errors).not.toHaveBeenCalled()
  } finally { errors.mockRestore() }
})

it('reconciles each shared-store group after its occurrences synchronize, retaining other restorations', async () => {
  const h = fixture(), errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const pending = Promise.withResolvers<SidebarRightRestoredContent | undefined>()
  try {
    await h.controller.openToTarget({ type: 'resource', address: ADDRESS }, h.target(),
      { sourceSessionId: B, content: { metadata: { document: 1 } } })
    const pendingTab = h.target().tabId!
    let restoring: SidebarRightRestoreContext | undefined
    h.controller.registerContentRestorer('feature', (context) => { restoring = context; return pending.promise })
    await vi.waitFor(() => { expect(restoring).toBeDefined() })
    const otherGroup = workspaceLayoutGroup('two' as WorkspaceId)
    disposers.push(h.adoptGroup(otherGroup, h.store))
    h.bind(A, otherGroup)
    h.store.actions.open(otherGroup)
    const opened = await h.open()
    expect(opened.occurrence.groupId).toBe(otherGroup)
    expect(h.controller.targetForTab(otherGroup, opened.tabId)?.occurrence).toBe(opened.occurrence)
    expect(h.controller.contentStatus.getSnapshot().get(opened.tabId)).toBe('ready')
    expect(restoring?.signal.aborted).toBe(false)
    expect(h.controller.contentStatus.getSnapshot().get(pendingTab)).toBe('pending')
    pending.resolve({ callbacks: {} })
    await vi.waitFor(() => { expect(h.controller.contentStatus.getSnapshot().get(pendingTab)).toBe('ready') })
    expect(errors).not.toHaveBeenCalled()
  } finally { pending.resolve(undefined); errors.mockRestore() }
})

it('permits a retired navigation lease to cancel while its occurrence is replaced', async () => {
  const h = fixture(), canceled = vi.fn(), failures: unknown[] = []
  const first = await h.controller.beginSourceNavigation(B)
  const initial = await first.open({ type: 'resource', address: ADDRESS }, { content: { metadata: { document: 1 }, callbacks: {} } })
  if (initial.status !== 'opened') throw new Error('Expected committed native open')
  initial.occurrence.signal.addEventListener('abort', () => {
    try { first.cancel(); canceled() }
    catch (error) { failures.push(error) }
  }, { once: true })
  const next = await h.controller.beginSourceNavigation(B)
  const result = await next.open({ type: 'resource', address: 'dsh-resource://test/next',
    options: { replaceTab: initial.tabId } }, { content: { metadata: { document: 2 }, callbacks: {} } })
  expect(result.status).toBe('opened')
  expect(failures).toEqual([])
  expect(canceled).toHaveBeenCalledOnce()
  expect(first.signal.aborted).toBe(true)
})

it.each(['left', 'right'] as const)('opens prepared content to the %s in one native publication', async (splitDirection) => {
  const h = fixture(), initial = await h.open()
  const before = h.store.getSnapshot().byGroup[GROUP]!, changed = vi.fn(), apply = vi.fn()
  h.store.subscribe(changed)
  const token = await h.controller.beginSourceNavigation(B)
  const result = await token.open({ type: 'resource', address: 'dsh-resource://test/directional', options: {
    paneId: initial.paneId, preferNewPane: true, splitDirection,
  } }, { content: { metadata: { document: 2 }, callbacks: {}, publication: { apply, rollback: vi.fn() } } })
  if (result.status !== 'opened') throw new Error('Expected committed native open')
  const after = h.store.getSnapshot().byGroup[GROUP]!, root = after.layout.nodes[after.layout.rootId]!
  expect(root.kind).toBe('split')
  if (root.kind !== 'split') throw new Error('Expected split root')
  expect(root.axis).toBe('row')
  expect(dockPaneIds(after.layout)).toEqual(splitDirection === 'left'
    ? [result.paneId, initial.paneId] : [initial.paneId, result.paneId])
  expect(after.layout.tabs[result.tabId]).toMatchObject({ sourceSessionId: B, metadata: { document: 2 } })
  expect(after.history.entries).toHaveLength(before.history.entries.length + 1)
  expect(changed).toHaveBeenCalledOnce()
  expect(apply).toHaveBeenCalledExactlyOnceWith({ groupId: GROUP, sourceSessionId: B, tabId: result.tabId, paneId: result.paneId })
  expect(initial.occurrence.signal.aborted).toBe(false)
  h.controller._undo()
  expect(h.store.getSnapshot().byGroup[GROUP]!.layout).toEqual(before.layout)
})

it('navigates committed destinations across tabs without rerunning unchanged feature content', async () => {
  const h = fixture(), onNavigate = vi.fn(), guard = vi.fn(() => false)
  const a = await h.open({ onNavigate, onClose: guard })
  const b = await h.open({}, {}, 'dsh-resource://test/two')
  expect((await h.controller.navigateHistory(h.target(), 'back'))).toMatchObject({ status: 'opened', tabId: a.tabId })
  expect(h.target().tabId).toBe(a.tabId)
  expect(onNavigate).not.toHaveBeenCalled(); expect(guard).not.toHaveBeenCalled()
  expect((await h.controller.navigateHistory(h.target(), 'forward'))).toMatchObject({ status: 'opened', tabId: b.tabId })
  const history = h.store.getSnapshot().byGroup[GROUP]!.navigationHistory!
  expect(history.entries).toHaveLength(2); expect(history.cursor).toBe(1)
  await h.controller.navigateHistory(h.target(), 'back')
  await h.open({}, {}, 'dsh-resource://test/three')
  expect(h.store.getSnapshot().byGroup[GROUP]!.navigationHistory!.entries.map(tab => tab.id)).not.toContain(b.tabId)
})

it('skips removed destinations and leaves the cursor unchanged after a vetoed content replay', async () => {
  const h = fixture()
  const a = await h.open({ onNavigate: () => false })
  await (await h.controller.beginSourceNavigation(B, { target: h.target() })).commit({ metadata: { document: 2 } })
  const b = await h.open({}, {}, 'dsh-resource://test/two')
  await h.controller.requestClose(h.controller.targetForTab(GROUP, b.tabId)!)
  const before = h.store.getSnapshot()
  expect((await h.controller.navigateHistory(h.target(), 'back')).status).toBe('opened')
  expect(h.target().tabId).toBe(a.tabId)
  const selected = h.store.getSnapshot()
  expect((await h.controller.navigateHistory(h.target(), 'back')).status).toBe('vetoed')
  expect(h.store.getSnapshot()).toBe(selected)
  expect(selected).not.toBe(before)
})
