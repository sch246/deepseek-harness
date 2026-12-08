/** Read-only directional placement derived from the authoritative native split tree. */
import { getNode, type DockZone, type LayoutState, type NodeId, type PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { assertNever } from '@deepseek-ai/dsh-util-values'

interface PaneRect {
  readonly id: PaneId
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * Resolve a docked neighbor by nonnegative edge gap, perpendicular center distance, then tree preorder.
 * Candidate centers must lie strictly on the requested side of the source center.
 * @param layout - committed native layout; floating panes are outside its docked tree.
 * @param paneId - source docked pane.
 * @param direction - requested side.
 * @returns nearest existing pane, or undefined for a missing/floating source or no candidate.
 */
export function adjacentPaneId(layout: LayoutState, paneId: PaneId, direction: Exclude<DockZone, 'center'>): PaneId | undefined {
  const pane = layout.nodes[paneId]
  if (pane?.kind !== 'pane' || pane.host !== 'dock') return undefined
  const rectangles: PaneRect[] = []
  const visit = (id: NodeId, x: number, y: number, width: number, height: number): void => {
    const node = getNode(layout, id)
    switch (node.kind) {
      case 'pane':
        rectangles.push({ id: node.id, x, y, width, height })
        return
      case 'split': {
        let offset = 0
        node.children.forEach((child, index) => {
          const size = node.sizes[index] as number
          if (node.axis === 'row') visit(child, x + width * offset, y, width * size, height)
          else visit(child, x, y + height * offset, width, height * size)
          offset += size
        })
        return
      }
      default: assertNever(node)
    }
  }
  visit(layout.rootId, 0, 0, 1, 1)
  const source = rectangles.find(rect => rect.id === paneId)
  if (source === undefined) return undefined
  const sourceX = source.x + source.width / 2
  const sourceY = source.y + source.height / 2
  let nearest: { id: PaneId; gap: number; perpendicular: number } | undefined
  for (const rect of rectangles) {
    if (rect.id === paneId) continue
    const centerX = rect.x + rect.width / 2
    const centerY = rect.y + rect.height / 2
    let eligible: boolean
    let gap: number
    let perpendicular: number
    switch (direction) {
      case 'right':
        eligible = centerX > sourceX
        gap = Math.max(0, rect.x - (source.x + source.width))
        perpendicular = Math.abs(centerY - sourceY)
        break
      case 'left':
        eligible = centerX < sourceX
        gap = Math.max(0, source.x - (rect.x + rect.width))
        perpendicular = Math.abs(centerY - sourceY)
        break
      case 'bottom':
        eligible = centerY > sourceY
        gap = Math.max(0, rect.y - (source.y + source.height))
        perpendicular = Math.abs(centerX - sourceX)
        break
      case 'top':
        eligible = centerY < sourceY
        gap = Math.max(0, source.y - (rect.y + rect.height))
        perpendicular = Math.abs(centerX - sourceX)
        break
      default: assertNever(direction)
    }
    if (eligible && (nearest === undefined || gap < nearest.gap
      || (gap === nearest.gap && perpendicular < nearest.perpendicular))) {
      nearest = { id: rect.id, gap, perpendicular }
    }
  }
  return nearest?.id
}
