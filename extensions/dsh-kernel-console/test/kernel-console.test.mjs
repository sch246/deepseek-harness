import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function createIsolatedFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-fixture-'))
  const engineRoot = path.join(root, 'engine')
  const profileDir = path.join(root, 'profile')
  const profilePath = path.join(profileDir, 'package.json')

  writeJson(path.join(engineRoot, 'packages/boot/app-boot/package.json'), {
    name: '@deepseek-ai/dsh-app-boot',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/index.ts' },
  })
  writeFile(
    path.join(engineRoot, 'packages/boot/app-boot/src/index.ts'),
    `export function boot() { return true }\n`,
  )

  writeJson(path.join(engineRoot, 'packages/core/tools/package.json'), {
    name: '@deepseek-ai/dsh-tools',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/index.ts' },
  })
  writeFile(
    path.join(engineRoot, 'packages/core/tools/src/index.ts'),
    `export class ToolsService { constructor(ctx) { ctx.provide('tools', this) } }\nexport function apply(ctx) { new ToolsService(ctx) }\n`,
  )

  writeJson(path.join(engineRoot, 'packages/core/session/package.json'), {
    name: '@deepseek-ai/dsh-session',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/index.ts' },
  })
  writeFile(
    path.join(engineRoot, 'packages/core/session/src/index.ts'),
    `export function apply(ctx) { ctx.provide('sessions', {}) }\n`,
  )

  writeJson(path.join(engineRoot, 'packages/core/consumer-a/package.json'), {
    name: '@local/fixture-consumer-a',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/index.ts' },
  })
  writeFile(
    path.join(engineRoot, 'packages/core/consumer-a/src/index.ts'),
    `export const inject = ['tools', 'sessions']\nexport function apply(ctx) { return ctx }\n`,
  )

  writeJson(path.join(engineRoot, 'packages/core/deep-coupled/package.json'), {
    name: '@local/fixture-deep-coupled',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/index.ts', './client': './src/client.ts' },
    dsh: { client: { inject: ['@local/fixture-browser-dep'] } },
  })
  writeFile(
    path.join(engineRoot, 'packages/core/deep-coupled/src/index.ts'),
    [
      `export const inject = ['tools']`,
      `export function apply(ctx) {`,
      `  ctx.on('internal/dispatch', () => {})`,
      `  ctx.on('internal/service', () => {})`,
      `  ctx.reflect.store`,
      `  const fiber = ctx.fiber`,
      `  fiber.entry`,
      `  fiber.assertActive()`,
      `  const sym = Context.filter`,
      `  return sym`,
      `}`,
      ``,
    ].join('\n'),
  )
  writeFile(
    path.join(engineRoot, 'packages/core/deep-coupled/src/client.ts'),
    `export const client = true\n`,
  )

  writeJson(path.join(engineRoot, 'packages/core/browser-dep/package.json'), {
    name: '@local/fixture-browser-dep',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './src/client.ts', './client': './src/client.ts' },
    dsh: { client: {} },
  })
  writeFile(
    path.join(engineRoot, 'packages/core/browser-dep/src/client.ts'),
    `export const dep = true\n`,
  )

  writeJson(path.join(engineRoot, 'packages/bundle/test-bundle/package.json'), {
    name: '@local/fixture-bundle',
    version: '0.0.0-test',
    type: 'module',
    exports: { '.': './cordis.patch.yml', './cordis.patch.yml': './cordis.patch.yml' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeFile(
    path.join(engineRoot, 'packages/bundle/test-bundle/cordis.patch.yml'),
    [
      `- insert:`,
      `    - id: app-boot`,
      `      name: '@deepseek-ai/dsh-app-boot'`,
      `    - id: tools`,
      `      name: '@deepseek-ai/dsh-tools'`,
      `    - id: session`,
      `      name: '@deepseek-ai/dsh-session'`,
      `    - id: fixture-consumer-a`,
      `      name: '@local/fixture-consumer-a'`,
      `    - id: fixture-deep-coupled`,
      `      name: '@local/fixture-deep-coupled'`,
      `    - id: fixture-browser-dep`,
      `      name: '@local/fixture-browser-dep'`,
      `      disabled: !!js process.env.DISABLE_OPTIONAL === '1'`,
      ``,
    ].join('\n'),
  )

  writeJson(profilePath, {
    name: 'test-profile',
    private: true,
    dsh: { profile: { bundles: ['@local/fixture-bundle'] } },
  })

  fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
  fs.symlinkSync(
    path.join(engineRoot, 'packages/bundle/test-bundle'),
    path.join(profileDir, 'node_modules/@local/fixture-bundle'),
  )
  const worktreeNodeModules = path.resolve(import.meta.dirname, '../../../node_modules')
  fs.symlinkSync(worktreeNodeModules, path.join(engineRoot, 'node_modules'))

  return {
    root,
    engineRoot,
    profilePath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

const fixture = createIsolatedFixture()
after(() => fixture.cleanup())

const fixtureGraph = buildDependencyGraph({
  profilePath: fixture.profilePath,
  engineRoot: fixture.engineRoot,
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

describe('Isolated Fixture Topology Scan', () => {
  it('expands fixture bundle, isolates host vs browser scopes, and reports honest blindSpots', () => {
    assert.equal(fixtureGraph.profile.declaredBundleCount, 1)
    assert.equal(fixtureGraph.profile.resolvedBundleCount, 1)
    assert.ok(fixtureGraph.nodes.some((n) => n.id === 'host:@deepseek-ai/dsh-tools'))
    assert.ok(fixtureGraph.nodes.some((n) => n.id === 'host:@deepseek-ai/dsh-session'))
    assert.ok(fixtureGraph.nodes.some((n) => n.id === 'host:@deepseek-ai/dsh-app-boot'))
    assert.ok(fixtureGraph.nodes.some((n) => n.id === 'browser:@local/fixture-deep-coupled'))
    assert.ok(fixtureGraph.nodes.some((n) => n.id === 'browser:@local/fixture-browser-dep'))

    for (const edge of fixtureGraph.edges) {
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

    assert.ok(fixtureGraph.blindSpots.length > 0, 'Expected !!js disabled expression to be recorded as blindSpot')
  })

  it('detects Cordis private penetrations and ranks fan-in hubs on isolated fixture', () => {
    const deepNode = fixtureGraph.nodes.find(
      (n) => n.scope === DISCOVERY_SCOPES.HOST && n.packageName === '@local/fixture-deep-coupled',
    )
    assert.ok(deepNode, 'Expected host:@local/fixture-deep-coupled node')
    const kinds = new Set(deepNode.penetrations.map((p) => p.kind))
    for (const expectedKind of [
      'internal/dispatch',
      'internal/service',
      'Context.filter',
      'ctx.reflect.store',
      'fiber.entry',
      'fiber.assertActive()',
    ]) {
      assert.ok(
        kinds.has(expectedKind),
        `Expected penetration "${expectedKind}" in fixture-deep-coupled, got ${[...kinds].join(', ')}`,
      )
    }
    assert.ok(deepNode.penetrationCounts.blocker >= 4)
    assert.ok(fixtureGraph.topFanInHubs.length >= 1)
    assert.equal(fixtureGraph.topFanInHubs[0].packageName, '@deepseek-ai/dsh-tools')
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
    const targets = ['@deepseek-ai/dsh-tools', '@local/fixture-deep-coupled']
    const baseline = JSON.stringify(
      previewImpact(fixtureGraph, targets, {
        simulationMode: SIMULATION_MODES.TARGET_SLOT,
        scope: DISCOVERY_SCOPES.ALL,
      }),
    )

    for (const seed of [11, 29, 73]) {
      const shuffledGraph = {
        ...fixtureGraph,
        nodes: seededShuffle(fixtureGraph.nodes, seed),
        edges: seededShuffle(fixtureGraph.edges, seed + 1),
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

    const reversedGraph = {
      ...fixtureGraph,
      nodes: [...fixtureGraph.nodes].reverse(),
      edges: [...fixtureGraph.edges].reverse(),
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
    const current = previewImpact(fixtureGraph, ['@deepseek-ai/dsh-tools'], {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      scope: DISCOVERY_SCOPES.HOST,
    })
    const target = previewImpact(fixtureGraph, ['@deepseek-ai/dsh-tools'], {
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

  it('dual-face deep-coupled fixture surfaces blocker penetrations and accurate foldedStableRoot', () => {
    const prev = previewImpact(fixtureGraph, ['@local/fixture-deep-coupled'], {
      simulationMode: SIMULATION_MODES.TARGET_SLOT,
      scope: DISCOVERY_SCOPES.ALL,
    })
    assert.ok(prev.changedIds.includes('host:@local/fixture-deep-coupled'))
    assert.ok(prev.changedIds.includes('browser:@local/fixture-deep-coupled'))
    assert.ok(prev.counts.blockerPenetrationsInClosure >= 4)
    assert.equal(
      prev.foldedStableRoot.count + prev.affectedNodes.length + prev.advisoryHints.length,
      prev.counts.totalInScope,
    )
  })

  it('@deepseek-ai/dsh-session previews its host dependency closure accurately', () => {
    const prev = previewImpact(fixtureGraph, ['@deepseek-ai/dsh-session'], {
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
    const current = previewImpact(fixtureGraph, ['@deepseek-ai/dsh-app-boot'], {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      scope: DISCOVERY_SCOPES.HOST,
    })
    const target = previewImpact(fixtureGraph, ['@deepseek-ai/dsh-app-boot'], {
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
      policyPath: false,
    })
    service._cache.set(DISCOVERY_SCOPES.ALL, fixtureGraph)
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
      policyPath: false,
      onExit: () => {},
    })
    service._cache.set(DISCOVERY_SCOPES.ALL, fixtureGraph)
    service._cache.set(DISCOVERY_SCOPES.HOST, fixtureGraph)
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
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

  it('routes active disk probe triggers via GET .session?probe=1 and POST .probe', async () => {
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
    const mockCtx = {
      hmr: {
        async probeDiskChanges() {
          probeCalls += 1
          return {
            scannedCount: 1,
            staleUrls: [],
            newlyRecordedUrls: [],
            recordedTargets: [],
            durationMs: 1,
          }
        },
      },
      kernel: {
        slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
        getPendingChanges: () => [],
        getPendingPlan: () => null,
        applyTransition: async () => ({ status: 'applied' }),
      },
    }

    const service = new KernelConsoleService({
      ctx: mockCtx,
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
      policyPath: false,
    })
    const dispose = registerKernelConsoleHttpRoutes(connection, { service })

    try {
      // Plain GET .session does NOT trigger probing
      const res0 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session', { method: 'GET' }),
      )
      assert.equal(res0.status, 200)
      assert.equal(probeCalls, 0)

      // GET .session?probe=1 triggers active probe before returning session snapshot
      const res1 = await routes.get('/api/dsh-kernel-console.session').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.session?probe=1', { method: 'GET' }),
      )
      const body1 = await res1.json()
      assert.equal(probeCalls, 1)
      assert.equal(body1.probeSupported, true)

      // POST .probe forces a fresh scan even within throttle window
      const res2 = await routes.get('/api/dsh-kernel-console.probe').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.probe', { method: 'POST', body: '{}' }),
      )
      const body2 = await res2.json()
      assert.equal(res2.status, 200)
      assert.equal(body2.ok, true)
      assert.equal(body2.supported, true)
      assert.equal(probeCalls, 2)
    } finally {
      dispose()
      service.dispose()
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
      policyPath: false,
    })

    try {
      const info = service.getKernelSessionInfo()
      assert.deepEqual(info.failedEntries, ['entry-bad'])
      assert.equal(info.blueGreenNeeded.needed, true)
      assert.equal(info.blueGreenNeeded.reasons[0].code, 'failed-entries')
      const probe = await service.probeDiskChanges({ force: true })
      assert.equal(probe.supported, true)
    } finally {
      service.dispose()
    }
  })

  it('reloads manually selected Host plugins in-place via POST .reload and guards 233 boundaries with 409', async () => {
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
            id: 'fixture-consumer-a',
            options: { name: '@local/fixture-consumer-a', disabled: false, config: { k: 1 } },
            fiber: {
              state: 2,
              async update(cfg, noSave) {
                updatedEntries.push({ cfg, noSave })
              },
            },
          },
          {
            id: 'app-boot',
            options: { name: '@deepseek-ai/dsh-app-boot', disabled: false, config: {} },
            fiber: {
              state: 2,
              async update(cfg, noSave) {
                updatedEntries.push({ id: 'app-boot', cfg, noSave })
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
      profilePath: fixture.profilePath,
      engineRoot: fixture.engineRoot,
      policyPath: false,
    })
    service._cache.set(DISCOVERY_SCOPES.HOST, fixtureGraph)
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
          body: JSON.stringify({ nodeIds: ['host:@local/fixture-consumer-a'] }),
        }),
      )
      assert.equal(denied.status, 403)

      // Empty selection returns 400
      const emptyRes = await routes.get('/api/dsh-kernel-console.reload').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.reload', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin', [UI_TOKEN_HEADER]: token },
          body: JSON.stringify({ nodeIds: [] }),
        }),
      )
      assert.equal(emptyRes.status, 400)

      // Shell-boundary package (exit 233) MUST be rejected with HTTP 409 and never reloaded in-place
      const boundaryRes = await routes.get('/api/dsh-kernel-console.reload').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.reload', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin', [UI_TOKEN_HEADER]: token },
          body: JSON.stringify({ nodeIds: ['host:@deepseek-ai/dsh-app-boot'] }),
        }),
      )
      assert.equal(boundaryRes.status, 409)
      const boundaryBody = await boundaryRes.json()
      assert.equal(boundaryBody.ok, false)
      assert.equal(boundaryBody.error.code, 'SHELL_BOUNDARY_REQUIRES_BLUE_GREEN')
      assert.equal(updatedEntries.length, 0)
      assert.equal(cutoverRuns, 0)

      // Trusted UI reload of ordinary Host plugin succeeds in-place inside atomic cutover
      const okRes = await routes.get('/api/dsh-kernel-console.reload').fetch(
        new Request('http://127.0.0.1:3083/api/dsh-kernel-console.reload', {
          method: 'POST',
          headers: {
            'sec-fetch-site': 'same-origin',
            [UI_TOKEN_HEADER]: token,
          },
          body: JSON.stringify({ nodeIds: ['host:@local/fixture-consumer-a'] }),
        }),
      )
      const okJson = await okRes.json()
      assert.equal(okRes.status, 200)
      assert.equal(okJson.ok, true)
      assert.deepEqual(okJson.reloadedEntries, ['fixture-consumer-a'])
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
      delete globalThis[Symbol.for('dsh.kernel.draining')]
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

  it('notifyDraining fails closed on non-200 or network error and does not flip state to draining', async () => {
    const { notifyDraining } = await import('../../gateway/gateway.mjs')

    const gen500 = { genId: 1, pid: 1001, port: 13001, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    await assert.rejects(
      () =>
        notifyDraining(gen500, 'test', {
          controlToken: 'tok',
          requestJson: async () => ({ status: 500, text: '{"error":"boom"}', json: { error: 'boom' } }),
        }),
      /refused or failed draining/,
    )
    assert.equal(gen500.state, 'active')
    assert.equal(gen500.lastDrainProbeOk, false)

    const genNet = { genId: 2, pid: 1002, port: 13002, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    await assert.rejects(
      () =>
        notifyDraining(genNet, 'test', {
          controlToken: 'tok',
          requestJson: async () => { throw new Error('ECONNRESET') },
        }),
      /ECONNRESET/,
    )
    assert.equal(genNet.state, 'active')

    const genNull = { genId: 3, pid: 1003, port: 13003, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    const resNull = await notifyDraining(genNull, 'test', {
      controlToken: 'tok',
      requestJson: async () => ({ status: 200, text: '', json: { ok: true, draining: true, runningSessions: null } }),
    })
    assert.equal(resNull.ok, true)
    assert.equal(genNull.state, 'draining')
    assert.equal(genNull.lastDrainProbeOk, false)
    assert.equal(genNull.runningSessions, null)

    const genRetired = { genId: 4, pid: 1004, port: 13004, state: 'retired' }
    const resRetired = await notifyDraining(genRetired, 'test', {
      controlToken: 'tok',
      requestJson: async () => { throw new Error('should not be called') },
    })
    assert.equal(resRetired.skipped, true)
  })

  it('waitForReady rejects candidate generations reporting failedEntries and executeRolloutSteps aborts on sync/drain failures', async () => {
    const { waitForReady, executeRolloutSteps } = await import('../../gateway/gateway.mjs')

    const badCandidate = { genId: 9, pid: 1009, port: 13009, state: 'starting', exitCode: null }
    await assert.rejects(
      () =>
        waitForReady(badCandidate, 1000, {
          requireHealthyEntries: true,
          pollIntervalMs: 5,
          requestJson: async () => ({ status: 200, text: '', json: { ok: true, failedEntries: ['bad-plugin'] } }),
        }),
      /failedEntries: bad-plugin/,
    )

    const initCheck = await waitForReady(badCandidate, 1000, {
      requireHealthyEntries: false,
      pollIntervalMs: 5,
      requestJson: async () => ({ status: 200, text: '', json: { ok: true, failedEntries: ['bad-plugin'] } }),
    })
    assert.equal(initCheck.ready, true)
    assert.deepEqual(initCheck.failedEntries, ['bad-plugin'])

    let spawned = false
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: { genId: 1, pid: 1001, port: 13001, state: 'active' },
          syncHook: async () => ({ ran: true, ok: false, error: 'sync crashed' }),
          spawnGen: async () => {
            spawned = true
            return { genId: 2, pid: 1002, port: 13002, state: 'starting' }
          },
        }),
      /sync-file-plugins failed/,
    )
    assert.equal(spawned, false)

    const oldGen = { genId: 1, pid: 1001, port: 13001, state: 'active' }
    const newGen = { genId: 2, pid: 1002, port: 13002, state: 'starting' }
    const retired = []
    let activated = false
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => newGen,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          drainGen: async () => { throw new Error('drain refused') },
          retireGen: (gen, reason) => retired.push({ genId: gen.genId, reason }),
          activateGen: () => { activated = true },
          monitorDrain: () => {},
        }),
      /drain refused/,
    )
    assert.equal(activated, false)
    assert.equal(oldGen.state, 'active')
    assert.deepEqual(retired, [{ genId: 2, reason: 'drain-notify-failed' }])
  })

  it('executeRolloutSteps refuses to activate a candidate that retired during oldGen drain and locks oldGen against retirement (P0 / P1)', async () => {
    const { executeRolloutSteps, checkDrainingRetire, retireGeneration } = await import('../../gateway/gateway.mjs')
    const oldGen = {
      genId: 10,
      pid: 1010,
      port: 13010,
      state: 'active',
      retiring: false,
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      drainProbeUnsupported: false,
      drainProbeInFlight: false,
      lastDrainProbeOk: true,
      lastDrainProbeAt: Date.now(),
      lastDrainProbeAttemptAt: Date.now(),
      runningSessions: 0,
      drainedAt: new Date(Date.now() - 60_000).toISOString(),
      graceTimeoutMs: 10_000,
      idleSince: 1_000,
    }
    const newGen = { genId: 11, pid: 1011, port: 13011, state: 'starting', exitCode: null }
    let activated = false
    let monitored = false

    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => newGen,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          drainGen: async (target) => {
            target.state = 'draining'
            newGen.state = 'retired'
            newGen.exitCode = 1
          },
          retireGen: () => {},
          activateGen: () => { activated = true },
          monitorDrain: () => { monitored = true },
        }),
      /refusing to mark retired candidate active/,
    )
    assert.equal(newGen.state, 'retired')
    assert.equal(activated, false)
    assert.equal(monitored, false)
    assert.equal(oldGen.retireLocked, true)
    assert.equal(oldGen.idleSince, null)

    // Subsequent HTTP/WS completion calling checkDrainingRetire MUST NOT retire oldGen
    let retireCalled = false
    let probeCalled = false
    checkDrainingRetire(oldGen, {
      probe: async () => { probeCalled = true },
      retire: () => { retireCalled = true },
      listLocks: () => [],
      now: Date.now() + 120_000,
      isActiveGen: () => false,
    })
    assert.equal(probeCalled, false)
    assert.equal(retireCalled, false)

    // Even without retireLocked, an activeGen MUST NEVER be retired by checkDrainingRetire or retireGeneration
    const unlockedActive = { ...oldGen, retireLocked: false, idleSince: 1_000 }
    checkDrainingRetire(unlockedActive, {
      probe: async () => { probeCalled = true },
      retire: () => { retireCalled = true },
      listLocks: () => [],
      now: Date.now() + 120_000,
      isActiveGen: (g) => g === unlockedActive,
    })
    assert.equal(probeCalled, false)
    assert.equal(retireCalled, false)
    assert.equal(unlockedActive.idleSince, null)
    assert.equal(
      retireGeneration(unlockedActive, 'grace-timeout', { isActiveGen: (g) => g === unlockedActive }),
      false,
    )
    assert.equal(unlockedActive.retiring, false)

    // Subsequent healthy rollout unlocks oldGen and starts monitorDrain
    const replacementGen = { genId: 12, pid: 1012, port: 13012, state: 'starting' }
    const monitoredGens = []
    const okRes = await executeRolloutSteps({
      oldGen,
      graceTimeoutMs: 30_000,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => replacementGen,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      drainGen: async () => { throw new Error('must not re-drain already draining gen') },
      activateGen: (g) => { g.state = 'active' },
      monitorDrain: (g, ms) => monitoredGens.push({ genId: g.genId, ms }),
    })
    assert.equal(okRes.ok, true)
    assert.equal(oldGen.retireLocked, false)
    assert.deepEqual(monitoredGens, [{ genId: 10, ms: 30_000 }])
  })

  it('notifyDraining reconciles actual draining state on ambiguous transport errors (P1)', async () => {
    const { notifyDraining, executeRolloutSteps } = await import('../../gateway/gateway.mjs')

    // Case 1: transport timeout, but drain-status confirms draining=true (even on 503 with runningSessions=null)
    const genReconciled = { genId: 21, pid: 1021, port: 13021, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    const r1 = await notifyDraining(genReconciled, 'test', {
      controlToken: 'tok',
      requestJson: async (_port, method) => {
        if (method === 'POST') throw new Error('HTTP timeout after 3000ms')
        return { status: 503, text: '', json: { ok: false, draining: true, runningSessions: null } }
      },
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.reconciledViaProbe, true)
    assert.equal(r1.runningSessions, null)
    assert.equal(genReconciled.state, 'draining')
    assert.equal(genReconciled.lastDrainProbeOk, false)
    assert.equal(genReconciled.runningSessions, null)

    // Case 2: transport disconnect, drain-status confirms draining=false -> abort cleanly
    const genStillActive = { genId: 22, pid: 1022, port: 13022, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    await assert.rejects(
      () =>
        notifyDraining(genStillActive, 'test', {
          controlToken: 'tok',
          requestJson: async () => { throw new Error('ECONNRESET') },
          reconcileProbe: async () => ({ known: true, draining: false, runningSessions: 1 }),
        }),
      /confirmed still active/,
    )
    assert.equal(genStillActive.state, 'active')

    // Case 3: transport disconnect + inconclusive probe -> err.drainStateUnknown=true and retireGen reason matches
    const oldGen = { genId: 23, pid: 1023, port: 13023, state: 'active', lastDrainProbeOk: false, runningSessions: null }
    const newGen = { genId: 24, pid: 1024, port: 13024, state: 'starting' }
    const retired = []
    let activated = false
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => newGen,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          drainGen: (target, reason) =>
            notifyDraining(target, reason, {
              controlToken: 'tok',
              requestJson: async () => { throw new Error('socket hang up') },
              reconcileProbe: async () => ({ known: false, error: 'connect ECONNREFUSED' }),
            }),
          retireGen: (gen, reason) => retired.push({ genId: gen.genId, reason }),
          activateGen: () => { activated = true },
          monitorDrain: () => {},
        }),
      (err) => err?.drainStateUnknown === true && /inconclusive/.test(err.message),
    )
    assert.equal(oldGen.state, 'active')
    assert.equal(activated, false)
    assert.deepEqual(retired, [{ genId: 24, reason: 'drain-state-unknown' }])
  })

  it('probeGenDrainStatus backs off on 503 and evaluateDrainRetireDecision waits without resetting idleSince while probe is in flight (P1)', async () => {
    const { probeGenDrainStatus, checkDrainingRetire, evaluateDrainRetireDecision } = await import('../../gateway/gateway.mjs')

    const gen = {
      genId: 31,
      pid: 1031,
      port: 13031,
      state: 'draining',
      retiring: false,
      drainedAt: new Date(Date.now() - 10_000).toISOString(),
      graceTimeoutMs: 1_800_000,
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      drainProbeUnsupported: false,
      drainProbeInFlight: false,
      lastDrainProbeOk: false,
      lastDrainProbeAt: 0,
      lastDrainProbeAttemptAt: 0,
      runningSessions: null,
      idleSince: null,
    }
    let probeCalls = 0
    await probeGenDrainStatus(gen, {
      controlToken: 'tok',
      requestJson: async () => {
        probeCalls += 1
        return { status: 503, text: '', json: { ok: false, runningSessions: null } }
      },
    })
    assert.equal(probeCalls, 1)
    assert.equal(gen.lastDrainProbeOk, false)
    assert.equal(gen.drainProbeInFlight, false)
    assert.ok(gen.lastDrainProbeAttemptAt > 0)

    // Immediate follow-up check must NOT fire another probe (no 503 hot loop)
    let followUpProbes = 0
    checkDrainingRetire(gen, {
      probe: async () => { followUpProbes += 1 },
      retire: () => { throw new Error('must not retire on 503') },
      listLocks: () => [],
      now: gen.lastDrainProbeAttemptAt + 50,
    })
    assert.equal(followUpProbes, 0)

    // In-flight probe blocks retirement on stale 0 while preserving idleSince debounce window
    const inFlightDecision = evaluateDrainRetireDecision({
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeSessionLocks: 0,
      drainProbeUnsupported: false,
      drainProbeInFlight: true,
      lastDrainProbeOk: true,
      runningSessions: 0,
      drainedMs: 20_000,
      graceTimeoutMs: 1_800_000,
      idleSince: 1_000,
      now: 10_000,
      retireDebounceMs: 5_000,
    })
    assert.equal(inFlightDecision.action, 'wait')
    assert.equal(inFlightDecision.reason, 'probe-in-flight')
    assert.equal(inFlightDecision.busy, false)
    assert.equal(inFlightDecision.nextIdleSince, 1_000)
  })

  it('httpRequestJson rejects instead of hanging when response closes prematurely (P1)', async () => {
    const http = await import('node:http')
    const { httpRequestJson } = await import('../../gateway/gateway.mjs')

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
      res.write('{"partial":')
      setTimeout(() => req.socket.destroy(), 20)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      await assert.rejects(
        () => httpRequestJson(addr.port, 'GET', '/cut-mid-body', {}, null, 2000),
        /closed before end|aborted prematurely|socket hang up|ECONNRESET/i,
      )
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('executeRolloutSteps still starts monitorDrain when writePidFile or post-activation step throws (P1)', async () => {
    const { executeRolloutSteps } = await import('../../gateway/gateway.mjs')

    // Default activateGen catches writePidFile error and still calls monitorDrain
    const oldGen1 = { genId: 41, pid: 1041, port: 13041, state: 'active' }
    const newGen1 = { genId: 42, pid: 1042, port: 13042, state: 'starting' }
    const monitored1 = []
    const res1 = await executeRolloutSteps({
      oldGen: oldGen1,
      graceTimeoutMs: 12_345,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => newGen1,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      drainGen: async (g) => { g.state = 'draining' },
      writePidFile: () => { throw new Error('ENOSPC') },
      monitorDrain: (g, ms) => monitored1.push({ genId: g.genId, ms }),
    })
    assert.equal(res1.ok, true)
    assert.equal(newGen1.state, 'active')
    assert.deepEqual(monitored1, [{ genId: 41, ms: 12_345 }])

    // Custom activateGen throwing after flipping newGen.state='active' still invokes monitorDrain in finally
    const oldGen2 = { genId: 43, pid: 1043, port: 13043, state: 'active' }
    const newGen2 = { genId: 44, pid: 1044, port: 13044, state: 'starting' }
    const monitored2 = []
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: oldGen2,
          graceTimeoutMs: 54_321,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => newGen2,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          drainGen: async (g) => { g.state = 'draining' },
          activateGen: (g) => {
            g.state = 'active'
            throw new Error('post-cutover failure')
          },
          monitorDrain: (g, ms) => monitored2.push({ genId: g.genId, ms }),
        }),
      /post-cutover failure/,
    )
    assert.deepEqual(monitored2, [{ genId: 43, ms: 54_321 }])
  })
})

