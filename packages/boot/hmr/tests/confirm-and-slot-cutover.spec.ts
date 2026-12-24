/** End-to-end HMR tests for Activation Slot cutover, confirmBeforeApply, and 233 checkpoints. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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

  it('perceives clean-rebuild (unlink + add) and hashed chunk replacement in confirmBeforeApply mode', async () => {
    const { dir, ctx, imports, registerModule, url } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      initialFiles: {
        'bundle-entry.mjs': 'import "./chunk-old.mjs"; export const v = 1\n',
        'chunk-old.mjs': 'export const c = 1\n',
      },
    })

    const EntryV1: Plugin = {
      name: 'bundle-entry',
      apply(c) { c.provide('tools', { label: () => 'clean-v1' }) },
    }
    const EntryV2: Plugin = {
      name: 'bundle-entry',
      apply(c) { c.provide('tools', { label: () => 'clean-v2' }) },
    }

    const oldChunkJob = registerModule('chunk-old.mjs')
    const entryJob = registerModule('bundle-entry.mjs', EntryV1, [oldChunkJob])
    await ctx.loader.create({ id: 'bundle-entry', name: entryJob.url })
    await ctx.loader.await()

    let consumerInits = 0
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'clean-rebuild-consumer',
      inject: ['tools'],
      apply(c) {
        consumerInits++
        consumerCtx = c
      },
    })
    await consumer.await()

    const pendingReady = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length > 0) pendingReady.resolve(event)
    })

    // Simulate tsdown/esbuild clean rebuild: unlink old entry + old hashed chunk, then write new entry + new chunk
    imports.set(entryJob.url, EntryV2)
    unlinkSync(join(dir, 'bundle-entry.mjs'))
    unlinkSync(join(dir, 'chunk-old.mjs'))
    writeFileSync(join(dir, 'chunk-new.mjs'), 'export const c = 2\n', 'utf8')
    writeFileSync(join(dir, 'bundle-entry.mjs'), 'import "./chunk-new.mjs"; export const v = 2\n', 'utf8')

    const pendingEvent = await pendingReady.promise
    expect(pendingEvent.pendingChanges).toHaveLength(1)
    expect(pendingEvent.pendingChanges[0]!.target).toBe('bundle-entry')
    expect(pendingEvent.pendingChanges[0]!.files).toContain(url('bundle-entry.mjs'))
    expect(pendingEvent.plan!.mode).toBe('slot-cutover')
    expect(pendingEvent.plan!.protectedConsumers).toEqual(['clean-rebuild-consumer'])

    const result = await ctx.hmr.applyPending(pendingEvent.plan!.planId)
    expect(result.status).toBe('applied')
    expect((consumerCtx as any).tools.label()).toBe('clean-v2')
    expect(consumerInits).toBe(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })

  it('resolves changed submodule files back to their owning plugin entry id for slot-cutover planning', async () => {
    const { dir, ctx, imports, registerModule, url } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      initialFiles: {
        'owner-entry.mjs': 'import "./helper.mjs"; export const v = 1\n',
        'helper.mjs': 'export const h = 1\n',
      },
    })

    const OwnerV1: Plugin = {
      name: 'owner-entry',
      apply(c) { c.provide('tools', { label: () => 'sub-v1' }) },
    }
    const OwnerV2: Plugin = {
      name: 'owner-entry',
      apply(c) { c.provide('tools', { label: () => 'sub-v2' }) },
    }

    const helperJob = registerModule('helper.mjs')
    const ownerJob = registerModule('owner-entry.mjs', OwnerV1, [helperJob])
    await ctx.loader.create({ id: 'owner-entry', name: ownerJob.url })
    await ctx.loader.await()

    let consumerInits = 0
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'submodule-consumer',
      inject: ['tools'],
      apply(c) {
        consumerInits++
        consumerCtx = c
      },
    })
    await consumer.await()

    const pendingReady = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length > 0) pendingReady.resolve(event)
    })

    // Only modify the imported submodule, NOT the entry file itself
    imports.set(ownerJob.url, OwnerV2)
    writeFileSync(join(dir, 'helper.mjs'), 'export const h = 2\n', 'utf8')

    const pendingEvent = await pendingReady.promise
    expect(pendingEvent.pendingChanges).toHaveLength(1)
    expect(pendingEvent.pendingChanges[0]!.target).toBe('owner-entry')
    expect(pendingEvent.pendingChanges[0]!.files).toEqual([url('helper.mjs')])
    expect(pendingEvent.plan!.mode).toBe('slot-cutover')
    expect(pendingEvent.plan!.protectedConsumers).toEqual(['submodule-consumer'])

    const result = await ctx.hmr.applyPending(pendingEvent.plan!.planId)
    expect(result.status).toBe('applied')
    expect((consumerCtx as any).tools.label()).toBe('sub-v2')
    expect(consumerInits).toBe(1)
  })

  it('actively probes unwatched plugin clean-rebuilds and engine external packages on disk via probeDiskChanges()', async () => {
    // Deliberately pass root: [] so NO chokidar watcher is running at all.
    const { dir, ctx, reload, registerModule, url } = await createHmrHarness({
      root: [],
      confirmBeforeApply: true,
      initialFiles: {
        'plugin-entry.mjs': 'import "./chunk-v1.mjs"; export const v = 1\n',
        'chunk-v1.mjs': 'export const c = 1\n',
      },
    })

    // Simulate an unwatched engine core package with package.json
    const coreDir = join(dir, 'core-pkg')
    mkdirSync(coreDir, { recursive: true })
    writeFileSync(join(coreDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hmr' }), 'utf8')
    const coreFile = join(coreDir, 'index.js')
    writeFileSync(coreFile, 'export const core = 1\n', 'utf8')
    const coreUrl = pathToFileURL(coreFile).href

    const PluginV1: Plugin = {
      name: 'probe-plugin',
      apply(c) { c.provide('tools', { version: () => 'v1' }) },
    }
    const chunkJob = registerModule('chunk-v1.mjs')
    const pluginJob = registerModule('plugin-entry.mjs', PluginV1, [chunkJob])
    reload.externals.add(coreUrl)

    await ctx.loader.create({ id: 'probe-plugin', name: pluginJob.url })
    await ctx.loader.await()

    // Capture clean post-boot baseline (as appReady does in real DSH)
    ;(ctx.hmr as any).observeProbeBaseline()

    const baselineProbe = await ctx.hmr.probeDiskChanges()
    expect(baselineProbe.scannedCount).toBeGreaterThanOrEqual(3)
    expect(baselineProbe.staleUrls).toEqual([])
    expect(ctx.kernel.pendingChanges).toHaveLength(0)

    // Modify engine core file AND simulate tsdown clean deleting old chunk on unwatched disk
    writeFileSync(coreFile, 'export const core = 2 // updated\n', 'utf8')
    unlinkSync(join(dir, 'chunk-v1.mjs'))

    const probe1 = await ctx.hmr.probeDiskChanges()
    expect(probe1.staleUrls).toContain(coreUrl)
    expect(probe1.staleUrls).toContain(url('chunk-v1.mjs'))
    expect(probe1.newlyRecordedUrls).toContain(coreUrl)
    expect(probe1.newlyRecordedUrls).toContain(url('chunk-v1.mjs'))
    expect(probe1.recordedTargets).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-hmr', 'probe-plugin']))

    const pendingTargets = ctx.kernel.getPendingChanges().map(c => c.target)
    expect(pendingTargets).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-hmr', 'probe-plugin']))
    expect(ctx.kernel.getPendingPlan()?.mode).toBe('shell-reboot-233')

    // Re-probing without new changes is idempotent and does not emit duplicate records
    const probe2 = await ctx.hmr.probeDiskChanges()
    expect(probe2.newlyRecordedUrls).toEqual([])
    expect(ctx.kernel.getPendingChanges()).toHaveLength(2)
  })

  it('retains pending HMR queue entries after partialReload fails and rolls back, so retrying actually reloads the fixed module', async () => {
    const { dir, ctx, imports, registerModule } = await createHmrHarness({
      root: ['.'],
      confirmBeforeApply: true,
      initialFiles: { 'retry-tools.mjs': 'export const v = 1\n' },
    })

    const ToolsV1: Plugin = {
      name: 'retry-tools',
      apply(c) { c.provide('tools', { label: () => 'v1-stable' }) },
    }
    const ToolsV2Broken: Plugin = {
      name: 'retry-tools',
      apply() { throw new Error('v2-boom-on-apply') },
    }
    const ToolsV2Fixed: Plugin = {
      name: 'retry-tools',
      apply(c) { c.provide('tools', { label: () => 'v2-fixed' }) },
    }

    const filePath = join(dir, 'retry-tools.mjs')
    const job = registerModule('retry-tools.mjs', ToolsV1)
    await ctx.loader.create({ id: 'retry-tools', name: job.url })
    await ctx.loader.await()

    let consumerInits = 0
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'retry-consumer',
      inject: ['tools'],
      apply(c) {
        consumerInits++
        consumerCtx = c
      },
    })
    await consumer.await()
    expect((consumerCtx as any).tools.label()).toBe('v1-stable')

    const pendingReady = createDeferred<PendingChangeEvent>()
    ctx.kernel.onPendingChange((event) => {
      if (event.pendingChanges.length > 0) pendingReady.resolve(event)
    })

    // Stage broken v2 and touch disk
    imports.set(job.url, ToolsV2Broken)
    writeFileSync(filePath, 'export const v = 2 // broken\n', 'utf8')
    const pendingEvent = await pendingReady.promise
    const planId = pendingEvent.plan!.planId

    // First apply MUST reject, roll back to v1, and keep the pending change
    await expect(ctx.hmr.applyPending(planId)).rejects.toThrow('v2-boom-on-apply')
    expect((consumerCtx as any).tools.label()).toBe('v1-stable')
    expect(consumerInits).toBe(1)
    expect(ctx.kernel.getPendingChanges().map(c => c.target)).toEqual(['retry-tools'])

    // Fix v2 in imports map and retry the same pending plan
    const reloadSpy = vi.fn()
    ctx.on('hmr/reload', reloadSpy)
    imports.set(job.url, ToolsV2Fixed)

    const retryResult = await ctx.hmr.applyPending(planId)
    expect(retryResult.status).toBe('applied')
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect((consumerCtx as any).tools.label()).toBe('v2-fixed')
    expect(consumerInits).toBe(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })

  it('propagates include.refresh() failures in executePendingBatch and retains the pending include for retry', async () => {
    const { ctx } = await createHmrHarness({
      root: [],
      confirmBeforeApply: true,
    })

    let failOnce = true
    const refreshSpy = vi.fn(async () => {
      if (failOnce) {
        failOnce = false
        throw new Error('include-refresh-boom')
      }
    })
    const fakeInclude = {
      filename: join(tmpdir(), 'fake-include.yml'),
      refresh: refreshSpy,
    }

    await (ctx.hmr as any).recordDeferredChanges(false, [], new Set([fakeInclude]))
    const planId = ctx.kernel.getPendingPlan()!.planId

    // First confirmed apply MUST reject rather than swallowing include.refresh error
    await expect(ctx.hmr.applyPending(planId)).rejects.toThrow('include-refresh-boom')
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)

    // Retry re-invokes include.refresh() and succeeds
    const retryRes = await ctx.hmr.applyPending(planId)
    expect(retryRes.status).toBe('applied')
    expect(refreshSpy).toHaveBeenCalledTimes(2)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })
})
