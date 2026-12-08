/** Native occurrence lifetimes and read-only navigation projected from committed group records. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { LayoutState, PaneId, TabId, TabRecord } from '@deepseek-ai/dsh-client-ui-dockkit'
import { findTabPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import { createSnapshotStore, type SnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { GUIDE_KIND } from './contract/seed.ts'
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import type { SidebarRightTabRecord } from './stores.ts'
import type { SidebarRightNavigationParams } from './contract/params.ts'
import type { SidebarRightTabActions, SidebarRightTabCommands, SidebarRightTabNavigation, SidebarRightTabPlacement } from './contract/slots.ts'
import type { SidebarRightOpenResourceOptions, SidebarRightOpenTabOptions, SidebarRightPlacement } from './service.ts'

/**
 * The navigation face a tab's actions call back into, aimed at the session the
 * tab is in; nothing happens for a session whose store is not adopted.
 */
export interface SidebarRightNavigator {
  /** Open a resource in one session; see `ISidebarRight.openResource`. */
  openResourceIn(sessionId: SessionId, address: string, options?: SidebarRightOpenResourceOptions): void
  /** Open a page type in one session; see `ISidebarRight.openTab`. */
  openTabIn<K extends string>(sessionId: SessionId, kind: K, options?: SidebarRightOpenTabOptions<K>): void
  /** Close a tab of one session. */
  closeIn(sessionId: SessionId, tabId: TabId): void
}

/** `ctx.resources.pin`: hold an address's content open for as long as `signal` lives. */
export type PinResource = (address: string, signal: AbortSignal) => void

/** Identity of one open lifetime; a restored tab receives a new value. */
export type SidebarRightOccurrenceId = Branded<'SidebarRightOccurrenceId'>

/** What one open tab record holds beyond its layout entry. */
export interface TabOccurrence {
  /** Operations of the currently mounted page body. */
  readonly commands: SidebarRightTabCommands

  /** Distinguishes a reopened record from its previous lifetime. */
  readonly id: SidebarRightOccurrenceId
  readonly sessionId: SessionId
  readonly groupId: SidebarRightLayoutGroupId | undefined
  readonly tabId: TabId
  /** Aborted when the record disappears or this package unloads. */
  readonly signal: AbortSignal
  /** Read-only navigation for the committed native record. */
  readonly navigation: ObservableSnapshot<SidebarRightTabNavigation>
  /** Stable for the occurrence's life, so a body may hold it. */
  readonly tabActions: SidebarRightTabActions
}

/** An occurrence plus what only the domain touches. */
interface Held extends TabOccurrence {
  readonly navigation: SnapshotStore<SidebarRightTabNavigation>
  commands: SidebarRightTabCommands

  readonly controller: AbortController
  /** The docked pane holding the record at the last sync; `undefined` while it floats or before any sync. */
  paneId: PaneId | undefined
  /** Whether the resource model has been asked to hold the address. */
  pinned: boolean
}

/** Content membership projected by the active layout provider. */
export interface SidebarRightOccurrenceRecord {
  readonly id: TabId
  readonly contentId: string
  readonly paneId: PaneId | undefined
  readonly sourceSessionId?: SessionId
  readonly navigation?: SidebarRightTabNavigation | undefined
}

/** Every session's occurrences. */
export class TabDomain {
  private readonly bySession = new Map<SessionId, Map<TabId, Held>>()
  private readonly groups = new Map<SidebarRightLayoutGroupId, Map<TabId, Held>>()

  /**
   * @param navigator - where tab actions go, aimed at the tab's session; the navigation controller.
   * @param pin - `ctx.resources.pin`, called once per occurrence at its first sync.
   */
  constructor(
    private readonly navigator: SidebarRightNavigator,
    private readonly pin: PinResource,
  ) {}

  /**
   * Reconcile legacy Session-scoped membership without publishing a native layout.
   * Native runtime adoption uses syncGroup; retirement aborts an occurrence but
   * does not authorize deletion of feature-owned drafts.
   * @param sessionId - the session whose layout committed.
   * @param layout - that session's layout as committed.
   */
  sync(sessionId: SessionId, layout: LayoutState): void {
    this.syncRecords(sessionId, Object.values(layout.tabs).map((tab) => {
      const pane = findTabPane(layout, tab.id)
      return { id: tab.id, contentId: tab.contentId, paneId: pane.host === 'dock' ? pane.id : undefined,
        ...(tab as SidebarRightTabRecord).navigation === undefined ? {} : { navigation: (tab as SidebarRightTabRecord).navigation } }
    }))
  }

