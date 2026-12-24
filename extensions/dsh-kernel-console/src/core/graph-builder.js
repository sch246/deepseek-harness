/**
 * Canonical Dependency Graph Builder for @local/dsh-kernel-console.
 *
 * Combines Profile/Bundle resolution + TypeScript AST scanning into an
 * order-independent, scope-isolated (`host` vs `browser`) dependency web with
 * explicit `evidenceSource` tagging and honest `blindSpots` reporting.
 */

import {
  AMBIENT_KERNEL_SERVICES,
  DEFAULT_ENGINE_ROOT,
  DEFAULT_PROFILE_PATH,
  DISCOVERY_SCOPES,
  EDGE_LAYERS,
  EVIDENCE_SOURCES,
  TARGET_SLOT_L2_OPERATION_SERVICES,
  compareText,
  uniqueSorted,
} from './constants.js'
import { resolveProfileTopology, splitPackageSpecifier } from './profile-resolver.js'
import { scanPackageAst } from './ast-scanner.js'

export function makeNodeId(scope, packageName) {
  return `${scope}:${packageName}`
}

function edgeCanonicalKey(edge) {
  return JSON.stringify([
    edge.scope,
    edge.layer,
    edge.from,
    edge.to,
    edge.capability || '',
    edge.unresolved ? 1 : 0,
  ])
}

function sortEdgesCanonically(edges) {
  return [...edges].sort((a, b) => compareText(edgeCanonicalKey(a), edgeCanonicalKey(b)))
}

function sortNodesCanonically(nodes) {
  return [...nodes].sort((a, b) => compareText(a.id, b.id))
}

function summarizePenetrations(penetrations) {
  const counts = { blocker: 0, warn: 0, idiom: 0, total: penetrations.length }
  for (const p of penetrations) {
    if (p.severity === 'blocker') counts.blocker += 1
    else if (p.severity === 'warn') counts.warn += 1
    else if (p.severity === 'idiom') counts.idiom += 1
  }
  return counts
}

/**
 * Scan the real active DSH profile and construct a canonical dependency graph.
 */
