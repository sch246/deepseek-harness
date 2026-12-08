/** Native group ownership preserves exact source and commits one prepared tree. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSidebarRightController } from '../src/client/service.ts'
import type { SidebarRightContentDestination } from '../src/client/content.ts'
import { createSidebarRightStore } from '../src/client/stores.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import { SidebarRightSelectionOwner } from '../src/client/selection.ts'
import { sessionLayoutGroup, workspaceLayoutGroup } from '../src/client/layout-group.ts'
import { inheritSessionSidebarLayout, inspectSidebarLayout, sidebarPersistence, legacySidebarPersistence } from '../src/client/persistence.ts'
import type { PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'

const A = 'source-a' as SessionId
const B = 'source-b' as SessionId
const CHILD = 'source-child' as SessionId
const GROUP = workspaceLayoutGroup('workspace-one' as WorkspaceId)
const ADDRESS = 'dsh-resource://file/source-child/report.txt'

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    clear: () => { values.clear() },
  })
})
const disposers: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.unstubAllGlobals()
})

function fixture() {
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  const tabs = new SidebarRightTabRegistry(ctx)
  tabs.register({ id: 'guide', kind: 'guide', title: () => 'guide' })
  tabs.register({ id: 'text', kind: 'text', title: () => 'report', patterns: ['dsh-resource://file/**'] })
  const seed = () => ({ kind: 'guide', title: 'guide' })
  const handle = createSidebarRightStore(seed, () => A)
  const store = handle.create()
  const { controller, adoptGroup, bind, show } = createSidebarRightController(tabs, vi.fn(), {
    seed, autoFullscreen: () => false, openWithFocus: (_source, apply) => { apply() },
    closeWithFocus: (_source, _pane, apply) => { apply() },
  })
  disposers.push(() => { controller.dispose() })
  disposers.push(adoptGroup(GROUP, store))
  bind(A, GROUP)
  bind(B, GROUP)
  store.actions.open(GROUP)
  show(A)
  return { tabs, store, handle, controller, bind, show, adoptGroup }
}

it('retains the same native layout and occurrence across same-workspace Session selection', () => {
  const h = fixture()
  h.controller.openResource(ADDRESS)
  const before = h.store.getSnapshot().byGroup[GROUP]!
  const first = Object.values(before.layout.tabs)[0]!
  const occurrence = h.controller.tabDomain.occurrence(A, first)
  h.show(B)
  h.store.actions.open(GROUP)
  expect(h.store.getSnapshot().byGroup[GROUP]).toBe(before)
  expect(h.controller.tabDomain.occurrence(A, first)).toBe(occurrence)
  expect(occurrence.signal.aborted).toBe(false)
  expect(h.controller.targetForTab(GROUP, first.id)?.sessionId).toBe(B)
  expect(h.controller.openTabs.getSnapshot()).toEqual([expect.objectContaining({ groupId: GROUP, sourceSessionId: A })])
})

it('captures the existing neighbor active occurrence and revision without publishing a layout change', () => {
  const h = fixture()
  h.store.actions.setExpanded(GROUP, true)
  const source = h.controller.commandTarget(null)!
  const neighbor = h.controller.split(source.paneId)!
  h.controller.openResource(ADDRESS, { paneId: neighbor })
  const expected = h.controller.targetForPane(GROUP, neighbor)!
  const before = h.store.getSnapshot()
  const saved = localStorage.getItem(`${sidebarPersistence}.${GROUP}`)
  const changed = vi.fn()
  disposers.push(h.store.subscribe(changed))
  const target = h.controller.adjacentPaneTarget(GROUP, source.paneId, 'right')
  expect(target).toEqual(expected)
  expect(target?.occurrence).toBe(expected.occurrence)
  expect(target?.navigationRevision).toBe(expected.occurrence?.navigation.getSnapshot().revision)
  expect(h.store.getSnapshot()).toBe(before)
  expect(localStorage.getItem(`${sidebarPersistence}.${GROUP}`)).toBe(saved)
  expect(changed).not.toHaveBeenCalled()
  h.show(B)
  expect(h.controller.adjacentPaneTarget(GROUP, source.paneId, 'right')?.sessionId).toBe(B)
  h.controller.openResource(ADDRESS, { paneId: neighbor })
  expect(h.controller.adjacentPaneTarget(GROUP, source.paneId, 'right')?.navigationRevision)
    .toBeGreaterThan(target!.navigationRevision!)
})

it('returns no adjacent target for unavailable ownership, missing panes or floating origins', () => {
  const h = fixture()
  const source = h.controller.commandTarget(null)!
  expect(h.controller.adjacentPaneTarget(GROUP, source.paneId, 'right')).toBeUndefined()
  expect(h.controller.adjacentPaneTarget(GROUP, 'missing' as PaneId, 'right')).toBeUndefined()
  const unowned = workspaceLayoutGroup('unowned' as WorkspaceId)
  expect(h.controller.adjacentPaneTarget(unowned, source.paneId, 'right')).toBeUndefined()
  h.controller.openResource(ADDRESS)
  const target = h.controller.commandTarget(null)!
  h.controller.float(target.tabId!)
  const floating = h.controller.targetForTab(GROUP, target.tabId!)!
  expect(h.controller.adjacentPaneTarget(GROUP, floating.paneId, 'left')).toBeUndefined()
})

it('publishes a prepared child source and feature state in one authoritative native store commit', async () => {
  const h = fixture()
  h.show(B)
  const before = h.store.getSnapshot().byGroup[GROUP]
  const changed = vi.fn()
  const release = h.store.subscribe(changed)
  const apply = vi.fn((destination: SidebarRightContentDestination) => {
    expect(h.store.getSnapshot().byGroup[GROUP]).toBe(before)
    expect(destination.sourceSessionId).toBe(CHILD)
    expect(destination.groupId).toBe(GROUP)
  })
  const result = await h.controller.openToTarget({ type: 'resource', address: ADDRESS }, h.controller.commandTarget(null)!, {
    sourceSessionId: CHILD, content: { metadata: { document: 'report' }, publication: { apply, rollback: vi.fn() } },
  })
  expect(result.status).toBe('opened')
  if (result.status !== 'opened') throw new Error('Expected a committed native open')
  expect(result.sessionId).toBe(CHILD)
  expect(result.occurrence.sessionId).toBe(CHILD)
  expect(result.occurrence.groupId).toBe(GROUP)
  expect(apply).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledOnce()
  expect(h.store.getSnapshot().byGroup[GROUP]?.layout.tabs[result.tabId]).toMatchObject({
    sourceSessionId: CHILD, metadata: { document: 'report' }, navigation: { address: ADDRESS, revision: 1 },
  })
  release()
})

it('keeps shared dirty content when selection changes while confirmation is pending', async () => {
  const h = fixture()
  const closed = vi.fn()
  const decision = Promise.withResolvers<boolean>()
  h.controller.openResource(ADDRESS)
  const target = h.controller.commandTarget(null)!
  const before = h.store.getSnapshot().byGroup[GROUP]
  h.controller.registerCloseGuard('text', (source) => { expect(source).toBe(A); return decision.promise }, { onClosed: closed })
  const pending = h.controller.requestClose(target)
  h.show(B)
  expect(await pending).toBe('stale')
  decision.resolve(true)
  await decision.promise
  expect(h.store.getSnapshot().byGroup[GROUP]).toBe(before)
  expect(closed).not.toHaveBeenCalled()
  expect(target.occurrence?.signal.aborted).toBe(false)
})

it('notifies prepared content only after actual removal, never on native provider disposal', async () => {
  const h = fixture()
  const onClosed = vi.fn()
  const onClose = vi.fn(async () => false)
  const result = await h.controller.openToTarget({ type: 'resource', address: ADDRESS }, h.controller.commandTarget(null)!, {
    content: { callbacks: { onClose, onClosed } },
  })
  expect(result.status).toBe('opened')
  const target = h.controller.commandTarget(null)!
  expect(await h.controller.requestClose(target)).toBe('vetoed')
  expect(onClose).toHaveBeenCalledOnce()
  expect(onClosed).not.toHaveBeenCalled()
  h.controller.dispose()
  expect(onClosed).not.toHaveBeenCalled()
})

it('qualifies ids across groups even when both records use the same source Session', () => {
  const h = fixture()
  h.controller.openResource(ADDRESS)
  const first = h.controller.commandTarget(null)!.tabId!
  const secondGroup = workspaceLayoutGroup('workspace-two' as WorkspaceId)
  disposers.push(h.adoptGroup(secondGroup, h.store))
  h.bind(A, secondGroup)
  h.store.actions.open(secondGroup)
  h.show(A)
  h.controller.openResource(ADDRESS)
  const second = h.controller.commandTarget(null)!.tabId!
  expect(first).not.toBe(second)
  expect(h.controller.tabDomain.occurrence(A, { id: first }).groupId).toBe(GROUP)
  expect(h.controller.tabDomain.occurrence(A, { id: second }).groupId).toBe(secondGroup)
})

it('cold-restores source and metadata without rewriting saved bytes during load', async () => {
  const h = fixture()
  await h.controller.openToTarget({ type: 'resource', address: ADDRESS }, h.controller.commandTarget(null)!, {
    sourceSessionId: CHILD, content: { metadata: { document: 'report' } },
  })
  const key = `${sidebarPersistence}.${GROUP}`
  const before = localStorage.getItem(key)
  const read = inspectSidebarLayout(GROUP)
  expect(read.status).toBe('saved')
  const cold = createSidebarRightStore(() => ({ kind: 'guide', title: 'guide' }), () => B)
  expect(cold.loadGroup(GROUP).status).toBe('saved')
  const restored = Object.values(cold.create().getSnapshot().byGroup[GROUP]!.layout.tabs)[0]!
  expect(restored.sourceSessionId).toBe(CHILD)
  expect(restored.metadata).toEqual({ document: 'report' })
  expect(localStorage.getItem(key)).toBe(before)
})

function legacy() {
  return { bySession: { [A]: { minted: 2, layout: {
    nodes: { pane1: { id: 'pane1', kind: 'pane', host: 'dock', tabs: ['tab2'], activeTabId: 'tab2' } },
    tabs: { tab2: { id: 'tab2', kind: 'browser', contentId: 'dsh-page://browser/original', title: 'saved' } },
    rootId: 'pane1', activePaneId: 'pane1', floats: [], expanded: true, mode: 'push',
  } } } }
}

it('inherits exactly one default Session v1 record with qualified cross-references and retained provider key', () => {
  const raw = JSON.stringify(legacy())
  localStorage.setItem(`${legacySidebarPersistence}.${A}`, raw)
  const group = sessionLayoutGroup(A)
  const read = inheritSessionSidebarLayout(A, group)
  expect(read.status).toBe('saved')
  if (read.status !== 'saved') throw new Error('Expected valid legacy inheritance')
  const tab = Object.values(read.surface.layout.tabs)[0]!
  expect(tab).toMatchObject({ sourceSessionId: A, legacyTabId: 'tab2', contentId: 'dsh-page://browser/original' })
  expect(tab.id).toBe(`${encodeURIComponent(group)}~tab2`)
  expect(read.surface.layout.nodes[read.surface.layout.activePaneId]).toMatchObject({ tabs: [tab.id], activeTabId: tab.id })
  expect(localStorage.getItem(`${legacySidebarPersistence}.${A}`)).toBe(raw)
  expect(localStorage.getItem(`${sidebarPersistence}.${group}`)).toBeNull()
})

it('does not replace invalid current data with an otherwise valid predecessor', () => {
  const group = sessionLayoutGroup(A)
  const raw = JSON.stringify(legacy())
  localStorage.setItem(`${legacySidebarPersistence}.${A}`, raw)
  localStorage.setItem(`${sidebarPersistence}.${group}`, 'invalid-current')
  expect(inheritSessionSidebarLayout(A, group).status).toBe('invalid')
  expect(localStorage.getItem(`${sidebarPersistence}.${group}`)).toBe('invalid-current')
  expect(localStorage.getItem(`${legacySidebarPersistence}.${A}`)).toBe(raw)
})

it('does not inherit a Session predecessor when workspace mode reads its group', () => {
  localStorage.setItem(`${legacySidebarPersistence}.${A}`, JSON.stringify(legacy()))
  expect(inspectSidebarLayout(GROUP).status).toBe('missing')
})

it('keeps ownership pending without creating a temporary Session group, including provider failures', async () => {
  const owner = new SidebarRightSelectionOwner('workspace')
  disposers.push(() => { owner.dispose() })
  owner.select(A)
  expect(owner.source.getSnapshot()).toEqual({ status: 'pending', sessionId: A })
  const revision = createSnapshotStore(0)
  const result = Promise.withResolvers<never>()
  owner.provide({ revision, resolve: () => result.promise })
  result.reject(new Error('Unknown source'))
  await vi.waitFor(() => { expect(owner.source.getSnapshot().status).toBe('unavailable') })
  expect(owner.source.getSnapshot()).not.toHaveProperty('groupId')
})

it('ignores late resolution after a fast selection switch and uses only an explicit resolved-none fallback', async () => {
  const owner = new SidebarRightSelectionOwner('workspace')
  disposers.push(() => { owner.dispose() })
  const first = Promise.withResolvers<{ status: 'workspace'; workspaceId: WorkspaceId }>()
  const revision = createSnapshotStore(0)
  owner.provide({ revision, resolve: source => source === A ? first.promise : Promise.resolve({ status: 'none' }) })
  owner.select(A)
  await Promise.resolve()
  owner.select(B)
  await vi.waitFor(() => { expect(owner.source.getSnapshot().status).toBe('ready') })
  expect(owner.source.getSnapshot()).toEqual({ status: 'ready', sessionId: B, groupId: sessionLayoutGroup(B) })
  first.resolve({ status: 'workspace', workspaceId: 'late-workspace' as WorkspaceId })
  await first.promise
  expect(owner.source.getSnapshot()).toEqual({ status: 'ready', sessionId: B, groupId: sessionLayoutGroup(B) })
})

it('keeps resource sources while the guide follows the selected Session without a layout write', () => {
  const h = fixture()
  h.tabs.register({ id: 'terminal', kind: 'terminal', multiple: true, title: () => 'terminal' })
  h.controller.openTab('guide')
  const guide = Object.values(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs)[0]!
  const oldGuide = h.controller.tabDomain.occurrenceById(guide.id)
  const before = h.store.getSnapshot().byGroup[GROUP]
  const stored = localStorage.getItem(`${sidebarPersistence}.${GROUP}`)
  h.bind(B, GROUP)
  h.show(B)
  expect(h.store.getSnapshot().byGroup[GROUP]).toBe(before)
  expect(localStorage.getItem(`${sidebarPersistence}.${GROUP}`)).toBe(stored)
  expect(oldGuide.signal.aborted).toBe(true)
  const newGuide = h.controller.tabDomain.occurrenceById(guide.id)
  expect(newGuide.sessionId).toBe(B)
  oldGuide.tabActions.openTab('terminal')
  expect(Object.values(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs)).toHaveLength(1)
  newGuide.tabActions.openTab('terminal')
  const terminal = Object.values(h.store.getSnapshot().byGroup[GROUP]!.layout.tabs).find(tab => tab.kind === 'terminal')!
  expect(terminal.sourceSessionId).toBe(B)
  h.bind(A, GROUP)
  h.show(A)
  expect(h.controller.tabDomain.occurrenceById(terminal.id).sessionId).toBe(B)
})
