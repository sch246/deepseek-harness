/**
 * Read-only Profile & Bundle Resolver for DeepSeek Harness.
 *
 * Expands `dsh.profile.bundles`, each bundle's `dsh.bundle.patch` (including
 * nested agent preset `config.plugins`), the profile's own `cordis.yml` /
 * `cordis.patch.yml`, shell/boot foundation packages, and transitive
 * `dsh.client.inject` browser modules.
 *
 * Strictly read-only: NEVER writes to any profile, engine, or live instance.
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_ENGINE_ROOT,
  DEFAULT_PROFILE_PATH,
  EVIDENCE_SOURCES,
  compareText,
  resolveShellRebootReason,
  uniqueSorted,
} from './constants.js'
import { isJsExprMarker, readCordisYamlFile } from './yaml.js'

/**
 * Split a package specifier (which may include a subpath export) into
 * `{ packageName, subpath }`.
 */
export function splitPackageSpecifier(spec) {
  const raw = String(spec || '').trim()
  if (!raw) return { packageName: '', subpath: '.' }
  if (raw.startsWith('@')) {
    const parts = raw.split('/')
    if (parts.length <= 2) {
      return { packageName: raw, subpath: '.' }
    }
    return {
      packageName: `${parts[0]}/${parts[1]}`,
      subpath: `./${parts.slice(2).join('/')}`,
    }
  }
  const idx = raw.indexOf('/')
  if (idx === -1) return { packageName: raw, subpath: '.' }
  return {
    packageName: raw.slice(0, idx),
    subpath: `./${raw.slice(idx + 1)}`,
  }
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/**
 * Index workspace packages inside the DSH engine checkout (`packages/`, `apps/`, `vendor/`).
 */
export function indexEnginePackages(engineRoot = DEFAULT_ENGINE_ROOT) {
  const root = path.resolve(engineRoot)
  const index = new Map()

  function walk(dir, depth) {
    if (depth > 4 || !fs.existsSync(dir)) return
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      const pkg = safeReadJson(pkgPath)
      if (pkg && typeof pkg.name === 'string' && pkg.name.trim()) {
        const relDir = path.relative(root, dir).replace(/\\/g, '/')
        // Canonical preference: shorter path or first discovered deterministically
        if (!index.has(pkg.name)) {
          index.set(pkg.name, {
            packageName: pkg.name,
            dir: path.resolve(dir),
            sourceDir: path.resolve(dir),
            relDir,
            pkg,
            origin: 'engine-workspace',
          })
        }
      }
    }

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => compareText(a.name, b.name))
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      if (
        ent.name === 'node_modules' ||
        ent.name === 'dist' ||
        ent.name === 'lib' ||
        ent.name === 'tests' ||
        ent.name === 'test' ||
        ent.name.startsWith('.')
      ) {
        continue
      }
      walk(path.join(dir, ent.name), depth + 1)
    }
  }

  for (const sub of ['packages', 'apps', 'vendor']) {
    walk(path.join(root, sub), 0)
  }

  return index
}

/**
 * Index packages installed in or linked/filed from a profile directory.
 */
