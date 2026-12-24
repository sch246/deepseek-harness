import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_ENGINE_ROOT,
  DEFAULT_PROFILE_PATH,
  DISCOVERY_SCOPES,
  EDGE_LAYERS,
  EVIDENCE_SOURCES,
  SIMULATION_MODES,
} from '../src/core/constants.js'
import { buildDependencyGraph } from '../src/core/graph-builder.js'
import {
  normalizeResolution,
  previewImpact,
  resolveFactorSet,
} from '../src/core/factor-engine.js'
import { KernelConsoleService } from '../src/host/service.js'
import {
  UI_TOKEN_HEADER,
  registerKernelConsoleHttpRoutes,
} from '../src/host/http.js'

function seededShuffle(items, seed) {
  const arr = [...items]
  let s = seed >>> 0
  const nextRand = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

// Build the real graph once for tests that inspect live profile topology
const realGraph = buildDependencyGraph({
  profilePath: DEFAULT_PROFILE_PATH,
  engineRoot: DEFAULT_ENGINE_ROOT,
  scope: DISCOVERY_SCOPES.ALL,
})

describe('Plugin Manifest & Zero-@deepseek-ai Boundary', () => {
  it('package.json declares zero @deepseek-ai/* dependencies and valid DSH exports', () => {
    const pkgPath = path.resolve(import.meta.dirname, '../package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    assert.equal(pkg.name, '@local/dsh-kernel-console')
    assert.equal(pkg.type, 'module')
    for (const depField of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      const deps = pkg[depField] || {}
      const forbidden = Object.keys(deps).filter((k) => k.startsWith('@deepseek-ai/'))
      assert.deepEqual(forbidden, [], `Found forbidden @deepseek-ai/* dep in ${depField}`)
    }
    assert.equal(pkg.exports['.'], './index.js')
    assert.equal(pkg.exports['./client'], './client.js')
    assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml')
    assert.equal(pkg.exports['./icon'], './icon.svg')
    assert.equal(pkg.exports['./package.json'], './package.json')
    assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  })
})

describe('Real Live Profile Read-Only Topology Scan (profiles/web)', () => {
  it('expands all 29 bundles within reasonable time and isolates host vs browser scopes', () => {
    assert.equal(realGraph.profile.declaredBundleCount, 29)
    assert.equal(realGraph.profile.resolvedBundleCount, 29)
    assert.ok(realGraph.scanDurationMs < 20000, `Expected scan < 20s, got ${realGraph.scanDurationMs}ms`)
    assert.ok(
      realGraph.stats.uniquePackageCount >= 200,
      `Expected >= 200 unique packages, got ${realGraph.stats.uniquePackageCount}`,
    )
    assert.ok(realGraph.stats.hostNodeCount >= 180)
    assert.ok(realGraph.stats.browserNodeCount >= 60)

    // Verify scope isolation on edges: every edge stays within its own DiscoveryScopeId
    for (const edge of realGraph.edges) {
      assert.ok(
        edge.scope === DISCOVERY_SCOPES.HOST || edge.scope === DISCOVERY_SCOPES.BROWSER,
        `Unexpected scope: ${edge.scope}`,
      )
      assert.ok(edge.from.startsWith(`${edge.scope}:`), `Cross-scope from on edge ${edge.id}`)
      if (!edge.unresolved) {
        assert.ok(edge.to.startsWith(`${edge.scope}:`), `Cross-scope to on edge ${edge.id}`)
      }
      if (edge.layer === EDGE_LAYERS.CLIENT_MODULE) {
        assert.equal(edge.scope, DISCOVERY_SCOPES.BROWSER)
      }
      assert.ok(
        Object.values(EVIDENCE_SOURCES).includes(edge.evidenceSource),
        `Missing evidenceSource on edge ${edge.id}`,
      )
    }

    // Verify blindSpots are honestly recorded (dynamic !!js disabled expressions, lib-only fallbacks)
    assert.ok(realGraph.blindSpots.length > 0, 'Expected explicit blindSpots to be reported')
  })

  it('accurately detects dsh-acp-adapter Cordis private penetrations, hubs, and 20+ deep-coupled packages', () => {
    const acpNode = realGraph.nodes.find(
      (n) => n.scope === DISCOVERY_SCOPES.HOST && n.packageName === '@zaimokuza/dsh-acp-adapter',
    )
    assert.ok(acpNode, 'Expected host:@zaimokuza/dsh-acp-adapter node')
    const kinds = new Set(acpNode.penetrations.map((p) => p.kind))
    for (const expectedKind of [
      'internal/dispatch',
      'internal/service',
      'Context.filter',
      'ctx.reflect.store',
      'fiber.entry',
      'settings.configure(fiber)',
      'fiber.assertActive()',
    ]) {
      assert.ok(
        kinds.has(expectedKind),
        `Expected penetration "${expectedKind}" in dsh-acp-adapter, got ${[...kinds].join(', ')}`,
      )
    }
    assert.ok(acpNode.penetrationCounts.blocker >= 3)

    // High fan-in hubs and 20+ deep-coupled packages
    assert.ok(realGraph.topFanInHubs.length >= 10)
    assert.ok(realGraph.topFanInHubs[0].fanIn >= 10, `Expected high fan-in hub, got ${realGraph.topFanInHubs[0].fanIn}`)
    assert.ok(
      realGraph.stats.deepCoupledPackageCount >= 20,
      `Expected >= 20 deep-coupled packages, got ${realGraph.stats.deepCoupledPackageCount}`,
    )
  })
})

describe('Strict Order-Independence & Conflict Arbitration', () => {
  it('resolveFactorSet produces byte-for-byte identical output under arbitrary permutations and reports conflicts', () => {
    const baseFactors = [
      {
        factorId: 'host:consumer-b',
        definitionId: 'consumer-b@1',
        provides: [],
        requires: [
          { capability: 'host::storage', capture: 'operation' },
          { capability: 'host::llm', capture: 'generation' },
        ],
        conflictsWith: [],
        claims: [],
      },
      {
        factorId: 'host:provider-llm-1',
        definitionId: 'llm-1@1',
        provides: ['host::llm'],
        requires: [],
        conflictsWith: [],
        claims: ['port:3083'],
      },
      {
        factorId: 'host:provider-llm-2',
        definitionId: 'llm-2@1',
        provides: ['host::llm'],
        requires: [],
        conflictsWith: [],
        claims: ['port:3083'],
      },
      {
        factorId: 'host:provider-storage',
        definitionId: 'storage@1',
        provides: ['host::storage'],
        requires: [],
        conflictsWith: [],
        claims: [],
      },
    ]

    // 1. Without decisions: must report ambiguous-binding + exclusive-claim, never tie-break silently
    const baselineConflict = resolveFactorSet({ factors: baseFactors, decisions: [] })
    assert.equal(baselineConflict.kind, 'conflict')
    const conflictKinds = baselineConflict.conflicts.map((c) => c.kind)
    assert.ok(conflictKinds.includes('ambiguous-binding'))
    assert.ok(conflictKinds.includes('exclusive-claim'))

    for (const seed of [1, 7, 42, 99, 2026]) {
      const permuted = seededShuffle(baseFactors, seed).map((f) => ({
        ...f,
        provides: seededShuffle(f.provides, seed + 1),
        requires: seededShuffle(f.requires, seed + 2),
      }))
      const res = resolveFactorSet({ factors: permuted, decisions: [] })
      assert.equal(normalizeResolution(res), normalizeResolution(baselineConflict))
    }

    // 2. With explicit user decisions: resolves deterministically into a canonical world
    const decisions = [
      {
        kind: 'bind',
        consumerId: 'host:consumer-b',
        capability: 'host::llm',
        providerId: 'host:provider-llm-2',
      },
      {
        kind: 'allocate',
        resource: 'port:3083',
        factorId: 'host:provider-llm-2',
      },
    ]
    const baselineWorld = resolveFactorSet({ factors: baseFactors, decisions })
    assert.equal(baselineWorld.kind, 'world')
    assert.equal(
      baselineWorld.world.bindings.find((b) => b.capability === 'host::llm')?.providerId,
      'host:provider-llm-2',
    )

    for (const seed of [3, 19, 88]) {
      const res = resolveFactorSet({
        factors: seededShuffle(baseFactors, seed),
        decisions: seededShuffle(decisions, seed + 5),
      })
      assert.equal(normalizeResolution(res), normalizeResolution(baselineWorld))
    }
  })

  it('previewImpact is byte-for-byte identical when nodes, edges, and changedIds are shuffled or reversed', () => {
    const targets = ['@deepseek-ai/dsh-tools', '@zaimokuza/dsh-acp-adapter']
    const baseline = JSON.stringify(
      previewImpact(realGraph, targets, {
        simulationMode: SIMULATION_MODES.TARGET_SLOT,
        scope: DISCOVERY_SCOPES.ALL,
      }),
    )

    for (const seed of [11, 29, 73]) {
      const shuffledGraph = {
        ...realGraph,
        nodes: seededShuffle(realGraph.nodes, seed),
        edges: seededShuffle(realGraph.edges, seed + 1),
      }
      const shuffledTargets = seededShuffle(targets, seed + 2)
      const actual = JSON.stringify(
        previewImpact(shuffledGraph, shuffledTargets, {
          simulationMode: SIMULATION_MODES.TARGET_SLOT,
          scope: DISCOVERY_SCOPES.ALL,
        }),
      )
      assert.equal(actual, baseline)
    }

    // Also test reversed input order
    const reversedGraph = {
      ...realGraph,
      nodes: [...realGraph.nodes].reverse(),
      edges: [...realGraph.edges].reverse(),
    }
    const reversedActual = JSON.stringify(
      previewImpact(reversedGraph, [...targets].reverse(), {
        simulationMode: SIMULATION_MODES.TARGET_SLOT,
        scope: DISCOVERY_SCOPES.ALL,
      }),
    )
    assert.equal(reversedActual, baseline)
  })
})

describe('Scenario Previews: current-cordis vs target-slot & Folded Stable Root', () => {
  it('@deepseek-ai/dsh-tools shows cut-gate protection in target-slot vs cascade in current-cordis', () => {
    const current = previewImpact(realGraph, ['@deepseek-ai/dsh-tools'], {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      scope: DISCOVERY_SCOPES.HOST,
    })
    const target = previewImpact(realGraph, ['@deepseek-ai/dsh-tools'], {
      simulationMode: SIMULATION_MODES.TARGET_SLOT,
      scope: DISCOVERY_SCOPES.HOST,
    })

    assert.equal(current.counts.cutGateCount, 0)
    assert.ok(
      current.counts.cascadeRestart > 0,
      `Expected hard cascade consumers of dsh-tools in current-cordis, got ${current.counts.cascadeRestart}`,
    )
    assert.ok(
      target.counts.cutGateCount > 0,
      `Expected L2 cut gates for tools in target-slot, got ${target.counts.cutGateCount}`,
    )
    assert.ok(
      target.counts.cutoverProtected > 0,
      `Expected cutover-protected consumers in target-slot, got ${target.counts.cutoverProtected}`,
    )
    assert.ok(
      target.counts.restartClosureTotal < current.counts.restartClosureTotal,
      `Expected target-slot restarts (${target.counts.restartClosureTotal}) < current-cordis (${current.counts.restartClosureTotal})`,
    )
    assert.equal(target.comparison.restartReduction, current.counts.restartClosureTotal - target.counts.restartClosureTotal)
    assert.equal(
      target.foldedStableRoot.count + target.affectedNodes.length + target.advisoryHints.length,
      target.counts.totalInScope,
    )
  })

  it('@zaimokuza/dsh-acp-adapter surfaces blocker penetrations and accurate foldedStableRoot', () => {
    const prev = previewImpact(realGraph, ['@zaimokuza/dsh-acp-adapter'], {
      simulationMode: SIMULATION_MODES.TARGET_SLOT,
      scope: DISCOVERY_SCOPES.ALL,
    })
    assert.ok(prev.changedIds.includes('host:@zaimokuza/dsh-acp-adapter'))
    assert.ok(prev.changedIds.includes('browser:@zaimokuza/dsh-acp-adapter'))
    assert.ok(prev.counts.blockerPenetrationsInClosure >= 3)
    assert.ok(prev.foldedStableRoot.count >= 200)
    assert.equal(
      prev.foldedStableRoot.count + prev.affectedNodes.length + prev.advisoryHints.length,
      prev.counts.totalInScope,
    )
  })

  it('@deepseek-ai/dsh-session previews its host dependency closure accurately', () => {
    const prev = previewImpact(realGraph, ['@deepseek-ai/dsh-session'], {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      scope: DISCOVERY_SCOPES.HOST,
    })
    assert.deepEqual(prev.changedIds, ['host:@deepseek-ai/dsh-session'])
    assert.ok(prev.counts.cascadeRestart > 0, 'Expected upstream consumers of sessions service')
    assert.equal(
      prev.foldedStableRoot.count + prev.affectedNodes.length + prev.advisoryHints.length,
      prev.counts.totalInScope,
    )
  })

  it('@deepseek-ai/dsh-app-boot triggers shell-reboot-233 in both simulation modes', () => {
    const current = previewImpact(realGraph, ['@deepseek-ai/dsh-app-boot'], {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      scope: DISCOVERY_SCOPES.HOST,
    })
    const target = previewImpact(realGraph, ['@deepseek-ai/dsh-app-boot'], {
      simulationMode: SIMULATION_MODES.TARGET_SLOT,
      scope: DISCOVERY_SCOPES.HOST,
    })
    assert.equal(current.executionMode, 'shell-reboot-233')
    assert.equal(target.executionMode, 'shell-reboot-233')
    assert.ok(current.shellRebootTriggers.some((t) => t.packageName === '@deepseek-ai/dsh-app-boot'))
  })
})

describe('Host HTTP Routes & Slice-1 Dry-Run Guard', () => {
  function createMockServer() {
    const routes = new Map()
    const connection = {
      fetch: {
        register(def) {
          routes.set(def.path, def)
          return () => routes.delete(def.path)
        },
      },
    }
    const mockCtx = {
      loader: {
        entries() {
          return [
            { id: 'tools', options: { name: '@deepseek-ai/dsh-tools', disabled: false }, fiber: { state: 2 } },
            { id: 'tool-pwsh', options: { name: '@deepseek-ai/dsh-tool-pwsh', disabled: true }, fiber: undefined },
          ]
        },
      },
    }
    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
    })
    // Pre-seed cache with realGraph to keep HTTP tests fast
    service._cache.set(DISCOVERY_SCOPES.ALL, realGraph)
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })
    return { routes, dispose }
  }

  it('serves session, graph (with runtimeObservation), preview, and guards apply (403 vs 501)', async () => {
    const { routes, dispose } = createMockServer()
    try {
      assert.ok(routes.has('/api/dsh-kernel-console.session'))
      assert.ok(routes.has('/api/dsh-kernel-console.graph'))
      assert.ok(routes.has('/api/dsh-kernel-console.preview'))
      assert.ok(routes.has('/api/dsh-kernel-console.apply'))

      // 1. Session endpoint issues token only to trusted same-origin non-agent Web UI
      const sessionRes = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', {
          method: 'GET',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
          },
        }),
      )
      assert.equal(sessionRes.status, 200)
      const sessionBody = await sessionRes.json()
      assert.equal(sessionBody.ok, true)
      assert.equal(sessionBody.trustedWebUi, true)
      assert.equal(sessionBody.applyEnabled, false)
      assert.ok(sessionBody.uiSessionToken)
      const token = sessionRes.headers.get(UI_TOKEN_HEADER)
      assert.equal(token, sessionBody.uiSessionToken)

      // 2. Agent-marked session call must NOT receive uiSessionToken
      const agentSessionRes = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', {
          method: 'GET',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'x-dsh-agent': 'lead',
          },
        }),
      )
      const agentSessionBody = await agentSessionRes.json()
      assert.equal(agentSessionBody.trustedWebUi, false)
      assert.equal(agentSessionBody.uiSessionToken, undefined)
      assert.equal(agentSessionRes.headers.get(UI_TOKEN_HEADER), null)

      // 3. Graph endpoint returns graph + runtime-observed loader summary
      const graphRes = await routes.get('/api/dsh-kernel-console.graph').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.graph?scope=all', {
          method: 'GET',
          headers: { host: '127.0.0.1:3083', 'sec-fetch-site': 'same-origin' },
        }),
      )
      assert.equal(graphRes.status, 200)
      const graphBody = await graphRes.json()
      assert.equal(graphBody.ok, true)
      assert.equal(graphBody.runtimeObservation.available, true)
      assert.equal(graphBody.runtimeObservation.totalLoaderEntries, 2)
      assert.equal(graphBody.runtimeObservation.evidenceSource, EVIDENCE_SOURCES.RUNTIME_OBSERVED)

      // 4. Preview endpoint returns ImpactPreviewResult with dual-mode comparison
      const previewRes = await routes.get('/api/dsh-kernel-console.preview').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            changedIds: ['@deepseek-ai/dsh-app-boot'],
            simulationMode: SIMULATION_MODES.TARGET_SLOT,
            scope: DISCOVERY_SCOPES.HOST,
          }),
        }),
      )
      assert.equal(previewRes.status, 200)
      const previewBody = await previewRes.json()
      assert.equal(previewBody.ok, true)
      assert.equal(previewBody.preview.executionMode, 'shell-reboot-233')

      // 5. Apply rejects missing token, cross-origin, and agent-marked requests with 403
      const noTokenRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ changedIds: ['@deepseek-ai/dsh-tools'] }),
        }),
      )
      assert.equal(noTokenRes.status, 403)

      const crossOriginRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'https://evil.example',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ changedIds: ['@deepseek-ai/dsh-tools'] }),
        }),
      )
      assert.equal(crossOriginRes.status, 403)

      const agentSpoofRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            'x-dsh-tool-call': 'tc-1',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ changedIds: ['@deepseek-ai/dsh-tools'] }),
        }),
      )
      assert.equal(agentSpoofRes.status, 403)

      // 6. Verified same-origin Web UI apply returns structured 501 DRY_RUN_ONLY
      const validApplyRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            previewId: 'prev-1',
            changedIds: ['@deepseek-ai/dsh-tools'],
          }),
        }),
      )
      assert.equal(validApplyRes.status, 501)
      const validApplyBody = await validApplyRes.json()
      assert.equal(validApplyBody.dryRunOnly, true)
      assert.equal(validApplyBody.error.code, 'DRY_RUN_ONLY')
    } finally {
      dispose()
    }
  })
})

