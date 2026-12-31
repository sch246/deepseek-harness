/**
 * Keyless recorded-session Chromium e2e for dual-generation rollout continuity.
 * Boots two real Web scaffolds (G1 retiring, G2 active) sharing one persistence root,
 * workspace storage, and harness home behind the real gateway HTTP/WS handlers and
 * KernelConsoleService internal bridges:
 * 1. Mid-stream rollout on the recorded fresh-round-trip session: Chromium reloads onto G2
 *    while G1's turn is open on disk, continues receiving live events without
 *    interruptedTurnClosers cursor loss, finishes matching ui-expanded.expected.md, and
 *    reopens cleanly on G2 after G1 releases session.lock.
 * 2. Live cross-generation approval + Stop + post-handoff continuation on the same session:
 *    Chromium connected to G2 answers a real G1 approval waterfall via the NDJSON
 *    remote-events bridge, cancels G1's active turn via the real Stop button, and sends a
 *    follow-up message on the same session directly on G2 without writer-held failures.
 */
import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import type { AddressInfo } from 'node:net'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import {
  acknowledgeReloadConnectionLoss,
  captureExpandedTurnProcessAria,
  compareOrRefreshGolden,
  fixtureUserPrompts,
  launchWebScaffold,
  selectedSessionFixture,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/fresh-round-trip/session.v3.jsonl', import.meta.url))
const UI_EXPECTED = fileURLToPath(new URL('../../../snapshots/web/fresh-round-trip/ui-expanded.expected.md', import.meta.url))
const CONTROL_TOKEN = 'tok-e2e-cross-gen-rollout'
const GATEWAY_EPOCH = 'ep-e2e-cross-gen-rollout'

interface GatewayGenRecord {
  genId: number
  pid: number
  port: number
  state: 'active' | 'draining' | 'retired'
  retiring: boolean
  runningSessions: number | null
  runningSessionIds: Set<string> | null
  heldSessionIds: Set<string> | null
  pendingAdmissions: number
  lastDrainProbeOk: boolean
  lastDrainProbeAt: number
  drainProbeUnsupported: boolean
  drainProbeInFlight: boolean
  activeHttp: number
  activeStreams: number
  activeUnaryHttp: number
  activeWs: number
}

interface KernelConsoleServiceLike {
  dispose(): void
}

interface GatewayModule {
  createGatewayHttpHandler(opts: {
    getActiveGen: () => GatewayGenRecord
    genMap: Map<number, GatewayGenRecord>
    listLocks: (pid: number) => string[]
    onCheckDrainingRetire: () => void
    gatewayEpoch: string
    handleControlRoutes: boolean
  }): http.RequestListener
  createGatewayUpgradeHandler(opts: {
    getActiveGen: () => GatewayGenRecord
    genMap: Map<number, GatewayGenRecord>
    listLocks: (pid: number) => string[]
    onCheckDrainingRetire: () => void
    gatewayEpoch: string
  }): (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void
  probeGenDrainStatus(gen: GatewayGenRecord, opts?: { onUpdated?: () => void }): Promise<void>
  syncDrainingOwnersToActiveGen(opts: {
    active: GatewayGenRecord
    genMap: Map<number, GatewayGenRecord>
    listLocks: (pid: number) => string[]
  }): Promise<{ ok: boolean; count?: number }>
}

function makeGenRecord(genId: number, pid: number, port: number, state: 'active' | 'draining'): GatewayGenRecord {
  return {
    genId,
    pid,
    port,
    state,
    retiring: false,
    runningSessions: 0,
    runningSessionIds: new Set<string>(),
    heldSessionIds: new Set<string>(),
    pendingAdmissions: 0,
    lastDrainProbeOk: true,
    lastDrainProbeAt: Date.now(),
    drainProbeUnsupported: false,
    drainProbeInFlight: false,
    activeHttp: 0,
    activeStreams: 0,
    activeUnaryHttp: 0,
    activeWs: 0,
  }
}

async function createAuthNoneOverlay(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-web-e2e-rollout-overlay-'))
  const file = join(dir, 'auth-none.overlay.yml')
  await writeFile(file, JSON.stringify([{ id: 'connection', config: { authMode: 'none' } }]))
  return {
    path: file,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

interface KernelServiceModule {
  KernelConsoleService: new (opts: { ctx: WebScaffold['ctx']; workspaceRoot: string }) => KernelConsoleServiceLike
}

interface KernelHttpModule {
  registerKernelConsoleHttpRoutes: (
    connection: WebScaffold['ctx']['connection'],
    opts: { service: KernelConsoleServiceLike },
  ) => () => void
}

function loadUntypedModule<T>(relativePath: string): Promise<T> {
  const href = pathToFileURL(fileURLToPath(new URL(relativePath, import.meta.url))).href
  return import(href)
}

async function loadRolloutModules(): Promise<{
  KernelConsoleService: KernelServiceModule['KernelConsoleService']
  registerKernelConsoleHttpRoutes: KernelHttpModule['registerKernelConsoleHttpRoutes']
  gateway: GatewayModule
}> {
  process.env.DSH_GEN_CONTROL_TOKEN = CONTROL_TOKEN
  const [svcMod, httpMod, gwMod] = await Promise.all([
    loadUntypedModule<KernelServiceModule>('../../../extensions/dsh-kernel-console/src/host/service.js'),
    loadUntypedModule<KernelHttpModule>('../../../extensions/dsh-kernel-console/src/host/http.js'),
    loadUntypedModule<GatewayModule>('../../../extensions/gateway/gateway.mjs'),
  ])
  return {
    KernelConsoleService: svcMod.KernelConsoleService,
    registerKernelConsoleHttpRoutes: httpMod.registerKernelConsoleHttpRoutes,
    gateway: gwMod,
  }
}

function withRolloutEnv(genId: string, fn: () => Promise<WebScaffold>): Promise<WebScaffold> {
  const prevEpoch = process.env.DSH_GATEWAY_EPOCH
  const prevGen = process.env.DSH_GENERATION_ID
  const prevTok = process.env.DSH_GEN_CONTROL_TOKEN
  process.env.DSH_GATEWAY_EPOCH = GATEWAY_EPOCH
  process.env.DSH_GENERATION_ID = genId
  process.env.DSH_GEN_CONTROL_TOKEN = CONTROL_TOKEN
  return fn().finally(() => {
    if (prevEpoch === undefined) Reflect.deleteProperty(process.env, 'DSH_GATEWAY_EPOCH')
    else process.env.DSH_GATEWAY_EPOCH = prevEpoch
    if (prevGen === undefined) Reflect.deleteProperty(process.env, 'DSH_GENERATION_ID')
    else process.env.DSH_GENERATION_ID = prevGen
    if (prevTok === undefined) Reflect.deleteProperty(process.env, 'DSH_GEN_CONTROL_TOKEN')
    else process.env.DSH_GEN_CONTROL_TOKEN = prevTok
  })
}

function waitForTurnEnd(ctx: WebScaffold['ctx'], timeoutMs = 30_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`no turn/end within ${timeoutMs}ms`))
    }, timeoutMs)
    const off = ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      clearTimeout(timer)
      off()
      resolve(session.id)
    })
  })
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
}

