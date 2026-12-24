/**
 * Order-independent Factor Projection & Impact Preview Engine.
 *
 * Aligns with `/root/factor-runtime` (`FactorSet`, `resolve()`, `projectImpact()`):
 * - Canonical sorting of factors, demands, providers, claims, edges, and decisions
 *   guarantees strictly order-independent, byte-for-byte deterministic results.
 * - Multi-provider capability conflicts are NEVER silently overwritten; they
 *   surface in `conflicts` for explicit user arbitration via `decisions`.
 * - Honestly contrasts `current-cordis` (all hard deps are `generation`-captured
 *   and cascade upstream) vs `target-slot` (L2 operation-captured services
 *   activate cut gates `cutGate: true` to keep consumers alive).
 */

import {
  DISCOVERY_SCOPES,
  EDGE_LAYERS,
  EVIDENCE_SOURCES,
  SIMULATION_MODES,
  TARGET_SLOT_L2_OPERATION_SERVICES,
  compareText,
  uniqueSorted,
} from './constants.js'

function decisionCanonicalKey(decision) {
  if (!decision || typeof decision !== 'object') return '""'
  switch (decision.kind) {
    case 'select-definition':
      return JSON.stringify([decision.kind, decision.factorId || '', decision.definitionId || ''])
    case 'bind':
      return JSON.stringify([
        decision.kind,
        decision.consumerId || '',
        decision.capability || '',
        decision.providerId || '',
      ])
    case 'allocate':
      return JSON.stringify([decision.kind, decision.resource || '', decision.factorId || ''])
    default:
      return JSON.stringify(decision)
  }
}

function conflictCanonicalKey(conflict) {
  return JSON.stringify([
    conflict.kind,
    conflict.subject,
    conflict.factors,
    conflict.needs,
  ])
}

function compareDemand(a, b) {
  return compareText(a.capability, b.capability) || compareText(a.capture, b.capture)
}

function demandsByCapability(demands) {
  const result = new Map()
  for (const demand of [...(demands || [])].sort(compareDemand)) {
    const list = result.get(demand.capability) || []
    list.push(demand)
    result.set(demand.capability, list)
  }
  return result
}

/**
 * Deterministic, strictly order-independent FactorSet resolver.
 * Mirrors `/root/factor-runtime/packages/resolver/src/index.ts`.
 */
