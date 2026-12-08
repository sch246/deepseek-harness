/** Root-owned group surfaces over the docking kit; pure planners prepare each single layout/history publication. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import { inspectSidebarLayout, inheritSessionSidebarLayout, writeSidebarLayout, type SidebarLayoutRead } from './persistence.ts'
import type {
  DockMode, DockZone, FloatRect, History, LayoutOp, LayoutState, Mint, PaneId, PlannedTab, SplitId, TabId, TabRecord,
} from '@deepseek-ai/dsh-client-ui-dockkit'
import {
  activeDockPaneId, canSplit, createInitialState, dockPaneIds, EMPTY_HISTORY, findContentTab, findPaneContentTab, findTabPane, getPane,
  planDropTab, planDuplicateTab, planFloatTab, planOpenContent, planPlaceTab, planResizeSplit, planSetExpanded,
  planSetMode, planSettle, planSplitPane, planUnfloatPane, record, replay, stepBack, stepForward, zoneSplit,
} from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { recordNavigation } from './navigation.ts'
import type { SidebarRightContentHistory } from './content.ts'
import type { SidebarRightDestination, SidebarRightTabNavigation } from './contract/slots.ts'
import { GUIDE_KIND, pageAddress, type SidebarRightSeed } from './contract/seed.ts'

/** Native record fields retained independently of the selected Session. */
export interface SidebarRightTabRecord extends TabRecord {
  readonly sourceSessionId?: SessionId | undefined
  readonly navigation?: SidebarRightTabNavigation | undefined
  readonly metadata?: JsonValue | undefined
  readonly contentHistory?: SidebarRightContentHistory | undefined
  readonly preview?: boolean | undefined
  readonly pinned?: boolean | undefined
  readonly resourceMissing?: boolean | undefined
  /** Original provider key available only after explicit v1 inheritance. */
  readonly legacyTabId?: TabId
}

/** One native group's layout, undo sequence, destination history and id counter. */
export interface SurfaceState {
  readonly layout: LayoutState & { readonly tabs: Readonly<Record<TabId, SidebarRightTabRecord>> }
  readonly history: History
  /** Committed destinations for this group; never persisted with its layout. */
  readonly navigationHistory?: { readonly entries: readonly SidebarRightTabRecord[]; readonly cursor: number }
  /** How many ids this surface has minted; carried so replay stays reproducible. */
  readonly minted: number
}

/**
 * Every group's surface, keyed by its native layout group id.
 *
 * Written mutable because an action receives this type as its draft; the
 * immutability that matters is behavioural — actions only ever assign a whole
 * new map, never reach into one.
 */
export interface SidebarRightState {
  byGroup: Record<string, SurfaceState>
}

/** A planner call, as the store needs it: state and a mint in, operations out. */
type SurfacePlan = (state: LayoutState, mint: Mint, makeTab: (id: TabId) => TabRecord) => readonly LayoutOp[]

/**
 * Decide whether an explicit close may remove a tab.
 * @param surface - current surface.
 * @param tabId - tab requested for closing.
 * @returns false for a missing tab or the guide standing as the only docked tab.
 */
export function canCloseTab(surface: SurfaceState, tabId: TabId): boolean {
  const tab = surface.layout.tabs[tabId]
  return tab !== undefined && !(tab.kind === GUIDE_KIND && soleDockedTab(surface.layout, tabId))
}

/** Build the currently selected default tab. */
function seedRecord(id: TabId, seed: () => SidebarRightSeed): TabRecord {
  const initial = seed()
  return { id, kind: initial.kind, title: initial.title, contentId: pageAddress(initial.kind) }
}

/**
 * What the navigation controller asks the store to open, the address already
 * claimed. Placement is by `destination` first, then `replaceTab`, then `paneId`, then the active pane.
 */
export interface OpenContentIntent {
  readonly kind: string
  readonly contentId: string
  readonly title: string
  /** Reveal this already resolved record, including a floating page, instead of opening a docked copy. */
  readonly revealTab?: TabId
  /** Land a new tab in this pane. */
  readonly paneId?: PaneId
  /** Split the target pane and put new content alone in the new pane. */
  readonly preferNewPane?: boolean
  /** Edge for `preferNewPane`; defaults to the target pane's right. */
  readonly splitDirection?: Exclude<DockZone, 'center'>
  /** Land new content in this tab's place and close it in the same entry; a reveal keeps it. */
  readonly replaceTab?: TabId
  /** Resource tabs reveal an existing identity by default; `false` permits duplicates. Pages always deduplicate within the target pane. */
  readonly revealIfOpened?: boolean
  /** Settle in this host instead, ignoring every placement field above; see `SidebarRightOpenResourceOptions.destination`. */
  readonly destination?: SidebarRightDestination
  readonly sourceSessionId?: SessionId | undefined
  readonly navigation?: SidebarRightTabNavigation | undefined
  readonly metadata?: JsonValue | undefined
  readonly contentHistory?: SidebarRightContentHistory | undefined
  readonly preview?: boolean | undefined
  readonly pinned?: boolean | undefined
  readonly resourceMissing?: boolean | undefined
}

