/**
 * The Sidebar's seat in the frame, and the panel it draws.
 *
 * The frame owns the right column's geometry; this package owns one content
 * tree at the column width or spanning the viewport. A shown wide panel
 * retains its track in fullscreen, preserving the conversation width. Below
 * 768px fullscreen is derived from viewport width, without changing manual mode.
 *
 * Docked content stays mounted while collapsed, translated off the frame's right
 * edge, so opening and closing are one gesture in both presentations: a slide
 * from and to that edge. An item mounted by the opening, such as the first tab
 * of an empty column, starts at that edge, so it joins the slide. Normal
 * presentation moves the frame's tracks with the panel. A fullscreen opening
 * reserves its underlying track only after the panel covers the frame, without
 * animating those hidden columns.
 *
 * Tab bodies do not live here. Each one is a registration under its type's kind,
 * dispatched through the keyed `sidebar.right.pane.tab` seat (and a live chip
 * title through `sidebar.right.pane.tab.title`), so a new tab type needs no edit
 * to this file. What a body receives beyond the record — navigation, lifetime
 * signal, actions — is read through the slot-owned useTabInfo hook. The Tab
 * domain follows the native root group store, including hidden groups.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import { IconPanelLeftOutlineRegular, IconPinOutlineRegular, Tooltip, modalSelector } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../contract/slots.ts'
import type { DockIntents, DockMode, DockSurfaceProps, FloatRect, TabId, TabRecord, TabRenderer } from '@deepseek-ai/dsh-client-ui-dockkit'
import { canSplit, dockPaneIds, DockLayout, findPaneContentTab } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { HalvesFit, LayoutState, PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SidebarRightLayoutGroupId } from '../layout-group.ts'
import type { SidebarSessionViewSnapshot } from '../session-views.ts'
import type { SessionReference, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { GUIDE_KIND, pageAddress } from '../contract/seed.ts'
import { dockLabels } from '../labels.ts'
import type { SidebarRightContentStatus } from '../content.ts'
import type { SidebarRightTabRecord, createSidebarRightStore, SurfaceState } from '../stores.ts'
import { canCloseTab } from '../stores.ts'
import type { SidebarRightFlash, SidebarRightOpenTabOptions } from '../service.ts'
import type { SidebarRightTabDefinition } from '../tab-registry.ts'
import type { TabOccurrence } from '../tab-domain.ts'
import type { SidebarRightTabNavigation } from '../contract/slots.ts'
import { createNativeTabInfoHook, type TabHookContext } from '../tab-info.ts'
import { flashPane } from './flash.ts'
import css from './SidebarRight.module.css'

/** The store share the seat receives. */
type Store = PropsStore<ReturnType<typeof createSidebarRightStore>>

/** The child seats this component renders. */
type Children = PropsRenderSlots<'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title'>

/** What the panel reports to the frame: drawn or not, and whether it wants a track. */
export interface SidebarRightPresentation {
  /** Whether the panel is drawn at all. */
  readonly shown: boolean
  /** Whether the drawn panel wants the conversation to make room for it. */
  readonly track: boolean
  /** Whether the panel fills the viewport, independently of its retained track. */
  readonly fullscreen: boolean
}