describe.skipIf(webSnapshotMode() === 'record')('web dual-generation rollout continuity', () => {
  it('streams a recorded open turn across G1->G2 reload without cursor loss and matches the golden after handoff', async () => {
    const prevTok = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = CONTROL_TOKEN
    onTestFinished(() => {
      if (prevTok === undefined) Reflect.deleteProperty(process.env, 'DSH_GEN_CONTROL_TOKEN')
      else process.env.DSH_GEN_CONTROL_TOKEN = prevTok
    })

    const { KernelConsoleService, registerKernelConsoleHttpRoutes, gateway } = await loadRolloutModules()
    const overlay = await createAuthNoneOverlay()
    onTestFinished(() => overlay.cleanup())

    const g1 = await withRolloutEnv('1', () => launchWebScaffold({
      replayFixture: FIXTURE,
      // Compare UI golden and assert full replay consumption; skip header prompt pin check
      // because unrelated branch prompt edits diverge from upstream system-prompt.expected.md.
      compareReplaySession: false,
      extraOverlayPath: overlay.path,
    }))
    const g1Svc = new KernelConsoleService({ ctx: g1.ctx, workspaceRoot: g1.workspaceCwd })
    const disposeG1Http = registerKernelConsoleHttpRoutes(g1.ctx.connection, { service: g1Svc })

    let g2: WebScaffold | undefined
    let g2Svc: KernelConsoleServiceLike | undefined
    let disposeG2Http: (() => void) | undefined

    const gen1 = makeGenRecord(1, 51001, g1.ctx.webServer.port!, 'active')
    const genMap = new Map<number, GatewayGenRecord>([[1, gen1]])
    let activeGen = gen1

    const listLocks = (pid: number): string[] => {
      if (pid === gen1.pid) {
        return g1.ctx.agents.list().map(agent => join(g1.persistenceRoot, agent.id, 'session.lock'))
      }
      if (g2 !== undefined && pid === 51002) {
        return g2.ctx.agents.list().map(agent => join(g1.persistenceRoot, agent.id, 'session.lock'))
      }
      return []
    }

    const gwServer = http.createServer(
      gateway.createGatewayHttpHandler({
        getActiveGen: () => activeGen,
        genMap,
        listLocks,
        onCheckDrainingRetire: () => {},
        gatewayEpoch: GATEWAY_EPOCH,
        handleControlRoutes: false,
      }),
    )
    gwServer.on(
      'upgrade',
      gateway.createGatewayUpgradeHandler({
        getActiveGen: () => activeGen,
        genMap,
        listLocks,
        onCheckDrainingRetire: () => {},
        gatewayEpoch: GATEWAY_EPOCH,
      }),
    )
    await new Promise<void>(resolve => gwServer.listen(0, '127.0.0.1', resolve))
    const gwPort = (gwServer.address() as AddressInfo).port
    const gwBaseUrl = `http://127.0.0.1:${String(gwPort)}`

    const release = Promise.withResolvers<undefined>()
    const reached = Promise.withResolvers<string>()
    let paused = false
    const disposeStreamHook = g1.ctx.on('llm/stream', async function* (_options, next) {
      for await (const chunk of next()) {
        yield chunk
        if (!paused && chunk.type === 'text-delta' && chunk.text.trim().length > 0) {
          paused = true
          reached.resolve(chunk.text.trim())
          await release.promise
        }
      }
    }, { prepend: true })

    const browser = await chromium.launch()
    onTestFinished(async () => {
      release.resolve(undefined)
      disposeStreamHook()
      await browser.close()
      gwServer.closeAllConnections()
      await new Promise<void>(resolve => gwServer.close(() => resolve()))
      disposeG2Http?.()
      g2Svc?.dispose()
      await g2?.close()
      disposeG1Http()
      g1Svc.dispose()
      await g1.close()
    })

    const page = await newEnglishPage(browser)
    onTestFailed(() => saveFailureShot(page, 'cross-gen-rollout-recorded'))
    const tripwire = watchConsole(page)

    await page.goto(gwBaseUrl)
    await connectFreshWorkspace(page, g1.workspaceCwd)
    expect(await page.evaluate(() => document.cookie)).toContain('dsh_gen=1')

    const prompts = fixtureUserPrompts(await readFile(await selectedSessionFixture(FIXTURE), 'utf8'))
    expect(prompts).toHaveLength(1)
    const input = page.locator('[data-composer-input][contenteditable="true"]').first()
    await input.fill(prompts[0]!)
    await input.press('Enter')

    const partial = await reached.promise
    const g1TurnEnded = waitForTurnEnd(g1.ctx)
    const liveSessionId = g1.ctx.agents.list()[0]?.id
    expect(liveSessionId).toBeDefined()

    // Verify G1 renders the live partial delta before rollout.
    await page.locator('[data-streaming="true"]').getByText(partial, { exact: true }).waitFor({ timeout: 15_000 })

    // Boot G2 against the exact same persistenceRoot, workspaceCwd (.dsh-storages), and harnessHome.
    g2 = await withRolloutEnv('2', () => launchWebScaffold({
      workspaceCwd: g1.workspaceCwd,
      persistenceRoot: g1.persistenceRoot,
      harnessHome: g1.harnessHome,
      extraOverlayPath: overlay.path,
    }))
    g2Svc = new KernelConsoleService({ ctx: g2.ctx, workspaceRoot: g1.workspaceCwd })
    disposeG2Http = registerKernelConsoleHttpRoutes(g2.ctx.connection, { service: g2Svc })

    const gen2 = makeGenRecord(2, 51002, g2.ctx.webServer.port!, 'active')
    genMap.set(2, gen2)

    // Cut over from G1 (draining) to G2 (active) while G1's recorded turn is open on disk.
    Object.defineProperty(g1.ctx.kernel, 'isDraining', { value: true, configurable: true })
    gen1.state = 'draining'
    activeGen = gen2

    await gateway.probeGenDrainStatus(gen1, { onUpdated: () => {} })
    expect(gen1.lastDrainProbeOk).toBe(true)
    expect(gen1.runningSessionIds?.has(liveSessionId!)).toBe(true)
    const syncBeforeReload = await gateway.syncDrainingOwnersToActiveGen({ active: gen2, genMap, listLocks })
    expect(syncBeforeReload.ok).toBe(true)
    expect(g2.ctx.sessionController.isDrainingCrossGenRunning(liveSessionId!)).toBe(true)

    try {
      // Reload Chromium so the browser cuts over its cookie and WebSocket to G2 mid-turn.
      const warningStart = tripwire.warnings.length
      await page.reload()
      await expect.poll(() => page.evaluate(() => document.cookie), { timeout: 10_000 }).toContain('dsh_gen=2')
      // G2's cross-gen bridge must keep the live session running (Stop generating available, no synthetic crash).
      await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ timeout: 15_000 })
      acknowledgeReloadConnectionLoss(tripwire, warningStart)
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      release.resolve(undefined)
      await g1TurnEnded.catch(() => {})
    }

    // Browser connected to G2 must receive G1's committed assistant/message + turn/end without cursor skip.
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 20_000 })

    // Wait for G1's per-context draining AgentLoop to evict the idle agent and release session.lock.
    await waitForCondition(() => g1.ctx.agents.list().length === 0, 15_000, 'G1 draining idle release')
    await gateway.probeGenDrainStatus(gen1, { onUpdated: () => {} })
    expect(gen1.lastDrainProbeOk).toBe(true)
    expect(gen1.runningSessionIds?.size).toBe(0)
    await gateway.syncDrainingOwnersToActiveGen({ active: gen2, genMap, listLocks })
    expect(g2.ctx.sessionController.isDrainingCrossGenRunning(liveSessionId!)).toBe(false)

    // Verify exact expanded ARIA golden on G2 after live handoff.
    await compareOrRefreshGolden(
      UI_EXPECTED,
      await captureExpandedTurnProcessAria(page, '[class*="centerCol"]', g1.workspaceCwd),
      'replay',
    )

    // Reload again on G2, create a new session on G2, and reopen the handed-off old session cleanly.
    const reloadWarningStart = tripwire.warnings.length
    await page.reload()
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 15_000 })
    acknowledgeReloadConnectionLoss(tripwire, reloadWarningStart)

    await page.getByRole('button', { name: 'New session', exact: true }).last().click()
    await page.getByText('Into the Unknown', { exact: true }).waitFor({ timeout: 15_000 })
    await page.getByRole('treeitem').filter({ has: page.getByText('Use the bash tool to', { exact: true }) }).click()
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 15_000 })
    await compareOrRefreshGolden(
      UI_EXPECTED,
      await captureExpandedTurnProcessAria(page, '[class*="centerCol"]', g1.workspaceCwd),
      'replay',
    )

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it('bridges G1 approval and Stop across G2 reload, then accepts a follow-up prompt on the same session in G2', async () => {
    const prevTok = process.env.DSH_GEN_CONTROL_TOKEN
    process.env.DSH_GEN_CONTROL_TOKEN = CONTROL_TOKEN
    onTestFinished(() => {
      if (prevTok === undefined) Reflect.deleteProperty(process.env, 'DSH_GEN_CONTROL_TOKEN')
      else process.env.DSH_GEN_CONTROL_TOKEN = prevTok
    })

    const { KernelConsoleService, registerKernelConsoleHttpRoutes, gateway } = await loadRolloutModules()
    const overlay = await createAuthNoneOverlay()
    onTestFinished(() => overlay.cleanup())

    const g1 = await withRolloutEnv('1', () => launchWebScaffold({ extraOverlayPath: overlay.path }))
    const g1Svc = new KernelConsoleService({ ctx: g1.ctx, workspaceRoot: g1.workspaceCwd })
    const disposeG1Http = registerKernelConsoleHttpRoutes(g1.ctx.connection, { service: g1Svc })

    let g2: WebScaffold | undefined
    let g2Svc: KernelConsoleServiceLike | undefined
    let disposeG2Http: (() => void) | undefined

    const gen1 = makeGenRecord(1, 52001, g1.ctx.webServer.port!, 'active')
    const genMap = new Map<number, GatewayGenRecord>([[1, gen1]])
    let activeGen = gen1

    const listLocks = (pid: number): string[] => {
      if (pid === gen1.pid) {
        return g1.ctx.agents.list().map(agent => join(g1.persistenceRoot, agent.id, 'session.lock'))
      }
      if (g2 !== undefined && pid === 52002) {
        return g2.ctx.agents.list().map(agent => join(g1.persistenceRoot, agent.id, 'session.lock'))
      }
      return []
    }

    const gwServer = http.createServer(
      gateway.createGatewayHttpHandler({
        getActiveGen: () => activeGen,
        genMap,
        listLocks,
        onCheckDrainingRetire: () => {},
        gatewayEpoch: GATEWAY_EPOCH,
        handleControlRoutes: false,
      }),
    )
    gwServer.on(
      'upgrade',
      gateway.createGatewayUpgradeHandler({
        getActiveGen: () => activeGen,
        genMap,
        listLocks,
        onCheckDrainingRetire: () => {},
        gatewayEpoch: GATEWAY_EPOCH,
      }),
    )
    await new Promise<void>(resolve => gwServer.listen(0, '127.0.0.1', resolve))
    const gwPort = (gwServer.address() as AddressInfo).port
    const gwBaseUrl = `http://127.0.0.1:${String(gwPort)}`

    const g1Started = Promise.withResolvers<void>()
    const g1Aborted = Promise.withResolvers<void>()
    const disposeG1Stream = g1.ctx.on('llm/stream', async function* (options) {
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text: 'G1 working across rollout...' }
      g1Started.resolve()
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          g1Aborted.resolve()
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => {
          g1Aborted.resolve()
          reject(new Error('aborted'))
        }, { once: true })
      })
    }, { prepend: true })

    let disposeG2Stream: (() => void) | undefined
    const browser = await chromium.launch()
    onTestFinished(async () => {
      for (const agent of g1.ctx.agents.list()) agent.cancel()
      disposeG1Stream()
      disposeG2Stream?.()
      await browser.close()
      gwServer.closeAllConnections()
      await new Promise<void>(resolve => gwServer.close(() => resolve()))
      disposeG2Http?.()
      g2Svc?.dispose()
      await g2?.close()
      disposeG1Http()
      g1Svc.dispose()
      await g1.close()
    })

    const page = await newEnglishPage(browser)
    onTestFailed(() => saveFailureShot(page, 'cross-gen-rollout-approval-stop'))
    const tripwire = watchConsole(page)

    await page.goto(gwBaseUrl)
    await connectFreshWorkspace(page, g1.workspaceCwd)

    const input = page.locator('[data-composer-input][contenteditable="true"]').first()
    await input.fill('Start long task on G1')
    await input.press('Enter')
    await g1Started.promise

    const g1Agent = g1.ctx.agents.list()[0]
    expect(g1Agent).toBeDefined()
    const liveSessionId = g1Agent!.id
    await page.locator('[data-streaming="true"]').getByText('G1 working across rollout...', { exact: true }).waitFor({ timeout: 15_000 })

    // Boot G2 and install its post-handoff responder so follow-up on the SAME session is answered by G2.
    g2 = await withRolloutEnv('2', () => launchWebScaffold({
      workspaceCwd: g1.workspaceCwd,
      persistenceRoot: g1.persistenceRoot,
      harnessHome: g1.harnessHome,
      extraOverlayPath: overlay.path,
    }))
    disposeG2Stream = g2.ctx.on('llm/stream', async function* () {
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 0, text: 'G2_CONTINUATION_OK' }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'G2_CONTINUATION_OK' } }
      yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 18 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }, { prepend: true })
    g2Svc = new KernelConsoleService({ ctx: g2.ctx, workspaceRoot: g1.workspaceCwd })
    disposeG2Http = registerKernelConsoleHttpRoutes(g2.ctx.connection, { service: g2Svc })

    const gen2 = makeGenRecord(2, 52002, g2.ctx.webServer.port!, 'active')
    genMap.set(2, gen2)

    Object.defineProperty(g1.ctx.kernel, 'isDraining', { value: true, configurable: true })
    gen1.state = 'draining'
    activeGen = gen2

    await gateway.probeGenDrainStatus(gen1, { onUpdated: () => {} })
    expect(gen1.lastDrainProbeOk).toBe(true)
    expect((await gateway.syncDrainingOwnersToActiveGen({ active: gen2, genMap, listLocks })).ok).toBe(true)

    // Reload Chromium onto G2 while G1 is still running.
    const warningStart = tripwire.warnings.length
    await page.reload()
    await expect.poll(() => page.evaluate(() => document.cookie), { timeout: 10_000 }).toContain('dsh_gen=2')
    await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ timeout: 15_000 })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)

    // 1. Trigger a real user/approval waterfall on G1 while Chromium's WS is connected to G2.
    const approvalPromise = g1.ctx.approval.request({
      agent: g1Agent!,
      toolName: 'bash',
      reason: 'Cross-generation approval verification',
      signal: new AbortController().signal,
    })
    const approvalPanel = page.locator('[data-approval-key]')
    await approvalPanel.waitFor({ timeout: 15_000 })
    await approvalPanel.getByRole('button', { name: 'Allow once' }).click()
    expect(await approvalPromise).toBe('allowed-once')
    await expect.poll(() => page.locator('[data-approval-key]').count(), { timeout: 10_000 }).toBe(0)

    // 2. Click the real Stop generating button from Chromium (on G2) -> gateway routes cancel to G1.
    const g1TurnEnded = waitForTurnEnd(g1.ctx)
    await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
    await g1Aborted.promise
    await g1TurnEnded

    // Wait for G1 to release session.lock and sync handoff to G2.
    await waitForCondition(() => g1.ctx.agents.list().length === 0, 15_000, 'G1 draining idle release after Stop')
    await gateway.probeGenDrainStatus(gen1, { onUpdated: () => {} })
    expect(gen1.lastDrainProbeOk).toBe(true)
    expect(gen1.runningSessionIds?.size).toBe(0)
    await gateway.syncDrainingOwnersToActiveGen({ active: gen2, genMap, listLocks })
    expect(g2.ctx.sessionController.isDrainingCrossGenRunning(liveSessionId)).toBe(false)

    // 3. Send a follow-up prompt on the SAME old session directly on G2 (no new session needed, zero writer-held).
    const g2Settled = g2.whenTurnSettled()
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.fill('Continue on G2 in the same session')
    await composer.press('Enter')
    expect(await g2Settled).toBe(liveSessionId)
    await page.getByText('G2_CONTINUATION_OK', { exact: true }).waitFor({ timeout: 15_000 })

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)
})