function indexProfilePackages(profileDir, profilePkg) {
  const index = new Map()
  const deps = {
    ...(profilePkg?.dependencies || {}),
    ...(profilePkg?.optionalDependencies || {}),
  }

  // 1. Inspect explicit `link:` and `file:` dependencies first so `file:` packages
  // (like `@zaimokuza/dsh-acp-adapter`) retain their local `src/` checkout path
  // alongside the installed `node_modules` artifact directory.
  for (const depName of Object.keys(deps).sort(compareText)) {
    const spec = String(deps[depName] || '')
    let localDir = null
    let depKind = 'registry'
    if (spec.startsWith('link:')) {
      localDir = path.resolve(profileDir, spec.slice('link:'.length))
      depKind = 'link'
    } else if (spec.startsWith('file:')) {
      localDir = path.resolve(profileDir, spec.slice('file:'.length))
      depKind = 'file'
    }

    const nmDir = path.join(profileDir, 'node_modules', ...depName.split('/'))
    const installedDir = fs.existsSync(path.join(nmDir, 'package.json'))
      ? safeRealpath(nmDir)
      : null

    const preferredDir =
      localDir && fs.existsSync(path.join(localDir, 'package.json'))
        ? safeRealpath(localDir)
        : installedDir

    if (!preferredDir) continue
    const pkg = safeReadJson(path.join(preferredDir, 'package.json'))
    if (!pkg) continue

    index.set(depName, {
      packageName: depName,
      dir: installedDir || preferredDir,
      sourceDir: preferredDir,
      relDir: preferredDir,
      pkg,
      origin: depKind === 'link' ? 'profile-link' : depKind === 'file' ? 'profile-file' : 'profile-npm',
      depSpec: spec,
    })
  }

  // 2. Scan direct `profileDir/node_modules` entries for any additional packages
  const nmRoot = path.join(profileDir, 'node_modules')
  if (fs.existsSync(nmRoot)) {
    let topEntries = []
    try {
      topEntries = fs.readdirSync(nmRoot, { withFileTypes: true })
    } catch {
      topEntries = []
    }
    topEntries.sort((a, b) => compareText(a.name, b.name))
    for (const ent of topEntries) {
      if (ent.name.startsWith('.')) continue
      if (ent.name.startsWith('@')) {
        const scopeDir = path.join(nmRoot, ent.name)
        let scoped = []
        try {
          scoped = fs.readdirSync(scopeDir, { withFileTypes: true })
        } catch {
          scoped = []
        }
        scoped.sort((a, b) => compareText(a.name, b.name))
        for (const sub of scoped) {
          const pkgName = `${ent.name}/${sub.name}`
          if (index.has(pkgName)) continue
          const full = path.join(scopeDir, sub.name)
          const pkgPath = path.join(full, 'package.json')
          if (!fs.existsSync(pkgPath)) continue
          const pkg = safeReadJson(pkgPath)
          if (!pkg) continue
          const real = safeRealpath(full)
          index.set(pkgName, {
            packageName: pkgName,
            dir: real,
            sourceDir: real,
            relDir: real,
            pkg,
            origin: 'profile-npm',
          })
        }
      } else {
        const pkgName = ent.name
        if (index.has(pkgName)) continue
        const full = path.join(nmRoot, ent.name)
        const pkgPath = path.join(full, 'package.json')
        if (!fs.existsSync(pkgPath)) continue
        const pkg = safeReadJson(pkgPath)
        if (!pkg) continue
        const real = safeRealpath(full)
        index.set(pkgName, {
          packageName: pkgName,
          dir: real,
          sourceDir: real,
          relDir: real,
          pkg,
          origin: 'profile-npm',
        })
      }
    }
  }

  return index
}

/**
 * Pure heuristic hint for common Cordis `!!js` `disabled` expressions without
 * evaluating arbitrary code. Always accompanied by a blindSpot entry so callers
 * know the exact expression was dynamic.
 */
function inferStaticDisabledHint(exprSource, profileName = 'web') {
  const src = String(exprSource || '').replace(/\s+/g, ' ').trim()
  const platform = process.platform
  if (src === "process.platform === 'win32'" || src === 'process.platform === "win32"') {
    return platform === 'win32'
  }
  if (src === "process.platform !== 'win32'" || src === 'process.platform !== "win32"') {
    return platform !== 'win32'
  }
  if (src === "!ctx.get('profileContext')" || src === '!ctx.get("profileContext")') {
    return false
  }
  if (
    src.includes("ctx.get('profileContext')?.name !== 'desktop'") ||
    src.includes('ctx.get("profileContext")?.name !== "desktop"')
  ) {
    return profileName !== 'desktop'
  }
  return null
}

function normalizeInjectList(rawInject) {
  if (!rawInject) return []
  if (Array.isArray(rawInject)) {
    return uniqueSorted(rawInject.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))
  }
  if (typeof rawInject === 'object') {
    const out = []
    if (Array.isArray(rawInject.required)) {
      for (const item of rawInject.required) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim())
      }
    }
    return uniqueSorted(out)
  }
  return []
}