/** What this package needs from its host beyond the framework shares. */
export interface SidebarRightInjected {
  /**
   * Report the panel's presentation to the frame.
   */
  readonly syncPresentation: (presentation: SidebarRightPresentation) => void
  /**
   * Record this seat's room rule for `ctx.sidebarRight`'s splits, replacing its previous one.
   * @param groupId - native owner of the measured pane.
   * @param canSplitPane - whether two working halves of a docked pane would fit; unmeasured panes fit.
   */
  readonly measureRoom: (groupId: SidebarRightLayoutGroupId, canSplitPane: (paneId: PaneId) => boolean) => void
  /**
   * Record whether the frame width this seat renders at presents an expanded panel fullscreen automatically.
   * @param autoFullscreen - whether the frame is narrower than the automatic fullscreen width.
   */
  readonly reportAutoFullscreen: (autoFullscreen: boolean) => void
  /**
   * The navigation face's `openTab`, for the strip's add control: a new tab is
   * the guide opened by kind, through the same path as every other open.
   */
  readonly openTab: (kind: string, options?: SidebarRightOpenTabOptions) => void
  /** Navigate the focused native group; false leaves browser input untouched. */
  readonly navigateHistory?: (direction: 'back' | 'forward') => boolean
  /** Pin a title through the native record owner. */
  readonly pinTab?: (tabId: TabId) => void
  /** Close through the resource owner's cleanup handler. */
  readonly closeTab: (tabId: TabId) => void
  /** Native gestures that can merge away an arriving page require its owner's confirmation. */
  readonly moveIntents?: Pick<DockIntents, 'placeTab' | 'dropTab' | 'unfloatPane'>
  readonly moveIntentsFor?: (groupId: SidebarRightLayoutGroupId) => Pick<DockIntents, 'placeTab' | 'dropTab' | 'unfloatPane'>
  readonly mountView: (reference: SessionReference) => () => void
  /** Split through the same controller as keyboard commands. */
  readonly splitPane: (paneId: PaneId) => void
  /** Toggle the dock panel using its current display mode. */
  readonly toggleFullscreen: () => void
  readonly hooks: {
    readonly contextMenuTarget: HostObservable<ContextMenuTarget | null>
    readonly shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
    readonly tabTypes: HostObservable<readonly SidebarRightTabDefinition[]>
    readonly sources: HostObservable<readonly SidebarSessionViewSnapshot[]>
    readonly sessionCatalog: HostObservable<SessionListState>
    readonly contentStatus: HostObservable<ReadonlyMap<TabId, SidebarRightContentStatus>>
  }
  readonly keyedHooks: {
    readonly tabNavigation: (key: string) => HostObservable<SidebarRightTabNavigation>
    /** This group's latest request to make the pane holding a revealed tab glow. */
    readonly flash: (key: string) => HostObservable<SidebarRightFlash | undefined>
  }
  /** Read a committed record's lifetime; never creates an occurrence. */
  readonly occurrence: (tab: Pick<TabRecord, 'id'>) => TabOccurrence
}

/** Root group seat props; interaction Session is distinct from each tab's source scope. */
export type RightbarSeatProps =
  & PropsRuntime<'rightbar.group'>
  & Children
  & Store
  & PropsLocale<'sidebarRight'>
  & InjectFace<SidebarRightInjected>

/** Everything the panel needs, already bound to one group. */
interface PanelProps {
  readonly groupId: SidebarRightLayoutGroupId
  readonly SessionProvider: Children['SessionProvider']
  readonly useContentStatus: RightbarSeatProps['useContentStatus']
  readonly useSources: RightbarSeatProps['useSources']
  readonly useSessionCatalog: RightbarSeatProps['useSessionCatalog']
  readonly mountView: SidebarRightInjected['mountView']
  readonly sessionId: SessionId
  readonly surface: SurfaceState
  readonly actions: Store['actions']
  readonly t: RightbarSeatProps['t']
  readonly renderSlot: Children['renderSlot']
  readonly openTab: SidebarRightInjected['openTab']
  readonly closeTab: SidebarRightInjected['closeTab']
  readonly navigateHistory: SidebarRightInjected['navigateHistory']
  readonly moveIntents: SidebarRightInjected['moveIntents']
  readonly getTabTriggerProps: NonNullable<DockSurfaceProps['getTabTriggerProps']>
  readonly tabMenuOpen: boolean
  readonly splitPane: SidebarRightInjected['splitPane']
  readonly toggleFullscreen: SidebarRightInjected['toggleFullscreen']
  readonly shortcuts: readonly ShortcutCatalogEntry[]
  readonly useTabTypes: RightbarSeatProps['useTabTypes']
  readonly useTabNavigation: RightbarSeatProps['useTabNavigation']
  readonly useFlash: RightbarSeatProps['useFlash']
  readonly useStore: Store['useStore']
  readonly occurrence: SidebarRightInjected['occurrence']
  readonly fullscreen: boolean
  readonly autoFullscreen: boolean
  readonly active: boolean
  /** Receives the kit's room-rule readings for the service's `split`. */
  readonly reportRoom: (fits: ReadonlyMap<PaneId, HalvesFit>) => void
}

/** The guide tab one pane holds, if any: a pane holds at most one. */
function guideIn(layout: LayoutState, paneId: PaneId): TabId | undefined {
  return findPaneContentTab(layout, paneId, pageAddress(GUIDE_KIND), GUIDE_KIND)
}

/**
 * Build the kit's intent face for one group out of the store's actions.
 * @param groupId - the group the seat draws; every action is bound to it.
 * @param actions - the seat's bound store actions.
 * @param openTab - guide opening through the native controller.
 * @param closeTab - optional guarded close callback.
 * @param splitPane - optional measured native split callback.
 * @param moveIntents - optional guarded merge and docking callbacks.
 * @returns the intents the kit reports gestures to.
 */