  /**
   * Reconcile resource lifetimes from committed membership without requiring docking geometry.
   * @param sessionId - originating Session retained by the records.
   * @param records - current membership projected from the sole layout authority.
   */
  syncRecords(sessionId: SessionId, records: readonly SidebarRightOccurrenceRecord[]): void {
    const held = this.session(sessionId)
    const ids = new Set(records.map(record => record.id))
    for (const [tabId, occurrence] of held) {
      if (ids.has(tabId)) continue
      held.delete(tabId)
      occurrence.controller.abort()
    }
    for (const tab of records) {
      const occurrence = held.get(tab.id) ?? this.hold(sessionId, tab.id, { address: tab.contentId, params: undefined, revision: 0 })
      occurrence.paneId = tab.paneId
      if (tab.navigation !== undefined && occurrence.navigation.getSnapshot() !== tab.navigation) occurrence.navigation.set(tab.navigation)
      if (occurrence.pinned) continue
      occurrence.pinned = true
      this.pin(occurrence.navigation.getSnapshot().address, occurrence.signal)
    }
  }

  /**
   * Reconcile the sole native group tree while retaining each record's exact source.
   * @param groupId - layout owner independent of the selected Session.
   * @param layout - committed group tree.
   * @param guideSource - selected source used by native guide actions without a layout write.
   * @param beforeNotify - bind committed feature callbacks before lifetime and navigation observers run.
   */
  syncGroup(groupId: SidebarRightLayoutGroupId, layout: LayoutState, guideSource?: SessionId, beforeNotify?: () => void): void {
    let group = this.groups.get(groupId)
    if (group === undefined) { group = new Map(); this.groups.set(groupId, group) }
    const retired: Held[] = []
    const current: { held: Held; navigation: SidebarRightTabNavigation; changed: boolean }[] = []
    for (const [id, held] of group) {
      const record: SidebarRightTabRecord | undefined = layout.tabs[id]
      if ((record?.kind === GUIDE_KIND ? guideSource ?? record.sourceSessionId : record?.sourceSessionId) === held.sessionId) continue
      group.delete(id)
      this.bySession.get(held.sessionId)?.delete(id)
      retired.push(held)
    }
    for (const tab of Object.values(layout.tabs) as SidebarRightTabRecord[]) {
      const sourceSessionId = tab.kind === GUIDE_KIND ? guideSource ?? tab.sourceSessionId : tab.sourceSessionId
      if (sourceSessionId === undefined) continue
      const navigation = tab.navigation ?? { address: tab.contentId, params: undefined, revision: 0 }
      const held = group.get(tab.id) ?? this.hold(sourceSessionId, tab.id, navigation, groupId)
      group.set(tab.id, held)
      const pane = findTabPane(layout, tab.id)
      held.paneId = pane.host === 'dock' ? pane.id : undefined
      current.push({ held, navigation, changed: held.navigation.getSnapshot() !== navigation && tab.navigation !== undefined })
    }
    // Abort and pin callbacks can synchronously republish the source catalog;
    // every committed record and prepared callback must already be available.
    beforeNotify?.()
    for (const held of retired) held.controller.abort()
    for (const { held, navigation, changed } of current) {
      if (changed) held.navigation.set(navigation)
      if (!held.pinned) { held.pinned = true; this.pin(navigation.address, held.signal) }
    }
  }

  /**
   * Read an occurrence created by navigation or committed-store reconciliation.
   * @param sessionId - the session the record is in.
   * @param tab - the record being drawn.
   * @returns its occurrence.
   * @throws when the record has not been reconciled or has disappeared.
   */
  occurrence(sessionId: SessionId, tab: Pick<TabRecord, 'id'>): TabOccurrence {
    const occurrence = this.bySession.get(sessionId)?.get(tab.id)
    if (occurrence === undefined) throw new Error(`sidebarRight: tab "${tab.id}" has no committed occurrence in session "${sessionId}"`)
    return occurrence
  }