export function resolveFactorSet(input) {
  const rawFactors = Array.isArray(input?.factors) ? input.factors : []
  const rawDecisions = Array.isArray(input?.decisions) ? input.decisions : []

  const decisions = [...rawDecisions].sort((a, b) =>
    compareText(decisionCanonicalKey(a), decisionCanonicalKey(b)),
  )

  const byFactor = new Map()
  for (const def of rawFactors) {
    if (!def || typeof def.factorId !== 'string') continue
    const list = byFactor.get(def.factorId) || []
    list.push({
      factorId: def.factorId,
      definitionId: String(def.definitionId ?? def.factorId),
      provides: uniqueSorted(def.provides || []),
      requires: [...(def.requires || [])]
        .map((d) => ({
          capability: String(d.capability),
          capture: d.capture === 'operation' ? 'operation' : 'generation',
        }))
        .sort(compareDemand),
      conflictsWith: uniqueSorted(def.conflictsWith || []),
      claims: uniqueSorted(def.claims || []),
    })
    byFactor.set(def.factorId, list)
  }

  const conflicts = []
  const selected = []

  for (const [factorId, rawDefs] of [...byFactor.entries()].sort(([a], [b]) =>
    compareText(a, b),
  )) {
    const definitions = rawDefs
      .slice()
      .sort((a, b) => compareText(a.definitionId, b.definitionId))

    const choices = uniqueSorted(
      decisions
        .filter(
          (d) =>
            d.kind === 'select-definition' &&
            d.factorId === factorId &&
            definitions.some((def) => def.definitionId === d.definitionId),
        )
        .map((d) => d.definitionId),
    )

    if (definitions.length === 1) {
      if (choices.length > 0 && choices[0] !== definitions[0].definitionId) {
        conflicts.push({
          kind: 'duplicate-definition',
          subject: factorId,
          factors: [definitions[0].definitionId],
          needs: `select-definition:${factorId}`,
        })
      } else {
        selected.push(definitions[0])
      }
    } else if (choices.length === 1) {
      selected.push(definitions.find((def) => def.definitionId === choices[0]))
    } else if (choices.length > 1) {
      conflicts.push({
        kind: 'conflicting-decision',
        subject: factorId,
        factors: choices,
        needs: `select-definition:${factorId}`,
      })
    } else {
      conflicts.push({
        kind: 'duplicate-definition',
        subject: factorId,
        factors: uniqueSorted(definitions.map((d) => d.definitionId)),
        needs: `select-definition:${factorId}`,
      })
    }
  }

  const selectedById = new Map(selected.map((d) => [d.factorId, d]))

  // Hard conflicts
  const hardConflictPairs = new Set()
  for (const def of selected) {
    for (const other of def.conflictsWith) {
      if (!selectedById.has(other)) continue
      const pair = uniqueSorted([def.factorId, other])
      const key = JSON.stringify(pair)
      if (hardConflictPairs.has(key)) continue
      hardConflictPairs.add(key)
      conflicts.push({
        kind: 'hard-conflict',
        subject: pair.join(':'),
        factors: pair,
        needs: 'remove-or-replace-factor',
      })
    }
  }

  // Providers map
  const providers = new Map()
  for (const def of selected) {
    for (const cap of def.provides) {
      const list = providers.get(cap) || []
      list.push(def.factorId)
      providers.set(cap, list)
    }
  }

  // Bindings
  const bindings = []
  for (const def of selected) {
    for (const [capability, demands] of demandsByCapability(def.requires)) {
      if (demands.length > 1) {
        conflicts.push({
          kind: 'duplicate-demand',
          subject: `${def.factorId}:${capability}`,
          factors: [def.factorId],
          needs: `one-demand:${def.factorId}:${capability}`,
        })
        continue
      }
      const demand = demands[0]
      const candidates = uniqueSorted(providers.get(capability) || [])
      const choices = uniqueSorted(
        decisions
          .filter(
            (d) =>
              d.kind === 'bind' &&
              d.consumerId === def.factorId &&
              d.capability === capability &&
              candidates.includes(d.providerId),
          )
          .map((d) => d.providerId),
      )

      if (candidates.length === 0) {
        conflicts.push({
          kind: 'missing-requirement',
          subject: `${def.factorId}:${capability}`,
          factors: [def.factorId],
          needs: `provider:${capability}`,
        })
      } else if (candidates.length === 1 && (choices.length === 0 || choices[0] === candidates[0])) {
        bindings.push({
          consumerId: def.factorId,
          capability,
          capture: demand.capture,
          providerId: candidates[0],
        })
      } else if (choices.length === 1) {
        bindings.push({
          consumerId: def.factorId,
          capability,
          capture: demand.capture,
          providerId: choices[0],
        })
      } else if (choices.length > 1) {
        conflicts.push({
          kind: 'conflicting-decision',
          subject: `${def.factorId}:${capability}`,
          factors: choices,
          needs: `bind:${def.factorId}:${capability}`,
        })
      } else {
        conflicts.push({
          kind: 'ambiguous-binding',
          subject: `${def.factorId}:${capability}`,
          factors: candidates,
          needs: `bind:${def.factorId}:${capability}`,
        })
      }
    }
  }

  // Exclusive claims
  const claims = new Map()
  for (const def of selected) {
    for (const res of def.claims) {
      const list = claims.get(res) || []
      list.push(def.factorId)
      claims.set(res, list)
    }
  }
  const allocations = []
  for (const [resource, rawCandidates] of [...claims.entries()].sort(([a], [b]) =>
    compareText(a, b),
  )) {
    const candidates = uniqueSorted(rawCandidates)
    const choices = uniqueSorted(
      decisions
        .filter(
          (d) =>
            d.kind === 'allocate' &&
            d.resource === resource &&
            candidates.includes(d.factorId),
        )
        .map((d) => d.factorId),
    )

    if (candidates.length === 1 && (choices.length === 0 || choices[0] === candidates[0])) {
      allocations.push({ resource, factorId: candidates[0] })
    } else if (choices.length === 1) {
      allocations.push({ resource, factorId: choices[0] })
    } else if (choices.length > 1) {
      conflicts.push({
        kind: 'conflicting-decision',
        subject: resource,
        factors: choices,
        needs: `allocate:${resource}`,
      })
    } else {
      conflicts.push({
        kind: 'exclusive-claim',
        subject: resource,
        factors: candidates,
        needs: `allocate:${resource}`,
      })
    }
  }

  const canonicalWorld = {
    definitions: selected
      .map(({ factorId, definitionId }) => ({ factorId, definitionId }))
      .sort((a, b) => compareText(a.factorId, b.factorId)),
    bindings: bindings.sort(
      (a, b) =>
        compareText(a.consumerId, b.consumerId) ||
        compareText(a.capability, b.capability) ||
        compareText(a.capture, b.capture) ||
        compareText(a.providerId, b.providerId),
    ),
    allocations: allocations.sort(
      (a, b) => compareText(a.resource, b.resource) || compareText(a.factorId, b.factorId),
    ),
  }

  const canonicalConflicts = conflicts.sort((a, b) =>
    compareText(conflictCanonicalKey(a), conflictCanonicalKey(b)),
  )

  if (canonicalConflicts.length > 0) {
    return {
      kind: 'conflict',
      conflicts: canonicalConflicts,
      partialWorld: canonicalWorld,
    }
  }

  return {
    kind: 'world',
    world: canonicalWorld,
    conflicts: [],
  }
}

