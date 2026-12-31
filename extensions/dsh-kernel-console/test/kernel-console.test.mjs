import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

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
import { createKernelEvalTool, createKernelUpdateTool, registerKernelConsoleTools } from '../src/host/tools.js'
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
          probeCandidate: async () => ({ ok: true }),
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
          probeCandidate: async () => ({ ok: true }),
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
      probeCandidate: async () => ({ ok: true }),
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
          probeCandidate: async () => ({ ok: true }),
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
      probeCandidate: async () => ({ ok: true }),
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
          probeCandidate: async () => ({ ok: true }),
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

      const drainRes = await service.enterDraining({ reason: 'audit-test' })
      assert.equal(drainRes.ok, true)
      assert.equal(drainRes.draining, true)
      assert.equal(drainRes.storageWritesDrained, true)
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

  it('enterDraining flips draining barrier immediately and awaits in-flight storage drain waiters (with bounded timeout)', async () => {
    const waitersKey = Symbol.for('dsh.kernel.drainWaiters')
    const prevWaiters = globalThis[waitersKey]
    const testWaiters = new Set()
    globalThis[waitersKey] = testWaiters

    let releaseWrite
    let writeDone = false
    let sawDrainingInsideWaiter = false
    testWaiters.add(async () => {
      sawDrainingInsideWaiter = globalThis[Symbol.for('dsh.kernel.draining')] === true
      await new Promise((resolve) => { releaseWrite = resolve })
      writeDone = true
    })

    const service = new KernelConsoleService({
      ctx: {
        logger: { warn: () => {}, error: () => {} },
        root: { get: () => null },
      },
      policyPath: false,
    })

    try {
      const drainPromise = service.enterDraining({ reason: 'await-storage-test', storageDrainTimeoutMs: 1000 })
      // Draining barrier must already be active synchronously while the waiter is still pending.
      assert.equal(globalThis[Symbol.for('dsh.kernel.draining')], true)
      assert.equal(sawDrainingInsideWaiter, true)
      assert.equal(writeDone, false)

      let settledEarly = false
      drainPromise.then(() => { settledEarly = true })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(settledEarly, false, 'enterDraining must wait for in-flight storage writes before resolving')

      releaseWrite()
      const res = await drainPromise
      assert.equal(writeDone, true)
      assert.equal(res.ok, true)
      assert.equal(res.draining, true)
      assert.equal(res.storageWritesDrained, true)
      assert.equal(res.storageDrainTimedOut, false)

      // Bounded timeout case: a stuck waiter never hangs cutover beyond storageDrainTimeoutMs.
      testWaiters.clear()
      testWaiters.add(() => new Promise(() => {}))
      const timedOut = await service.enterDraining({ reason: 'timeout-test', storageDrainTimeoutMs: 40 })
      assert.equal(timedOut.ok, true)
      assert.equal(timedOut.draining, true)
      assert.equal(timedOut.storageWritesDrained, false)
      assert.equal(timedOut.storageDrainTimedOut, true)
    } finally {
      service.dispose()
      delete globalThis[Symbol.for('dsh.kernel.draining')]
      if (prevWaiters === undefined) delete globalThis[waitersKey]
      else globalThis[waitersKey] = prevWaiters
    }
  })

  it('waitForReady waits for coreServicesReady=true and probeCandidateGeneration fails closed on broken agent/pre-step (P0-2)', async () => {
    const { waitForReady, probeCandidateGeneration, executeRolloutSteps } = await import('../../gateway/gateway.mjs')

    // 1. waitForReady keeps polling while coreServicesReady=false and resolves once true
    let polls = 0
    const bootingGen = { genId: 50, pid: 1050, port: 13050, state: 'starting', exitCode: null }
    const readyCheck = await waitForReady(bootingGen, 2000, {
      requireHealthyEntries: true,
      requireCoreServices: true,
      pollIntervalMs: 5,
      requestJson: async () => {
        polls += 1
        if (polls < 3) {
          return {
            status: 200,
            text: '',
            json: {
              ok: true,
              failedEntries: [],
              coreServicesReady: false,
              missingCoreServices: ['sessionController'],
            },
          }
        }
        return {
          status: 200,
          text: '',
          json: {
            ok: true,
            failedEntries: [],
            coreServicesReady: true,
            missingCoreServices: [],
          },
        }
      },
    })
    assert.equal(polls, 3)
    assert.equal(readyCheck.ready, true)
    assert.equal(readyCheck.coreServicesReady, true)

    // 2. probePreStepWaterfall passes when listeners forward next() and fails closed when one omits return next()
    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-prestep-token'
    let brokenListener = false
    let announced = false
    let detached = false
    const mockCtx = {
      sessionController: {},
      agents: {},
      typertGateway: {},
      sessions: {
        prepare(id, opts) { return { id, meta: opts?.meta } },
        enter() { return () => { detached = true } },
        announce() { announced = true },
      },
      async waterfall(eventName, payload, terminal) {
        assert.equal(eventName, 'agent/pre-step')
        assert.deepEqual(payload.messages, [])
        if (brokenListener) {
          // Simulates 12-25 bug: listener forgets `return next()`
          return undefined
        }
        return await terminal()
      },
    }
    const service = new KernelConsoleService({ ctx: mockCtx, policyPath: false })
    const routes = new Map()
    const dispose = registerKernelConsoleHttpRoutes(
      { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path) } } },
      { service },
    )
    try {
      const okRes = await routes.get('/api/dsh-kernel-console.internal.probe-prestep').fetch(
        new Request('http://127.0.0.1:13050/api/dsh-kernel-console.internal.probe-prestep', {
          method: 'POST',
          headers: { 'x-dsh-gen-control-token': 'test-prestep-token' },
        }),
      )
      assert.equal(okRes.status, 200)
      const okBody = await okRes.json()
      assert.equal(okBody.ok, true)
      assert.equal(okBody.terminalReached, true)
      assert.equal(announced, false)
      assert.equal(detached, true)

      brokenListener = true
      detached = false
      const badRes = await routes.get('/api/dsh-kernel-console.internal.probe-prestep').fetch(
        new Request('http://127.0.0.1:13050/api/dsh-kernel-console.internal.probe-prestep', {
          method: 'POST',
          headers: { 'x-dsh-gen-control-token': 'test-prestep-token' },
        }),
      )
      assert.equal(badRes.status, 503)
      const badBody = await badRes.json()
      assert.equal(badBody.ok, false)
      assert.match(badBody.error, /invalid decision/)
      assert.equal(detached, true)

      // 3. probeCandidateGeneration + executeRolloutSteps fails closed on 503 probe-prestep without draining oldGen
      const oldGen = { genId: 51, pid: 1051, port: 13051, state: 'active' }
      const badCandidate = { genId: 52, pid: 1052, port: 13052, state: 'starting' }
      const retired = []
      let drainedOld = false
      let activated = false
      await assert.rejects(
        () =>
          executeRolloutSteps({
            oldGen,
            reason: 'p0-2-bad-candidate',
            sourceSessionId: 'sess-src-123',
            actor: 'lead',
            syncHook: async () => ({ ran: true, ok: true }),
            spawnGen: async () => badCandidate,
            waitReady: async () => ({ ready: true, failedEntries: [], coreServicesReady: true }),
            probeCandidate: (gen) =>
              probeCandidateGeneration(gen, {
                controlToken: 'test-prestep-token',
                logPath: '/nonexistent-probe-log',
                rpc: async (_port, method) => {
                  assert.equal(method, 'session/modelCatalog')
                  return { providers: [] }
                },
                requestJson: async () => ({
                  status: 503,
                  text: JSON.stringify(badBody),
                  json: badBody,
                }),
              }),
            drainGen: async () => { drainedOld = true },
            retireGen: (gen, reason) => retired.push({ genId: gen.genId, reason }),
            activateGen: () => { activated = true },
            monitorDrain: () => {},
          }),
        /candidate probe failed \(pre-step\)/,
      )
      assert.equal(drainedOld, false)
      assert.equal(activated, false)
      assert.equal(oldGen.state, 'active')
      assert.deepEqual(retired, [{ genId: 52, reason: 'probe-failed' }])

      // 4. kernel_update rollout forwards sourceSessionId and actor to gateway
      const prevUrl = process.env.DSH_GATEWAY_URL
      const prevFetch = globalThis.fetch
      process.env.DSH_GATEWAY_URL = 'http://127.0.0.1:19996'
      const sentBodies = []
      globalThis.fetch = async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body || '{}')))
        return new Response(JSON.stringify({ ok: true, activeGenId: 53, previousGenId: 51, activePid: 1053, activePort: 13053 }), { status: 200 })
      }
      try {
        const tool = createKernelUpdateTool(service)
        const res = await tool.execute(
          { action: 'rollout', reason: 'source-trace-test' },
          { agent: { name: 'lead', id: 'agent-1', session: { id: 'sess-trace-42' } } },
        )
        assert.equal(res.data.ok, true)
        assert.equal(sentBodies.length, 1)
        assert.equal(sentBodies[0].sourceSessionId, 'sess-trace-42')
        assert.equal(sentBodies[0].actor, 'lead')
        assert.equal(sentBodies[0].reason, 'source-trace-test')
      } finally {
        globalThis.fetch = prevFetch
        if (prevUrl === undefined) delete process.env.DSH_GATEWAY_URL
        else process.env.DSH_GATEWAY_URL = prevUrl
      }
    } finally {
      dispose()
      service.dispose()
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
    }
  })
})

it('requires explicit revision approval even with automatic slot reload enabled', async () => {
  const pending = [{ id: 'chg-a', target: 'a', contentDigest: 'abc', files: [] }]
  const service = new KernelConsoleService({
    ctx: {
      hmr: { config: { confirmBeforeApply: true } },
      kernel: {
        slots: { listSlots: () => [], listOperationCapturedNames: () => [] },
        getPendingChanges: () => pending,
        getPendingPlan: () => ({ planId: 'plan-a', mode: 'slot-cutover', changedTargets: ['a'] }),
        applyTransition() { throw new Error('unexpected activation') },
      },
    },
    policyPath: false,
  })
  try {
    service.updatePolicy({ autoReload: { enabled: true, allowSlotCutover: true } })
    assert.equal((await service._runAutoReloadPass()).reason, 'confirmation-required')
    service.preview = () => ({ preview: { mode: 'slot-cutover' } })
    const tool = createKernelUpdateTool(service)
    const view = await tool.execute({ action: 'preview' })
    assert.equal(view.data.planId, 'plan-a')
    assert.deepEqual(view.data.selectedChangeIds, ['chg-a'])
    service.getKernelSessionInfo = () => ({ pendingChanges: pending, pendingPlan: { shellRebootTriggers: [{ target: 'a' }] } })
    const request = { action: 'apply', planId: 'plan-a', selectedChangeIds: ['chg-a'] }
    assert.equal((await tool.execute(request)).data.code, 'ROLLOUT_REQUIRED')
    for (const args of [{}, { selectedChangeIds: ['chg-a'] }, { planId: 'plan-a', selectedChangeIds: ['a'] }]) {
      assert.equal((await tool.execute({ action: 'apply', ...args })).data.code, 'REVIEW_REQUIRED')
    }
  } finally { service.dispose() }
})

