/** Native browser assembly: one root group store, exact source Session seats and selected command ownership. */
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { Config } from '../config.ts'
import { SidebarRightSelectionOwner } from './selection.ts'
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import { observeSidebarFocus } from './focus.ts'
import { registerSidebarShortcuts } from './shortcuts.ts'
import type {} from './contract/slots.ts'
import { GuideBody, type GuideInjected } from './tabs/guide/GuideBody.tsx'
import { GuideTitle } from './tabs/guide/GuideTitle.tsx'
import { createGuidePins } from './tabs/guide/guide-pins.ts'
import { ExpandButton } from './shell/ExpandButton.tsx'
import { RightbarSeat, type SidebarRightInjected } from './shell/SidebarRight.tsx'
import { closeWithPaneFocus, openWithPaneFocus } from './shell/close-focus.ts'
import { RightbarRoot, type RightbarRootInjected } from './shell/RightbarRoot.tsx'
import { TabMenuContent } from './shell/TabMenuContent.tsx'
import { SidebarSessionViews } from './session-views.ts'
import { createSidebarRightController, type ISidebarRightClient } from './service.ts'
import { SidebarRightTabRegistry } from './tab-registry.ts'
import { createSidebarRightStore } from './stores.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'
import { GUIDE_ID, guideDefinition } from './tabs/guide/definition.ts'
import { guideTabInfoFactory, tabInfoFactory } from './tab-info.ts'
import { prepareSidebarSource, retainSidebarSource } from './source.ts'
import { defaultSeed, guideSeed } from './contract/seed.ts'

export { SidebarRightTabRegistry } from './tab-registry.ts'
export { TabDomain } from './tab-domain.ts'
export { tabInfoFactory, guideTabInfoFactory } from './tab-info.ts'
export { GuideBody } from './tabs/guide/GuideBody.tsx'
export { GuideTitle } from './tabs/guide/GuideTitle.tsx'
export { GUIDE_ID, guideDefinition } from './tabs/guide/definition.ts'
export { en as sidebarRightEn, zh as sidebarRightZh } from './locales.ts'
export type { TabHookContext } from './tab-info.ts'

export type { SidebarRightLayoutGroupId } from './layout-group.ts'
export type {
  SidebarRightContentDestination, SidebarRightContentCheckpoint, SidebarRightContentNavigation,
  SidebarRightNavigation, SidebarRightNavigationOptions, SidebarRightPreparedPublication, SidebarRightContentHistory,
  SidebarRightContentHistoryEntry, SidebarRightRestoredContent, SidebarRightContentStatus, SidebarRightRestoreContext,
  SidebarRightContentCallbacks, SidebarRightContentRestorer,
} from './content.ts'
export type { SidebarRightGrouping, SidebarRightGroupingResult } from './grouping.ts'
export type { SidebarRightTarget } from './focus.ts'
export type { RightbarSeatProps, SidebarRightInjected, SidebarRightPresentation } from './shell/SidebarRight.tsx'
export type { GuideBodyProps, GuideInjected } from './tabs/guide/GuideBody.tsx'
export type { ExpandButtonProps } from './shell/ExpandButton.tsx'
export type { SidebarRightState, SurfaceState, SidebarRightTabRecord } from './stores.ts'
export type {
  ISidebarRight, ISidebarRightClient, SidebarRightFlash, SidebarRightOpenResourceOptions, SidebarRightOpenTabOptions,
  SidebarRightPlacement, SidebarRightCloseHandler, SidebarRightCloseGuard, SidebarRightCloseGuardContext,
  SidebarRightCloseGuardOptions, SidebarRightRequestOptions, SidebarRightOpenRequest, SidebarRightOpenResult,
  SidebarRightCloseResult, SurfaceActions,
} from './service.ts'
export type {
  SidebarRightGuideBox, SidebarRightGuideEntry, SidebarRightTabClaim, SidebarRightTabDefinition,
  SidebarRightTabPriority,
} from './tab-registry.ts'
export type {
  SidebarRightDestination, SidebarRightTabInfo, SidebarRightTabInjected, UseSidebarRightTabInfo, SidebarRightTabActions,
  SidebarRightTabMenuOwnerProps, SidebarRightTabNavigation, SidebarRightTabPlacement, SidebarRightGuideEntryOwnerProps,
  SidebarRightGuideActionEntry, SidebarRightGuideActionsOwnerProps,
} from './contract/slots.ts'
export type {
  SidebarRightNavigationParams, SidebarRightResourceParams, SidebarRightResourceParamsMap,
  SidebarRightTabParams, SidebarRightTabParamsFor, SidebarRightTabParamsMap,
} from './contract/params.ts'
// The layout ids and rectangle the navigation face takes, so a caller needs no import from the kit.
export type { FloatRect, PaneId, TabId, TabRecord } from '@deepseek-ai/dsh-client-ui-dockkit'
export type { PinResource, SidebarRightNavigator, TabOccurrence, SidebarRightOccurrenceId, SidebarRightOccurrenceRecord } from './tab-domain.ts'
export type { SidebarRightKey } from './locales.ts'
export type { OpenContentIntent } from './stores.ts'
export type { SidebarRightOpenTab } from './tab-inventory.ts'