export function normalizeResolution(resolution) {
  return JSON.stringify(resolution)
}

/**
 * Project a canonicalized graph into an unordered `FactorSet`.
 * Capabilities are namespaced by `scope` (`host::tools`, `browser::client:@deepseek-ai/...`)
 * so `host` and `browser` discovery scopes never bleed into each other.
 */
export function buildFactorSetFromGraph(
  graph,
  {
    scope = DISCOVERY_SCOPES.ALL,
    simulationMode = SIMULATION_MODES.CURRENT_CORDIS,
    decisions = [],
    liveSlotServices = null,
  } = {},
) {
  const liveSlotSet =
    liveSlotServices && typeof liveSlotServices[Symbol.iterator] === 'function'
      ? new Set(liveSlotServices)
      : null
  const nodes = [...(graph?.nodes || [])]
    .filter((n) => scope === DISCOVERY_SCOPES.ALL || n.scope === scope)
    .filter((n) => n.active !== false)
    .sort((a, b) => compareText(a.id, b.id))

  const activeNodeIds = new Set(nodes.map((n) => n.id))
  const edges = [...(graph?.edges || [])]
    .filter((e) => scope === DISCOVERY_SCOPES.ALL || e.scope === scope)
    .filter((e) => activeNodeIds.has(e.from))

  const demandsByNode = new Map()
  for (const edge of edges) {
    if (edge.layer !== EDGE_LAYERS.HARD_SERVICE && edge.layer !== EDGE_LAYERS.CLIENT_MODULE) {
      continue
    }
    const cap = `${edge.scope}::${edge.capability}`
    const isL2CutEligible =
      edge.layer === EDGE_LAYERS.HARD_SERVICE &&
      (edge.l2CutEligible || TARGET_SLOT_L2_OPERATION_SERVICES.has(edge.capability))
    const isLiveSlotCut =
      edge.layer === EDGE_LAYERS.HARD_SERVICE &&
      liveSlotSet !== null &&
      liveSlotSet.has(edge.capability)
    const capture =
      (simulationMode === SIMULATION_MODES.TARGET_SLOT && isL2CutEligible) ||
      (simulationMode !== SIMULATION_MODES.TARGET_SLOT && isLiveSlotCut)
        ? 'operation'
        : 'generation'

    if (!demandsByNode.has(edge.from)) demandsByNode.set(edge.from, new Map())
    const perCap = demandsByNode.get(edge.from)
    // Deduplicate multi-provider edges for the same consumer+capability into one Demand
    if (!perCap.has(cap)) {
      perCap.set(cap, { capability: cap, capture })
    }
  }

  const factors = nodes.map((node) => {
    const provides = []
    for (const svc of node.provides || []) {
      provides.push(`${node.scope}::${svc}`)
    }
    if (node.scope === DISCOVERY_SCOPES.BROWSER) {
      provides.push(`${DISCOVERY_SCOPES.BROWSER}::client:${node.packageName}`)
    }
    const reqMap = demandsByNode.get(node.id)
    const requires = reqMap ? [...reqMap.values()].sort(compareDemand) : []

    return {
      factorId: node.id,
      definitionId: `${node.id}@${node.version || 'local'}`,
      provides: uniqueSorted(provides),
      requires,
      conflictsWith: [],
      claims: [],
    }
  })

  return {
    factors: factors.sort((a, b) => compareText(a.factorId, b.factorId)),
    decisions: [...(decisions || [])].sort((a, b) =>
      compareText(decisionCanonicalKey(a), decisionCanonicalKey(b)),
    ),
  }
}

