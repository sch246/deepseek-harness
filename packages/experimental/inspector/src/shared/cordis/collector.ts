/** Shared Host/Client projection from live Cordis objects to a bounded semantic tree. */

import type { Context, Fiber, RuntimeContextNode } from '@deepseek-ai/cordis'
import { jsonByteLength, type InspectorJsonValue } from '../json.ts'
import {
  CORDIS_TREE_SCHEMA_VERSION,
  type CordisContextTreeNode,
  type CordisFiberTreeNode,
  type CordisTreeSnapshot,
} from './snapshot.ts'
import type { InspectorObjectHandle } from './ids.ts'
import { RealmObjectRegistry } from './object-registry.ts'

/** Bounds applied before one snapshot enters a source frame. */
export interface CordisTreeLimits {
  readonly maxNodes: number
  readonly maxBytes: number
}

interface MutableContextNode extends Omit<CordisContextTreeNode, 'children'> {
  readonly children: MutableTreeNode[]
}

interface MutableFiberNode extends Omit<CordisFiberTreeNode, 'children'> {
  readonly children: [MutableContextNode]
}

type MutableTreeNode = MutableContextNode | MutableFiberNode

/** Realm-local collector retaining Contexts without Cordis service-call shadow wrappers. */
export class CordisTreeCollector {
  /** Live-object table replaced atomically with each emitted snapshot. */
  readonly objects = new RealmObjectRegistry()
  private revision = 0

  constructor(private readonly root: Context, private readonly limits: CordisTreeLimits) {}

  /**
   * Capture the current reachable Context/Fiber tree.
   * @returns A detached JSON snapshot whose retained objects replace the prior generation atomically.
   */
  snapshot(): CordisTreeSnapshot {
    const collected = this.root.kernel.inspectRuntimeTree()
    const tree = collected.root
    const objects = this.objects.begin()
    let nodeCount = 0
    let truncated = collected.truncated

    const contextNode = (info: RuntimeContextNode): MutableContextNode | undefined => {
      if (nodeCount >= this.limits.maxNodes) {
        truncated = true
        return undefined
      }
      nodeCount++
      const node: MutableContextNode = {
        kind: 'context',
        objectHandle: objects.retain(info.context).handle,
        children: [],
      }
      for (const child of info.children) {
        if (child.fiber !== undefined && child.ownsFiber) {
          const projected = fiberNode(child.fiber, child)
          if (projected !== undefined) node.children.push(projected)
        } else {
          const projected = contextNode(child)
          if (projected !== undefined) node.children.push(projected)
        }
      }
      return node
    }
    const fiberNode = (fiber: Fiber, owned: RuntimeContextNode): MutableFiberNode | undefined => {
      if (fiber.uid === null) return undefined
      if (nodeCount + 2 > this.limits.maxNodes) {
        truncated = true
        return undefined
      }
      nodeCount++
      const context = contextNode(owned) as MutableContextNode
      return {
        kind: 'fiber',
        objectHandle: objects.retain(fiber).handle,
        uid: fiber.uid,
        children: [context],
      }
    }

    const root = contextNode(tree)
    if (root === undefined) throw new Error('inspector: maxNodes cannot retain the root Context')
    let snapshot: CordisTreeSnapshot = {
      schemaVersion: CORDIS_TREE_SCHEMA_VERSION,
      revision: ++this.revision,
      objectRegistryId: this.objects.id,
      root,
      truncated,
    }
    while (jsonByteLength(snapshot as unknown as InspectorJsonValue) > this.limits.maxBytes) {
      const removed = pruneLast(root)
      if (removed.length === 0) break
      for (const handle of removed) objects.release(handle)
      snapshot = { ...snapshot, truncated: true }
    }
    if (jsonByteLength(snapshot as unknown as InspectorJsonValue) > this.limits.maxBytes) {
      throw new Error('inspector: Cordis root exceeds the source-frame byte limit')
    }
    objects.commit()
    return snapshot
  }

  /** Release the realm-global resolver and every retained object. */
  close(): void {
    this.objects.close()
  }
}

function pruneLast(context: MutableContextNode): InspectorObjectHandle[] {
  const child = context.children.at(-1)
  if (child === undefined) return []
  if (child.kind === 'context') {
    const nested = pruneLast(child)
    if (nested.length > 0) return nested
    context.children.pop()
    return [child.objectHandle]
  }
  const owned = child.children[0]
  const nested = pruneLast(owned)
  if (nested.length > 0) return nested
  context.children.pop()
  return [child.objectHandle, owned.objectHandle]
}
