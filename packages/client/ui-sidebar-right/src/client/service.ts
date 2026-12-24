/** Native sidebar commands prepare one group surface, confirm affected occurrences and publish the authoritative commit. */
import { sidebarTargetFromElement, type SidebarRightTarget } from './focus.ts'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DockIntents, DockMode, DockZone, FloatRect, LayoutState, PaneId, SplitId, TabId, TabRecord } from '@deepseek-ai/dsh-client-ui-dockkit'
import { activeDockPaneId, canSplit, dockPaneIds, findContentTab, findPaneContentTab, findTabPane, getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { BoundActions } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SidebarRightNavigationParams, SidebarRightResourceParams, SidebarRightTabParamsFor } from './contract/params.ts'
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import type {
  SidebarRightContentCallbacks, SidebarRightContentCheckpoint, SidebarRightContentDestination,
  SidebarRightContentNavigation, SidebarRightContentRestorer, SidebarRightContentStatus,
  SidebarRightNavigation, SidebarRightNavigationOptions, SidebarRightPreparedPublication,
} from './content.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { pageAddress, type SidebarRightSeed } from './contract/seed.ts'
import type { SidebarRightDestination } from './contract/slots.ts'
import type { SidebarRightSelection } from './selection.ts'
import type { SidebarRightTabClaim, SidebarRightTabRegistry, SidebarRightTabDefinition } from './tab-registry.ts'
import {
  canCloseTab, createSurface, findHostContentTab, prepareOpenContent, prepareTabRecord,
  type OpenContentIntent, type SidebarRightTabRecord, type SidebarRightState, type SurfaceState,
} from './stores.ts'
import { checkpointNavigation, recordNavigation, sameDestination } from './navigation.ts'
import type { createSidebarRightStore } from './stores.ts'
import { TabDomain, type PinResource, type SidebarRightNavigator, type TabOccurrence } from './tab-domain.ts'
import { SidebarTabInventory } from './tab-inventory.ts'
import { adjacentPaneId } from './placement.ts'

/** The seat's bound action set. */
export type SurfaceActions = BoundActions<ReturnType<typeof createSidebarRightStore>>

/** Root native store with group surfaces and one synchronous action face. */
export interface SidebarRightSurfaceStore {
  readonly actions: SurfaceActions
  getSnapshot(): SidebarRightState
  subscribe(listener: () => void): () => void
}

function bindActions(actions: SurfaceActions, groupId: string): SurfaceActions {
  return {
    open: (_owner: string) => { actions.open(groupId) },
    setExpanded: (_owner: string, expanded: boolean) => { actions.setExpanded(groupId, expanded) },
    toggleExpanded: (_owner: string) => { actions.toggleExpanded(groupId) },
    setMode: (_owner: string, mode: DockMode) => { actions.setMode(groupId, mode) },
    splitPane: (_owner: string, paneId?: PaneId, settled?: (paneId: PaneId) => void) => { actions.splitPane(groupId, paneId, settled) },
    openContent: (_owner: string, intent: OpenContentIntent, settled: (tabId: TabId) => void) => {
      actions.openContent(groupId, intent, settled)
    },
    commitPrepared: (_owner: string, surface: SurfaceState, publish?: () => void) => { actions.commitPrepared(groupId, surface, publish) },
    duplicateTab: (_owner: string, tabId: TabId) => { actions.duplicateTab(groupId, tabId) },
    closeTab: (_owner: string, tabId: TabId) => { actions.closeTab(groupId, tabId) },
    focusTab: (_owner: string, tabId: TabId) => { actions.focusTab(groupId, tabId) },
    focusPane: (_owner: string, paneId: PaneId) => { actions.focusPane(groupId, paneId) },
    placeTab: (_owner: string, tabId: TabId, toPaneId: PaneId, index: number) => { actions.placeTab(groupId, tabId, toPaneId, index) },
    dropTab: (_owner: string, tabId: TabId, paneId: PaneId, zone: DockZone) => { actions.dropTab(groupId, tabId, paneId, zone) },
    floatTab: (_owner: string, tabId: TabId, rect?: FloatRect) => { actions.floatTab(groupId, tabId, rect) },
    unfloatPane: (_owner: string, paneId: PaneId) => { actions.unfloatPane(groupId, paneId) },
    moveFloat: (_owner: string, paneId: PaneId, x: number, y: number) => { actions.moveFloat(groupId, paneId, x, y) },
    resizeFloat: (_owner: string, paneId: PaneId, rect: FloatRect) => { actions.resizeFloat(groupId, paneId, rect) },
    resizeSplit: (_owner: string, splitId: SplitId, sizes: readonly number[]) => { actions.resizeSplit(groupId, splitId, sizes) },
    undo: (_owner: string) => { actions.undo(groupId) },
    redo: (_owner: string) => { actions.redo(groupId) },
  }
}

/** One adoption of a session's store; the token a release compares against. */
interface Adoption {
  guideSource?: SessionId
  readonly sync?: () => void
  readonly groupId: string
  readonly store: SidebarRightSurfaceStore
  readonly unsubscribe: () => void
}

/** The room rule's verdict for a docked pane, as a seat's docking kit last measured it: whether two working halves would fit. */
type RoomRule = (paneId: PaneId) => boolean

/** Plugin-owned Session state the controller reads; the plugin writes it through the factory's callbacks. */
interface SidebarRightSessions {
  /** Each Session's latest adopted store. */
  readonly adopted: ReadonlyMap<SessionId, Adoption>
  readonly groups: Map<SidebarRightLayoutGroupId, Adoption>
  /** Each Session's room rule as its seat last reported it; a Session without one has room in every pane. */
  readonly rooms: ReadonlyMap<SessionId, RoomRule>
  /** The Session the plugin names as on screen. */
  readonly onScreen: ObservableSnapshot<SessionId | undefined>
  /** Open tab metadata across saved and adopted Sessions. */
  readonly openTabs: SidebarTabInventory['source']
  readonly operations: Map<string, Operation>
  /** Each group/Session's flash source, created on first use and released when forgotten. */
  readonly flashes: Map<string, SnapshotStore<SidebarRightFlash | undefined>>
}

/**
 * Create the public controller and the plugin-private Session callbacks.
 * Adoption reconciles restored records before any seat renders, then follows commits.
 * @param tabs - registered tab types.
 * @param pin - resource retention for an occurrence's lifetime.
 * @param host - the viewport rule and focus continuity the commands use.
 * @returns the controller; store adoption and scope removal; naming the on-screen Session; and recording a seat's room rule.
 */
export function createSidebarRightController(tabs: SidebarRightTabRegistry, pin: PinResource, host: SidebarRightHost): {
  controller: SidebarRightController
  adopt: (sessionId: SessionId, store: SidebarRightSurfaceStore) => () => void
  forget: (sessionId: SessionId) => void
  show: (sessionId: SessionId | undefined) => void
  measure: (sessionId: SessionId, canSplitPane: RoomRule) => void
  adoptGroup: (groupId: SidebarRightLayoutGroupId, store: SidebarRightSurfaceStore) => () => void
  bind: (sessionId: SessionId, groupId: SidebarRightLayoutGroupId) => void
} {
  const adopted = new Map<SessionId, Adoption>()
  const groups = new Map<SidebarRightLayoutGroupId, Adoption>()
  const rooms = new Map<SessionId, RoomRule>()
  const onScreen = createSnapshotStore<SessionId | undefined>(undefined)
  const inventory = new SidebarTabInventory()
  const operations = new Map<string, Operation>()
  const flashes = new Map<string, SnapshotStore<SidebarRightFlash | undefined>>()
  const controller = new SidebarRightController(tabs, pin, host,
    { adopted, groups, rooms, onScreen, openTabs: inventory.source, operations, flashes })
  return {
    controller,
    forget: (sessionId) => {
      operations.get(sessionId)?.controller.abort(STALE_REQUEST)
      inventory.remove(sessionId)
      rooms.delete(sessionId)
      flashes.delete(sessionId)
    },
    show: (sessionId) => {
      if (onScreen.getSnapshot() !== sessionId) onScreen.set(sessionId)
      if (sessionId === undefined) return
      const adoption = adopted.get(sessionId)
      if (adoption !== undefined && adoption.guideSource !== sessionId) {
        adoption.guideSource = sessionId
        adoption.sync?.()
      }
    },
    measure: (sessionId, canSplitPane) => { rooms.set(sessionId, canSplitPane) },
    bind(sessionId, groupId) {
      const adoption = groups.get(groupId)
      if (adoption === undefined) throw new Error('Sidebar group has no native store adoption')
      adopted.set(sessionId, adoption)
      if (adoption.guideSource === undefined || onScreen.getSnapshot() === sessionId) {
        adoption.guideSource = sessionId
        adoption.sync?.()
      }
    },
    adoptGroup(groupId, store) {
      const sync = (): void => {
        const surface = store.getSnapshot().byGroup[groupId]
        if (surface !== undefined) controller.tabDomain.syncGroup(groupId, surface.layout, adoption.guideSource,
          () => { controller.bindPreparedCallbacks(groupId) })
        controller.reconcileContent(groupId)
        inventory.updateGroup(groupId, surface, adoption.guideSource)
      }
      const adoption: Adoption = {
        groupId, sync, store: { ...store, actions: bindActions(store.actions, groupId) }, unsubscribe: store.subscribe(sync),
      }
      groups.get(groupId)?.unsubscribe()
      groups.set(groupId, adoption)
      sync()
      return () => {
        adoption.unsubscribe()
        if (groups.get(groupId) !== adoption) return
        operations.get(groupId)?.controller.abort(STALE_REQUEST)
        groups.delete(groupId)
        flashes.delete(groupId)
        for (const [source, binding] of adopted) if (binding === adoption) adopted.delete(source)
      }
    },
    adopt(sessionId, store) {
      operations.get(sessionId)?.controller.abort(STALE_REQUEST)
      adopted.get(sessionId)?.unsubscribe()
      const sync = (): void => {
        const surface = store.getSnapshot().byGroup[sessionId]
        inventory.update(sessionId, Object.values(surface?.layout.tabs ?? {}))
        if (surface !== undefined) controller.tabDomain.sync(sessionId, surface.layout)
      }
      const adoption: Adoption = { groupId: sessionId, store, unsubscribe: store.subscribe(sync) }
      adopted.set(sessionId, adoption)
      sync()
      return () => {
        adoption.unsubscribe()
        if (adopted.get(sessionId) === adoption) {
          operations.get(sessionId)?.controller.abort(STALE_REQUEST)
          adopted.delete(sessionId)
        }
      }
    },
  }
}

/** What the controller needs from the page around it: the viewport rule and focus continuity. */
export interface SidebarRightHost {
  /**
   * Whether the viewport is narrow enough that an expanded panel is presented fullscreen.
   * @returns the rule's verdict for the frame width the seats last rendered at.
   */
  readonly autoFullscreen: () => boolean
  /**
   * @param sourceSessionId - exact business source.
   * @param signal - transaction cancellation.
   * @returns resolves after a validated source baseline is available.
   */
  readonly prepareSource?: (sourceSessionId: SessionId, signal: AbortSignal) => void | Promise<void>
  /** Ownership resolved by the native root before an awaited command may capture its group. */
  readonly selection?: ObservableSnapshot<SidebarRightSelection>
  /** @param source - exact business source. @param signal - preparation lifetime. @returns source lease release after readiness. */
  readonly retainSource?: (source: SessionId, signal: AbortSignal) => Promise<() => void>
  /** Exact catalog used to cancel preparation when its source becomes unavailable. */
  readonly sourceCatalog?: ObservableSnapshot<SessionListState>
  /** @returns current registered seed for prepared native planners. */
  readonly seed?: () => SidebarRightSeed
  /**
   * Commit a page operation and focus the pane it selects.
   * @param sessionId - the Session whose page is opening.
   * @param open - the synchronous operation; returns the selected pane, or `undefined` when unchanged.
   */
  readonly openWithFocus: (sessionId: SessionId, open: () => PaneId | undefined) => void
  /**
   * Commit a keyboard/menu close and retain focus on a surviving visible pane.
   * @param sessionId - the Session whose page is closing.
   * @param paneId - the pane whose page is closing.
   * @param close - the synchronous cleanup and removal.
   */
  readonly closeWithFocus: (sessionId: SessionId, paneId: PaneId, close: () => void) => void
}

/** Where an open lands; every field is optional and the defaults are the common case. */
export interface SidebarRightPlacement {
  /** Native group for an occurrence-owned action; omitted for selected-Session opens. */
  readonly groupId?: SidebarRightLayoutGroupId | undefined
  /** Replace an unpinned preview in the destination pane when opening new content without a split. */
  readonly preview?: boolean
  /** Land a new tab in this pane instead of the active docked one. */
  readonly paneId?: PaneId
  /** Prefer a new pane for new content; use the target pane when splitting is unavailable. */
  readonly preferNewPane?: boolean
  /** Edge for `preferNewPane`; defaults to the target pane's right. Replacement and reveal take precedence. */
  readonly splitDirection?: Exclude<DockZone, 'center'>
  /** Take this tab's place — its pane and its strip slot — and close it in the same step when opening new content. */
  readonly replaceTab?: TabId
  /**
   * Resource tabs reveal an existing (kind, contentId) by default; `false`
   * permits duplicates. Pages always deduplicate within the target pane.
   */
  readonly revealIfOpened?: boolean
}