function resolveTargetNodeIds(rawChangedIds, nodes, scope) {
  const inputs = uniqueSorted(
    (Array.isArray(rawChangedIds) ? rawChangedIds : [rawChangedIds])
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim()),
  )
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const byPkg = new Map()
  for (const n of nodes) {
    const list = byPkg.get(n.packageName) || []
    list.push(n.id)
    byPkg.set(n.packageName, list)
  }

  const matched = []
  const unmatched = []
  for (const target of inputs) {
    if (byId.has(target)) {
      matched.push(target)
      continue
    }
    const pkgMatches = (byPkg.get(target) || []).filter((id) => {
      if (scope === DISCOVERY_SCOPES.ALL) return true
      return byId.get(id)?.scope === scope
    })
    if (pkgMatches.length > 0) {
      matched.push(...pkgMatches)
    } else {
      unmatched.push(target)
    }
  }

  return {
    matched: uniqueSorted(matched),
    unmatched: uniqueSorted(unmatched),
  }
}

/**
 * Evaluate a single simulation mode (`current-cordis` or `target-slot`)
 * deterministically from canonicalized graph inputs.
 */
function runSingleModeProjection(
  graph,
  changedIds,
  { simulationMode, decisions, scope, liveSlotServices = null },
) {
  const liveSlotSet =
    liveSlotServices && typeof liveSlotServices[Symbol.iterator] === 'function'
      ? new Set(liveSlotServices)
      : null
  const useLiveSlots =
    simulationMode !== SIMULATION_MODES.TARGET_SLOT && liveSlotSet !== null && liveSlotSet.size > 0
  const nodes = [...(graph?.nodes || [])]
    .filter((n) => scope === DISCOVERY_SCOPES.ALL || n.scope === scope)
    .sort((a, b) => compareText(a.id, b.id))

  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const nodeIdsInScope = new Set(nodes.map((n) => n.id))

  const edges = [...(graph?.edges || [])]
    .filter((e) => scope === DISCOVERY_SCOPES.ALL || e.scope === scope)
    .filter((e) => nodeIdsInScope.has(e.from))
    .sort(
      (a, b) =>
        compareText(a.scope, b.scope) ||
        compareText(a.layer, b.layer) ||
        compareText(a.from, b.from) ||
        compareText(a.to, b.to) ||
        compareText(a.capability, b.capability),
    )

  // 1. Resolve FactorSet to detect conflicts & honor explicit bind decisions
  const factorSet = buildFactorSetFromGraph(
    { nodes, edges },
    { scope, simulationMode, decisions, liveSlotServices: useLiveSlots ? liveSlotSet : null },
  )
  const resolution = resolveFactorSet(factorSet)

  // Build effective binding map (respecting explicit user `bind` decisions)
  const effectiveBindings =
    resolution.kind === 'world'
      ? resolution.world.bindings
      : (resolution.partialWorld?.bindings || [])
  const boundProviderByConsumerCap = new Map(
    effectiveBindings.map((b) => [`${b.consumerId}|${b.capability}`, b.providerId]),
  )

  // Map reverse edges: providerId -> edges where `edge.to === providerId`
  const reverseByProvider = new Map()
  for (const edge of edges) {
    if (edge.unresolved || !nodeIdsInScope.has(edge.to)) continue
    // If an explicit decision selected a different provider for this hard binding, honor it!
    if (edge.layer === EDGE_LAYERS.HARD_SERVICE || edge.layer === EDGE_LAYERS.CLIENT_MODULE) {
      const bound = boundProviderByConsumerCap.get(`${edge.from}|${edge.scope}::${edge.capability}`)
      if (bound && bound !== edge.to) continue
    }
    const list = reverseByProvider.get(edge.to) || []
    list.push(edge)
    reverseByProvider.set(edge.to, list)
  }

  const { matched: directChangedIds, unmatched: unmatchedTargets } = resolveTargetNodeIds(
    changedIds,
    nodes,
    scope,
  )

  const changedSet = new Set(directChangedIds)
  const cascadeRestartSet = new Set()
  const clientReloadSet = new Set()
  const cutoverProtectedSet = new Set()
  const softReboundSet = new Set()
  const advisoryHintSet = new Set()

  const depthByNode = new Map()
  const parentByNode = new Map()
  const impactedEdgesMap = new Map()
  const cutGates = []

  const recordImpactedEdge = (edge, effect, capture, cutGate = false, cutGateEvidence = null) => {
    const key = JSON.stringify([edge.id, effect, cutGate ? 1 : 0])
    if (impactedEdgesMap.has(key)) return
    impactedEdgesMap.set(key, {
      id: edge.id,
      scope: edge.scope,
      layer: edge.layer,
      from: edge.from,
      to: edge.to,
      capability: edge.capability,
      effect,
      capture,
      cutGate,
      dashed:
        edge.layer === EDGE_LAYERS.SOFT_PROBE || edge.layer === EDGE_LAYERS.EVENT_COUPLING,
      evidenceSource: cutGate
        ? cutGateEvidence || EVIDENCE_SOURCES.HEURISTIC_POLICY
        : edge.evidenceSource || EVIDENCE_SOURCES.EXACT_STATIC,
    })
  }

  // BFS propagation over restarting/reloading nodes (strictly sorted queue for determinism)
  const queue = [...directChangedIds].sort(compareText)
  for (const id of queue) {
    depthByNode.set(id, 0)
  }
  const expanded = new Set(queue)

  while (queue.length > 0) {
    const currentId = queue.shift()
    const currentDepth = depthByNode.get(currentId) ?? 0
    const incoming = reverseByProvider.get(currentId) || []

    for (const edge of incoming) {
      const consumerId = edge.from
      if (changedSet.has(consumerId)) {
        recordImpactedEdge(edge, 'internal-changed-edge', 'generation', false)
        continue
      }

      if (edge.layer === EDGE_LAYERS.HARD_SERVICE) {
        const isL2CutEligible =
          edge.l2CutEligible || TARGET_SLOT_L2_OPERATION_SERVICES.has(edge.capability)
        const isLiveCut = useLiveSlots && liveSlotSet.has(edge.capability)
        const cutGateActive =
          isLiveCut || (simulationMode === SIMULATION_MODES.TARGET_SLOT && isL2CutEligible)

        if (cutGateActive) {
          const gateEvidence = isLiveCut
            ? EVIDENCE_SOURCES.RUNTIME_OBSERVED
            : EVIDENCE_SOURCES.HEURISTIC_POLICY
          recordImpactedEdge(edge, 'cut-gate-stopped', 'operation', true, gateEvidence)
          cutGates.push({
            providerId: currentId,
            consumerId,
            capability: edge.capability,
            scope: edge.scope,
            liveSlot: isLiveCut,
            reason: isLiveCut
              ? `Live Activation Slot "${edge.capability}" protects consumer via operation-captured cutover`
              : `L2 service "${edge.capability}" uses operation-captured Activation Slot cutover`,
            evidenceSource: gateEvidence,
          })
          if (!cascadeRestartSet.has(consumerId)) {
            cutoverProtectedSet.add(consumerId)
            if (!depthByNode.has(consumerId)) {
              depthByNode.set(consumerId, currentDepth + 1)
              parentByNode.set(consumerId, currentId)
            }
          }
        } else {
          recordImpactedEdge(edge, 'cascade-propagate', 'generation', false)
          cutoverProtectedSet.delete(consumerId)
          softReboundSet.delete(consumerId)
          cascadeRestartSet.add(consumerId)
          if (!expanded.has(consumerId)) {
            expanded.add(consumerId)
            depthByNode.set(consumerId, currentDepth + 1)
            parentByNode.set(consumerId, currentId)
            queue.push(consumerId)
            queue.sort(compareText)
          }
        }
        continue
      }

      if (edge.layer === EDGE_LAYERS.CLIENT_MODULE) {
        recordImpactedEdge(edge, 'client-cascade', 'generation', false)
        clientReloadSet.add(consumerId)
        if (!expanded.has(consumerId)) {
          expanded.add(consumerId)
          depthByNode.set(consumerId, currentDepth + 1)
          parentByNode.set(consumerId, currentId)
          queue.push(consumerId)
          queue.sort(compareText)
        }
        continue
      }

      if (edge.layer === EDGE_LAYERS.SOFT_CONDITIONAL) {
        recordImpactedEdge(edge, 'soft-rebind-only', 'operation', false)
        if (!cascadeRestartSet.has(consumerId) && !clientReloadSet.has(consumerId)) {
          softReboundSet.add(consumerId)
          if (!depthByNode.has(consumerId)) {
            depthByNode.set(consumerId, currentDepth + 1)
            parentByNode.set(consumerId, currentId)
          }
        }
        continue
      }

      if (edge.layer === EDGE_LAYERS.SOFT_PROBE || edge.layer === EDGE_LAYERS.EVENT_COUPLING) {
        recordImpactedEdge(edge, 'advisory-hint', 'none', false)
        if (
          !cascadeRestartSet.has(consumerId) &&
          !clientReloadSet.has(consumerId) &&
          !cutoverProtectedSet.has(consumerId) &&
          !softReboundSet.has(consumerId)
        ) {
          advisoryHintSet.add(consumerId)
          if (!depthByNode.has(consumerId)) {
            depthByNode.set(consumerId, currentDepth + 1)
            parentByNode.set(consumerId, currentId)
          }
        }
      }
    }
  }

  // Classify every node in scope
  const restartClosureIds = uniqueSorted([...changedSet, ...cascadeRestartSet, ...clientReloadSet])
  const restartClosureSet = new Set(restartClosureIds)

  // Clean overlap sets so every node in scope belongs to at most ONE bucket:
  // restart closure > cutover-protected > soft-rebound > advisory-hint > folded-stable
  for (const id of restartClosureIds) {
    cutoverProtectedSet.delete(id)
    softReboundSet.delete(id)
    advisoryHintSet.delete(id)
  }
  for (const id of cutoverProtectedSet) {
    softReboundSet.delete(id)
    advisoryHintSet.delete(id)
  }
  for (const id of softReboundSet) {
    advisoryHintSet.delete(id)
  }

  const shellRebootTriggers = restartClosureIds
    .map((id) => nodeById.get(id))
    .filter((n) => Boolean(n?.shellRebootReason))
    .map((n) => ({
      id: n.id,
      packageName: n.packageName,
      scope: n.scope,
      reason: n.shellRebootReason.reason,
      rule: n.shellRebootReason.rule,
      evidenceSource: n.shellRebootReason.evidenceSource,
    }))
    .sort((a, b) => compareText(a.id, b.id))

  let executionMode = 'cordis-cascade-reload'
  let executionReason = 'In-process Cordis reload of changed plugins and generation-captured consumers'
  if (shellRebootTriggers.length > 0) {
    executionMode = 'shell-reboot-233'
    executionReason = `Impact closure includes shell/boot substrate (${shellRebootTriggers.map((t) => t.packageName).join(', ')}); requires exit 233 shell reboot + Bot-style conversation continuation fallback`
  } else if (
    (useLiveSlots || simulationMode === SIMULATION_MODES.TARGET_SLOT) &&
    cutoverProtectedSet.size > 0
  ) {
    executionMode = useLiveSlots ? 'slot-cutover' : 'slot-cutover-eligible'
    executionReason = useLiveSlots
      ? `Live Activation Slot cutover protects ${cutoverProtectedSet.size} upstream consumer(s) behind ${cutGates.length} active slot gate(s)`
      : `Target Activation Slot cutover protects ${cutoverProtectedSet.size} upstream consumer(s) behind ${cutGates.length} L2 cut gate(s)`
  } else if (directChangedIds.length === 0) {
    executionMode = 'no-op'
    executionReason = 'No matching nodes selected for preview'
  }

  const buildAffectedNodeRecord = (id, role, action) => {
    const n = nodeById.get(id)
    return {
      id,
      packageName: n?.packageName || id,
      scope: n?.scope || DISCOVERY_SCOPES.HOST,
      role,
      action,
      depth: depthByNode.get(id) ?? 0,
      triggeredBy: parentByNode.get(id) || null,
      dualFace: Boolean(n?.dualFace),
      provides: n?.provides || [],
      shellRebootReason: n?.shellRebootReason || null,
      penetrationCounts: n?.penetrationCounts || { blocker: 0, warn: 0, idiom: 0, total: 0 },
      blockingHandleCount: n?.blockingHandles?.length || 0,
      evidenceSource:
        role === 'cutover-protected'
          ? useLiveSlots
            ? EVIDENCE_SOURCES.RUNTIME_OBSERVED
            : EVIDENCE_SOURCES.HEURISTIC_POLICY
          : n?.evidenceSource || EVIDENCE_SOURCES.EXACT_STATIC,
    }
  }

  const affectedNodes = [
    ...directChangedIds.map((id) =>
      buildAffectedNodeRecord(
        id,
        'changed',
        nodeById.get(id)?.shellRebootReason ? 'shell-reboot' : 'reload',
      ),
    ),
    ...uniqueSorted(cascadeRestartSet).map((id) =>
      buildAffectedNodeRecord(
        id,
        'cascade-restart',
        nodeById.get(id)?.shellRebootReason ? 'shell-reboot' : 'restart',
      ),
    ),
    ...uniqueSorted(clientReloadSet).map((id) =>
      buildAffectedNodeRecord(id, 'client-reload', 'reload-client'),
    ),
    ...uniqueSorted(cutoverProtectedSet).map((id) =>
      buildAffectedNodeRecord(id, 'cutover-protected', 'preserve-slot-cutover'),
    ),
    ...uniqueSorted(softReboundSet).map((id) =>
      buildAffectedNodeRecord(id, 'soft-rebound', 'rebind-soft'),
    ),
  ].sort((a, b) => (a.depth - b.depth) || compareText(a.role, b.role) || compareText(a.id, b.id))

  const advisoryHints = uniqueSorted(advisoryHintSet).map((id) =>
    buildAffectedNodeRecord(id, 'advisory-hint', 'hint-only'),
  )

  const visibleInSubgraph = new Set([
    ...affectedNodes.map((n) => n.id),
    ...advisoryHints.map((n) => n.id),
  ])

  const stableNodes = nodes.filter((n) => !visibleInSubgraph.has(n.id))
  const foldedStableRoot = {
    id: 'folded-stable-root',
    label: 'Stable Unaffected Plugins',
    foldedByDefault: true,
    count: stableNodes.length,
    byScope: {
      host: stableNodes.filter((n) => n.scope === DISCOVERY_SCOPES.HOST).length,
      browser: stableNodes.filter((n) => n.scope === DISCOVERY_SCOPES.BROWSER).length,
    },
    nodeIds: stableNodes.map((n) => n.id),
    evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
  }

  // Penetration & blocking handle warnings scoped to the restart closure
  const penetrationWarnings = []
  const blockingHandles = []
  for (const id of restartClosureIds) {
    const n = nodeById.get(id)
    if (!n) continue
    for (const p of n.penetrations || []) {
      penetrationWarnings.push({ nodeId: id, packageName: n.packageName, ...p })
    }
    for (const h of n.blockingHandles || []) {
      blockingHandles.push({ nodeId: id, packageName: n.packageName, ...h })
    }
  }
  penetrationWarnings.sort(
    (a, b) =>
      compareText(a.severity, b.severity) ||
      compareText(a.nodeId, b.nodeId) ||
      compareText(a.kind, b.kind) ||
      compareText(a.file, b.file) ||
      (a.line - b.line),
  )
  blockingHandles.sort(
    (a, b) =>
      compareText(a.nodeId, b.nodeId) ||
      compareText(a.kind, b.kind) ||
      compareText(a.file, b.file) ||
      (a.line - b.line),
  )

  const impactedEdges = [...impactedEdgesMap.values()].sort(
    (a, b) => compareText(a.id, b.id) || compareText(a.effect, b.effect),
  )
  cutGates.sort(
    (a, b) =>
      compareText(a.providerId, b.providerId) ||
      compareText(a.consumerId, b.consumerId) ||
      compareText(a.capability, b.capability),
  )

  // Filter resolver conflicts to actionable multi-provider / conflicting-decision items
  // plus any missing-requirement touching affected nodes
  const relevantConflicts = (resolution.conflicts || []).filter(
    (c) =>
      c.kind !== 'missing-requirement' ||
      c.factors.some((f) => visibleInSubgraph.has(f)),
  )

  return {
    simulationMode,
    scope,
    executionMode,
    executionReason,
    changedIds: directChangedIds,
    unmatchedTargets,
    shellRebootTriggers,
    counts: {
      totalInScope: nodes.length,
      changed: directChangedIds.length,
      cascadeRestart: cascadeRestartSet.size,
      clientReload: clientReloadSet.size,
      restartClosureTotal: restartClosureIds.length,
      cutoverProtected: cutoverProtectedSet.size,
      softRebound: softReboundSet.size,
      advisoryHints: advisoryHintSet.size,
      foldedStable: foldedStableRoot.count,
      cutGateCount: cutGates.length,
      blockerPenetrationsInClosure: penetrationWarnings.filter((p) => p.severity === 'blocker').length,
      blockingHandlesInClosure: blockingHandles.length,
      conflictCount: relevantConflicts.length,
    },
    affectedNodes,
    advisoryHints,
    impactedEdges,
    cutGates,
    foldedStableRoot,
    penetrationWarnings,
    blockingHandles,
    conflicts: relevantConflicts,
    allResolverConflictsCount: (resolution.conflicts || []).length,
    evidenceSummary: {
      staticGraphEdges: impactedEdges.filter((e) => e.evidenceSource === EVIDENCE_SOURCES.EXACT_STATIC).length,
      runtimeObservedCutGates: impactedEdges.filter((e) => e.cutGate && e.evidenceSource === EVIDENCE_SOURCES.RUNTIME_OBSERVED).length,
      heuristicPolicyProjections:
        impactedEdges.filter((e) => e.evidenceSource === EVIDENCE_SOURCES.HEURISTIC_POLICY).length +
        shellRebootTriggers.length +
        blockingHandles.length,
      blindSpotCount: (graph?.blindSpots || []).length,
      honestCaveat: useLiveSlots
        ? `Reflects live Activation Slots active in this Host process (${uniqueSorted([...liveSlotSet]).join(', ')}).`
        : simulationMode === SIMULATION_MODES.CURRENT_CORDIS
          ? 'current-cordis reflects present Cordis semantics: all hard-service dependencies are generation-captured and cascade upstream.'
          : 'target-slot projects the target Activation Slot architecture: L2 operation-captured cut gates are heuristic-policy projections until the slot runtime is wired.',
    },
  }
}

