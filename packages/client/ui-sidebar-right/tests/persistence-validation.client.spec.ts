// @vitest-environment jsdom
/** Saved layouts reject invalid structures and references before either rendering or inventory publication. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import { createSurface, createSidebarRightStore } from '../src/client/stores.ts'
import { readSidebarLayout, inspectSidebarLayout, writeSidebarLayout, clearSidebarLayout, sidebarPersistence } from '../src/client/persistence.ts'
import { SidebarTabInventory } from '../src/client/tab-inventory.ts'

const session = 'session:session'
const source = 'session' as SessionId
const TAB = `${encodeURIComponent(session)}~tab2`
const NEXT = `${encodeURIComponent(session)}~tab3`
const key = `${sidebarPersistence}.${session}`
const empty = createSurface(session)
const tab = { id: TAB, kind: 'terminal', contentId: 'sidebar://terminal/unique', title: 'Terminal', sourceSessionId: source }
const pane = { id: 'pane1', kind: 'pane', host: 'dock', tabs: [TAB], activeTabId: TAB }
const layout = { ...empty.layout, nodes: { pane1: pane }, tabs: { [TAB]: tab } }
const valid = { layout, minted: 2 }
const split = { id: 'split3', kind: 'split', axis: 'row', children: ['pane1', 'pane4'], sizes: [0.5, 0.5] }
const otherPane = { id: 'pane4', kind: 'pane', host: 'dock', tabs: [] }
const splitLayout = { ...layout, rootId: 'split3', nodes: { pane1: pane, split3: split, pane4: otherPane } }

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })

it.each([
  ['missing layout', { minted: 2 }],
  ['wrong tab fields', { ...valid, layout: { ...layout, tabs: { [TAB]: { ...tab, kind: null } } } }],
  ['missing source session', { ...valid, layout: { ...layout, tabs: { [TAB]: { ...tab, sourceSessionId: undefined } } } }],
  ['mismatched tab identity', { ...valid, layout: { ...layout, tabs: { [TAB]: { ...tab, id: NEXT } } } }],
  ['reused future identity', { ...valid, minted: 1 }],
  ['missing root', { ...valid, layout: { ...layout, rootId: 'pane3' } }],
  ['unreachable node', { ...valid, minted: 4, layout: { ...layout, nodes: { pane1: pane, pane4: otherPane } } }],
  ['missing tab reference', { ...valid, minted: 3, layout: { ...layout, nodes: { pane1: { ...pane, tabs: [NEXT], activeTabId: NEXT } } } }],
  ['duplicate tab reference', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, tabs: [TAB, TAB] } } } }],
  ['unreachable tab', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, tabs: [], activeTabId: undefined } } } }],
  ['missing selection', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, activeTabId: undefined } } } }],
  ['invalid selection', { ...valid, minted: 3, layout: { ...layout, nodes: { pane1: { ...pane, activeTabId: NEXT } } } }],
  ['selection in empty pane', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, tabs: [] } } } }],
  ['floating host in dock tree', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, host: 'float' } } } }],
  ['rectangle on dock pane', { ...valid, layout: { ...layout, nodes: { pane1: { ...pane, rect: { x: 0, y: 0, width: 100, height: 100 } } } } }],
  ['duplicate split child', { minted: 4, layout: { ...splitLayout, nodes: { ...splitLayout.nodes, split3: { ...split, children: ['pane1', 'pane1'] } } } }],
  ['split cycle', { minted: 4, layout: { ...splitLayout, nodes: { ...splitLayout.nodes, split3: { ...split, children: ['split3', 'pane1'] } } } }],
  ['invalid split sum', { minted: 4, layout: { ...splitLayout, nodes: { ...splitLayout.nodes, split3: { ...split, sizes: [0.4, 0.4] } } } }],
  ['mismatched split sizes', { minted: 4, layout: { ...splitLayout, nodes: { ...splitLayout.nodes, split3: { ...split, sizes: [0.2, 0.3, 0.5] } } } }],
  ['vertical split', { minted: 4, layout: { ...splitLayout, nodes: { ...splitLayout.nodes, split3: { ...split, axis: 'column' } } } }],
  ['three docked panes', { minted: 5, layout: { ...splitLayout, nodes: {
    ...splitLayout.nodes, pane5: { ...otherPane, id: 'pane5' },
    split3: { ...split, children: ['pane1', 'pane4', 'pane5'], sizes: [0.3, 0.3, 0.4] },
  } } }],
  ['nested split', { minted: 6, layout: { ...splitLayout, nodes: {
    ...splitLayout.nodes, pane6: { ...otherPane, id: 'pane6' },
    split3: { ...split, children: ['pane1', 'split5'] },
    split5: { ...split, id: 'split5', children: ['pane4', 'pane6'] },
  } } }],
  ['split as active pane', { minted: 4, layout: { ...splitLayout, activePaneId: 'split3' } }],
  ['floating split', { minted: 4, layout: { ...splitLayout, floats: ['split3'] } }],
  ['float without rectangle', { minted: 3, layout: { ...empty.layout, tabs: { [TAB]: tab }, floats: ['float3'], nodes: { ...empty.layout.nodes, float3: { ...pane, id: 'float3', host: 'float' } } } }],
  ['empty floating pane', { minted: 3, layout: { ...empty.layout, floats: ['float3'], nodes: { ...empty.layout.nodes, float3: { ...otherPane, id: 'float3', host: 'float', rect: { x: 0, y: 0, width: 100, height: 100 } } } } }],
] as const)('retains invalid %s without affecting another group', (_name, invalid) => {
  localStorage.setItem(key, JSON.stringify({ version: 2, groupId: session, surface: invalid }))
  writeSidebarLayout('session:other', empty)
  expect(inspectSidebarLayout(session).status).toBe('invalid')
  expect(localStorage.getItem(key)).not.toBeNull()
  expect(readSidebarLayout('session:other')).toEqual(empty)
  expect(new SidebarTabInventory().source.getSnapshot()).toEqual([])
})

it('retains structurally invalid JSON envelopes and keeps an empty saved Session usable', () => {
  for (const raw of ['null', '{"byGroup":null}', '{"byGroup":[]}']) {
    localStorage.setItem(key, raw)
    expect(readSidebarLayout(session)).toBeUndefined()
    expect(localStorage.getItem(key)).not.toBeNull()
  }
  localStorage.setItem(key, '{"byGroup":{}}')
  expect(readSidebarLayout(session)).toBeUndefined()
})

it('keeps persisted bytes independent of focus history and preserves undo only in the live store', () => {
  const seed = () => ({ kind: 'guide', title: 'Start' })
  const current = createSidebarRightStore(seed, () => source).create()
  let a = tab.id as Parameters<typeof current.actions.focusTab>[1]
  let b = a
  current.actions.openContent(session, { kind: 'text', contentId: 'file:a', title: 'A' }, (id) => { a = id })
  current.actions.openContent(session, { kind: 'text', contentId: 'file:b', title: 'B' }, (id) => { b = id })
  const before = localStorage.getItem(key)
  for (let i = 0; i < 1000; i++) current.actions.focusTab(session, i % 2 === 0 ? a : b)
  expect(localStorage.getItem(key)).toBe(before)
  current.actions.setMode(session, 'fullscreen')
  expect(current.getSnapshot().byGroup[session]!.layout.mode).toBe('fullscreen')
  current.actions.undo(session)
  expect(current.getSnapshot().byGroup[session]!.layout.mode).toBe('push')
  const handle = createSidebarRightStore(seed, () => source)
  handle.loadGroup(session)
  const restored = handle.create()
  const saved = restored.getSnapshot()
  expect(saved.byGroup[session]!.history).toEqual({ entries: [], cursor: 0 })
  restored.actions.undo(session)
  expect(restored.getSnapshot()).toBe(saved)
})

it('contains inaccessible storage and failed removal while keeping memory state available', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage blocked') })
  expect(readSidebarLayout(session)).toBeUndefined()
  vi.restoreAllMocks()
  localStorage.setItem(key, 'null')
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('Storage blocked') })
  expect(readSidebarLayout(session)).toBeUndefined()
  vi.stubGlobal('localStorage', undefined)
  expect(readSidebarLayout(session)).toBeUndefined()
  expect(() => { writeSidebarLayout(session, empty); clearSidebarLayout(session) }).not.toThrow()
})

it('does not persist a scope until the live store has a surface for it', () => {
  const instance = createSidebarRightStore(() => ({ kind: 'guide', title: 'Start' }), () => source).create()
  instance.store.set({ byGroup: {} })
  expect(localStorage.getItem(key)).toBeNull()
  instance.actions.setExpanded(session, true)
  expect(readSidebarLayout(session)?.layout.expanded).toBe(true)
})

it('restores a valid v2 two-pane layout', () => {
  localStorage.setItem(key, JSON.stringify({ version: 2, groupId: session, surface: { minted: 4, layout: splitLayout } }))
  expect(readSidebarLayout(session)?.layout.nodes[empty.layout.rootId]).toEqual(pane)
})
