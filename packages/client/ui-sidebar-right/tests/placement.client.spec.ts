/** Directional pane selection uses normalized native split proportions. */
import { expect, it } from 'vitest'
import type { LayoutNode, LayoutState, NodeId, PaneId, SplitAxis, SplitId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { adjacentPaneId } from '../src/client/placement.ts'

type Tree = string | { axis: SplitAxis; sizes: number[]; children: Tree[] }
const paneId = (name: string) => name as PaneId

function layout(tree: Tree, floats: string[] = []): LayoutState {
  const nodes: Record<NodeId, LayoutNode> = {}
  let minted = 0
  const visit = (branch: Tree): NodeId => {
    if (typeof branch === 'string') {
      const id = paneId(branch)
      nodes[id] = { kind: 'pane', id, host: 'dock', tabs: [], activeTabId: undefined, rect: undefined }
      return id
    }
    const id = `split-${++minted}` as SplitId
    const children = branch.children.map(visit)
    nodes[id] = { kind: 'split', id, axis: branch.axis, sizes: branch.sizes, children }
    return id
  }
  const rootId = visit(tree)
  for (const name of floats) {
    const id = paneId(name)
    nodes[id] = { kind: 'pane', id, host: 'float', tabs: [], activeTabId: undefined,
      rect: { x: 100, y: 100, width: 300, height: 200 } }
  }
  return { nodes, rootId, tabs: {}, activePaneId: paneId('source'), floats: floats.map(paneId), expanded: true, mode: 'push' }
}

it('resolves all four directions through nested splits with unequal sizes', () => {
  const column = (children: string[]): Tree => ({ axis: 'column', sizes: [0.25, 0.5, 0.25], children })
  const state = layout({ axis: 'row', sizes: [0.2, 0.5, 0.3], children: [
    column(['left-top', 'left', 'left-bottom']), column(['top', 'source', 'bottom']),
    column(['right-top', 'right', 'right-bottom']),
  ] })
  for (const direction of ['left', 'right', 'top', 'bottom'] as const) {
    expect(adjacentPaneId(state, paneId('source'), direction)).toBe(direction)
  }
})

it('ranks edge gap before perpendicular alignment and excludes equal-axis centers', () => {
  const state = layout({ axis: 'row', sizes: [0.25, 0.25, 0.5], children: [
    { axis: 'column', sizes: [0.1, 0.9], children: ['source', 'same-x'] }, 'near',
    { axis: 'column', sizes: [0.1, 0.9], children: ['aligned-far', 'far-bottom'] },
  ] })
  expect(adjacentPaneId(state, paneId('source'), 'right')).toBe('near')
  expect(adjacentPaneId(state, paneId('source'), 'left')).toBeUndefined()
  expect(adjacentPaneId(state, paneId('source'), 'top')).toBeUndefined()
})

it('ranks perpendicular center distance before tree preorder', () => {
  const state = layout({ axis: 'row', sizes: [0.5, 0.5], children: ['source',
    { axis: 'column', sizes: [0.1, 0.7, 0.2], children: ['first', 'closest', 'last'] },
  ] })
  expect(adjacentPaneId(state, paneId('source'), 'right')).toBe('closest')
})

it('uses tree preorder for equal distances regardless of node record order', () => {
  const state = layout({ axis: 'row', sizes: [0.5, 0.5], children: ['source',
    { axis: 'column', sizes: [0.5, 0.5], children: ['first', 'second'] },
  ] })
  const reversed = { ...state, nodes: Object.fromEntries(Object.entries(state.nodes).reverse()) }
  expect(adjacentPaneId(reversed, paneId('source'), 'right')).toBe('first')
})

it('admits centers on the requested side when rectangles overlap along that axis', () => {
  const state = layout({ axis: 'column', sizes: [0.5, 0.5], children: [
    { axis: 'row', sizes: [0.5, 0.5], children: ['source', 'right'] }, 'overlap',
  ] })
  expect(adjacentPaneId(state, paneId('right'), 'left')).toBe('source')
  expect(adjacentPaneId(state, paneId('source'), 'right')).toBe('right')
  expect(adjacentPaneId(state, paneId('overlap'), 'left')).toBe('source')
  expect(adjacentPaneId(state, paneId('overlap'), 'right')).toBe('right')
})

it('leaves the layout unchanged and excludes floats, missing panes and absent neighbors', () => {
  const state = layout('source', ['floating'])
  const before = structuredClone(state)
  expect(adjacentPaneId(state, paneId('source'), 'right')).toBeUndefined()
  expect(adjacentPaneId(state, paneId('floating'), 'left')).toBeUndefined()
  expect(adjacentPaneId(state, paneId('missing'), 'bottom')).toBeUndefined()
  expect(state).toEqual(before)
})