function normalizeDisabled(rawDisabled, profileName, blindSpots, contextMeta) {
  if (rawDisabled === undefined) return { kind: 'unchanged' }
  if (typeof rawDisabled === 'boolean') {
    return { kind: 'static', disabled: rawDisabled, expression: null, hint: rawDisabled }
  }
  if (isJsExprMarker(rawDisabled)) {
    const hint = inferStaticDisabledHint(rawDisabled.source, profileName)
    blindSpots.push({
      kind: 'dynamic-disabled-expression',
      subject: contextMeta.entryId,
      packageName: contextMeta.packageName || null,
      file: contextMeta.sourceFile,
      expression: rawDisabled.source,
      staticHint: hint,
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
      message: `Entry "${contextMeta.entryId}" uses dynamic !!js disabled expression (${rawDisabled.source})`,
    })
    return { kind: 'dynamic', disabled: hint === true, expression: rawDisabled.source, hint }
  }
  return { kind: 'static', disabled: Boolean(rawDisabled), expression: null, hint: Boolean(rawDisabled) }
}

/**
 * Apply one Cordis patch document (or raw entry list) into `entriesById`.
 */
function applyPatchOperations(doc, { entriesById, sourceLabel, sourceFile, profileName, blindSpots }) {
  if (!doc) return
  const ops = Array.isArray(doc) ? doc : [doc]

  const upsertRow = (rawRow, isInsert) => {
    if (!rawRow || typeof rawRow !== 'object') return
    const id = typeof rawRow.id === 'string' ? rawRow.id.trim() : ''
    if (!id) return

    const existing = entriesById.get(id)
    const spec = typeof rawRow.name === 'string' ? rawRow.name.trim() : existing?.name || ''
    const { packageName, subpath } = splitPackageSpecifier(spec)

    const disabledNorm = normalizeDisabled(rawRow.disabled, profileName, blindSpots, {
      entryId: id,
      packageName,
      sourceFile,
    })

    const nextDisabled =
      disabledNorm.kind === 'unchanged' ? (existing?.disabled ?? false) : disabledNorm.disabled
    const nextDisabledExpr =
      disabledNorm.kind === 'unchanged'
        ? (existing?.disabledExpression ?? null)
        : disabledNorm.expression
    const nextDisabledKind =
      disabledNorm.kind === 'unchanged' ? (existing?.disabledKind ?? 'static') : disabledNorm.kind

    const nextInject =
      rawRow.inject !== undefined
        ? normalizeInjectList(rawRow.inject)
        : (existing?.yamlInject ?? [])

    const nextConfig =
      rawRow.config !== undefined ? rawRow.config : existing?.config

    const record = {
      id,
      name: spec,
      packageName,
      subpath,
      disabled: nextDisabled,
      disabledKind: nextDisabledKind,
      disabledExpression: nextDisabledExpr,
      yamlInject: nextInject,
      config: nextConfig,
      sourceBundle: existing?.sourceBundle || sourceLabel,
      lastModifiedBy: sourceLabel,
      sourceFiles: uniqueSorted([...(existing?.sourceFiles || []), sourceFile]),
      presetId: existing?.presetId || null,
      inserted: existing?.inserted || isInsert,
    }
    entriesById.set(id, record)
  }

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue
    if (op.insert !== undefined) {
      const rows = Array.isArray(op.insert) ? op.insert : [op.insert]
      for (const row of rows) upsertRow(row, true)
      continue
    }
    if (typeof op.remove === 'string') {
      entriesById.delete(op.remove)
      continue
    }
    if (typeof op.delete === 'string') {
      entriesById.delete(op.delete)
      continue
    }
    if (typeof op.id === 'string') {
      upsertRow(op, false)
    }
  }
}

/**
 * Extract nested `config.plugins` from agent preset rows (`@deepseek-ai/dsh-agent-preset`).
 */