/**
 * Preview impact of changing `changedIds` on `graph`.
 * Returns full projection for the requested `simulationMode` AND a side-by-side
 * `comparison` of both `current-cordis` and `target-slot`.
 */
export function previewImpact(
  graph,
  changedIds,
  {
    simulationMode = SIMULATION_MODES.CURRENT_CORDIS,
    decisions = [],
    scope = DISCOVERY_SCOPES.ALL,
    liveSlotServices = null,
  } = {},
) {
  const normalizedMode =
    simulationMode === SIMULATION_MODES.TARGET_SLOT
      ? SIMULATION_MODES.TARGET_SLOT
      : SIMULATION_MODES.CURRENT_CORDIS

  const liveList =
    liveSlotServices && typeof liveSlotServices[Symbol.iterator] === 'function'
      ? uniqueSorted([...liveSlotServices])
      : null

  const currentCordis = runSingleModeProjection(graph, changedIds, {
    simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
    decisions,
    scope,
    liveSlotServices: liveList,
  })
  const targetSlot = runSingleModeProjection(graph, changedIds, {
    simulationMode: SIMULATION_MODES.TARGET_SLOT,
    decisions,
    scope,
  })

  const primary =
    normalizedMode === SIMULATION_MODES.TARGET_SLOT ? targetSlot : currentCordis

  return {
    ...primary,
    ...(liveList ? { liveSlotServices: liveList } : {}),
    comparison: {
      currentCordis: {
        executionMode: currentCordis.executionMode,
        counts: currentCordis.counts,
      },
      targetSlot: {
        executionMode: targetSlot.executionMode,
        counts: targetSlot.counts,
      },
      restartReduction:
        currentCordis.counts.restartClosureTotal - targetSlot.counts.restartClosureTotal,
    },
  }
}
