// @vitest-environment jsdom
/** Dormant native layouts expose source metadata without creating occurrence lifetimes. */
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { SidebarTabInventory } from '../src/client/tab-inventory.ts'
import { sidebarPersistence, writeSidebarLayout } from '../src/client/persistence.ts'
import { sessionLayoutGroup } from '../src/client/layout-group.ts'
import { createSurface, type SurfaceState } from '../src/client/stores.ts'

afterEach(() => { localStorage.clear(); vi.restoreAllMocks() })
const session = 'inactive-session' as SessionId
const group = sessionLayoutGroup(session)
const id = `${encodeURIComponent(group)}~tab2` as TabId
const tab = { id, kind: 'terminal', contentId: 'terminal-page', title: 'Terminal', sourceSessionId: session }
function surface(): SurfaceState {
  const empty = createSurface(group)
  const pane = empty.layout.nodes[empty.layout.activePaneId]
  if (pane?.kind !== 'pane') throw new Error('expected initial pane')
  return { ...empty, minted: 2, layout: { ...empty.layout, tabs: { [id]: tab }, nodes: {
    ...empty.layout.nodes, [pane.id]: { ...pane, tabs: [id], activeTabId: id },
  } } }
}
function save(): void { writeSidebarLayout(group, surface()) }

it('inventories collapsed saved groups without mounting sources or pinning resources', () => {
  save()
  localStorage.setItem('unrelated', 'broken')
  const inventory = new SidebarTabInventory()
  expect(inventory.source.getSnapshot()).toEqual([{ ...tab, sessionId: session, tabId: id, groupId: group, paneId: 'pane1', active: true, live: false }])
})

it('rejects a whole invalid group without skipping another valid group or deleting its bytes', () => {
  save()
  localStorage.setItem(`${sidebarPersistence}.session:broken`, '{')
  const inventory = new SidebarTabInventory()
  expect(inventory.source.getSnapshot()).toHaveLength(1)
  expect(localStorage.getItem(`${sidebarPersistence}.session:broken`)).toBe('{')
  inventory.remove(group)
  expect(inventory.source.getSnapshot()).toEqual([])
})

it('publishes native title changes and ignores another window storage writes', () => {
  save()
  const inventory = new SidebarTabInventory()
  inventory.updateGroup(group, surface())
  const snapshot = inventory.source.getSnapshot()
  inventory.updateGroup(group, surface())
  expect(inventory.source.getSnapshot()).toBe(snapshot)
  const renamed = { ...surface(), layout: { ...surface().layout, tabs: { [id]: { ...tab, title: 'Renamed' } } } }
  inventory.updateGroup(group, renamed)
  const current = inventory.source.getSnapshot()
  expect(current[0]?.title).toBe('Renamed')
  writeSidebarLayout(group, createSurface(group))
  window.dispatchEvent(new StorageEvent('storage', { key: `${sidebarPersistence}.${group}` }))
  expect(inventory.source.getSnapshot()).toBe(current)
  inventory.updateGroup(group, undefined)
  expect(inventory.source.getSnapshot()).toEqual([])
})

it('publishes live metadata even when storage is inaccessible', () => {
  vi.spyOn(Storage.prototype, 'length', 'get').mockImplementation(() => { throw new Error('storage blocked') })
  const inventory = new SidebarTabInventory()
  inventory.updateGroup(group, surface())
  expect(inventory.source.getSnapshot()).toMatchObject([{ sessionId: session, tabId: id, live: true }])
})

it('allows startup without browser globals or with a key removed during enumeration', () => {
  vi.stubGlobal('localStorage', undefined)
  try { expect(new SidebarTabInventory().source.getSnapshot()).toEqual([]) }
  finally { vi.unstubAllGlobals() }
  save()
  vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null)
  expect(new SidebarTabInventory().source.getSnapshot()).toEqual([])
})
