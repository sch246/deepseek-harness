/**
 * Penetrating Slice 1 tests: thin kernel `GenerationSlot` + real Node ESM HMR micro-generation
 * cutover on a stable-shell HTTP plugin (finite GET + streaming SSE body lifecycle + fail-closed
 * draining/ABI/stage-failure guards).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { describe, expect, it, onTestFinished } from 'vitest'
import Hmr, { HmrReloadRejectedError } from '../src/index.ts'

function writeText(filepath: string, content: string, bumpSeconds = 0): void {
  mkdirSync(dirname(filepath), { recursive: true })
  writeFileSync(filepath, content, 'utf8')
  if (bumpSeconds !== 0) {
    const t = Date.now() / 1000 + bumpSeconds
    utimesSync(filepath, t, t)
  }
}

function createDeferred<T = undefined>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface MockFetchService {
  register(path: string, handler: (req: Request) => Promise<Response>): () => void
  dispatch(path: string, req?: Request): Promise<Response>
  stats(): { routeCount: number; routeRegisterCount: number; routeUnregisterCount: number }
}

function provideService(ctx: Context, key: string, value: unknown): void {
  (ctx as unknown as { provide(name: string, service: unknown): void }).provide(key, value)
}

async function createMicroGenHarness() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-micro-gen-s1-')))
  const home = join(dir, 'home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeText(join(profileDir, 'package.json'), JSON.stringify({
    name: 'micro-gen-profile',
    private: true,
    type: 'module',
    dsh: { profile: { bundles: [] } },
  }))
  writeText(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeText(join(home, 'cordis.patch.yml'), '[]\n')

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(profileDir).href + '/'

  let readyCallback: (() => void) | undefined
  provideService(ctx, 'profileContext', {
    name: 'web',
    dir: profileDir,
    home,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    startedBundles: [],
  })
  provideService(ctx, 'appReady', {
    onReady(cb: () => void) {
      readyCallback = cb
      return () => {}
    },
  })

  // Minimal real route table modeling connection.fetch.register (throws on duplicate registration!)
  const routes = new Map<string, (req: Request) => Promise<Response>>()
  let routeRegisterCount = 0
  let routeUnregisterCount = 0
  const mockFetch: MockFetchService = {
    register(path: string, handler: (req: Request) => Promise<Response>) {
      if (routes.has(path)) throw new Error(`duplicate route: ${path}`)
      routeRegisterCount += 1
      routes.set(path, handler)
      return () => {
        routeUnregisterCount += 1
        routes.delete(path)
      }
    },
    async dispatch(path: string, req = new Request(`http://localhost${path}`)): Promise<Response> {
      const h = routes.get(path)
      if (!h) return new Response('not found', { status: 404 })
      return h(req)
    },
    stats: () => ({
      routeCount: routes.size,
      routeRegisterCount,
      routeUnregisterCount,
    }),
  }
  provideService(ctx, 'mockFetch', mockFetch)

  const gates = {
    getPause: undefined as ReturnType<typeof createDeferred<undefined>> | undefined,
    sseStep: undefined as ReturnType<typeof createDeferred<undefined>> | undefined,
    disposeLog: [] as string[],
    shellInitCount: 0,
    shellFiberUids: [] as number[],
  }
  provideService(ctx, 'testGates', gates)

  onTestFinished(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, {
    root: [],
    ignored: [],
    debounce: 10,
    confirmBeforeApply: true,
  })

  return {
    dir,
    profileDir,
    ctx,
    gates,
    dispatch: (path: string) => mockFetch.dispatch(path),
    routeStats: () => mockFetch.stats(),
    markReady: () => readyCallback?.(),
  }
}

describe('Slice 1: GenerationSlot thin kernel primitive + stable-shell HMR micro-generation', () => {
  it('swaps finite GET & streaming SSE implementations without restarting the stable shell, honors body-completion leases, and fails closed on busy/ABI/ready errors', async () => {
    const { profileDir, ctx, gates, dispatch, routeStats, markReady } = await createMicroGenHarness()

    const pluginRoot = join(profileDir, 'node_modules', '@test', 'node-tree-pilot')
    writeText(join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@test/node-tree-pilot',
      version: '1.0.0',
      type: 'module',
      exports: './shell.mjs',
    }))

    // Leaf module modified across generations
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const VERSION = \'gen-v1\'\n')

    // Swappable business implementation module (dynamically loaded by stable shell)
    const implSource = (abi = 'node-tree-http@1', readyFail = false) => `
      import { VERSION } from './leaf.mjs'
      export const ABI_VERSION = '${abi}'
      export function createImpl(gates) {
        const tag = VERSION
        return {
          abiVersion: ABI_VERSION,
          label: tag,
          ready() {
            ${readyFail ? 'throw new Error(\'candidate-ready-failed-\' + tag)' : ''}
          },
          impl: {
            async handleGet() {
              if (gates.getPause) {
                const g = gates.getPause
                gates.getPause = undefined
                await g.promise
              }
              return new Response(JSON.stringify({ version: tag }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            },
            handleSse() {
              const enc = new TextEncoder()
              const stream = new ReadableStream({
                async start(controller) {
                  controller.enqueue(enc.encode('data: start:' + tag + '\\n\\n'))
                  if (gates.sseStep) {
                    const s = gates.sseStep
                    gates.sseStep = undefined
                    await s.promise
                  }
                  controller.enqueue(enc.encode('data: end:' + tag + '\\n\\n'))
                  controller.close()
                },
              })
              return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              })
            },
          },
          dispose() {
            gates.disposeLog.push('dispose:' + tag)
          },
        }
      }
    `
    writeText(join(pluginRoot, 'http-impl.mjs'), implSource())

    // Stable shell: registers HTTP routes ONCE, owns GenerationSlot, NEVER restarts on impl edits
    writeText(join(pluginRoot, 'shell.mjs'), `
      export const name = 'node-tree-pilot-shell'
      export async function apply(ctx) {
        const gates = ctx.get('testGates')
        const mockFetch = ctx.get('mockFetch')
        gates.shellInitCount += 1
        gates.shellFiberUids.push(ctx.fiber.uid)

        const swappableEntryUrl = new URL('./http-impl.mjs', import.meta.url).href
        const slot = ctx.kernel.generations.register({
          name: 'node-tree.http',
          abiVersion: 'node-tree-http@1',
          ownerEntryId: ctx.fiber.entry?.id ?? 'node-tree-pilot',
          swappableEntryUrl,
          buildCandidate: (mod) => mod.createImpl(gates),
        })

        const initialMod = await import(swappableEntryUrl)
        await slot.swap(initialMod.createImpl(gates))

        const unregisterGet = mockFetch.register('/api/node-tree/graph', async () => {
          return slot.withLease((impl) => impl.handleGet(), { label: 'GET /graph', kind: 'http-get' })
        })
        const unregisterSse = mockFetch.register('/api/node-tree/events', async () => {
          const lease = slot.acquire({ label: 'SSE /events', kind: 'http-sse' })
          try {
            const res = lease.impl.handleSse()
            return lease.bindResponse(res)
          } catch (err) {
            lease.release()
            throw err
          }
        })

        ctx.effect(() => () => {
          unregisterGet()
          unregisterSse()
          void ctx.kernel.generations.unregister('node-tree.http')
        })
      }
    `)

    await ctx.loader.create({ id: 'node-tree-pilot', name: pathToFileURL(join(pluginRoot, 'shell.mjs')).href })
    await ctx.loader.await()
    markReady()

    const initialFiberUid = gates.shellFiberUids[0]!
    expect(gates.shellInitCount).toBe(1)
    expect(routeStats()).toEqual({ routeCount: 2, routeRegisterCount: 2, routeUnregisterCount: 0 })

    // === 1. Finite GET: pause A on G1, swap to G2, B sees G2 immediately, A finishes on G1, G1 disposes ONCE ===
    const pauseA = createDeferred()
    gates.getPause = pauseA
    const reqA = dispatch('/api/node-tree/graph')

    const slot = ctx.kernel.generations.get('node-tree.http')!
    expect(slot.snapshot().active?.activeLeases).toBe(1)

    // Edit leaf -> gen-v2 and swap via real HMR probe + applyPending
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const VERSION = \'gen-v2\'\n', 2)
    const probe1 = await ctx.hmr.probeDiskChanges()
    expect(probe1.recordedTargets).toEqual(['node-tree-pilot'])
    const c1 = ctx.kernel.getPendingChanges().find(c => c.target === 'node-tree-pilot')!
    const r1 = await ctx.hmr.applyPending([c1.id])
    expect(r1.status).toBe('applied')

    // Stable shell MUST NOT have restarted, routes MUST NOT have re-registered!
    expect(gates.shellInitCount).toBe(1)
    expect(gates.shellFiberUids).toEqual([initialFiberUid])
    expect(routeStats()).toEqual({ routeCount: 2, routeRegisterCount: 2, routeUnregisterCount: 0 })
    expect(slot.activeGenerationId).toBe(2)
    expect(slot.drainingGenerationId).toBe(1)
    expect(gates.disposeLog).toEqual([])

    // Request B arrives after swap -> immediately served by G2!
    const resB = await dispatch('/api/node-tree/graph')
    expect(await resB.json()).toEqual({ version: 'gen-v2' })

    // While G1 is still draining, a 3rd update (gen-v3) MUST fail closed and stay pending!
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const VERSION = \'gen-v3\'\n', 4)
    await ctx.hmr.probeDiskChanges()
    const cBusy = ctx.kernel.getPendingChanges().find(c => c.target === 'node-tree-pilot')!
    await expect(ctx.hmr.applyPending([cBusy.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(slot.activeGenerationId).toBe(2)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)

    // Resume A -> finishes on G1 -> G1 disposes EXACTLY ONCE!
    pauseA.resolve(undefined)
    const resA = await reqA
    expect(await resA.json()).toEqual({ version: 'gen-v1' })
    await slot.waitDrained()
    expect(gates.disposeLog).toEqual(['dispose:gen-v1'])
    expect(slot.drainingGenerationId).toBeUndefined()

    // Now that G1 is drained, retrying the queued pending change applies gen-v3 cleanly!
    const r3 = await ctx.hmr.applyPending([cBusy.id])
    expect(r3.status).toBe('applied')
    await slot.waitDrained()
    expect(slot.activeGenerationId).toBe(3)
    expect(gates.disposeLog).toEqual(['dispose:gen-v1', 'dispose:gen-v2'])

    // === 2. Finite SSE: Response headers returned != body completion ===
    const sseGate = createDeferred()
    gates.sseStep = sseGate
    const sseResponse = await dispatch('/api/node-tree/events')
    const reader = sseResponse.body!.getReader()
    const dec = new TextDecoder()
    const firstChunk = await reader.read()
    expect(dec.decode(firstChunk.value)).toContain('start:gen-v3')

    // Swap to gen-v4 while SSE body is still open -> G3 MUST stay draining (NOT disposed yet!)
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const VERSION = \'gen-v4\'\n', 6)
    await ctx.hmr.probeDiskChanges()
    const c4 = ctx.kernel.getPendingChanges().find(c => c.target === 'node-tree-pilot')!
    const r4 = await ctx.hmr.applyPending([c4.id])
    expect(r4.status).toBe('applied')
    expect(slot.activeGenerationId).toBe(4)
    expect(slot.drainingGenerationId).toBe(3)
    expect(gates.disposeLog).toEqual(['dispose:gen-v1', 'dispose:gen-v2'])

    // Finish SSE body -> G3 finally disposes once!
    sseGate.resolve(undefined)
    const secondChunk = await reader.read()
    expect(dec.decode(secondChunk.value)).toContain('end:gen-v3')
    const eof = await reader.read()
    expect(eof.done).toBe(true)
    await slot.waitDrained()
    expect(gates.disposeLog).toEqual(['dispose:gen-v1', 'dispose:gen-v2', 'dispose:gen-v3'])

    // === 3. Candidate ready() failure preserves active G4 & retains pending ===
    writeText(join(pluginRoot, 'http-impl.mjs'), implSource('node-tree-http@1', true), 8)
    await ctx.hmr.probeDiskChanges()
    const cFail = ctx.kernel.getPendingChanges().find(c => c.target === 'node-tree-pilot')!
    await expect(ctx.hmr.applyPending([cFail.id])).rejects.toThrow('candidate-ready-failed')
    expect(slot.activeGenerationId).toBe(4)
    expect(await (await dispatch('/api/node-tree/graph')).json()).toEqual({ version: 'gen-v4' })
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)

    // === 4. Candidate ABI mismatch fails closed & preserves active G4 ===
    writeText(join(pluginRoot, 'http-impl.mjs'), implSource('node-tree-http@2-breaking', false), 10)
    await expect(ctx.hmr.applyPending([cFail.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(slot.activeGenerationId).toBe(4)
    expect(await (await dispatch('/api/node-tree/graph')).json()).toEqual({ version: 'gen-v4' })
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)

    // Restore compatible ABI -> re-probe & apply pending cleanly; shell STILL has 1 init, 2 routes!
    writeText(join(pluginRoot, 'http-impl.mjs'), implSource('node-tree-http@1', false), 12)
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const VERSION = \'gen-v5\'\n', 12)
    await ctx.hmr.probeDiskChanges()
    const c5 = ctx.kernel.getPendingChanges().find(c => c.target === 'node-tree-pilot')!
    const r5 = await ctx.hmr.applyPending([c5.id])
    expect(r5.status).toBe('applied')
    await slot.waitDrained()
    expect(await (await dispatch('/api/node-tree/graph')).json()).toEqual({ version: 'gen-v5' })
    expect(gates.shellInitCount).toBe(1)
    expect(gates.shellFiberUids).toEqual([initialFiberUid])
    expect(routeStats()).toEqual({ routeCount: 2, routeRegisterCount: 2, routeUnregisterCount: 0 })
  })

  it('fires onCommit on micro-gen swap and falls back to full reload when a module statically shared by shell and swappable changes', async () => {
    const { profileDir, ctx, gates, dispatch, markReady } = await createMicroGenHarness()

    const pluginRoot = join(profileDir, 'node_modules', '@test', 'shared-guard-pilot')
    writeText(join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@test/shared-guard-pilot',
      version: '1.0.0',
      type: 'module',
      exports: './shell.mjs',
    }))

    writeText(join(pluginRoot, 'shared.mjs'), 'export const SHARED = \'shared-v1\'\n')
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'leaf-v1\'\n')
    writeText(join(pluginRoot, 'impl.mjs'), `
      import { SHARED } from './shared.mjs'
      import { LEAF } from './leaf.mjs'
      export function createImpl() {
        return {
          abiVersion: 'shared-guard@1',
          label: LEAF + '/' + SHARED,
          impl: {
            read: () => ({ leaf: LEAF, implShared: SHARED }),
          },
        }
      }
    `)
    writeText(join(pluginRoot, 'shell.mjs'), `
      import { SHARED } from './shared.mjs'
      export const name = 'shared-guard-shell'
      export async function apply(ctx) {
        const gates = ctx.get('testGates')
        const mockFetch = ctx.get('mockFetch')
        gates.shellInitCount += 1
        gates.shellFiberUids.push(ctx.fiber.uid)

        const swappableEntryUrl = new URL('./impl.mjs', import.meta.url).href
        const slot = ctx.kernel.generations.register({
          name: 'shared-guard.slot',
          abiVersion: 'shared-guard@1',
          ownerEntryId: ctx.fiber.entry?.id ?? 'shared-guard-pilot',
          swappableEntryUrl,
          buildCandidate: (mod) => mod.createImpl(),
        })
        slot.onCommit((snap) => {
          gates.disposeLog.push('commit:' + snap.generationId + ':' + snap.label)
        })

        const initialMod = await import(swappableEntryUrl)
        await slot.swap(initialMod.createImpl())

        const unregister = mockFetch.register('/api/shared-guard', async () => {
          return slot.withLease((impl) => new Response(JSON.stringify({
            shellShared: SHARED,
            ...impl.read(),
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
        })

        ctx.effect(() => () => {
          unregister()
          void ctx.kernel.generations.unregister('shared-guard.slot')
        })
      }
    `)

    await ctx.loader.create({ id: 'shared-guard-pilot', name: pathToFileURL(join(pluginRoot, 'shell.mjs')).href })
    await ctx.loader.await()
    markReady()

    expect(gates.shellInitCount).toBe(1)
    expect(gates.disposeLog).toEqual(['commit:1:leaf-v1/shared-v1'])
    expect(await (await dispatch('/api/shared-guard')).json()).toEqual({
      shellShared: 'shared-v1',
      leaf: 'leaf-v1',
      implShared: 'shared-v1',
    })

    // 1. Editing swappable-only leaf + rewriting identical shell/shared bytes (simulating `rm -rf lib && tsc` + `file:` hardlink sync)
    //    stays on micro-gen swap (zero shell restart) and triggers onCommit!
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'leaf-v2\'\n', 2)
    writeText(join(pluginRoot, 'shared.mjs'), 'export const SHARED = \'shared-v1\'\n', 2)
    await ctx.hmr.probeDiskChanges()
    const cLeaf = ctx.kernel.getPendingChanges().find(c => c.target === 'shared-guard-pilot')!
    expect((await ctx.hmr.applyPending([cLeaf.id])).status).toBe('applied')
    expect(gates.shellInitCount).toBe(1)
    expect(gates.disposeLog).toEqual(['commit:1:leaf-v1/shared-v1', 'commit:2:leaf-v2/shared-v1'])
    expect(await (await dispatch('/api/shared-guard')).json()).toEqual({
      shellShared: 'shared-v1',
      leaf: 'leaf-v2',
      implShared: 'shared-v1',
    })

    // 2. Editing shared.mjs (statically imported by BOTH shell and impl) MUST fall back to full reload
    //    so shellShared is updated too instead of silently staying stale on shared-v1!
    writeText(join(pluginRoot, 'shared.mjs'), 'export const SHARED = \'shared-v2\'\n', 4)
    await ctx.hmr.probeDiskChanges()
    const cShared = ctx.kernel.getPendingChanges().find(c => c.target === 'shared-guard-pilot')!
    expect((await ctx.hmr.applyPending([cShared.id])).status).toBe('applied')
    expect(gates.shellInitCount).toBe(2)
    expect(gates.shellFiberUids).toHaveLength(2)
    expect(gates.shellFiberUids[1]).not.toBe(gates.shellFiberUids[0])
    expect(await (await dispatch('/api/shared-guard')).json()).toEqual({
      shellShared: 'shared-v2',
      leaf: 'leaf-v2',
      implShared: 'shared-v2',
    })
  })

  it('commits multi-slot micro-generation batches atomically (rolls back slot #1 if slot #2 fails staging)', async () => {
    const { profileDir, ctx, gates, dispatch, markReady } = await createMicroGenHarness()

    const writeSlotPlugin = (pkgName: string, routePath: string, slotName: string, abi: string) => {
      const root = join(profileDir, 'node_modules', '@test', pkgName)
      writeText(join(root, 'package.json'), JSON.stringify({
        name: `@test/${pkgName}`,
        version: '1.0.0',
        type: 'module',
        exports: './shell.mjs',
      }))
      writeText(join(root, 'leaf.mjs'), `export const VERSION = '${pkgName}-v1'\n`)
      writeText(join(root, 'impl.mjs'), `
        import { VERSION } from './leaf.mjs'
        export const ABI_VERSION = '${abi}'
        export function createImpl(gates) {
          const tag = VERSION
          return {
            abiVersion: ABI_VERSION,
            label: tag,
            async ready() { gates.disposeLog.push('ready:' + tag) },
            impl: {
              async handle() { return Response.json({ tag }) },
            },
            async dispose() { gates.disposeLog.push('dispose:' + tag) },
          }
        }
      `)
      writeText(join(root, 'shell.mjs'), `
        export const name = '${pkgName}'
        export const inject = ['mockFetch', 'testGates']
        export async function apply(ctx) {
          const gates = ctx.testGates
          gates.shellInitCount += 1
          const swappableEntryUrl = new URL('./impl.mjs', import.meta.url).href
          const slot = ctx.kernel.generations.register({
            name: '${slotName}',
            abiVersion: '${abi}',
            ownerEntryId: ctx.fiber.entry?.id ?? '${pkgName}',
            swappableEntryUrl,
            buildCandidate: (mod) => mod.createImpl(gates),
          })
          const initialMod = await import(swappableEntryUrl)
          await slot.swap(initialMod.createImpl(gates))
          const unregister = ctx.mockFetch.register('${routePath}', async (req) => {
            const lease = slot.acquire()
            try { return await lease.impl.handle(req) } finally { lease.release() }
          })
          ctx.effect(() => () => {
            unregister()
            void ctx.kernel.generations.unregister('${slotName}')
          })
        }
      `)
      return root
    }

    const alphaRoot = writeSlotPlugin('batch-alpha', '/api/alpha', 'batch.alpha', 'alpha@1')
    const betaRoot = writeSlotPlugin('batch-beta', '/api/beta', 'batch.beta', 'beta@1')

    await ctx.loader.create({ id: 'batch-alpha', name: pathToFileURL(join(alphaRoot, 'shell.mjs')).href })
    await ctx.loader.create({ id: 'batch-beta', name: pathToFileURL(join(betaRoot, 'shell.mjs')).href })
    await ctx.loader.await()
    markReady()

    expect(gates.shellInitCount).toBe(2)
    expect(await (await dispatch('/api/alpha')).json()).toEqual({ tag: 'batch-alpha-v1' })
    expect(await (await dispatch('/api/beta')).json()).toEqual({ tag: 'batch-beta-v1' })

    // Mutate BOTH slots: alpha is valid (v2), beta breaks ABI (beta@999).
    writeText(join(alphaRoot, 'leaf.mjs'), "export const VERSION = 'batch-alpha-v2'\n", 2)
    writeText(join(betaRoot, 'leaf.mjs'), "export const VERSION = 'batch-beta-v2'\n", 2)
    writeText(join(betaRoot, 'impl.mjs'), `
      import { VERSION } from './leaf.mjs'
      export const ABI_VERSION = 'beta@999'
      export function createImpl(gates) {
        const tag = VERSION
        return {
          abiVersion: ABI_VERSION,
          label: tag,
          async ready() { gates.disposeLog.push('ready:' + tag) },
          impl: {
            async handle() { return Response.json({ tag }) },
          },
          async dispose() { gates.disposeLog.push('dispose:' + tag) },
        }
      }
    `, 2)

    await ctx.hmr.probeDiskChanges()
    const pending = ctx.kernel.getPendingChanges()
    const alphaChange = pending.find(c => c.target === 'batch-alpha')!
    const betaChange = pending.find(c => c.target === 'batch-beta')!
    expect(alphaChange).toBeDefined()
    expect(betaChange).toBeDefined()

    // Batch apply MUST fail closed atomically: NEITHER alpha NOR beta commits!
    await expect(ctx.hmr.applyPending([alphaChange.id, betaChange.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(await (await dispatch('/api/alpha')).json()).toEqual({ tag: 'batch-alpha-v1' })
    expect(await (await dispatch('/api/beta')).json()).toEqual({ tag: 'batch-beta-v1' })
    expect(ctx.kernel.generations.get('batch.alpha')?.activeGenerationId).toBe(1)
    expect(ctx.kernel.generations.get('batch.beta')?.activeGenerationId).toBe(1)
    // Staged alpha candidate must have been aborted/disposed during batch rollback.
    expect(gates.disposeLog).toContain('dispose:batch-alpha-v2')

    // Fix beta's ABI and re-apply the batch: BOTH swap atomically to v2 with 0 shell restarts!
    writeText(join(betaRoot, 'impl.mjs'), `
      import { VERSION } from './leaf.mjs'
      export const ABI_VERSION = 'beta@1'
      export function createImpl(gates) {
        const tag = VERSION
        return {
          abiVersion: ABI_VERSION,
          label: tag,
          async ready() { gates.disposeLog.push('ready:' + tag) },
          impl: {
            async handle() { return Response.json({ tag }) },
          },
          async dispose() { gates.disposeLog.push('dispose:' + tag) },
        }
      }
    `, 4)
    await ctx.hmr.probeDiskChanges()
    const retryIds = ctx.kernel.getPendingChanges()
      .filter(c => c.target === 'batch-alpha' || c.target === 'batch-beta')
      .map(c => c.id)
    expect((await ctx.hmr.applyPending(retryIds)).status).toBe('applied')
    expect(gates.shellInitCount).toBe(2)
    expect(await (await dispatch('/api/alpha')).json()).toEqual({ tag: 'batch-alpha-v2' })
    expect(await (await dispatch('/api/beta')).json()).toEqual({ tag: 'batch-beta-v2' })
    // alpha's first batch staged gen #2 before rolling back on beta's ABI failure, so retry commits gen #3.
    expect(ctx.kernel.generations.get('batch.alpha')?.activeGenerationId).toBe(3)
    expect(ctx.kernel.generations.get('batch.beta')?.activeGenerationId).toBe(2)
  })
})
