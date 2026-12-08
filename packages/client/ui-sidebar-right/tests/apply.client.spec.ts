/**
 * The plugin's wiring, and its removal when the plugin goes.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Shortcuts, ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { TabMenuContent } from '../src/client/shell/TabMenuContent.tsx'
import { apply, inject } from '../src/client/index.ts'
import type { GuideInjected, SidebarRightInjected } from '../src/client/index.ts'
import { clearSidebarLayout, invalidSidebarPersistence, readSidebarLayout, sidebarPersistence } from '../src/client/persistence.ts'
import { sessionLayoutGroup } from '../src/client/layout-group.ts'
import { SidebarRightController } from '../src/client/service.ts'
import { SidebarRightTabRegistry } from '../src/client/tab-registry.ts'
import type { createSidebarRightStore } from '../src/client/stores.ts'
import { RightbarSeat } from '../src/client/shell/SidebarRight.tsx'
import { RightbarRoot } from '../src/client/shell/RightbarRoot.tsx'
import { ExpandButton } from '../src/client/shell/ExpandButton.tsx'
import { GuideBody } from '../src/client/tabs/guide/GuideBody.tsx'
import { GuideTitle } from '../src/client/tabs/guide/GuideTitle.tsx'
import { GUIDE_ID } from '../src/client/tabs/guide/definition.ts'
import { en, ja, zh, es, fr, de, ru, pt } from '../src/client/locales.ts'

const SHORTCUT_CATALOG: readonly never[] = []

const SESSION = 's-test' as SessionId
const GROUP = sessionLayoutGroup(SESSION)

interface Recorded {
  name: string
  key?: string
  locale?: string
  store?: unknown
  children?: unknown
  inject?: (sessionId: SessionId) => unknown
  component: unknown
}

async function boot(shortcuts: Partial<Shortcuts> = {}) {
  const ctx = new Context()
  const registered: Recorded[] = []
  const slots = {
    inject: vi.fn((_name: string, register: Parameters<SlotRegistry['inject']>[1]) => ctx.effect(register)),
    register: vi.fn((options: Omit<Recorded, 'component'>, component: unknown) => {
      const entry: Recorded = { ...options, component }
      registered.push(entry)
      return () => { registered.splice(registered.indexOf(entry), 1) }
    }),
    entriesOfSlot: vi.fn((name: string) => registered.filter(entry => entry.name === name)),
    subscribe: vi.fn((_name: string, _listener: () => void) => () => {}),
  }
  const dictionaries = new Map<string, unknown>()
  const locale = {
    // Copy is the dictionary's contract; the key stands in for the translation.
    bind: vi.fn(() => (key: string) => key),
    register: vi.fn((ns: string, dicts: unknown) => {
      dictionaries.set(ns, dicts)
      return () => { dictionaries.delete(ns) }
    }),
  }
  const layout = {
    openRightbar: vi.fn(), closeRightbar: vi.fn(),
    panelInfo: createSnapshotStore<{ activePanelId: string | null }>({ activePanelId: null }),
  }
  const current = createSnapshotStore<{ key: SessionId | undefined }>({ key: undefined })
  const resources = { pin: vi.fn<(address: string, signal: AbortSignal) => void>() }
  const menus = new MenuRegistry(vi.fn())
  onTestFinished(() => { menus.dispose() })
  ctx.provide('contextMenus', { register: menus.register.bind(menus), open: vi.fn(), active: createSnapshotStore(null) } as never)
  ctx.provide('slots', slots as never)
  ctx.provide('locale', locale as never)
  ctx.provide('shortcuts', { runtime: 'web', register: () => () => {},
    catalog: { getSnapshot: () => SHORTCUT_CATALOG, subscribe: () => () => {} }, ...shortcuts } as never)
  ctx.provide('layout', layout as never)
  ctx.provide('resources', resources as never)
  ctx.provide('sessions', {
    list: createSnapshotStore({ phase: 'ready', byId: { [SESSION]: { id: SESSION }, 's-other': { id: 's-other' } }, ids: [SESSION, 's-other'] }),
    binding: () => ({ session: { getSnapshot: () => ({ openState: 'open' }) } }),
    retain: vi.fn((sessionId: SessionId) => ({ sessionId, ready: Promise.resolve(), release: vi.fn() })),
  } as never)
  ctx.provide('uiSession', { adapter: { current } } as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const seat = (name: string): Recorded => {
    const entry = registered.find(candidate => candidate.name === name)
    if (entry === undefined) throw new Error(`expected a registration into ${name}`)
    return entry
  }
  const injectedOf = (entry: Recorded): unknown => {
    if (entry.inject === undefined) throw new Error(`expected ${entry.name} to inject`)
    return entry.inject(SESSION)
  }
  return { ctx, menus, slots, registered, dictionaries, layout, current, resources, fiber, seat, injectedOf }
}

describe('ui-sidebar-right apply', () => {
  it('routes native close through the shortcut service and contains bridge rejections', async () => {
    onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
    const closeWindow = vi.fn<() => Promise<void>>().mockResolvedValue()
    const commands = new Map<string, ShortcutCommand>()
    const h = await boot({ runtime: 'desktop',
      closeWindow,
      register: (command) => { commands.set(command.id, command); return () => { commands.delete(command.id) } },
    })
    onTestFinished(async () => { await h.ctx.fiber.dispose() })
    const close = commands.get('page.close')!.resolve({ region: 'page', modal: null, target: null })
    expect(close.status).toBe('handled')
    if (close.status !== 'handled') throw new Error('Expected native close')
    close.run()
    expect(closeWindow).toHaveBeenCalledExactlyOnceWith()
    const failure = new Error('Window unavailable')
    closeWindow.mockRejectedValueOnce(failure)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    close.run()
    await vi.waitFor(() => { expect(error).toHaveBeenCalledExactlyOnceWith('Window close failed', failure) })
  })

  it('provides both faces, and registers the guide through the same two-stage path as any other type', async () => {
    const { ctx, registered, dictionaries, seat } = await boot()
    expect(ctx.sidebarRightTabs).toBeInstanceOf(SidebarRightTabRegistry)
    expect(ctx.sidebarRight).toBeInstanceOf(SidebarRightController)
    expect('adopt' in ctx.sidebarRight).toBe(false)
    expect(dictionaries.get('sidebarRight')).toEqual({ zh, en, ja, es, fr, de, ru, pt })
    const guide = ctx.sidebarRightTabs.get('guide')
    expect(guide?.id).toBe(GUIDE_ID)
    expect(guide?.priority).toBe('builtin')
    expect(guide?.title('sidebar://guide')).toBe('tab.guide.title')
    expect(registered.map(entry => [entry.name, entry.key, entry.locale, entry.component])).toEqual([
      ['contextMenu.icon', 'sidebar.close', undefined, IconCloseOutlineRegular],
      ['contextMenu.content', 'tab', undefined, TabMenuContent],
      ['rightbar', undefined, undefined, RightbarRoot],
      ['rightbar.group', undefined, 'sidebarRight', RightbarSeat],
      ['conversation.session.header.corner', undefined, 'sidebarRight', ExpandButton],
      ['sidebar.right.pane.tab', GUIDE_ID, 'sidebarRight', GuideBody],
      ['sidebar.right.pane.tab.title', GUIDE_ID, undefined, GuideTitle],
    ])
    expect(Object.keys(seat('rightbar.group').children as object)).toEqual([
      'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title',
    ])
    expect(seat('sidebar.right.pane.tab').children).toMatchObject({ 'sidebar.right.tab.guide': { kind: 'chain', scope: 'session' } })
    expect(seat('rightbar.group').store).toBeDefined()
    expect(seat('conversation.session.header.corner').store).toBeUndefined()
  })

  it('names the selected Session as on screen while the Conversation fills the main column', async () => {
    const { ctx, layout, current } = await boot()
    expect(ctx.sidebarRight.mounted.getSnapshot()).toBeUndefined()
    current.set({ key: SESSION })
    expect(ctx.sidebarRight.mounted.getSnapshot()).toBe(SESSION)
    layout.panelInfo.set({ activePanelId: 'plugins' })
    expect(ctx.sidebarRight.mounted.getSnapshot()).toBeUndefined()
    layout.panelInfo.set({ activePanelId: null })
    expect(ctx.sidebarRight.mounted.getSnapshot()).toBe(SESSION)
    current.set({ key: undefined })
    expect(ctx.sidebarRight.mounted.getSnapshot()).toBeUndefined()
  })

  it('hands the panel seat the frame report, the room rule, the opens, the observable registry, and the Tab domain', async () => {
    const { ctx, layout, current, resources, seat, injectedOf } = await boot()
    const injected = injectedOf(seat('rightbar.group')) as SidebarRightInjected
    injected.syncPresentation({ shown: true, track: true, fullscreen: false })
    expect(layout.openRightbar).toHaveBeenLastCalledWith(true, false)
    injected.syncPresentation({ shown: true, track: true, fullscreen: true })
    expect(layout.openRightbar).toHaveBeenLastCalledWith(true, true)
    injected.syncPresentation({ shown: true, track: false, fullscreen: true })
    expect(layout.openRightbar).toHaveBeenLastCalledWith(false, true)
    injected.syncPresentation({ shown: false, track: false, fullscreen: false })
    expect(layout.closeRightbar).toHaveBeenCalledOnce()
    expect(injected.hooks.tabTypes.getSnapshot().find(type => type.kind === 'guide')?.id).toBe(GUIDE_ID)
    const seen = vi.fn()
    const unsubscribe = injected.hooks.tabTypes.subscribe(seen)
    ctx.sidebarRightTabs.register({ id: 'spec/text', kind: 'text', patterns: ['dsh-resource://file/**'], title: () => 'text' })
    expect(seen).toHaveBeenCalledOnce()
    unsubscribe()
    const handle = seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
    const instance = handle.create()
    vi.stubGlobal('document', { activeElement: null, querySelectorAll: () => [] })
    onTestFinished(() => { vi.unstubAllGlobals() })
    injected.toggleFullscreen()
    expect(injectedOf(seat('conversation.session.header.corner'))).toHaveProperty('hooks.shortcuts')
    current.set({ key: SESSION })
    injected.openTab('guide', { revealIfOpened: false })
    await vi.waitFor(() => { expect(instance.getSnapshot().byGroup[GROUP]?.layout.expanded).toBe(true) })
    const surface = instance.getSnapshot().byGroup[GROUP]
    expect(Object.values(surface?.layout.tabs ?? {}).map(tab => tab.kind)).toEqual(['guide'])
    if (surface === undefined) throw new Error('expected a surface')
    expect(resources.pin).toHaveBeenCalledWith('sidebar://guide', expect.any(AbortSignal))
    const panes = () => Object.values(instance.getSnapshot().byGroup[GROUP]?.layout.nodes ?? {}).filter(node => node.kind === 'pane')
    injected.measureRoom(GROUP, () => false)
    injected.splitPane(surface.layout.activePaneId)
    expect(panes()).toHaveLength(1)
    injected.measureRoom(GROUP, () => true)
    injected.splitPane(surface.layout.activePaneId)
    expect(panes()).toHaveLength(2)
    const layoutOf = () => instance.getSnapshot().byGroup[GROUP]?.layout
    injected.toggleFullscreen()
    expect(layoutOf()?.mode).toBe('fullscreen')
    injected.reportAutoFullscreen(true)
    injected.toggleFullscreen()
    expect(layoutOf()?.expanded).toBe(false)
    expect(layoutOf()?.mode).toBe('push')
    layout.panelInfo.set({ activePanelId: 'plugins' })
    expect(() => { ctx.sidebarRight.toggleExpanded() }).toThrow('no session surface is mounted')
  })

  it('adopts each group store instance, so a tab\'s own actions land with no seat bound', async () => {
    const { ctx, resources, seat, current } = await boot()
    const handle = seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
    expect(seat('conversation.session.header.corner').store).toBeUndefined()
    const instance = handle.create()
    current.set({ key: SESSION })
    instance.actions.open(GROUP)
    instance.actions.setExpanded(GROUP, true)
    instance.actions.openContent(GROUP, { kind: 'text', contentId: 'dsh-resource://file/session/s/a.txt', title: 'a' }, () => {})
    const guide = Object.values(instance.getSnapshot().byGroup[GROUP]?.layout.tabs ?? {}).find(tab => tab.kind === 'guide')
    if (guide === undefined) throw new Error('expected the seeded guide')
    const occurrence = ctx.sidebarRight.tabDomain.occurrence(SESSION, guide)
    expect(resources.pin).toHaveBeenCalledWith('sidebar://guide', occurrence.signal)
    current.set({ key: undefined })
    occurrence.tabActions.close()
    expect(instance.getSnapshot().byGroup[GROUP]?.layout.tabs[guide.id]).toBeUndefined()
    expect(occurrence.signal.aborted).toBe(true)
    expect(ctx.sidebarRight.openTabs.getSnapshot().length).toBeGreaterThan(0)
    for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) ctx.sidebarRight.closeIn(tab.sessionId, tab.tabId)
    expect(ctx.sidebarRight.openTabs.getSnapshot()).toEqual([])
  })

  it('uses one root store across repeated group selection and releases group subscriptions once', async () => {
    const h = await boot()
    const handle = h.seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
    const instance = handle.create()
    expect(handle.create()).toBe(instance)
    h.current.set({ key: SESSION })
    h.current.set({ key: 's-other' as SessionId })
    h.current.set({ key: SESSION })
    expect(Object.keys(instance.getSnapshot().byGroup)).toHaveLength(2)
    await h.fiber.dispose()
    expect(h.ctx.get('sidebarRight')).toBeUndefined()
  })

  it('hands the guide body the registry\'s entry boxes, observable', async () => {
    const { ctx, seat, injectedOf } = await boot()
    const { hooks: { guideEntries } } = injectedOf(seat('sidebar.right.pane.tab')) as GuideInjected
    expect(guideEntries.getSnapshot()).toEqual([])
    const seen = vi.fn()
    guideEntries.subscribe(seen)
    ctx.sidebarRightTabs.register({
      id: 'spec/files',
      kind: 'files',
      title: () => 'Files',
      guide: [{ id: 'default', order: 10, title: () => 'Files' }],
    })
    expect(seen).toHaveBeenCalledOnce()
    expect(guideEntries.getSnapshot().map(entry => entry.kind)).toEqual(['files'])
  })

  it('hands the guide body its pin list, pin mutation, and the actions registration state', async () => {
    const { slots, seat, injectedOf } = await boot()
    const { hooks: { entryPins, entryActions }, setPinned } = injectedOf(seat('sidebar.right.pane.tab')) as GuideInjected
    expect(entryPins.getSnapshot()).toEqual([])
    setPinned('terminal:shell', false)
    expect(entryPins.getSnapshot()).toEqual(['terminal:shell'])
    const listener = vi.fn()
    entryActions.subscribe(listener)
    expect(slots.subscribe).toHaveBeenCalledWith('sidebar.right.tab.guide.actions', listener)
    expect(entryActions.getSnapshot()).toBe(false)
    slots.register({ name: 'sidebar.right.tab.guide.actions' }, () => null)
    expect(entryActions.getSnapshot()).toBe(true)
  })

  it('takes every registration and both faces back when disposed, aborting the open records, so a reload registers again', async () => {
    const { ctx, registered, dictionaries, current, fiber, seat, injectedOf } = await boot()
    const injected = injectedOf(seat('rightbar.group')) as SidebarRightInjected
    const handle = seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
    const instance = handle.create()
    current.set({ key: SESSION })
    injected.openTab('guide')
    await vi.waitFor(() => {
      expect(Object.values(instance.getSnapshot().byGroup[GROUP]?.layout.tabs ?? {}).find(tab => tab.kind === 'guide')).toBeDefined()
    })
    const surface = instance.getSnapshot().byGroup[GROUP]
    const guide = Object.values(surface?.layout.tabs ?? {})[0]
    if (guide === undefined) throw new Error('expected the guide tab')
    const { signal, tabActions } = ctx.sidebarRight.tabDomain.occurrence(SESSION, guide)
    await fiber.dispose()
    expect(signal.aborted).toBe(true)
    tabActions.close()
    expect(instance.getSnapshot().byGroup[GROUP]?.layout.tabs[guide.id]).toBeDefined()
    expect(ctx.get('sidebarRight')).toBeUndefined()
    expect(ctx.get('sidebarRightTabs')).toBeUndefined()
    expect(registered).toEqual([])
    expect(dictionaries.size).toBe(0)
    await ctx.plugin({ inject: [...inject], apply }).await()
    expect(ctx.sidebarRightTabs.get('guide')?.id).toBe(GUIDE_ID)
    expect(registered).toHaveLength(7)
  })
})

it('closes captured pane tabs and rechecks tabs moved or closed while their menu was open', async () => {
  const h = await boot()
  onTestFinished(async () => { await h.ctx.fiber.dispose() })
  vi.stubGlobal('document', { activeElement: null, querySelectorAll: () => [] })
  onTestFinished(() => { vi.unstubAllGlobals() })
  clearSidebarLayout(GROUP)
  h.current.set({ key: SESSION })
  const handle = h.seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
  const instance = handle.create()
  instance.actions.setExpanded(GROUP, true)
  const surface = instance.getSnapshot().byGroup[GROUP]!
  const guide = Object.values(surface.layout.tabs)[0]!
  const guideTarget = { kind: 'tab', value: { sessionId: SESSION, paneId: surface.layout.activePaneId, tab: guide } } as const
  const empty = h.menus.resolve(guideTarget)
  expect(empty.source.getSnapshot()).toEqual([])
  empty.dispose()
  const run = vi.fn()
  const remove = h.menus.register({ id: 'plugin.guide', target: 'tab', order: 200,
    resolve: () => [{ id: 'inspect', label: 'Inspect', run }],
  })
  const extended = h.menus.resolve(guideTarget)
  expect(extended.source.getSnapshot().map(action => action.id)).toEqual(['plugin.guide/inspect'])
  extended.select('plugin.guide/inspect')
  expect(run).toHaveBeenCalledOnce()
  remove()
  const add = (name: string) => {
    instance.actions.openContent(GROUP, { kind: 'text', contentId: `dsh-resource://file/session/s/${name}`, title: name, sourceSessionId: SESSION }, () => {})
    return Object.values(instance.getSnapshot().byGroup[GROUP]!.layout.tabs).find(tab => tab.title === name)!
  }
  const first = add('first'), second = add('second'), third = add('third')
  const paneId = instance.getSnapshot().byGroup[GROUP]!.layout.activePaneId
  const target = (tab: typeof first) => ({ kind: 'tab', value: { sessionId: SESSION, paneId, tab } }) as const
  const right = h.menus.resolve(target(first))
  expect(right.source.getSnapshot().map(action => [action.id, action.icon !== undefined])).toEqual([
    ['sidebar.close/close', true], ['sidebar.close/others', false], ['sidebar.close/right', false],
  ])
  h.ctx.sidebarRight.closeIn(SESSION, second.id)
  right.select('sidebar.close/right')
  expect(instance.getSnapshot().byGroup[GROUP]!.layout.tabs[third.id]).toBeUndefined()
  expect(instance.getSnapshot().byGroup[GROUP]!.layout.tabs[first.id]).toBeDefined()
  const others = h.menus.resolve(target(first))
  others.select('sidebar.close/others')
  expect(Object.keys(instance.getSnapshot().byGroup[GROUP]!.layout.tabs)).toEqual([first.id])
  const close = h.menus.resolve(target(first))
  close.select('sidebar.close/close')
  expect(instance.getSnapshot().byGroup[GROUP]!.layout.tabs[first.id]).toBeUndefined()
  const fresh = add('fresh')
  const stale = h.menus.resolve(target(fresh))
  h.ctx.sidebarRight.closeIn(SESSION, fresh.id)
  stale.select('sidebar.close/close')
  expect(instance.getSnapshot().byGroup[GROUP]!.layout.tabs[fresh.id]).toBeUndefined()
  clearSidebarLayout(GROUP)
})

it('adopts native defaults after archiving invalid bytes and saves the replacement layout', async () => {
  const raw = '{invalid-sidebar'
  const values = new Map([[`${sidebarPersistence}.${GROUP}`, raw]])
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) } })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const h = await boot()
  onTestFinished(async () => { await h.ctx.fiber.dispose() })
  h.current.set({ key: SESSION })
  expect(h.ctx.sidebarRight.mounted.getSnapshot()).toBe(SESSION)
  const injected = h.injectedOf(h.seat('rightbar.group')) as SidebarRightInjected
  injected.openTab('guide')
  await vi.waitFor(() => { expect(h.ctx.sidebarRight.openTabs.getSnapshot()).toMatchObject([{ kind: 'guide' }]) })
  expect(values.get(`${invalidSidebarPersistence}.${GROUP}`)).toBe(raw)
  expect(readSidebarLayout(GROUP)?.layout).toMatchObject({ expanded: true })
  const handle = h.seat('rightbar.group').store as ReturnType<typeof createSidebarRightStore>
  expect(readSidebarLayout(GROUP)?.layout).toEqual(handle.create().getSnapshot().byGroup[GROUP]?.layout)
})
