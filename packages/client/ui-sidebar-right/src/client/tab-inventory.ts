/** Read-only metadata projected from authoritative native group layouts. */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { findTabPane, type TabId, type PaneId, type TabRecord } from '@deepseek-ai/dsh-client-ui-dockkit'
import { inspectSidebarLayout, sidebarPersistence } from './persistence.ts'
import { GUIDE_KIND } from './contract/seed.ts'
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import type { SidebarRightTabRecord, SurfaceState } from './stores.ts'

/** Source identity and membership from the same committed native record. */
export interface SidebarRightOpenTab extends SidebarRightTabRecord {
  readonly sessionId: SessionId
  readonly groupId?: SidebarRightLayoutGroupId
  readonly sourceSessionId?: SessionId
  readonly tabId: TabId
  readonly paneId?: PaneId
  readonly active?: boolean
  /** False for saved metadata whose native group has no live adoption. */
  readonly live?: boolean
}

/** Native projection with no persistence or layout writer. */
export class SidebarTabInventory {
  private readonly groups = new Map<string, readonly SidebarRightOpenTab[]>()
  private readonly snapshot = createSnapshotStore<readonly SidebarRightOpenTab[]>([])
  /** Read-only content membership, independent of the selected Session. */
  readonly source: ObservableSnapshot<readonly SidebarRightOpenTab[]> = this.snapshot

  /** Discover current saved metadata without creating occurrences or Session references. */
  constructor() {
    if (typeof localStorage === 'undefined') return
    try {
      const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      for (const key of keys) {
        if (key === null || !key.startsWith(`${sidebarPersistence}.`)) continue
        const id = key.slice(sidebarPersistence.length + 1)
        const read = inspectSidebarLayout(id)
        if (read.status !== 'saved') continue
        // inspectSidebarLayout validated the durable group identifier and qualified records.
        const groupId = id as SidebarRightLayoutGroupId
        this.updateGroup(groupId, read.surface, undefined, false)
      }
    } catch (_storageUnavailable) { /* Live native groups still publish metadata. */ }
  }

  /**
   * Publish committed native records with their exact source and pane.
   * @param groupId - native group.
   * @param surface - committed tree, or absence.
   * @param guideSource - selected effective guide source.
   * @param live - whether a native group adoption owns occurrences.
   */
  updateGroup(groupId: SidebarRightLayoutGroupId, surface: SurfaceState | undefined, guideSource?: SessionId, live: boolean = true): void {
    this.groups.set(groupId, Object.values(surface?.layout.tabs ?? {}).flatMap((tab) => {
      const source = tab.kind === GUIDE_KIND ? guideSource ?? tab.sourceSessionId : tab.sourceSessionId
      if (source === undefined || surface === undefined) return []
      const pane = findTabPane(surface.layout, tab.id)
      return [{ ...tab, sessionId: source, sourceSessionId: source,
        groupId, live, tabId: tab.id, paneId: pane.id, active: pane.activeTabId === tab.id }]
    }))
    this.publish()
  }

  /**
   * Publish legacy Session membership without creating native occurrences.
   * @param sessionId - default-mode source.
   * @param tabs - committed records.
   */
  update(sessionId: SessionId, tabs: readonly TabRecord[]): void {
    this.groups.set(sessionId, tabs.map(tab => ({ ...tab, sessionId, tabId: tab.id })))
    this.publish()
  }

  /**
   * Remove metadata for an explicitly cleared owner.
   * @param groupId - permanently cleared group or default Session.
   */
  remove(groupId: string): void { this.groups.delete(groupId); this.publish() }

  private publish(): void {
    const next = [...this.groups.values()].flat()
    if (JSON.stringify(next) !== JSON.stringify(this.snapshot.getSnapshot())) this.snapshot.set(next)
  }
}