/**
 * First tab showing (kind, contentId) in one host: docked panes in visual
 * order, or floating panels from the bottom of the stack.
 * @param state - current layout.
 * @param destination - the host searched.
 * @param contentId - the content identity.
 * @param kind - the claimed kind.
 * @returns the tab, or `undefined` when that host shows no such content.
 */
export function findHostContentTab(
  state: LayoutState, destination: SidebarRightDestination, contentId: string, kind: string,
): TabId | undefined {
  const panes = destination === 'sidebar' ? dockPaneIds(state) : state.floats
  for (const paneId of panes) {
    const found = findPaneContentTab(state, paneId, contentId, kind)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Plan an open into an explicit host: reveal the copy already there, else move
 * one copy from the other host, else open a new tab there. A move keeps the
 * tab record, so its occurrence survives the commit.
 * @param state - current layout.
 * @param mint - id source for a new tab or floating pane.
 * @param intent - the claimed content and its host.
 * @param destination - the host.
 * @returns the operations plus the tab they settle on.
 */
function planOpenIn(state: LayoutState, mint: Mint, intent: OpenContentIntent, destination: SidebarRightDestination): PlannedTab {
  const { kind, contentId, title } = intent
  const other = destination === 'sidebar' ? 'float' : 'sidebar'
  const here = findHostContentTab(state, destination, contentId, kind)
  const there = here === undefined ? findHostContentTab(state, other, contentId, kind) : undefined
  if (destination === 'sidebar') {
    const expand = planSetExpanded(state, true)
    if (here !== undefined) return { ops: [...expand, { type: 'focusTab', tabId: here }], tabId: here }
    const paneId = activeDockPaneId(state)
    if (there !== undefined) return { ops: [...expand, ...planUnfloatPane(state, findTabPane(state, there).id, paneId)], tabId: there }
    const opened = planOpenContent(state, mint, { kind, contentId, title, paneId, revealIfOpened: false })
    return { ops: [...expand, ...opened.ops], tabId: opened.tabId }
  }
  if (here !== undefined) return { ops: [{ type: 'focusTab', tabId: here }], tabId: here }
  if (there !== undefined) return { ops: planFloatTab(state, mint, there).ops, tabId: there }
  // A new floating tab passes through the default docked pane inside this one
  // entry, seated just after that pane's active tab so the pane's selection is
  // what it was once the tab leaves; no state between the two is ever committed.
  const paneId = activeDockPaneId(state)
  const pane = getPane(state, paneId)
  const index = pane.activeTabId === undefined ? 0 : pane.tabs.indexOf(pane.activeTabId) + 1
  const opened = planOpenContent(state, mint, { kind, contentId, title, paneId, index, revealIfOpened: false })
  return { ops: [...opened.ops, ...planFloatTab(state, mint, opened.tabId).ops], tabId: opened.tabId }
}

/** Plan a horizontal split in a chosen side (`left` or `right`) respecting the two-pane dock budget. */
function planHorizontalSplit(
  state: LayoutState,
  mint: Mint,
  paneId: PaneId | undefined,
  makeTab: (id: TabId) => TabRecord,
  direction: Exclude<DockZone, 'center'> = 'right',
): readonly LayoutOp[] {
  if ((direction !== 'left' && direction !== 'right') || !canSplit(state) || dockPaneIds(state).length >= 2) return []
  if (direction === 'right') return planSplitPane(state, mint, paneId, makeTab)
  const target = paneId ?? activeDockPaneId(state)
  if (getPane(state, target).host !== 'dock') return []
  const split = zoneSplit(direction)
  /* v8 ignore next -- direction is 'left' */
  if (split === undefined) return []
  const newPaneId = mint('pane')
  const tab = makeTab(mint('tab'))
  return [
    { type: 'split', paneId: target, axis: split.axis, direction: split.direction, newPaneId, newSplitId: mint('split') },
    { type: 'openTab', paneId: newPaneId, tab, index: 0 },
  ]
}

/** A mint that counts, so the surface can carry its position forward. */
function counting(from: number, groupId?: string): { mint: Mint; used: () => number } {
  let counter = from
  // The mint is where a string becomes a branded id: the prefix names the kind,
  // the counter keeps every id of this surface unique.
  const mint = ((prefix: string): string => {
    counter += 1
    return prefix === 'tab' && groupId !== undefined ? `${encodeURIComponent(groupId)}~tab${counter}` : `${prefix}${counter}`
  }) as Mint
  return { mint, used: () => counter }
}

/**
 * The surface a session starts with: collapsed, one pane, no tabs. The default
 * page is not seeded here — the settle rule seeds it when the column first
 * expands still empty, so a collapsed column never holds a page nobody asked
 * for, and an open into a fresh surface shows only what it opened.
 * @param groupId - native owner qualifying newly minted tab identities.
 * @returns the initial surface.
 */
export function createSurface(groupId?: string): SurfaceState {
  const counter = counting(0, groupId)
  return {
    layout: createInitialState({ next: counter.mint }),
    history: EMPTY_HISTORY,
    minted: counter.used(),
  }
}

/** The tab showing `kind`'s page in a pane, if any. */
function panePage(state: LayoutState, paneId: PaneId, kind: string): TabId | undefined {
  return findPaneContentTab(state, paneId, pageAddress(kind), kind)
}

/**
 * The kind whose page a tab shows, or `undefined` for a resource tab. A pane
 * holds at most one page of each kind, so a page tab is never copied.
 */
function pageKind(state: LayoutState, tabId: TabId): string | undefined {
  const tab = state.tabs[tabId]
  return tab !== undefined && tab.contentId === pageAddress(tab.kind) ? tab.kind : undefined
}

/**
 * Whether a tab stands alone on the docked surface: its pane is the sole docked
 * pane and holds nothing else. Floating panels do not count — they render
 * whether or not the column is expanded.
 * @param state - current layout.
 * @param tabId - the tab asked about.
 * @returns `true` for the docked surface's only tab.
 */
export function soleDockedTab(state: LayoutState, tabId: TabId): boolean {
  const pane = findTabPane(state, tabId)
  return pane.host === 'dock' && pane.tabs.length === 1 && dockPaneIds(state).length === 1
}

/** Focus a tab: nothing to plan while it is its pane's active tab and its pane is the active one. */
function planFocusTab(state: LayoutState, tabId: TabId): readonly LayoutOp[] {
  const pane = findTabPane(state, tabId)
  return pane.activeTabId === tabId && state.activePaneId === pane.id ? [] : [{ type: 'focusTab', tabId }]
}

/** Focus a pane: nothing to plan while it is the active one. */
function planFocusPane(state: LayoutState, paneId: PaneId): readonly LayoutOp[] {
  return state.activePaneId === paneId ? [] : [{ type: 'focusPane', paneId }]
}

/**
 * Plan a tab's arrival in a docked pane: a page arriving where its kind's page
 * already shows merges into it, anything else plans as the kit does.
 * @param state - current layout.
 * @param tabId - the arriving tab.
 * @param toPaneId - the pane it arrives in.
 * @param otherwise - the kit's plan for the move.
 * @returns the operations.
 */
function arriving(state: LayoutState, tabId: TabId, toPaneId: PaneId, otherwise: () => readonly LayoutOp[]): readonly LayoutOp[] {
  const kind = pageKind(state, tabId)
  if (kind === undefined) return otherwise()
  const existing = panePage(state, toPaneId, kind)
  if (existing === undefined || existing === tabId) return otherwise()
  return [{ type: 'closeTab', tabId }, { type: 'focusTab', tabId: existing }]
}

/**
 * Run one planner against a surface, settle what it left behind, and record the
 * whole intent as one history entry.
 * @param surface - the group's current surface.
 * @param plan - the kit planner to consult.
 * @param seed - the registered default page for an empty docked pane.
 * @param groupId - native layout group id for tab qualification.
 * @param sourceSessionId - selected source attached to newly seeded tabs.
 * @returns the next surface, or the same one when the intent changes nothing.
 */
function advance(
  surface: SurfaceState, plan: SurfacePlan, seed: () => SidebarRightSeed, groupId?: string, sourceSessionId?: SessionId,
): SurfaceState {
  const counter = counting(surface.minted, groupId)
  const makeTab = (id: TabId): SidebarRightTabRecord => ({ ...seedRecord(id, seed), sourceSessionId })
  const planned = plan(surface.layout, counter.mint, makeTab).map(op => op.type === 'openTab'
    ? { ...op, tab: { ...op.tab, sourceSessionId: (op.tab as SidebarRightTabRecord).sourceSessionId ?? sourceSessionId } } : op)
  if (planned.length === 0) return surface
  // The settle planner reads the state the intent produces, so it is applied
  // to a scratch copy first; the record then applies both parts once. The
  // seed factory is withheld while the intent leaves the column collapsed:
  // an empty collapsed column stays empty until the expansion that shows it.
  const after = replay(surface.layout, planned)
  const settled = planSettle(after, counter.mint, after.expanded ? makeTab : undefined)
  const stepped = record(surface.history, surface.layout, [...planned, ...settled])
  return { ...surface, layout: stepped.state, history: stepped.history, minted: counter.used() }
}

/**
 * Replace one group's surface, leaving every other session by reference.
 *
 * A session with no surface yet gets its initial one even when the intent
 * changes nothing: materializing is itself the change.
 */
function seat(
  state: SidebarRightState,
  groupId: string,
  next: (surface: SurfaceState) => SurfaceState,
): Record<string, SurfaceState> {
  const existing = state.byGroup[groupId]
  const updated = next(existing ?? createSurface(groupId))
  return updated === existing ? state.byGroup : { ...state.byGroup, [groupId]: updated }
}

/** Declared write set; each entry is one settled intent. */
type SidebarRightActions = {
  commitPrepared: (draft: SidebarRightState, groupId: string, surface: SurfaceState, publish?: () => void) => void
  open: (draft: SidebarRightState, groupId: string) => void
  setExpanded: (draft: SidebarRightState, groupId: string, expanded: boolean) => void
  toggleExpanded: (draft: SidebarRightState, groupId: string) => void
  setMode: (draft: SidebarRightState, groupId: string, mode: DockMode) => void
  splitPane: (draft: SidebarRightState, groupId: string, paneId?: PaneId, settled?: (paneId: PaneId) => void) => void
  openContent: (
    draft: SidebarRightState,
    groupId: string,
    intent: OpenContentIntent,
    settled: (tabId: TabId) => void,
  ) => void
  duplicateTab: (draft: SidebarRightState, groupId: string, tabId: TabId) => void
  closeTab: (draft: SidebarRightState, groupId: string, tabId: TabId) => void
  focusTab: (draft: SidebarRightState, groupId: string, tabId: TabId) => void
  focusPane: (draft: SidebarRightState, groupId: string, paneId: PaneId) => void
  placeTab: (draft: SidebarRightState, groupId: string, tabId: TabId, toPaneId: PaneId, index: number) => void
  dropTab: (draft: SidebarRightState, groupId: string, tabId: TabId, paneId: PaneId, zone: DockZone) => void
  floatTab: (draft: SidebarRightState, groupId: string, tabId: TabId, rect?: FloatRect) => void
  unfloatPane: (draft: SidebarRightState, groupId: string, paneId: PaneId) => void
  moveFloat: (draft: SidebarRightState, groupId: string, paneId: PaneId, x: number, y: number) => void
  resizeFloat: (draft: SidebarRightState, groupId: string, paneId: PaneId, rect: FloatRect) => void
  resizeSplit: (draft: SidebarRightState, groupId: string, splitId: SplitId, sizes: readonly number[]) => void
  undo: (draft: SidebarRightState, groupId: string) => void
  redo: (draft: SidebarRightState, groupId: string) => void
}

/** Build a new tab record carrying all native metadata fields from an intent. */
function withIntentFields(tab: TabRecord, intent: OpenContentIntent, sourceSessionId?: SessionId): SidebarRightTabRecord {
  return {
    ...tab,
    sourceSessionId: intent.sourceSessionId ?? sourceSessionId,
    navigation: intent.navigation,
    metadata: intent.metadata,
    contentHistory: intent.contentHistory,
    preview: intent.preview,
    pinned: intent.pinned,
    resourceMissing: intent.resourceMissing,
  }
}

/** Merge intent metadata fields onto an already-committed record. */
function mergedIntentRecord(tab: SidebarRightTabRecord, intent: OpenContentIntent): SidebarRightTabRecord {
  return {
    ...tab,
    title: intent.title,
    sourceSessionId: intent.sourceSessionId ?? tab.sourceSessionId,
    navigation: intent.navigation ?? tab.navigation,
    metadata: intent.metadata === undefined ? tab.metadata : intent.metadata,
    contentHistory: intent.metadata === undefined ? tab.contentHistory : undefined,
    preview: intent.preview ?? tab.preview,
    pinned: intent.pinned ?? tab.pinned,
    resourceMissing: intent.resourceMissing ?? tab.resourceMissing,
  }
}

/**
 * Prepare one native open without changing the authoritative store.
 * @param surface - captured group generation.
 * @param intent - already claimed resource and placement.
 * @param seed - registered empty-pane content.
 * @param groupId - opaque layout identity qualifying new tab ids.
 * @param sourceSessionId - selected source for newly seeded pages.
 * @returns prepared surface and actual destination selected by the native planner.
 */
export function prepareOpenContent(surface: SurfaceState, intent: OpenContentIntent, seed: () => SidebarRightSeed,
  groupId: string, sourceSessionId?: SessionId): { surface: SurfaceState; tabId: TabId } {
  let selected: TabId | undefined
  const s = surface
  const next = advance(s, (state, mint) => {
    if (intent.destination !== undefined) {
      const planned = planOpenIn(state, mint, intent, intent.destination)
      const ops: LayoutOp[] = [...planned.ops]
      selected = planned.tabId
      if (state.tabs[selected] !== undefined) {
        const after = replay(state, ops)
        const tab = after.tabs[selected] as SidebarRightTabRecord
        ops.push(...tabRecordOps(after, mergedIntentRecord(tab, intent)))
      }
      return ops.map(op => op.type === 'openTab' && op.tab.id === selected
        ? { ...op, tab: withIntentFields(op.tab, intent, sourceSessionId) } : op)
    }
    const { kind, contentId, title } = intent
    // A `replaceTab` tab that has closed since names no place, as the controller reads it.
    const replace = intent.replaceTab !== undefined && state.tabs[intent.replaceTab] !== undefined ? intent.replaceTab : undefined
    // A docked replaced tab lends its pane and slot; a floating one is
    // replaced in its panel below, because a floating pane holds one tab.
    const replaced = replace === undefined ? undefined : findTabPane(state, replace)
    const lent = replaced?.host === 'dock' ? replaced : undefined
    const paneId = lent?.id ?? intent.paneId
    const index = lent === undefined || replace === undefined ? undefined : lent.tabs.indexOf(replace)
    // A page is unique per pane, not per surface: the replaced tab's pane,
    // docked or floating, or the pane it would land in may already show
    // it, which is then the tab this open settles on. The same page in
    // another pane never draws the open away — the kit's cross-pane
    // reveal is for resources only.
    const page = contentId === pageAddress(kind)
    const held = page ? panePage(state, replaced?.id ?? paneId ?? activeDockPaneId(state), kind) : undefined
    const revealed = intent.revealTab ?? (page
      ? held
      : intent.revealIfOpened === false ? undefined : findContentTab(state, contentId, kind))
    if (intent.revealTab !== undefined) {
      const existing = state.tabs[intent.revealTab]
      if (existing?.contentId !== contentId || existing.kind !== kind) throw new Error('sidebarRight: reveal does not name the claimed content')
    }
    // New content replacing a floating tab takes its place in the same
    // pane, at its rectangle and stacking index, without expanding the column.
    if (replace !== undefined && revealed === undefined && replaced?.host === 'float') {
      const tab = withIntentFields({ id: mint('tab'), kind, contentId, title }, intent, sourceSessionId)
      selected = tab.id
      return [
        { type: 'closeTab', tabId: replace },
        { type: 'insertPane', pane: { ...replaced, tabs: [tab.id], activeTabId: tab.id }, tabs: [tab],
          attach: { mode: 'float', index: state.floats.indexOf(replaced.id) } },
        { type: 'focusTab', tabId: tab.id },
      ]
    }
    // A reveal of a floating tab raises its panel and leaves the column as it is,
    // unless `revealTab` explicitly asked to reveal and expand the column.
    const ops: LayoutOp[] = intent.revealTab === undefined && revealed !== undefined && findTabPane(state, revealed).host === 'float'
      ? []
      : [...planSetExpanded(state, true)]
    let openedInNewPane: TabId | undefined
    const split = intent.preferNewPane === true && replace === undefined && revealed === undefined
      ? planHorizontalSplit(state, mint, paneId, (id) => {
        openedInNewPane = id
        return { id, kind, contentId, title }
      }, intent.splitDirection)
      : []
    const planned = revealed !== undefined
      ? { ops: [{ type: 'focusTab' as const, tabId: revealed }], tabId: revealed }
      : openedInNewPane !== undefined
        ? { ops: split, tabId: openedInNewPane }
        : planOpenContent(state, mint, {
          kind,
          contentId,
          title,
          ...paneId === undefined ? {} : { paneId },
          ...index === undefined ? {} : { index },
          ...page
            ? { revealIfOpened: false }
            : intent.revealIfOpened === undefined ? {} : { revealIfOpened: intent.revealIfOpened },
        })
    ops.push(...planned.ops)
    // A reveal keeps the replaced tab; only new content takes its place.
    if (replace !== undefined && revealed === undefined) ops.push({ type: 'closeTab', tabId: replace })
    selected = planned.tabId
    if (state.tabs[selected] !== undefined) {
      const after = replay(state, ops)
      const tab = after.tabs[selected] as SidebarRightTabRecord
      ops.push(...tabRecordOps(after, mergedIntentRecord(tab, intent)))
    }
    return ops.map(op => op.type === 'openTab' && op.tab.id === selected
      ? { ...op, tab: withIntentFields(op.tab, intent, sourceSessionId) } : op)
  }, seed, groupId, sourceSessionId)
  if (selected === undefined) throw new Error('Sidebar planner did not select a record')
  const tab = next.layout.tabs[selected]
  if (tab === undefined) throw new Error('Sidebar planner did not materialize its record')
  return { tabId: selected, surface: recordNavigation(surface, next, selected) }
}

/** Express a full native record update using existing reversible docking operations. */
function tabRecordOps(layout: LayoutState, tab: SidebarRightTabRecord): readonly LayoutOp[] {
  const pane = findTabPane(layout, tab.id)
  return [{ type: 'closeTab', tabId: tab.id }, pane.host === 'dock'
    ? { type: 'insertTab', paneId: pane.id, tab, index: pane.tabs.indexOf(tab.id) }
    : { type: 'insertPane', pane, tabs: [tab], attach: { mode: 'float', index: layout.floats.indexOf(pane.id) } },
  { type: 'restoreFocus', activePaneId: layout.activePaneId, floats: layout.floats,
    paneActiveTabs: Object.fromEntries(Object.values(layout.nodes).flatMap(node => node.kind === 'pane' ? [[node.id, node.activeTabId]] : [])) }]
}

/**
 * Prepare a native record update with optional undo recording and destination reveal; placement remains unchanged.
 * @param surface - captured native group surface.
 * @param tab - full record already prepared by its native owner.
 * @param history - whether this is a navigated destination rather than a checkpoint.
 * @param reveal - expand and select the destination in the same prepared update; defaults to preserving focus.
 * @returns the next native surface; no authoritative state is written here.
 */
export function prepareTabRecord(surface: SurfaceState, tab: SidebarRightTabRecord, history: boolean, reveal = false): SurfaceState {
  if (!history && !reveal) return { ...surface, layout: { ...surface.layout, tabs: { ...surface.layout.tabs, [tab.id]: tab } } }
  const ops: LayoutOp[] = [...tabRecordOps(surface.layout, tab)]
  if (reveal) ops.push(...planSetExpanded(surface.layout, true), { type: 'focusTab', tabId: tab.id })
  const next = history ? record(surface.history, surface.layout, ops)
    : { state: replay(surface.layout, ops), history: surface.history }
  return { ...surface, layout: next.state, history: next.history }
}

/** One direction through the recorded sequence. */
type HistoryStepper =
  (history: History, state: LayoutState) => { history: History; state: LayoutState } | undefined

/** Step a surface through the history in one direction. */
function stepped(surface: SurfaceState, step: HistoryStepper): SurfaceState {
  const moved = step(surface.history, surface.layout)
  return moved === undefined ? surface : { ...surface, layout: moved.state, history: moved.history }
}

/**
 * Create the Sidebar store handle with group JSON persistence in localStorage.
 *
 * The default page arrives as a thunk: a pane is seeded when a split or an
 * expansion of an empty column needs one, which can be long after the store was
 * built and in a language the user has since changed to.
 * @param seed - the registered default page, read at each mint.
 * @param sourceForGroup - selected source used only when a planner seeds a new page.
 * @param entrySeed - guide page retained when closing or moving empties the sole root.
 * @returns the singleton root handle and explicit validated group loader.
 */
export function createSidebarRightStore(
  seed: () => SidebarRightSeed,
  sourceForGroup: (groupId: string) => SessionId | undefined = () => undefined,
  entrySeed: () => SidebarRightSeed = seed,
): EngineStoreHandle<SidebarRightState, SidebarRightActions> & {
  loadGroup(groupId: string, inheritSession?: SessionId): SidebarLayoutRead
} {
  const handle = defineStore<SidebarRightState, SidebarRightActions>({
    init: (): SidebarRightState => ({ byGroup: {} }),
    actions: {
      // Materialize a group's surface without changing it, so the first read
      // after a session switch sees the collapsed empty column rather than nothing.
      open: (d, groupId: string) => { d.byGroup = seat(d, groupId, surface => surface) },
      setExpanded: (d, groupId: string, expanded: boolean) => {
        d.byGroup = seat(d, groupId, s => advance(s, state => planSetExpanded(state, expanded), seed, groupId, sourceForGroup(groupId)))
      },
      toggleExpanded: (d, groupId: string) => {
        d.byGroup = seat(d, groupId,
          s => advance(s, state => planSetExpanded(state, !state.expanded), seed, groupId, sourceForGroup(groupId)))
      },
      // Switching presentation is recorded like any other change, so stepping
      // back through the sequence puts the surface back the way it was drawn.
      setMode: (d, groupId: string, mode: DockMode) => {
        d.byGroup = seat(d, groupId, s => advance(s, state => planSetMode(state, mode), seed, groupId, sourceForGroup(groupId)))
      },
      // `settled` reports the pane the split created, synchronously, because
      // actions return nothing; it is not called when nothing was split.
      splitPane: (d, groupId: string, paneId?: PaneId, settled?: (paneId: PaneId) => void) => {
        d.byGroup = seat(d, groupId, (s) => {
          const next = advance(s, (state, mint, makeTab) => dockPaneIds(state).length >= 2
            || getPane(state, paneId ?? activeDockPaneId(state)).tabs.length === 0
            ? []
            : planSplitPane(state, mint, paneId, makeTab), seed, groupId, sourceForGroup(groupId))
          if (settled !== undefined && next !== s) {
            const before = new Set(dockPaneIds(s.layout))
            for (const id of dockPaneIds(next.layout)) {
              if (!before.has(id)) settled(id)
            }
          }
          return next
        })
      },
      // One entry carries the whole open: revealing the column (an open behind
      // a collapsed panel is not an open) unless it reveals or replaces a
      // floating tab, focusing or seating the tab, and closing the tab new
      // content replaces. `settled` reports the tab the planner landed on,
      // synchronously, because actions return nothing.
      openContent: (d, groupId: string, intent, settled) => {
        const prepared = prepareOpenContent(d.byGroup[groupId] ?? createSurface(groupId), intent, seed, groupId, sourceForGroup(groupId))
        d.byGroup = { ...d.byGroup, [groupId]: prepared.surface }
        settled(prepared.tabId)
      },
      commitPrepared: (d, groupId: string, surface, publish) => {
        d.byGroup = { ...d.byGroup, [groupId]: surface }
        publish?.()
      },
      // A page is never copied: the copy would sit beside it in the same pane.
      duplicateTab: (d, groupId: string, tabId: TabId) => {
        d.byGroup = seat(d, groupId, s =>
          advance(s, (state, mint) => pageKind(state, tabId) !== undefined ? [] : planDuplicateTab(state, mint, tabId).ops,
            seed, groupId, sourceForGroup(groupId)))
      },
      // A tab already gone is left alone. The sole docked guide stays; closing the
      // last non-guide docked tab collapses the column and leaves fullscreen.
      closeTab: (d, groupId: string, tabId: TabId) => {
        d.byGroup = seat(d, groupId, s => advance(s, (state) => {
          if (!canCloseTab(s, tabId)) return []
          if (!soleDockedTab(state, tabId)) return [{ type: 'closeTab', tabId }]
          return [{ type: 'closeTab', tabId }, ...planSetMode(state, 'push'), ...planSetExpanded(state, false)]
        }, entrySeed, groupId, sourceForGroup(groupId)))
      },
      focusTab: (d, groupId: string, tabId: TabId) => {
        d.byGroup = seat(d, groupId, s => recordNavigation(s,
          advance(s, state => planFocusTab(state, tabId), seed, groupId, sourceForGroup(groupId)), tabId))
      },
      focusPane: (d, groupId: string, paneId: PaneId) => {
        d.byGroup = seat(d, groupId, s => advance(s, state => planFocusPane(state, paneId), seed, groupId, sourceForGroup(groupId)))
      },
      placeTab: (d, groupId: string, tabId: TabId, toPaneId: PaneId, index: number) => {
        d.byGroup = seat(d, groupId, s =>
          advance(s, state => arriving(state, tabId, toPaneId, () => planPlaceTab(state, tabId, toPaneId, index)),
            entrySeed, groupId, sourceForGroup(groupId)))
      },
      // Only a centre release lands in the target pane; horizontal edge releases
      // split up to two panes and backfill a vacated sole-tab pane.
      dropTab: (d, groupId: string, tabId: TabId, paneId: PaneId, zone: DockZone) => {
        d.byGroup = seat(d, groupId, s => advance(s, (state, mint, makeTab) => {
          if (zone === 'top' || zone === 'bottom') return []
          if (zone !== 'center' && dockPaneIds(state).length >= 2) return []
          const plan = (): readonly LayoutOp[] => planDropTab(state, mint, tabId, paneId, zone, makeTab)
          return zone === 'center' ? arriving(state, tabId, paneId, plan) : plan()
        }, entrySeed, groupId, sourceForGroup(groupId)))
      },
      floatTab: (d, groupId: string, tabId: TabId, rect?: FloatRect) => {
        d.byGroup = seat(d, groupId, s =>
          advance(s, (state, mint) => planFloatTab(state, mint, tabId, rect).ops, entrySeed, groupId, sourceForGroup(groupId)))
      },
      // A floating pane holds one tab; docking it back expands the column and
      // lands in the active docked pane, and only a page is subject to the merge rule there.
      unfloatPane: (d, groupId: string, paneId: PaneId) => {
        d.byGroup = seat(d, groupId, s => advance(s, (state) => {
          const floated = getPane(state, paneId).tabs[0]
          const plan = (): readonly LayoutOp[] => planUnfloatPane(state, paneId)
          /* v8 ignore next -- a floating pane holds exactly one tab. */
          const ops = floated === undefined ? plan() : arriving(state, floated, activeDockPaneId(state), plan)
          return [...planSetExpanded(state, true), ...ops]
        }, entrySeed, groupId, sourceForGroup(groupId)))
      },
      moveFloat: (d, groupId: string, paneId: PaneId, x: number, y: number) => {
        d.byGroup = seat(d, groupId, s => advance(s, () => [{ type: 'moveFloat', paneId, x, y }], seed, groupId, sourceForGroup(groupId)))
      },
      resizeFloat: (d, groupId: string, paneId: PaneId, rect: FloatRect) => {
        d.byGroup = seat(d, groupId, s => advance(s, () => [{ type: 'resizeFloat', paneId, rect }], seed, groupId, sourceForGroup(groupId)))
      },
      resizeSplit: (d, groupId: string, splitId: SplitId, sizes: readonly number[]) => {
        d.byGroup = seat(d, groupId, s => advance(s, () => planResizeSplit(splitId, sizes, 0.2), seed, groupId, sourceForGroup(groupId)))
      },
      undo: (d, groupId: string) => {
        d.byGroup = seat(d, groupId, s => stepped(s, stepBack))
      },
      redo: (d, groupId: string) => {
        d.byGroup = seat(d, groupId, s => stepped(s, stepForward))
      },
    },
  })
  let root: ReturnType<typeof handle.create> | undefined
  let restoring = false
  const loaded = new Set<string>()
  const refused = new Map<string, SidebarLayoutRead>()
  const create = (): ReturnType<typeof handle.create> => {
    if (root !== undefined) return root
    const instance = handle.create()
    let previous = instance.getSnapshot()
    instance.subscribe(() => {
      const current = instance.getSnapshot()
      if (restoring) { previous = current; return }
      for (const [groupId, surface] of Object.entries(current.byGroup)) {
        if (surface === previous.byGroup[groupId]) continue
        const read = refused.get(groupId)
        const rejected = read?.status === 'invalid' ? read : undefined
        if (writeSidebarLayout(groupId, surface, rejected) && rejected !== undefined) refused.set(groupId, { status: 'missing' })
      }
      previous = current
    })
    root = instance
    return instance
  }
  return { ...handle, create, loadGroup(groupId, inheritSession) {
    if (loaded.has(groupId)) {
      const read = refused.get(groupId)
      return read?.status === 'invalid' ? { status: 'missing' } : read ?? { status: 'missing' }
    }
    const read = inheritSession === undefined ? inspectSidebarLayout(groupId) : inheritSessionSidebarLayout(inheritSession, groupId)
    loaded.add(groupId)
    refused.set(groupId, read)
    if (read.status === 'saved') {
      // Initial restoration does not rewrite either namespace before a user intent commits.
      const instance = create()
      restoring = true
      try { instance.store.set({ byGroup: { ...instance.getSnapshot().byGroup, [groupId]: read.surface } }) }
      finally { restoring = false }
    }
    return read.status === 'invalid' ? { status: 'missing' } : read
  } }
}
