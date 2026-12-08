/**
 * The guide tab's identity, the page-address scheme, and default page selection.
 *
 * These live in the contract because two sides need them and neither may read
 * the other: the store seeds new panes from the registry, and the guide
 * domain registers the type under the same kind.
 *
 * The docking kit treats `kind` as opaque, so these strings mean something only
 * here and in the registry. Both types go through the same two stages any other
 * type would use — the guide is not special in the machinery, only in being
 * always available.
 */
import type { SidebarRightTabRegistry } from '../tab-registry.ts'

/** One pane's initial page, resolved from the current registered guide entries. */
export interface SidebarRightSeed {
  readonly kind: string
  readonly title: string
}

/**
 * Resolve the default page from the registered entry count.
 * @param tabs - current tab registry.
 * @returns the sole automatic entry, or the guide for prepared features and zero or multiple entries.
 */
export function defaultSeed(tabs: SidebarRightTabRegistry): SidebarRightSeed {
  const [only, ...others] = tabs.guide()
  const single = only !== undefined && others.length === 0 && tabs.get(only.kind)?.prepared !== true
  const kind = single ? only.kind : GUIDE_KIND
  const definition = tabs.get(kind)
  if (definition === undefined) throw new Error(`sidebarRight: default tab kind "${kind}" is not registered`)
  return { kind, title: definition.title(pageAddress(kind)) }
}

/**
 * Resolve the guide retained by an emptied visible root.
 * @param tabs - current tab registry containing the native guide.
 * @returns the guide kind and localized title.
 */
export function guideSeed(tabs: SidebarRightTabRegistry): SidebarRightSeed {
  const definition = tabs.get(GUIDE_KIND)
  if (definition === undefined) throw new Error('sidebarRight: guide tab kind is not registered')
  return { kind: GUIDE_KIND, title: definition.title(pageAddress(GUIDE_KIND)) }
}

/** The guide tab's kind. */
export const GUIDE_KIND = 'guide'

/**
 * The address a page tab is recorded under: `sidebar://<kind>`. The scheme is
 * this package's bookkeeping for `openTab`, spelled here and nowhere else; a
 * caller names the kind and never sees or composes the address.
 * @param kind - the page type's kind.
 * @returns the page's address.
 */
export function pageAddress(kind: string): string {
  return `sidebar://${kind}`
}