export function intentsFor(
  groupId: string,
  actions: Store['actions'],
  openTab: PanelProps['openTab'],
  closeTab?: PanelProps['closeTab'],
  splitPane?: PanelProps['splitPane'],
  moveIntents?: PanelProps['moveIntents'],
): DockIntents {
  return {
    focusTab: (tabId) => { actions.focusTab(groupId, tabId) },
    focusPane: (paneId) => { actions.focusPane(groupId, paneId) },
    splitPane: splitPane ?? ((paneId) => { actions.splitPane(groupId, paneId) }),
    // The guide is unique per pane: the control is drawn only while its pane
    // holds none (`canAddTab` below) and asks for one there without regard to
    // guides in other panes; the store settles the open on a guide the pane
    // already holds, so the ask is idempotent all the same.
    addTab: (paneId) => { openTab(GUIDE_KIND, { paneId, revealIfOpened: false }) },
    closeTab: closeTab ?? ((tabId) => { actions.closeTab(groupId, tabId) }),
    duplicateTab: (tabId) => { actions.duplicateTab(groupId, tabId) },
    floatTab: (tabId, rect?: FloatRect) => { actions.floatTab(groupId, tabId, rect) },
    unfloatPane: moveIntents?.unfloatPane ?? ((paneId) => { actions.unfloatPane(groupId, paneId) }),
    placeTab: moveIntents?.placeTab ?? ((tabId, toPaneId, index) => { actions.placeTab(groupId, tabId, toPaneId, index) }),
    dropTab: moveIntents?.dropTab ?? ((tabId, paneId, zone) => { actions.dropTab(groupId, tabId, paneId, zone) }),
    moveFloat: (paneId, x, y) => { actions.moveFloat(groupId, paneId, x, y) },
    resizeFloat: (paneId, rect) => { actions.resizeFloat(groupId, paneId, rect) },
    resizeSplit: (splitId, sizes) => { actions.resizeSplit(groupId, splitId, sizes) },
  }
}

/** One tab's slot dispatch: which seat, and what to render when no type registered. */
interface TabSlotProps extends Pick<PanelProps, 'sessionId' | 'renderSlot' | 'occurrence' | 'useTabTypes' | 'useTabNavigation' | 'useStore' | 'fullscreen' | 'active' | 'shortcuts' | 'groupId' | 'SessionProvider' | 'useSources' | 'useSessionCatalog' | 'useContentStatus' | 'mountView'> {
  readonly tab: TabRecord
  readonly seat: 'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title'
  readonly fallback: ReactNode
}

/**
 * Dispatch one tab's body or title with stable framework hooks and record lifetime.
 */
function TabSlot({
  renderSlot, occurrence, useTabTypes, useTabNavigation, useStore, fullscreen, shortcuts, active, groupId,
  SessionProvider, useSources, useSessionCatalog, useContentStatus, mountView, tab, seat, fallback,
}: TabSlotProps): ReactNode {
  const { id, sessionId: source, signal, tabActions } = occurrence(tab)
  const flags = useStore(state => state.byGroup[groupId]?.layout.tabs[tab.id])
  const definition = useTabTypes(types => types.find(definition => definition.kind === tab.kind))
  const view = useSources(views => views.find(view => view.sessionId === source))
  const ready = useContentStatus(status => (tab as SidebarRightTabRecord).metadata === undefined || status.get(tab.id) === 'ready')
  const available = useSessionCatalog(catalog => catalog.byId[source] !== undefined)
  useLayoutEffect(() => view === undefined ? undefined : mountView(view.reference), [view?.reference, mountView])
  const hookContext = useMemo((): TabHookContext => ({ useTabInfo: createNativeTabInfoHook(source, {
    groupId,
    tabId: tab.id,
    shortcuts,
    title: seat === 'sidebar.right.pane.tab.title',
    fullscreen,
    active,
    signal,
    actions: tabActions,
    useStore,
    useTabNavigation,
  }) }), [source, groupId, tab.id, seat, fullscreen, active, signal, tabActions, useStore, useTabNavigation, shortcuts])
  const content = view === undefined || !available || !ready ? fallback
    : <SessionProvider session={view.reference}>
      {renderSlot(seat, {}, { entryKey: definition?.id ?? tab.kind, fallback, hookContext })}
    </SessionProvider>
  return seat === 'sidebar.right.pane.tab.title'
    ? <span key={id} className={css.tabTitle} data-sidebar-right-tab={tab.id}
      data-sidebar-right-occurrence={id} data-sidebar-right-tab-title
      data-sidebar-right-preview={flags?.preview === true && flags.pinned !== true || undefined}
      data-sidebar-right-pinned={flags?.pinned || undefined}>
      {flags?.pinned === true && <span className={css.pin} aria-hidden="true"><IconPinOutlineRegular /></span>}{content}</span>
    : <div key={id} className={css.tabBody} data-sidebar-right-tab={tab.id} data-sidebar-right-occurrence={id}>{content}</div>
}

