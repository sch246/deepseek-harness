/** Validated current-layout snapshots; undo history belongs to the live window. */
import { z } from 'zod'
import { EMPTY_HISTORY } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SurfaceState } from './stores.ts'

/** Persistence namespace shared by scoped stores and startup discovery. */
export const sidebarPersistence = 'dsh.sidebar-right.v2'

/** First rejected v2 record for each group; excluded from current-layout discovery. */
export const invalidSidebarPersistence = 'dsh.sidebar-right.invalid.v2'

/** Released Session namespace retained for explicit or limited default-mode recovery. */
export const legacySidebarPersistence = 'dsh.sidebar-right.v1'

const paneId = z.string().regex(/^(?:pane|float)[1-9][0-9]*$/u)
const splitId = z.string().regex(/^split[1-9][0-9]*$/u)
const tabId = z.string().regex(/^(?:[^~]+~)?tab[1-9][0-9]*$/u)
const nodeId = z.union([paneId, splitId])
const rectangle = z.strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
const node = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pane'), id: paneId, host: z.enum(['dock', 'float']), tabs: z.array(tabId), activeTabId: tabId.optional(), rect: rectangle.optional() }),
  z.strictObject({ kind: z.literal('split'), id: splitId, axis: z.enum(['row', 'column']), children: z.array(nodeId).min(2), sizes: z.array(z.number().positive()).min(2) }),
])
const layout = z.strictObject({
  nodes: z.record(nodeId, node),
  tabs: z.record(tabId, z.strictObject({ id: tabId, kind: z.string().min(1), contentId: z.string().min(1), title: z.string(),
    sourceSessionId: z.string().min(1).optional(),
    navigation: z.strictObject({ address: z.string().min(1), params: z.json().optional(), revision: z.int().nonnegative() }).optional(),
    metadata: z.json().optional(), contentHistory: z.strictObject({
      entries: z.array(z.strictObject({ metadata: z.json(), sourceSessionId: z.string().min(1),
        title: z.string().optional(), resourceMissing: z.boolean().optional() })).min(1),
      cursor: z.int().nonnegative(),
    }).optional(), preview: z.boolean().optional(), pinned: z.boolean().optional(), resourceMissing: z.boolean().optional(),
    legacyTabId: z.string().regex(/^tab[1-9][0-9]*$/u).optional() })),
  rootId: nodeId, floats: z.array(paneId), activePaneId: paneId,
  expanded: z.boolean(), mode: z.enum(['push', 'fullscreen']),
})
const surface = z.strictObject({ layout, minted: z.int().nonnegative() })
const legacySurface = surface.extend({ layout: layout.extend({ tabs: z.record(tabId, z.strictObject({
  id: tabId, kind: z.string().min(1), contentId: z.string().min(1), title: z.string(),
})) }) })
const envelope = z.strictObject({ bySession: z.record(z.string(), z.unknown()) })

function validateReferences(value: z.infer<typeof surface>): void {
  const { layout, minted } = value
  const reject: () => never = () => { throw new Error('Invalid saved sidebar layout references') }
  const visited = new Set<string>()
  const usedTabs = new Set<string>()
  const pending = [{ id: layout.rootId, host: 'dock' }, ...layout.floats.map(id => ({ id, host: 'float' }))]
  for (const [id, entry] of [...Object.entries(layout.nodes), ...Object.entries(layout.tabs)]) {
    if (entry.id !== id || Number(id.slice(id.lastIndexOf('~') + 1).replace(/^[a-z]+/u, '')) > minted) reject()
  }
  for (const { id, host } of pending) {
    const entry = layout.nodes[id]
    if (visited.has(id) || entry === undefined) reject()
    visited.add(id)
    if (entry.kind === 'split') {
      if (host !== 'dock' || id !== layout.rootId || entry.axis !== 'row' || entry.children.length !== 2
        || entry.children.length !== entry.sizes.length
        || Math.abs(entry.sizes.reduce((sum, size) => sum + size, 0) - 1) > 1e-9) reject()
      pending.push(...entry.children.map(id => ({ id, host })))
    } else {
      if (entry.host !== host || (host === 'float' ? entry.rect === undefined || entry.tabs.length !== 1 : entry.rect !== undefined)) reject()
      if (entry.tabs.length === 0 ? entry.activeTabId !== undefined : !entry.tabs.includes(entry.activeTabId ?? '')) reject()
      for (const tab of entry.tabs) {
        if (usedTabs.has(tab) || layout.tabs[tab] === undefined) reject()
        usedTabs.add(tab)
      }
    }
  }
  if (visited.size !== Object.keys(layout.nodes).length || usedTabs.size !== Object.keys(layout.tabs).length
    || layout.nodes[layout.activePaneId]?.kind !== 'pane') reject()
}

/** Read outcome distinguishes absence, rejected durable data and a valid layout. */
export type SidebarLayoutRead =
  | { readonly status: 'missing' }
  | {
    readonly status: 'invalid'
    readonly error: unknown
    /** Exact rejected v2 text, absent when storage could not be read or v1 inheritance failed. */
    readonly raw?: string
  }
  | { readonly status: 'saved'; readonly surface: SurfaceState }

/**
 * Read a group snapshot without deleting or repairing invalid durable data.
 * @param groupId - exact storage owner.
 * @returns a saved surface, true absence, or an explicit invalid record.
 */
