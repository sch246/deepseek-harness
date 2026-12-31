/**
 * Penetrating Slice 0 tests: real Node ESM `file:` plugins installed under `<profile>/node_modules/`
 * with multi-file dependency chains (`index -> composition -> helper -> leaf`), real `probeDiskChanges()`
 * + `applyPending()`, and fail-closed rejection semantics.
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

async function createRealProfileHarness() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-hmr-file-plugin-')))
  const home = join(dir, 'home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeText(join(profileDir, 'package.json'), JSON.stringify({
    name: 'test-web-profile',
    private: true,
    type: 'module',
    dsh: { profile: { bundles: [] } },
  }))
  writeText(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeText(join(home, 'cordis.patch.yml'), '[]\n')

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(profileDir).href + '/'

  let readyCallback: (() => void) | undefined
  ctx.provide('profileContext', {
    name: 'web',
    dir: profileDir,
    home,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    startedBundles: [],
  } as any)
  ctx.provide('appReady', {
    onReady(cb: () => void) {
      readyCallback = cb
      return () => {}
    },
  } as any)

  const state: {
    version: string
    reexportVersion: string
    otherInits: number
    sharedA: string
    sharedB: string
    dynValue: string
  } = {
    version: '',
    reexportVersion: '',
    otherInits: 0,
    sharedA: '',
    sharedB: '',
    dynValue: '',
  }
  ctx.provide('probeState', state as any)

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
    state,
    markReady() {
      readyCallback?.()
    },
  }
}

describe('Slice 0: real file: plugin HMR ownership & fail-closed executor', () => {
  it('reloads a file: plugin inside profile node_modules when only its leaf module changes (entry unchanged), supports consecutive rebuilds, and leaves sibling plugins untouched', async () => {
    const { profileDir, ctx, state, markReady } = await createRealProfileHarness()

    const pluginRoot = join(profileDir, 'node_modules', '@test', 'file-plugin')
    writeText(join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@test/file-plugin',
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
    }))
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'v1\'\n')
    writeText(join(pluginRoot, 'helper.mjs'), 'import { LEAF } from \'./leaf.mjs\'\nexport function readLeaf() { return \'helper:\' + LEAF }\n')
    writeText(join(pluginRoot, 'composition.mjs'), 'import { readLeaf } from \'./helper.mjs\'\nexport default { name: \'file-plugin\', apply(ctx) { ctx.get(\'probeState\').version = readLeaf() } }\n')
    // Pure re-export entry whose content NEVER changes across leaf rebuilds
    writeText(join(pluginRoot, 'index.mjs'), 'export { default } from \'./composition.mjs\'\n')

    const otherRoot = join(profileDir, 'node_modules', '@test', 'other-plugin')
    writeText(join(otherRoot, 'package.json'), JSON.stringify({
      name: '@test/other-plugin',
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
    }))
    writeText(join(otherRoot, 'index.mjs'), 'export function apply(ctx) { ctx.get(\'probeState\').otherInits += 1 }\n')

    await ctx.loader.create({ id: 'file-plugin-entry', name: pathToFileURL(join(pluginRoot, 'index.mjs')).href })
    await ctx.loader.create({ id: 'other-plugin-entry', name: pathToFileURL(join(otherRoot, 'index.mjs')).href })
    await ctx.loader.await()
    markReady()

    expect(state.version).toBe('helper:v1')
    expect(state.otherInits).toBe(1)

    // 1. Modify ONLY leaf.mjs (index.mjs stays byte-for-byte identical)
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'v2\'\n', 2)
    const probe1 = await ctx.hmr.probeDiskChanges()
    expect(probe1.recordedTargets).toEqual(['file-plugin-entry'])
    const change1 = ctx.kernel.getPendingChanges().find(c => c.target === 'file-plugin-entry')!
    expect(change1).toBeDefined()

    const res1 = await ctx.hmr.applyPending([change1.id])
    expect(res1.status).toBe('applied')
    expect(state.version).toBe('helper:v2')
    expect(state.otherInits).toBe(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)

    // 2. Consecutive rebuild on leaf.mjs -> v3
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'v3\'\n', 4)
    const probe2 = await ctx.hmr.probeDiskChanges()
    expect(probe2.recordedTargets).toEqual(['file-plugin-entry'])
    const change2 = ctx.kernel.getPendingChanges().find(c => c.target === 'file-plugin-entry')!
    const res2 = await ctx.hmr.applyPending([change2.id])
    expect(res2.status).toBe('applied')
    expect(state.version).toBe('helper:v3')
    expect(state.otherInits).toBe(1)

    // 3. Candidate failure preserves old running plugin and retains pending for retry
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = (() => { throw new Error(\'leaf-v4-boom\') })()\n', 6)
    await ctx.hmr.probeDiskChanges()
    const change3 = ctx.kernel.getPendingChanges().find(c => c.target === 'file-plugin-entry')!
    await expect(ctx.hmr.applyPending([change3.id])).rejects.toThrow('leaf-v4-boom')
    expect(state.version).toBe('helper:v3')
    expect(ctx.kernel.getPendingChanges().map(c => c.target)).toEqual(['file-plugin-entry'])

    // 4. Fix leaf.mjs -> v4 and retry the pending entry
    writeText(join(pluginRoot, 'leaf.mjs'), 'export const LEAF = \'v4-fixed\'\n', 8)
    await expect(ctx.hmr.applyPending([change3.id])).rejects.toThrow('content-digest-mismatch')
    expect(state.version).toBe('helper:v3')
    await ctx.hmr.probeDiskChanges()
    const repaired = ctx.kernel.getPendingChanges().find(c => c.target === 'file-plugin-entry')!
    expect(repaired.id).not.toBe(change3.id)
    const res4 = await ctx.hmr.applyPending([repaired.id])
    expect(res4.status).toBe('applied')
    expect(state.version).toBe('helper:v4-fixed')
    expect(state.otherInits).toBe(1)
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })

  it('fails closed when a dynamically imported module has no static owner in moduleGraph and keeps pending intact', async () => {
    const { profileDir, ctx, state, markReady } = await createRealProfileHarness()

    const pluginRoot = join(profileDir, 'node_modules', '@test', 'dyn-plugin')
    writeText(join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@test/dyn-plugin',
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
    }))
    writeText(join(pluginRoot, 'dyn-leaf.mjs'), 'export const DYN = \'dyn-v1\'\n')
    writeText(join(pluginRoot, 'index.mjs'), `
      export async function apply(ctx) {
        const mod = await import('./dyn-leaf.mjs')
        ctx.get('probeState').dynValue = mod.DYN
      }
    `)

    await ctx.loader.create({ id: 'dyn-plugin-entry', name: pathToFileURL(join(pluginRoot, 'index.mjs')).href })
    await ctx.loader.await()
    markReady()
    expect(state.dynValue).toBe('dyn-v1')

    // Modify the dynamically imported file (not statically linked in moduleGraph)
    writeText(join(pluginRoot, 'dyn-leaf.mjs'), 'export const DYN = \'dyn-v2\'\n', 2)
    const probe = await ctx.hmr.probeDiskChanges()
    expect(probe.staleUrls.length).toBeGreaterThan(0)
    const pendingBefore = ctx.kernel.getPendingChanges()
    expect(pendingBefore).toHaveLength(1)

    // Explicit apply MUST fail closed (NOT green-applied no-op!) and MUST keep pending intact
    await expect(ctx.hmr.applyPending([pendingBefore[0]!.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(state.dynValue).toBe('dyn-v1')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(1)
  })

  it('fails closed when a shared module affects two plugins and only one is selected, then succeeds when both are selected', async () => {
    const { profileDir, ctx, state, markReady } = await createRealProfileHarness()

    const sharedRoot = join(profileDir, 'node_modules', '@test', 'shared-mod')
    writeText(join(sharedRoot, 'package.json'), JSON.stringify({
      name: '@test/shared-mod',
      version: '1.0.0',
      type: 'module',
      exports: './shared.mjs',
    }))
    const sharedFile = join(sharedRoot, 'shared.mjs')
    writeText(sharedFile, 'export const SHARED = \'s1\'\n')

    const rootA = join(profileDir, 'node_modules', '@test', 'plugin-a')
    writeText(join(rootA, 'package.json'), JSON.stringify({ name: '@test/plugin-a', version: '1.0.0', type: 'module', exports: './index.mjs' }))
    writeText(join(rootA, 'index.mjs'), 'import { SHARED } from \'../shared-mod/shared.mjs\'\nexport function apply(ctx) { ctx.get(\'probeState\').sharedA = \'A:\' + SHARED }\n')

    const rootB = join(profileDir, 'node_modules', '@test', 'plugin-b')
    writeText(join(rootB, 'package.json'), JSON.stringify({ name: '@test/plugin-b', version: '1.0.0', type: 'module', exports: './index.mjs' }))
    writeText(join(rootB, 'index.mjs'), 'import { SHARED } from \'../shared-mod/shared.mjs\'\nexport function apply(ctx) { ctx.get(\'probeState\').sharedB = \'B:\' + SHARED }\n')

    await ctx.loader.create({ id: 'entry-a', name: pathToFileURL(join(rootA, 'index.mjs')).href })
    await ctx.loader.create({ id: 'entry-b', name: pathToFileURL(join(rootB, 'index.mjs')).href })
    await ctx.loader.await()
    markReady()

    expect(state.sharedA).toBe('A:s1')
    expect(state.sharedB).toBe('B:s1')

    writeText(sharedFile, 'export const SHARED = \'s2\'\n', 2)
    const probe = await ctx.hmr.probeDiskChanges()
    expect(probe.recordedTargets.sort()).toEqual(['entry-a', 'entry-b'])

    const recA = ctx.kernel.getPendingChanges().find(c => c.target === 'entry-a')!
    const recB = ctx.kernel.getPendingChanges().find(c => c.target === 'entry-b')!

    // Selecting ONLY entry-a MUST fail closed because shared.mjs is also owned by unselected entry-b
    await expect(ctx.hmr.applyPending([recA.id])).rejects.toThrow(HmrReloadRejectedError)
    expect(state.sharedA).toBe('A:s1')
    expect(state.sharedB).toBe('B:s1')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(2)

    // Selecting BOTH entry-a and entry-b succeeds cleanly
    const res = await ctx.hmr.applyPending([recA.id, recB.id])
    expect(res.status).toBe('applied')
    expect(state.sharedA).toBe('A:s2')
    expect(state.sharedB).toBe('B:s2')
    expect(ctx.kernel.getPendingChanges()).toHaveLength(0)
  })
})
