/** End-to-end HMR tests for Activation Slot cutover, confirmBeforeApply, and 233 checkpoints. */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Context,
  Service,
  type PendingChangeEvent,
  type Plugin,
  type ShellRebootCheckpoint,
} from '@deepseek-ai/cordis'
import Loader, { type ModuleJob, type ModuleLoader } from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../src/index.ts'

interface ModuleReload {
  internal: ModuleLoader
  externals: Set<string>
  stashed: Set<string>
  partialReload(): Promise<void>
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function createHmrHarness(options: {
  root?: string[]
  confirmBeforeApply?: boolean
  checkpointPath?: string
  initialFiles?: Record<string, string>
} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-hmr-slot-')))
  if (options.initialFiles) {
    for (const [name, content] of Object.entries(options.initialFiles)) {
      writeFileSync(join(dir, name), content, 'utf8')
    }
  }
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(dir).href + '/'
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, {
    root: options.root ?? [],
    ignored: [],
    debounce: 10,
    ...(options.confirmBeforeApply !== undefined ? { confirmBeforeApply: options.confirmBeforeApply } : {}),
    ...(options.checkpointPath !== undefined ? { checkpointPath: options.checkpointPath } : {}),
  })

  const cache = new Map<string, ModuleJob>()
  const imports = new Map<string, Plugin>()
  const resolve = vi.fn((name: string) => ({ url: name }))
  const internal = {
    version: 'v2',
    loadCache: cache,
    resolve,
    resolveSync: (_parent: string, request: { specifier: string }) => resolve(request.specifier),
  } as unknown as ModuleLoader

  const reload = ctx.hmr as unknown as ModuleReload
  reload.internal = internal
  reload.externals = new Set()

  vi.spyOn(ctx.loader, 'import').mockImplementation(async (name: string) => {
    const plugin = imports.get(name)
    if (plugin === undefined) throw new Error(`missing module: ${name}`)
    return plugin
  })

  const url = (name: string) => pathToFileURL(join(dir, name)).href
  function registerModule(name: string, plugin?: Plugin, children: ModuleJob[] = []): ModuleJob {
    const location = url(name)
    const job = {
      url: location,
      linked: Promise.resolve(children),
      module: { url: location, getNamespace: () => plugin },
    } as ModuleJob
    cache.set(location, job)
    if (plugin !== undefined) imports.set(location, plugin)
    return job
  }

  return { dir, ctx, cache, imports, reload, registerModule, url }
}