/**
 * Dispatch a tab's body to its registered type.
 */
function bodiesFor(panel: PanelProps): TabRenderer {
  const { t, ...rest } = panel
  // Slot dispatch selects a type; the record key separates bodies of that type.
  return tab => (
    <TabSlot
      key={tab.id}
      {...rest}
      tab={tab}
      seat="sidebar.right.pane.tab"
      fallback={<p className={css.unavailable} data-sidebar-right-unavailable>{t('tab.unavailable')}</p>}
    />
  )
}

/** Dispatch a tab's title to its registered type; without one the chip shows the title captured at open time. */
function titlesFor(panel: PanelProps): TabRenderer {
  return tab => <TabSlot key={tab.id} {...panel} tab={tab} seat="sidebar.right.pane.tab.title" fallback={tab.title} />
}

/** Expand-to-viewport glyph from the shared product artwork. */
function FullscreenGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.33203 10.4054V13.1681C2.33229 13.444 2.55605 13.6681 2.83203 13.6681H5.49512V14.6681H2.83203C2.00376 14.6681 1.33229 13.9963 1.33203 13.1681V10.4054H2.33203ZM14.6689 13.1681C14.6687 13.996 13.9968 14.6676 13.1689 14.6681H10.4951V13.6681H13.1689C13.4445 13.6676 13.6687 13.4437 13.6689 13.1681V10.4054H14.6689V13.1681ZM13.1689 1.33118C13.9969 1.33163 14.6688 2.00315 14.6689 2.83118V5.4054H13.6689V2.83118C13.6688 2.55544 13.4446 2.33162 13.1689 2.33118H10.4951V1.33118H13.1689ZM5.49512 2.33118H2.83203C2.55598 2.33118 2.33218 2.55516 2.33203 2.83118V5.4054H1.33203V2.83118C1.33218 2.00288 2.00369 1.33118 2.83203 1.33118H5.49512V2.33118Z" fill="currentColor" />
    </svg>
  )
}

/** Restore-from-fullscreen glyph from the shared product artwork. */
function ExitFullscreenGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9 2.5V6C9 6.26522 9.10536 6.51957 9.29289 6.70711C9.48043 6.89464 9.73478 7 10 7H13.5" stroke="currentColor" />
      <path d="M7 13.5V10C7 9.73478 6.89464 9.48043 6.70711 9.29289C6.51957 9.10536 6.26522 9 6 9H2.5" stroke="currentColor" />
    </svg>
  )
}

/** The panel's two controls in the kit's top-right chrome seat. */
function PanelChrome({ groupId, fullscreen, actions, t, shortcuts, toggleFullscreen }: Pick<PanelProps, 'groupId' | 'actions' | 't' | 'fullscreen' | 'shortcuts' | 'toggleFullscreen'>): ReactNode {
  const next: DockMode = fullscreen ? 'push' : 'fullscreen'
  const modeLabel = fullscreen ? t('chrome.exitFullscreen') : t('chrome.toFullscreen')
  const mode = shortcuts.find(entry => entry.id === 'pane.fullscreen.toggle')
  const toggle = shortcuts.find(entry => entry.id === 'sidebar.right.toggle')
  return (
    <>
      <Tooltip label={modeLabel} shortcutKeys={mode?.keys} side="bottom" delayMs={500}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={modeLabel}
          aria-keyshortcuts={mode?.aria}
          data-sidebar-right-mode={next}
          onClick={toggleFullscreen}
        >
          {fullscreen ? <ExitFullscreenGlyph /> : <FullscreenGlyph />}
        </button>
      </Tooltip>
      <Tooltip label={t('chrome.collapse')} shortcutKeys={toggle?.keys} side="bottom" delayMs={500}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('chrome.collapseAria')}
          aria-keyshortcuts={toggle?.aria}
          data-sidebar-right-toggle
          onClick={() => { actions.toggleExpanded(groupId) }}
        >
          <IconPanelLeftOutlineRegular className={css.collapseGlyph} />
        </button>
      </Tooltip>
    </>
  )
}