/** This package's copy namespace. */
const NS = 'sidebarRight'

/** Required browser services: the slot registry, the frame's panel actions, copy, and the resource model. */
export const inject = ['contextMenus', 'slots', 'layout', 'locale', 'resources', 'sessions', 'uiSession', 'shortcuts']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Right-Sidebar navigation and presentation face. */
    sidebarRight: ISidebarRightClient
    /** Right-Sidebar tab-type registry (stage one of a tab type's registration). */
    sidebarRightTabs: SidebarRightTabRegistry
  }
}

/**
 * Provide the native root group store, exact source retention and keyed tab seats.
 * Register the guide through the same public type and content slots as providers.
 * @param ctx - client root context carrying the slot registry, the frame's face, and copy.
 */
export function apply(ctx: ClientContext): void {
  // The registry and the face it backs are built here, at apply's top level,
  // and never inside an effect.
  const t = ctx.locale.bind(NS)
  const tabs = new SidebarRightTabRegistry(ctx)
  const config = Config((globalThis as { __DSH_SIDEBAR_RIGHT_CONFIG__?: unknown }).__DSH_SIDEBAR_RIGHT_CONFIG__ ?? {})
  const selection = new SidebarRightSelectionOwner(config.grouping)
  const views = new SidebarSessionViews(ctx.sessions)
  ctx.inject(['sidebarRightGrouping'], (scope) => {
    scope.effect(() => selection.provide(scope.sidebarRightGrouping), 'ui-sidebar-right: workspace ownership')
  })
  const defaults = new Map<SidebarRightLayoutGroupId, SessionId>()
  const handle = createSidebarRightStore(() => defaultSeed(tabs), (groupId) => {
    return [...defaults].find(([id]) => id === groupId)?.[1]
  }, () => guideSeed(tabs))
  const instance = handle.create()
  const groups = new Map<SidebarRightLayoutGroupId, () => void>()
  ctx.effect(() => {
    const current = ctx.uiSession.adapter.current
    const sync = (): void => { selection.select(current.getSnapshot().key as SessionId | undefined) }
    const unsubscribe = current.subscribe(sync)
    sync()
    return () => { unsubscribe(); selection.dispose(); views.dispose() }
  }, 'ui-sidebar-right: retained Session views')
  const layout: ILayout = ctx.layout
  // The automatic fullscreen rule as the seats last rendered it: the frame
  // hands them its width as owner props, and every seat reports the same rule.
  let autoFullscreen = false
  const { controller, adoptGroup, bind, show, measure } = createSidebarRightController(
    tabs,
    (address, signal) => { ctx.resources.pin(address, signal) },
    {
      autoFullscreen: () => autoFullscreen,
      seed: () => defaultSeed(tabs),
      selection: selection.source,
      sourceCatalog: ctx.sessions.list,
      prepareSource: (sourceSessionId, signal) => prepareSidebarSource(ctx.sessions, sourceSessionId, signal),
      retainSource: (sourceSessionId, signal) => retainSidebarSource(ctx.sessions, sourceSessionId, signal),
      openWithFocus: (sessionId, open) => { openWithPaneFocus(document, sessionId, open) },
      closeWithFocus: (sessionId, paneId, close) => { closeWithPaneFocus(document, sessionId, paneId, close) },
    },
  )
  ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
    name: 'contextMenu.icon', key: 'sidebar.close',
  }, IconCloseOutlineRegular)), 'sidebar: menu icon')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'sidebar.close', target: 'tab', order: 100,
    resolve: ({ sessionId, paneId, tab }) => {
      const tabId = tab.id
      const closeable = controller.menuTabs(sessionId, paneId, tabId)
      if (!closeable.close && closeable.all.length === 0) return []
      const closeOne = (id: TabId) => {
        const target = controller.targetForTabId(id)
        if (target !== undefined) void controller.requestClose(target).catch((error: unknown) => { console.error('Sidebar tab close failed:', error) })
        else controller.closeIn(sessionId, id)
      }
      const closeMany = (ids: readonly TabId[]) => {
        for (const id of ids) {
          if (controller.menuTabs(sessionId, paneId, tabId).all.includes(id)) closeOne(id)
        }
      }
      return [
        { id: 'close', commandId: 'page.close' as ShortcutCommandId, icon: { key: 'sidebar.close' }, label: t('menu.close'), disabled: !closeable.close, run: () => { if (controller.menuTabs(sessionId, paneId, tabId).close) closeOne(tabId) } },
        { id: 'others', label: t('menu.closeOthers'), disabled: closeable.all.length === 0, run: () => { closeMany(closeable.all) } },
        ...closeable.right.length === 0 ? [] : [{ id: 'right', label: t('menu.closeRight'), run: () => { closeMany(closeable.right) } }],
      ]
    },
  }), 'sidebar: menu actions')
  ctx.effect(() => ctx.slots.inject('contextMenu.content', () => ctx.slots.register({
    name: 'contextMenu.content', key: 'tab',
    children: { 'sidebar.right.tab.menu.item': { kind: 'list', scope: 'session' } },
    inject: () => ({ hooks: { views: views.source } }),
  }, TabMenuContent)), 'sidebar: menu extensions')
  // Selection resolves native ownership before commands or React seats observe the arriving group.
  ctx.effect(() => {
    const sync = (): void => {
      const selected = selection.source.getSnapshot()
      if (selected.status !== 'ready') { show(undefined); return }
      defaults.set(selected.groupId, selected.sessionId)
      handle.loadGroup(selected.groupId, config.grouping === 'session' ? selected.sessionId : undefined)
      if (!groups.has(selected.groupId)) groups.set(selected.groupId, adoptGroup(selected.groupId, instance))
      bind(selected.sessionId, selected.groupId)
      instance.actions.open(selected.groupId)
      views.select(selected.sessionId)
      show(layout.panelInfo.getSnapshot().activePanelId === null ? selected.sessionId : undefined)
    }
    const unsubscribeSelection = selection.source.subscribe(sync)
    const unsubscribePanel = layout.panelInfo.subscribe(sync)
    sync()
    return () => {
      unsubscribeSelection()
      unsubscribePanel()
      show(undefined)
      for (const release of groups.values()) release()
      groups.clear()
    }
  }, 'ui-sidebar-right: on-screen Session')
  ctx.effect(() => {
    const held = new Map<string, { signal: AbortSignal; release?: () => void }>()
    const sync = (): void => {
      for (const row of controller.openTabs.getSnapshot()) {
        if (row.live !== true || held.has(row.tabId) || row.sourceSessionId === undefined
          || ctx.sessions.list.getSnapshot().byId[row.sourceSessionId] === undefined) continue
        const occurrence = controller.tabDomain.occurrence(row.sourceSessionId, { id: row.tabId })
        if (occurrence.signal.aborted) continue
        // Session retention synchronously republishes the catalog, so reserve this lease first.
        const lease: { signal: AbortSignal; release?: () => void } = { signal: occurrence.signal }
        held.set(row.tabId, lease)
        try { lease.release = views.hold(row.sourceSessionId, row.tabId, occurrence.signal) }
        catch (error) {
          if (held.get(row.tabId) === lease) held.delete(row.tabId)
          throw error
        }
        if (held.get(row.tabId) !== lease) lease.release()
      }
    }
    const unsubscribe = controller.openTabs.subscribe(() => {
      // Abort can republish retention before inventory removes the old record.
      for (const [tabId, lease] of held) if (lease.signal.aborted) held.delete(tabId)
      sync()
    })
    const unsubscribeCatalog = ctx.sessions.list.subscribe(sync)
    sync()
    return () => { unsubscribe(); unsubscribeCatalog(); for (const lease of held.values()) lease.release?.(); held.clear() }
  }, 'ui-sidebar-right: exact tab source references')
  const disposeRegistry = ctx.reflect.provide('sidebarRightTabs', tabs)
  const disposeService = ctx.reflect.provide('sidebarRight', controller)
  // Registered first, so it tears down last: the faces outlive every seat and
  // type that reaches for them. Unloading aborts every tab occurrence, which releases every pin.
  ctx.effect(() => () => {
    controller.dispose()
    void disposeService()
    void disposeRegistry()
  }, 'ui-sidebar-right: service faces')

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-sidebar-right: dictionaries')
  ctx.effect(() => registerSidebarShortcuts(ctx.shortcuts, controller, t, () => {
    void ctx.shortcuts.closeWindow().catch((error: unknown) => { console.error('Window close failed', error) })
  }), 'ui-sidebar-right: shortcuts')
  if (typeof document !== 'undefined') ctx.effect(() => observeSidebarFocus(document), 'ui-sidebar-right: focus')

  ctx.effect(() => {
    const store: typeof handle = { ...handle, create: () => instance }
    const injected: Omit<SidebarRightInjected, 'keyedHooks' | 'occurrence' | 'closeTab' | 'measureRoom' | 'moveIntents' | 'mountView'> = {
      syncPresentation({ shown, track, fullscreen }) {
        if (shown) layout.openRightbar(track, fullscreen)
        else layout.closeRightbar()
      },
      reportAutoFullscreen: (value) => { autoFullscreen = value },
      splitPane: (paneId) => { controller.split(paneId) },
      toggleFullscreen: () => { const target = controller.commandTarget(); if (target !== undefined) controller.toggleFullscreen(target) },
      navigateHistory: (direction) => {
        const target = controller.focusedTarget()
        if (target === undefined || !controller.hasHistory(target, direction)) return false
        void controller.navigateHistory(target, direction).catch((error: unknown) => { console.error('Sidebar navigation failed:', error) })
        return true
      },
      pinTab: (tabId) => {
        const target = controller.targetForTabId(tabId)
        if (target !== undefined) controller.pin(target)
      },
      openTab: (kind, options) => { controller.openTab(kind, options) },
      hooks: {
        contextMenuTarget: ctx.contextMenus.active,
        sources: views.source,
        sessionCatalog: ctx.sessions.list,
        contentStatus: controller.contentStatus,
        shortcuts: ctx.shortcuts.catalog,
        tabTypes: { subscribe: listener => tabs.subscribe(listener), getSnapshot: () => tabs.entries() },
      },
    }

    const disposeTypes = [tabs.register(guideDefinition(t))]
    const disposeSeat = ctx.slots.inject('rightbar', function* () {
      yield ctx.slots.register({
        name: 'rightbar',
        children: { 'rightbar.group': { kind: 'single', scope: 'root' } },
        inject: (): RightbarRootInjected => ({
          hooks: { selection: selection.source, groups: instance, defaults: {
            subscribe: listener => selection.source.subscribe(listener), getSnapshot: () => defaults,
          } },
        }),
      }, RightbarRoot)
      yield ctx.slots.register({
        name: 'rightbar.group',
        locale: NS,
        children: {
          'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: tabInfoFactory } } },
          'sidebar.right.pane.tab.title': { kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: tabInfoFactory } } },
        },
        store,
        inject: (): SidebarRightInjected => ({
          ...injected,
          hooks: { ...injected.hooks, sources: views.source, sessionCatalog: ctx.sessions.list },
          mountView: reference => views.mount(reference),
          moveIntentsFor: groupId => controller.moveIntentsForGroup(groupId),
          measureRoom: (groupId, canSplitPane) => {
            const selected = selection.source.getSnapshot()
            if (selected.status === 'ready' && selected.groupId === groupId) measure(selected.sessionId, canSplitPane)
          },
          closeTab: (tabId) => {
            const target = controller.targetForTabId(tabId)
            if (target !== undefined) void controller.requestClose(target).catch((error: unknown) => { console.error('Sidebar tab close failed:', error) })
          },
          keyedHooks: {
            tabNavigation: key => controller.tabDomain.occurrenceById(key as TabId).navigation,
            flash: key => controller.flashOf(key as SidebarRightLayoutGroupId),
          },
          occurrence: tab => controller.tabDomain.occurrenceById(tab.id),
        }),
      }, RightbarSeat)
    })
    const disposeExpand = ctx.slots.inject('conversation.session.header.corner', () => ctx.slots.register({
      name: 'conversation.session.header.corner',
      locale: NS,
      inject: () => ({ hooks: { shortcuts: ctx.shortcuts.catalog, expanded: {
        subscribe: (listener: () => void) => {
          const releases = [instance.subscribe(listener), selection.source.subscribe(listener)]
          return () => { for (const release of releases) release() }
        },
        getSnapshot: () => {
          const selected = selection.source.getSnapshot()
          return selected.status !== 'ready'
            ? undefined : instance.getSnapshot().byGroup[selected.groupId]?.layout.expanded ?? false
        },
      }, notice: {
        subscribe: (listener: () => void) => selection.source.subscribe(listener),
        getSnapshot: (): 'pending' | 'invalid' | 'unavailable' | undefined => {
          const selected = selection.source.getSnapshot()
          if (selected.status === 'pending' || selected.status === 'unavailable') return selected.status
          return undefined
        },
      } }, expand: () => { if (controller.mounted.getSnapshot() !== undefined) controller.toggleExpanded() } }),
    }, ExpandButton))
    // Stage two for the guide: it declares the chain child it hosts and reads
    // the registry's entry boxes, which an ordinary type has no reason to do.
    const guidePins = createGuidePins()
    const guideInjected: GuideInjected = {
      hooks: {
        shortcuts: ctx.shortcuts.catalog,
        guideEntries: { subscribe: listener => tabs.subscribe(listener), getSnapshot: () => tabs.guide() },
        entryPins: guidePins.unpinned,
        entryActions: {
          getSnapshot: () => ctx.slots.entriesOfSlot('sidebar.right.tab.guide.actions').length > 0,
          subscribe: listener => ctx.slots.subscribe('sidebar.right.tab.guide.actions', listener),
        },
      },
      setPinned: guidePins.setPinned,
    }
    const disposeGuide = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: GUIDE_ID,
      locale: NS,
      children: {
        'sidebar.right.tab.guide.actions': { kind: 'list', scope: 'root' },
        'sidebar.right.tab.guide.entry': {
          kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: guideTabInfoFactory } },
        },
        'sidebar.right.tab.guide': {
          kind: 'chain', scope: 'session', inject: { hooks: { tabInfo: guideTabInfoFactory } },
        },
      },
      inject: () => guideInjected,
    }, GuideBody))
    const disposeGuideTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab.title', key: GUIDE_ID },
      GuideTitle,
    ))
    return () => {
      disposeGuideTitle()
      disposeGuide()
      disposeExpand()
      disposeSeat()
      for (const dispose of disposeTypes.reverse()) dispose()
    }
  }, 'ui-sidebar-right: seats and shipped tab type')
}