describe('Fail-Closed Audit Regressions (KernelConsoleService)', () => {
  it('getDrainStatus fails closed (HTTP 503, runningSessions=null) when agents.list() or externalObservedRunning throws', async () => {
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-drain-err-token'
    const logged = []
    const mockCtx = {
      logger: {
        error: (msg) => logged.push(msg),
        warn: (msg) => logged.push(msg),
      },
      agents: {
        list() { throw new Error('registry corrupted') },
      },
      sessionController: {
        externalObservedRunning: {
          [Symbol.iterator]() { throw new Error('external set broken') },
        },
      },
    }
    const service = new KernelConsoleService({ ctx: mockCtx, policyPath: false })
    const routes = new Map()
    const dispose = registerKernelConsoleHttpRoutes(
      { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path) } } },
      { service },
    )
    try {
      const res = await routes.get('/api/dsh-kernel-console.internal.drain-status').fetch(
        new Request('http://127.0.0.1:13687/api/dsh-kernel-console.internal.drain-status', {
          headers: { 'x-dsh-gen-control-token': 'test-drain-err-token' },
        }),
      )
      assert.equal(res.status, 503)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(body.runningSessions, null)
      assert.equal(body.error.code, 'DRAIN_STATUS_UNAVAILABLE')
      assert.equal(body.error.errors.length, 2)
      assert.ok(logged.length >= 2)

      const drainRes = service.enterDraining({ reason: 'audit-test' })
      assert.equal(drainRes.ok, true)
      assert.equal(drainRes.draining, true)
      assert.equal(drainRes.drainStatusOk, false)
      assert.equal(drainRes.runningSessions, null)

      const healthRes = await routes.get('/api/dsh-kernel-console.internal.health').fetch(
        new Request('http://127.0.0.1:13687/api/dsh-kernel-console.internal.health'),
      )
      const healthBody = await healthRes.json()
      assert.equal(healthBody.drainStatusOk, false)
      assert.equal(healthBody.runningSessions, null)
    } finally {
      dispose()
      service.dispose()
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
      delete globalThis[Symbol.for('dsh.kernel.draining')]
    }
  })

  it('_inspectPendingRisk fails closed for auto-reload when getGraph() throws', async () => {
    let applyCalls = 0
    const logged = []
    const service = new KernelConsoleService({
      ctx: {
        logger: { warn: (msg) => logged.push(msg), error: (msg) => logged.push(msg) },
        kernel: {
          slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
          getPendingChanges: () => [{ id: 'chg-1', target: 'tools', files: [] }],
          getPendingPlan: () => ({ planId: 'plan-1', mode: 'slot-cutover', changedTargets: ['tools'] }),
          async applyTransition() { applyCalls += 1; return { status: 'applied' } },
        },
      },
      policyPath: false,
    })
    service.getGraph = () => { throw new Error('graph scan boom') }
    service.updatePolicy({ autoReload: { enabled: true, allowSlotCutover: true, blockOnBlockerPenetration: true } })

    try {
      const outcome = await service._runAutoReloadPass()
      assert.equal(applyCalls, 0)
      assert.equal(outcome.status, 'skipped')
      assert.equal(outcome.reason, 'risk-inspection-failed')
      assert.ok(logged.some((m) => m.includes('pending risk inspection failed')))
    } finally {
      service.dispose()
    }
  })

  it('effectiveOnExit logs and refuses process.exit(233) on gateway rollout HTTP 500 or network error', async () => {
    const prevUrl = process.env.DSH_GATEWAY_URL
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    const prevFetch = globalThis.fetch
    const prevExit = process.exit

    process.env.DSH_GATEWAY_URL = 'http://127.0.0.1:19999'
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-exit-token'

    const logged = []
    const exitCalls = []
    process.exit = (code) => { exitCalls.push(code) }

    const service = new KernelConsoleService({
      ctx: {
        logger: {
          error: (msg) => logged.push(msg),
          warn: (msg) => logged.push(msg),
        },
        kernel: {
          slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
          getPendingChanges: () => [{ id: 'chg-boot', target: '@deepseek-ai/dsh-app-boot', files: [] }],
          getPendingPlan: () => ({ planId: 'plan-233', mode: 'shell-reboot-233', changedTargets: ['@deepseek-ai/dsh-app-boot'] }),
          async applyTransition(_planId, options) {
            options.onExit(233)
            return { status: 'rebooting-233', mode: 'shell-reboot-233' }
          },
        },
      },
      policyPath: false,
    })
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'candidate failed' }), { status: 500 })
      const r1 = await service.applyTransition({ planId: 'plan-233' })
      assert.equal(r1.ok, true)
      assert.equal(r1.rolloutTriggered, true)
      await new Promise((r) => setTimeout(r, 180))
      assert.deepEqual(exitCalls, [])
      assert.ok(logged.some((m) => m.includes('rejected') && m.includes('candidate failed')))
      assert.equal(service.getRecentAgentActions()[0].ok, false)

      logged.length = 0
      globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
      const r2 = await service.applyTransition({ planId: 'plan-233' })
      assert.equal(r2.ok, true)
      await new Promise((r) => setTimeout(r, 180))
      assert.deepEqual(exitCalls, [])
      assert.ok(logged.some((m) => m.includes('failed') && m.includes('ECONNREFUSED')))
      assert.equal(service.getRecentAgentActions()[0].error, 'ECONNREFUSED')
    } finally {
      service.dispose()
      globalThis.fetch = prevFetch
      process.exit = prevExit
      if (prevUrl === undefined) delete process.env.DSH_GATEWAY_URL
      else process.env.DSH_GATEWAY_URL = prevUrl
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
      delete globalThis[Symbol.for('dsh.kernel.draining')]
    }
  })

  it('effectiveOnExit restores cleared pending changes when async gateway rollout fails (P1)', async () => {
    const prevUrl = process.env.DSH_GATEWAY_URL
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    const prevFetch = globalThis.fetch
    const prevExit = process.exit

    process.env.DSH_GATEWAY_URL = 'http://127.0.0.1:19998'
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-recover-token'
    process.exit = () => {}

    let pending = [
      { id: 'chg-boot', target: '@deepseek-ai/dsh-app-boot', source: 'hmr', files: ['/tmp/boot.js'] },
    ]
    let probeDiskCalls = 0
    const restored = []
    const logged = []

    const service = new KernelConsoleService({
      ctx: {
        logger: {
          error: (msg) => logged.push(msg),
          warn: (msg) => logged.push(msg),
        },
        hmr: {
          async probeDiskChanges() { probeDiskCalls += 1 },
        },
        kernel: {
          slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
          getPendingChanges: () => pending,
          recordPendingChange: (rec) => {
            restored.push(rec)
            pending.push({ id: `restored-${restored.length}`, ...rec })
          },
          getPendingPlan: () => ({ planId: 'plan-233-recover', mode: 'shell-reboot-233', changedTargets: ['@deepseek-ai/dsh-app-boot'] }),
          async applyTransition(_planId, options) {
            // Simulate vendor/cordis factor-plan.ts clearing pending before invoking onExit(233)
            pending = []
            options.onExit(233)
            return { status: 'rebooting-233', mode: 'shell-reboot-233' }
          },
        },
      },
      policyPath: false,
    })

    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'candidate died' }), { status: 500 })
      const r1 = await service.applyTransition({ planId: 'plan-233-recover' })
      assert.equal(r1.ok, true)
      assert.equal(r1.rolloutTriggered, true)
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(probeDiskCalls, 1)
      assert.equal(restored.length, 1)
      assert.equal(restored[0].target, '@deepseek-ai/dsh-app-boot')
      assert.deepEqual(restored[0].files, ['/tmp/boot.js'])
      assert.equal(pending.length, 1)
      assert.ok(logged.some((m) => m.includes('restored 1 cleared pending change(s)')))

      globalThis.fetch = async () => { throw new Error('ECONNRESET') }
      const r2 = await service.applyTransition({ planId: 'plan-233-recover' })
      assert.equal(r2.ok, true)
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(probeDiskCalls, 2)
      assert.equal(restored.length, 2)
      assert.equal(pending.length, 1)
    } finally {
      service.dispose()
      globalThis.fetch = prevFetch
      process.exit = prevExit
      if (prevUrl === undefined) delete process.env.DSH_GATEWAY_URL
      else process.env.DSH_GATEWAY_URL = prevUrl
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
      delete globalThis[Symbol.for('dsh.kernel.draining')]
    }
  })

  it('effectiveOnExit restores dynamic shellCoreTargets on real FactorTransitionPlanner so retry stays shell-reboot-233 (P1)', async () => {
    const { tsImport } = await import('tsx/esm/api')
    const { Context } = await tsImport('../../../vendor/cordis/src/index.ts', import.meta.url)
    const prevUrl = process.env.DSH_GATEWAY_URL
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    const prevFetch = globalThis.fetch
    const prevExit = process.exit

    process.env.DSH_GATEWAY_URL = 'http://127.0.0.1:19997'
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-real-planner-token'
    process.exit = () => {}

    const cordisCtx = new Context()
    cordisCtx.kernel.recordPendingChange({
      target: 'pkg/custom-runtime-entry.js',
      source: 'hmr',
      files: ['/tmp/custom-runtime-entry.js'],
      shellCoreTargets: ['custom-runtime-entry.js'],
    })
    assert.equal(cordisCtx.kernel.getPendingPlan()?.mode, 'shell-reboot-233')
    assert.deepEqual(cordisCtx.kernel.getPendingShellCoreTargets(), ['custom-runtime-entry.js'])

    let reRecordWithoutRule = false
    const service = new KernelConsoleService({
      ctx: {
        logger: { error: () => {}, warn: () => {} },
        kernel: cordisCtx.kernel,
        hmr: {
          async probeDiskChanges() {
            if (reRecordWithoutRule) {
              // Simulate HMR re-discovering the file without knowing dynamic shellCoreTargets
              cordisCtx.kernel.recordPendingChange({
                target: 'pkg/custom-runtime-entry.js',
                source: 'hmr',
                files: ['/tmp/custom-runtime-entry.js'],
              })
            }
          },
        },
      },
      policyPath: false,
    })

    try {
      // Subcase 1: probeDiskChanges finds nothing -> both record and dynamic shellCoreTargets rule are restored
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'rollout boom' }), { status: 500 })
      const r1 = await service.applyTransition({})
      assert.equal(r1.ok, true)
      assert.equal(r1.rolloutTriggered, true)
      assert.equal(cordisCtx.kernel.getPendingChanges().length, 0)
      assert.deepEqual(cordisCtx.kernel.getPendingShellCoreTargets(), [])

      await new Promise((r) => setTimeout(r, 200))
      assert.equal(cordisCtx.kernel.getPendingChanges().length, 1)
      assert.deepEqual(cordisCtx.kernel.getPendingShellCoreTargets(), ['custom-runtime-entry.js'])
      assert.equal(cordisCtx.kernel.getPendingPlan()?.mode, 'shell-reboot-233')

      // Subcase 2: probeDiskChanges re-adds the file WITHOUT shellCoreTargets -> rule is merged back so mode stays 233
      reRecordWithoutRule = true
      globalThis.fetch = async () => { throw new Error('ECONNRESET') }
      const r2 = await service.applyTransition({})
      assert.equal(r2.ok, true)
      assert.equal(r2.rolloutTriggered, true)

      await new Promise((r) => setTimeout(r, 200))
      assert.equal(cordisCtx.kernel.getPendingChanges().length, 1)
      assert.deepEqual(cordisCtx.kernel.getPendingShellCoreTargets(), ['custom-runtime-entry.js'])
      assert.equal(cordisCtx.kernel.getPendingPlan()?.mode, 'shell-reboot-233')
    } finally {
      service.dispose()
      globalThis.fetch = prevFetch
      process.exit = prevExit
      if (prevUrl === undefined) delete process.env.DSH_GATEWAY_URL
      else process.env.DSH_GATEWAY_URL = prevUrl
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
      delete globalThis[Symbol.for('dsh.kernel.draining')]
    }
  })

  it('getDrainStatus distinguishes service lookup errors and catches throwing externalObservedRunning getter (P2)', async () => {
    const logged = []
    const controller = {}
    Object.defineProperty(controller, 'externalObservedRunning', {
      enumerable: true,
      get() {
        throw new Error('getter exploded')
      },
    })
    const mockCtx = {
      logger: {
        error: (msg) => logged.push(msg),
        warn: (msg) => logged.push(msg),
      },
      root: {
        get(name) {
          if (name === 'agents') throw new Error('container fault')
          if (name === 'sessionController') return controller
          return null
        },
      },
    }
    const service = new KernelConsoleService({ ctx: mockCtx, policyPath: false })
    try {
      const status = service.getDrainStatus()
      assert.equal(status.ok, false)
      assert.equal(status.statusCode, 503)
      assert.equal(status.runningSessions, null)
      assert.equal(status.error.code, 'DRAIN_STATUS_UNAVAILABLE')
      const sources = status.error.errors.map((e) => e.source)
      assert.deepEqual(sources, ['agents.lookup', 'sessionController.externalObservedRunning'])
      assert.ok(logged.some((m) => m.includes('look up agents service')))
      assert.ok(logged.some((m) => m.includes('externalObservedRunning')))
    } finally {
      service.dispose()
    }
  })
})