function extractPresetNestedEntries(entriesById, profileName, blindSpots) {
  const nested = []
  for (const entry of entriesById.values()) {
    const plugins = entry.config?.plugins
    if (!Array.isArray(plugins)) continue
    const presetId = String(entry.config?.id || entry.id)
    for (const raw of plugins) {
      if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') continue
      const rowId = `${presetId}::${raw.id || raw.name}`
      const { packageName, subpath } = splitPackageSpecifier(raw.name)
      const disabledNorm = normalizeDisabled(raw.disabled, profileName, blindSpots, {
        entryId: rowId,
        packageName,
        sourceFile: entry.sourceFiles[entry.sourceFiles.length - 1] || entry.sourceBundle,
      })
      nested.push({
        id: rowId,
        rawId: raw.id || raw.name,
        name: raw.name.trim(),
        packageName,
        subpath,
        disabled: disabledNorm.kind === 'unchanged' ? false : disabledNorm.disabled,
        disabledKind: disabledNorm.kind === 'unchanged' ? 'static' : disabledNorm.kind,
        disabledExpression: disabledNorm.kind === 'unchanged' ? null : disabledNorm.expression,
        yamlInject: normalizeInjectList(raw.inject),
        sourceBundle: entry.sourceBundle,
        lastModifiedBy: entry.lastModifiedBy,
        sourceFiles: entry.sourceFiles,
        presetId,
        inserted: true,
      })
    }
  }
  return nested
}

/**
 * Resolve the complete active package topology for a DSH profile.
 */
