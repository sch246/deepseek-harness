/** Profile configuration watches and explicit reconciliation under confirmBeforeApply. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { boot, initProfile, PROFILE_PATCH_FILENAME, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { FSWatcher } from 'chokidar'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../src/index.ts'

const WORKTREE_ROOT = resolve(import.meta.dirname, '../../../..')
const IN_TREE_TEMP_ROOT = join(WORKTREE_ROOT, '.tmp-hmr-profile-tests')

const watchers = vi.hoisted(() => [] as FSWatcher[])
vi.mock('chokidar', async (original) => {
  const native = await original<typeof import('chokidar')>()
  return {
    ...native,
    watch: () => {
      const watcher = new native.FSWatcher()
      watchers.push(watcher)
      queueMicrotask(() => watcher.emit('ready'))
      return watcher
    },
  }
})

afterAll(() => {
  if (existsSync(IN_TREE_TEMP_ROOT) && readdirSync(IN_TREE_TEMP_ROOT).length === 0) {
    rmSync(IN_TREE_TEMP_ROOT, { recursive: true, force: true })
  }
})

function writeFile(path: string, source: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, source)
}

function writeAddon(dir: string, version: string): void {
  const root = join(dir, 'node_modules', 'addon')
  writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'addon',
    version,
    type: 'module',
    exports: './index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFile(join(root, 'index.mjs'), `import { value } from 'shared-lib'
export const name = 'addon-${version}'
export function apply(ctx) {
  ctx.get('reloadTrace').push('start:addon:${version}:' + value)
  ctx.effect(() => () => { ctx.get('reloadTrace').push('stop:addon:${version}') })
}
`)
  writeFile(join(root, 'cordis.patch.yml'), '- insert:\n    - id: addon\n      name: addon\n')
}

function writeShared(dir: string, value: number): void {
  const root = join(dir, 'node_modules', 'shared-lib')
  writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'shared-lib',
    version: `${String(value)}.0.0`,
    type: 'module',
    exports: './index.mjs',
  }))
  writeFile(join(root, 'index.mjs'), `export const value = ${String(value)}\n`)
}

function writeOther(dir: string): void {
  const root = join(dir, 'node_modules', 'other')
  writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'other',
    version: '1.0.0',
    type: 'module',
    exports: './index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFile(join(root, 'index.mjs'), `export function apply(ctx) {
  ctx.get('reloadTrace').push('start:other')
  ctx.effect(() => () => { ctx.get('reloadTrace').push('stop:other') })
}
`)
  writeFile(join(root, 'cordis.patch.yml'), '- insert:\n    - id: other\n      name: other\n')
}

function writeLinked(home: string, dir: string, version: number): string {
  const target = join(home, 'work', 'linked')
  writeFile(join(target, 'package.json'), JSON.stringify({
    name: '@local/linked',
    version: `${String(version)}.0.0`,
    type: 'module',
    exports: './index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFile(join(target, 'index.mjs'), `export function apply(ctx) {
  ctx.get('reloadTrace').push('start:linked:${String(version)}')
  ctx.effect(() => () => { ctx.get('reloadTrace').push('stop:linked:${String(version)}') })
}
`)
  writeFile(join(target, 'cordis.patch.yml'), '- insert:\n    - id: linked\n      name: "@local/linked"\n')
  const link = join(dir, 'node_modules', '@local', 'linked')
  mkdirSync(dirname(link), { recursive: true })
  if (lstatSync(link, { throwIfNoEntry: false }) !== undefined) unlinkSync(link)
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  return target
}

function ageFiles(dir: string): void {
  const past = new Date(Date.now() - 3_600_000)
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) utimesSync(join(entry.parentPath, entry.name), past, past)
  }
}

function patchRows(confirmBeforeApply: boolean, probeValue: string) {
  return [{
    insert: [
      { id: 'timer', name: 'cordis:timer' },
      { id: 'hmr', name: 'cordis:hmr', config: { root: [], confirmBeforeApply } },
      { id: 'probe', name: 'cordis:probe', config: { value: probeValue } },
    ],
  }]
}

async function createProfileFixture(options: {
  confirmBeforeApply: boolean
  bundles?: string[]
}) {
  mkdirSync(IN_TREE_TEMP_ROOT, { recursive: true })
  const home = realpathSync(mkdtempSync(join(IN_TREE_TEMP_ROOT, 'home-')))
  const dir = join(home, 'profiles', 'test')
  const bundles = options.bundles ?? ['addon', 'other']
  initProfile(dir, bundles)
  writeFile(join(dir, 'cordis.yml'), '[]\n')
  writeShared(dir, 1)
  writeAddon(dir, '1')
  writeOther(dir)
  const linkedDir = writeLinked(home, dir, 1)
  ageFiles(home)

  const profile: ProfileContext = {
    name: 'test',
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    home,
    cwd: home,
    installAnchor: join(home, 'package.json'),
    startedBundles: bundles,
    overlays: [],
    telemetryDisabledEnv: undefined,
  }
  writeFile(profile.patchPath, JSON.stringify(patchRows(options.confirmBeforeApply, 'initial')))

  const trace: string[] = []
  let commit: (() => void) | undefined
  const firstWatcher = watchers.length
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (host) => {
    host.provide('profileContext', profile)
    host.provide('reloadTrace', trace)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins.probe = {
      apply(c: typeof host, config: { value: string }) {
        c.provide('profileProbe', config.value)
      },
    }
  })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  await ctx.loader.await()
  commit?.()
  await ctx.hmr.runExclusive(async () => {})

  const configWatches = watchers.slice(firstWatcher, firstWatcher + 3)
  const emit = (index: 0 | 1 | 2, event: 'add' | 'change' | 'unlink', filename: string) => {
    configWatches[index]!.emit(event, filename)
  }
  const drain = () => ctx.hmr.runExclusive(async () => {})
  const reconcile = () => ctx.hmr.runExclusive(() => ctx.hmr.reconcileProfile())
  const include = () => [...ctx.loader.entries()].find(entry => entry.id === 'include')!
  const setBundles = (nextBundles: string[], dependencies?: Record<string, string>) => {
    const manifestPath = join(dir, 'package.json')
    const manifest = readProfileManifest('test', dir)
    if (dependencies !== undefined) manifest.dependencies = dependencies
    manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: nextBundles } }
    writeFile(manifestPath, JSON.stringify(manifest))
    return manifestPath
  }

  return {
    ctx,
    home,
    dir,
    linkedDir,
    profile,
    trace,
    emit,
    drain,
    reconcile,
    include,
    setBundles,
  }
}

describe('confirmBeforeApply=true profile lifecycle', () => {
  it('does not auto-recompose when the profile cordis.patch.yml changes', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: [] })
    const reconcileSpy = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
    const updateSpy = vi.spyOn(f.include(), 'update')
    onTestFinished(() => {
      reconcileSpy.mockRestore()
      updateSpy.mockRestore()
    })

    writeFile(f.profile.patchPath, JSON.stringify(patchRows(true, 'edited')))
    f.emit(0, 'change', f.profile.patchPath)
    await f.drain()

    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect(f.ctx.get('profileProbe')).toBe('initial')
  })

  it('does not auto-recompose when the home cordis.patch.yml is added, edited, or removed', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: [] })
    const reconcileSpy = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
    const updateSpy = vi.spyOn(f.include(), 'update')
    onTestFinished(() => {
      reconcileSpy.mockRestore()
      updateSpy.mockRestore()
    })

    const homePatch = join(f.home, PROFILE_PATCH_FILENAME)
    writeFile(homePatch, '- id: probe\n  config: { value: home-added }\n')
    f.emit(1, 'add', homePatch)
    await f.drain()

    writeFile(homePatch, '- id: probe\n  config: { value: home-edited }\n')
    f.emit(1, 'change', homePatch)
    await f.drain()

    unlinkSync(homePatch)
    f.emit(1, 'unlink', homePatch)
    await f.drain()

    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect(f.ctx.get('profileProbe')).toBe('initial')
  })

  it('does not auto-recompose when profile package.json changes dsh.profile.bundles', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: ['addon'] })
    const reconcileSpy = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
    const updateSpy = vi.spyOn(f.include(), 'update')
    onTestFinished(() => {
      reconcileSpy.mockRestore()
      updateSpy.mockRestore()
    })

    const manifestPath = f.setBundles(['addon', 'other'])
    f.emit(2, 'change', manifestPath)
    await f.drain()

    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect([...f.ctx.loader.entries()].some(entry => entry.id === 'include:other')).toBe(false)
  })

  it('ignores dependency-only edits to profile package.json', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: ['addon'] })
    const reconcileSpy = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
    const updateSpy = vi.spyOn(f.include(), 'update')
    onTestFinished(() => {
      reconcileSpy.mockRestore()
      updateSpy.mockRestore()
    })

    const manifestPath = join(f.dir, 'package.json')
    const manifest = readProfileManifest('test', f.dir)
    manifest.dependencies = { unrelated: '1.0.0' }
    writeFile(manifestPath, JSON.stringify(manifest))
    f.emit(2, 'change', manifestPath)
    await f.drain()

    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('defers explicit patch reconciliation without sweeping unrelated stale modules and preserves drift', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: ['addon', '@local/linked'] })
    expect(f.trace.toSorted()).toEqual(['start:addon:1:1', 'start:linked:1'])
    f.trace.length = 0

    const addonUrl = pathToFileURL(join(f.dir, 'node_modules', 'addon', 'index.mjs')).href
    const sharedUrl = pathToFileURL(join(f.dir, 'node_modules', 'shared-lib', 'index.mjs')).href
    const linkedUrl = pathToFileURL(join(f.linkedDir, 'index.mjs')).href

    // Mutate unrelated plugin, shared dependency, and linked package on disk, plus profile patch.
    writeShared(f.dir, 2)
    writeAddon(f.dir, '2')
    writeLinked(f.home, f.dir, 2)
    writeFile(f.profile.patchPath, JSON.stringify(patchRows(true, 'edited')))

    expect(await f.reconcile()).toEqual({ warnings: [], pending: [], restartReason: 'no-hmr' })
    expect(f.ctx.get('profileProbe')).toBe('initial')
    expect(f.trace).toEqual([])

    // Disk probe baseline must preserve the drift instead of swallowing it.
    const probe = await f.ctx.hmr.probeDiskChanges()
    expect(probe.staleUrls).toContain(addonUrl)
    expect(probe.staleUrls).toContain(sharedUrl)
    expect(probe.staleUrls).toContain(linkedUrl)

    // A second explicit reconcileProfile still must not sweep the drifted modules.
    const second = await f.reconcile()
    expect(f.trace).toEqual([])
    expect(second.restartReason).toBe('no-hmr')
  })

  it('defers a newly selected bundle on explicit reconcileProfile without sweeping an unrelated stale bundle', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: true, bundles: ['addon'] })
    expect(f.trace).toEqual(['start:addon:1:1'])
    f.trace.length = 0

    const addonUrl = pathToFileURL(join(f.dir, 'node_modules', 'addon', 'index.mjs')).href
    writeAddon(f.dir, '2')
    f.setBundles(['addon', 'other'])

    const result = await f.reconcile()
    expect(f.trace).toEqual([])
    expect(result.restartReason).toBe('no-hmr')
    expect((await f.ctx.hmr.probeDiskChanges()).staleUrls).toContain(addonUrl)
  })
})

describe('confirmBeforeApply=false legacy development mode', () => {
  it('auto-recomposes profile patch, home patch, and bundle manifest edits immediately', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: false, bundles: ['addon'] })
    expect(f.ctx.get('profileProbe')).toBe('initial')

    writeFile(f.profile.patchPath, JSON.stringify(patchRows(false, 'edited')))
    f.emit(0, 'change', f.profile.patchPath)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('edited')

    const homePatch = join(f.home, PROFILE_PATCH_FILENAME)
    writeFile(homePatch, '- id: probe\n  config: { value: home }\n')
    f.emit(1, 'add', homePatch)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('home')

    unlinkSync(homePatch)
    f.emit(1, 'unlink', homePatch)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('edited')

    const manifestPath = f.setBundles(['addon', 'other'])
    f.emit(2, 'change', manifestPath)
    await f.drain()
    expect([...f.ctx.loader.entries()].some(entry => entry.id === 'include:other')).toBe(true)
  })

  it('replaces stale modules during explicit reconcileProfile and clears pending drift', async () => {
    const f = await createProfileFixture({ confirmBeforeApply: false, bundles: ['addon'] })
    f.trace.length = 0

    writeShared(f.dir, 2)
    writeAddon(f.dir, '2')

    const result = await f.reconcile()
    expect(result).toEqual({ warnings: [], pending: [] })
    expect(f.trace).toEqual(['stop:addon:1', 'start:addon:2:2'])
    expect(readFileSync(join(f.dir, 'node_modules', 'addon', 'index.mjs'), 'utf8')).toContain('addon-2')
  })
})