/** How a caller wants a resource opened. */
export interface SidebarRightOpenResourceOptions extends SidebarRightPlacement {
  /** Name the opening type instead of letting the registry rank claims; its `canOpen` still applies. */
  readonly kind?: string
  /** The resource's navigation parameters, typed by resource type; delivered as `navigation.params`. */
  readonly params?: SidebarRightResourceParams
  /**
   * Settle the resource in this host, matched by Session, claimed kind, and
   * content id; `paneId`, `preferNewPane`, `replaceTab`, and `revealIfOpened`
   * are then ignored and no tab closes.
   */
  readonly destination?: SidebarRightDestination
}

/** How a caller wants a page type opened. */
export interface SidebarRightOpenTabOptions<K extends string = string> extends SidebarRightPlacement {
  /** That kind's navigation parameters, typed by kind; delivered as `navigation.params`. */
  readonly params?: SidebarRightTabParamsFor<K>
}

/** The scheme every resource address carries; anything else is not a resource this face opens. */
const RESOURCE_SCHEME = 'dsh-resource://'

/** A request to highlight the pane holding a revealed tab; `serial` changes on every request, so a repeat restarts the highlight. */
export interface SidebarRightFlash {
  readonly paneId: PaneId
  readonly serial: number
}

/** Cleanup before explicit removal; rejection preserves the record. */
export type SidebarRightCloseHandler = (sessionId: SessionId, tab: TabRecord) => void | Promise<void>

/** Information supplied before removal or another navigation to an existing record. */
export interface SidebarRightCloseGuardContext {
  readonly reason: 'close' | 'replace' | 'navigate'
  /** Aborted when this request is canceled, superseded, or loses its captured owner. */
  readonly signal: AbortSignal
  /** Requested navigation for replacement or an existing destination. */
  readonly navigation?: { readonly address: string; readonly params: SidebarRightNavigationParams }
}

/** Confirmation before cleanup or navigation; false preserves the complete current record. */
export type SidebarRightCloseGuard = (sessionId: SessionId, tab: TabRecord,
  context: SidebarRightCloseGuardContext) => boolean | Promise<boolean>

/** Notification owned by the same registration as its confirmation policy. */
export interface SidebarRightCloseGuardOptions {
  /**
   * Observe an explicit committed removal, once; shutdown and stale requests never notify.
   * @param sessionId - exact business source of the removed record.
   * @param tab - record removed by the commit.
   * @param reason - explicit close or replacement.
   */
  readonly onClosed?: (sessionId: SessionId, tab: TabRecord, reason: 'close' | 'replace') => void
}

/** Cancellation of an attributed sidebar operation. */
export interface SidebarRightRequestOptions {
  readonly sourceSessionId?: SessionId
  readonly content?: {
    readonly metadata?: JsonValue
    readonly title?: string
    readonly resourceMissing?: boolean
    readonly callbacks?: SidebarRightContentCallbacks
    readonly publication?: SidebarRightPreparedPublication
  }
  readonly signal?: AbortSignal
}

/** A resource or page to open through the native placement and navigation path. */
export type SidebarRightOpenRequest =
  | { readonly type: 'resource'; readonly address: string; readonly options?: SidebarRightOpenResourceOptions }
  | { readonly type: 'tab'; readonly kind: string; readonly options?: SidebarRightOpenTabOptions }

/** The identity actually selected by the committed native open, or an unchanged request. */
export type SidebarRightOpenResult =
  | {
    readonly status: 'opened'
    readonly sessionId: SessionId
    readonly groupId?: SidebarRightLayoutGroupId | undefined
    readonly tabId: TabId
    readonly paneId: PaneId
    readonly occurrence: TabOccurrence
  }
  | { readonly status: 'vetoed' | 'stale' }

/** Outcome of an attributed close; cancellation and owner errors reject instead. */
export type SidebarRightCloseResult = 'closed' | 'vetoed' | 'stale'

interface ClosePolicy {
  readonly guard: SidebarRightCloseGuard
  readonly options: SidebarRightCloseGuardOptions
}

interface Approval {
  readonly tab: TabRecord
  readonly occurrence: TabOccurrence
  readonly revision: number
  readonly reason: SidebarRightCloseGuardContext['reason']
  readonly policy: ClosePolicy | undefined
  readonly cleanup: SidebarRightCloseHandler | undefined
  readonly content: SidebarRightContentCallbacks | undefined
}

type Unchanged = { readonly status: 'vetoed' | 'stale' }
type Settling<T> = T | Promise<T>

const STALE_REQUEST = Symbol('sidebar request lost its owner')
const DEFAULT_SEED: SidebarRightSeed = { kind: 'guide', title: 'Start' }

interface Operation {
  readonly controller: AbortController
  current(): boolean
  commit<T>(write: () => T): T | Unchanged
  dispose(): void
  run<T>(run: () => Settling<T | Unchanged>): Settling<T | Unchanged>
  release(release: () => void): void
  trackSource(sourceSessionId: SessionId): void
}

/** The outward right-Sidebar face (`ctx.sidebarRight`). */
export interface ISidebarRight {
  /**
   * The Session on screen, or `undefined` while none is (a global panel fills
   * the main column, or no Session is selected).
   */
  readonly mounted: ObservableSnapshot<SessionId | undefined>
  /**
   * Open a resource: claim it, place it, reveal the column, record the navigation.
   * @param address - a `dsh-resource://<type>/…` address.
   * @param options - placement or explicit host, the opening type, and navigation parameters.
   */
  openResource(address: string, options?: SidebarRightOpenResourceOptions): void
  /**
   * Open a page type by kind: the type in force for it, at the address this
   * package records pages under. A kind nothing registered throws.
   * @param kind - the page type's kind.
   * @param options - placement and that kind's navigation parameters.
   */
  openTab<K extends string>(kind: K, options?: SidebarRightOpenTabOptions<K>): void
  /**
   * Close one tab of the on-screen Session; the sole docked guide remains open.
   * @param tabId - the tab to close.
   */
  close(tabId: TabId): void
  /**
   * Hide a tab: close its floating occurrence, or collapse its docked column.
   * @param tabId - the tab to hide; missing tabs are unchanged.
   */
  hide(tabId: TabId): void
  /**
   * The active tab of the active pane.
   * @returns the record, or `undefined` with no Session on screen.
   */
  active(): TabRecord | undefined
  /**
   * Whether the column is currently showing its panel.
   * @returns `true` while expanded; `false` while collapsed to its rail.
   */
  isExpanded(): boolean
  /** Collapse the column, or expand it and focus its active dock pane. Recorded in the sequence. */
  toggleExpanded(): void
  /**
   * Focus a tab and the pane holding it, raising a floating one. Recorded.
   * @param tabId - the tab; one that does not exist is left alone.
   */
  focus(tabId: TabId): void
  /**
   * Split a docked pane to its right and seed the new pane, under the same
   * pane budget and measured room rule. Recorded when it splits.
   * @param paneId - the pane to split; defaults to the active docked pane.
   * @returns the new pane's id, or `undefined` when nothing was split.
   */
  split(paneId?: PaneId): PaneId | undefined
  /**
   * Take a docked tab out into a floating panel. Recorded.
   * @param tabId - the tab; one that is missing or already floating is left alone.
   * @param rect - the panel's rectangle; defaults to the cascade from the last panel.
   */
  float(tabId: TabId, rect?: FloatRect): void
  /**
   * Return a floating panel's tab to the active docked pane. Recorded.
   * @param paneId - the floating pane; one that is missing or docked is left alone.
   */
  dock(paneId: PaneId): void
}

/** Content-provider operations independent of the native docking layout. */
export interface ISidebarRightClient extends ISidebarRight, SidebarRightNavigator {
  /** Metadata derived from the active provider's authoritative instances. */
  readonly openTabs: SidebarTabInventory['source']
  /** Resource occurrence lifecycle owned by the active provider. */
  readonly tabDomain: Pick<TabDomain, 'occurrence' | 'occurrenceById'>
  /**
   * Read committed records belonging to one Session's content.
   * @param sessionId - originating Session.
   * @returns its saved or adopted records, or an empty list when unavailable.
   */
  tabsIn(sessionId: SessionId): readonly TabRecord[]
  /**
   * Capture a committed group tab with its current occurrence and navigation revision.
   * @param groupId - native layout owner.
   * @param tabId - qualified native record.
   * @returns live captured target, or undefined when its record or source is unavailable.
   */
  targetForTab(groupId: SidebarRightLayoutGroupId, tabId: TabId): SidebarRightTarget | undefined
  /**
   * Resolve a persisted or wire pane identifier against its native group.
   * @param groupId - native layout owner.
   * @param rawPaneId - persisted or wire pane identifier.
   * @returns captured native target, or undefined when the pane or source is unavailable.
   */
  resolvePaneTarget(groupId: SidebarRightLayoutGroupId, rawPaneId: string): SidebarRightTarget | undefined
  /**
   * Capture a native pane and its active tab, if present.
   * @param groupId - native layout owner.
   * @param paneId - group-local pane.
   * @returns live captured target, or undefined when the pane or source is unavailable.
   */
  targetForPane(groupId: SidebarRightLayoutGroupId, paneId: PaneId): SidebarRightTarget | undefined
  /**
   * Capture the nearest existing dock pane without changing layout or focus.
   * Uses split proportions, then edge gap, perpendicular center distance and tree preorder.
   * @param groupId - native layout owner.
   * @param paneId - source docked pane; floating panes have no docked neighbor.
   * @param direction - requested side; candidate centers must lie strictly on that side.
   * @returns current captured target, or undefined when the source, neighbor or ownership is unavailable.
   */
  adjacentPaneTarget(groupId: SidebarRightLayoutGroupId, paneId: PaneId,
    direction: Exclude<DockZone, 'center'>): SidebarRightTarget | undefined
  /**
   * Capture the focused Sidebar pane or the selected Session's active dock pane.
   * @param element - interaction origin; defaults to document focus, while null selects the active dock pane.
   * @returns attributable target, or undefined for stale Sidebar markup or unavailable ownership.
   */
  commandTarget(element?: Element | null): SidebarRightTarget | undefined
  /**
   * Open a page from a captured pane using the guide's replacement and floating placement rules.
   * @param kind - registered page kind.
   * @param target - caller's attributable destination.
   */
  openTabFromTarget(kind: string, target: SidebarRightTarget): void
  /**
   * Register confirmation and committed-removal observation for an owned tab kind.
   * @param kind - owned tab kind.
   * @param guard - confirmation before cleanup or navigation.
   * @param options - committed removal notification.
   * @returns effect-scoped disposer.
   */
  registerCloseGuard(kind: string, guard: SidebarRightCloseGuard, options?: SidebarRightCloseGuardOptions): () => void
  /**
   * Await confirmation and cleanup before removing a captured page or collapsing the sole guide.
   * @param target - captured current page.
   * @param options - cancellation.
   * @returns committed removal/collapse, veto, or stale identity.
   */
  requestClose(target: SidebarRightTarget, options?: SidebarRightRequestOptions): Promise<SidebarRightCloseResult>
  /**
   * Open through a captured native destination and await its actual commit.
   * @param request - resource or page and native placement.
   * @param target - captured current destination.
   * @param options - cancellation.
   * @returns the actual committed identity, veto, or stale request.
   */
  openToTarget(request: SidebarRightOpenRequest, target: SidebarRightTarget,
    options?: SidebarRightRequestOptions): Promise<SidebarRightOpenResult>
  /**
   * Capture selected native ownership before asynchronous feature preparation.
   * @param sourceSessionId - independent business source retained through publication.
   * @param options - explicit target, cancellation and original request identity.
   * @returns one native generation-validated token; unavailable or changed ownership rejects.
   */
  beginSourceNavigation(sourceSessionId: SessionId, options?: SidebarRightNavigationOptions): Promise<SidebarRightNavigation>
  /**
   * Save metadata without focusing, navigating or adding content history.
   * @param target - exact native occurrence.
   * @param content - saved metadata.
   * @returns true after publishing metadata, or false for stale identity.
   */
  checkpoint(target: SidebarRightTarget, content: SidebarRightContentCheckpoint): boolean
  /**
   * Protect a captured record from replacement by preview opens without focusing or adding history.
   * @param target - exact native occurrence.
   * @returns true after pinning, or false for stale identity.
   */
  pin(target: SidebarRightTarget): boolean
  /** Availability of durable feature occurrences; native records remain authoritative. */
  readonly contentStatus: ObservableSnapshot<ReadonlyMap<TabId, SidebarRightContentStatus>>
  /**
   * Register a restorer for saved content; unregistering aborts preparation and retains records.
   * @param kind - feature kind.
   * @param restorer - exact-source prepared restorer.
   * @returns idempotent effect disposer; unloading retains records.
   */
  registerContentRestorer(kind: string, restorer: SidebarRightContentRestorer): () => void
  /**
   * Prepare a retained content destination and advance its history cursor only at successful commit.
   * @param target - captured occurrence.
   * @param direction - retained content destination.
   * @returns actual native commit, veto or stale outcome.
   */
  navigateHistory(target: SidebarRightTarget, direction: 'back' | 'forward'): Promise<SidebarRightOpenResult>
  /**
   * Register cleanup before explicit removal; rejection preserves the record.
   * @param kind - owned resource kind.
   * @param handler - cleanup that must complete before removal.
   * @returns effect-scoped disposer.
   */
  registerCloseHandler(kind: string, handler: SidebarRightCloseHandler): () => void
}