/**
 * The panel: the docked surface with global controls in its top-right pane,
 * anchored to the frame's right edge and slid off it while collapsed.
 */
function SidebarPanel(panel: PanelProps & { width: number; panelRef: RefObject<HTMLDivElement> }): ReactNode {
  const { sessionId, groupId, surface, actions, t, openTab, width, reportRoom, fullscreen, panelRef } = panel
  const { expanded } = surface.layout
  const types = panel.useTabTypes(value => value)
  const flash = panel.useFlash(groupId)
  // Each request plays at most once, and only on screen: the request current
  // when the panel mounts, or one arriving while its group is hidden, is
  // already past. Hiding the group ends a glow in progress.
  const played = useRef(flash?.serial)
  // The glow is DOM-only: the docking kit owns the pane elements it marks.
  useLayoutEffect(() => {
    if (flash === undefined || flash.serial === played.current) return undefined
    played.current = flash.serial
    return panel.active ? flashPane(panelRef.current, flash) : undefined
  }, [flash, panel.active, panelRef])
  // True from the render that opens the on-screen panel until a transition in
  // it ends, the panel closes, or it leaves the screen, which cancels the
  // slide; the stylesheet starts items mounted meanwhile at the closed position.
  const [opened, setOpened] = useState(expanded)
  const [opening, setOpening] = useState(false)
  if (opened !== expanded) {
    setOpened(expanded)
    setOpening(expanded && panel.active)
  } else if (opening && !panel.active) {
    setOpening(false)
  }
  return (
    <div
      ref={panelRef}
      onKeyDown={(event) => {
        if (!panel.active || event.defaultPrevented || event.nativeEvent.isComposing || event.repeat
          || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || (event.code !== 'ArrowLeft' && event.code !== 'ArrowRight')
          || event.currentTarget.ownerDocument.querySelector(modalSelector) !== null) return
        if (panel.navigateHistory?.(event.code === 'ArrowLeft' ? 'back' : 'forward')) event.preventDefault()
      }}
      onMouseUp={(event) => {
        if (!panel.active || event.defaultPrevented || (event.button !== 3 && event.button !== 4)
          || event.currentTarget.ownerDocument.querySelector(modalSelector) !== null) return
        if (panel.navigateHistory?.(event.button === 3 ? 'back' : 'forward')) event.preventDefault()
      }}
      className={css.panel}
      style={{ width: fullscreen ? '100vw' : width,
        '--dsh-sidebar-width': fullscreen ? '100vw' : `${width}px` } as CSSProperties}
      data-sidebar-right-session={sessionId}
      data-sidebar-right-panel={fullscreen ? 'fullscreen' : 'push'}
      data-sidebar-right-open={expanded || undefined}
      data-sidebar-right-opening={opening || undefined}
      onTransitionEnd={opening ? () => { setOpening(false) } : undefined}
      // Dockkit hides individual docked hosts; floating descendants remain accessible.
      aria-hidden={(!expanded && surface.layout.floats.length === 0) || undefined}
    >
      <div className={css.panelBody}>
        <DockLayout
          state={surface.layout}
          canSplit={canSplit(surface.layout) && dockPaneIds(surface.layout).length < 2}
          dropZones="horizontal"
          minPaneFraction={0.2}
          canAddTab={paneId => guideIn(surface.layout, paneId) === undefined}
          canCloseTab={tabId => canCloseTab(surface, tabId)}
          intents={intentsFor(groupId, actions, openTab, panel.closeTab, panel.splitPane, panel.moveIntents)}
          labels={dockLabels(t, panel.shortcuts.find(entry => entry.id === 'pane.split'), panel.shortcuts.find(entry => entry.id === 'page.close'))}
          renderTab={bodiesFor(panel)}
          renderTabTitle={titlesFor(panel)}
          active={panel.active}
          keepMounted={tab => types.find(type => type.kind === tab.kind)?.keepMounted === true}
          getTabTriggerProps={panel.getTabTriggerProps}
          tabMenuOpen={panel.tabMenuOpen}
          chrome={<PanelChrome
            groupId={groupId} fullscreen={fullscreen} actions={actions} t={t}
            shortcuts={panel.shortcuts} toggleFullscreen={panel.toggleFullscreen}
          />}
          onRoom={reportRoom}
        />
      </div>
    </div>
  )
}