export function resolveProfileTopology({
  profilePath = DEFAULT_PROFILE_PATH,
  engineRoot = DEFAULT_ENGINE_ROOT,
  bundleOrder = null,
} = {}) {
  const resolvedProfilePath = path.resolve(profilePath)
  const profileDir = path.dirname(resolvedProfilePath)
  const resolvedEngineRoot = path.resolve(engineRoot)
  const profilePkg = safeReadJson(resolvedProfilePath)
  if (!profilePkg) {
    throw new Error(`Unable to read profile package.json at ${resolvedProfilePath}`)
  }

  const profileName = path.basename(profileDir)
  const engineIndex = indexEnginePackages(resolvedEngineRoot)
  const profileIndex = indexProfilePackages(profileDir, profilePkg)

  const resolvePackageInfo = (pkgName, searchFromDir = null) => {
    if (profileIndex.has(pkgName)) return profileIndex.get(pkgName)
    if (engineIndex.has(pkgName)) return engineIndex.get(pkgName)
    if (searchFromDir) {
      const candidate = path.join(searchFromDir, 'node_modules', ...pkgName.split('/'))
      const pkgPath = path.join(candidate, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const pkg = safeReadJson(pkgPath)
        if (pkg) {
          const real = safeRealpath(candidate)
          return {
            packageName: pkgName,
            dir: real,
            sourceDir: real,
            relDir: real,
            pkg,
            origin: 'nested-npm',
          }
        }
      }
    }
    const engineNm = path.join(resolvedEngineRoot, 'node_modules', ...pkgName.split('/'))
    if (fs.existsSync(path.join(engineNm, 'package.json'))) {
      const pkg = safeReadJson(path.join(engineNm, 'package.json'))
      if (pkg) {
        const real = safeRealpath(engineNm)
        return {
          packageName: pkgName,
          dir: real,
          sourceDir: real,
          relDir: real,
          pkg,
          origin: 'engine-npm',
        }
      }
    }
    return null
  }

  const blindSpots = []
  const entriesById = new Map()
  const declaredBundles = Array.isArray(bundleOrder)
    ? [...bundleOrder]
    : Array.isArray(profilePkg?.dsh?.profile?.bundles)
      ? [...profilePkg.dsh.profile.bundles]
      : []

  const bundleRecords = []

  // 1. Base cordis.yml (if present)
  const cordisYmlPath = path.join(profileDir, 'cordis.yml')
  if (fs.existsSync(cordisYmlPath)) {
    const doc = readCordisYamlFile(cordisYmlPath, { engineRoot: resolvedEngineRoot })
    if (Array.isArray(doc) && doc.length > 0) {
      applyPatchOperations(
        [{ insert: doc }],
        {
          entriesById,
          sourceLabel: 'profile:cordis.yml',
          sourceFile: cordisYmlPath,
          profileName,
          blindSpots,
        },
      )
    }
  }

  // 2. Expand each bundle in `dsh.profile.bundles`
  for (const bundleName of declaredBundles) {
    const info = resolvePackageInfo(bundleName)
    if (!info) {
      blindSpots.push({
        kind: 'unresolved-bundle',
        subject: bundleName,
        packageName: bundleName,
        file: resolvedProfilePath,
        evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
        message: `Bundle "${bundleName}" declared in profile was not found in engine workspace or node_modules`,
      })
      continue
    }

    const rawPatch = info.pkg?.dsh?.bundle?.patch
    const patchRelPaths = Array.isArray(rawPatch)
      ? rawPatch
      : typeof rawPatch === 'string'
        ? [rawPatch]
        : []

    const appliedPatchFiles = []
    for (const relPatch of patchRelPaths) {
      const patchFile = path.resolve(info.sourceDir, relPatch)
      if (!fs.existsSync(patchFile)) {
        blindSpots.push({
          kind: 'missing-bundle-patch',
          subject: bundleName,
          packageName: bundleName,
          file: patchFile,
          evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
          message: `Bundle patch "${relPatch}" declared by "${bundleName}" does not exist on disk`,
        })
        continue
      }
      const doc = readCordisYamlFile(patchFile, { engineRoot: resolvedEngineRoot })
      applyPatchOperations(doc, {
        entriesById,
        sourceLabel: bundleName,
        sourceFile: patchFile,
        profileName,
        blindSpots,
      })
      appliedPatchFiles.push(patchFile)
    }

    bundleRecords.push({
      packageName: bundleName,
      origin: info.origin,
      dir: info.sourceDir,
      patchFiles: appliedPatchFiles,
    })
  }

  // 3. Apply profile's own `cordis.patch.yml`
  const profilePatchPath = path.join(profileDir, 'cordis.patch.yml')
  if (fs.existsSync(profilePatchPath)) {
    const doc = readCordisYamlFile(profilePatchPath, { engineRoot: resolvedEngineRoot })
    applyPatchOperations(doc, {
      entriesById,
      sourceLabel: 'profile:cordis.patch.yml',
      sourceFile: profilePatchPath,
      profileName,
      blindSpots,
    })
  }

  // 4. Extract nested agent preset plugin rows
  const presetEntries = extractPresetNestedEntries(entriesById, profileName, blindSpots)
  const allEntries = [...entriesById.values(), ...presetEntries]

  // 5. Collect unique packages in host & browser scopes
  const hostPackages = new Map()
  const browserPackages = new Map()

  const ensurePackageRecord = (targetMap, pkgName, searchHintDir = null) => {
    if (!pkgName) return null
    if (targetMap.has(pkgName)) return targetMap.get(pkgName)
    const info = resolvePackageInfo(pkgName, searchHintDir)
    const relDir = info?.origin === 'engine-workspace' ? info.relDir : ''
    const shellReboot = resolveShellRebootReason(pkgName, relDir)
    const rec = {
      packageName: pkgName,
      resolved: Boolean(info),
      dir: info?.dir || null,
      sourceDir: info?.sourceDir || null,
      relDir: info?.relDir || null,
      origin: info?.origin || 'unresolved',
      version: info?.pkg?.version || null,
      pkg: info?.pkg || null,
      dshClient: info?.pkg?.dsh?.client || null,
      dshBundle: info?.pkg?.dsh?.bundle || null,
      shellRebootReason: shellReboot,
      entries: [],
      yamlInject: [],
      presetScopes: [],
      activeEntryCount: 0,
      disabledEntryCount: 0,
      isFoundation: false,
    }
    targetMap.set(pkgName, rec)
    if (!info) {
      blindSpots.push({
        kind: 'unresolved-package',
        subject: pkgName,
        packageName: pkgName,
        file: resolvedProfilePath,
        evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
        message: `Referenced package "${pkgName}" could not be located in engine workspace or profile node_modules`,
      })
    }
    return rec
  }

  for (const entry of allEntries) {
    if (!entry.packageName) continue
    const rec = ensurePackageRecord(hostPackages, entry.packageName)
    if (!rec) continue
    rec.entries.push({
      id: entry.id,
      specifier: entry.name,
      subpath: entry.subpath,
      disabled: entry.disabled,
      disabledKind: entry.disabledKind,
      disabledExpression: entry.disabledExpression,
      presetId: entry.presetId,
      sourceBundle: entry.sourceBundle,
      yamlInject: entry.yamlInject,
    })
    if (entry.disabled) {
      rec.disabledEntryCount += 1
    } else {
      rec.activeEntryCount += 1
      if (entry.presetId) {
        rec.presetScopes.push(entry.presetId)
      }
      for (const svc of entry.yamlInject) {
        rec.yamlInject.push(svc)
      }
    }

    // If the package declares `dsh.client`, register it in the browser scope as well.
    if (rec.dshClient && !entry.disabled) {
      ensurePackageRecord(browserPackages, entry.packageName, rec.sourceDir)
    }
  }

  // Also include declared bundle meta-packages that themselves declare `dsh.client`
  for (const bundle of bundleRecords) {
    const info = resolvePackageInfo(bundle.packageName)
    if (info?.pkg?.dsh?.client) {
      ensurePackageRecord(browserPackages, bundle.packageName, info.sourceDir)
    }
  }

  // 6. Include shell/boot/vendor kernel foundation packages that host the profile
  const foundationNames = [
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-launch-environment',
    '@deepseek-ai/dsh-profile-runtime',
    '@deepseek-ai/cordis',
    '@deepseek-ai/cordis-loader',
  ]
  for (const [pkgName, info] of engineIndex.entries()) {
    if (
      foundationNames.includes(pkgName) ||
      info.relDir.startsWith('packages/boot/') ||
      info.relDir.startsWith('apps/cli') ||
      info.relDir.startsWith('vendor/')
    ) {
      const rec = ensurePackageRecord(hostPackages, pkgName)
      if (rec) {
        rec.isFoundation = true
        if (rec.activeEntryCount === 0) rec.activeEntryCount = 1
      }
    }
  }

  // 7. Transitively expand `dsh.client.inject` in the `browser` scope
  const browserQueue = [...browserPackages.keys()].sort(compareText)
  const visitedBrowser = new Set(browserQueue)
  while (browserQueue.length > 0) {
    const pkgName = browserQueue.shift()
    const rec = browserPackages.get(pkgName)
    const clientInject = Array.isArray(rec?.dshClient?.inject) ? rec.dshClient.inject : []
    for (const depSpec of clientInject) {
      const { packageName: targetPkg } = splitPackageSpecifier(depSpec)
      if (!targetPkg) continue
      ensurePackageRecord(browserPackages, targetPkg, rec?.sourceDir)
      if (!visitedBrowser.has(targetPkg)) {
        visitedBrowser.add(targetPkg)
        browserQueue.push(targetPkg)
      }
    }
  }

  // Canonicalize per-package metadata
  for (const map of [hostPackages, browserPackages]) {
    for (const rec of map.values()) {
      rec.yamlInject = uniqueSorted(rec.yamlInject)
      rec.presetScopes = uniqueSorted(rec.presetScopes)
      rec.entries.sort((a, b) => compareText(a.id, b.id))
    }
  }

  // Deduplicate & sort blindSpots canonically
  const seenBlind = new Set()
  const canonicalBlindSpots = []
  for (const b of blindSpots) {
    const key = JSON.stringify([b.kind, b.subject, b.file, b.expression || ''])
    if (seenBlind.has(key)) continue
    seenBlind.add(key)
    canonicalBlindSpots.push(b)
  }
  canonicalBlindSpots.sort((a, b) =>
    compareText(a.kind, b.kind) ||
    compareText(a.subject, b.subject) ||
    compareText(a.file, b.file),
  )

  return {
    profilePath: resolvedProfilePath,
    profileDir,
    profileName,
    engineRoot: resolvedEngineRoot,
    bundles: bundleRecords.sort((a, b) => compareText(a.packageName, b.packageName)),
    declaredBundleCount: declaredBundles.length,
    totalEntries: allEntries.length,
    hostPackages: new Map(
      [...hostPackages.entries()].sort(([a], [b]) => compareText(a, b)),
    ),
    browserPackages: new Map(
      [...browserPackages.entries()].sort(([a], [b]) => compareText(a, b)),
    ),
    blindSpots: canonicalBlindSpots,
  }
}