/** Cross-plugin right-Sidebar face (ctx.sidebarRight). */
export class SidebarRightController implements ISidebarRight, ISidebarRightClient {
  /** Open tab metadata across saved and adopted Sessions, independent of visible seats. */
  readonly openTabs: SidebarTabInventory['source']
  /** The on-screen Session; see {@link ISidebarRight.mounted}. */
  readonly mounted: ObservableSnapshot<SessionId | undefined>
  private readonly adopted: ReadonlyMap<SessionId, Adoption>
  private readonly groups: Map<SidebarRightLayoutGroupId, Adoption>
  private readonly rooms: ReadonlyMap<SessionId, RoomRule>
  private readonly flashes: Map<string, SnapshotStore<SidebarRightFlash | undefined>>
  private readonly closeHandlers = new Map<string, SidebarRightCloseHandler>()
  private readonly closePolicies = new Map<string, ClosePolicy>()
  private readonly operations: Map<string, Operation>
  private publishing = false
  private disposed = false
  private readonly requestEntries = new WeakMap<object, { source: SessionId; entry: Promise<SidebarRightNavigation> }>()
  private readonly pendingCallbacks = new Map<TabId, SidebarRightContentCallbacks>()
  private readonly pendingReplaceOpens = new Map<TabId, Promise<SidebarRightOpenResult>>()
  private readonly contentCallbacks = new WeakMap<TabOccurrence, SidebarRightContentCallbacks>()
  private readonly status = createSnapshotStore<ReadonlyMap<TabId, SidebarRightContentStatus>>(new Map())
  readonly contentStatus: ObservableSnapshot<ReadonlyMap<TabId, SidebarRightContentStatus>> = this.status
  private readonly restorers = new Map<string, SidebarRightContentRestorer>()
  private readonly restoring = new Map<TabOccurrence, {
    controller: AbortController
    restorer: SidebarRightContentRestorer
    tab: SidebarRightTabRecord
    definition: SidebarRightTabDefinition
  }>()
  private readonly lifecycleReleases: (() => void)[] = []
  private readonly cleanups = new WeakMap<TabOccurrence, { handler: SidebarRightCloseHandler; result: void | Promise<void> }>()

  /**
   * Bind initial prepared callbacks before authoritative inventory observers may act.
   * @internal
   * @param groupId - group whose domain just synchronized.
   */
  bindPreparedCallbacks(groupId: SidebarRightLayoutGroupId): void {
    for (const [tabId, callbacks] of this.pendingCallbacks) {
      const target = this.targetForTab(groupId, tabId)
      if (target?.occurrence === undefined) continue
      this.contentCallbacks.set(target.occurrence, callbacks)
      this.pendingCallbacks.delete(tabId)
      this.setContentStatus(tabId, 'ready')
    }
  }