describe('Live Activation-Slot Kernel Mode (Slice 3B)', () => {
  function createLiveKernelMockServer() {
    const routes = new Map()
    const connection = {
      fetch: {
        register(def) {
          routes.set(def.path, def)
          return () => routes.delete(def.path)
        },
      },
    }

    let pendingChanges = [
      {
        id: 'chg-tools-1',
        target: '@deepseek-ai/dsh-tools',
        source: 'hmr',
        files: ['/tmp/tools.js'],
        detectedAt: 1700000000000,
      },
    ]
    let pendingPlan = {
      planId: 'plan-live-slot-001',
      mode: 'slot-cutover',
      changedTargets: ['@deepseek-ai/dsh-tools'],
      decisions: [],
      cutoverSlots: [
        { service: 'tools', currentGenerationId: 1, inFlightOps: 0, providerId: 'tools' },
      ],
      protectedConsumers: ['agent-loop', 'tool-bash'],
      restartedEntries: ['tools'],
      shellRebootTriggers: [],
    }
    let toolsGen = 1
    let appliedCalls = []

    const mockCtx = {
      loader: {
        entries() {
          return [
            { id: 'tools', options: { name: '@deepseek-ai/dsh-tools', disabled: false }, fiber: { state: 2 } },
          ]
        },
      },
      kernel: {
        slots: {
          listOperationCapturedNames() {
            return ['tools', 'fs', 'llm']
          },
          listSlots() {
            return [
              {
                name: 'tools',
                granularity: 'operation-captured',
                activeGenerationId: toolsGen,
                inCutoverHold: false,
                consumerCount: 2,
                protectedConsumers: ['agent-loop', 'tool-bash'],
                generations: Array.from({ length: toolsGen }, (_, i) => ({
                  generationId: i + 1,
                  state: i + 1 === toolsGen ? 'active' : 'retired',
                  inFlightOps: 0,
                  activatedAt: 1700000000000 + i * 1000,
                  retiredAt: i + 1 === toolsGen ? undefined : 1700000001000,
                  providerName: 'tools',
                })),
              },
            ]
          },
        },
        getPendingChanges() {
          return pendingChanges
        },
        getPendingPlan() {
          return pendingPlan
        },
        async applyTransition(planId, options) {
          appliedCalls.push({ planId, options })
          const prev = toolsGen
          toolsGen += 1
          pendingChanges = []
          pendingPlan = undefined
          return {
            planId,
            mode: 'slot-cutover',
            status: 'applied',
            cutovers: [
              {
                service: 'tools',
                previousGenerationId: prev,
                nextGenerationId: toolsGen,
                inFlightOpsOnPrevious: 0,
                protectedConsumers: ['agent-loop', 'tool-bash'],
                reason: 'provider-replace',
                timestamp: Date.now(),
              },
            ],
            protectedConsumers: ['agent-loop', 'tool-bash'],
            restartedEntries: ['tools'],
          }
        },
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
      onExit: () => {},
    })
    service._cache.set(DISCOVERY_SCOPES.ALL, realGraph)
    service._cache.set(DISCOVERY_SCOPES.HOST, realGraph)
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })
    return { routes, dispose, appliedCalls }
  }

  it('exposes live slots, pendingChanges, truthful live-slot preview, and executes real applyTransition', async () => {
    const { routes, dispose, appliedCalls } = createLiveKernelMockServer()
    try {
      // 1. Session reports applyEnabled=true, liveSlotServices=['tools'], and pendingChanges
      const sessRes = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3084/api/dsh-kernel-console.session', {
          method: 'GET',
          headers: { host: '127.0.0.1:3084', origin: 'http://127.0.0.1:3084', 'sec-fetch-site': 'same-origin' },
        }),
      )
      assert.equal(sessRes.status, 200)
      const sessBody = await sessRes.json()
      assert.equal(sessBody.applyEnabled, true)
      assert.equal(sessBody.mode, 'live-kernel')
      assert.deepEqual(sessBody.liveSlotServices, ['tools'])
      assert.equal(sessBody.pendingChanges.length, 1)
      assert.equal(sessBody.pendingPlan.planId, 'plan-live-slot-001')
      const token = sessBody.uiSessionToken

      // 2. Graph runtimeObservation carries real slots and pendingChanges
      const graphRes = await routes.get('/api/dsh-kernel-console.graph').fetch(
        new Request('http://127.0.0.1:3084/api/dsh-kernel-console.graph?scope=all', {
          method: 'GET',
          headers: { host: '127.0.0.1:3084', 'sec-fetch-site': 'same-origin' },
        }),
      )
      const graphBody = await graphRes.json()
      assert.equal(graphBody.runtimeObservation.applyEnabled, true)
      assert.equal(graphBody.runtimeObservation.slots.length, 1)
      assert.equal(graphBody.runtimeObservation.slots[0].name, 'tools')
      assert.equal(graphBody.runtimeObservation.slots[0].generationId, 1)
      assert.equal(graphBody.runtimeObservation.pendingChanges.length, 1)

      // 3. Preview without explicit simulationMode faithfully lights green cut gates ONLY for live slots ('tools')
      const livePrevRes = await routes.get('/api/dsh-kernel-console.preview').fetch(
        new Request('http://127.0.0.1:3084/api/dsh-kernel-console.preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            changedIds: ['@deepseek-ai/dsh-tools'],
            scope: DISCOVERY_SCOPES.HOST,
          }),
        }),
      )
      const livePrevBody = await livePrevRes.json()
      assert.equal(livePrevBody.ok, true)
      assert.equal(livePrevBody.preview.executionMode, 'slot-cutover')
      assert.ok(livePrevBody.preview.counts.cutGateCount > 0)
      assert.ok(livePrevBody.preview.counts.cutoverProtected > 0)
      assert.ok(livePrevBody.preview.cutGates.every((g) => g.capability === 'tools' && g.liveSlot === true))
      assert.ok(livePrevBody.preview.cutGates.every((g) => g.evidenceSource === EVIDENCE_SOURCES.RUNTIME_OBSERVED))

      // 4. Apply with valid token executes real ctx.kernel.applyTransition(planId) and advances generation 1 -> 2
      const applyRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3084/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3084',
            origin: 'http://127.0.0.1:3084',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ planId: 'plan-live-slot-001' }),
        }),
      )
      assert.equal(applyRes.status, 200)
      const applyBody = await applyRes.json()
      assert.equal(applyBody.ok, true)
      assert.equal(applyBody.receipt.status, 'applied')
      assert.equal(applyBody.receipt.cutovers[0].previousGenerationId, 1)
      assert.equal(applyBody.receipt.cutovers[0].nextGenerationId, 2)
      assert.equal(applyBody.slots[0].generationId, 2)
      assert.equal(applyBody.slots[0].cutoverCount, 1)
      assert.equal(applyBody.pendingChanges.length, 0)
      assert.equal(appliedCalls.length, 1)
      assert.equal(appliedCalls[0].planId, 'plan-live-slot-001')

      // 5. Subsequent apply with no pending plan returns 409 NO_PENDING_TRANSITION
      const emptyApplyRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3084/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3084',
            origin: 'http://127.0.0.1:3084',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
      )
      assert.equal(emptyApplyRes.status, 409)
    } finally {
      dispose()
    }
  })

  it('forwards selectedChangeIds for selective hot reload and retains unselected pendingChanges', async () => {
    const routes = new Map()
    const connection = {
      fetch: {
        register(def) {
          routes.set(def.path, def)
          return () => routes.delete(def.path)
        },
      },
    }

    let pendingChanges = [
      { id: 'chg-tools', target: '@deepseek-ai/dsh-tools', source: 'hmr', files: ['tools.js'] },
      { id: 'chg-alpha', target: '@local/alpha', source: 'hmr', files: ['alpha.js'] },
    ]
    let pendingPlan = {
      planId: 'plan-subset-all',
      mode: 'cordis-cascade-reload',
      changedTargets: ['@deepseek-ai/dsh-tools', '@local/alpha'],
    }
    const recordedOptions = []

    const mockCtx = {
      kernel: {
        slots: {
          listSlots() { return [] },
          listOperationCapturedNames() { return ['tools'] },
        },
        getPendingChanges() { return pendingChanges },
        getPendingPlan() { return pendingPlan },
        async applyTransition(planId, options) {
          recordedOptions.push({ planId, options })
          const selected = options?.selectedChangeIds || pendingChanges.map((c) => c.id)
          const selectedSet = new Set(selected)
          pendingChanges = pendingChanges.filter((c) => !selectedSet.has(c.id) && !selectedSet.has(c.target))
          pendingPlan = pendingChanges.length > 0
            ? {
                planId: 'plan-remaining',
                mode: 'cordis-cascade-reload',
                changedTargets: pendingChanges.map((c) => c.target),
              }
            : null
          return {
            planId: 'plan-subset-applied',
            mode: 'slot-cutover',
            status: 'applied',
            cutovers: [],
            protectedConsumers: [],
            restartedEntries: [],
          }
        },
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
    })
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })

    try {
      const sessRes = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', {
          method: 'GET',
          headers: { host: '127.0.0.1:3083', 'sec-fetch-site': 'same-origin' },
        }),
      )
      const { uiSessionToken: token } = await sessRes.json()

      // Empty selection returns 400 EMPTY_SELECTION
      const badRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ selectedChangeIds: [] }),
        }),
      )
      assert.equal(badRes.status, 400)

      // Subset apply forwards selectedChangeIds and keeps unselected entry pending
      const subRes = await routes.get('/api/dsh-kernel-console.apply').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.apply', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            planId: 'plan-subset-all',
            selectedChangeIds: ['chg-tools'],
          }),
        }),
      )
      assert.equal(subRes.status, 200)
      const subBody = await subRes.json()
      assert.equal(subBody.ok, true)
      assert.deepEqual(recordedOptions[0].options.selectedChangeIds, ['chg-tools'])
      assert.equal(subBody.pendingChanges.length, 1)
      assert.equal(subBody.pendingChanges[0].id, 'chg-alpha')
      assert.equal(subBody.pendingPlan.planId, 'plan-remaining')
    } finally {
      dispose()
    }
  })
})
