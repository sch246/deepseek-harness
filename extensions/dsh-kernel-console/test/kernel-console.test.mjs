import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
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
  createDefaultPolicy,
  evaluateAutoReloadEligibility,
} from '../src/host/policy.js'
import { createKernelUpdateTool } from '../src/host/tools.js'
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
          if (routes.has(def.path)) {
            throw new Error(`Fetch route ${def.path} is already registered`)
          }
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
          if (routes.has(def.path)) {
            throw new Error(`Fetch route ${def.path} is already registered`)
          }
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
          if (routes.has(def.path)) {
            throw new Error(`Fetch route ${def.path} is already registered`)
          }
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

  it('supports active disk probing via GET .session?probe=1 and POST .probe', async () => {
    const routes = new Map()
    const connection = {
      fetch: {
        register(spec) {
          if (routes.has(spec.path)) {
            throw new Error(`Fetch route ${spec.path} is already registered`)
          }
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    }

    let probeCalls = 0
    let pendingChanges = []
    const mockCtx = {
      hmr: {
        async probeDiskChanges() {
          probeCalls += 1
          pendingChanges = [
            {
              id: 'chg-hmr',
              target: '@deepseek-ai/dsh-hmr',
              source: 'hmr',
              files: ['file:///root/dsh/worktrees/dsh-prod-integrated/packages/boot/hmr/lib/index.js'],
              detectedAt: 1700000000000,
            },
          ]
          return {
            scannedCount: 120,
            staleUrls: ['file:///root/dsh/worktrees/dsh-prod-integrated/packages/boot/hmr/lib/index.js'],
            newlyRecordedUrls: probeCalls === 1 ? ['file:///root/dsh/worktrees/dsh-prod-integrated/packages/boot/hmr/lib/index.js'] : [],
            recordedTargets: probeCalls === 1 ? ['@deepseek-ai/dsh-hmr'] : [],
            durationMs: 2,
          }
        },
      },
      kernel: {
        slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
        getPendingChanges: () => pendingChanges,
        getPendingPlan: () =>
          pendingChanges.length > 0
            ? {
                planId: 'plan-probed',
                mode: 'shell-reboot-233',
                changedTargets: ['@deepseek-ai/dsh-hmr'],
                decisions: [],
                cutoverSlots: [],
                protectedConsumers: [],
                restartedEntries: [],
                shellRebootTriggers: [{ target: '@deepseek-ai/dsh-hmr', reason: 'external' }],
              }
            : null,
        applyTransition: async () => ({ status: 'applied' }),
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
    })
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })

    try {
      // Plain GET .session does NOT trigger probing
      const res0 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', { method: 'GET' }),
      )
      const body0 = await res0.json()
      assert.equal(probeCalls, 0)
      assert.equal(body0.pendingChanges.length, 0)

      // GET .session?probe=1 triggers active probe before returning session snapshot
      const res1 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session?probe=1', { method: 'GET' }),
      )
      const body1 = await res1.json()
      assert.equal(probeCalls, 1)
      assert.equal(body1.probeSupported, true)
      assert.equal(body1.lastProbe.scannedCount, 120)
      assert.equal(body1.pendingChanges.length, 1)
      assert.equal(body1.pendingChanges[0].target, '@deepseek-ai/dsh-hmr')
      assert.equal(body1.pendingPlan.planId, 'plan-probed')

      // POST .probe runs on demand and returns updated snapshot
      const res2 = await routes.get('/api/dsh-kernel-console.probe').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.probe', { method: 'POST', body: '{}' }),
      )
      const body2 = await res2.json()
      assert.equal(res2.status, 200)
      assert.equal(probeCalls, 2)
      assert.equal(body2.ok, true)
      assert.equal(body2.supported, true)
      assert.equal(body2.probe.newlyRecordedUrls.length, 0)
      assert.equal(body2.pendingChanges.length, 1)
    } finally {
      dispose()
    }
  })

  it('persists customizable probe/auto-reload policy (default OFF), guards policy writes, throttles auto-probe, and enforces auto-reload rules', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-policy-'))
    const policyPath = path.join(tmpDir, 'kernel-console-policy.json')
    const routes = new Map()
    const connection = {
      fetch: {
        register(spec) {
          if (routes.has(spec.path)) {
            throw new Error(`Fetch route ${spec.path} is already registered`)
          }
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    }

    let probeCalls = 0
    let applyCalls = 0
    const pendingListeners = new Set()
    let pendingChanges = []
    let pendingPlan = null

    const mockCtx = {
      hmr: {
        async probeDiskChanges() {
          probeCalls += 1
          return {
            scannedCount: 50,
            staleUrls: [],
            newlyRecordedUrls: [],
            recordedTargets: [],
            durationMs: 1,
          }
        },
      },
      kernel: {
        slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
        getPendingChanges: () => pendingChanges,
        getPendingPlan: () => pendingPlan,
        onPendingChange(fn) {
          pendingListeners.add(fn)
          return () => pendingListeners.delete(fn)
        },
        async applyTransition(planId) {
          applyCalls += 1
          pendingChanges = []
          pendingPlan = null
          return { planId, status: 'applied', mode: 'slot-cutover' }
        },
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
      policyPath,
    })
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })

    try {
      // Defaults: auto-reload OFF, open probe ON, foreground poll OFF, agent updates OPEN by default
      const def = createDefaultPolicy()
      assert.equal(def.autoReload.enabled, false)
      assert.equal(def.probe.onOpenAndRefresh, true)
      assert.equal(def.probe.onForegroundPoll, false)
      assert.equal(def.agentControl.allowProbe, true)
      assert.equal(def.agentControl.allowApply, true)
      assert.equal(def.agentControl.allowRollout, true)

      // Pure evaluator checks
      assert.equal(
        evaluateAutoReloadEligibility({
          policy: def,
          pendingChanges: [{ target: 'tools', files: [] }],
          pendingPlan: { mode: 'slot-cutover' },
        }).reason,
        'auto-reload-disabled',
      )
      const enabledPolicy = {
        ...def,
        autoReload: { ...def.autoReload, enabled: true, excludeTargets: ['dsh-acp-adapter'] },
      }
      assert.equal(
        evaluateAutoReloadEligibility({
          policy: enabledPolicy,
          pendingChanges: [{ target: 'tools', files: [] }],
          pendingPlan: { mode: 'slot-cutover' },
        }).action,
        'apply',
      )
      assert.equal(
        evaluateAutoReloadEligibility({
          policy: enabledPolicy,
          pendingChanges: [{ target: 'tools', files: [] }],
          pendingPlan: { mode: 'cordis-cascade-reload' },
        }).reason,
        'cascade-reload-disallowed',
      )
      assert.equal(
        evaluateAutoReloadEligibility({
          policy: enabledPolicy,
          pendingChanges: [{ target: 'dsh-acp-adapter', files: [] }],
          pendingPlan: { mode: 'slot-cutover' },
        }).reason,
        'excluded-target:dsh-acp-adapter',
      )
      assert.equal(
        evaluateAutoReloadEligibility({
          policy: enabledPolicy,
          pendingChanges: [{ target: 'tools', files: [] }],
          pendingPlan: { mode: 'slot-cutover' },
          hasBlockerPenetration: true,
        }).reason,
        'blocker-penetration',
      )

      // Trusted session obtains UI token & auto-probe throttling works
      const sess1 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session?probe=1', {
          method: 'GET',
          headers: { host: '127.0.0.1:3083', 'sec-fetch-site': 'same-origin' },
        }),
      )
      const body1 = await sess1.json()
      const token = body1.uiSessionToken
      assert.equal(probeCalls, 1)
      assert.equal(body1.probeThrottled, false)
      assert.equal(body1.policy.autoReload.enabled, false)

      // Immediate second auto-probe is throttled, whereas explicit POST .probe forces fresh scan
      const sess2 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session?probe=1', {
          method: 'GET',
          headers: { host: '127.0.0.1:3083', 'sec-fetch-site': 'same-origin' },
        }),
      )
      const body2 = await sess2.json()
      assert.equal(probeCalls, 1)
      assert.equal(body2.probeThrottled, true)

      await routes.get('/api/dsh-kernel-console.probe').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.probe', { method: 'POST', body: '{}' }),
      )
      assert.equal(probeCalls, 2)

      // When agentControl.allowProbe is disabled, agent/untrusted HTTP probe is blocked while trusted Web UI still works
      service.updatePolicy({ agentControl: { allowProbe: false } })
      const blockedHttpProbe = await routes.get('/api/dsh-kernel-console.probe').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.probe', {
          method: 'POST',
          headers: { 'x-dsh-agent': 'lead' },
          body: '{}',
        }),
      )
      assert.equal(blockedHttpProbe.status, 403)
      assert.equal(probeCalls, 2)

      const blockedSessProbe = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session?probe=1', {
          method: 'GET',
          headers: { 'x-dsh-agent': 'lead' },
        }),
      )
      const blockedSessBody = await blockedSessProbe.json()
      assert.equal(blockedSessBody.probeDenied, true)
      assert.equal(probeCalls, 2)

      const trustedUiProbe = await routes.get('/api/dsh-kernel-console.probe').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.probe', {
          method: 'POST',
          headers: { host: '127.0.0.1:3083', 'sec-fetch-site': 'same-origin' },
          body: '{}',
        }),
      )
      assert.equal(trustedUiProbe.status, 200)
      assert.equal(probeCalls, 3)
      service.updatePolicy({ agentControl: { allowProbe: true } })

      // Agent request cannot mutate policy (403)
      const agentRes = await routes.get('/api/dsh-kernel-console.policy').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.policy', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            'x-dsh-agent': 'lead',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ autoReload: { enabled: true } }),
        }),
      )
      assert.equal(agentRes.status, 403)

      // Trusted Web UI updates policy & persists to disk
      const updRes = await routes.get('/api/dsh-kernel-console.policy').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.policy', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3083',
            origin: 'http://127.0.0.1:3083',
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            policy: {
              probe: { onForegroundPoll: true },
              autoReload: {
                enabled: true,
                settleMs: 300,
                allowSlotCutover: true,
                blockOnBlockerPenetration: false,
                blockOnConflict: false,
              },
            },
          }),
        }),
      )
      assert.equal(updRes.status, 200)
      const updBody = await updRes.json()
      assert.equal(updBody.policy.probe.onForegroundPoll, true)
      assert.equal(updBody.policy.autoReload.enabled, true)
      assert.equal(fs.existsSync(policyPath), true)

      // Trigger pending change -> after settleMs, auto-reload applies slot-cutover automatically
      pendingChanges = [{ id: 'chg-1', target: 'tools', files: [] }]
      pendingPlan = { planId: 'plan-auto-1', mode: 'slot-cutover', changedTargets: ['tools'] }
      for (const fn of pendingListeners) fn({ pendingChanges, plan: pendingPlan })

      await new Promise((r) => setTimeout(r, 420))
      assert.equal(applyCalls, 1)
      assert.equal(service.getLastAutoReload()?.status, 'applied')
      assert.equal(service.getLastAutoReload()?.mode, 'slot-cutover')
    } finally {
      dispose()
      service.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('exposes kernel_update Agent tool (open by default) for selective partial updates and respects policy revocation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-agent-tool-'))
    const policyPath = path.join(tmpDir, 'kernel-console-policy.json')
    const appliedSelections = []
    let pendingChanges = [
      { id: 'chg-ctx', target: 'dsh-context-os', source: 'hmr', files: ['file:///ctx/index.js'] },
      { id: 'chg-tree', target: 'dsh-workspace-node-tree', source: 'hmr', files: ['file:///tree/graph.js'] },
    ]

    const mockCtx = {
      hmr: {
        async probeDiskChanges() {
          return { scannedCount: 80, staleUrls: [], newlyRecordedUrls: [], recordedTargets: [], durationMs: 1 }
        },
        async applyPending(_planId, options) {
          appliedSelections.push(options.selectedChangeIds)
          const sel = new Set(options.selectedChangeIds || [])
          pendingChanges = pendingChanges.filter((c) => !sel.has(c.id) && !sel.has(c.target))
          return { planId: 'plan-partial', status: 'applied', mode: 'slot-cutover' }
        },
      },
      kernel: {
        slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
        getPendingChanges: () => pendingChanges,
        getPendingPlan: () =>
          pendingChanges.length > 0
            ? { planId: 'plan-all', mode: 'slot-cutover', changedTargets: pendingChanges.map((c) => c.target) }
            : null,
        applyTransition: async () => ({ status: 'applied' }),
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
      policyPath,
    })
    const tool = createKernelUpdateTool(service)

    try {
      // Agent can inspect & probe by default
      const st = await tool.execute({ action: 'status' }, { agent: { name: 'lead' } })
      assert.equal(st.data.ok, true)
      assert.equal(st.data.pendingChanges.length, 2)

      const pr = await tool.execute({ action: 'probe' }, { agent: { name: 'lead' } })
      assert.equal(pr.data.ok, true)
      assert.equal(pr.data.supported, true)

      // Agent selectively applies ONLY dsh-context-os (by target name) leaving dsh-workspace-node-tree pending
      const ap = await tool.execute(
        { action: 'apply', selectedChangeIds: ['dsh-context-os'], reason: 'update context-os only' },
        { agent: { name: 'lead' } },
      )
      assert.equal(ap.data.ok, true)
      assert.deepEqual(appliedSelections[0], ['chg-ctx'])
      assert.equal(ap.data.remainingPendingChanges.length, 1)
      assert.equal(ap.data.remainingPendingChanges[0].target, 'dsh-workspace-node-tree')
      assert.equal(service.getRecentAgentActions().length, 1)
      assert.equal(service.getRecentAgentActions()[0].actor, 'lead')

      // If user disables agent apply in policy, Agent apply is rejected cleanly
      service.updatePolicy({ agentControl: { allowApply: false } })
      const blocked = await tool.execute(
        { action: 'apply', selectedChangeIds: ['dsh-workspace-node-tree'] },
        { agent: { name: 'lead' } },
      )
      assert.equal(blocked.data.ok, false)
      assert.equal(blocked.data.code, 'AGENT_APPLY_DISABLED')
      assert.equal(pendingChanges.length, 1)
    } finally {
      service.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('safely reads loader and hmr when child Cordis context throws on uninjected direct property getters', async () => {
    const loader = {
      entries: () => [
        { id: 'entry-ok', options: { name: 'ok', disabled: false }, fiber: { state: 2 } },
        { id: 'entry-bad', options: { name: 'bad', disabled: false }, fiber: { state: 3 } },
      ],
    }
    const hmr = {
      async probeDiskChanges() {
        return { scannedCount: 12, staleUrls: [], newlyRecordedUrls: [], recordedTargets: [], durationMs: 2 }
      },
    }
    const rootServices = new Map([
      ['loader', loader],
      ['hmr', hmr],
    ])
    const strictCtx = {
      root: {
        get: (name) => rootServices.get(name) ?? null,
      },
      get loader() {
        throw new Error('cannot get property "loader" without inject')
      },
      get hmr() {
        throw new Error('cannot get property "hmr" without inject')
      },
      get kernel() {
        throw new Error('cannot get property "kernel" without inject')
      },
    }

    const service = new KernelConsoleService({
      ctx: strictCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
      policyPath: false,
    })

    try {
      const info = service.getKernelSessionInfo()
      assert.deepEqual(info.failedEntries, ['entry-bad'])
      assert.equal(info.blueGreenNeeded.needed, true)
      assert.equal(info.blueGreenNeeded.reasons[0].code, 'failed-entries')
      const probe = await service.probeDiskChanges({ force: true })
      assert.equal(probe.supported, true)
      assert.equal(probe.probe.scannedCount, 12)
    } finally {
      service.dispose()
    }
  })

  it('reloads manually selected Host plugins in-place via POST .reload and guards 233 boundaries', async () => {
    const routes = new Map()
    const connection = {
      fetch: {
        register(spec) {
          if (routes.has(spec.path)) throw new Error(`Fetch route ${spec.path} is already registered`)
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    }

    const updatedEntries = []
    let cutoverRuns = 0
    const mockCtx = {
      loader: {
        entries: () => [
          {
            id: 'include:dsh-kernel-console',
            options: { name: '@local/dsh-kernel-console', disabled: false, config: { k: 1 } },
            fiber: {
              state: 2,
              async update(cfg, noSave) {
                updatedEntries.push({ cfg, noSave })
              },
            },
          },
        ],
        async await() {},
      },
      kernel: {
        slots: {
          listSlots: () => [],
          listOperationCapturedNames: () => [],
          async runAtomicCutover(fn) {
            cutoverRuns += 1
            await fn()
          },
        },
        getPendingChanges: () => [],
        getPendingPlan: () => null,
        applyTransition: async () => ({ status: 'applied' }),
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: DEFAULT_PROFILE_PATH,
      engineRoot: DEFAULT_ENGINE_ROOT,
      policyPath: false,
    })
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })

    try {
      const sRes = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', {
          method: 'GET',
          headers: { 'sec-fetch-site': 'same-origin' },
        }),
      )
      const token = sRes.headers.get(UI_TOKEN_HEADER)
      assert.ok(token)

      // Unauthenticated reload is rejected 403
      const denied = await routes.get('/api/dsh-kernel-console.reload').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.reload', {
          method: 'POST',
          body: JSON.stringify({ nodeIds: ['host:@local/dsh-kernel-console'] }),
        }),
      )
      assert.equal(denied.status, 403)

      // Trusted UI reload succeeds in-place inside atomic cutover
      const okRes = await routes.get('/api/dsh-kernel-console.reload').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.reload', {
          method: 'POST',
          headers: {
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
          },
          body: JSON.stringify({ nodeIds: ['host:@local/dsh-kernel-console'] }),
        }),
      )
      const okJson = await okRes.json()
      assert.equal(okRes.status, 200)
      assert.equal(okJson.ok, true)
      assert.deepEqual(okJson.reloadedEntries, ['include:dsh-kernel-console'])
      assert.equal(cutoverRuns, 1)
      assert.equal(updatedEntries.length, 1)
      assert.equal(updatedEntries[0].noSave, true)
    } finally {
      dispose()
      service.dispose()
    }
  })

  it('registers live-update systemPrompt guidance via apply() only when live kernel applyEnabled is true', async () => {
    const { apply } = await import('../index.js')
    const sections = []
    const effects = []
    const makeCtx = (withLiveKernel) => ({
      ...(withLiveKernel
        ? {
            kernel: {
              slots: { listSlots: () => [] },
              applyTransition: async () => ({ status: 'applied' }),
              getPendingChanges: () => [],
              getPendingPlan: () => null,
            },
          }
        : {}),
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') effects.push(dispose)
      },
      inject(deps, cb) {
        if (deps.includes('systemPrompt')) cb(this)
      },
      systemPrompt: {
        getSectionOrder: (name) => (name === 'WEB_SURFACE' ? 500 : 100),
        section(spec) {
          sections.push(spec)
          return () => {}
        },
      },
    })

    try {
      await apply(makeCtx(true), { policyPath: false })
      await apply(makeCtx(false), { policyPath: false })
      assert.equal(sections.length, 2)
      assert.equal(sections[0].name, 'kernel-console:live-update')
      assert.equal(sections[0].order, 501)
      assert.match(sections[0].text(), /kernel_update\(action="probe"\)/)
      assert.match(sections[0].text(), /selectedChangeIds/)
      assert.match(sections[0].text(), /kernel_update\(action="rollout"\)/)
      // Read-only instance emits empty prompt section
      assert.equal(sections[1].text(), '')
    } finally {
      for (const fn of effects) fn()
    }
  })

  it('reports live native + external running sessions via internal.drain-status (token-gated)', async () => {
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-drain-token-987654321'
    const listeners = new Map()
    const nativeAgents = [
      { id: 'session-native-busy', status: 'running' },
      { id: 'session-native-idle', status: 'idle' },
    ]
    const externalObservedRunning = new Set(['session-acp-running'])
    const mockCtx = {
      agents: { list: () => nativeAgents },
      sessionController: { externalObservedRunning },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event).add(fn)
        return () => listeners.get(event)?.delete(fn)
      },
      emit(event, ...args) {
        for (const fn of listeners.get(event) || []) fn(...args)
      },
    }
    const service = new KernelConsoleService({ ctx: mockCtx, policyPath: false })
    const routes = new Map()
    const fakeConnection = {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    }
    const dispose = registerKernelConsoleHttpRoutes(fakeConnection, { service })
    try {
      const route = routes.get('/api/dsh-kernel-console.internal.drain-status')
      assert.ok(route, 'Expected internal.drain-status route')

      // Missing/wrong token is rejected 403
      const denied = await route.fetch(new Request('http://127.0.0.1:13687/api/dsh-kernel-console.internal.drain-status'))
      assert.equal(denied.status, 403)

      // Authorized call returns both native and external running sessions
      const res1 = await route.fetch(
        new Request('http://127.0.0.1:13687/api/dsh-kernel-console.internal.drain-status', {
          headers: { 'x-dsh-gen-control-token': 'test-drain-token-987654321' },
        }),
      )
      assert.equal(res1.status, 200)
      const body1 = await res1.json()
      assert.equal(body1.runningSessions, 2)
      assert.equal(body1.nativeRunningCount, 1)
      assert.equal(body1.externalRunningCount, 1)
      assert.deepEqual(body1.runningSessionIds, ['session-acp-running', 'session-native-busy'])

      // Event-driven api-session/status updates track additional running sessions and clear on stop
      mockCtx.emit('api-session/status', 'session-event-busy', true)
      assert.equal(service.getDrainStatus().runningSessions, 3)

      nativeAgents[0].status = 'idle'
      externalObservedRunning.delete('session-acp-running')
      mockCtx.emit('api-session/status', 'session-event-busy', false)
      assert.equal(service.getDrainStatus().runningSessions, 0)
      assert.deepEqual(service.getDrainStatus().runningSessionIds, [])
    } finally {
      dispose()
      service.dispose()
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
    }
  })
})