export function buildDependencyGraph({
  profilePath = DEFAULT_PROFILE_PATH,
  engineRoot = DEFAULT_ENGINE_ROOT,
  scope = DISCOVERY_SCOPES.ALL,
  bundleOrder = null,
} = {}) {
  const startedAt = Date.now()
  const topology = resolveProfileTopology({ profilePath, engineRoot, bundleOrder })

  const includeHost = scope === DISCOVERY_SCOPES.ALL || scope === DISCOVERY_SCOPES.HOST
  const includeBrowser = scope === DISCOVERY_SCOPES.ALL || scope === DISCOVERY_SCOPES.BROWSER

  const allBlindSpots = [...topology.blindSpots]
  const nodes = []
  const hostScans = new Map()
  const browserScans = new Map()

  const hostPkgNames = new Set(topology.hostPackages.keys())
  const browserPkgNames = new Set(topology.browserPackages.keys())

  // 1. Scan host packages
  if (includeHost) {
    for (const pkgName of [...topology.hostPackages.keys()].sort(compareText)) {
      const rec = topology.hostPackages.get(pkgName)
      const ast =
        rec.resolved && rec.sourceDir
          ? scanPackageAst(rec.sourceDir, {
              packageName: pkgName,
              scope: DISCOVERY_SCOPES.HOST,
              engineRoot: topology.engineRoot,
            })
          : {
              packageName: pkgName,
              scope: DISCOVERY_SCOPES.HOST,
              scanMode: 'unresolved',
              scannedFileCount: 0,
              provides: [],
              hardServices: [],
              softConditionals: [],
              softProbes: [],
              eventCouplings: [],
              penetrations: [],
              blockingHandles: [],
              blindSpots: [],
              providedServiceNames: [],
            }

      hostScans.set(pkgName, ast)
      allBlindSpots.push(...ast.blindSpots)

      // Include kernel ambient services owned by this package
      const ambientProvided = Object.entries(AMBIENT_KERNEL_SERVICES)
        .filter(([, owner]) => owner === pkgName)
        .map(([svc]) => svc)

      const providedServices = uniqueSorted([...ast.providedServiceNames, ...ambientProvided])
      const penCounts = summarizePenetrations(ast.penetrations)

      nodes.push({
        id: makeNodeId(DISCOVERY_SCOPES.HOST, pkgName),
        packageName: pkgName,
        scope: DISCOVERY_SCOPES.HOST,
        dualFace: browserPkgNames.has(pkgName),
        version: rec.version,
        origin: rec.origin,
        resolved: rec.resolved,
        dir: rec.dir,
        sourceDir: rec.sourceDir,
        relDir: rec.relDir,
        scanMode: ast.scanMode,
        scannedFileCount: ast.scannedFileCount,
        active: rec.activeEntryCount > 0 || rec.isFoundation,
        activeEntryCount: rec.activeEntryCount,
        disabledEntryCount: rec.disabledEntryCount,
        presetScopes: rec.presetScopes,
        isFoundation: rec.isFoundation,
        entries: rec.entries,
        provides: providedServices,
        provideDetails: ast.provides,
        yamlInject: rec.yamlInject,
        shellRebootReason: rec.shellRebootReason,
        penetrations: ast.penetrations,
        penetrationCounts: penCounts,
        blockingHandles: ast.blockingHandles,
        fanIn: 0,
        fanOut: 0,
        evidenceSource: rec.resolved
          ? EVIDENCE_SOURCES.EXACT_STATIC
          : EVIDENCE_SOURCES.HEURISTIC_POLICY,
      })
    }
  }

  // 2. Scan browser packages
  if (includeBrowser) {
    for (const pkgName of [...topology.browserPackages.keys()].sort(compareText)) {
      const rec = topology.browserPackages.get(pkgName)
      const ast =
        rec.resolved && rec.sourceDir
          ? scanPackageAst(rec.sourceDir, {
              packageName: pkgName,
              scope: DISCOVERY_SCOPES.BROWSER,
              engineRoot: topology.engineRoot,
            })
          : {
              packageName: pkgName,
              scope: DISCOVERY_SCOPES.BROWSER,
              scanMode: 'unresolved',
              scannedFileCount: 0,
              provides: [],
              hardServices: [],
              softConditionals: [],
              softProbes: [],
              eventCouplings: [],
              penetrations: [],
              blockingHandles: [],
              blindSpots: [],
              providedServiceNames: [],
            }

      browserScans.set(pkgName, ast)
      allBlindSpots.push(...ast.blindSpots)

      const penCounts = summarizePenetrations(ast.penetrations)
      const clientInject = Array.isArray(rec.dshClient?.inject)
        ? uniqueSorted(rec.dshClient.inject.map((s) => splitPackageSpecifier(s).packageName).filter(Boolean))
        : []

      nodes.push({
        id: makeNodeId(DISCOVERY_SCOPES.BROWSER, pkgName),
        packageName: pkgName,
        scope: DISCOVERY_SCOPES.BROWSER,
        dualFace: hostPkgNames.has(pkgName),
        version: rec.version,
        origin: rec.origin,
        resolved: rec.resolved,
        dir: rec.dir,
        sourceDir: rec.sourceDir,
        relDir: rec.relDir,
        scanMode: ast.scanMode,
        scannedFileCount: ast.scannedFileCount,
        active: true,
        activeEntryCount: Math.max(1, rec.activeEntryCount),
        disabledEntryCount: rec.disabledEntryCount,
        presetScopes: rec.presetScopes,
        isFoundation: rec.isFoundation,
        entries: rec.entries,
        provides: ast.providedServiceNames,
        provideDetails: ast.provides,
        clientInject,
        clientImmediately: Boolean(rec.dshClient?.immediately),
        clientPlatform: rec.dshClient?.platform || 'web',
        shellRebootReason: rec.shellRebootReason,
        penetrations: ast.penetrations,
        penetrationCounts: penCounts,
        blockingHandles: ast.blockingHandles,
        fanIn: 0,
        fanOut: 0,
        evidenceSource: rec.resolved
          ? EVIDENCE_SOURCES.EXACT_STATIC
          : EVIDENCE_SOURCES.HEURISTIC_POLICY,
      })
    }
  }

  const canonicalNodes = sortNodesCanonically(nodes)
  const nodeById = new Map(canonicalNodes.map((n) => [n.id, n]))

  // 3. Index service providers & event emitters per scope (strict scope isolation)
  const providersByScope = {
    [DISCOVERY_SCOPES.HOST]: new Map(),
    [DISCOVERY_SCOPES.BROWSER]: new Map(),
  }
  const eventEmittersByScope = {
    [DISCOVERY_SCOPES.HOST]: new Map(),
    [DISCOVERY_SCOPES.BROWSER]: new Map(),
  }

  for (const node of canonicalNodes) {
    const provMap = providersByScope[node.scope]
    for (const svc of node.provides) {
      if (!provMap.has(svc)) provMap.set(svc, [])
      provMap.get(svc).push(node.id)
    }

    const scan = node.scope === DISCOVERY_SCOPES.HOST
      ? hostScans.get(node.packageName)
      : browserScans.get(node.packageName)
    if (scan) {
      const emitMap = eventEmittersByScope[node.scope]
      for (const evt of scan.eventCouplings) {
        if (evt.occurrences.some((o) => o.direction === 'emit')) {
          if (!emitMap.has(evt.name)) emitMap.set(evt.name, [])
          emitMap.get(evt.name).push(node.id)
        }
      }
    }
  }

  for (const sc of [DISCOVERY_SCOPES.HOST, DISCOVERY_SCOPES.BROWSER]) {
    for (const [k, v] of providersByScope[sc].entries()) {
      providersByScope[sc].set(k, uniqueSorted(v))
    }
    for (const [k, v] of eventEmittersByScope[sc].entries()) {
      eventEmittersByScope[sc].set(k, uniqueSorted(v))
    }
  }

  // 4. Construct 5-layer canonical edges (consumer `from` -> provider `to`)
  const edgesMap = new Map()
  const addEdge = (edge) => {
    const key = edgeCanonicalKey(edge)
    if (edgesMap.has(key)) {
      const existing = edgesMap.get(key)
      existing.mechanisms = uniqueSorted([...existing.mechanisms, ...edge.mechanisms])
      return
    }
    edgesMap.set(key, edge)
  }

  const wireServiceDeps = (consumerNode, layer, depEntries, extraYamlNames = []) => {
    const provMap = providersByScope[consumerNode.scope]
    const allDeps = new Map()
    for (const item of depEntries) {
      allDeps.set(item.name, {
        mechanisms: uniqueSorted(item.occurrences.map((o) => o.mechanism)),
        evidence: item.occurrences.slice(0, 5).map((o) => ({ file: o.file, line: o.line })),
      })
    }
    for (const svc of extraYamlNames) {
      const prev = allDeps.get(svc)
      if (prev) {
        prev.mechanisms = uniqueSorted([...prev.mechanisms, 'yaml-inject'])
      } else {
        allDeps.set(svc, { mechanisms: ['yaml-inject'], evidence: [] })
      }
    }

    for (const [svc, meta] of [...allDeps.entries()].sort(([a], [b]) => compareText(a, b))) {
      // Skip self-provision edges
      if (consumerNode.provides.includes(svc)) continue

      const providers = provMap.get(svc) || []
      const l2CutEligible = TARGET_SLOT_L2_OPERATION_SERVICES.has(svc)

      if (providers.length === 0) {
        addEdge({
          id: `${consumerNode.scope}|${layer}|${consumerNode.id}|service:${svc}|${svc}`,
          scope: consumerNode.scope,
          layer,
          from: consumerNode.id,
          to: `service:${consumerNode.scope}:${svc}`,
          capability: svc,
          unresolved: true,
          l2CutEligible,
          mechanisms: meta.mechanisms,
          evidence: meta.evidence,
          evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
        })
      } else {
        for (const providerId of providers) {
          if (providerId === consumerNode.id) continue
          addEdge({
            id: `${consumerNode.scope}|${layer}|${consumerNode.id}|${providerId}|${svc}`,
            scope: consumerNode.scope,
            layer,
            from: consumerNode.id,
            to: providerId,
            capability: svc,
            unresolved: false,
            l2CutEligible,
            mechanisms: meta.mechanisms,
            evidence: meta.evidence,
            evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
          })
        }
      }
    }
  }

  for (const node of canonicalNodes) {
    const scan = node.scope === DISCOVERY_SCOPES.HOST
      ? hostScans.get(node.packageName)
      : browserScans.get(node.packageName)

    if (scan) {
      wireServiceDeps(node, EDGE_LAYERS.HARD_SERVICE, scan.hardServices, node.yamlInject || [])
      wireServiceDeps(node, EDGE_LAYERS.SOFT_CONDITIONAL, scan.softConditionals)
      wireServiceDeps(node, EDGE_LAYERS.SOFT_PROBE, scan.softProbes)

      // Event coupling edges (listener `from` -> emitter `to`)
      const emitMap = eventEmittersByScope[node.scope]
      for (const evt of scan.eventCouplings) {
        const listenOccs = evt.occurrences.filter((o) => o.direction === 'listen')
        if (listenOccs.length === 0) continue
        const emitters = (emitMap.get(evt.name) || []).filter((id) => id !== node.id)
        const mechanisms = uniqueSorted(listenOccs.map((o) => o.mechanism))
        const evidence = listenOccs.slice(0, 5).map((o) => ({ file: o.file, line: o.line }))
        if (emitters.length === 0) {
          addEdge({
            id: `${node.scope}|${EDGE_LAYERS.EVENT_COUPLING}|${node.id}|event:${evt.name}|${evt.name}`,
            scope: node.scope,
            layer: EDGE_LAYERS.EVENT_COUPLING,
            from: node.id,
            to: `event:${node.scope}:${evt.name}`,
            capability: `event:${evt.name}`,
            unresolved: true,
            l2CutEligible: false,
            mechanisms,
            evidence,
            evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
          })
        } else {
          for (const emitterId of emitters) {
            addEdge({
              id: `${node.scope}|${EDGE_LAYERS.EVENT_COUPLING}|${node.id}|${emitterId}|event:${evt.name}`,
              scope: node.scope,
              layer: EDGE_LAYERS.EVENT_COUPLING,
              from: node.id,
              to: emitterId,
              capability: `event:${evt.name}`,
              unresolved: false,
              l2CutEligible: false,
              mechanisms,
              evidence,
              evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
            })
          }
        }
      }
    }

    // Layer 5: `client-module` edges from `package.json#dsh.client.inject` (browser scope only)
    if (node.scope === DISCOVERY_SCOPES.BROWSER && Array.isArray(node.clientInject)) {
      for (const targetPkg of node.clientInject) {
        const targetId = makeNodeId(DISCOVERY_SCOPES.BROWSER, targetPkg)
        addEdge({
          id: `${DISCOVERY_SCOPES.BROWSER}|${EDGE_LAYERS.CLIENT_MODULE}|${node.id}|${targetId}|client:${targetPkg}`,
          scope: DISCOVERY_SCOPES.BROWSER,
          layer: EDGE_LAYERS.CLIENT_MODULE,
          from: node.id,
          to: targetId,
          capability: `client:${targetPkg}`,
          unresolved: !nodeById.has(targetId),
          l2CutEligible: false,
          mechanisms: ['dsh.client.inject'],
          evidence: [{ file: 'package.json', line: 1 }],
          evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
        })
      }
    }
  }

  const canonicalEdges = sortEdgesCanonically(edgesMap.values())

  // 5. Compute fan-in / fan-out metrics on resolved node-to-node edges
  for (const edge of canonicalEdges) {
    if (edge.unresolved) continue
    const fromNode = nodeById.get(edge.from)
    const toNode = nodeById.get(edge.to)
    if (fromNode) fromNode.fanOut += 1
    if (toNode) toNode.fanIn += 1
  }

  // 6. Build canonical service catalog
  const services = []
  for (const sc of [DISCOVERY_SCOPES.HOST, DISCOVERY_SCOPES.BROWSER]) {
    const provMap = providersByScope[sc]
    const allServiceNames = new Set(provMap.keys())
    for (const e of canonicalEdges) {
      if (
        e.scope === sc &&
        (e.layer === EDGE_LAYERS.HARD_SERVICE ||
          e.layer === EDGE_LAYERS.SOFT_CONDITIONAL ||
          e.layer === EDGE_LAYERS.SOFT_PROBE)
      ) {
        allServiceNames.add(e.capability)
      }
    }

    for (const svcName of uniqueSorted(allServiceNames)) {
      const providers = provMap.get(svcName) || []
      const hardConsumers = uniqueSorted(
        canonicalEdges
          .filter((e) => e.scope === sc && e.layer === EDGE_LAYERS.HARD_SERVICE && e.capability === svcName)
          .map((e) => e.from),
      )
      const softConsumers = uniqueSorted(
        canonicalEdges
          .filter((e) => e.scope === sc && e.layer === EDGE_LAYERS.SOFT_CONDITIONAL && e.capability === svcName)
          .map((e) => e.from),
      )
      const probeConsumers = uniqueSorted(
        canonicalEdges
          .filter((e) => e.scope === sc && e.layer === EDGE_LAYERS.SOFT_PROBE && e.capability === svcName)
          .map((e) => e.from),
      )

      services.push({
        scope: sc,
        name: svcName,
        providers,
        activeProviders: providers.filter((id) => nodeById.get(id)?.active),
        multiProviderConflict: providers.filter((id) => nodeById.get(id)?.active).length > 1,
        l2OperationCaptured: TARGET_SLOT_L2_OPERATION_SERVICES.has(svcName),
        consumers: {
          hard: hardConsumers,
          softConditional: softConsumers,
          softProbe: probeConsumers,
        },
        evidenceSource: providers.length > 0
          ? EVIDENCE_SOURCES.EXACT_STATIC
          : EVIDENCE_SOURCES.HEURISTIC_POLICY,
      })
    }
  }
  services.sort((a, b) => compareText(a.scope, b.scope) || compareText(a.name, b.name))

  // 7. Deduplicate & sort blindSpots
  const seenBlind = new Set()
  const canonicalBlindSpots = []
  for (const b of allBlindSpots) {
    const k = JSON.stringify([b.kind, b.subject, b.file, b.line || 0, b.expression || ''])
    if (seenBlind.has(k)) continue
    seenBlind.add(k)
    canonicalBlindSpots.push(b)
  }
  canonicalBlindSpots.sort(
    (a, b) =>
      compareText(a.kind, b.kind) ||
      compareText(a.subject, b.subject) ||
      compareText(a.file, b.file) ||
      ((a.line || 0) - (b.line || 0)),
  )

  // 8. Summary metrics & rankings
  const edgesByLayer = {
    [EDGE_LAYERS.HARD_SERVICE]: 0,
    [EDGE_LAYERS.SOFT_CONDITIONAL]: 0,
    [EDGE_LAYERS.SOFT_PROBE]: 0,
    [EDGE_LAYERS.EVENT_COUPLING]: 0,
    [EDGE_LAYERS.CLIENT_MODULE]: 0,
  }
  for (const e of canonicalEdges) {
    if (edgesByLayer[e.layer] !== undefined) edgesByLayer[e.layer] += 1
  }

  const deepCoupledNodes = canonicalNodes
    .filter((n) => n.penetrationCounts.blocker > 0 || n.penetrationCounts.warn > 0)
    .sort(
      (a, b) =>
        (b.penetrationCounts.blocker - a.penetrationCounts.blocker) ||
        (b.penetrationCounts.warn - a.penetrationCounts.warn) ||
        compareText(a.id, b.id),
    )

  const topFanInHubs = canonicalNodes
    .filter((n) => n.fanIn > 0)
    .sort((a, b) => (b.fanIn - a.fanIn) || compareText(a.id, b.id))
    .slice(0, 20)
    .map((n) => ({
      id: n.id,
      packageName: n.packageName,
      scope: n.scope,
      fanIn: n.fanIn,
      fanOut: n.fanOut,
      provides: n.provides,
    }))

  const uniquePackages = uniqueSorted(canonicalNodes.map((n) => n.packageName))
  const shellRebootNodes = canonicalNodes
    .filter((n) => Boolean(n.shellRebootReason))
    .map((n) => ({
      id: n.id,
      packageName: n.packageName,
      scope: n.scope,
      reason: n.shellRebootReason.reason,
      rule: n.shellRebootReason.rule,
      evidenceSource: n.shellRebootReason.evidenceSource,
    }))

  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    scanDurationMs: Date.now() - startedAt,
    profile: {
      path: topology.profilePath,
      name: topology.profileName,
      engineRoot: topology.engineRoot,
      declaredBundleCount: topology.declaredBundleCount,
      resolvedBundleCount: topology.bundles.length,
      totalEntries: topology.totalEntries,
      bundles: topology.bundles,
    },
    scope,
    nodes: canonicalNodes,
    edges: canonicalEdges,
    services,
    shellRebootNodes,
    deepCoupledPackages: deepCoupledNodes.map((n) => ({
      id: n.id,
      packageName: n.packageName,
      scope: n.scope,
      counts: n.penetrationCounts,
      kinds: uniqueSorted(n.penetrations.map((p) => p.kind)),
    })),
    topFanInHubs,
    blindSpots: canonicalBlindSpots,
    stats: {
      uniquePackageCount: uniquePackages.length,
      totalNodes: canonicalNodes.length,
      hostNodeCount: canonicalNodes.filter((n) => n.scope === DISCOVERY_SCOPES.HOST).length,
      browserNodeCount: canonicalNodes.filter((n) => n.scope === DISCOVERY_SCOPES.BROWSER).length,
      totalEdges: canonicalEdges.length,
      edgesByLayer,
      serviceCount: services.length,
      multiProviderServiceCount: services.filter((s) => s.multiProviderConflict).length,
      shellRebootNodeCount: shellRebootNodes.length,
      deepCoupledPackageCount: deepCoupledNodes.length,
      nodesWithBlockerPenetrations: canonicalNodes.filter((n) => n.penetrationCounts.blocker > 0).length,
      nodesWithBlockingHandles: canonicalNodes.filter((n) => n.blockingHandles.length > 0).length,
      blindSpotCount: canonicalBlindSpots.length,
    },
  }
}