describe('kernel_eval in-process debugging tool', () => {
  it('enforces danger-full-access via host sandboxPolicy (fail-closed otherwise)', async () => {
    let executed = false
    const makeCtx = (mode) => {
      const store = new Map()
      if (mode !== undefined) {
        store.set('sandboxPolicy', {
          resolve: ({ session } = {}) => ({ mode: session?.overrideMode || mode }),
        })
      }
      const root = {
        reflect: { store },
        get: (name) => store.get(name),
      }
      return { root, get: (name) => store.get(name) }
    }

    // Missing sandboxPolicy -> fail-closed
    const noPolicyTool = createKernelEvalTool({ ctx: makeCtx(undefined), service: null })
    const r0 = await noPolicyTool.execute({ code: '1 + 1' })
    assert.equal(r0.data.ok, false)
    assert.equal(r0.data.code, 'DANGER_FULL_ACCESS_REQUIRED')
    assert.equal(r0.data.effectiveMode, 'unavailable')

    // read-only & workspace-write -> refused without running code
    const roTool = createKernelEvalTool({ ctx: makeCtx('read-only'), service: null })
    const r1 = await roTool.execute(
      { code: 'globalThis.__shouldNotRun = true; 42' },
      { agent: { name: 'sub', session: { id: 's1' } } },
    )
    assert.equal(r1.data.ok, false)
    assert.equal(r1.data.code, 'DANGER_FULL_ACCESS_REQUIRED')
    assert.equal(r1.data.effectiveMode, 'read-only')
    assert.equal(globalThis.__shouldNotRun, undefined)

    const wwTool = createKernelEvalTool({ ctx: makeCtx('workspace-write'), service: null })
    const r2 = await wwTool.execute(
      { code: '42' },
      { agent: { name: 'sub', session: { id: 's2' } } },
    )
    assert.equal(r2.data.ok, false)
    assert.equal(r2.data.effectiveMode, 'workspace-write')

    // danger-full-access -> allowed
    const fullCtx = makeCtx('danger-full-access')
    fullCtx.root.reflect.store.set('probe', { mark: () => { executed = true; return 'ok' } })
    const fullTool = createKernelEvalTool({ ctx: fullCtx, service: null })
    const r3 = await fullTool.execute(
      { code: 'services.probe.mark()' },
      { agent: { name: 'lead', session: { id: 's3' } } },
    )
    assert.equal(r3.data.ok, true)
    assert.equal(executed, true)
    assert.equal(r3.text, 'ok')
  })

  it('introspects live services, supports async/await, persistent state, captured logs, circular objects, truncation & timeout', async () => {
    const actions = []
    const liveContextProvider = { activeSessions: new Map([['sess-99', { tokenScale: 1.42 }]]) }
    const store = new Map([
      ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) }],
      ['contextProvider', liveContextProvider],
      ['agents', { count: 3 }],
      ['web', { port: 3082 }],
    ])
    // Mirror real Cordis root shape: symbol-keyed reflect.store, string-keyed reflect.props & Symbol(cordis.isolate)
    const cordisIsolate = Symbol('cordis.isolate')
    const root = {
      reflect: {
        store: Object.create(null),
        props: { sandboxPolicy: {}, contextProvider: {}, agents: {} },
      },
      [cordisIsolate]: { web: Symbol('web') },
      get: (name) => store.get(name),
    }
    const ctx = { root, get: (name) => store.get(name) }
    const fakeService = { recordAgentAction: (entry) => actions.push(entry) }
    const exec = { agent: { name: 'lead', session: { id: 'sess-99' } } }

    const evalTool = createKernelEvalTool({ ctx, service: fakeService })

    // 1. Single-expression auto-return & service discovery (including reflect.props + cordis.isolate)
    const listRes = await evalTool.execute({ code: 'listServices()' }, exec)
    assert.equal(listRes.data.ok, true)
    assert.match(listRes.text, /contextProvider/)
    assert.match(listRes.text, /agents/)
    assert.match(listRes.text, /web/)

    // 2. Multi-line async/await + persistent state + print/console capture + live object introspection
    const asyncRes = await evalTool.execute({
      code: `
        const cp = services.contextProvider
        state.lastScale = cp.activeSessions.get(session.id).tokenScale
        await new Promise((r) => setTimeout(r, 5))
        print('scale=', state.lastScale)
        console.warn('check')
        return { sid: session.id, scale: state.lastScale }
      `,
    }, exec)
    assert.equal(asyncRes.data.ok, true)
    assert.equal(asyncRes.data.logLines, 2)
    assert.match(asyncRes.text, /scale= 1\.42/)
    assert.match(asyncRes.text, /\[warn\] check/)
    assert.match(asyncRes.text, /sess-99/)

    // 3. Persistent state survives across calls & resetState clears it
    const stateRes = await evalTool.execute({ code: 'state.lastScale' }, exec)
    assert.equal(stateRes.text, '1.42')
    const resetRes = await evalTool.execute({ code: 'state.lastScale', resetState: true }, exec)
    assert.equal(resetRes.text, 'undefined')

    // 4. Circular object inspection & output truncation
    const circRes = await evalTool.execute({
      code: `const a = { tag: 'loop', big: 'x'.repeat(2000) }; a.self = a; return a`,
      maxOutputChars: 600,
    }, exec)
    assert.equal(circRes.data.ok, true)
    assert.equal(circRes.data.truncated, true)
    assert.match(circRes.text, /truncated/)

    // 5. Async timeout returns clean error without crashing
    const timeoutRes = await evalTool.execute({
      code: 'await new Promise((r) => setTimeout(r, 5000))',
      timeoutMs: 100,
    }, exec)
    assert.equal(timeoutRes.data.ok, false)
    assert.equal(timeoutRes.data.code, 'TIMEOUT')

    // 6. Audit actions recorded
    assert.ok(actions.length >= 5)
    assert.equal(actions[0].action, 'eval')

    // 7. registerKernelConsoleTools registers both kernel_update and kernel_eval and disposes cleanly
    const registered = new Map()
    const fakeTools = {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    }
    const dispose = registerKernelConsoleTools(fakeTools, { ctx, service: fakeService })
    assert.equal(registered.has('kernel_update'), true)
    assert.equal(registered.has('kernel_eval'), true)
    dispose()
    assert.equal(registered.size, 0)
  })

  it('contains detached unawaited rejections via AsyncLocalStorage guard and late rejections after timeout', async () => {
    const evalToolUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/host/eval-tool.js')).href
    const script = `
      import { createKernelEvalTool } from ${JSON.stringify(evalToolUrl)};
      const REJECTION_GUARDS_SYMBOL = Symbol.for('dsh.appBoot.rejectionGuards');
      const store = new Map([
        ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) }],
        ['dshAcp', {
          async backendOf(sid) {
            await Promise.resolve();
            throw new Error(\`session "\${sid}" does not exist\`);
          },
        }],
      ]);
      const root = { reflect: { store }, get: (name) => store.get(name) };
      const ctx = { root, get: (name) => store.get(name) };
      const exec = { agent: { name: 'lead', session: { id: 'sess-guard' } } };
      const disposers = [];
      const evalTool = createKernelEvalTool({
        ctx,
        service: null,
        registerDisposer: (fn) => disposers.push(fn),
      });
      const guards = globalThis[REJECTION_GUARDS_SYMBOL];
      let escaped = 0;
      process.on('unhandledRejection', (err, promise) => {
        for (const guard of [...guards]) {
          if (guard(err, promise) === true) return;
        }
        escaped += 1;
      });

      const res = await evalTool.execute({
        code: \`
          services.dshAcp.backendOf('acp-antigravity')
          return 'still-alive'
        \`,
      }, exec);

      const tRes = await evalTool.execute({
        code: \`
          await new Promise((_, reject) => setTimeout(() => reject(new Error('late timeout reject')), 160))
        \`,
        timeoutMs: 100,
      }, exec);

      await new Promise((r) => setTimeout(r, 140));
      for (const fn of disposers) fn();
      process.stdout.write(JSON.stringify({
        ok: res.data.ok,
        containedRejections: res.data.containedRejections,
        text: res.text,
        timeoutOk: tRes.data.ok,
        timeoutCode: tRes.data.code,
        escaped,
        guardCountAfterDispose: guards.size,
      }));
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(child.status, 0, `subprocess failed: ${child.stderr}`)
    const out = JSON.parse(child.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.containedRejections, 1)
    assert.equal(out.escaped, 0)
    assert.match(out.text, /detached rejection contained/)
    assert.match(out.text, /still-alive/)
    assert.equal(out.timeoutOk, false)
    assert.equal(out.timeoutCode, 'TIMEOUT')
    assert.equal(out.guardCountAfterDispose, 0)
    assert.match(child.stderr, /contained detached unhandledRejection from kernel_eval/)
    assert.match(child.stderr, /contained late kernel_eval rejection after timeout\/abort/)
  })

  it('gateway selectTargetGeneration cuts over browser refresh to activeGen and retires idle WS after idleWsGraceMs', async () => {
    const { selectTargetGeneration, evaluateDrainRetireDecision } = await import('../../gateway/gateway.mjs')
    const gen4 = {
      genId: 4,
      state: 'draining',
      retiring: false,
      runningSessions: 3,
      runningSessionIds: new Set(['sess-run-1', 'sess-run-2', 'sess-run-3']),
      lastDrainProbeOk: true,
      drainProbeUnsupported: false,
    }
    const gen5 = {
      genId: 5,
      state: 'active',
      retiring: false,
      runningSessions: 0,
      runningSessionIds: null,
      lastDrainProbeOk: true,
      drainProbeUnsupported: false,
    }
    const genMap = new Map([[4, gen4], [5, gen5]])

    // Refresh GET / ALWAYS enters activeGen (Gen 5) even while Gen 4 still has running sessions
    // so browser tabs are never trapped on a read-only draining generation.
    const refreshed = selectTargetGeneration(
      { method: 'GET', url: '/', headers: { host: 'dsh.example.test', 'sec-fetch-mode': 'navigate', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(refreshed.gen, gen5)
    assert.equal(refreshed.stickyDrain, false)
    assert.equal(refreshed.refreshCookie, true)

    // Explicit x-dsh-gen header still pins Gen 4 for debugging.
    const pinned = selectTargetGeneration(
      { method: 'GET', url: '/', headers: { host: 'dsh.example.test', 'sec-fetch-mode': 'navigate', 'x-dsh-gen': '4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(pinned.gen, gen4)
    assert.equal(pinned.stickyDrain, false)
    assert.equal(pinned.refreshCookie, false)

    // Explicit ?gen=latest switches to Gen 5 and refreshes cookie.
    const forced = selectTargetGeneration(
      { method: 'GET', url: '/?gen=latest', headers: { host: 'dsh.example.test', 'sec-fetch-mode': 'navigate', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(forced.gen, gen5)
    assert.equal(forced.stickyDrain, false)
    assert.equal(forced.refreshCookie, true)

    // Lingering idle WS with runningSessions=0 retires after idleWsGraceMs instead of pinning RAM for 30m
    const t0 = 100_000
    const d1 = evaluateDrainRetireDecision({
      activeWs: 2, activeStreams: 1, activeHttp: 1,
      lastDrainProbeOk: true, runningSessions: 0,
      drainedMs: 10_000, graceTimeoutMs: 1_800_000,
      idleWsGraceMs: 10_000, noRunningSessionsSince: null, now: t0,
    })
    assert.equal(d1.action, 'wait')
    assert.equal(d1.nextNoRunningSessionsSince, t0)

    const d2 = evaluateDrainRetireDecision({
      activeWs: 2, activeStreams: 1, activeHttp: 1,
      lastDrainProbeOk: true, runningSessions: 0,
      drainedMs: 25_000, graceTimeoutMs: 1_800_000,
      idleWsGraceMs: 10_000, noRunningSessionsSince: d1.nextNoRunningSessionsSince, now: t0 + 11_000,
    })
    assert.equal(d2.action, 'retire')
    assert.equal(d2.reason, 'idle-ws-grace-10000ms')

    // If runningSessions > 0, idleWsGraceMs NEVER retires early
    const d3 = evaluateDrainRetireDecision({
      activeWs: 2, activeStreams: 1, activeHttp: 1,
      lastDrainProbeOk: true, runningSessions: 1,
      drainedMs: 500_000, graceTimeoutMs: 1_800_000,
      idleWsGraceMs: 10_000, noRunningSessionsSince: t0, now: t0 + 500_000,
    })
    assert.equal(d3.action, 'wait')
    assert.equal(d3.nextNoRunningSessionsSince, null)
  })

  it('gateway seamlessly cuts over global/idle writes, preserves running sessions on draining gen, and supports cross-gen Stop', async () => {
    const {
      selectTargetGeneration,
      validateDrainResponse,
      notifyDraining,
      probeGenDrainStatus,
      extractSessionIdFromRpcPrefix,
      genOwnsRunningSession,
      readRequestPrefixForRouting,
    } = await import('../../gateway/gateway.mjs')

    // 1. validateDrainResponse + notifyDraining + probeGenDrainStatus propagate runningSessionIds
    const checked = validateDrainResponse({
      status: 200,
      json: { ok: true, draining: true, runningSessions: 1, runningSessionIds: ['sess-running', '', 42] },
    })
    assert.equal(checked.ok, true)
    assert.deepEqual(checked.runningSessionIds, ['sess-running'])

    const gen4 = {
      genId: 4,
      pid: 4444,
      port: 14004,
      state: 'active',
      retiring: false,
      runningSessions: null,
      runningSessionIds: null,
      lastDrainProbeOk: false,
      drainProbeUnsupported: false,
      drainProbeInFlight: false,
    }
    const gen5 = {
      genId: 5,
      pid: 5555,
      port: 14005,
      state: 'active',
      retiring: false,
      runningSessions: 0,
      runningSessionIds: null,
      lastDrainProbeOk: true,
      drainProbeUnsupported: false,
    }
    const genMap = new Map([[4, gen4], [5, gen5]])

    await notifyDraining(gen4, 'test-rollout', {
      requestJson: async () => ({
        status: 200,
        json: { ok: true, draining: true, runningSessions: 1, runningSessionIds: ['sess-run'] },
      }),
    })
    assert.equal(gen4.state, 'draining')
    assert.equal(gen4.runningSessionIds instanceof Set, true)
    assert.equal(genOwnsRunningSession(gen4, 'sess-run'), true)
    assert.equal(genOwnsRunningSession(gen4, 'sess-idle'), false)

    // 2. Host-global mutations cut over immediately from draining Gen 4 -> Gen 5
    for (const url of [
      '/api/session/create',
      '/api/session/fork',
      '/api/workspace/archiveSession',
      '/api/settings/update',
      '/api/credentials/set',
      '/api/pluginManager/installBundle',
      '/api/schedule/create',
      '/api/dsh-kernel-console.probe',
    ]) {
      const r = selectTargetGeneration(
        { method: 'POST', url, headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
        false,
        { active: gen5, genMap },
      )
      assert.equal(r.gen, gen5, `expected global cutover for ${url}`)
      assert.equal(r.cutover, true, `expected cutover=true for ${url}`)
      assert.equal(r.refreshCookie, true, `expected refreshCookie=true for ${url}`)
      assert.equal(r.crossGen, false)
    }

    // Internal kernel endpoints remain on Gen 4 (never cut over)
    const internal = selectTargetGeneration(
      { method: 'GET', url: '/api/dsh-kernel-console.internal.drain-status', headers: { host: '127.0.0.1:3082', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(internal.gen, gen4)
    assert.equal(internal.cutover, false)

    // 3. Session-scoped writes: idle session cuts over to Gen 5; running session stays on Gen 4
    for (const url of [
      '/api/session/prompt',
      '/api/session/selectModel',
      '/api/session/rename',
      '/api/fileUploads/upload',
      '/api/dshAcp/handoff',
    ]) {
      const idle = selectTargetGeneration(
        { method: 'POST', url, headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
        false,
        { active: gen5, genMap, sessionId: 'sess-idle' },
      )
      assert.equal(idle.gen, gen5, `idle session should cut over for ${url}`)
      assert.equal(idle.cutover, true)
      assert.equal(idle.refreshCookie, true)

      const running = selectTargetGeneration(
        { method: 'POST', url, headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
        false,
        { active: gen5, genMap, sessionId: 'sess-run' },
      )
      assert.equal(running.gen, gen4, `running session should remain on Gen 4 for ${url}`)
      assert.equal(running.cutover, false)
    }

    // Binary file upload uses ?sessionId= query parameter
    const idleUpload = selectTargetGeneration(
      { method: 'POST', url: '/api/session/uploadFileBinary?sessionId=sess-idle', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(idleUpload.gen, gen5)
    assert.equal(idleUpload.cutover, true)

    const runningUpload = selectTargetGeneration(
      { method: 'POST', url: '/api/session/uploadFileBinary?sessionId=sess-run', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(runningUpload.gen, gen4)
    assert.equal(runningUpload.cutover, false)

    // Fallback to OS session.lock inspection when runningSessionIds is unavailable (legacy gen)
    const legacyGen = { ...gen4, runningSessionIds: null }
    assert.equal(
      genOwnsRunningSession(legacyGen, 'sess-locked', {
        listLocks: () => ['/tmp/dsh-test/home/sessions/sess-locked/session.lock'],
      }),
      true,
    )
    assert.equal(
      genOwnsRunningSession(legacyGen, 'sess-unlocked', {
        listLocks: () => ['/tmp/dsh-test/home/sessions/sess-locked/session.lock'],
      }),
      false,
    )

    // 4. Cross-gen Stop: tab on Gen 5 (or no cookie) cancels session still running on Gen 4
    for (const url of ['/api/session/cancel', '/api/subagents/interruptByUser']) {
      for (const cookie of ['dsh_gen=5', '']) {
        const cross = selectTargetGeneration(
          { method: 'POST', url, headers: { host: 'dsh.example.test', ...(cookie ? { cookie } : {}) } },
          false,
          { active: gen5, genMap, sessionId: 'sess-run' },
        )
        assert.equal(cross.gen, gen4, `cross-gen cancel should hit Gen 4 for ${url} (cookie=${cookie})`)
        assert.equal(cross.crossGen, true)
        assert.equal(cross.refreshCookie, false)
        assert.equal(cross.cutover, false)
      }
      // Cancelling an idle session on Gen 5 stays on Gen 5
      const localCancel = selectTargetGeneration(
        { method: 'POST', url, headers: { host: 'dsh.example.test', cookie: 'dsh_gen=5' } },
        false,
        { active: gen5, genMap, sessionId: 'sess-idle' },
      )
      assert.equal(localCancel.gen, gen5)
      assert.equal(localCancel.crossGen, false)
    }

    // 5. Confirmed zero running sessions: /api/ HTTP and WS upgrades cut over, hashed static chunks stay on Gen 4
    await probeGenDrainStatus(gen4, {
      requestJson: async () => ({
        status: 200,
        json: { ok: true, draining: true, runningSessions: 0, runningSessionIds: [] },
      }),
    })
    assert.equal(gen4.runningSessions, 0)
    assert.equal(gen4.runningSessionIds.size, 0)

    const apiCutover = selectTargetGeneration(
      { method: 'POST', url: '/api/session/list', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(apiCutover.gen, gen5)
    assert.equal(apiCutover.cutover, true)
    assert.equal(apiCutover.refreshCookie, true)

    const wsCutover = selectTargetGeneration(
      { method: 'GET', url: '/api/remote.mux', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
      true,
      { active: gen5, genMap },
    )
    assert.equal(wsCutover.gen, gen5)
    assert.equal(wsCutover.cutover, true)

    const staticAsset = selectTargetGeneration(
      { method: 'GET', url: '/assets/chunk-abc123.js', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=4' } },
      false,
      { active: gen5, genMap },
    )
    assert.equal(staticAsset.gen, gen4)
    assert.equal(staticAsset.cutover, false)

    // 6. extractSessionIdFromRpcPrefix covers all Typert wire shapes + truncated streaming payloads
    assert.equal(
      extractSessionIdFromRpcPrefix(JSON.stringify({
        type: 'client-request',
        rpcId: 'r1',
        method: 'session/prompt',
        payload: { args: { request: { requestId: 'q1', sessionId: 'sess-a', content: [] } } },
      }), true),
      'sess-a',
    )
    assert.equal(
      extractSessionIdFromRpcPrefix(JSON.stringify({
        type: 'client-request',
        rpcId: 'r2',
        method: 'fileUploads/upload',
        payload: { args: { agentId: 'sess-b', request: { name: 'a.txt' } } },
      }), true),
      'sess-b',
    )
    assert.equal(
      extractSessionIdFromRpcPrefix(JSON.stringify({
        type: 'client-request',
        rpcId: 'r3',
        method: 'subagents/interruptByUser',
        payload: { args: { childSessionId: 'sess-child' } },
      }), true),
      'sess-child',
    )
    assert.equal(
      extractSessionIdFromRpcPrefix(JSON.stringify({
        type: 'client-request',
        rpcId: 'r4',
        method: 'dshAcp/setAgentSessionOption',
        payload: { args: { target: { sessionId: 'sess-acp', provider: 'acp-antigravity' } } },
      }), true),
      'sess-acp',
    )
    // Reject unsafe path-traversal sessionId
    assert.equal(
      extractSessionIdFromRpcPrefix(JSON.stringify({
        payload: { args: { request: { sessionId: '../escape' } } },
      }), true),
      null,
    )
    // Truncated >64 KiB streaming prefix still extracts sessionId
    const truncatedPrefix = '{"type":"client-request","rpcId":"r5","method":"session/prompt","payload":{"args":{"request":{"requestId":"q5","sessionId":"sess-big","content":[{"type":"text","text":"' + 'A'.repeat(2048)
    assert.equal(extractSessionIdFromRpcPrefix(truncatedPrefix, false), 'sess-big')

    // 7. Real HTTP round-trip for readRequestPrefixForRouting: lossless for both small and >maxBytes streaming bodies
    const httpMod = await import('node:http')
    const received = []
    const srv = httpMod.createServer(async (req, res) => {
      const peek = await readRequestPrefixForRouting(req, 1024)
      const tailChunks = []
      if (!peek.ended && !req.readableEnded) {
        for await (const chunk of req) tailChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const full = Buffer.concat([peek.prefix, ...tailChunks])
      received.push({ ended: peek.ended, prefixLen: peek.prefix.length, full })
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const port = srv.address().port
      const sendBody = (buf) => new Promise((resolve, reject) => {
        const req = httpMod.request({ hostname: '127.0.0.1', port, method: 'POST', path: '/api/session/prompt' }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        req.on('error', reject)
        // Write in small chunks to exercise streaming boundary
        for (let off = 0; off < buf.length; off += 333) {
          req.write(buf.subarray(off, Math.min(buf.length, off + 333)))
        }
        req.end()
      })

      const smallBuf = Buffer.from(JSON.stringify({ payload: { args: { request: { sessionId: 'sess-small' } } } }))
      const largeBuf = Buffer.from(
        '{"payload":{"args":{"request":{"sessionId":"sess-large","blob":"' + 'Z'.repeat(131072) + '"}}}}',
      )
      await sendBody(smallBuf)
      await sendBody(largeBuf)

      assert.equal(received.length, 2)
      assert.equal(received[0].ended, true)
      assert.equal(Buffer.compare(received[0].full, smallBuf), 0)
      assert.equal(received[1].ended, false)
      assert.equal(received[1].prefixLen, 1024)
      assert.equal(Buffer.compare(received[1].full, largeBuf), 0)
    } finally {
      await new Promise((resolve) => srv.close(resolve))
    }
  })

  it('real createGatewayHttpHandler & createGatewayUpgradeHandler: B1 small/large/chunked/aborted bodies, I3 3-gen routing, I4 stale/lock fallback & handoff wait, I5 $events/result, I6 archive sync, I7 endpoints, I8-I10 invariants', async () => {
    const httpMod = await import('node:http')
    const netMod = await import('node:net')
    const {
      createGatewayHttpHandler,
      createGatewayUpgradeHandler,
      evaluateDrainRetireDecision,
      validateDrainResponse,
      probeGenDrainStatus,
      selectTargetGeneration,
      genOwnsRunningSession,
      extractSessionIdsFromRpcPrefix,
    } = await import('../../gateway/gateway.mjs')

    // Start three real upstream HTTP servers representing Gen 1 (draining), Gen 2 (draining), Gen 3 (active).
    const hits = { 1: [], 2: [], 3: [] }
    let upstreamStatusOverride = { 1: 200, 2: 200, 3: 200 }
    let upstreamDelayMs = 0
    const startUpstream = (genNum) =>
      new Promise((resolve) => {
        const srv = httpMod.createServer(async (req, res) => {
          const chunks = []
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
          const body = Buffer.concat(chunks)
          hits[genNum].push({
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
            body,
          })
          if (upstreamDelayMs > 0) {
            await new Promise((r) => setTimeout(r, upstreamDelayMs))
          }
          const code = upstreamStatusOverride[genNum] || 200
          res.writeHead(code, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ gen: genNum, bytes: body.length }))
        })
        srv.on('upgrade', (req, socket) => {
          hits[genNum].push({ method: 'UPGRADE', url: req.url, headers: { ...req.headers } })
          const status = upstreamStatusOverride[genNum] === 403 ? '403 Forbidden' : '101 Switching Protocols'
          const payload =
            `HTTP/1.1 ${status}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n` +
            (status.startsWith('101') ? 'WSFRAME_OK' : '')
          socket.write(payload)
          socket.end()
        })
        srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
      })

    const u1 = await startUpstream(1)
    const u2 = await startUpstream(2)
    const u3 = await startUpstream(3)

    const nowMs = Date.now()
    const gen1 = {
      genId: 1, pid: 1001, port: u1.port, state: 'draining', retiring: false,
      runningSessions: 1, runningSessionIds: new Set(['sess-g1']),
      heldSessionIds: new Set(['sess-g1']), pendingAdmissions: 0,
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    const gen2 = {
      genId: 2, pid: 1002, port: u2.port, state: 'draining', retiring: false,
      runningSessions: 0, runningSessionIds: new Set(),
      heldSessionIds: new Set(), pendingAdmissions: 0,
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    const gen3 = {
      genId: 3, pid: 1003, port: u3.port, state: 'active', retiring: false,
      runningSessions: 0, runningSessionIds: new Set(),
      heldSessionIds: new Set(), pendingAdmissions: 0,
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    let currentActive = gen3
    const genMap = new Map([[1, gen1], [2, gen2], [3, gen3]])
    let dynamicLocks = { 1001: [], 1002: [], 1003: [] }
    const archiveEvents = []

    const gwServer = httpMod.createServer(
      createGatewayHttpHandler({
        getActiveGen: () => currentActive,
        genMap,
        listLocks: (pid) => dynamicLocks[pid] || [],
        onCheckDrainingRetire: () => {},
        probeDrain: async (g) => {
          archiveEvents.push(`probe:${g.genId}`)
        },
        syncOwners: async ({ active }) => {
          archiveEvents.push(`sync:${active.genId}`)
          return { ok: true }
        },
        gatewayEpoch: 'ep-test',
        handoffLockWaitMs: 300,
        handleControlRoutes: false,
      }),
    )
    gwServer.on(
      'upgrade',
      createGatewayUpgradeHandler({
        getActiveGen: () => currentActive,
        genMap,
        listLocks: (pid) => dynamicLocks[pid] || [],
        onCheckDrainingRetire: () => {},
        gatewayEpoch: 'ep-test',
      }),
    )
    await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve))
    const gwPort = gwServer.address().port

    const postGw = (path, bodyBuf, headers = {}, { chunkSize = 0 } = {}) =>
      new Promise((resolve, reject) => {
        const req = httpMod.request(
          {
            hostname: '127.0.0.1',
            port: gwPort,
            method: 'POST',
            path,
            headers: {
              ...(chunkSize > 0 ? { 'transfer-encoding': 'chunked' } : { 'content-length': bodyBuf.length }),
              ...headers,
            },
          },
          (res) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            )
          },
        )
        req.on('error', reject)
        if (chunkSize > 0 && bodyBuf.length > 0) {
          for (let off = 0; off < bodyBuf.length; off += chunkSize) {
            req.write(bodyBuf.subarray(off, Math.min(bodyBuf.length, off + chunkSize)))
          }
          req.end()
        } else {
          req.end(bodyBuf)
        }
      })

    try {
      // B1: REAL gateway HTTP handler handles 0B, 3B, 65535B, 65536B, 65537B, 131072B and chunked
      // bodies byte-for-byte on peeked routes (no hanging / dropped requests when req.destroyed=true on end).
      const prefix = '{"payload":{"args":{"request":{"sessionId":"sess-g1","pad":"'
      const suffix = '"}}}}'
      const makeSizedJson = (targetLen) => {
        if (targetLen === 0) return Buffer.alloc(0)
        if (targetLen === 3) return Buffer.from('{} ')
        const padLen = Math.max(0, targetLen - prefix.length - suffix.length)
        return Buffer.from(prefix + 'x'.repeat(padLen) + suffix)
      }
      for (const size of [0, 3, 65535, 65536, 65537, 131072]) {
        const buf = makeSizedJson(size)
        const expectedGen = size >= prefix.length + suffix.length ? 1 : 3
        hits[1].length = 0
        hits[3].length = 0
        const res = await postGw('/api/session/cancel', buf, { cookie: 'dsh_gen=3' })
        assert.equal(res.status, 200, `size=${size} must not hang or fail`)
        const json = JSON.parse(res.text)
        assert.equal(json.gen, expectedGen, `size=${size} routed to gen ${expectedGen}`)
        assert.equal(json.bytes, buf.length, `size=${size} exact byte length preserved`)
        assert.equal(Buffer.compare(hits[expectedGen][0].body, buf), 0, `size=${size} byte-for-byte identical`)
        assert.equal(res.headers['x-dsh-gen-epoch'], 'ep-test')
      }

      // B1 chunked body fidelity
      const chunkedBuf = makeSizedJson(70000)
      hits[1].length = 0
      const chunkedRes = await postGw('/api/session/prompt', chunkedBuf, { cookie: 'dsh_gen=3' }, { chunkSize: 1024 })
      assert.equal(chunkedRes.status, 200)
      assert.equal(Buffer.compare(hits[1][0].body, chunkedBuf), 0)

      // B1 aborted mid-body does not crash or leak upstream active counters
      await new Promise((resolve) => {
        const sock = netMod.connect(gwPort, '127.0.0.1', () => {
          sock.write(
            'POST /api/session/prompt HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Cookie: dsh_gen=1\r\n' +
            'Content-Length: 4096\r\n\r\n{"partial":true',
          )
          setTimeout(() => {
            sock.destroy()
            setTimeout(resolve, 40)
          }, 20)
        })
      })
      assert.equal(gen1.activeHttp, 0)
      assert.equal(gen1.activeUnaryHttp, 0)

      // I3 + M1 + I7: 3-gen stack (G1 owns sess-g1, browser holds intermediate draining cookie dsh_gen=2, G3 active).
      // Header-first x-dsh-route-session routes Stop, prompt, state, ACP team model/mode, retryModelSwitchInput,
      // and job/kill directly to G1, and strips internal routing headers before upstream!
      for (const [path, routeHeader] of [
        ['/api/session/cancel', 'sess-g1'],
        ['/api/session/prompt', 'sess-g1'],
        ['/api/session/state', 'sess-g1'],
        ['/api/dshAcp/retryModelSwitchInput', 'sess-g1'],
        ['/api/dshAcp/setTeamMemberModel', 'sess-member,sess-g1'],
        ['/api/dshAcp/setTeamMemberMode', 'sess-g1'],
        ['/api/job/kill', 'sess-g1'],
      ]) {
        hits[1].length = 0
        const r = await postGw(path, Buffer.from('{}'), {
          cookie: 'dsh_gen=2',
          'x-dsh-route-session': routeHeader,
        })
        assert.equal(r.status, 200)
        assert.equal(JSON.parse(r.text).gen, 1, `3-gen ${path} must hit real owner G1`)
        assert.equal(r.headers['x-dsh-gen-cross-gen'], '1')
        assert.equal(r.headers['set-cookie'], undefined, 'cross-gen must not overwrite browser cookie')
        assert.equal(hits[1][0].headers['x-dsh-route-session'], undefined, 'x-dsh-route-session must be stripped')
      }

      // I7 multi-ID body extraction (unrefreshed tab without header)
      assert.deepEqual(
        extractSessionIdsFromRpcPrefix(
          JSON.stringify({ payload: { args: { lead: 'sess-lead', sessionId: 'sess-member', model: 'm' } } }),
          true,
        ),
        ['sess-member', 'sess-lead'],
      )

      // I5: POST /api/$events/result routes by x-dsh-target-gen + matching x-dsh-target-epoch, strips headers,
      // and ignores mismatched epoch.
      hits[1].length = 0
      hits[3].length = 0
      const evHit = await postGw('/api/$events/result', Buffer.from('{"ok":true}'), {
        cookie: 'dsh_gen=3',
        'x-dsh-target-gen': '1',
        'x-dsh-target-epoch': 'ep-test',
      })
      assert.equal(evHit.status, 200)
      assert.equal(JSON.parse(evHit.text).gen, 1)
      assert.equal(evHit.headers['x-dsh-gen-cross-gen'], '1')
      assert.equal(hits[1][0].headers['x-dsh-target-gen'], undefined)
      assert.equal(hits[1][0].headers['x-dsh-target-epoch'], undefined)

      const evWrongEpoch = await postGw('/api/$events/result', Buffer.from('{"ok":true}'), {
        cookie: 'dsh_gen=3',
        'x-dsh-target-gen': '1',
        'x-dsh-target-epoch': 'ep-other',
      })
      assert.equal(JSON.parse(evWrongEpoch.text).gen, 3, 'mismatched epoch must fall back to activeGen')

      // I6: POST /api/workspace/archiveSession probes draining gens and syncs owners BEFORE forwarding to activeGen.
      archiveEvents.length = 0
      hits[3].length = 0
      const archRes = await postGw('/api/workspace/archiveSession', Buffer.from('{"payload":{"args":{"sessionId":"sess-g1"}}}'), {
        cookie: 'dsh_gen=1',
        'x-dsh-route-session': 'sess-g1',
      })
      assert.equal(archRes.status, 200)
      assert.equal(JSON.parse(archRes.text).gen, 3, 'workspace/archiveSession must always go to activeGen')
      assert.equal(archiveEvents.includes('probe:1'), true)
      assert.equal(archiveEvents.includes('probe:2'), true)
      assert.equal(archiveEvents.at(-1), 'sync:3')

      // I4: Probe failure / 404 / cardinality mismatch atomically invalidate runningSessionIds -> falls back to listLocks.
      const probeGen = {
        genId: 9, pid: 9009, port: 19009, state: 'draining', retiring: false,
        runningSessions: 1, runningSessionIds: new Set(['sess-old']),
        lastDrainProbeOk: true, lastDrainProbeAt: Date.now(), drainProbeUnsupported: false,
        drainProbeInFlight: false,
      }
      await probeGenDrainStatus(probeGen, {
        requestJson: async () => ({ status: 200, json: { ok: true, runningSessions: 2, runningSessionIds: ['only-one'] } }),
        onUpdated: () => {},
      })
      assert.equal(probeGen.lastDrainProbeOk, false)
      assert.equal(probeGen.runningSessionIds, null)
      assert.equal(probeGen.runningSessions, null)
      assert.equal(
        genOwnsRunningSession(probeGen, 'sess-locked', {
          listLocks: () => ['/home/sessions/sess-locked/session.lock'],
        }),
        true,
      )
      // Stale probe (> DRAIN_PROBE_STALE_MS) also falls back to listLocks instead of trusting stale runningSessionIds.
      const staleGen = {
        ...probeGen,
        runningSessions: 0,
        runningSessionIds: new Set(),
        lastDrainProbeOk: true,
        lastDrainProbeAt: Date.now() - 30_000,
      }
      assert.equal(
        genOwnsRunningSession(staleGen, 'sess-stale-lock', {
          listLocks: () => ['/home/sessions/sess-stale-lock/session.lock'],
        }),
        true,
      )

      // I4/B2: Handoff lock-wait pauses briefly when a draining gen no longer reports sess-handoff as running
      // yet still holds its session.lock, letting the lock clear before proxying to activeGen.
      dynamicLocks[1001] = ['/home/sessions/sess-handoff/session.lock']
      setTimeout(() => { dynamicLocks[1001] = [] }, 60)
      const waitStart = Date.now()
      const handoffRes = await postGw('/api/session/prompt', Buffer.from('{}'), {
        cookie: 'dsh_gen=3',
        'x-dsh-route-session': 'sess-handoff',
      })
      const elapsed = Date.now() - waitStart
      assert.equal(handoffRes.status, 200)
      assert.equal(JSON.parse(handoffRes.text).gen, 3)
      assert.equal(elapsed >= 45, true, `expected handoff lock wait >=45ms, got ${elapsed}ms`)

      // I9: Response-time Set-Cookie and x-dsh-gen-cutover are suppressed on upstream 5xx AND when activeGen moves mid-flight.
      upstreamStatusOverride[3] = 500
      const errCutover = await postGw('/api/session/create', Buffer.from('{}'), { cookie: 'dsh_gen=2' })
      assert.equal(errCutover.status, 500)
      assert.equal(errCutover.headers['set-cookie'], undefined, '5xx must not emit Set-Cookie')
      assert.equal(errCutover.headers['x-dsh-gen-cutover'], undefined, '5xx must not emit x-dsh-gen-cutover')
      upstreamStatusOverride[3] = 200

      // I9: Active gen moves mid-flight during slow upstream response -> suppress stale Set-Cookie & cutover.
      upstreamDelayMs = 80
      const inFlightCutover = postGw('/api/session/create', Buffer.from('{}'), { cookie: 'dsh_gen=2' })
      setTimeout(() => {
        currentActive = { ...gen3, genId: 4 }
      }, 20)
      const movedRes = await inFlightCutover
      assert.equal(movedRes.status, 200)
      assert.equal(movedRes.headers['set-cookie'], undefined, 'moved activeGen must suppress Set-Cookie')
      assert.equal(movedRes.headers['x-dsh-gen-cutover'], undefined, 'moved activeGen must suppress cutover')
      upstreamDelayMs = 0
      currentActive = gen3

      // I9: WebSocket Upgrade cutover injects Set-Cookie on 101 Switching Protocols without corrupting trailing WS bytes,
      // and does NOT inject on non-101 response.
      const runRawUpgrade = (cookieHeader) =>
        new Promise((resolve, reject) => {
          const sock = netMod.connect(gwPort, '127.0.0.1', () => {
            sock.write(
              'GET /api/remote.mux HTTP/1.1\r\n' +
              'Host: 127.0.0.1\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              `Cookie: ${cookieHeader}\r\n\r\n`,
            )
          })
          const chunks = []
          sock.on('data', (c) => chunks.push(c))
          sock.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')))
          sock.on('error', reject)
        })
      const ws101 = await runRawUpgrade('dsh_gen=2')
      assert.equal(ws101.includes('HTTP/1.1 101 Switching Protocols'), true)
      assert.equal(ws101.includes('Set-Cookie: dsh_gen=3; Path=/; SameSite=Lax'), true)
      assert.equal(ws101.endsWith('\r\n\r\nWSFRAME_OK'), true)

      upstreamStatusOverride[3] = 403
      const ws403 = await runRawUpgrade('dsh_gen=2')
      assert.equal(ws403.includes('HTTP/1.1 403 Forbidden'), true)
      assert.equal(ws403.includes('Set-Cookie:'), false)
      upstreamStatusOverride[3] = 200

      // I8: validateDrainResponse rejects incomplete admission / storage draining.
      assert.equal(
        validateDrainResponse({ status: 200, json: { ok: true, draining: true, admissionsDrained: false } }).ok,
        false,
      )
      assert.equal(
        validateDrainResponse({ status: 200, json: { ok: true, draining: true, storageWritesDrained: false } }).ok,
        false,
      )

      // I10: evaluateDrainRetireDecision waits past idleWsGraceMs when activeUnaryHttp > 0 (activeHttp=1, activeStreams=0)
      // or pendingAdmissions > 0.
      const t0 = 5_000_000
      const unaryWait = evaluateDrainRetireDecision({
        activeWs: 1,
        activeStreams: 0,
        activeHttp: 1,
        activeUnaryHttp: 1,
        activeSessionLocks: 0,
        pendingAdmissions: 0,
        drainProbeUnsupported: false,
        lastDrainProbeOk: true,
        runningSessions: 0,
        drainedMs: 30_000,
        graceTimeoutMs: 1_800_000,
        idleWsGraceMs: 10_000,
        noRunningSessionsSince: t0,
        now: t0 + 25_000,
      })
      assert.equal(unaryWait.action, 'wait', 'in-flight unary HTTP must block idle-ws-grace retirement')

      const admWait = evaluateDrainRetireDecision({
        activeWs: 1,
        activeStreams: 0,
        activeHttp: 0,
        activeUnaryHttp: 0,
        activeSessionLocks: 0,
        pendingAdmissions: 1,
        drainProbeUnsupported: false,
        lastDrainProbeOk: true,
        runningSessions: 0,
        drainedMs: 30_000,
        graceTimeoutMs: 1_800_000,
        idleWsGraceMs: 10_000,
        noRunningSessionsSince: t0,
        now: t0 + 25_000,
      })
      assert.equal(admWait.action, 'wait', 'pendingAdmissions must block idle-ws-grace retirement')

      // Check selectTargetGeneration with stale drainingZeroRunning does NOT prematurely cut over generic /api/ reads.
      const staleRead = selectTargetGeneration(
        { method: 'POST', url: '/api/session/list', headers: { host: 'dsh.example.test', cookie: 'dsh_gen=2' } },
        false,
        { active: gen3, genMap, now: nowMs + 60_000 },
      )
      assert.equal(staleRead.gen, gen2, 'stale drain probe must not trigger drainingZeroRunning cutover')
    } finally {
      await new Promise((resolve) => gwServer.close(resolve))
      await new Promise((resolve) => u1.srv.close(resolve))
      await new Promise((resolve) => u2.srv.close(resolve))
      await new Promise((resolve) => u3.srv.close(resolve))
    }
  })

  it('KernelConsoleService two-phase enterDraining, inbox/pending drain status, updateDrainingOwners, and archiveStopSession', async () => {
    const { KernelConsoleService } = await import('../src/host/service.js')
    const clearGlobals = () => {
      delete globalThis[Symbol.for('dsh.kernel.draining')]
      delete globalThis[Symbol.for('dsh.kernel.closingAdmissions')]
      delete globalThis[Symbol.for('dsh.kernel.admissionWaiters')]
      delete globalThis[Symbol.for('dsh.kernel.pendingAdmissionSessions')]
      delete globalThis[Symbol.for('dsh.kernel.pendingPromptSessions')]
      delete globalThis[Symbol.for('dsh.kernel.drainWaiters')]
    }
    clearGlobals()
    try {
      const stopCalls = []
      const syncedCalls = []
      const fakeCtx = {
        root: {
          parallel: async (event, payload) => {
            if (event === 'workspace/session-stop') stopCalls.push(payload.sessionId)
            return []
          },
        },
        get(name) {
          if (name === 'agents') {
            return {
              list: () => [
                { id: 'sess-inbox', status: 'idle', inbox: { hasPending: true, nextTurn: ['queued'] } },
                { id: 'sess-held-idle', status: 'idle', inbox: { hasPending: false, nextTurn: [] } },
              ],
            }
          }
          if (name === 'sessionController') {
            return {
              externalObservedRunning: new Set(),
              setDrainingCrossGenRunning: (ids, opts) => {
                syncedCalls.push({ ids: [...ids], uncertain: Boolean(opts?.uncertain), hasStop: typeof opts?.archiveStop === 'function' })
              },
            }
          }
          return undefined
        },
      }
      const svc = new KernelConsoleService({ ctx: fakeCtx, workspaceRoot: process.cwd() })

      // 1. getDrainStatus includes inbox-pending agents, pendingPromptSessions, pendingAdmissionSessions, and heldSessionIds.
      globalThis[Symbol.for('dsh.kernel.pendingPromptSessions')] = new Map([['sess-prompting', 1]])
      globalThis[Symbol.for('dsh.kernel.pendingAdmissionSessions')] = new Set(['sess-admitting'])
      let resolveAdm
      const admPromise = new Promise((resolve) => { resolveAdm = resolve })
      globalThis[Symbol.for('dsh.kernel.admissionWaiters')] = new Set([admPromise])

      const st = svc.getDrainStatus()
      assert.equal(st.ok, true)
      assert.deepEqual(st.runningSessionIds, ['sess-admitting', 'sess-inbox', 'sess-prompting'])
      assert.deepEqual(st.heldSessionIds, ['sess-admitting', 'sess-held-idle', 'sess-inbox', 'sess-prompting'])
      assert.equal(st.pendingAdmissions, 1)

      // 2. updateDrainingOwners forwards running ids + uncertainty + delegates while active.
      const upd = svc.updateDrainingOwners({
        sessions: [{ sessionId: 'sess-remote', genId: 1, port: 13999 }],
        uncertain: false,
      })
      assert.equal(upd.ok, true)
      assert.deepEqual(syncedCalls, [{ ids: ['sess-remote'], uncertain: false, hasStop: true }])

      // 3. enterDraining Phase 1 sets closingAdmissions BEFORE awaiting admissionWaiters, then flips Phase 2 draining
      //    and clears cross-gen mirrors; subsequent updateDrainingOwners on a draining service returns 409.
      let enteredPhase2 = false
      const drainCall = svc.enterDraining({ reason: 'test', rolloutId: 'roll-1', admissionDrainTimeoutMs: 1000 })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(globalThis[Symbol.for('dsh.kernel.closingAdmissions')], true)
      assert.equal(globalThis[Symbol.for('dsh.kernel.draining')], undefined, 'Phase 2 draining must wait for admissionWaiters')
      globalThis[Symbol.for('dsh.kernel.admissionWaiters')].delete(admPromise)
      resolveAdm()
      const drainRes = await drainCall
      enteredPhase2 = globalThis[Symbol.for('dsh.kernel.draining')] === true
      assert.equal(enteredPhase2, true)
      assert.equal(drainRes.admissionsDrained, true)
      assert.equal(drainRes.storageWritesDrained, true)

      const updWhileDraining = svc.updateDrainingOwners({
        sessions: [{ sessionId: 'sess-remote', genId: 1, port: 13999 }],
        uncertain: false,
      })
      assert.equal(updWhileDraining.ok, false)
      assert.equal(updWhileDraining.statusCode, 409)

      // 4. archiveStopSession triggers authentic workspace/session-stop parallel hook.
      const stopped = await svc.archiveStopSession('sess-inbox')
      assert.equal(stopped.ok, true)
      assert.deepEqual(stopCalls, ['sess-inbox'])
    } finally {
      clearGlobals()
    }
  })

  it('R2-B1 deterministic >64 KiB body with complete=true and readableEnded=false forwards 100% byte-for-byte', async () => {
    const httpMod = await import('node:http')
    const { Readable } = await import('node:stream')
    const { createGatewayHttpHandler } = await import('../../gateway/gateway.mjs')

    const received = []
    const upstream = httpMod.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const body = Buffer.concat(chunks)
      received.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bytes: body.length }))
    })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upPort = upstream.address().port

    const nowMs = Date.now()
    const gen1 = {
      genId: 1, pid: 2001, port: upPort, state: 'draining', retiring: false,
      runningSessions: 1, runningSessionIds: new Set(['sess-big']),
      heldSessionIds: new Set(['sess-big']), pendingAdmissions: 0,
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    const gen2 = {
      genId: 2, pid: 2002, port: upPort, state: 'active', retiring: false,
      runningSessions: 0, runningSessionIds: new Set(),
      heldSessionIds: new Set(), pendingAdmissions: 0,
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    const handler = createGatewayHttpHandler({
      getActiveGen: () => gen2,
      genMap: new Map([[1, gen1], [2, gen2]]),
      listLocks: (pid) => (pid === 2001 ? ['/home/sessions/sess-big/session.lock'] : []),
      onCheckDrainingRetire: () => {},
      gatewayEpoch: 'ep-r2b1',
      handleControlRoutes: false,
    })

    const prefix = '{"payload":{"args":{"request":{"sessionId":"sess-big","pad":"'
    const suffix = '"}}}}'
    try {
      for (const size of [65537, 70000, 131072]) {
        const bodyBuf = Buffer.from(prefix + 'a'.repeat(size - prefix.length - suffix.length) + suffix)
        assert.equal(bodyBuf.length, size)
        received.length = 0

        // Construct an in-memory IncomingMessage where the parser has already buffered the entire body
        // (`complete=true`) while Node's readable buffer still holds unread bytes (`readableEnded=false`).
        const req = new Readable({ read() {} })
        req.method = 'POST'
        req.url = '/api/session/prompt'
        req.headers = {
          host: '127.0.0.1',
          cookie: 'dsh_gen=2',
          'content-type': 'application/json',
          'content-length': String(bodyBuf.length),
        }
        req.complete = true
        req.aborted = false
        req.push(bodyBuf.subarray(0, 65536))
        req.push(bodyBuf.subarray(65536))
        req.push(null)

        const responseDone = new Promise((resolve, reject) => {
          const outChunks = []
          const res = {
            headersSent: false,
            destroyed: false,
            writableEnded: false,
            statusCode: 200,
            headers: {},
            writeHead(code, hdrs) {
              this.statusCode = code
              this.headers = hdrs || {}
              this.headersSent = true
            },
            setHeader(k, v) { this.headers[k.toLowerCase()] = v },
            write(chunk) { outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true },
            end(chunk) {
              if (chunk) outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
              this.writableEnded = true
              resolve({ status: this.statusCode, text: Buffer.concat(outChunks).toString('utf8') })
            },
            on() {},
            once() {},
            emit() {},
            destroy(err) { this.destroyed = true; if (err) reject(err) },
          }
          Promise.resolve(handler(req, res)).catch(reject)
        })

        const result = await responseDone
        assert.equal(result.status, 200, `size=${size} must succeed`)
        assert.equal(JSON.parse(result.text).bytes, size, `size=${size} upstream must receive all bytes`)
        assert.equal(received.length, 1)
        assert.equal(Buffer.compare(received[0], bodyBuf), 0, `size=${size} must be byte-for-byte identical`)
      }
    } finally {
      await new Promise((resolve) => upstream.close(resolve))
    }
  })

  it('R2-B4 prevents cross-gen mirror ghost owners across G1->G2->G3 and unifies owner arbitration between sync and HTTP routing', async () => {
    const { KernelConsoleService } = await import('../src/host/service.js')
    const {
      resolveDrainingOwnerForSession,
      findDrainingOwnerForSessions,
      syncDrainingOwnersToActiveGen,
    } = await import('../../gateway/gateway.mjs')

    // Part A: G2 receives synthetic cross-gen api-session/status(sess-g1, true) -> MUST NOT report sess-g1 in getDrainStatus()!
    const statusListeners = []
    const crossGenSet = new Set(['sess-g1'])
    const fakeCtx = {
      on(event, fn) {
        if (event === 'api-session/status') statusListeners.push(fn)
        return () => {}
      },
      get(name) {
        if (name === 'agents') return { list: () => [], activeLeaseSessionIds: () => [] }
        if (name === 'sessionController') {
          return {
            externalObservedRunning: new Set(),
            isDrainingCrossGenRunning: (id) => crossGenSet.has(id),
            setDrainingCrossGenRunning: (ids) => {
              crossGenSet.clear()
              for (const id of ids) crossGenSet.add(id)
            },
          }
        }
        return undefined
      },
    }
    const g2Svc = new KernelConsoleService({ ctx: fakeCtx, workspaceRoot: process.cwd() })
    for (const fn of statusListeners) fn('sess-g1', true)
    const status = g2Svc.getDrainStatus()
    assert.equal(status.ok, true)
    assert.deepEqual(status.runningSessionIds, [], 'cross-gen mirror must never leak into local drain telemetry')

    // Part B: Unified arbitration between syncDrainingOwnersToActiveGen and findDrainingOwnerForSessions.
    const nowMs = Date.now()
    const g1 = {
      genId: 1, pid: 3001, port: 13101, state: 'draining', retiring: false,
      runningSessions: 1, runningSessionIds: new Set(['sess-dup']),
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
    }
    const g2 = {
      genId: 2, pid: 3002, port: 13102, state: 'draining', retiring: false,
      runningSessions: 1, runningSessionIds: new Set(['sess-dup']),
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
    }
    const g3 = {
      genId: 3, pid: 3003, port: 13103, state: 'active', retiring: false,
      runningSessions: 0, runningSessionIds: new Set(),
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
    }
    const genMap = new Map([[1, g1], [2, g2], [3, g3]])

    // Case 1: No OS lock -> both sync and HTTP pick highest genId (G2).
    let syncedPayload = null
    await syncDrainingOwnersToActiveGen({
      active: g3,
      genMap,
      listLocks: () => [],
      now: nowMs,
      requestJson: async (_port, _m, _p, _h, body) => {
        syncedPayload = body
        return { status: 200, json: { ok: true } }
      },
    })
    const httpWinnerNoLock = findDrainingOwnerForSessions(['sess-dup'], { active: g3, genMap, listLocks: () => [], now: nowMs })
    assert.equal(syncedPayload.sessions[0].genId, 2)
    assert.equal(httpWinnerNoLock.genId, 2)

    // Case 2: OS lock on G1 -> both sync and HTTP pick G1!
    const lockG1 = (pid) => (pid === 3001 ? ['/home/sessions/sess-dup/session.lock'] : [])
    await syncDrainingOwnersToActiveGen({
      active: g3,
      genMap,
      listLocks: lockG1,
      now: nowMs,
      requestJson: async (_port, _m, _p, _h, body) => {
        syncedPayload = body
        return { status: 200, json: { ok: true } }
      },
    })
    const httpWinnerLockG1 = findDrainingOwnerForSessions(['sess-dup'], { active: g3, genMap, listLocks: lockG1, now: nowMs })
    assert.equal(syncedPayload.sessions[0].genId, 1)
    assert.equal(httpWinnerLockG1.genId, 1)

    // Case 3: OS lock on activeGen G3 -> resolveDrainingOwnerForSession returns null (active owns it!).
    const lockActive = (pid) => (pid === 3003 ? ['/home/sessions/sess-dup/session.lock'] : [])
    assert.equal(
      resolveDrainingOwnerForSession('sess-dup', { active: g3, genMap, listLocks: lockActive, now: nowMs }),
      null,
    )
  })

  it('R2-B5 two-phase reversible enterDraining rollback, abortDraining, and Phase-2 storage-drain reconciliation', async () => {
    const { KernelConsoleService } = await import('../src/host/service.js')
    const { notifyDraining } = await import('../../gateway/gateway.mjs')
    const clearGlobals = () => {
      delete globalThis[Symbol.for('dsh.kernel.draining')]
      delete globalThis[Symbol.for('dsh.kernel.closingAdmissions')]
      delete globalThis[Symbol.for('dsh.kernel.admissionWaiters')]
      delete globalThis[Symbol.for('dsh.kernel.pendingAdmissionSessions')]
      delete globalThis[Symbol.for('dsh.kernel.drainWaiters')]
    }
    clearGlobals()
    try {
      const fakeCtx = {
        get(name) {
          if (name === 'agents') return { list: () => [], activeLeaseSessionIds: () => [] }
          if (name === 'sessionController') return { externalObservedRunning: new Set() }
          return undefined
        },
      }
      const svc = new KernelConsoleService({ ctx: fakeCtx, workspaceRoot: process.cwd() })

      // 1. Stuck admission waiter -> Phase 1 times out -> rolls back to active with HTTP 409 (NOT locked read-only!).
      const stuckAdm = new Promise(() => {})
      globalThis[Symbol.for('dsh.kernel.admissionWaiters')] = new Set([stuckAdm])
      const timedOut = await svc.enterDraining({
        reason: 'r2-b5-timeout',
        rolloutId: 'roll-timeout',
        admissionDrainTimeoutMs: 40,
      })
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.statusCode, 409)
      assert.equal(timedOut.phase, 'active')
      assert.equal(timedOut.draining, false)
      assert.equal(globalThis[Symbol.for('dsh.kernel.closingAdmissions')], false)
      assert.equal(globalThis[Symbol.for('dsh.kernel.draining')], undefined)

      // 2. Explicit abortDraining during closing-admissions cancels Phase 1 cleanly and restores writable active state.
      const pendingDrain = svc.enterDraining({
        reason: 'r2-b5-abort',
        rolloutId: 'roll-abort',
        admissionDrainTimeoutMs: 2000,
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(svc.getDrainStatus().drainPhase, 'closing-admissions')
      const aborted = svc.abortDraining({ rolloutId: 'roll-abort' })
      assert.equal(aborted.ok, true)
      assert.equal(aborted.aborted, true)
      const drainAbortedRes = await pendingDrain
      assert.equal(drainAbortedRes.ok, false)
      assert.equal(drainAbortedRes.statusCode, 409)
      assert.equal(globalThis[Symbol.for('dsh.kernel.closingAdmissions')], false)
      assert.equal(globalThis[Symbol.for('dsh.kernel.draining')], undefined)

      // 3. Once Phase 2 commits, abortDraining refuses rollback with 409.
      globalThis[Symbol.for('dsh.kernel.admissionWaiters')].clear()
      const committed = await svc.enterDraining({ reason: 'r2-b5-commit', rolloutId: 'roll-commit' })
      assert.equal(committed.ok, true)
      assert.equal(committed.phase, 'draining')
      const lateAbort = svc.abortDraining({ rolloutId: 'roll-commit' })
      assert.equal(lateAbort.ok, false)
      assert.equal(lateAbort.statusCode, 409)

      // 4. Gateway notifyDraining rejects on 409 Phase-1 rollback with `oldGenStillActive=true`.
      const oldGen1 = { genId: 10, port: 13910, state: 'active' }
      await assert.rejects(
        () => notifyDraining(oldGen1, 'test-r2-b5', {
          rolloutId: 'roll-gw-1',
          requestJson: async () => ({
            status: 409,
            json: { ok: false, code: 'DRAIN_ADMISSIONS_TIMEOUT', draining: false, phase: 'active' },
          }),
        }),
        (err) => err && err.oldGenStillActive === true,
      )

      // 5. Gateway notifyDraining reconciles Phase-2 `draining-storage` until storageWritesDrained=true!
      const oldGen2 = { genId: 11, port: 13911, state: 'active' }
      let pollCount = 0
      const phase2Res = await notifyDraining(oldGen2, 'test-r2-b5', {
        rolloutId: 'roll-gw-2',
        storageReconcilePollMs: 10,
        requestJson: async (_port, method, path) => {
          if (method === 'POST' && path.includes('drain')) {
            return {
              status: 200,
              json: {
                ok: true,
                draining: true,
                phase: 'draining-storage',
                admissionsDrained: true,
                storageWritesDrained: false,
                runningSessions: 1,
                runningSessionIds: ['sess-1'],
              },
            }
          }
          pollCount += 1
          return {
            status: 200,
            json: {
              ok: true,
              draining: true,
              drainPhase: pollCount >= 2 ? 'draining' : 'draining-storage',
              admissionsDrained: true,
              storageWritesDrained: pollCount >= 2,
              runningSessions: 1,
              runningSessionIds: ['sess-1'],
            },
          }
        },
      })
      assert.equal(phase2Res.ok, true)
      assert.equal(pollCount >= 2, true, 'must wait for storageWritesDrained=true before committing cutover')
    } finally {
      clearGlobals()
    }
  })

  it('R2-I2, R2-I4, R2-I6, R2-M1: fail-closed cardinality/archive-sync, fresh-cache lock refresh, post-unary probe gating, and extended prefix extraction', async () => {
    const httpMod = await import('node:http')
    const {
      createGatewayHttpHandler,
      evaluateDrainRetireDecision,
      validateDrainResponse,
      extractSessionIdsFromRpcPrefix,
    } = await import('../../gateway/gateway.mjs')

    // R2-I2: validateDrainResponse cardinality mismatch nulls BOTH runningSessions and runningSessionIds!
    const mismatch = validateDrainResponse({
      status: 200,
      json: { ok: true, draining: true, runningSessions: 2, runningSessionIds: ['only-one'] },
    })
    assert.equal(mismatch.ok, true)
    assert.equal(mismatch.runningSessions, null)
    assert.equal(mismatch.runningSessionIds, null)

    // R2-I6: evaluateDrainRetireDecision clears nextNoRunningSessionsSince while unary HTTP is in flight,
    // AND requires a fresh probe started AFTER lastUnaryHttpCompletedAt before idle-ws quick retire.
    const t0 = 10_000_000
    const duringUnary = evaluateDrainRetireDecision({
      activeWs: 1,
      activeStreams: 0,
      activeHttp: 1,
      activeUnaryHttp: 1,
      activeSessionLocks: 0,
      pendingAdmissions: 0,
      drainProbeUnsupported: false,
      lastDrainProbeOk: true,
      runningSessions: 0,
      drainedMs: 30_000,
      graceTimeoutMs: 1_800_000,
      idleWsGraceMs: 10_000,
      noRunningSessionsSince: t0,
      now: t0 + 25_000,
    })
    assert.equal(duringUnary.action, 'wait')
    assert.equal(duringUnary.nextNoRunningSessionsSince, null, 'in-flight unary HTTP must clear stale idle timer')

    const rightAfterUnary = evaluateDrainRetireDecision({
      activeWs: 1,
      activeStreams: 0,
      activeHttp: 0,
      activeUnaryHttp: 0,
      activeSessionLocks: 0,
      pendingAdmissions: 0,
      drainProbeUnsupported: false,
      lastDrainProbeOk: true,
      runningSessions: 0,
      drainedMs: 30_000,
      graceTimeoutMs: 1_800_000,
      idleWsGraceMs: 10_000,
      noRunningSessionsSince: t0,
      lastUnaryHttpCompletedAt: t0 + 25_000,
      lastDrainProbeStartedAt: t0 + 24_000,
      now: t0 + 25_001,
    })
    assert.equal(rightAfterUnary.action, 'wait', 'must wait for a probe started after last unary HTTP completed')

    // R2-M1: Extended prefix extraction covers target, parentSessionId, leadSessionId even on truncated (>64 KiB) prefix.
    const truncatedPrefix = '{"payload":{"args":{"target":"sess-target","parentSessionId":"sess-parent","leadSessionId":"sess-lead","blob":"' + 'x'.repeat(200)
    assert.deepEqual(
      extractSessionIdsFromRpcPrefix(truncatedPrefix, false),
      ['sess-target', 'sess-parent', 'sess-lead'],
    )

    // R2-I4 + R2-I2 live handler test:
    // 1. workspace/archiveSession returns HTTP 503 without forwarding when syncOwners fails.
    // 2. Fresh cache claiming G1 owns sess-contradict while OS lock is absent triggers live probeDrain refresh!
    const upHits = { 1: 0, 2: 0 }
    const makeSrv = (id) => new Promise((resolve) => {
      const srv = httpMod.createServer((_req, res) => {
        upHits[id] += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ gen: id }))
      })
      srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
    })
    const u1 = await makeSrv(1)
    const u2 = await makeSrv(2)
    const nowMs = Date.now()
    const g1 = {
      genId: 1, pid: 4001, port: u1.port, state: 'draining', retiring: false,
      runningSessions: 1, runningSessionIds: new Set(['sess-contradict']),
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    const g2 = {
      genId: 2, pid: 4002, port: u2.port, state: 'active', retiring: false,
      runningSessions: 0, runningSessionIds: new Set(),
      lastDrainProbeOk: true, lastDrainProbeAt: nowMs, drainProbeUnsupported: false,
      activeHttp: 0, activeStreams: 0, activeUnaryHttp: 0, activeWs: 0,
    }
    let currentLocks = () => []
    let probeBehavior = (gen) => {
      gen.runningSessions = 0
      gen.runningSessionIds = new Set()
      gen.lastDrainProbeAt = Date.now()
    }
    let probeRefreshed = 0
    const gw = httpMod.createServer(
      createGatewayHttpHandler({
        getActiveGen: () => g2,
        genMap: new Map([[1, g1], [2, g2]]),
        listLocks: (pid) => currentLocks(pid),
        onCheckDrainingRetire: () => {},
        probeDrain: async (gen) => {
          probeRefreshed += 1
          probeBehavior(gen)
        },
        syncOwners: async () => ({ ok: false }),
        gatewayEpoch: 'ep-i2i4',
        handleControlRoutes: false,
      }),
    )
    await new Promise((resolve) => gw.listen(0, '127.0.0.1', resolve))
    const gwPort = gw.address().port
    const post = (path, headers = {}, body = '{}') => new Promise((resolve, reject) => {
      const payload = Buffer.from(body, 'utf8')
      const req = httpMod.request(
        { hostname: '127.0.0.1', port: gwPort, method: 'POST', path, headers: { 'content-length': payload.length, ...headers } },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
        },
      )
      req.on('error', reject)
      req.end(payload)
    })
    try {
      // While G1 genuinely owns sess-contradict and syncOwners fails:
      probeBehavior = (gen) => {
        gen.runningSessions = 1
        gen.runningSessionIds = new Set(['sess-contradict'])
        gen.lastDrainProbeAt = Date.now()
      }
      // 1a. Archiving the draining-owned session -> 503, ZERO upstream forwarding.
      const archOwnedFail = await post(
        '/api/workspace/archiveSession',
        { cookie: 'dsh_gen=2' },
        '{"payload":{"args":{"sessionId":"sess-contradict"}}}',
      )
      assert.equal(archOwnedFail.status, 503)
      assert.equal(upHits[2], 0, 'archiveSession must NOT forward owned draining session when syncOwners fails')

      // 1b. Archiving an unrelated idle session -> MUST NOT deadlock workspace; forwards cleanly to active G2!
      const archIdle = await post(
        '/api/workspace/archiveSession',
        { cookie: 'dsh_gen=2' },
        '{"payload":{"args":{"sessionId":"sess-idle-old"}}}',
      )
      assert.equal(archIdle.status, 200)
      assert.equal(upHits[2], 1, 'archiveSession for an idle unrelated session must still reach activeGen')

      // Direction 1: Fresh cache claims G1 owns sess-contradict while OS lock is absent -> live refresh clears stale G1 claim -> routes to G2!
      g1.runningSessions = 1
      g1.runningSessionIds = new Set(['sess-contradict'])
      g1.lastDrainProbeAt = Date.now()
      currentLocks = () => []
      probeBehavior = (gen) => {
        gen.runningSessions = 0
        gen.runningSessionIds = new Set()
        gen.lastDrainProbeAt = Date.now()
      }
      probeRefreshed = 0
      const promptRes = await post('/api/session/prompt', {
        cookie: 'dsh_gen=2',
        'x-dsh-route-session': 'sess-contradict',
      })
      assert.equal(promptRes.status, 200)
      assert.equal(probeRefreshed >= 1, true, 'cache-present vs OS-lock-absent contradiction must trigger live drain refresh')
      assert.equal(JSON.parse(promptRes.text).gen, 2, 'after refresh confirms G1 finished, prompt routes to active G2')

      // Direction 2: Fresh cache omits sess-locked while G1 DOES hold OS lock -> live refresh adds sess-locked -> routes to G1!
      g1.runningSessions = 0
      g1.runningSessionIds = new Set()
      g1.lastDrainProbeAt = Date.now()
      currentLocks = (pid) => (pid === 4001 ? ['/home/sessions/sess-locked/session.lock'] : [])
      probeBehavior = (gen) => {
        gen.runningSessions = 1
        gen.runningSessionIds = new Set(['sess-locked'])
        gen.lastDrainProbeAt = Date.now()
      }
      probeRefreshed = 0
      const lockedRes = await post('/api/session/prompt', {
        cookie: 'dsh_gen=2',
        'x-dsh-route-session': 'sess-locked',
      })
      assert.equal(lockedRes.status, 200)
      assert.equal(probeRefreshed >= 1, true, 'cache-absent vs OS-lock-present contradiction must trigger live drain refresh')
      assert.equal(JSON.parse(lockedRes.text).gen, 1, 'after refresh confirms G1 owns sess-locked, prompt routes to draining G1')
    } finally {
      gw.closeAllConnections?.()
      u1.srv.closeAllConnections?.()
      u2.srv.closeAllConnections?.()
      await new Promise((resolve) => gw.close(resolve))
      await new Promise((resolve) => u1.srv.close(resolve))
      await new Promise((resolve) => u2.srv.close(resolve))
    }
  })

  it('live two-service HTTP integration: G1 draining <-> G2 active session-state, NDJSON session-follow, NDJSON remote-events approval bridge, and archive-activity/stop', async () => {
    const httpMod = await import('node:http')
    const { KernelConsoleService } = await import('../src/host/service.js')
    const { registerKernelConsoleHttpRoutes, GEN_CONTROL_TOKEN_HEADER } = await import('../src/host/http.js')

    const prevToken = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = 'test-gen-secret-token'

    // Helper: mount registerKernelConsoleHttpRoutes onto a real Node HTTP server.
    const startConsoleServer = async (service) => {
      const routes = new Map()
      const fakeConnection = {
        fetch: {
          register(route) {
            routes.set(route.path, route.fetch)
            return () => routes.delete(route.path)
          },
        },
      }
      registerKernelConsoleHttpRoutes(fakeConnection, { service })
      const srv = httpMod.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        const handler = routes.get(url.pathname)
        if (!handler) {
          res.writeHead(404)
          res.end('not found')
          return
        }
        const chunks = []
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        const bodyBuf = Buffer.concat(chunks)
        const ac = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) ac.abort()
        })
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v)
        }
        const webReq = new Request(url.toString(), {
          method: req.method,
          headers,
          signal: ac.signal,
          ...(req.method === 'POST' ? { body: bodyBuf } : {}),
        })
        const webRes = await handler(webReq)
        const outHeaders = {}
        webRes.headers.forEach((v, k) => { outHeaders[k] = v })
        res.writeHead(webRes.status, outHeaders)
        if (!webRes.body) {
          res.end()
          return
        }
        const reader = webRes.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            res.write(Buffer.from(value))
          }
        } catch {
          // stream aborted
        } finally {
          res.end()
        }
      })
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
      return { srv, port: srv.address().port }
    }

    // G1 (draining owner): live open session, live assistant-stream, pending approval, subagent activity!
    const g1SessionListeners = new Set()
    const g1AssistantListeners = new Set()
    const g1StatusListeners = new Set()
    const g1BridgeListeners = new Set()
    const g1ApprovalResults = []
    const g1StopCalls = []
    const g1Events = [
      { seq: 0, type: 'turn/start', time: 1, data: { turnId: 't1' } },
      { seq: 1, type: 'step/start', time: 2, data: { stepId: 's1', turnId: 't1' } },
      { seq: 2, type: 'user/message', time: 3, data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    ]
    const g1Agent = {
      id: 'sess-live',
      status: 'running',
      inbox: {
        hasPending: true,
        nextStep: [{ id: 'q-steer', source: { kind: 'user', rpcId: 'rpc-steer' }, content: [{ type: 'text', text: 'steer-live' }] }],
        nextTurn: [{ id: 'q-turn', source: { kind: 'user', rpcId: 'rpc-turn' }, content: [{ type: 'text', text: 'queue-live' }] }],
      },
      session: { id: 'sess-live', seq: 3, events: g1Events },
    }
    const g1PendingFrame = {
      type: 'waterfall',
      event: 'permission/approve',
      eventId: 'ev-bridge-1',
      agentId: 'sess-live',
      request: { prompt: 'allow bash?' },
    }
    const g1On = (event, fn) => {
      if (event === 'session/event') { g1SessionListeners.add(fn); return () => g1SessionListeners.delete(fn) }
      if (event === 'agent/assistant-stream') { g1AssistantListeners.add(fn); return () => g1AssistantListeners.delete(fn) }
      if (event === 'agent/status') { g1StatusListeners.add(fn); return () => g1StatusListeners.delete(fn) }
      return () => {}
    }
    const g1Ctx = {
      root: {
        on: g1On,
        waterfall: async (event) => (event === 'workspace/session-activity' ? [{ kind: 'turn' }, { kind: 'subagent', activeCount: 1 }] : []),
        parallel: async (event, payload) => {
          if (event === 'workspace/session-stop') g1StopCalls.push(payload.sessionId)
          return []
        },
      },
      on: g1On,
      get(name) {
        if (name === 'agents') return { get: (id) => (id === 'sess-live' ? g1Agent : undefined), list: () => [g1Agent], activeLeaseSessionIds: () => [] }
        if (name === 'sessions') return { get: (id) => (id === 'sess-live' ? g1Agent.session : undefined) }
        if (name === 'typertGateway') {
          return {
            getPendingRemoteEvents: () => [{ event: 'permission/approve', agentId: 'sess-live' }],
            attachCrossGenEventBridge: (onFrame) => {
              g1BridgeListeners.add(onFrame)
              onFrame(g1PendingFrame)
              return () => g1BridgeListeners.delete(onFrame)
            },
            receiveCrossGenEventResult: (eventId, outcome) => {
              g1ApprovalResults.push({ eventId, outcome })
              return true
            },
          }
        }
        return undefined
      },
    }
    const g1Service = new KernelConsoleService({ ctx: g1Ctx, workspaceRoot: process.cwd() })
    const g1Server = await startConsoleServer(g1Service)

    // G2 (active): wires updateDrainingOwners -> connects live NDJSON remote-events bridge to G1,
    // exposes readExternalState, openOwnerFollow, archiveActivity, archiveStop!
    let g2Delegates = null
    const g2BridgedApprovals = []
    const g2Ctx = {
      get(name) {
        if (name === 'agents') return { list: () => [], activeLeaseSessionIds: () => [] }
        if (name === 'sessionController') {
          return {
            externalObservedRunning: new Set(),
            setDrainingCrossGenRunning: (_ids, opts) => { g2Delegates = opts },
          }
        }
        if (name === 'typertGateway') {
          return {
            bridgeExternalRemoteEvent: (frame, onResult) => {
              g2BridgedApprovals.push({ frame, onResult })
              return () => {}
            },
          }
        }
        return undefined
      },
    }
    const g2Service = new KernelConsoleService({ ctx: g2Ctx, workspaceRoot: process.cwd() })
    const g2Server = await startConsoleServer(g2Service)

    try {
      // Sync draining owners into G2 pointing at real G1 HTTP port!
      const syncRes = g2Service.updateDrainingOwners({
        sessions: [{ sessionId: 'sess-live', genId: 1, port: g1Server.port }],
        ports: [g1Server.port],
        uncertain: false,
      })
      assert.equal(syncRes.ok, true)
      assert.ok(g2Delegates)

      // 1. Live approval bridge (R2-B3): G2 auto-connects NDJSON stream to G1, receives pending approval,
      //    and answering on G2 POSTs back to G1's .internal.remote-event-result!
      const waitUntil = async (pred, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs
        while (!pred()) {
          if (Date.now() > deadline) throw new Error('waitUntil timed out')
          await new Promise((r) => setTimeout(r, 15))
        }
      }
      await waitUntil(() => g2BridgedApprovals.length === 1)
      assert.equal(g2BridgedApprovals[0].frame.eventId, 'ev-bridge-1')
      await g2BridgedApprovals[0].onResult({ kind: 'result', value: 'allowed' })
      await waitUntil(() => g1ApprovalResults.length === 1)
      assert.deepEqual(g1ApprovalResults[0], {
        eventId: 'ev-bridge-1',
        outcome: { kind: 'result', value: 'allowed' },
      })

      // 2. Live state proxy (R2-B2): G2 reads live queue + pendingInput from G1 over real HTTP!
      const state = await g2Delegates.readExternalState('sess-live', new AbortController().signal)
      assert.equal(state.running, true)
      assert.deepEqual(state.queue, [
        { id: 'q-turn', placement: 'queued', rpcId: 'rpc-turn', content: [{ type: 'text', text: 'queue-live' }] },
        { id: 'q-steer', placement: 'steering', rpcId: 'rpc-steer', content: [{ type: 'text', text: 'steer-live' }] },
      ])
      assert.equal(state.pendingInput.length, 1)

      // 3. Live NDJSON owner follow (R2-B2): open afterSeq=2, emit live assistant-stream + real assistant/message(3) + turn/end(4) + idle handoff!
      const followAbort = new AbortController()
      const frames = []
      const followDone = (async () => {
        for await (const frame of g2Delegates.openOwnerFollow('sess-live', 2, true, followAbort.signal)) {
          frames.push(frame)
          if (frame.type === 'handoff') break
        }
      })()
      await waitUntil(() => g1SessionListeners.size === 1)
      for (const fn of g1AssistantListeners) {
        fn({ agent: g1Agent, frame: { kind: 'delta', text: 'streamed-from-g1' } })
      }
      const ev3 = { seq: 3, type: 'assistant/message', time: 4, data: { content: [{ type: 'text', text: 'streamed-from-g1' }] } }
      const ev4 = { seq: 4, type: 'turn/end', time: 5, data: { turnId: 't1', status: 'completed' } }
      g1Events.push(ev3, ev4)
      for (const fn of g1SessionListeners) {
        fn(g1Agent.session, ev3)
        fn(g1Agent.session, ev4)
      }
      g1Agent.status = 'idle'
      g1Agent.inbox.hasPending = false
      g1Agent.inbox.nextTurn = []
      g1Agent.inbox.nextStep = []
      for (const fn of g1StatusListeners) fn({ agent: g1Agent, status: 'idle' })
      await followDone
      assert.equal(frames.some((f) => f.type === 'assistant-stream' && f.frame.text === 'streamed-from-g1'), true)
      assert.equal(frames.some((f) => f.type === 'events' && f.events.some((e) => e.seq === 3 && e.type === 'assistant/message')), true)
      assert.equal(frames.some((f) => f.type === 'handoff' && f.finalCursor === 4), true)

      // 4. Live cross-gen archive-activity & archive-stop over real HTTP (R2-I4)!
      const act = await g2Delegates.archiveActivity('sess-live')
      assert.deepEqual(act, [{ kind: 'turn' }, { kind: 'subagent', activeCount: 1 }])
      await g2Delegates.archiveStop('sess-live')
      assert.deepEqual(g1StopCalls, ['sess-live'])

      // Clean up bridges before closing servers.
      g2Service.updateDrainingOwners({ sessions: [], ports: [], uncertain: false })
      // Unauthenticated request to internal route must fail closed (403).
      const unauth = await fetch(`http://127.0.0.1:${g1Server.port}/api/dsh-kernel-console.internal.session-state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-live' }),
      })
      assert.equal(unauth.status, 403)
      // Authenticated direct check works.
      const auth = await fetch(`http://127.0.0.1:${g1Server.port}/api/dsh-kernel-console.internal.session-state`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [GEN_CONTROL_TOKEN_HEADER]: 'test-gen-secret-token',
        },
        body: JSON.stringify({ sessionId: 'sess-live' }),
      })
      assert.equal(auth.status, 200)
    } finally {
      g2Service.updateDrainingOwners({ sessions: [], ports: [], uncertain: false })
      g1Server.srv.closeAllConnections?.()
      g2Server.srv.closeAllConnections?.()
      await new Promise((resolve) => g1Server.srv.close(resolve))
      await new Promise((resolve) => g2Server.srv.close(resolve))
      if (prevToken === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevToken
    }
  })

  it('closes Round-3 targeted regressions: rejected protocol, Phase-2 candidate retention, rolloutId/null-json validation, pre-cutover owner sync, and post-unary 503 backoff', async () => {
    const {
      validateDrainResponse,
      syncDrainingOwnersToActiveGen,
      executeRolloutSteps,
      checkDrainingRetire,
    } = await import('../../gateway/gateway.mjs')

    // 1. receiveLocalRemoteEventResult accepts official 'rejected' outcome and rejects non-protocol 'error'
    const receivedOutcomes = []
    const svc = new KernelConsoleService({
      ctx: {
        get(name) {
          if (name === 'typertGateway') {
            return {
              receiveCrossGenEventResult: (eventId, outcome) => {
                receivedOutcomes.push({ eventId, outcome })
                return true
              },
            }
          }
          return undefined
        },
      },
      workspaceRoot: process.cwd(),
    })
    const rejectedRes = svc.receiveLocalRemoteEventResult({
      eventId: 'ev-1',
      outcome: { kind: 'rejected', error: { name: 'Error', message: 'user-denied' } },
    })
    assert.equal(rejectedRes.ok, true)
    assert.equal(rejectedRes.statusCode, 200)
    assert.equal(rejectedRes.accepted, true)
    assert.equal(receivedOutcomes.length, 1)
    assert.equal(receivedOutcomes[0].outcome.kind, 'rejected')
    const legacyBadRes = svc.receiveLocalRemoteEventResult({
      eventId: 'ev-2',
      outcome: { kind: 'error', message: 'not-in-protocol' },
    })
    assert.equal(legacyBadRes.ok, false)
    assert.equal(legacyBadRes.statusCode, 400)

    // 2. validateDrainResponse rejects mismatched rolloutId; syncDrainingOwnersToActiveGen rejects HTTP 200 + json:null
    const mismatch = validateDrainResponse(
      { status: 200, json: { ok: true, draining: true, rolloutId: 'wrong-id', runningSessions: 0, runningSessionIds: [] } },
      'expected-id',
    )
    assert.equal(mismatch.ok, false)
    assert.match(mismatch.error, /rolloutId mismatch/)
    const nullJsonSync = await syncDrainingOwnersToActiveGen({
      active: { genId: 2, port: 19002, state: 'active', retiring: false },
      genMap: new Map(),
      listLocks: () => [],
      requestJson: async () => ({ status: 200, json: null, text: '' }),
    })
    assert.equal(nullJsonSync.ok, false)

    // 3. executeRolloutSteps retains candidate on Phase-2 drainCommittedStoragePending instead of retiring it
    const oldGen = { genId: 1, pid: 1001, port: 19001, state: 'active', retiring: false }
    const newGen = { genId: 2, pid: 1002, port: 19002, state: 'candidate', retiring: false }
    const retired = []
    let activatedGen = null
    let deferredHook = null
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen,
          reason: 'test-phase2-pending',
          syncHook: async () => ({ ran: false }),
          spawnGen: async () => newGen,
          waitReady: async () => {},
          probeCandidate: async () => ({ ok: true, preStepOk: true, modelCatalogOk: true }),
          drainGen: async () => {
            const err = new Error('storage still flushing')
            err.drainCommittedStoragePending = true
            err.runningSessions = 1
            err.runningSessionIds = ['sess-1']
            throw err
          },
          retireGen: (g, r) => {
            retired.push([g.genId, r])
            return true
          },
          activateGen: (g) => {
            g.state = 'active'
            activatedGen = g.genId
          },
          monitorDrain: () => {},
          syncOwners: async () => ({ ok: true }),
          onStoragePendingCutover: (ctx) => {
            deferredHook = ctx
          },
        }),
      (err) => err.drainCommittedStoragePending === true && err.candidateRetained === true && err.pendingCutover === true,
    )
    assert.deepEqual(retired, [])
    assert.equal(oldGen.state, 'draining')
    assert.equal(oldGen.retireLocked, true)
    assert.ok(deferredHook)
    await deferredHook.completeDeferredCutover()
    assert.equal(activatedGen, 2)
    assert.equal(oldGen.retireLocked, false)

    // 3b. Bounded timeout fallback: if oldGen storage writes stay stuck forever, deferred cutover forces cutover cleanly.
    const stuckOld = { genId: 11, pid: 1011, port: 19011, state: 'active', retiring: false }
    const stuckNew = { genId: 12, pid: 1012, port: 19012, state: 'candidate', retiring: false }
    let forcedActivated = null
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: stuckOld,
          reason: 'test-phase2-timeout-fallback',
          syncHook: async () => ({ ran: false }),
          spawnGen: async () => stuckNew,
          waitReady: async () => {},
          probeCandidate: async () => ({ ok: true, preStepOk: true, modelCatalogOk: true }),
          drainGen: async () => {
            const err = new Error('storage stuck')
            err.drainCommittedStoragePending = true
            err.runningSessions = 0
            err.runningSessionIds = []
            throw err
          },
          reconcileStorageDrain: async () => ({ known: true, draining: true, storageWritesDrained: false, drainPhase: 'draining-storage' }),
          storagePendingCutoverTimeoutMs: 120,
          storagePendingCutoverPollMs: 25,
          retireGen: () => true,
          activateGen: (g) => {
            g.state = 'active'
            forcedActivated = g.genId
          },
          monitorDrain: () => {},
          syncOwners: async () => ({ ok: true }),
        }),
      (err) => err.drainCommittedStoragePending === true && err.candidateRetained === true,
    )
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(forcedActivated, 12, 'bounded timeout fallback must force deferred cutover instead of deadlocking forever')
    assert.equal(stuckOld.retireLocked, false)

    // 4. executeRolloutSteps syncs draining owners BEFORE activateGen(newGen)
    const callOrder = []
    const oldGen2 = { genId: 3, pid: 1003, port: 19003, state: 'active', retiring: false }
    const newGen2 = { genId: 4, pid: 1004, port: 19004, state: 'candidate', retiring: false }
    await executeRolloutSteps({
      oldGen: oldGen2,
      reason: 'test-pre-cutover-sync',
      syncHook: async () => ({ ran: false }),
      spawnGen: async () => newGen2,
      waitReady: async () => {},
      probeCandidate: async () => ({ ok: true, preStepOk: true, modelCatalogOk: true }),
      drainGen: async (g) => {
        g.state = 'draining'
        return { ok: true, draining: true }
      },
      syncOwners: async (opts) => {
        callOrder.push(['syncOwners', opts.active.genId, Boolean(opts.allowCandidate)])
        return { ok: true }
      },
      activateGen: (g) => {
        callOrder.push(['activateGen', g.genId])
        g.state = 'active'
      },
      monitorDrain: () => {},
    })
    assert.deepEqual(callOrder, [
      ['syncOwners', 4, true],
      ['activateGen', 4],
    ])

    // 5. checkDrainingRetire backs off on post-unary 503 instead of tight-looping in one turn
    const now = Date.now()
    const failingGen = {
      genId: 5,
      pid: 1005,
      port: 19005,
      state: 'draining',
      retiring: false,
      drainedAt: new Date(now - 20_000).toISOString(),
      activeWs: 1,
      activeStreams: 0,
      activeHttp: 0,
      activeUnaryHttp: 0,
      lastUnaryHttpCompletedAt: now - 10,
      lastDrainProbeStartedAt: now - 5_000,
      lastDrainProbeAttemptAt: now - 5_000,
      lastDrainProbeOk: true,
      drainProbeInFlight: false,
      drainProbeUnsupported: false,
      graceTimeoutMs: 600_000,
      idleWsGraceMs: 10_000,
      noRunningSessionsSince: null,
      idleSince: null,
    }
    let probeCount = 0
    checkDrainingRetire(failingGen, {
      now,
      listLocks: () => [],
      retire: () => false,
      isActiveGen: () => false,
      probe: async (g) => {
        probeCount += 1
        g.lastDrainProbeAttemptAt = Date.now()
        g.lastDrainProbeOk = false
      },
    })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(probeCount, 1)
  })

  it('enforces Erlang two-generation draining: unlimited for 2 live gens, arms timed shutdown only when a 3rd gen activates, and preserves idle fast-retire', async () => {
    const {
      evaluateDrainRetireDecision,
      reconcileErlangDrainDeadlines,
      executeRolloutSteps,
      checkDrainingRetire,
      createGatewayHttpHandler,
    } = await import('../../gateway/gateway.mjs')

    // 1. evaluateDrainRetireDecision: graceDeadlineAt=null never force-retires while busy even after hours,
    //    but still retires promptly when runningSessions drops to 0.
    const t0 = 1_000_000_000
    const longBusy = evaluateDrainRetireDecision({
      activeWs: 1,
      runningSessions: 1,
      lastDrainProbeOk: true,
      drainedMs: 6 * 60 * 60 * 1000, // 6 hours > 30m graceTimeoutMs
      graceTimeoutMs: 1_800_000,
      graceDeadlineAt: null,
      now: t0 + 6 * 60 * 60 * 1000,
    })
    assert.equal(longBusy.action, 'wait')
    assert.equal(longBusy.busy, true)

    const idleFastRetire = evaluateDrainRetireDecision({
      activeWs: 1,
      activeStreams: 1,
      activeHttp: 1,
      activeUnaryHttp: 0,
      runningSessions: 0,
      lastDrainProbeOk: true,
      drainedMs: 15_000,
      graceTimeoutMs: 1_800_000,
      graceDeadlineAt: null,
      idleWsGraceMs: 10_000,
      noRunningSessionsSince: t0,
      now: t0 + 10_000,
    })
    assert.equal(idleFastRetire.action, 'retire')
    assert.equal(idleFastRetire.reason, 'idle-ws-grace-10000ms')

    const armedBeforeDeadline = evaluateDrainRetireDecision({
      activeWs: 1,
      runningSessions: 1,
      lastDrainProbeOk: true,
      drainedMs: 3_600_000,
      graceTimeoutMs: 60_000,
      graceDeadlineAt: t0 + 60_000,
      now: t0 + 59_999,
    })
    assert.equal(armedBeforeDeadline.action, 'wait')

    const armedAtDeadline = evaluateDrainRetireDecision({
      activeWs: 1,
      runningSessions: 1,
      lastDrainProbeOk: true,
      drainedMs: 3_600_000,
      graceTimeoutMs: 60_000,
      graceDeadlineAt: t0 + 60_000,
      now: t0 + 60_000,
    })
    assert.equal(armedAtDeadline.action, 'retire')
    assert.equal(armedAtDeadline.reason, 'grace-timeout-60000ms')

    // 2. Multi-generation rollout lifecycle: G1 -> G2 (2 gens, unlimited) -> failed G3 (still unlimited)
    //    -> G3 (3 gens, arms G1 from T3, keeps G2 unlimited) -> G4 (keeps G1's T3 deadline, arms G2 from T4, keeps G3 unlimited).
    let clock = 2_000_000_000
    const genMap = new Map()
    const makeGen = (genId, state = 'starting') => {
      const g = {
        genId,
        pid: 2000 + genId,
        port: 19000 + genId,
        state,
        retiring: false,
        retireLocked: false,
        activeWs: 1,
        activeStreams: 0,
        activeHttp: 0,
        activeUnaryHttp: 0,
        runningSessions: 1,
        runningSessionIds: new Set([`sess-g${genId}`]),
        heldSessionIds: new Set(),
        pendingAdmissions: 0,
        lastDrainProbeOk: true,
        lastDrainProbeAt: clock,
        lastDrainProbeStartedAt: clock,
        lastDrainProbeAttemptAt: clock,
        lastUnaryHttpCompletedAt: 0,
        drainProbeInFlight: false,
        drainProbeUnsupported: false,
        graceTimeoutMs: 60_000,
        drainPolicy: 'erlang',
        graceDeadlineAt: null,
        graceArmedAt: null,
        graceArmedByGenId: null,
        drainedAt: null,
        startedAt: new Date(clock).toISOString(),
        retiredAt: null,
        exitCode: null,
        idleSince: null,
        noRunningSessionsSince: null,
      }
      genMap.set(genId, g)
      return g
    }

    const g1 = makeGen(1, 'active')
    const g2 = makeGen(2, 'starting')
    const res12 = await executeRolloutSteps({
      oldGen: g1,
      graceTimeoutMs: 60_000,
      genMap,
      now: () => clock,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => g2,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      probeCandidate: async () => ({ ok: true }),
      drainGen: async (g) => {
        g.state = 'draining'
        g.drainedAt = new Date(clock).toISOString()
      },
      syncOwners: async () => ({ ok: true }),
      activateGen: (g) => { g.state = 'active' },
      monitorDrain: () => {},
    })
    assert.equal(res12.ok, true)
    assert.equal(res12.drainPolicy, 'erlang')
    assert.deepEqual(res12.armedDrainingGenerations, [])
    assert.equal(g1.graceDeadlineAt, null)

    // 4 hours pass with G1 still busy: checkDrainingRetire must NOT retire G1!
    clock += 4 * 60 * 60 * 1000
    g1.lastDrainProbeAttemptAt = clock
    let g1RetiredReason = null
    checkDrainingRetire(g1, {
      now: clock,
      listLocks: () => [],
      probe: async (g) => { g.lastDrainProbeAttemptAt = Date.now() },
      isActiveGen: (g) => g === g2,
      retire: (g, reason) => { g.retiring = true; g1RetiredReason = reason; return true },
    })
    assert.equal(g1RetiredReason, null)

    // A failed G3 rollout (probe failure before cutover) must NOT arm G1!
    const g3Fail = makeGen(3, 'starting')
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: g2,
          graceTimeoutMs: 60_000,
          genMap,
          now: () => clock,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => g3Fail,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          probeCandidate: async () => ({ ok: false }),
          drainGen: async () => {},
          retireGen: (g) => { g.state = 'retired'; g.retiring = true },
          monitorDrain: () => {},
        }),
      /failed the final pre-drain check/,
    )
    assert.equal(g1.graceDeadlineAt, null)

    // Successful G3 rollout: 3 live gens (G1 draining, G2 draining, G3 active) -> arms G1 from T3, keeps G2 unlimited!
    const t3 = clock
    const g3 = makeGen(4, 'starting')
    const res23 = await executeRolloutSteps({
      oldGen: g2,
      graceTimeoutMs: 90_000,
      genMap,
      now: () => clock,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => g3,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      probeCandidate: async () => ({ ok: true }),
      drainGen: async (g) => {
        g.state = 'draining'
        g.drainedAt = new Date(clock).toISOString()
      },
      syncOwners: async () => ({ ok: true }),
      activateGen: (g) => { g.state = 'active' },
      monitorDrain: () => {},
    })
    assert.equal(res23.ok, true)
    assert.equal(g2.graceDeadlineAt, null)
    assert.equal(g1.graceDeadlineAt, t3 + 60_000)
    assert.equal(g1.graceArmedByGenId, 4)
    assert.equal(res23.armedDrainingGenerations.length, 1)
    assert.equal(res23.armedDrainingGenerations[0].genId, 1)

    // G4 arrives 20s later: G1 keeps original T3+60s deadline (monotonic!), G2 gets armed at T4+90s, G3 stays unlimited!
    clock = t3 + 20_000
    const t4 = clock
    const g4 = makeGen(5, 'starting')
    const res34 = await executeRolloutSteps({
      oldGen: g3,
      graceTimeoutMs: 120_000,
      genMap,
      now: () => clock,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => g4,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      probeCandidate: async () => ({ ok: true }),
      drainGen: async (g) => {
        g.state = 'draining'
        g.drainedAt = new Date(clock).toISOString()
      },
      syncOwners: async () => ({ ok: true }),
      activateGen: (g) => { g.state = 'active' },
      monitorDrain: () => {},
    })
    assert.equal(res34.ok, true)
    assert.equal(g1.graceDeadlineAt, t3 + 60_000) // NOT extended!
    assert.equal(g2.graceDeadlineAt, t4 + 90_000)
    assert.equal(g2.graceArmedByGenId, 5)
    assert.equal(g3.graceDeadlineAt, null)
    assert.deepEqual(res34.armedDrainingGenerations.map((x) => x.genId), [2])

    // At T3 + 59_999ms G1 still waits; at T3 + 60_000ms G1 retires!
    g1.lastDrainProbeAttemptAt = t3 + 59_999
    checkDrainingRetire(g1, {
      now: t3 + 59_999,
      listLocks: () => [],
      probe: async (g) => { g.lastDrainProbeAttemptAt = Date.now() },
      isActiveGen: (g) => g === g4,
      retire: (g, reason) => { g.retiring = true; g1RetiredReason = reason; return true },
    })
    assert.equal(g1RetiredReason, null)

    g1.lastDrainProbeAttemptAt = t3 + 60_000
    checkDrainingRetire(g1, {
      now: t3 + 60_000,
      listLocks: () => [],
      probe: async (g) => { g.lastDrainProbeAttemptAt = Date.now() },
      isActiveGen: (g) => g === g4,
      retire: (g, reason) => { g.retiring = true; g1RetiredReason = reason; return true },
    })
    assert.equal(g1RetiredReason, 'grace-timeout-60000ms')

    // 3. Explicit drainPolicy='timed' arms immediately even on a 2-gen rollout
    const timedMap = new Map()
    const tg1 = { genId: 10, pid: 2010, port: 19010, state: 'active', retiring: false, retireLocked: false }
    const tg2 = { genId: 11, pid: 2011, port: 19011, state: 'starting', retiring: false, retireLocked: false }
    timedMap.set(10, tg1)
    timedMap.set(11, tg2)
    const timedRes = await executeRolloutSteps({
      oldGen: tg1,
      graceTimeoutMs: 45_000,
      drainPolicy: 'timed',
      genMap: timedMap,
      now: () => t4,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => tg2,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      probeCandidate: async () => ({ ok: true }),
      drainGen: async (g) => { g.state = 'draining' },
      syncOwners: async () => ({ ok: true }),
      activateGen: (g) => { g.state = 'active' },
      monitorDrain: () => {},
    })
    assert.equal(timedRes.drainPolicy, 'timed')
    assert.equal(tg1.graceDeadlineAt, t4 + 45_000)
    assert.deepEqual(timedRes.armedDrainingGenerations.map((x) => x.genId), [10])

    // 4. Deferred Phase-2 storage cutover arms older draining gen only once completeDeferredCutover activates newGen
    const defMap = new Map()
    const dg1 = {
      genId: 20, pid: 2020, port: 19020, state: 'draining', retiring: false, retireLocked: false,
      drainPolicy: 'erlang', graceTimeoutMs: 30_000, graceDeadlineAt: null,
    }
    const dg2 = {
      genId: 21, pid: 2021, port: 19021, state: 'active', retiring: false, retireLocked: false,
      drainPolicy: 'erlang', graceTimeoutMs: 30_000, graceDeadlineAt: null,
    }
    const dg3 = {
      genId: 22, pid: 2022, port: 19022, state: 'starting', retiring: false, retireLocked: false,
      drainPolicy: 'erlang', graceTimeoutMs: 30_000, graceDeadlineAt: null,
    }
    defMap.set(20, dg1)
    defMap.set(21, dg2)
    defMap.set(22, dg3)
    let deferredTrigger = null
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: dg2,
          graceTimeoutMs: 30_000,
          genMap: defMap,
          now: () => t4 + 1000,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => dg3,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          probeCandidate: async () => ({ ok: true }),
          drainGen: async () => {
            const err = new Error('storage pending')
            err.drainCommittedStoragePending = true
            throw err
          },
          syncOwners: async () => ({ ok: true }),
          activateGen: (g) => { g.state = 'active' },
          monitorDrain: () => {},
          onStoragePendingCutover: ({ completeDeferredCutover }) => {
            deferredTrigger = completeDeferredCutover
          },
        }),
      /storage pending/,
    )
    // Before deferred cutover finishes, dg1 is still NOT armed!
    assert.equal(dg1.graceDeadlineAt, null)
    await deferredTrigger()
    // Once dg3 activates, dg2 stays unlimited and dg1 gets armed!
    assert.equal(dg2.graceDeadlineAt, null)
    assert.equal(dg1.graceDeadlineAt, t4 + 1000 + 30_000)
    assert.equal(dg1.graceArmedByGenId, 22)

    // 5. /_gateway/status exposes drainPolicy, graceTimeoutMs, graceDeadlineAt, graceArmedByGenId;
    //    /_gateway/rollout forwards drainPolicy cleanly.
    const { default: http } = await import('node:http')
    const seenRollouts = []
    const gwHandler = createGatewayHttpHandler({
      getActiveGen: () => g4,
      genMap,
      onPerformRollout: async (opts) => {
        seenRollouts.push(opts)
        return { ok: true, ...opts }
      },
    })
    const gwServer = http.createServer(gwHandler)
    await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve))
    try {
      const port = gwServer.address().port
      const statusRes = await fetch(`http://127.0.0.1:${port}/_gateway/status`).then((r) => r.json())
      assert.equal(statusRes.ok, true)
      const g1View = statusRes.generations.find((g) => g.genId === 1)
      const g3View = statusRes.generations.find((g) => g.genId === 4)
      assert.equal(g1View.drainPolicy, 'erlang')
      assert.equal(g1View.graceDeadlineAt, new Date(t3 + 60_000).toISOString())
      assert.equal(g1View.graceArmedByGenId, 4)
      assert.equal(g3View.drainPolicy, 'erlang')
      assert.equal(g3View.graceDeadlineAt, null)
      assert.equal(g3View.graceArmedByGenId, null)

      const rolloutRes = await fetch(`http://127.0.0.1:${port}/_gateway/rollout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'test-timed', drainPolicy: 'timed', graceTimeoutMs: 12_000 }),
      }).then((r) => r.json())
      assert.equal(rolloutRes.ok, true)
      assert.equal(seenRollouts[0].drainPolicy, 'timed')
      assert.equal(seenRollouts[0].graceTimeoutMs, 12_000)
    } finally {
      gwServer.closeAllConnections?.()
      await new Promise((resolve) => gwServer.close(resolve))
    }

    // 6. reconcileErlangDrainDeadlines with maxUnlimitedDrainingGens=0 arms immediately
    const zeroMap = new Map([
      [1, { genId: 1, state: 'draining', retiring: false, retireLocked: false, drainPolicy: 'erlang', graceTimeoutMs: 5_000, graceDeadlineAt: null }],
      [2, { genId: 2, state: 'active', retiring: false, retireLocked: false }],
    ])
    const zeroArmed = reconcileErlangDrainDeadlines({
      active: zeroMap.get(2),
      genMap: zeroMap,
      maxUnlimitedDrainingGens: 0,
      now: t4,
      triggerGenId: 2,
    })
    assert.deepEqual(zeroArmed.map((x) => x.genId), [1])
    assert.equal(zeroMap.get(1).graceDeadlineAt, t4 + 5_000)

    // 7. Astra P0-2 regression: candidate dies DURING await syncOwners -> must NOT activate or arm G1
    const syncDeathMap = new Map()
    const sd1 = {
      genId: 30, pid: 2030, port: 19030, state: 'draining', retiring: false, retireLocked: false,
      drainPolicy: 'erlang', graceTimeoutMs: 30_000, graceDeadlineAt: null,
    }
    const sd2 = {
      genId: 31, pid: 2031, port: 19031, state: 'active', retiring: false, retireLocked: false,
      drainPolicy: 'erlang', graceTimeoutMs: 30_000, graceDeadlineAt: null,
    }
    const sd3 = {
      genId: 32, pid: 2032, port: 19032, state: 'starting', retiring: false, retireLocked: false,
      exitCode: null,
    }
    syncDeathMap.set(30, sd1)
    syncDeathMap.set(31, sd2)
    syncDeathMap.set(32, sd3)
    let sdActivated = false
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: sd2,
          graceTimeoutMs: 30_000,
          genMap: syncDeathMap,
          getCurrentActiveGen: () => sd2,
          now: () => t4,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => sd3,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          probeCandidate: async () => ({ ok: true }),
          drainGen: async (g) => { g.state = 'draining' },
          syncOwners: async () => {
            // Candidate dies mid-syncOwners!
            sd3.state = 'retired'
            sd3.exitCode = 1
            return { ok: true }
          },
          activateGen: () => { sdActivated = true },
          monitorDrain: () => {},
        }),
      /Candidate Gen 32 exited.*before cutover/,
    )
    assert.equal(sdActivated, false)
    assert.equal(sd3.state, 'retired')
    assert.equal(sd2.retireLocked, true)
    assert.equal(sd1.graceDeadlineAt, null)

    // 8. Astra P0-1 regression: stale deferred Phase-2 cutover refuses to clobber a newer activeGen and tracks pending/settled lifecycle
    const staleMap = new Map()
    const st1 = { genId: 40, pid: 2040, port: 19040, state: 'active', retiring: false, retireLocked: false }
    const st2 = { genId: 41, pid: 2041, port: 19041, state: 'starting', retiring: false, retireLocked: false }
    const stOther = { genId: 42, pid: 2042, port: 19042, state: 'active', retiring: false, retireLocked: false }
    staleMap.set(40, st1)
    staleMap.set(41, st2)
    staleMap.set(42, stOther)
    let currentOwner = st1
    let staleTrigger = null
    let staleActivated = false
    const retiredReasons = []
    const deferredPhases = []
    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: st1,
          graceTimeoutMs: 30_000,
          genMap: staleMap,
          getCurrentActiveGen: () => currentOwner,
          onDeferredCutoverState: (ev) => deferredPhases.push(ev.phase),
          now: () => t4,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => st2,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          probeCandidate: async () => ({ ok: true }),
          drainGen: async () => {
            const err = new Error('storage pending')
            err.drainCommittedStoragePending = true
            throw err
          },
          syncOwners: async () => ({ ok: true }),
          activateGen: () => { staleActivated = true },
          retireGen: (g, reason) => { g.retiring = true; retiredReasons.push([g.genId, reason]) },
          monitorDrain: () => {},
          onStoragePendingCutover: ({ completeDeferredCutover }) => {
            staleTrigger = completeDeferredCutover
          },
        }),
      /storage pending/,
    )
    assert.deepEqual(deferredPhases, ['pending'])
    currentOwner = stOther // Another generation took over before deferred cutover fires
    await staleTrigger()
    assert.equal(staleActivated, false)
    assert.deepEqual(retiredReasons, [[41, 'stale-cutover']])
    assert.deepEqual(deferredPhases, ['pending', 'settled'])

    // 9. Astra P1-2 regression: out-of-range graceTimeoutMs (1e16) rejected with HTTP 400; sanitizers never throw
    const { sanitizeGraceTimeoutMs, formatIsoTimestamp, probeGenDrainStatus } = await import('../../gateway/gateway.mjs')
    assert.equal(sanitizeGraceTimeoutMs(1e16, 42_000), 42_000)
    assert.equal(sanitizeGraceTimeoutMs(Number.NaN, 42_000), 42_000)
    assert.equal(formatIsoTimestamp(1e20), null)
    const badServer = http.createServer(
      createGatewayHttpHandler({
        getActiveGen: () => g4,
        genMap,
        onPerformRollout: async () => {
          throw new Error('must not be called for invalid graceTimeoutMs')
        },
      }),
    )
    await new Promise((resolve) => badServer.listen(0, '127.0.0.1', resolve))
    try {
      const badPort = badServer.address().port
      const badResp = await fetch(`http://127.0.0.1:${badPort}/_gateway/rollout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ graceTimeoutMs: 1e16 }),
      })
      assert.equal(badResp.status, 400)
      const badJson = await badResp.json()
      assert.match(badJson.error, /INVALID_GRACE_TIMEOUT_MS/)
    } finally {
      badServer.closeAllConnections?.()
      await new Promise((resolve) => badServer.close(resolve))
    }

    // 10. Astra P2 regression: drain-status 404 is recoverable on subsequent 200 re-probe
    const reprobeGen = {
      genId: 50,
      port: 19050,
      state: 'draining',
      retiring: false,
      drainProbeUnsupported: false,
      drainProbeInFlight: false,
      lastDrainProbeOk: false,
      runningSessions: null,
    }
    await probeGenDrainStatus(reprobeGen, {
      controlToken: 'tok',
      requestJson: async () => ({ status: 404, json: null }),
    })
    assert.equal(reprobeGen.drainProbeUnsupported, true)
    await probeGenDrainStatus(reprobeGen, {
      controlToken: 'tok',
      requestJson: async () => ({
        status: 200,
        json: { ok: true, draining: true, runningSessions: 0, runningSessionIds: [] },
      }),
    })
    assert.equal(reprobeGen.drainProbeUnsupported, false)
    assert.equal(reprobeGen.lastDrainProbeOk, true)
    assert.equal(reprobeGen.runningSessions, 0)

    // 11. Astra P1-1 regression: KernelConsoleService.triggerGatewayRollout does not hardcode 30m and forwards drainPolicy
    const prevGwUrl = process.env.DSH_GATEWAY_URL
    const prevGwTok = process.env.DSH_GEN_CONTROL_TOKEN
    const seenPayloads = []
    const mockGw = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      seenPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const body = JSON.stringify({ ok: true, activeGenId: 9, activePid: 9999, activePort: 19009, drainPolicy: 'erlang' })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    })
    await new Promise((resolve) => mockGw.listen(0, '127.0.0.1', resolve))
    try {
      process.env.DSH_GATEWAY_URL = `http://127.0.0.1:${mockGw.address().port}`
      process.env.DSH_GEN_CONTROL_TOKEN = 'test-tok'
      const svc = new KernelConsoleService({ ctx: {}, policyPath: false })
      const defRes = await svc.triggerGatewayRollout({ reason: 'default-call' })
      assert.equal(defRes.ok, true)
      assert.equal('graceTimeoutMs' in seenPayloads[0], false)
      assert.equal('drainPolicy' in seenPayloads[0], false)

      const timedSvcRes = await svc.triggerGatewayRollout({
        reason: 'timed-call',
        drainPolicy: 'timed',
        graceTimeoutMs: 12_000,
      })
      assert.equal(timedSvcRes.ok, true)
      assert.equal(seenPayloads[1].drainPolicy, 'timed')
      assert.equal(seenPayloads[1].graceTimeoutMs, 12_000)

      // 12. Astra R2-P2-1 regression: invalid explicit graceTimeoutMs (e.g. 999 or NaN) is NOT silently swallowed
      const nanRes = await svc.triggerGatewayRollout({ reason: 'nan-call', graceTimeoutMs: Number.NaN })
      assert.equal(nanRes.ok, false)
      assert.equal(nanRes.statusCode, 400)
      assert.equal(nanRes.error?.code, 'INVALID_GRACE_TIMEOUT_MS')

      const shortRes = await svc.triggerGatewayRollout({ reason: 'short-call', graceTimeoutMs: 999 })
      assert.equal(shortRes.ok, true) // mockGw returns 200, key assertion is that 999 WAS forwarded verbatim
      assert.equal(seenPayloads[2].graceTimeoutMs, 999)
    } finally {
      mockGw.closeAllConnections?.()
      await new Promise((resolve) => mockGw.close(resolve))
      if (prevGwUrl === undefined) delete process.env.DSH_GATEWAY_URL
      else process.env.DSH_GATEWAY_URL = prevGwUrl
      if (prevGwTok === undefined) delete process.env.DSH_GEN_CONTROL_TOKEN
      else process.env.DSH_GEN_CONTROL_TOKEN = prevGwTok
    }

    // 13. Astra R2-P1-1 regression: Phase-2 candidate exits during in-flight reconcileStorageDrain;
    // retry must re-verify storage barrier, and stale poll resolving after G4 takeover must be a no-op
    const { EventEmitter } = await import('node:events')
    const p2Old = {
      genId: 60,
      pid: 6000,
      port: 19060,
      state: 'active',
      retiring: false,
      retireLocked: false,
      monitorInterval: null,
      drainedAt: null,
      idleSince: null,
    }
    const p2Cand3 = {
      genId: 61,
      pid: 6001,
      port: 19061,
      state: 'starting',
      retiring: false,
      proc: new EventEmitter(),
    }
    const p2Cand4 = {
      genId: 62,
      pid: 6002,
      port: 19062,
      state: 'starting',
      retiring: false,
      proc: new EventEmitter(),
    }
    const p2Map = new Map([
      [60, p2Old],
      [61, p2Cand3],
      [62, p2Cand4],
    ])
    let p2Active = p2Old
    const stalePollGate = Promise.withResolvers()
    const g3ProbeStarted = Promise.withResolvers()
    let g4ProbeCalls = 0
    let monitorStartedForOld = 0
    let fakeTimerToken = null

    await assert.rejects(
      () =>
        executeRolloutSteps({
          oldGen: p2Old,
          genMap: p2Map,
          getCurrentActiveGen: () => p2Active,
          storagePendingCutoverPollMs: 10,
          storagePendingCutoverTimeoutMs: 5000,
          syncHook: async () => ({ ran: true, ok: true }),
          spawnGen: async () => p2Cand3,
          waitReady: async () => ({ ready: true, failedEntries: [] }),
          probeCandidate: async () => ({ ok: true }),
          drainGen: async () => {
            const err = new Error('phase2 storage pending')
            err.drainCommittedStoragePending = true
            throw err
          },
          reconcileStorageDrain: async () => {
            g3ProbeStarted.resolve()
            return await stalePollGate.promise
          },
          syncOwners: async () => ({ ok: true }),
          activateGen: (g) => {
            g.state = 'active'
            p2Active = g
          },
          retireGen: (g) => {
            g.retiring = true
            g.state = 'retired'
          },
          monitorDrain: () => {},
        }),
      /phase2 storage pending/,
    )

    // Wait until G3's background storage poll is actually in flight, then kill G3
    await g3ProbeStarted.promise
    p2Cand3.state = 'retired'
    p2Cand3.retiring = true
    p2Cand3.proc.emit('exit', 1)
    assert.equal(p2Old.storageDrainPending, true)
    assert.equal(p2Old.retireLocked, true)

    // Retry with G4: storage barrier MUST be checked via reconcileStorageDrain before G4 activates
    const g4Receipt = await executeRolloutSteps({
      oldGen: p2Old,
      genMap: p2Map,
      getCurrentActiveGen: () => p2Active,
      syncHook: async () => ({ ran: true, ok: true }),
      spawnGen: async () => p2Cand4,
      waitReady: async () => ({ ready: true, failedEntries: [] }),
      probeCandidate: async () => ({ ok: true }),
      drainGen: async () => {
        throw new Error('drainGen should not be re-called on already-draining gen')
      },
      reconcileStorageDrain: async () => {
        g4ProbeCalls += 1
        return { known: true, draining: true, storageWritesDrained: true, drainPhase: 'draining' }
      },
      syncOwners: async () => ({ ok: true }),
      activateGen: (g) => {
        g.state = 'active'
        p2Active = g
      },
      retireGen: (g) => {
        g.retiring = true
        g.state = 'retired'
      },
      monitorDrain: (g) => {
        monitorStartedForOld += 1
        fakeTimerToken = setInterval(() => {}, 60_000)
        fakeTimerToken.unref()
        g.monitorInterval = fakeTimerToken
      },
    })
    try {
      assert.equal(g4Receipt.ok, true)
      assert.equal(g4ProbeCalls, 1)
      assert.equal(p2Active.genId, 62)
      assert.equal(p2Old.storageDrainPending, false)
      assert.equal(p2Old.retireLocked, false)
      assert.equal(monitorStartedForOld, 1)
      assert.ok(p2Old.monitorInterval !== null)

      // Now let G3's stale in-flight poll resolve — must be a pure no-op!
      stalePollGate.resolve({ known: true, draining: true, storageWritesDrained: true, drainPhase: 'draining' })
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(p2Active.genId, 62)
      assert.equal(p2Old.retireLocked, false)
      assert.ok(p2Old.monitorInterval !== null)
    } finally {
      if (fakeTimerToken) clearInterval(fakeTimerToken)
    }

    // 14. Astra R2-P1-2 regression: interleaved checkDrainingRetire on 404-unsupported gen
    // must NOT retire while a 15s recovery re-probe is in flight and about to return runningSessions=1
    const tFlaky = Date.now()
    const flakyGen = {
      genId: 70,
      pid: 7000,
      port: 19070,
      state: 'draining',
      retiring: false,
      retireLocked: false,
      activeWs: 0,
      activeStreams: 0,
      activeHttp: 0,
      activeUnaryHttp: 0,
      pendingAdmissions: 0,
      drainProbeUnsupported: true,
      drainProbeInFlight: false,
      lastDrainProbeOk: false,
      lastDrainProbeAttemptAt: tFlaky - 15_000, // exactly at 15s recovery re-probe boundary
      runningSessions: null,
      drainedAt: new Date(tFlaky - 15_000).toISOString(),
      graceTimeoutMs: 60_000,
      graceDeadlineAt: null,
      idleSince: tFlaky - 5_000, // exactly at 5s debounce boundary
      noRunningSessionsSince: null,
    }
    const recoveryProbeGate = Promise.withResolvers()
    const flakyRetires = []
    checkDrainingRetire(flakyGen, {
      probe: (g) => {
        g.drainProbeInFlight = true
        g.lastDrainProbeAttemptAt = Date.now()
        return recoveryProbeGate.promise.then(() => {
          g.drainProbeInFlight = false
          g.drainProbeUnsupported = false
          g.lastDrainProbeOk = true
          g.lastDrainProbeAt = Date.now()
          g.runningSessions = 1
        })
      },
      retire: (g, reason) => {
        g.retiring = true
        flakyRetires.push(reason)
      },
      listLocks: () => [],
      isActiveGen: () => false,
    })
    assert.equal(flakyGen.drainProbeInFlight, true)
    assert.deepEqual(flakyRetires, [])
    recoveryProbeGate.resolve()
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(flakyGen.drainProbeUnsupported, false)
    assert.equal(flakyGen.runningSessions, 1)
    assert.deepEqual(flakyRetires, [])
    assert.equal(flakyGen.retiring, false)

    // 15. Astra R2-P2-2 regression: tool rollout summary distinguishes previousGenId armed vs older gen vs legacy gateway
    const { createKernelUpdateTool } = await import('../src/host/tools.js')
    const makeTool = (rolloutReceipt) =>
      createKernelUpdateTool({
        getPolicy: () => ({ agentControl: { enabled: true, allowRollout: true } }),
        recordAgentAction: () => {},
        triggerGatewayRollout: async () => ({ ok: true, rollout: rolloutReceipt }),
      })
    const timedToolOut = await makeTool({
      activeGenId: 3,
      activePid: 3003,
      activePort: 19003,
      previousGenId: 2,
      drainPolicy: 'timed',
      graceTimeoutMs: 12_000,
      armedDrainingGenerations: [{ genId: 2, graceDeadlineAt: '2026-12-30T12:00:00.000Z' }],
    }).execute({ action: 'rollout' }, { session: { id: 's1' } })
    assert.match(timedToolOut.text, /Previous Gen #2 entered timed shutdown/)
    assert.doesNotMatch(timedToolOut.text, /Older draining gen/)
    assert.doesNotMatch(timedToolOut.text, /Erlang unlimited/)

    const erlangOlderOut = await makeTool({
      activeGenId: 3,
      activePid: 3003,
      activePort: 19003,
      previousGenId: 2,
      drainPolicy: 'erlang',
      graceTimeoutMs: 12_000,
      armedDrainingGenerations: [{ genId: 1, graceDeadlineAt: '2026-12-30T12:00:00.000Z' }],
    }).execute({ action: 'rollout' }, { session: { id: 's1' } })
    assert.match(erlangOlderOut.text, /Previous Gen #2 is in Erlang unlimited draining/)
    assert.match(erlangOlderOut.text, /Older draining gen\(s\) armed for timed shutdown: Gen #1/)

    const legacyToolOut = await makeTool({
      activeGenId: 3,
      activePid: 3003,
      activePort: 19003,
      previousGenId: 2,
    }).execute({ action: 'rollout' }, { session: { id: 's1' } })
    assert.doesNotMatch(legacyToolOut.text, /Erlang unlimited/)
  })
})