  private publish(adoption: Adoption, surface: SurfaceState, destination: SidebarRightContentDestination | undefined,
    publication?: SidebarRightPreparedPublication): void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    this.publishing = true
    try {
      adoption.store.actions.commitPrepared(adoption.groupId, surface, () => {
        if (publication === undefined || destination === undefined) return
        try { publication.apply(destination) }
        catch (error) {
          try { publication.rollback() }
          catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Sidebar feature rollback failed') }
          throw error
        }
      })
    } finally { this.publishing = false }
  }

  /** Capture selected native ownership and retain its independent source before asynchronous preparation. */
  beginSourceNavigation(sourceSessionId: SessionId, options: SidebarRightNavigationOptions = {}): Promise<SidebarRightNavigation> {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (options.request !== undefined) {
      const cached = this.requestEntries.get(options.request)
      if (cached !== undefined) {
        if (cached.source !== sourceSessionId) throw new Error('Sidebar request cannot change its business source')
        return cached.entry
      }
    }
    const entry = this.beginNavigationEntry(sourceSessionId, options)
    if (options.request !== undefined) this.requestEntries.set(options.request, { source: sourceSessionId, entry })
    return entry
  }

  private async beginNavigationEntry(sourceSessionId: SessionId, options: SidebarRightNavigationOptions,
    historyReplay?: SurfaceState['navigationHistory']): Promise<SidebarRightNavigation> {
    options.signal?.throwIfAborted()
    const selected = this.host.selection?.getSnapshot()
    const owner = selected === undefined ? this.mounted.getSnapshot() : selected.status === 'absent' ? undefined : selected.sessionId
    let target = options.target
    const foreground = target === undefined || historyReplay !== undefined
    if (target === undefined) {
      if (owner === undefined) throw new Error('Sidebar has no selected Session owner')
      const selection = this.host.selection
      if (selection !== undefined && selected?.status !== 'ready') await new Promise<void>((resolve, reject) => {
        const ownership = selection
        const release = ownership.subscribe(check)
        const stop = () => { release(); options.signal?.removeEventListener('abort', abort) }
        const abort = () => {
          stop()
          // Preserve the caller's cancellation reason.
          reject(options.signal?.reason)
        }
        function check(): void {
          const current = ownership.getSnapshot()
          if (current.status === 'absent' || current.sessionId !== owner) { stop(); reject(new Error('Sidebar selected owner changed')); return }
          if (current.status === 'unavailable') {
            stop()
            // Ownership preserves the provider's original failure reason.
            reject(current.error); return
          }
          if (current.status === 'ready') { stop(); resolve() }
        }
        options.signal?.addEventListener('abort', abort, { once: true })
        if (options.signal?.aborted) abort(); else check()
      })
      if (this.mounted.getSnapshot() !== owner) throw new Error('Sidebar selected owner changed before native capture')
      target = this.commandTarget(null)
    }
    if (target === undefined || target.groupId === undefined || !this.targetCurrent(target, foreground)) throw new Error('Sidebar target is unavailable')
    const operation = this.beginOperation(target.sessionId, foreground, { ...options, sourceSessionId }, [], target)
    if (operation === undefined) throw new Error('Sidebar native owner is unavailable')
    try {
      const release = await this.host.retainSource?.(sourceSessionId, operation.controller.signal)
      if (release !== undefined) operation.release(release)
      else await this.host.prepareSource?.(sourceSessionId, operation.controller.signal)
      if (!operation.current()) throw new Error('Sidebar navigation became stale before source readiness')
    } catch (error) { operation.dispose(); throw error }
    let claimed = target
    const token: SidebarRightNavigation = {
      groupId: target.groupId, sourceSessionId, signal: operation.controller.signal,
      current: () => operation.current() && this.targetCurrent(claimed, foreground),
      cancel: (reason) => { operation.controller.abort(reason); operation.dispose() },
      claim: (destination) => {
        if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
        if (!token.current() || destination.groupId !== claimed.groupId || !this.targetCurrent(destination, false)) return false
        claimed = destination
        return true
      },
      open: async (request, requestOptions = {}) => {
        if (!token.current()) return { status: 'stale' }
        return this.openTarget(request, claimed, { ...requestOptions, sourceSessionId: requestOptions.sourceSessionId ?? sourceSessionId },
          true, operation, foreground)
      },
      commit: async (content, publication) => {
        if (!token.current() || claimed.tabId === undefined) return { status: 'stale' }
        return this.commitContent(claimed, content, publication, operation, foreground, historyReplay)
      },
    }
    return token
  }

  /** Save metadata without focusing, navigating or adding content history. */
  checkpoint(target: SidebarRightTarget, content: SidebarRightContentCheckpoint): boolean {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (!this.targetCurrent(target, false) || target.tabId === undefined) return false
    const adoption = this.adoptionFor(target.sessionId, target.groupId)
    const surface = adoption?.store.getSnapshot().byGroup[adoption.groupId]
    const tab = surface?.layout.tabs[target.tabId]
    if (adoption === undefined || surface === undefined || tab === undefined) return false
    const updated = { ...tab, ...content, contentHistory: undefined }
    this.publish(adoption, checkpointNavigation(prepareTabRecord(surface, updated, false), updated), undefined)
    return true
  }

  /** Pin a captured record so preview opens cannot replace it. */
  pin(target: SidebarRightTarget): boolean {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (!this.targetCurrent(target, false) || target.tabId === undefined) return false
    const adoption = this.adoptionFor(target.sessionId, target.groupId)
    const surface = adoption?.store.getSnapshot().byGroup[adoption.groupId]
    const tab = surface?.layout.tabs[target.tabId]
    if (adoption === undefined || surface === undefined || tab === undefined) return false
    this.publish(adoption, prepareTabRecord(surface, { ...tab, pinned: true, preview: false }, false), undefined)
    return true
  }

  private commitContent(target: SidebarRightTarget, content: SidebarRightContentNavigation,
    publication: SidebarRightPreparedPublication | undefined, operation: Operation, foreground: boolean,
    historyReplay?: SurfaceState['navigationHistory']): Settling<SidebarRightOpenResult> {
    const adoption = this.adoptionFor(target.sessionId, target.groupId)
    const surface = adoption?.store.getSnapshot().byGroup[adoption.groupId]
    const tab = target.tabId === undefined ? undefined : surface?.layout.tabs[target.tabId]
    if (adoption === undefined || surface === undefined || tab === undefined || target.groupId === undefined) return { status: 'stale' }
    const sourceSessionId = content.sourceSessionId ?? tab.sourceSessionId
    if (sourceSessionId === undefined) return { status: 'stale' }
    const paneId = findTabPane(surface.layout, tab.id).id
    const destination: SidebarRightContentDestination = { groupId: target.groupId, sourceSessionId, tabId: tab.id, paneId }
    let prepared = prepareTabRecord(surface, { ...tab, metadata: content.metadata,
      title: content.title ?? tab.title, resourceMissing: content.resourceMissing ?? tab.resourceMissing, sourceSessionId,
      contentHistory: undefined,
      navigation: { ...tab.navigation ?? { address: tab.contentId, params: undefined, revision: 0 },
        revision: (tab.navigation?.revision ?? 0) + 1 }, pinned: content.pin ?? tab.pinned,
      preview: content.pin === true ? false : tab.preview }, true, content.reveal)
    prepared = historyReplay === undefined ? recordNavigation(surface, prepared, tab.id)
      : { ...prepared, navigationHistory: historyReplay }
    const approval = this.approval(target.sessionId, tab, 'navigate')
    return this.perform(target.sessionId, foreground, {}, [approval], () => {
      const apply = () => this.approve(operation, target.sessionId, [approval], undefined, () => operation.commit(() => {
        const commit = (): SidebarRightOpenResult => {
          const callbacks = target.occurrence === undefined ? undefined : this.contentCallbacks.get(target.occurrence)
          if (callbacks !== undefined) this.pendingCallbacks.set(tab.id, callbacks)
          try { this.publish(adoption, prepared, destination, publication) }
          catch (error) { this.pendingCallbacks.delete(tab.id); throw error }
          const occurrence = this.occurrenceFor(target.sessionId, tab.id, target.groupId)
          return { status: 'opened', sessionId: sourceSessionId, groupId: target.groupId, tabId: tab.id, paneId, occurrence }
        }
        if (content.reveal !== true) return commit()
        let result: SidebarRightOpenResult = { status: 'stale' }
        this.host.openWithFocus(target.sessionId, () => {
          result = commit()
          return result.status === 'opened' ? result.paneId : undefined
        })
        return result
      }))
      const ready = this.retainOperationSource(sourceSessionId, operation)
      return ready instanceof Promise ? ready.then(apply) : apply()
    }, target, operation)
  }

  /** Save an occurrence restorer through an effect; unregistering aborts preparation without removing durable content. */
  registerContentRestorer(kind: string, restorer: SidebarRightContentRestorer): () => void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (this.restorers.has(kind)) throw new Error(`Sidebar content restorer already registered for ${kind}`)
    this.restorers.set(kind, restorer)
    this.reconcileContent()
    return () => {
      if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
      if (this.restorers.get(kind) !== restorer) return
      this.restorers.delete(kind)
      for (const [occurrence, attempt] of this.restoring) if (attempt.restorer === restorer) {
        attempt.controller.abort(STALE_REQUEST)
        this.restoring.delete(occurrence)
        this.contentCallbacks.delete(occurrence)
        this.setContentStatus(occurrence.tabId, 'unavailable')
      }
      for (const [groupId, adoption] of this.groups) {
        for (const tab of Object.values(adoption.store.getSnapshot().byGroup[groupId]?.layout.tabs ?? {})) {
          if (tab.kind !== kind) continue
          const occurrence = this.targetForTab(groupId, tab.id)?.occurrence
          if (occurrence !== undefined) this.contentCallbacks.delete(occurrence)
          this.setContentStatus(tab.id, 'unavailable')
        }
      }
      this.invalidateRequests()
      this.reconcileContent()
    }
  }

  private historyDestination(target: SidebarRightTarget, direction: 'back' | 'forward') {
    if (!this.targetCurrent(target, false) || target.groupId === undefined) return undefined
    const adoption = this.adoptionFor(target.sessionId, target.groupId)
    const surface = this.surfaceFor(target.sessionId, target.groupId)
    const history = surface?.navigationHistory
    if (adoption === undefined || surface === undefined || history === undefined) return undefined
    const candidates = [...history.entries.entries()]
    if (direction === 'back') candidates.reverse()
    for (const [cursor, entry] of candidates) {
      if (direction === 'back' ? cursor >= history.cursor : cursor <= history.cursor) continue
      const tab = surface.layout.tabs[entry.id]
      const destination = this.targetForTab(target.groupId, entry.id)
      const catalog = this.host.sourceCatalog?.getSnapshot()
      const sourceSessionId = entry.sourceSessionId, occurrence = destination?.occurrence
      if (destination === undefined || occurrence === undefined || tab === undefined || sourceSessionId === undefined
        || this.tabs.get(tab.kind) === undefined
        || (catalog !== undefined && (catalog.phase !== 'ready' || catalog.byId[sourceSessionId] === undefined))) continue
      const unchanged = sameDestination(entry, tab)
      const callbacks = this.contentCallbacks.get(occurrence)
      if (unchanged ? tab.metadata !== undefined && this.status.getSnapshot().get(tab.id) !== 'ready'
        : entry.metadata !== undefined ? callbacks?.onNavigate === undefined
          : tab.metadata !== undefined || tab.sourceSessionId !== sourceSessionId) continue
      return { adoption, surface, history, cursor, entry, tab, destination, occurrence, sourceSessionId, unchanged, callbacks }
    }
    return undefined
  }

  /**
   * Check whether native local input has a retained destination to request.
   * @param target - currently focused native occurrence.
   * @param direction - requested direction.
   * @returns whether a live registered destination exists in that direction.
   */
  hasHistory(target: SidebarRightTarget, direction: 'back' | 'forward'): boolean {
    return this.historyDestination(target, direction) !== undefined
  }

  /** Replay this group's committed destinations, skipping removed or unavailable records. */
  async navigateHistory(target: SidebarRightTarget, direction: 'back' | 'forward'): Promise<SidebarRightOpenResult> {
    const candidate = this.historyDestination(target, direction)
    if (candidate === undefined) return { status: 'stale' }
    const { adoption, surface, history, cursor, entry, tab, destination, occurrence, sourceSessionId, unchanged, callbacks } = candidate
    if (unchanged || entry.metadata === undefined) {
      let result: SidebarRightOpenResult = { status: 'stale' }
      this.host.openWithFocus(target.sessionId, () => {
        if (!this.targetCurrent(target, false) || this.surfaceFor(target.sessionId, target.groupId) !== surface) return undefined
        const restored = unchanged ? tab : { ...tab, navigation: {
          address: entry.navigation?.address ?? entry.contentId, params: entry.navigation?.params,
          revision: (tab.navigation?.revision ?? 0) + 1 } }
        const prepared = prepareTabRecord(surface, restored, false, true)
        this.publish(adoption, { ...prepared, navigationHistory: { ...history, cursor } }, undefined)
        result = { status: 'opened', sessionId: sourceSessionId, groupId: target.groupId,
          tabId: tab.id, paneId: destination.paneId, occurrence }
        return destination.paneId
      })
      return result
    }
    const navigate = callbacks?.onNavigate
    if (navigate === undefined) return { status: 'stale' }
    const token = await this.beginNavigationEntry(sourceSessionId, { target: destination }, { entries: history.entries, cursor })
    let committed: SidebarRightOpenResult | undefined
    const navigation: SidebarRightNavigation = { ...token, commit: async (content, publication) => {
      const result = await token.commit({ ...content, sourceSessionId,
        title: content.title ?? entry.title, reveal: true }, publication)
      committed = result
      return result
    } }
    try {
      const accepted = await navigate(entry.metadata, navigation)
      return committed ?? { status: accepted ? 'stale' : 'vetoed' }
    } finally { token.cancel() }
  }

  private setContentStatus(tabId: TabId, value: SidebarRightContentStatus | undefined): void {
    const before = this.status.getSnapshot()
    if (before.get(tabId) === value) return
    const next = new Map(before)
    if (value === undefined) next.delete(tabId); else next.set(tabId, value)
    this.status.set(next)
  }

  /**
   * Reconcile feature lifetimes directly from native records whose occurrences are synchronized.
   * @param synchronizedGroup - group synchronized by a store notification; omission includes all adopted groups.
   */
  reconcileContent(synchronizedGroup?: SidebarRightLayoutGroupId): void {
    if (this.disposed) return
    const live = new Set<TabOccurrence>()
    for (const [groupId, adoption] of this.groups) {
      if (synchronizedGroup !== undefined && groupId !== synchronizedGroup) continue
      const surface = adoption.store.getSnapshot().byGroup[groupId]
      for (const tab of Object.values(surface?.layout.tabs ?? {})) {
        if (tab.metadata === undefined) continue
        const target = this.targetForTab(groupId, tab.id)
        const occurrence = target?.occurrence
        if (occurrence === undefined || target === undefined) continue
        live.add(occurrence)
        const source = this.host.sourceCatalog?.getSnapshot()
        const definition = this.tabs.get(tab.kind)
        const available = source === undefined
          || (source.phase === 'ready' && source.byId[occurrence.sessionId] !== undefined)
        if (!available || definition === undefined) {
          this.restoring.get(occurrence)?.controller.abort(STALE_REQUEST)
          this.restoring.delete(occurrence)
          this.contentCallbacks.delete(occurrence)
          this.setContentStatus(tab.id, 'unavailable')
          continue
        }
        const previousAttempt = this.restoring.get(occurrence)
        if (previousAttempt !== undefined && !this.contentCallbacks.has(occurrence)
          && (previousAttempt.tab !== tab || previousAttempt.definition !== definition)) {
          previousAttempt.controller.abort(STALE_REQUEST)
          this.restoring.delete(occurrence)
          this.contentCallbacks.delete(occurrence)
        }
        if (this.contentCallbacks.has(occurrence)) { this.setContentStatus(tab.id, 'ready'); continue }
        if (this.restoring.has(occurrence)) continue
        const restorer = this.restorers.get(tab.kind)
        if (restorer === undefined) { this.setContentStatus(tab.id, 'unavailable'); continue }
        const controller = new AbortController()
        const attempt = { controller, restorer, tab, definition }
        this.restoring.set(occurrence, attempt)
        this.setContentStatus(tab.id, 'pending')
        const abort = (): void => { controller.abort(STALE_REQUEST) }
        occurrence.signal.addEventListener('abort', abort, { once: true })
        void (async () => {
          let release: (() => void) | undefined
          try {
            release = await this.host.retainSource?.(occurrence.sessionId, controller.signal)
            if (release === undefined) await this.host.prepareSource?.(occurrence.sessionId, controller.signal)
            controller.signal.throwIfAborted()
            const restored = await restorer({ groupId, sourceSessionId: occurrence.sessionId, tabId: tab.id,
              paneId: target.paneId, metadata: tab.metadata, occurrence, signal: controller.signal })
            if (controller.signal.aborted || this.restoring.get(occurrence) !== attempt || !this.targetCurrent(target, false)
              || this.restorers.get(tab.kind) !== restorer
              || adoption.store.getSnapshot().byGroup[groupId]?.layout.tabs[tab.id] !== tab
              || this.tabs.get(tab.kind) !== attempt.definition) return
            if (restored === undefined) { this.setContentStatus(tab.id, 'unavailable'); return }
            const current = adoption.store.getSnapshot().byGroup[groupId]
            if (current === undefined) return
            // The same record publication supplies a commit point without adding layout or content history.
            this.pendingCallbacks.set(tab.id, restored.callbacks)
            try { this.publish(adoption, current, { groupId, sourceSessionId: occurrence.sessionId,
              tabId: tab.id, paneId: target.paneId }, restored.publication) }
            catch (error) { this.pendingCallbacks.delete(tab.id); throw error }
            try { restored.callbacks.onRestored?.() }
            catch (error) { console.error('Sidebar restored observer failed:', error) }
          } catch (error) {
            if (!controller.signal.aborted) {
              this.setContentStatus(tab.id, 'unavailable')
              console.error('Sidebar content restoration failed:', error)
            }
          } finally {
            release?.(); occurrence.signal.removeEventListener('abort', abort)
            if (!this.contentCallbacks.has(occurrence) && this.restoring.get(occurrence) === attempt) {
              controller.abort(STALE_REQUEST)
              this.restoring.delete(occurrence)
            }
          }
        })()
      }
    }
    for (const [occurrence, attempt] of this.restoring) if (!live.has(occurrence)
      && (synchronizedGroup === undefined || occurrence.groupId === synchronizedGroup)) {
      attempt.controller.abort(STALE_REQUEST)
      this.restoring.delete(occurrence)
      if (!this.targetForTabId(occurrence.tabId)) this.setContentStatus(occurrence.tabId, undefined)
    }
  }

  private retainOperationSource(sourceSessionId: SessionId, operation: Operation): void | Promise<void> {
    operation.trackSource(sourceSessionId)
    if (this.host.retainSource === undefined) return this.host.prepareSource?.(sourceSessionId, operation.controller.signal)
    return this.host.retainSource(sourceSessionId, operation.controller.signal).then((release) => { operation.release(release) })
  }

  /**
   * Register confirmation and committed-removal observation for an owned tab kind.
   * @param kind - kind owned by this provider.
   * @param guard - true permits cleanup/navigation; false preserves the record.
   * @param options - observer of actual explicit removal; observer exceptions are contained.
   * @returns an idempotent effect-scoped disposer.
   */
  registerCloseGuard(kind: string, guard: SidebarRightCloseGuard, options: SidebarRightCloseGuardOptions = {}): () => void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (this.closePolicies.has(kind)) throw new Error(`sidebarRight: close guard already registered for ${kind}`)
    const policy = { guard, options }
    this.invalidateRequests()
    this.closePolicies.set(kind, policy)
    return () => { if (this.closePolicies.get(kind) === policy) {
      this.invalidateRequests()
      this.closePolicies.delete(kind)
    } }
  }

  private invalidateRequests(): void {
    for (const operation of this.operations.values()) operation.controller.abort(STALE_REQUEST)
  }

  /** Abort pending requests and occurrence lifetimes when this provider unloads. */
  dispose(): void {
    this.disposed = true
    this.invalidateRequests()
    this.operations.clear()
    this.pendingReplaceOpens.clear()
    for (const release of this.lifecycleReleases) release()
    for (const attempt of this.restoring.values()) attempt.controller.abort(STALE_REQUEST)
    this.restoring.clear()
    this.tabDomain.dispose()
  }

  /**
   * Register resource cleanup before explicit removal. Failure preserves the tab.
   * @param kind - tab kind owned by the registering plugin.
   * @param handler - saves any background cleanup before returning and allowing removal.
   * @returns an effect-scoped unregister callback.
   */
  registerCloseHandler(kind: string, handler: SidebarRightCloseHandler): () => void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (this.closeHandlers.has(kind)) throw new Error(`sidebarRight: close handler already registered for ${kind}`)
    this.invalidateRequests()
    this.closeHandlers.set(kind, handler)
    return () => { if (this.closeHandlers.get(kind) === handler) {
      this.invalidateRequests()
      this.closeHandlers.delete(kind)
    } }
  }

  /**
   * The Tab domain this controller navigates into; synced from each adopted
   * store's commits, read by the seat for each body's owner share.
   */
  readonly tabDomain: TabDomain

  /**
   * @param tabs - the tab-type registry consulted to claim an address.
   * @param pin - `ctx.resources.pin`, which the Tab domain holds addresses with.
   * @param host - the viewport rule and focus continuity the commands use.
   * @param sessions - plugin-owned adopted stores, room rules, on-screen Session, and open tab metadata.
   */
  constructor(
    private readonly tabs: SidebarRightTabRegistry,
    pin: PinResource,
    private readonly host: SidebarRightHost,
    sessions: SidebarRightSessions,
  ) {
    this.adopted = sessions.adopted
    this.groups = sessions.groups
    this.rooms = sessions.rooms
    this.mounted = sessions.onScreen
    this.openTabs = sessions.openTabs
    this.operations = sessions.operations
    this.flashes = sessions.flashes
    this.tabDomain = new TabDomain(this, pin)
    this.lifecycleReleases.push(tabs.subscribe(() => { this.reconcileContent() }))
    if (host.sourceCatalog !== undefined) this.lifecycleReleases.push(host.sourceCatalog.subscribe(() => { this.reconcileContent() }))
  }

  /**
   * Read closeable tabs from the clicked pane.
   * @param sessionId - owning Session.
   * @param paneId - clicked pane.
   * @param tabId - anchor tab.
   * @returns closeable ids in display order, or empty sets after the anchor moves or closes.
   */
  menuTabs(sessionId: SessionId, paneId: PaneId, tabId: TabId): { all: readonly TabId[]; right: readonly TabId[]; close: boolean } {
    const target = this.targetForTabId(tabId)
    const surface = target === undefined ? this.surfaceFor(sessionId) : this.surfaceFor(target.sessionId, target.groupId)
    const pane = surface?.layout.nodes[paneId]
    if (surface === undefined || pane?.kind !== 'pane' || !pane.tabs.includes(tabId)) return { all: [], right: [], close: false }
    const index = pane.tabs.indexOf(tabId)
    const closeable = (id: TabId) => canCloseTab(surface, id)
    return { close: closeable(tabId), all: pane.tabs.filter(id => id !== tabId && closeable(id)),
      right: pane.tabs.slice(index + 1).filter(closeable) }
  }

  /**
   * Read the committed tabs of a Session so providers can restore their content.
   * @param sessionId - Session whose layout has been adopted.
   * @returns its open records, or an empty list before adoption.
   */
  tabsIn(sessionId: SessionId): readonly TabRecord[] {
    const projected = this.openTabs.getSnapshot().filter(tab => tab.sourceSessionId === sessionId)
    if (projected.length !== 0) return projected
    return Object.values(this.adopted.get(sessionId)?.store.getSnapshot().byGroup[sessionId]?.layout.tabs ?? {})
  }

  /**
   * Open a resource: claim it, place it, reveal the column, record the navigation.
   * @param address - a `dsh-resource://<type>/…` address.
   * @param options - placement or explicit host, the opening type, and navigation parameters.
   */
  openResource(address: string, options: SidebarRightOpenResourceOptions = {}): void {
    const { sessionId, actions } = this.require()
    this.consume(this.placeResource(sessionId, actions, address, options))
  }

  /**
   * Open a page type by kind at the address this package records pages under.
   * @param kind - the page type's kind.
   * @param options - placement and that kind's navigation parameters.
   */
  openTab<K extends string>(kind: K, options: SidebarRightOpenTabOptions<K> = {}): void {
    const { sessionId, actions } = this.require()
    this.consume(this.placeTab(sessionId, actions, kind, options))
  }

  /**
   * Open a resource in one session, for a tab's own action; nothing happens
   * for a session whose store was never adopted or whose adoption was released.
   * Not part of `ISidebarRight`: the Tab domain's path.
   * @param sessionId - the session the acting tab is in.
   * @param address - a `dsh-resource://<type>/…` address.
   * @param options - placement or explicit host, the opening type, and navigation parameters.
   */
  openResourceIn(sessionId: SessionId, address: string, options: SidebarRightOpenResourceOptions = {}): void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    const groupId = options.groupId
    if (groupId === undefined) {
      const actions = this.actionsFor(sessionId)
      if (actions !== undefined) this.consume(this.placeResource(sessionId, actions, address, options))
      return
    }
    if (!address.startsWith(RESOURCE_SCHEME)) throw new Error(`sidebarRight: no registered tab type claims "${address}"`)
    const surface = this.groups.get(groupId)?.store.getSnapshot().byGroup[groupId]
    const target = options.destination !== undefined
      ? surface === undefined ? undefined : this.targetForPane(groupId, activeDockPaneId(surface.layout))
      : options.replaceTab === undefined
        ? surface === undefined ? undefined : this.targetForPane(groupId, options.paneId ?? activeDockPaneId(surface.layout))
        : this.targetForTab(groupId, options.replaceTab)
    if (target === undefined) return
    const actions = this.actionsFor(target.sessionId, groupId)
    if (actions !== undefined) this.consume(this.place(target.sessionId, actions, this.tabs.claim(address, options.kind),
      address, options, options.params, target, { sourceSessionId: sessionId }, false,
      this.mounted.getSnapshot() === target.sessionId && this.groupFor(target.sessionId) === groupId,
      undefined, false, undefined, options.destination))
  }

  /**
   * Open a page type in one session, for a tab's own action; nothing happens
   * for a session whose store was never adopted or whose adoption was released.
   * Not part of `ISidebarRight`: the Tab domain's path.
   * @param sessionId - the session the acting tab is in.
   * @param kind - the page type's kind.
   * @param options - placement and that kind's navigation parameters.
   */
  openTabIn<K extends string>(sessionId: SessionId, kind: K, options: SidebarRightOpenTabOptions<K> = {}): void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    const groupId = options.groupId
    if (groupId === undefined) {
      const actions = this.actionsFor(sessionId)
      if (actions !== undefined) this.consume(this.placeTab(sessionId, actions, kind, options))
      return
    }
    const definition = this.tabs.get(kind)
    if (definition === undefined) throw new Error(`sidebarRight: no tab type is registered as "${kind}"`)
    const surface = this.groups.get(groupId)?.store.getSnapshot().byGroup[groupId]
    const target = options.replaceTab === undefined
      ? surface === undefined ? undefined : this.targetForPane(groupId, options.paneId ?? activeDockPaneId(surface.layout))
      : this.targetForTab(groupId, options.replaceTab)
    if (target === undefined) return
    const actions = this.actionsFor(target.sessionId, groupId)
    const address = definition.multiple === true ? `${pageAddress(kind)}/${randomUUID()}` : pageAddress(kind)
    if (actions !== undefined) this.consume(this.place(target.sessionId, actions,
      { kind, contentId: address, title: definition.title(address) }, address, options, options.params,
      target, { sourceSessionId: sessionId }, false,
      this.mounted.getSnapshot() === target.sessionId && this.groupFor(target.sessionId) === groupId))
  }

  /**
   * Close a tab of one session, preserving the sole docked guide; nothing happens
   * for a session whose store was never adopted or whose adoption was released.
   * Not part of `ISidebarRight`: the Tab domain's path.
   * @param sessionId - the session the tab is in.
   * @param tabId - the tab to close.
   */
  closeIn(sessionId: SessionId, tabId: TabId): void {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    const closeNow = (): void => {
      const target = this.targetForTabId(tabId)
      if (target !== undefined) {
        if (target.occurrence?.sessionId !== sessionId) return
        this.consume(this.closeCaptured(target, false, this.mounted.getSnapshot() === target.sessionId))
        return
      }
      const surface = this.surfaceFor(sessionId)
      if (surface === undefined || surface.layout.tabs[tabId] === undefined || !canCloseTab(surface, tabId)) return
      this.consume(this.closeCaptured(this.capture(sessionId, tabId), false, false))
    }
    const pendingOpen = this.pendingReplaceOpens.get(tabId)
    if (pendingOpen !== undefined) {
      this.consume(pendingOpen.then((outcome) => {
        if (this.disposed || outcome.status !== 'opened' || outcome.tabId === tabId) return
        closeNow()
      }))
      return
    }
    closeNow()
  }

  private capture(sessionId: SessionId, tabId: TabId): SidebarRightTarget {
    const surface = this.surfaceFor(sessionId)
    if (surface === undefined) throw new Error('sidebarRight: no captured surface')
    const pane = findTabPane(surface.layout, tabId)
    const occurrence = this.occurrenceFor(sessionId, tabId)
    return { sessionId, groupId: this.groupFor(sessionId), paneId: pane.id, host: pane.host, tabId, occurrence,
      navigationRevision: occurrence.navigation.getSnapshot().revision }
  }

  private consume(result: Settling<unknown>): void {
    if (result instanceof Promise) void result.catch((error: unknown) => { console.error('Sidebar request failed:', error) })
  }

  /** Claim a resource and place it in one session; an address outside the scheme or one no type claims throws. */
  private placeResource(
    sessionId: SessionId,
    actions: SurfaceActions,
    address: string,
    options: SidebarRightOpenResourceOptions,
  ): Settling<SidebarRightOpenResult> {
    if (!address.startsWith(RESOURCE_SCHEME)) {
      throw new Error(`sidebarRight: no registered tab type claims "${address}"`)
    }
    return this.place(sessionId, actions, this.tabs.claim(address, options.kind), address, options, options.params,
      undefined, {}, false, undefined, undefined, false, undefined, options.destination)
  }

  /** Place a page type in one session at the address pages are recorded under; an unregistered kind throws. */
  private placeTab<K extends string>(
    sessionId: SessionId,
    actions: SurfaceActions,
    kind: K,
    options: SidebarRightOpenTabOptions<K>,
  ): Settling<SidebarRightOpenResult> {
    const definition = this.tabs.get(kind)
    if (definition === undefined) throw new Error(`sidebarRight: no tab type is registered as "${kind}"`)
    const address = definition.multiple === true ? `${pageAddress(kind)}/${randomUUID()}` : pageAddress(kind)
    return this.place(sessionId, actions, { kind, contentId: address, title: definition.title(address) }, address, options, options.params)
  }

  /** The steps both opens share: one store intent, and the navigation record for the tab it settles on. */
  private place(
    sessionId: SessionId,
    _actions: SurfaceActions,
    claim: SidebarRightTabClaim,
    address: string,
    placement: SidebarRightPlacement,
    params: SidebarRightNavigationParams,
    target?: SidebarRightTarget,
    request: SidebarRightRequestOptions = {},
    focus = false,
    foreground = target !== undefined || this.mounted.getSnapshot() === sessionId,
    revealTab?: TabId,
    retainNavigation = false,
    existingOperation?: Operation,
    destinationHost?: SidebarRightDestination,
  ): Settling<SidebarRightOpenResult> {
    if (destinationHost === undefined && target === undefined && placement.groupId !== undefined && placement.replaceTab !== undefined) {
      target = this.targetForTab(placement.groupId, placement.replaceTab)
    }
    const surface = this.surfaceFor(sessionId, target?.groupId ?? placement.groupId)
    const layout = surface?.layout
    const adoption = this.adoptionFor(sessionId, target?.groupId ?? placement.groupId)
    if (adoption === undefined) return { status: 'stale' }
    const targetPane = layout === undefined ? undefined : placement.paneId ?? activeDockPaneId(layout)
    const targetNode = targetPane === undefined ? undefined : layout?.nodes[targetPane]
    const replaced = destinationHost !== undefined || placement.replaceTab === undefined ? undefined : layout?.tabs[placement.replaceTab]
    const horizontalSplit = placement.splitDirection === undefined || placement.splitDirection === 'left' || placement.splitDirection === 'right'
    const preferNewPane = destinationHost === undefined
      && placement.preferNewPane === true
      && replaced === undefined
      && layout !== undefined
      && targetNode?.kind === 'pane'
      && targetNode.host === 'dock'
      && targetNode.tabs.length > 0
      && canSplit(layout)
      && dockPaneIds(layout).length < 2
      && horizontalSplit
      && this.mounted.getSnapshot() === sessionId
      && this.canSplitPane(sessionId, targetNode.id)
    const pagePane = layout === undefined ? undefined
      : replaced === undefined ? targetPane : findTabPane(layout, replaced.id).id
    const revealed = destinationHost !== undefined
      ? layout === undefined ? undefined : findHostContentTab(layout, destinationHost, claim.contentId, claim.kind)
      : revealTab ?? (layout === undefined || pagePane === undefined ? undefined
        : claim.contentId === pageAddress(claim.kind)
          ? findPaneContentTab(layout, pagePane, claim.contentId, claim.kind)
          : placement.revealIfOpened === false ? undefined : findContentTab(layout, claim.contentId, claim.kind))
    if (destinationHost === undefined && placement.preview === true && replaced === undefined && revealed === undefined
      && !preferNewPane && layout !== undefined && targetPane !== undefined) {
      const pane = getPane(layout, targetPane)
      const preview = pane.tabs.map(id => layout.tabs[id]).find(tab => tab?.preview === true && tab.pinned !== true)
      if (preview !== undefined) placement = { ...placement, replaceTab: preview.id }
    }
    const finalReplaced = destinationHost !== undefined || placement.replaceTab === undefined
      ? undefined
      : layout?.tabs[placement.replaceTab]
    const existingId = destinationHost !== undefined
      ? revealed ?? (layout === undefined
        ? undefined
        : findHostContentTab(layout, destinationHost === 'sidebar' ? 'float' : 'sidebar', claim.contentId, claim.kind))
      : revealed
    const existing = existingId === undefined ? undefined : layout?.tabs[existingId]
    if (this.tabs.get(claim.kind)?.prepared === true && request.content?.metadata === undefined && existing?.metadata === undefined) {
      throw new Error('Sidebar feature kind requires prepared content metadata')
    }
    const title = request.content?.title ?? existing?.title ?? claim.title
    const sourceSessionId = request.sourceSessionId ?? existing?.sourceSessionId ?? sessionId
    const revision = (existing?.navigation?.revision ?? 0) + 1
    const seed = this.host.seed ?? (() => DEFAULT_SEED)
    const prepared = prepareOpenContent(surface ?? createSurface(adoption.groupId), {
      kind: claim.kind, contentId: claim.contentId, title,
      ...destinationHost === undefined ? {} : { destination: destinationHost },
      ...revealTab === undefined ? {} : { revealTab },
      ...destinationHost !== undefined || placement.paneId === undefined ? {} : { paneId: placement.paneId },
      ...preferNewPane ? { preferNewPane: true } : {},
      ...destinationHost !== undefined || placement.splitDirection === undefined ? {} : { splitDirection: placement.splitDirection },
      ...finalReplaced === undefined ? {} : { replaceTab: finalReplaced.id },
      ...destinationHost !== undefined || placement.revealIfOpened === undefined ? {} : { revealIfOpened: placement.revealIfOpened },
      sourceSessionId,
      navigation: retainNavigation && existing?.navigation !== undefined ? existing.navigation : { address, params, revision },
      ...request.content?.metadata === undefined ? {} : { metadata: request.content.metadata },
      contentHistory: undefined,
      ...placement.preview === undefined ? {} : { preview: placement.preview },
      ...request.content?.resourceMissing === undefined ? {} : { resourceMissing: request.content.resourceMissing },
    }, seed, adoption.groupId, sessionId)
    const commit = (): SidebarRightOpenResult => {
      const groupId = target?.groupId ?? placement.groupId ?? this.groupFor(sessionId)
      const paneId = findTabPane(prepared.surface.layout, prepared.tabId).id
      if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
      const callbacks = request.content?.callbacks
      if (callbacks !== undefined) this.pendingCallbacks.set(prepared.tabId, callbacks)
      try {
        this.publish(adoption, prepared.surface, groupId === undefined ? undefined : {
          groupId, sourceSessionId, tabId: prepared.tabId, paneId,
        }, request.content?.publication)
      } catch (error) { this.pendingCallbacks.delete(prepared.tabId); throw error }
      const committed = this.surfaceFor(sessionId, groupId)?.layout
      if (committed?.tabs[prepared.tabId] === undefined) throw new Error('sidebarRight: open did not commit its settled tab')
      if (layout !== undefined && revealed !== undefined) this.flashShowing(sessionId, layout, revealed, groupId)
      const occurrence = this.occurrenceFor(sessionId, prepared.tabId, groupId)
      return { status: 'opened', sessionId: sourceSessionId, groupId, tabId: prepared.tabId, paneId, occurrence }
    }

    const approvals: Approval[] = []
    // Only new content takes the replaced tab's place; a reveal keeps it open.
    if (finalReplaced !== undefined && revealed === undefined) approvals.push(this.approval(sessionId, finalReplaced, 'replace'))
    const destination = revealed === undefined ? undefined : layout?.tabs[revealed]
    if (destination !== undefined) approvals.push(this.approval(sessionId, destination, 'navigate'))
    const result = this.perform(sessionId, foreground, { ...request, sourceSessionId }, approvals, (operation) => {
      const apply = () => this.approve(operation, sessionId, approvals, { address, params }, () => operation.commit(() => {
        let result: SidebarRightOpenResult = { status: 'stale' }
        if (focus) this.host.openWithFocus(sessionId, () => { result = commit(); return result.status === 'opened' ? result.paneId : undefined })
        else result = commit()
        for (const approval of approvals) if (approval.reason === 'replace') this.closed(sessionId, approval, 'replace')
        return result
      }))
      const ready = this.retainOperationSource(sourceSessionId, operation)
      return ready instanceof Promise ? ready.then(apply) : apply()
    }, target, existingOperation)
    if (finalReplaced !== undefined && result instanceof Promise) {
      const replacedId = finalReplaced.id
      const settled: Promise<SidebarRightOpenResult> = result.then(
        outcome => outcome,
        () => ({ status: 'stale' as const }),
      )
      this.pendingReplaceOpens.set(replacedId, settled)
      void settled.finally(() => {
        if (this.pendingReplaceOpens.get(replacedId) === settled) this.pendingReplaceOpens.delete(replacedId)
      })
    }
    return result
  }

  /**
   * The flash requests of one Session or layout group's seat: each open that reveals an
   * existing tab names the pane holding it, with a serial that changes on every request.
   * @param ownerId - Session or layout group whose seat draws the highlight.
   * @returns the owner's stable flash source.
   */
  flashOf(ownerId: SessionId | SidebarRightLayoutGroupId): ObservableSnapshot<SidebarRightFlash | undefined> {
    const key = this.adopted.get(ownerId as SessionId)?.groupId ?? ownerId
    return this.flashSource(key)
  }

  private flashSource(key: string): SnapshotStore<SidebarRightFlash | undefined> {
    let source = this.flashes.get(key)
    if (source === undefined) {
      source = createSnapshotStore<SidebarRightFlash | undefined>(undefined)
      this.flashes.set(key, source)
    }
    return source
  }

  /**
   * Flash the pane holding a revealed tab only when that tab was already on screen; a reveal that switches
   * tabs or expands the column is its own visible change.
   */
  private flashShowing(sessionId: SessionId, layout: LayoutState, tabId: TabId, groupId?: SidebarRightLayoutGroupId): void {
    const pane = findTabPane(layout, tabId)
    if (pane.activeTabId === tabId && (pane.host === 'float' || layout.expanded)) this.flash(sessionId, pane.id, groupId)
  }

  /** Ask a seat to highlight the pane holding a revealed tab. */
  private flash(sessionId: SessionId, paneId: PaneId, groupId?: SidebarRightLayoutGroupId): void {
    const key = groupId ?? this.adopted.get(sessionId)?.groupId ?? sessionId
    const source = this.flashSource(key)
    source.set({ paneId, serial: (source.getSnapshot()?.serial ?? 0) + 1 })
  }

  /**
   * Close one tab of the on-screen Session; the sole docked guide remains open.
   * @param tabId - the tab to close.
   */
  close(tabId: TabId): void {
    this.closeIn(this.require().sessionId, tabId)
  }

  /**
   * Hide a tab: close its floating occurrence, or collapse its docked column.
   * @param tabId - the tab to hide; missing tabs are unchanged.
   */
  hide(tabId: TabId): void {
    const layout = this.mountedSurface()?.layout
    if (layout?.tabs[tabId] === undefined) return
    if (findTabPane(layout, tabId).host === 'float') this.close(tabId)
    else if (layout.expanded) this.toggleExpanded()
  }

  /**
   * The active tab of the active pane.
   * @returns the record, or `undefined` without an on-screen surface.
   */
  active(): TabRecord | undefined {
    const layout = this.mountedSurface()?.layout
    if (layout === undefined) return undefined
    const { activeTabId } = getPane(layout, layout.activePaneId)
    return Object.values(layout.tabs).find(tab => tab.id === activeTabId)
  }

  /**
   * Whether the column is currently showing its panel.
   * @returns `true` while expanded; `false` while collapsed or without an on-screen surface.
   */
  isExpanded(): boolean {
    return this.mountedSurface()?.layout.expanded ?? false
  }

  /** Collapse the column, or expand it and focus its active dock pane after rendering. */
  toggleExpanded(): void {
    const { sessionId, actions } = this.require()
    this.host.openWithFocus(sessionId, () => {
      actions.toggleExpanded(sessionId)
      const layout = this.mountedSurface()?.layout
      return layout?.expanded ? activeDockPaneId(layout) : undefined
    })
  }

  /**
   * Focus a tab and the pane holding it; a missing tab is left alone.
   * @param tabId - the tab to focus.
   */
  focus(tabId: TabId): void {
    const { sessionId, actions } = this.require()
    if (this.mountedSurface()?.layout.tabs[tabId] === undefined) return
    actions.focusTab(sessionId, tabId)
  }

  /**
   * Capture the page owning current DOM focus; outside focus never uses layout history.
   * @param element - explicit input target, including an embedding iframe; defaults to live document focus.
   * @returns current focused page identity, or undefined outside a visible sidebar page.
   */
  focusedTarget(element: Element | null = document.activeElement): SidebarRightTarget | undefined {
    const screen = this.screen()
    if (screen === undefined) return undefined
    const target = sidebarTargetFromElement(element, screen.sessionId, screen.surface.layout,
      tabId => this.occurrenceFor(screen.sessionId, tabId))
    return target === undefined ? undefined : { ...target, groupId: this.groupFor(screen.sessionId) }
  }

  /**
   * Choose a focused sidebar pane, or the on-screen Session's active dock pane for an outside open.
   * @param element - live command input target; stale sidebar markup never falls back to another pane.
   * @returns captured target, or undefined without an on-screen surface.
   */
  commandTarget(element: Element | null = document.activeElement): SidebarRightTarget | undefined {
    const focused = this.focusedTarget(element)
    if (focused !== undefined || element?.closest('[data-sidebar-right-session]')) return focused
    const screen = this.screen()
    if (screen === undefined) return undefined
    const { sessionId, surface: { layout } } = screen
    const pane = getPane(layout, activeDockPaneId(layout))
    const tabId = pane.activeTabId
    const held = tabId === undefined ? undefined : this.occurrenceFor(sessionId, tabId)
    return { sessionId, groupId: this.groupFor(sessionId), paneId: pane.id, host: pane.host, tabId,
      occurrence: held, navigationRevision: held?.navigation.getSnapshot().revision }
  }

  /**
   * Open from a captured pane using the guide's replacement and floating placement rules.
   * @param kind - registered page kind.
   * @param target - captured live pane and optional page.
   */
  openTabFromTarget(kind: string, target: SidebarRightTarget): void {
    const tab = target.tabId === undefined ? undefined : this.surfaceFor(target.sessionId, target.groupId)?.layout.tabs[target.tabId]
    const guide = tab?.kind === 'guide' ? tab : undefined
    const result = this.openTarget({ type: 'tab', kind }, target, {}, false)
    const finish = (outcome: SidebarRightOpenResult): void => {
      // A reveal leaves the replaced guide open; it closes once it has led somewhere.
      if (outcome.status !== 'opened' || guide === undefined || outcome.tabId === guide.id) return
      if (this.surfaceFor(target.sessionId, target.groupId)?.layout.tabs[guide.id] === undefined) return
      const guideTarget = this.targetForTabId(guide.id)
      if (guideTarget !== undefined) {
        this.consume(this.closeCaptured(guideTarget, false, this.mounted.getSnapshot() === guideTarget.sessionId))
      }
      else this.closeIn(target.sessionId, guide.id)
    }
    if (result instanceof Promise) this.consume(result.then(finish))
    else finish(result)
  }

  /**
   * Open through a captured current native destination and await its actual commit.
   * @param request - resource or page with native placement and navigation parameters.
   * @param target - captured on-screen owner; a guide lends its pane and strip position by default.
   * @param options - cancellation; its original reason rejects without a commit.
   * @returns the committed owner, tab, pane and occurrence, or an unchanged vetoed/stale request.
   */
  async openToTarget(request: SidebarRightOpenRequest, target: SidebarRightTarget,
    options: SidebarRightRequestOptions = {}): Promise<SidebarRightOpenResult> {
    return this.openTarget(request, target, options)
  }

  private openTarget(request: SidebarRightOpenRequest, target: SidebarRightTarget,
    options: SidebarRightRequestOptions, navigateExistingFloat = true, existingOperation?: Operation,
    foreground = true): Settling<SidebarRightOpenResult> {
    options.signal?.throwIfAborted()
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    if (!this.targetCurrent(target, foreground)) return { status: 'stale' }
    const sessionId = target.sessionId
    const actions = this.actionsFor(sessionId, target.groupId)
    if (actions === undefined) return { status: 'stale' }
    const tab = target.tabId === undefined ? undefined : this.surfaceFor(sessionId, target.groupId)?.layout.tabs[target.tabId]
    const placement: SidebarRightPlacement = {
      ...target.host === 'dock' ? { paneId: target.paneId } : {},
      ...tab?.kind === 'guide' ? { replaceTab: tab.id } : {},
      ...request.options,
    }
    if (request.type === 'resource') {
      if (!request.address.startsWith(RESOURCE_SCHEME)) throw new Error(`sidebarRight: no registered tab type claims "${request.address}"`)
      return this.place(sessionId, actions, this.tabs.claim(request.address, request.options?.kind), request.address,
        placement, request.options?.params, target, options, foreground, foreground, undefined, false, existingOperation,
        request.options?.destination)
    }
    const definition = this.tabs.get(request.kind)
    if (definition === undefined) throw new Error(`sidebarRight: no tab type is registered as "${request.kind}"`)
    if (target.host === 'float' && tab?.kind === request.kind && definition.multiple !== true
      && request.options?.replaceTab === undefined && request.options?.paneId === undefined) {
      return this.place(sessionId, actions, { kind: tab.kind, contentId: tab.contentId, title: tab.title },
        tab.contentId, placement, request.options?.params, target, options, foreground, foreground,
        tab.id, !navigateExistingFloat, existingOperation)
    }
    const address = definition.multiple === true ? `${pageAddress(request.kind)}/${randomUUID()}` : pageAddress(request.kind)
    return this.place(sessionId, actions, { kind: request.kind, contentId: address, title: definition.title(address) },
      address, placement, request.options?.params, target, options, foreground, foreground, undefined, false, existingOperation)
  }

  /**
   * Test explicit close eligibility without using the last selected page.
   * @param target - captured focused page.
   * @returns whether this current page can be removed or its sole guide pane collapsed.
   */
  canCloseTarget(target: SidebarRightTarget): boolean {
    return this.isTargetCurrent(target) && target.tabId !== undefined
  }

  /**
   * Remove a captured page through its resource cleanup handler, or collapse the sole docked guide.
   * Cleanup errors propagate and preserve the page.
   * @param target - page captured while resolving the command.
   * @returns closed after removal or collapse, unavailable without a page, or stale after identity changes.
   */
  closeTarget(target: SidebarRightTarget): Settling<SidebarRightCloseResult | 'unavailable'> {
    if (!this.isTargetCurrent(target)) return 'stale'
    if (target.tabId === undefined) return 'unavailable'
    return this.closeCaptured(target, true, true)
  }

  /**
   * Await explicit removal through confirmation and cleanup, or collapse the sole guide.
   * @param target - current on-screen page and navigation identity.
   * @param options - cancellation; its original reason rejects without a commit.
   * @returns closed after the native commit, vetoed with the record intact, or stale after ownership changes.
   */
  async requestClose(target: SidebarRightTarget, options: SidebarRightRequestOptions = {}): Promise<SidebarRightCloseResult> {
    options.signal?.throwIfAborted()
    if (!this.targetCurrent(target, false) || target.tabId === undefined) return 'stale'
    const foreground = this.mounted.getSnapshot() === target.sessionId
      && (target.groupId === undefined || this.groupFor(target.sessionId) === target.groupId)
    return this.closeCaptured(target, true, foreground, options)
  }

  private closeCaptured(target: SidebarRightTarget, collapseGuide: boolean, foreground: boolean,
    options: SidebarRightRequestOptions = {}): Settling<SidebarRightCloseResult> {
    const { sessionId, tabId } = target
    const adoption = this.adoptionFor(sessionId, target.groupId)
    const surface = adoption === undefined ? undefined : adoption.store.getSnapshot().byGroup[adoption.groupId]
    const tab = tabId === undefined ? undefined : surface?.layout.tabs[tabId]
    if (tab === undefined || surface === undefined || adoption === undefined) return 'stale'
    const remove = canCloseTab(surface, tab.id)
    if (!remove && !collapseGuide) return 'vetoed'
    const approval = remove ? this.approval(sessionId, tab, 'close') : undefined
    const approvals = approval === undefined ? [] : [approval]
    const result = this.perform(sessionId, foreground, options, approvals, operation =>
      this.approve(operation, sessionId, approvals, undefined, () => operation.commit(() => {
        const commit = (): void => {
          if (remove) adoption.store.actions.closeTab(sessionId, tab.id)
          else adoption.store.actions.setExpanded(sessionId, false)
        }
        if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
        this.publishing = true
        try {
          if (foreground) this.host.closeWithFocus(sessionId, target.paneId, commit)
          else commit()
        } finally { this.publishing = false }
        if (approval !== undefined) this.closed(sessionId, approval, 'close')
        return 'closed' as const
      })), target)
    return result instanceof Promise ? result.then(value => typeof value === 'string' ? value : value.status)
      : typeof result === 'string' ? result : result.status
  }

  /**
   * Check a captured target before acting, including reopened records and intervening navigation.
   * @param target - identity captured while resolving the input.
   * @returns whether the on-screen Session, pane, tab lifetime and navigation still match.
   */
  isTargetCurrent(target: SidebarRightTarget): boolean {
    return this.targetCurrent(target, true)
  }

  private targetCurrent(target: SidebarRightTarget, foreground: boolean): boolean {
    if (foreground && this.mounted.getSnapshot() !== target.sessionId) return false
    const adoption = this.adoptionFor(target.sessionId, target.groupId)
    const layout = adoption?.store.getSnapshot().byGroup[adoption.groupId]?.layout
    const pane = layout?.nodes[target.paneId]
    if (pane?.kind !== 'pane' || pane.host !== target.host) return false
    if (target.tabId === undefined) return pane.activeTabId === undefined
    if (!pane.tabs.includes(target.tabId) || layout?.tabs[target.tabId] === undefined) return false
    const held = this.occurrenceFor(target.sessionId, target.tabId, target.groupId)
    return held === target.occurrence && !held.signal.aborted
      && held.navigation.getSnapshot().revision === target.navigationRevision
  }

  private approval(sessionId: SessionId, tab: TabRecord, reason: Approval['reason']): Approval {
    const occurrence = this.targetForTabId(tab.id)?.occurrence ?? this.occurrenceFor(sessionId, tab.id)
    return { tab, occurrence, revision: occurrence.navigation.getSnapshot().revision, reason,
      policy: this.closePolicies.get(tab.kind), cleanup: this.closeHandlers.get(tab.kind), content: this.contentCallbacks.get(occurrence) }
  }

  /** One controller owns cancellation, captured generation validation, and subscription cleanup for one request. */
  private beginOperation(sessionId: SessionId, foreground: boolean, options: SidebarRightRequestOptions,
    approvals: readonly Approval[], target?: SidebarRightTarget): Operation | undefined {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    options.signal?.throwIfAborted()
    const adoption = this.adoptionFor(sessionId, target?.groupId)
    if (adoption === undefined || this.disposed) return undefined
    const surface = adoption.store.getSnapshot().byGroup[adoption.groupId]
    const controller = new AbortController()
    const releases: (() => void)[] = []
    const leases: (() => void)[] = []
    const sources = new Set([options.sourceSessionId ?? sessionId])
    const selection = foreground ? this.host.selection?.getSnapshot() : undefined
    let committing = false
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      for (const release of releases) release()
      if (!committing) for (const release of leases.splice(0)) release()
      if (this.operations.get(adoption.groupId) === operation) this.operations.delete(adoption.groupId)
    }
    const operation: Operation = {
      controller,
      current: () => {
        return !controller.signal.aborted && (!disposed || committing) && !this.disposed
          && this.adoptionFor(sessionId, target?.groupId) === adoption
          && adoption.store.getSnapshot().byGroup[adoption.groupId] === surface
          && (this.host.sourceCatalog === undefined || (this.host.sourceCatalog.getSnapshot().phase === 'ready'
            && [...sources].every(source => this.host.sourceCatalog?.getSnapshot().byId[source] !== undefined)))
          && (!foreground || (this.mounted.getSnapshot() === sessionId
            && this.host.selection?.getSnapshot() === selection))
          && (target === undefined || this.targetCurrent(target, foreground))
          && approvals.every(approval => !approval.occurrence.signal.aborted
            && approval.occurrence.navigation.getSnapshot().revision === approval.revision
            && this.closePolicies.get(approval.tab.kind) === approval.policy
            && this.closeHandlers.get(approval.tab.kind) === approval.cleanup
            && this.contentCallbacks.get(approval.occurrence) === approval.content)
      },
      commit: (write) => {
        if (!operation.current()) return { status: 'stale' }
        // Commit subscriptions are released before the synchronous writer, so its own publication cannot cancel its result.
        committing = true
        dispose()
        try { return write() }
        finally { committing = false; for (const release of leases.splice(0)) release() }
      },
      dispose,
      trackSource: (source) => { sources.add(source) },
      release: (release) => { if (disposed) release(); else leases.push(release) },
      run: (run) => {
        try {
          const result = run()
          if (!(result instanceof Promise)) { dispose(); return result }
          return new Promise<typeof result extends Promise<infer R> ? R : never>((resolve, reject) => {
            const canceled = (): void => {
              if (controller.signal.reason === STALE_REQUEST) resolve({ status: 'stale' })
              // Caller cancellation preserves its original non-Error reason.
              else reject(controller.signal.reason)
            }
            controller.signal.addEventListener('abort', canceled, { once: true })
            releases.push(() => { controller.signal.removeEventListener('abort', canceled) })
            result.then(resolve, reject)
            if (controller.signal.aborted) canceled()
          }).finally(dispose)
        } catch (error) { dispose(); throw error }
      },
    }
    const releaseOnAbort = (): void => { queueMicrotask(dispose) }
    controller.signal.addEventListener('abort', releaseOnAbort, { once: true })
    releases.push(() => { controller.signal.removeEventListener('abort', releaseOnAbort) })
    this.operations.get(adoption.groupId)?.controller.abort(STALE_REQUEST)
    this.operations.set(adoption.groupId, operation)
    const stale = (): void => { controller.abort(STALE_REQUEST) }
    releases.push(adoption.store.subscribe(() => {
      if (adoption.store.getSnapshot().byGroup[adoption.groupId] !== surface) stale()
    }), this.tabs.subscribe(stale))
    if (foreground) {
      releases.push(this.mounted.subscribe(stale))
      if (this.host.selection !== undefined) releases.push(this.host.selection.subscribe(stale))
    }
    if (this.host.sourceCatalog !== undefined) releases.push(this.host.sourceCatalog.subscribe(() => {
      const catalog = this.host.sourceCatalog?.getSnapshot()
      if (catalog?.phase !== 'ready' || [...sources].some(source => catalog.byId[source] === undefined)) stale()
    }))
    const occurrences = new Set(approvals.map(approval => approval.occurrence))
    if (target?.occurrence !== undefined) occurrences.add(target.occurrence)
    for (const occurrence of occurrences) {
      occurrence.signal.addEventListener('abort', stale, { once: true })
      releases.push(() => { occurrence.signal.removeEventListener('abort', stale) }, occurrence.navigation.subscribe(stale))
    }
    const abort = (): void => { controller.abort(options.signal?.reason) }
    options.signal?.addEventListener('abort', abort, { once: true })
    releases.push(() => { options.signal?.removeEventListener('abort', abort) })
    return operation
  }

  private perform<T>(sessionId: SessionId, foreground: boolean, options: SidebarRightRequestOptions,
    approvals: readonly Approval[], run: (operation: Operation) => Settling<T | Unchanged>,
    target?: SidebarRightTarget, existing?: Operation): Settling<T | Unchanged> {
    const operation = existing ?? this.beginOperation(sessionId, foreground, options, approvals, target)
    if (operation === undefined) return { status: 'stale' }
    return operation.run(() => run(operation))
  }

  private approve<T>(operation: Operation, sessionId: SessionId, approvals: readonly Approval[],
    navigation: SidebarRightCloseGuardContext['navigation'], commit: () => T | Unchanged, index = 0): Settling<T | Unchanged> {
    if (!operation.current()) return { status: 'stale' }
    const approval = approvals[index]
    if (approval === undefined) return this.cleanupApproved(operation, sessionId, approvals, commit)
    const advance = (allowed: boolean): Settling<T | Unchanged> => {
      if (!operation.current()) return { status: 'stale' }
      if (!allowed) return { status: 'vetoed' }
      return this.approve(operation, sessionId, approvals, navigation, commit, index + 1)
    }
    const decide = () => approval.policy?.guard(approval.occurrence.sessionId, approval.tab, {
      reason: approval.reason, signal: operation.controller.signal, ...navigation === undefined ? {} : { navigation },
    }) ?? true
    const guarded = approval.content?.onClose?.(approval.reason, operation.controller.signal) ?? true
    const decideAndAdvance = (allowed: boolean): Settling<T | Unchanged> => {
      if (!allowed) return advance(false)
      const policy = decide()
      return policy instanceof Promise ? policy.then(advance) : advance(policy)
    }
    return guarded instanceof Promise ? guarded.then(decideAndAdvance) : decideAndAdvance(guarded)
  }

  private cleanupApproved<T>(operation: Operation, sessionId: SessionId, approvals: readonly Approval[],
    commit: () => T | Unchanged, index = 0): Settling<T | Unchanged> {
    if (!operation.current()) return { status: 'stale' }
    const approval = approvals[index]
    if (approval === undefined) return commit()
    const advance = (): Settling<T | Unchanged> => this.cleanupApproved(operation, sessionId, approvals, commit, index + 1)
    if (approval.reason === 'navigate') return advance()
    const cleanup = this.cleanupOnce(sessionId, approval)
    return cleanup instanceof Promise ? cleanup.then(advance) : advance()
  }

  private cleanupOnce(_sessionId: SessionId, approval: Approval): void | Promise<void> {
    const handler = approval.cleanup
    if (handler === undefined) return
    const existing = this.cleanups.get(approval.occurrence)
    if (existing?.handler === handler) return existing.result
    const entry = { handler, result: handler(approval.occurrence.sessionId, approval.tab) }
    if (entry.result instanceof Promise) entry.result = entry.result.catch((error: unknown) => {
      if (this.cleanups.get(approval.occurrence) === entry) this.cleanups.delete(approval.occurrence)
      throw error
    })
    this.cleanups.set(approval.occurrence, entry)
    return entry.result
  }

  private closed(sessionId: SessionId, approval: Approval, reason: 'close' | 'replace'): void {
    if (this.surfaceFor(sessionId, approval.occurrence.groupId)?.layout.tabs[approval.tab.id] !== undefined) {
      throw new Error('sidebarRight: explicit removal did not commit')
    }
    const callbacks = this.contentCallbacks.get(approval.occurrence)
    this.contentCallbacks.delete(approval.occurrence)
    try { callbacks?.onClosed?.() }
    catch (error) { console.error('Sidebar content close observer failed:', error) }
    if (this.closePolicies.get(approval.tab.kind) !== approval.policy) return
    try {
      void Promise.resolve(approval.policy?.options.onClosed?.(approval.occurrence.sessionId, approval.tab, reason))
        .catch((error: unknown) => { console.error('Sidebar close observer failed:', error) })
    }
    catch (error) { console.error('Sidebar close observer failed:', error) }
  }

  /**
   * Explain the same geometry and pane-budget rule used by the split control.
   * @param target - captured command or button target.
   * @returns a localizable block discriminator, or undefined when splitting is available.
   */
  splitBlock(target: SidebarRightTarget): 'stale' | 'collapsed' | 'float' | 'empty' | 'budget' | 'width' | undefined {
    const surface = this.mountedSurface()
    if (surface === undefined || !this.isTargetCurrent(target)) return 'stale'
    const { layout } = surface
    if (target.host === 'float') return 'float'
    if (!layout.expanded) return 'collapsed'
    if (getPane(layout, target.paneId).tabs.length === 0) return 'empty'
    if (!canSplit(layout) || dockPaneIds(layout).length >= 2) return 'budget'
    if (!this.canSplitPane(target.sessionId, target.paneId)) return 'width'
    return undefined
  }

  /**
   * Toggle the right panel's display mode through the same action as its chrome button.
   * @param target - captured dock pane; floating and stale targets are unchanged.
   */
  toggleFullscreen(target: SidebarRightTarget): void {
    if (!this.isTargetCurrent(target) || target.host === 'float' || !this.isExpanded()) return
    const { sessionId, actions } = this.require()
    const autoFullscreen = this.host.autoFullscreen()
    const fullscreen = autoFullscreen || this.mountedSurface()?.layout.mode === 'fullscreen'
    if (fullscreen && autoFullscreen) actions.setExpanded(sessionId, false)
    actions.setMode(sessionId, fullscreen ? 'push' : 'fullscreen')
  }

  /**
   * Split a docked pane to its right when the budget and the room rule allow.
   * @param paneId - the pane to split; defaults to the active docked pane.
   * @returns the new pane's id, or `undefined` when nothing was split.
   */
  split(paneId?: PaneId): PaneId | undefined {
    const { sessionId, actions } = this.require()
    const layout = this.mountedSurface()?.layout
    if (layout === undefined) return undefined
    const target = paneId ?? activeDockPaneId(layout)
    const node = layout.nodes[target]
    if (node === undefined || node.kind !== 'pane' || node.host !== 'dock') return undefined
    if (!canSplit(layout) || dockPaneIds(layout).length >= 2 || !this.canSplitPane(sessionId, target)) return undefined
    let created: PaneId | undefined
    this.host.openWithFocus(sessionId, () => {
      actions.splitPane(sessionId, target, (id) => { created = id })
      return created
    })
    return created
  }

  /**
   * Take a docked tab out into a floating panel; a missing or floating tab is left alone.
   * @param tabId - the tab to float.
   * @param rect - the panel's rectangle; defaults to the cascade from the last panel.
   */
  float(tabId: TabId, rect?: FloatRect): void {
    const { sessionId, actions } = this.require()
    const layout = this.mountedSurface()?.layout
    if (layout === undefined || layout.tabs[tabId] === undefined) return
    if (findTabPane(layout, tabId).host !== 'dock') return
    actions.floatTab(sessionId, tabId, rect)
  }

  /**
   * Bind native move gestures, confirming a page removed by the destination's uniqueness rule.
   * @internal Used by the native seat; placement remains in its existing store planners.
   * @param sessionId - adopted layout owner.
   * @returns guarded placement, center drop and docking callbacks.
   */
  moveIntents(sessionId: SessionId): Pick<DockIntents, 'placeTab' | 'dropTab' | 'unfloatPane'> {
    const move = (tabId: TabId, destination: PaneId, write: () => void): void => {
      const layout = this.surfaceFor(sessionId)?.layout
      const tab = layout?.tabs[tabId]
      if (layout === undefined || tab === undefined) return
      const existing = tab.contentId === pageAddress(tab.kind)
        ? findPaneContentTab(layout, destination, tab.contentId, tab.kind) : undefined
      if (existing === undefined || existing === tabId) { write(); return }
      const approval = this.approval(sessionId, tab, 'replace')
      const approvals = [approval]
      this.consume(this.perform(sessionId, this.mounted.getSnapshot() === sessionId, {}, approvals,
        operation => this.approve(operation, sessionId, approvals, undefined, () => operation.commit(() => {
          write()
          this.closed(sessionId, approval, 'replace')
          return 'closed'
        })), this.capture(sessionId, tabId)))
    }
    return {
      placeTab: (tabId, paneId, index) => {
        const actions = this.actionsFor(sessionId)
        if (actions !== undefined) move(tabId, paneId, () => { actions.placeTab(sessionId, tabId, paneId, index) })
      },
      dropTab: (tabId, paneId, zone) => {
        const actions = this.actionsFor(sessionId)
        if (actions === undefined) return
        if (zone === 'center') move(tabId, paneId, () => { actions.dropTab(sessionId, tabId, paneId, zone) })
        else actions.dropTab(sessionId, tabId, paneId, zone)
      },
      unfloatPane: (paneId) => {
        const layout = this.surfaceFor(sessionId)?.layout
        const pane = layout?.nodes[paneId]
        const tabId = pane?.kind === 'pane' && pane.host === 'float' ? pane.tabs[0] : undefined
        const actions = this.actionsFor(sessionId)
        if (layout !== undefined && actions !== undefined && tabId !== undefined) {
          move(tabId, activeDockPaneId(layout), () => { actions.unfloatPane(sessionId, paneId) })
        }
      },
    }
  }

  /**
   * Return a floating panel's tab to the active docked pane; a missing or docked pane is left alone.
   * @param paneId - the floating pane.
   */
  dock(paneId: PaneId): void {
    const { sessionId } = this.require()
    const node = this.mountedSurface()?.layout.nodes[paneId]
    if (node === undefined || node.kind !== 'pane' || node.host !== 'float') return
    this.moveIntents(sessionId).unfloatPane(paneId)
  }

  /**
   * Step the on-screen Session's surface back one intent.
   *
   * @internal Not part of the product: the sequence is an architectural fact
   * with no user-facing control yet. Kept reachable for tests.
   */
  _undo(): void {
    const { sessionId, actions } = this.require()
    actions.undo(sessionId)
  }

  /**
   * Step the on-screen Session's surface forward one intent.
   *
   * @internal See `_undo`.
   */
  _redo(): void {
    const { sessionId, actions } = this.require()
    actions.redo(sessionId)
  }

  /**
   * The on-screen Session and its committed surface; `undefined` with no Session
   * on screen, before the runtime mints its store, or before its first open.
   */
  private screen(): { readonly sessionId: SessionId; readonly surface: SurfaceState } | undefined {
    const sessionId = this.mounted.getSnapshot()
    if (sessionId === undefined) return undefined
    const surface = this.surfaceFor(sessionId)
    return surface === undefined ? undefined : { sessionId, surface }
  }

  /** The on-screen Session's surface; see {@link SidebarRightController.screen}. */
  private mountedSurface(): SurfaceState | undefined {
    return this.screen()?.surface
  }

  /** Whether a Session's docked pane has room for two working halves, as its seat last measured; unmeasured panes do. */
  private canSplitPane(sessionId: SessionId, paneId: PaneId): boolean {
    return this.rooms.get(sessionId)?.(paneId) ?? true
  }

  /**
   * The store actions a tab's own action on `sessionId` runs through: that
   * session's adopted store. `undefined` — nothing to act on — for a session
   * whose store was never minted or whose adoption was released.
   */
  private actionsFor(sessionId: SessionId, groupId?: SidebarRightLayoutGroupId): SurfaceActions | undefined {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    return this.adoptionFor(sessionId, groupId)?.store.actions
  }

  /**
   * Capture a committed group tab without reconstructing its occurrence or revision.
   * @param groupId - native layout owner.
   * @param tabId - exact qualified native record.
   * @returns captured target, or absence when unavailable.
   */
  targetForTab(groupId: SidebarRightLayoutGroupId, tabId: TabId): SidebarRightTarget | undefined {
    const adoption = this.groups.get(groupId)
    const surface = adoption?.store.getSnapshot().byGroup[groupId]
    const tab = surface?.layout.tabs[tabId]
    if (tab?.sourceSessionId === undefined || surface === undefined) return undefined
    const selected = this.mounted.getSnapshot()
    const sessionId = selected !== undefined && this.groupFor(selected) === groupId ? selected : tab.sourceSessionId
    const pane = findTabPane(surface.layout, tabId)
    const occurrence = this.tabDomain.occurrenceById(tabId)
    return { sessionId, groupId, paneId: pane.id, host: pane.host, tabId, occurrence,
      navigationRevision: occurrence.navigation.getSnapshot().revision }
  }

  /** @param groupId - native owner. @param rawPaneId - persisted or wire pane identifier. @returns captured native pane or absence. */
  resolvePaneTarget(groupId: SidebarRightLayoutGroupId, rawPaneId: string): SidebarRightTarget | undefined {
    const layout = this.groups.get(groupId)?.store.getSnapshot().byGroup[groupId]?.layout
    const pane = Object.values(layout?.nodes ?? {}).find(node => node.id === rawPaneId)
    return pane?.kind === 'pane' ? this.targetForPane(groupId, pane.id) : undefined
  }

  /** @param groupId - native owner. @param paneId - group-local pane. @returns exact native pane target, or absence. */
  targetForPane(groupId: SidebarRightLayoutGroupId, paneId: PaneId): SidebarRightTarget | undefined {
    const surface = this.groups.get(groupId)?.store.getSnapshot().byGroup[groupId]
    const pane = surface?.layout.nodes[paneId]
    const selected = this.mounted.getSnapshot()
    const sessionId = selected !== undefined && this.groupFor(selected) === groupId ? selected : this.groups.get(groupId)?.guideSource
    if (pane?.kind !== 'pane' || sessionId === undefined) return undefined
    if (pane.activeTabId !== undefined) return this.targetForTab(groupId, pane.activeTabId)
    return { sessionId, groupId, paneId, host: pane.host, tabId: undefined, occurrence: undefined, navigationRevision: undefined }
  }

  adjacentPaneTarget(groupId: SidebarRightLayoutGroupId, paneId: PaneId,
    direction: Exclude<DockZone, 'center'>): SidebarRightTarget | undefined {
    const layout = this.groups.get(groupId)?.store.getSnapshot().byGroup[groupId]?.layout
    if (layout === undefined) return undefined
    const adjacent = adjacentPaneId(layout, paneId, direction)
    return adjacent === undefined ? undefined : this.targetForPane(groupId, adjacent)
  }

  /**
   * Capture the group owning a globally qualified native tab.
   * @internal
   * @param tabId - unique native identity.
   * @returns live captured target, or absence.
   */
  targetForTabId(tabId: TabId): SidebarRightTarget | undefined {
    for (const groupId of this.groups.keys()) {
      const target = this.targetForTab(groupId, tabId)
      if (target !== undefined) return target
    }
    return undefined
  }

  /**
   * Resolve guarded move callbacks only while this group is foreground.
   * @internal
   * @param groupId - sole native layout owner.
   * @returns guarded native move callbacks.
   */
  moveIntentsForGroup(groupId: SidebarRightLayoutGroupId): Pick<DockIntents, 'placeTab' | 'dropTab' | 'unfloatPane'> {
    const current = () => {
      const selected = this.mounted.getSnapshot()
      return selected === undefined || this.groupFor(selected) !== groupId ? undefined : this.moveIntents(selected)
    }
    return {
      placeTab: (tabId, paneId, index) => { current()?.placeTab(tabId, paneId, index) },
      dropTab: (tabId, paneId, zone) => { current()?.dropTab(tabId, paneId, zone) },
      unfloatPane: (paneId) => { current()?.unfloatPane(paneId) },
    }
  }

  private adoptionFor(sessionId: SessionId, groupId?: SidebarRightLayoutGroupId): Adoption | undefined {
    return groupId === undefined ? this.adopted.get(sessionId) : this.groups.get(groupId)
  }

  private groupFor(sessionId: SessionId): SidebarRightLayoutGroupId | undefined {
    const group = this.adopted.get(sessionId)?.groupId
    return [...this.groups.keys()].find(id => id === group)
  }

  private surfaceFor(sessionId: SessionId, groupId?: SidebarRightLayoutGroupId): SurfaceState | undefined {
    const adoption = this.adoptionFor(sessionId, groupId)
    return adoption?.store.getSnapshot().byGroup[adoption.groupId]
  }

  private occurrenceFor(sessionId: SessionId, tabId: TabId, groupId?: SidebarRightLayoutGroupId): TabOccurrence {
    const record = this.surfaceFor(sessionId, groupId)?.layout.tabs[tabId]
    if (record === undefined) throw new Error('Sidebar occurrence has no committed record')
    return this.groupFor(sessionId) !== undefined || groupId !== undefined
      ? this.tabDomain.occurrenceById(tabId) : this.tabDomain.occurrence(record.sourceSessionId ?? sessionId, record)
  }

  private require(): { readonly sessionId: SessionId; readonly actions: SurfaceActions } {
    if (this.publishing) throw new Error('Sidebar prepared publication cannot reenter the native writer')
    // Reads answer for the no-session case (there is nothing expanded), but a
    // write has no session to write to. Callers are UI gestures and tool
    // results, both of which belong to a session that is on screen.
    const sessionId = this.mounted.getSnapshot()
    const actions = sessionId === undefined ? undefined : this.actionsFor(sessionId)
    if (sessionId === undefined || actions === undefined) {
      throw new Error('sidebarRight: no session surface is mounted')
    }
    return { sessionId, actions }
  }
}