  /**
   * Look up a globally group-qualified native tab identity.
   * @param tabId - qualified committed record identity.
   * @returns its current occurrence.
   */
  occurrenceById(tabId: TabId): TabOccurrence {
    const found = [...this.groups.values()].flatMap(group => group.get(tabId) ?? [])
    if (found.length !== 1 || found[0] === undefined) throw new Error('Sidebar tab id is not one current group occurrence')
    return found[0]
  }

  /**
   * Record that an `open` settled on a tab.
   *
   * A record the layout has not yet shown the seat gets its occurrence here, so
   * the body's first render already carries the opener's `params`.
   * @param sessionId - the session opened into.
   * @param tabId - the tab the open settled on.
   * @param target - the address and the opener's params.
   */
  navigate(sessionId: SessionId, tabId: TabId, target: { address: string; params: SidebarRightNavigationParams }): void {
    const existing = this.session(sessionId).get(tabId)
    if (existing === undefined) {
      this.hold(sessionId, tabId, { ...target, revision: 1 })
      return
    }
    existing.navigation.set({ ...target, revision: existing.navigation.getSnapshot().revision + 1 })
  }

  /** Abort every occurrence of every session; the package is unloading. */
  dispose(): void {
    for (const held of this.bySession.values()) {
      for (const occurrence of held.values()) occurrence.controller.abort()
    }
    this.bySession.clear()
    this.groups.clear()
  }

  private session(sessionId: SessionId): Map<TabId, Held> {
    let held = this.bySession.get(sessionId)
    if (held === undefined) {
      held = new Map()
      this.bySession.set(sessionId, held)
    }
    return held
  }

  private hold(sessionId: SessionId, tabId: TabId, navigation: SidebarRightTabNavigation, groupId?: SidebarRightLayoutGroupId): Held {
    const controller = new AbortController()
    const { navigator } = this
    // Where an open from this tab lands, read at call time because the tab may
    // have been dragged since: `replaceTab: true` names this tab; otherwise the
    // pane holding it, unless the caller named another.
    const place = (placement: SidebarRightTabPlacement): SidebarRightPlacement => ({
      ...groupId === undefined ? {} : { groupId },
      ...placement.replaceTab === true
        ? { replaceTab: tabId }
        : held.paneId === undefined ? {} : { paneId: held.paneId },
      ...placement.paneId === undefined ? {} : { paneId: placement.paneId },
      ...placement.preferNewPane === undefined ? {} : { preferNewPane: placement.preferNewPane },
      ...placement.splitDirection === undefined ? {} : { splitDirection: placement.splitDirection },
      ...placement.revealIfOpened === undefined ? {} : { revealIfOpened: placement.revealIfOpened },
    })
    const held: Held = {
      id: randomUUID() as SidebarRightOccurrenceId,
      sessionId,
      groupId,
      tabId,
      controller,
      commands: {},
      signal: controller.signal,
      navigation: createSnapshotStore(navigation),
      paneId: undefined,
      pinned: false,
      tabActions: {
        bindCommands: (commands) => {
          if (controller.signal.aborted) return () => {}
          held.commands = commands
          const release = (): void => {
            if (held.commands === commands) held.commands = {}
            controller.signal.removeEventListener('abort', release)
          }
          controller.signal.addEventListener('abort', release, { once: true })
          return release
        },
        // An explicit host ignores this tab's pane and never names it for replacement.
        openResource: (address, options = {}) => {
          if (controller.signal.aborted) return
          navigator.openResourceIn(sessionId, address, options.destination === undefined
            ? { ...place(options), params: options.params }
            : { ...groupId === undefined ? {} : { groupId }, destination: options.destination, params: options.params })
        },
        openTab: (kind, options = {}) => {
          if (controller.signal.aborted) return
          navigator.openTabIn(sessionId, kind, { ...place(options), params: options.params })
        },
        close: () => { if (!controller.signal.aborted) navigator.closeIn(sessionId, tabId) },
      },
    }
    this.session(sessionId).set(tabId, held)
    return held
  }
}
