/** In-memory destinations committed by the native group writer. */
import { getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SidebarRightTabRecord, SurfaceState } from './stores.ts'

/**
 * Compare source, resource and prepared metadata, ignoring presentation flags.
 * @param left - retained destination.
 * @param right - live record.
 * @returns whether selecting the record needs no feature preparation.
 */
export function sameDestination(left: SidebarRightTabRecord, right: SidebarRightTabRecord): boolean {
  return left.id === right.id && left.sourceSessionId === right.sourceSessionId && left.contentId === right.contentId
    && JSON.stringify(left.metadata) === JSON.stringify(right.metadata)
    && JSON.stringify(left.navigation?.params) === JSON.stringify(right.navigation?.params)
}

/**
 * Append a successful open or explicit tab selection, truncating forward destinations.
 * @param before - captured native group.
 * @param after - prepared native group.
 * @param tabId - actual committed destination.
 * @returns prepared group with its single destination cursor.
 */
export function recordNavigation(before: SurfaceState, after: SurfaceState, tabId: TabId): SurfaceState {
  const tab = after.layout.tabs[tabId]
  if (tab === undefined) return after
  const previous = before.navigationHistory
  const active = getPane(before.layout, before.layout.activePaneId).activeTabId
  const initial = active === undefined ? undefined : before.layout.tabs[active]
  const entries = previous === undefined ? initial === undefined ? [] : [initial]
    : previous.entries.slice(0, previous.cursor + 1)
  const last = entries.at(-1)
  if (last !== undefined && sameDestination(last, tab)) return after
  const next = [...entries, tab]
  return { ...after, navigationHistory: { entries: next, cursor: next.length - 1 } }
}

/**
 * Update only the current destination after a feature checkpoint.
 * @param surface - group containing the updated live record.
 * @param tab - checkpointed record.
 * @returns group retaining forward destinations and its cursor.
 */
export function checkpointNavigation(surface: SurfaceState, tab: SidebarRightTabRecord): SurfaceState {
  const history = surface.navigationHistory
  if (history?.entries[history.cursor]?.id !== tab.id) return surface
  return { ...surface, navigationHistory: { ...history,
    entries: history.entries.map((entry, index) => index === history.cursor ? tab : entry) } }
}