describe('Dual-Generation Gateway Drain Safety (gateway.mjs)', () => {
  it('matches canonical realpath session.lock targets behind symlinked DSH_INSTANCE_DIR', async () => {
    const { matchesHomeLockTarget, resolveCanonicalDir } = await import('../../gateway/gateway.mjs')
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-symlink-'))
    try {
      const realHome = path.join(tmpRoot, 'prod-0.2.2-rc.5', 'home')
      const linkDir = path.join(tmpRoot, 'current')
      fs.mkdirSync(realHome, { recursive: true })
      fs.symlinkSync(path.join(tmpRoot, 'prod-0.2.2-rc.5'), linkDir)

      const symlinkHome = path.join(linkDir, 'home')
      const canonicalHome = resolveCanonicalDir(symlinkHome)
      assert.equal(canonicalHome, fs.realpathSync(realHome))

      const kernelFdTarget = path.join(canonicalHome, 'sessions/--root-work--/session-1/session.lock')
      assert.equal(matchesHomeLockTarget(kernelFdTarget, [symlinkHome, canonicalHome]), true)
      // Sibling prefix must NOT falsely match
      const siblingTarget = `${canonicalHome}-backup/sessions/s1/session.lock`
      assert.equal(matchesHomeLockTarget(siblingTarget, [symlinkHome, canonicalHome]), false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('never retires a draining generation while runningSessions > 0 even when activeWs drops to 0', async () => {
    const { evaluateDrainRetireDecision } = await import('../../gateway/gateway.mjs')

    // Exact regression for bolt-ops Turn 72: browser tabs refreshed (activeWs=0),
    // but an in-flight turn is still running (runningSessions=1) -> MUST wait!
    const d1 = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 9,
      drainProbeUnsupported: false,
      lastDrainProbeOk: true,
      runningSessions: 1,
      drainedMs: 65_000,
      graceTimeoutMs: 1_800_000,
      idleSince: 1000,
      now: 10_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(d1.action, 'wait')
    assert.equal(d1.busy, true)
    assert.equal(d1.nextIdleSince, null)

    // Fail-closed when drain-status probe has not succeeded yet
    const d2 = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 0,
      drainProbeUnsupported: false,
      lastDrainProbeOk: false,
      runningSessions: null,
      drainedMs: 10_000,
      graceTimeoutMs: 1_800_000,
      idleSince: null,
      now: 20_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(d2.action, 'wait')
    assert.equal(d2.busy, true)

    // Once runningSessions === 0 and activeWs === 0, idle cached session.lock fds do NOT stall drain
    const d3 = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 9,
      drainProbeUnsupported: false,
      lastDrainProbeOk: true,
      runningSessions: 0,
      drainedMs: 70_000,
      graceTimeoutMs: 1_800_000,
      idleSince: null,
      now: 100_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(d3.action, 'wait')
    assert.equal(d3.reason, 'debounce-start')
    assert.equal(d3.nextIdleSince, 100_000)

    const d4 = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 9,
      drainProbeUnsupported: false,
      lastDrainProbeOk: true,
      runningSessions: 0,
      drainedMs: 76_000,
      graceTimeoutMs: 1_800_000,
      idleSince: 100_000,
      now: 105_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(d4.action, 'retire')
    assert.equal(d4.reason, 'drained-clean')

    // Legacy fallback (404 on internal.drain-status) still respects canonical activeSessionLocks
    const d5 = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 2,
      drainProbeUnsupported: true,
      lastDrainProbeOk: false,
      runningSessions: null,
      drainedMs: 10_000,
      graceTimeoutMs: 1_800_000,
      idleSince: null,
      now: 10_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(d5.action, 'wait')
    assert.equal(d5.busy, true)

    // Grace timeout forces retirement cleanly
    const d6 = evaluateDrainRetireDecision({
      activeWs: 1,
      runningSessions: 1,
      lastDrainProbeOk: true,
      drainedMs: 1_800_000,
      graceTimeoutMs: 1_800_000,
    })
    assert.equal(d6.action, 'retire')
    assert.equal(d6.reason, 'grace-timeout-1800000ms')
  })
})