/**
 * The right column's occupant: stable tab containers, docked or floating.
 */
export function RightbarSeat({
  sessionId, groupId, SessionProvider, useSources, useSessionCatalog, useContentStatus, mountView, width, viewportWidth, canShow,
  useStore, actions, t, renderSlot, syncPresentation, measureRoom, reportAutoFullscreen,
  openTab, closeTab, navigateHistory, moveIntents, moveIntentsFor, useContextMenu, useContextMenuTarget,
  useTabTypes, useTabNavigation, useFlash, occurrence, active, useShortcuts, splitPane, toggleFullscreen,
}: RightbarSeatProps): ReactNode {
  const { getTriggerProps } = useContextMenu()
  const getTabTriggerProps: PanelProps['getTabTriggerProps'] = (tab, paneId, handlers) =>
    getTriggerProps({ kind: 'tab', value: { sessionId: occurrence(tab).sessionId, tab, paneId } }, handlers)
  // The root store contains one authoritative surface per resolved layout group.
  const shortcuts = useShortcuts(entries => entries)
  const surface = useStore(state => state.byGroup[groupId])
  const tabMenuOpen = useContextMenuTarget(target => target?.kind === 'tab'
    && (target.value.sessionId === sessionId || surface?.layout.tabs[target.value.tab.id] !== undefined))
  const shown = active && surface !== undefined && surface.layout.expanded
  const autoFullscreen = viewportWidth < 768
  const fullscreen = autoFullscreen || surface?.layout.mode === 'fullscreen'
  const panelRef = useRef<HTMLDivElement | null>(null)
  // A reading never re-renders anything: the service applies it when it splits.
  const reportRoom = useCallback((fits: ReadonlyMap<PaneId, HalvesFit>): void => {
    measureRoom(groupId, paneId => fits.get(paneId)?.row !== false)
  }, [measureRoom, groupId])
  const track = shown && !autoFullscreen

  useEffect(() => {
    if (active && surface === undefined) actions.open(groupId)
  }, [actions, groupId, surface, active])

  useLayoutEffect(() => {
    if (shown && !fullscreen && !canShow) actions.setExpanded(groupId, false)
  }, [actions, groupId, shown, fullscreen, canShow])

  // Read only when the fullscreen command runs, after this commit has settled.
  useLayoutEffect(() => { if (active) reportAutoFullscreen(autoFullscreen) }, [reportAutoFullscreen, autoFullscreen, active])

  // Fullscreen leaves the previous column report in force until its own slide
  // completes. Normal presentation and zero-duration transitions report before paint.
  useLayoutEffect(() => {
    if (!active) return
    let disposed = false
    const reportWhenCovered = (): void => {
      if (disposed) return
      // A shown panel renders unconditionally and attaches its ref before this effect.
      const entering = shown && fullscreen
        ? (panelRef.current as HTMLDivElement).getAnimations({ subtree: true }).filter(animation =>
          'transitionProperty' in animation && animation.transitionProperty === 'transform'
          && animation.playState !== 'finished' && animation.playState !== 'idle')
        : []
      if (entering.length === 0) {
        syncPresentation({ shown, track, fullscreen })
        return
      }
      // Cancellation can replace the transition or remove it for reduced motion.
      void Promise.allSettled(entering.map(animation => animation.finished)).then(reportWhenCovered)
    }
    reportWhenCovered()
    return () => { disposed = true }
  }, [sessionId, shown, track, fullscreen, syncPresentation, active])
  // Leaving is part of that report: a seat that unmounts with its group must
  // hand the track back rather than leave one sized for a surface nobody draws.
  useLayoutEffect(() => active
    ? () => { syncPresentation({ shown: false, track: false, fullscreen: false }) }
    : undefined, [syncPresentation, active])

  if (surface === undefined) return null
  const panel: PanelProps = {
    sessionId, groupId, SessionProvider, useSources, useSessionCatalog, useContentStatus, mountView, actions, t, renderSlot,
    surface, openTab, closeTab, navigateHistory, moveIntents: moveIntentsFor?.(groupId) ?? moveIntents,
    getTabTriggerProps, tabMenuOpen, useTabTypes, useTabNavigation, useFlash, useStore, occurrence,
    fullscreen, autoFullscreen, reportRoom, active, shortcuts, splitPane, toggleFullscreen,
  }
  return <SidebarPanel {...panel} width={width} panelRef={panelRef} />
}