export function inspectSidebarLayout(groupId: string): SidebarLayoutRead {
  if (typeof localStorage === 'undefined') return { status: 'missing' }
  let raw: string | null = null
  try {
    raw = localStorage.getItem(`${sidebarPersistence}.${groupId}`)
    if (raw === null) return { status: 'missing' }
    if (!/^(?:session|workspace):.+$/u.test(groupId)) throw new Error('Invalid saved sidebar layout group')
    decodeURIComponent(groupId.slice(groupId.indexOf(':') + 1))
    const entry = z.strictObject({ version: z.literal(2), groupId: z.literal(groupId), surface }).parse(JSON.parse(raw))
    validateReferences(entry.surface)
    for (const tab of Object.values(entry.surface.layout.tabs)) {
      if (tab.sourceSessionId === undefined || !tab.id.startsWith(`${encodeURIComponent(groupId)}~`)) {
        throw new Error('Saved sidebar tab has an invalid source or layout group')
      }
      if (tab.contentHistory !== undefined) {
        const current = tab.contentHistory.entries[tab.contentHistory.cursor]
        if (current === undefined || current.sourceSessionId !== tab.sourceSessionId
          || JSON.stringify(current.metadata) !== JSON.stringify(tab.metadata)) throw new Error('Invalid saved sidebar content history')
      }
      if (tab.navigation !== undefined && tab.navigation.address !== tab.contentId) {
        throw new Error('Saved sidebar navigation does not name its content')
      }
    }
    return { status: 'saved', surface: { ...entry.surface, layout: entry.surface.layout as unknown as SurfaceState['layout'], history: EMPTY_HISTORY } }
  } catch (error) { return raw === null ? { status: 'invalid', error } : { status: 'invalid', error, raw } }
}

/**
 * Read one valid group, leaving invalid durable records untouched.
 * @param groupId - exact layout owner.
 * @returns saved surface, or undefined; use inspectSidebarLayout for recovery status.
 */
export function readSidebarLayout(groupId: string): SurfaceState | undefined {
  const read = inspectSidebarLayout(groupId)
  return read.status === 'saved' ? read.surface : undefined
}

/**
 * Inherit one complete v1 Session record only when its exact v2 group is absent.
 * @param sessionId - original and sole business source.
 * @param groupId - deterministic default Session group.
 * @returns recovered snapshot, absence, or explicit invalid data; original v1 bytes remain untouched.
 */
export function inheritSessionSidebarLayout(sessionId: SessionId, groupId: string): SidebarLayoutRead {
  const current = inspectSidebarLayout(groupId)
  if (current.status !== 'missing' || typeof localStorage === 'undefined') return current
  try {
    const raw = localStorage.getItem(`${legacySidebarPersistence}.${sessionId}`)
    if (raw === null) return current
    const saved = envelope.parse(JSON.parse(raw)).bySession
    if (Object.keys(saved).length !== 1 || saved[sessionId] === undefined) throw new Error('Legacy sidebar must contain exactly its owning Session')
    const parsed = legacySurface.parse(saved[sessionId])
    validateReferences(parsed)
    if (Object.keys(parsed.layout.tabs).some(id => !/^tab[1-9][0-9]*$/u.test(id))) throw new Error('Legacy sidebar contains a qualified tab id')
    const qualify = (id: string): string => `${encodeURIComponent(groupId)}~${id}`
    const nodes = Object.fromEntries(Object.entries(parsed.layout.nodes).map(([id, node]) => [id, node.kind === 'pane'
      ? { ...node, tabs: node.tabs.map(qualify), activeTabId: node.activeTabId === undefined ? undefined : qualify(node.activeTabId) }
      : node]))
    const tabs = Object.fromEntries(Object.entries(parsed.layout.tabs).map(([id, tab]) => [qualify(id), {
      id: qualify(id), kind: tab.kind, contentId: tab.contentId, title: tab.title, sourceSessionId: sessionId, legacyTabId: id,
    }]))
    return { status: 'saved', surface: { ...parsed, layout: { ...parsed.layout, nodes, tabs } as unknown as SurfaceState['layout'], history: EMPTY_HISTORY } }
  } catch (error) { return { status: 'invalid', error } }
}

/**
 * Persist one current group; predecessor namespace is never written or removed.
 * @param groupId - exact storage owner.
 * @param value - committed native surface.
 * @param rejected - rejected read to archive before replacement; an existing first archive is never overwritten.
 * @returns whether the current snapshot was saved; archive or write failures leave memory usable and can be retried.
 */
export function writeSidebarLayout(
  groupId: string, value: SurfaceState, rejected?: Extract<SidebarLayoutRead, { status: 'invalid' }>,
): boolean {
  if (typeof localStorage === 'undefined') return false
  const key = `${sidebarPersistence}.${groupId}`
  const saved = { version: 2, groupId, surface: { layout: value.layout, minted: value.minted } }
  try {
    if (rejected !== undefined) {
      const backupKey = `${invalidSidebarPersistence}.${groupId}`
      const raw = rejected.raw ?? localStorage.getItem(key)
      if (raw !== null && localStorage.getItem(backupKey) === null) localStorage.setItem(backupKey, raw)
    }
    localStorage.setItem(key, JSON.stringify(saved))
    return true
  } catch (error) {
    console.error('Sidebar layout persistence failed:', error)
    return false
  }
}

/**
 * Explicitly remove only the current group snapshot.
 * @param groupId - current group to discard; predecessor records remain available.
 */
export function clearSidebarLayout(groupId: string): void {
  if (typeof localStorage === 'undefined') return
  try { localStorage.removeItem(`${sidebarPersistence}.${groupId}`) }
  catch (_storageUnavailable) { /* Explicit discard cannot remove inaccessible storage. */ }
}
