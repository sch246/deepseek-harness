/** Group recovery retains exact business sources before resource-body rendering. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { getSplit } from '@deepseek-ai/dsh-client-ui-dockkit'
import { createSidebarRightStore } from '../src/client/stores.ts'
import { createSidebarRightController } from '../src/client/service.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import { sessionLayoutGroup } from '../src/client/layout-group.ts'
import { clearSidebarLayout, invalidSidebarPersistence, sidebarPersistence } from '../src/client/persistence.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
function storage() {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  })
  return values
}
const sessionId = 'first' as SessionId
const GROUP = sessionLayoutGroup(sessionId)
const OTHER = sessionLayoutGroup('second' as SessionId)
const seed = () => ({ kind: 'guide', title: 'Start' })

it('restores native groups into one root store with independent surfaces and fresh undo histories', () => {
  storage()
  const first = createSidebarRightStore(seed, () => sessionId).create()
  let file!: TabId
  first.actions.openContent(GROUP, { kind: 'text', contentId: 'file:a', title: 'a' }, (id) => { file = id })
  first.actions.splitPane(GROUP)
  let floating!: TabId
  first.actions.openContent(GROUP, { kind: 'text', contentId: 'file:b', title: 'b' }, (id) => { floating = id })
  first.actions.floatTab(GROUP, floating, { x: 20, y: 30, width: 480, height: 320 })
  const split = Object.values(first.getSnapshot().byGroup[GROUP]!.layout.nodes).find(node => node.kind === 'split')!
  first.actions.resizeSplit(GROUP, split.id, [0.3, 0.7])
  first.actions.focusTab(GROUP, file)
  first.actions.setMode(GROUP, 'fullscreen')
  first.actions.open(OTHER)
  const saved = first.getSnapshot()
  const handle = createSidebarRightStore(seed, () => sessionId)
  handle.loadGroup(GROUP)
  handle.loadGroup(OTHER)
  const restored = handle.create()
  expect(handle.create()).toBe(restored)
  const recovered = { byGroup: Object.fromEntries(Object.entries(saved.byGroup)
    .map(([id, surface]) => [id, { ...surface, navigationHistory: undefined, history: { entries: [], cursor: 0 } }])) }
  expect(restored.getSnapshot()).toEqual(recovered)
  restored.actions.undo(GROUP)
  restored.actions.redo(GROUP)
  expect(restored.getSnapshot()).toEqual(recovered)
  restored.actions.setExpanded(GROUP, false)
  const cold = createSidebarRightStore(seed)
  expect(cold.loadGroup(GROUP)).toMatchObject({ status: 'saved', surface: { layout: { expanded: false } } })
  clearSidebarLayout(GROUP)
  expect(createSidebarRightStore(seed).loadGroup(GROUP).status).toBe('missing')
  expect(createSidebarRightStore(seed).loadGroup(OTHER).status).toBe('saved')
})

it('pins restored source records during adoption before the first render or mutation', async () => {
  storage()
  const first = createSidebarRightStore(seed, () => sessionId).create()
  let file!: TabId
  const address = 'dsh-resource://file/session/first/a.txt'
  first.actions.openContent(GROUP, { kind: 'text', contentId: address, title: 'a' }, (id) => { file = id })
  const ctx = new Context(), pin = vi.fn()
  const { controller, adoptGroup } = createSidebarRightController(new SidebarRightTabRegistry(ctx), pin, {
    seed, autoFullscreen: () => false, openWithFocus: (_session, open) => { open() },
    closeWithFocus: (_session, _pane, close) => { close() },
  })
  const handle = createSidebarRightStore(seed)
  handle.loadGroup(GROUP)
  const restored = handle.create(), release = adoptGroup(GROUP, restored)
  try {
    const occurrence = controller.tabDomain.occurrence(sessionId, { id: file })
    expect(controller.tabsIn(sessionId)).toMatchObject([{ id: file, sourceSessionId: sessionId, contentId: address }])
    expect(pin).toHaveBeenCalledExactlyOnceWith(address, occurrence.signal)
    restored.actions.closeTab(GROUP, file)
    expect(occurrence.signal.aborted).toBe(true)
  } finally { release(); controller.dispose(); await ctx.fiber.dispose() }
})

it('archives corrupt bytes once and restores later valid layout interactions after reload', () => {
  const values = storage()
  const raw = ' {broken\n  '
  const key = `${sidebarPersistence}.${GROUP}`
  const backupKey = `${invalidSidebarPersistence}.${GROUP}`
  values.set(key, raw)
  const handle = createSidebarRightStore(seed, () => sessionId)
  expect(handle.loadGroup(GROUP).status).toBe('missing')
  expect(handle.create().getSnapshot()).toEqual({ byGroup: {} })
  expect(values.get(key)).toBe(raw)
  expect(values.has(backupKey)).toBe(false)
  values.set(key, '{changed-in-another-window')
  const instance = handle.create()
  instance.actions.setExpanded(GROUP, true)
  instance.actions.splitPane(GROUP)
  instance.actions.setMode(GROUP, 'fullscreen')
  expect(values.get(backupKey)).toBe(raw)
  const refreshed = createSidebarRightStore(seed, () => sessionId)
  expect(refreshed.loadGroup(GROUP).status).toBe('saved')
  const surface = instance.getSnapshot().byGroup[GROUP]
  expect(refreshed.create().getSnapshot().byGroup[GROUP]).toEqual({ ...surface,
    history: { entries: [], cursor: 0 } })
  clearSidebarLayout(GROUP)
  expect(values.get(backupKey)).toBe(raw)
})

it('keeps the first archive when another invalid current record is replaced', () => {
  const values = storage()
  const backupKey = `${invalidSidebarPersistence}.${GROUP}`
  values.set(backupKey, '{first-invalid')
  values.set(`${sidebarPersistence}.${GROUP}`, '{later-invalid')
  const handle = createSidebarRightStore(seed, () => sessionId)
  handle.loadGroup(GROUP)
  handle.create().actions.setExpanded(GROUP, true)
  expect(values.get(backupKey)).toBe('{first-invalid')
  expect(createSidebarRightStore(seed).loadGroup(GROUP).status).toBe('saved')
})

it('keeps rejected bytes when archiving fails and retries on a later layout change', () => {
  const values = storage()
  const raw = '{broken'
  const key = `${sidebarPersistence}.${GROUP}`
  const backupKey = `${invalidSidebarPersistence}.${GROUP}`
  values.set(key, raw)
  const handle = createSidebarRightStore(seed, () => sessionId)
  handle.loadGroup(GROUP)
  const failure = new Error('Archive storage full')
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw failure })
  const instance = handle.create()
  instance.actions.setExpanded(GROUP, true)
  expect(instance.getSnapshot().byGroup[GROUP]?.layout.expanded).toBe(true)
  expect(error).toHaveBeenCalledExactlyOnceWith('Sidebar layout persistence failed:', failure)
  expect(write).toHaveBeenCalledExactlyOnceWith(backupKey, raw)
  expect(values.get(key)).toBe(raw)
  expect(values.has(backupKey)).toBe(false)
  instance.actions.setMode(GROUP, 'fullscreen')
  expect(values.get(backupKey)).toBe(raw)
  expect(createSidebarRightStore(seed).loadGroup(GROUP)).toMatchObject({ status: 'saved', surface: { layout: { mode: 'fullscreen' } } })
})

it('retains the archive after a current-layout write failure and retries without overwriting it', () => {
  const values = storage()
  const raw = '{broken'
  const key = `${sidebarPersistence}.${GROUP}`
  const backupKey = `${invalidSidebarPersistence}.${GROUP}`
  values.set(key, raw)
  const handle = createSidebarRightStore(seed, () => sessionId)
  handle.loadGroup(GROUP)
  const failure = new Error('Layout storage full')
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key === backupKey) values.set(key, value)
    else throw failure
  })
  const instance = handle.create()
  instance.actions.setExpanded(GROUP, true)
  expect(error).toHaveBeenCalledExactlyOnceWith('Sidebar layout persistence failed:', failure)
  expect(values.get(backupKey)).toBe(raw)
  expect(values.get(key)).toBe(raw)
  write.mockRestore()
  const retry = vi.spyOn(localStorage, 'setItem')
  instance.actions.setExpanded(GROUP, false)
  expect(retry).toHaveBeenCalledTimes(1)
  expect(retry.mock.calls[0]?.[0]).toBe(key)
  expect(createSidebarRightStore(seed).loadGroup(GROUP)).toMatchObject({ status: 'saved', surface: { layout: { expanded: false } } })
  expect(values.get(backupKey)).toBe(raw)
})

it('contains storage write failures for an independent usable group', () => {
  storage()
  const handle = createSidebarRightStore(seed, () => sessionId)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage full') })
  handle.create().actions.setExpanded(OTHER, true)
  expect(handle.create().getSnapshot().byGroup[OTHER]?.layout.expanded).toBe(true)
})

it('persists clamped divider positions and permits recovery', () => {
  storage()
  const instance = createSidebarRightStore(seed, () => sessionId).create()
  instance.actions.setExpanded(GROUP, true)
  instance.actions.splitPane(GROUP)
  const split = getSplit(instance.getSnapshot().byGroup[GROUP]!.layout, instance.getSnapshot().byGroup[GROUP]!.layout.rootId)
  instance.actions.resizeSplit(GROUP, split.id, [0, 1])
  const handle = createSidebarRightStore(seed, () => sessionId)
  expect(handle.loadGroup(GROUP).status).toBe('saved')
  const restored = handle.create()
  expect(getSplit(restored.getSnapshot().byGroup[GROUP]!.layout, split.id).sizes).toEqual([0.2, 0.8])
  restored.actions.resizeSplit(GROUP, split.id, [0.5, 0.5])
  expect(getSplit(restored.getSnapshot().byGroup[GROUP]!.layout, split.id).sizes).toEqual([0.5, 0.5])
})