describe('HMR Activation Slot cutover & confirmBeforeApply', () => {
  it('reloads an operation-captured tools plugin via real HMR partialReload with zero consumer restarts and preserves in-flight work', async () => {
    const { ctx, imports, reload, registerModule } = await createHmrHarness()
    const gate = createDeferred<string>()

    class ToolsV1 extends Service {
      readonly ver = 'v1'
      constructor(c: Context) { super(c, 'tools') }
      async runSlow(arg: string) {
        const suffix = await gate.promise
        return `${this.ver}:${arg}:${suffix}`
      }
      version() { return this.ver }
    }

    class ToolsV2 extends Service {
      readonly ver = 'v2'
      constructor(c: Context) { super(c, 'tools') }
      async runSlow(arg: string) { return `${this.ver}:${arg}:fast` }
      version() { return this.ver }
    }

    const job = registerModule('tools-plugin.mjs', ToolsV1)
    await ctx.loader.create({ id: 'tools-entry', name: job.url })
    await ctx.loader.await()

    let consumerInit = 0
    let consumerDispose = 0
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'hmr-tools-consumer',
      inject: ['tools'],
      apply(c) {
        consumerInit++
        consumerCtx = c
        return () => { consumerDispose++ }
      },
    })
    await consumer.await()

    expect(consumerInit).toBe(1)
    expect((consumerCtx as any).tools.version()).toBe('v1')

    // Start in-flight async call on gen 1 before HMR reload
    const slot = ctx.kernel.slots.getSlot('tools')!
    const gen1 = slot.getGeneration(1)!
    const inFlight = (consumerCtx as any).tools.runSlow('task-1')
    expect(gen1.inFlightOps).toBe(1)

    // Hot reload tools-plugin.mjs -> ToolsV2 via real HMR partialReload
    imports.set(job.url, ToolsV2)
    reload.stashed.add(job.url)
    await reload.partialReload()

    // Consumer fiber MUST remain alive with zero restarts!
    expect(consumerInit).toBe(1)
    expect(consumerDispose).toBe(0)
    expect(slot.activeGenerationId).toBe(2)
    expect(gen1.state).toBe('draining')
    expect((consumerCtx as any).tools.version()).toBe('v2')

    // Complete in-flight op on gen 1
    gate.resolve('ok')
    expect(await inFlight).toBe('v1:task-1:ok')
    expect(gen1.inFlightOps).toBe(0)
    expect(gen1.state).toBe('retired')
    expect(consumerInit).toBe(1)
    expect(consumerDispose).toBe(0)
  })

  it('honestly cascade-restarts consumers when HMR reloads a generation-captured sessions plugin', async () => {
    const { ctx, imports, reload, registerModule } = await createHmrHarness()

    const SessionsV1: Plugin = {
      name: 'sessions-v1',
      apply(c) { c.provide('sessions', { rev: 1 }) },
    }
    const SessionsV2: Plugin = {
      name: 'sessions-v2',
      apply(c) { c.provide('sessions', { rev: 2 }) },
    }

    const job = registerModule('sessions-plugin.mjs', SessionsV1)
    await ctx.loader.create({ id: 'sessions-entry', name: job.url })
    await ctx.loader.await()

    let initCount = 0
    let disposeCount = 0
    let observedRev = 0
    const consumer = ctx.plugin({
      name: 'hmr-sessions-consumer',
      inject: ['sessions'],
      apply(c) {
        initCount++
        observedRev = (c as any).sessions.rev
        return () => { disposeCount++ }
      },
    })
    await consumer.await()
    expect(initCount).toBe(1)
    expect(observedRev).toBe(1)

    imports.set(job.url, SessionsV2)
    reload.stashed.add(job.url)
    await reload.partialReload()
    await consumer.await()

    expect(initCount).toBe(2)
    expect(disposeCount).toBe(1)
    expect(observedRev).toBe(2)
  })

  it('perceives file changes without reloading when confirmBeforeApply=true, then applies slot-cutover on confirmation', async () => {
    const { dir, ctx, imports, registerModule } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      initialFiles: { 'tools-plugin.mjs': 'export const v = 1\n' },
    })

    const ToolsV1: Plugin = {
      name: 'tools-entry',
      apply(c) { c.provide('tools', { label: () => 'before' }) },
    }
    const ToolsV2: Plugin = {
      name: 'tools-entry',
      apply(c) { c.provide('tools', { label: () => 'after' }) },
    }

    const filePath = join(dir, 'tools-plugin.mjs')
    const job = registerModule('tools-plugin.mjs', ToolsV1)
    await ctx.loader.create({ id: 'tools-entry', name: job.url })
    await ctx.loader.await()

    let consumerInits = 0
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'confirm-consumer',
      inject: ['tools'],
      apply(c) {
        consumerInits++
        consumerCtx = c
      },
    })
    await consumer.await()

    const reloadSpy = vi.fn()
    ctx.on('hmr/reload', reloadSpy)

    const pendingReady = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length > 0) pendingReady.resolve(event)
    })

    // Stage v2 module and touch watched file on disk
    imports.set(job.url, ToolsV2)
    writeFileSync(filePath, 'export const v = 2\n', 'utf8')

    const pendingEvent = await pendingReady.promise
    // Must NOT have reloaded automatically!
    expect(reloadSpy).not.toHaveBeenCalled()
    expect((consumerCtx as any).tools.label()).toBe('before')
    expect(pendingEvent.plan).toBeDefined()
    expect(pendingEvent.plan!.mode).toBe('slot-cutover')
    expect(pendingEvent.plan!.protectedConsumers).toEqual(['confirm-consumer'])

    // Now explicitly confirm & apply through HMR -> real reload with zero consumer restart
    const result = await ctx.hmr.applyPending(pendingEvent.plan!.planId)
    expect(result.status).toBe('applied')
    expect(result.mode).toBe('slot-cutover')
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect((consumerCtx as any).tools.label()).toBe('after')
    expect(consumerInits).toBe(1)
    expect(ctx.kernel.pendingChanges).toHaveLength(0)
  })

  it('defers external shell-core changes in confirmBeforeApply mode, writes 233 checkpoint, and exits 233 on apply', async () => {
    const checkpointDir = mkdtempSync(join(tmpdir(), 'dsh-hmr-233-'))
    onTestFinished(() => rmSync(checkpointDir, { recursive: true, force: true }))
    const checkpointPath = join(checkpointDir, 'checkpoint-233.json')

    const { dir, ctx, reload, url } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      checkpointPath,
      initialFiles: { 'dsh-app-boot.mjs': 'export const boot = 1\n' },
    })

    const bootFile = join(dir, 'dsh-app-boot.mjs')
    reload.externals.add(url('dsh-app-boot.mjs'))

    const loaderExitSpy = vi.spyOn(ctx.loader, 'exit')
    const pendingReady = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length > 0) pendingReady.resolve(event)
    })

    writeFileSync(bootFile, 'export const boot = 2\n', 'utf8')
    const pendingEvent = await pendingReady.promise

    // Perceived only — loader.exit() MUST NOT have been called!
    expect(loaderExitSpy).not.toHaveBeenCalled()
    expect(pendingEvent.plan).toBeDefined()
    expect(pendingEvent.plan!.mode).toBe('shell-reboot-233')

    let exitCode: number | undefined
    const result = await ctx.hmr.applyPending(pendingEvent.plan!.planId, {
      activeSessions: ['sess-live-1'],
      onExit: (code) => { exitCode = code },
    })

    expect(result.status).toBe('rebooting-233')
    expect(result.exitCode).toBe(233)
    expect(exitCode).toBe(233)
    const checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8')) as ShellRebootCheckpoint
    expect(checkpoint.exitCode).toBe(233)
    expect(checkpoint.planId).toBe(pendingEvent.plan!.planId)
    expect(checkpoint.activeSessions).toEqual(['sess-live-1'])
  })

  it('applies only selected pending changes via hmr.applyPending(selectedChangeIds) and keeps unselected changes pending', async () => {
    const { dir, ctx, imports, registerModule } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      initialFiles: {
        'tools-plugin.mjs': 'export const v = 1\n',
        'alpha-plugin.mjs': 'export const v = 1\n',
      },
    })

    let alphaVer = 0
    const ToolsV1: Plugin = {
      name: 'tools-entry',
      apply(c) { c.provide('tools', { label: () => 'tools-v1' }) },
    }
    const ToolsV2: Plugin = {
      name: 'tools-entry',
      apply(c) { c.provide('tools', { label: () => 'tools-v2' }) },
    }
    const AlphaV1: Plugin = {
      name: 'alpha-entry',
      apply() { alphaVer = 1 },
    }
    const AlphaV2: Plugin = {
      name: 'alpha-entry',
      apply() { alphaVer = 2 },
    }

    const toolsJob = registerModule('tools-plugin.mjs', ToolsV1)
    const alphaJob = registerModule('alpha-plugin.mjs', AlphaV1)
    await ctx.loader.create({ id: 'tools-entry', name: toolsJob.url })
    await ctx.loader.create({ id: 'alpha-entry', name: alphaJob.url })
    await ctx.loader.await()
    expect(alphaVer).toBe(1)

    const bothPending = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length >= 2) bothPending.resolve(event)
    })

    imports.set(toolsJob.url, ToolsV2)
    imports.set(alphaJob.url, AlphaV2)
    writeFileSync(join(dir, 'tools-plugin.mjs'), 'export const v = 2\n', 'utf8')
    writeFileSync(join(dir, 'alpha-plugin.mjs'), 'export const v = 2\n', 'utf8')

    const pendingEvent = await bothPending.promise
    const toolsRec = pendingEvent.pendingChanges.find(c => c.target === 'tools-entry')!
    const alphaRec = pendingEvent.pendingChanges.find(c => c.target === 'alpha-entry')!
    expect(toolsRec).toBeDefined()
    expect(alphaRec).toBeDefined()

    // Selectively apply ONLY tools-entry
    const res1 = await ctx.hmr.applyPending([toolsRec.id])
    expect(res1.status).toBe('applied')
    expect((ctx.get('tools') as any).label()).toBe('tools-v2')
    // alpha-entry must NOT have reloaded yet and must stay in pendingChanges!
    expect(alphaVer).toBe(1)
    expect(ctx.kernel.getPendingChanges().map(c => c.target)).toEqual(['alpha-entry'])

    // Now apply the remaining alpha-entry
    const res2 = await ctx.hmr.applyPending([alphaRec.id])
    expect(res2.status).toBe('applied')
    expect(alphaVer).toBe(2)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })
})
