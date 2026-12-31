/**
 * Stage 1 tests: content-digest binding and exact preview->apply selection using real Node ESM
 * modules on disk inside an isolated per-test DSH_HOME within this worktree.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Context,
  TransitionDigestMismatchError,
  type ShellRebootCheckpoint,
} from '@deepseek-ai/cordis'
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

async function createIsolatedProfileHarness(options: { checkpointPath?: string } = {}) {
  const scratchParent = resolve(import.meta.dirname, '..', '.tmp-hmr-stage1')
  mkdirSync(scratchParent, { recursive: true })
  const dir = realpathSync(mkdtempSync(join(scratchParent, 'case-')))
  const home = join(dir, 'home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeText(join(profileDir, 'package.json'), JSON.stringify({
    name: 'stage1-isolated-profile',
    private: true,
    type: 'module',
    dsh: { profile: { bundles: [] } },
  }))
  writeText(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeText(join(home, 'cordis.patch.yml'), '[]\n')

  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(profileDir).href + '/'

  let readyCallback: (() => void) | undefined
  ctx.provide('profileContext', {
    name: 'web',
    dir: profileDir,
    home,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    startedBundles: [], overlays: [], cwd: home, installAnchor: join(home, 'package.json'), telemetryDisabledEnv: undefined,
  })
  ctx.provide('appReady', {
    onReady(cb: () => void) {
      readyCallback = cb
      return () => {}
    },
  })

  const state = {
    aValue: '',
    aInits: 0,
    bValue: '',
    bInits: 0,
    sharedA: '',
    sharedB: '',
  }
  ctx.provide('stage1State', state)

  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (previousDshHome === undefined) {
      delete process.env.DSH_HOME
    } else {
      process.env.DSH_HOME = previousDshHome
    }
    rmSync(dir, { recursive: true, force: true })
  })

  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, {
    root: [],
    ignored: [],
    debounce: 10,
    confirmBeforeApply: true,
    ...(options.checkpointPath !== undefined ? { checkpointPath: options.checkpointPath } : {}),
  })

  return {
    dir,
    home,
    profileDir,
    ctx,
    state,
    markReady() {
      readyCallback?.()
    },
  }
}

function writeSimplePlugin(profileDir: string, pkgName: string, body: string): string {
  const root = join(profileDir, 'node_modules', '@test', pkgName)
  writeText(join(root, 'package.json'), JSON.stringify({
    name: `@test/${pkgName}`,
    version: '1.0.0',
    type: 'module',
    exports: './index.mjs',
  }))
  const entry = join(root, 'index.mjs')
  writeText(entry, body)
  return entry
}

describe('Stage 1: module preview->apply content digest & exact selection', () => {
  it('approves A without applying B, even after B arrives or a stray B URL sits in stashed', async () => {
    const { profileDir, ctx, state, markReady } = await createIsolatedProfileHarness()

    const aFile = writeSimplePlugin(
      profileDir,
      'plugin-a',
      'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.aInits += 1; s.aValue = \'A-v1\' }\n',
    )
    const bFile = writeSimplePlugin(
      profileDir,
      'plugin-b',
      'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.bInits += 1; s.bValue = \'B-v1\' }\n',
    )

    await ctx.loader.create({ ...{ id: 'entry-a', name: pathToFileURL(aFile).href } })
    await ctx.loader.create({ ...{ id: 'entry-b', name: pathToFileURL(bFile).href } })
    await ctx.loader.await()
    markReady()

    expect(state.aValue).toBe('A-v1')
    expect(state.bValue).toBe('B-v1')
    expect(state.aInits).toBe(1)
    expect(state.bInits).toBe(1)

    // Probe only A first and capture planA
    writeText(aFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.aInits += 1; s.aValue = \'A-v2\' }\n', 2)
    await ctx.hmr.probeDiskChanges()
    const planA = ctx.kernel.getPendingPlan()!
    expect(planA.changedTargets).toEqual(['entry-a'])
    expect(planA.contentDigest).toMatch(/^[0-9a-f]{64}$/)

    // Now B also changes on disk and enters pendingChanges BEFORE planA is applied
    writeText(bFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.bInits += 1; s.bValue = \'B-v2\' }\n', 4)
    await ctx.hmr.probeDiskChanges()
    const recB = ctx.kernel.getPendingChanges().find(c => c.target === 'entry-b')!
    expect(recB).toBeDefined()

    // Simulate a stray unapproved URL for B already sitting in hmr.stashed
    const strayStashed = Reflect.get(ctx.hmr, 'stashed') as Set<string>
    strayStashed.add(pathToFileURL(bFile).href)

    const resA = await ctx.hmr.applyPending(planA.planId)
    expect(resA.status).toBe('applied')
    expect(state.aValue).toBe('A-v2')
    expect(state.aInits).toBe(2)
    // B MUST NOT have been reloaded or cleared!
    expect(state.bValue).toBe('B-v1')
    expect(state.bInits).toBe(1)
    expect(ctx.kernel.getPendingChanges().map(c => c.id)).toEqual([recB.id])
    // Stray stashed entry must have been preserved untouched rather than silently applied or dropped
    expect(strayStashed.has(pathToFileURL(bFile).href)).toBe(true)
    strayStashed.clear()

    // Later approving B applies B cleanly
    const resB = await ctx.hmr.applyPending([recB.id])
    expect(resB.status).toBe('applied')
    expect(state.bValue).toBe('B-v2')
    expect(state.bInits).toBe(2)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })

  it('rejects same-path tampering both without re-probe and after re-probe until the new digest is approved', async () => {
    const { profileDir, ctx, state, markReady } = await createIsolatedProfileHarness()

    const aFile = writeSimplePlugin(
      profileDir,
      'tamper-a',
      'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.aInits += 1; s.aValue = \'v1\' }\n',
    )
    await ctx.loader.create({ ...{ id: 'tamper-a', name: pathToFileURL(aFile).href } })
    await ctx.loader.await()
    markReady()

    // Preview v2
    writeText(aFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.aInits += 1; s.aValue = \'v2-approved\' }\n', 2)
    await ctx.hmr.probeDiskChanges()
    const recV2 = ctx.kernel.getPendingChanges().find(c => c.target === 'tamper-a')!
    const planV2 = ctx.kernel.getPendingPlan()!

    // 1. Tamper the SAME path to v3 WITHOUT re-probing
    writeText(aFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.aInits += 1; s.aValue = \'v3-tampered\' }\n', 4)

    await expect(ctx.hmr.applyPending([recV2.id])).rejects.toThrow(HmrReloadRejectedError)
    await expect(ctx.hmr.applyPending(planV2.planId)).rejects.toThrow(HmrReloadRejectedError)
    expect(state.aValue).toBe('v1')
    expect(state.aInits).toBe(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)

    // 2. Re-probe detects the new content digest on the SAME pending path and mints new id + planId
    const probe2 = await ctx.hmr.probeDiskChanges()
    expect(probe2.newlyRecordedUrls).toEqual([pathToFileURL(aFile).href])
    const recV3 = ctx.kernel.getPendingChanges().find(c => c.target === 'tamper-a')!
    const planV3 = ctx.kernel.getPendingPlan()!
    expect(recV3.id).not.toBe(recV2.id)
    expect(recV3.contentDigest).not.toBe(recV2.contentDigest)
    expect(planV3.planId).not.toBe(planV2.planId)

    // Old approvals stay rejected after re-probe
    await expect(ctx.hmr.applyPending([recV2.id])).rejects.toThrow('unknown pending change selection')
    await expect(ctx.hmr.applyPending(planV2.planId)).rejects.toThrow(TransitionDigestMismatchError)
    expect(state.aValue).toBe('v1')

    // 3. Approving the new digest succeeds and loads v3
    const resV3 = await ctx.hmr.applyPending([recV3.id])
    expect(resV3.status).toBe('applied')
    expect(state.aValue).toBe('v3-tampered')
    expect(state.aInits).toBe(2)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })

  it('rejects same-path tampering on a micro-generation slot leaf before staging or mutating the active generation', async () => {
    const { profileDir, ctx, markReady } = await createIsolatedProfileHarness()

    const pluginRoot = join(profileDir, 'node_modules', '@test', 'slot-tamper')
    writeText(join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@test/slot-tamper',
      version: '1.0.0',
      type: 'module',
      exports: './shell.mjs',
    }))
    const leafFile = join(pluginRoot, 'leaf.mjs')
    writeText(leafFile, 'export const VAL = \'slot-v1\'\n')
    writeText(join(pluginRoot, 'impl.mjs'), `
      import { VAL } from './leaf.mjs'
      export function createImpl() {
        return { abiVersion: 'slot-tamper@1', label: VAL, impl: { read: () => VAL } }
      }
    `)
    writeText(join(pluginRoot, 'shell.mjs'), `
      export async function apply(ctx) {
        const swappableEntryUrl = new URL('./impl.mjs', import.meta.url).href
        const slot = ctx.kernel.generations.register({
          name: 'slot-tamper.slot',
          abiVersion: 'slot-tamper@1',
          ownerEntryId: ctx.fiber.entry?.id ?? 'slot-tamper',
          swappableEntryUrl,
          buildCandidate: (mod) => mod.createImpl(),
        })
        const mod = await import(swappableEntryUrl)
        await slot.swap(mod.createImpl())
        ctx.effect(() => () => { void ctx.kernel.generations.unregister('slot-tamper.slot') })
      }
    `)

    await ctx.loader.create({ ...{ id: 'slot-tamper', name: pathToFileURL(join(pluginRoot, 'shell.mjs')).href } })
    await ctx.loader.await()
    markReady()

    const slot = ctx.kernel.generations.get<{ read(): string }>('slot-tamper.slot')!
    expect(slot.activeGenerationId).toBe(1)

    // Preview leaf v2
    writeText(leafFile, 'export const VAL = \'slot-v2\'\n', 2)
    await ctx.hmr.probeDiskChanges()
    const recV2 = ctx.kernel.getPendingChanges().find(c => c.target === 'slot-tamper')!

    // Tamper leaf to v3 without re-probing
    writeText(leafFile, 'export const VAL = \'slot-v3-tampered\'\n', 4)
    let rejection: unknown
    try {
      await ctx.hmr.applyPending([recV2.id])
    } catch (err) {
      rejection = err
    }
    expect(rejection).toBeInstanceOf(HmrReloadRejectedError)
    expect((rejection as HmrReloadRejectedError).rejections[0]?.reason).toBe('content-digest-mismatch')
    // Active generation MUST still be #1 (nothing staged or swapped)
    expect(slot.activeGenerationId).toBe(1)
    expect(await slot.withLease(impl => impl.read())).toBe('slot-v1')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)
  })

  it('rejects same-path tampering on a shell-reboot-233 external file before writing checkpoint or exiting', async () => {
    const { dir, ctx, markReady } = await createIsolatedProfileHarness()
    const checkpointPath = join(dir, 'checkpoint-233.json')
    const bootFile = join(dir, 'dsh-app-boot.mjs')
    writeText(bootFile, 'export const boot = 1\n')
    const bootUrl = pathToFileURL(bootFile).href

    const externals = Reflect.get(ctx.hmr, 'externals') as Set<string>
    externals.add(bootUrl)
    markReady()

    writeText(bootFile, 'export const boot = 2\n', 2)
    await ctx.hmr.probeDiskChanges()
    const plan = ctx.kernel.getPendingPlan()!
    expect(plan.mode).toBe('shell-reboot-233')

    // Tamper bootFile to v3 without re-probing
    writeText(bootFile, 'export const boot = 3 // tampered\n', 4)
    let exited = false
    await expect(ctx.hmr.applyPending(plan.planId, {
      checkpointPath,
      onExit: (_code: number, _cp: ShellRebootCheckpoint) => { exited = true },
    })).rejects.toThrow(HmrReloadRejectedError)
    expect(exited).toBe(false)
    expect(() => readFileSync(checkpointPath, 'utf8')).toThrow()
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)
  })

  it('rejects approving A alone when A and B share a module or plugin runtime, leaving both pending', async () => {
    const { profileDir, ctx, state, markReady } = await createIsolatedProfileHarness()

    const sharedRoot = join(profileDir, 'node_modules', '@test', 'shared-runtime')
    const sharedFile = join(sharedRoot, 'index.mjs')
    writeText(join(sharedRoot, 'package.json'), JSON.stringify({
      name: '@test/shared-runtime',
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
    }))
    writeText(sharedFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.sharedA += \'1\'; s.sharedB += \'1\' }\n')

    await ctx.loader.create({ ...{ id: 'runtime-a', name: pathToFileURL(sharedFile).href } })
    await ctx.loader.create({ ...{ id: 'runtime-b', name: pathToFileURL(sharedFile).href } })
    await ctx.loader.await()
    markReady()

    writeText(sharedFile, 'export function apply(ctx) { const s = ctx.get(\'stage1State\'); s.sharedA += \'2\'; s.sharedB += \'2\' }\n', 2)
    await ctx.hmr.probeDiskChanges()
    const pending = ctx.kernel.getPendingChanges()
    const recA = pending.find(c => c.target === 'runtime-a')!
    const recB = pending.find(c => c.target === 'runtime-b')!
    expect(recA).toBeDefined()
    expect(recB).toBeDefined()

    await expect(ctx.hmr.applyPending([recA.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(state.sharedA).toBe('11')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(2)

    // Approving both together succeeds cleanly
    const res = await ctx.hmr.applyPending([recA.id, recB.id])
    expect(res.status).toBe('applied')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })
})
