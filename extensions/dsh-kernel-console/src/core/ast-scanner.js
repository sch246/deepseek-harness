/**
 * Read-only TypeScript Compiler API AST scanner for DSH packages.
 *
 * Dynamically loads TypeScript from the DSH engine checkout (zero dependency
 * in @local/dsh-kernel-console's package.json). Prefers `src/*.{ts,tsx,js,mjs}`
 * and gracefully degrades to `lib/*.{js,mjs,cjs}` (+ `.d.ts` module augmentation
 * declarations) when only compiled output is present.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  BLOCKING_HANDLE_KINDS,
  DEFAULT_ENGINE_ROOT,
  EVIDENCE_SOURCES,
  PENETRATION_RULES,
  compareText,
  uniqueSorted,
} from './constants.js'

const tsCache = new Map()

export function loadTypeScript(engineRoot = DEFAULT_ENGINE_ROOT) {
  const key = path.resolve(engineRoot)
  if (tsCache.has(key)) return tsCache.get(key)

  const candidates = [
    path.join(key, 'node_modules/typescript/lib/typescript.js'),
    path.join(key, 'package.json'),
  ]

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      const req = createRequire(candidate)
      const ts = candidate.endsWith('package.json') ? req('typescript') : req(candidate)
      tsCache.set(key, ts)
      return ts
    } catch {
      // try next
    }
  }

  throw new Error(
    `Unable to load TypeScript Compiler API from ${key}/node_modules/typescript`,
  )
}

const IGNORED_DIRS = new Set([
  'node_modules',
  'test',
  'tests',
  '__tests__',
  'fixtures',
  'benchmarks',
  'docs',
  'locale',
  'assets',
  '.git',
  '.typert',
])

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

function isTestFile(fileName) {
  return (
    fileName.endsWith('.test.ts') ||
    fileName.endsWith('.test.tsx') ||
    fileName.endsWith('.test.js') ||
    fileName.endsWith('.test.mjs') ||
    fileName.endsWith('.spec.ts') ||
    fileName.endsWith('.spec.js')
  )
}

function isClientOnlyRelativePath(relPath) {
  const norm = relPath.replace(/\\/g, '/')
  return (
    norm === 'client.js' ||
    norm === 'client.ts' ||
    norm === 'client.tsx' ||
    norm.startsWith('src/client/') ||
    norm.startsWith('lib/client/') ||
    norm === 'lib/client.js' ||
    norm === 'lib/client.browser.js' ||
    norm === 'src/client.ts' ||
    norm === 'src/client.tsx'
  )
}

function walkSourceFiles(rootDir, baseDir, { includeDts = false } = {}) {
  const results = []
  function walk(dir) {
    if (!fs.existsSync(dir)) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => compareText(a.name, b.name))
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue
        walk(path.join(dir, ent.name))
      } else if (ent.isFile()) {
        if (isTestFile(ent.name)) continue
        const isDts = ent.name.endsWith('.d.ts') || ent.name.endsWith('.d.mts')
        if (isDts && !includeDts) continue
        const ext = path.extname(ent.name)
        if (!SOURCE_EXTS.has(ext)) continue
        const abs = path.join(dir, ent.name)
        results.push({
          absPath: abs,
          relPath: path.relative(baseDir, abs).replace(/\\/g, '/'),
          isDts,
        })
      }
    }
  }
  walk(rootDir)
  return results
}

/**
 * Pick source files for a package directory:
 * - Prefer `src/` when present.
 * - Also include top-level `index.js` / `client.js` if package has no `src/` (e.g. pure ESM plugins like `@local/dsh-workspace-intent-tree`).
 * - Fall back to `lib/` (plus `.d.ts` files for Cordis `declare module` augmentations) when `src/` does not exist.
 */
function discoverPackageFiles(pkgDir, scope = 'host') {
  const srcDir = path.join(pkgDir, 'src')
  const libDir = path.join(pkgDir, 'lib')
  const distDir = path.join(pkgDir, 'dist')

  let scanMode = 'src-ts'
  let files = []

  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    files = walkSourceFiles(srcDir, pkgDir, { includeDts: true })
    // Also check root index.js / client.js (external ESM plugins often put entry in root + helpers in src/)
    for (const rootFile of ['index.js', 'index.mjs', 'client.js', 'client.mjs']) {
      const abs = path.join(pkgDir, rootFile)
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        files.push({ absPath: abs, relPath: rootFile, isDts: false })
      }
    }
    scanMode = files.some((f) => f.relPath.endsWith('.ts') || f.relPath.endsWith('.tsx'))
      ? 'src-ts'
      : 'src-js'
  } else if (fs.existsSync(libDir) && fs.statSync(libDir).isDirectory()) {
    files = walkSourceFiles(libDir, pkgDir, { includeDts: true })
    scanMode = 'lib-js-fallback'
  } else if (fs.existsSync(distDir) && fs.statSync(distDir).isDirectory()) {
    files = walkSourceFiles(distDir, pkgDir, { includeDts: true })
    scanMode = 'dist-js-fallback'
  } else {
    // Root-level JS files only
    for (const rootFile of ['index.js', 'index.mjs', 'index.cjs', 'client.js', 'client.mjs']) {
      const abs = path.join(pkgDir, rootFile)
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        files.push({ absPath: abs, relPath: rootFile, isDts: false })
      }
    }
    scanMode = 'root-js'
  }

  // Filter files by scope so host AST scan doesn't misattribute browser-only bundle code,
  // and browser AST scan focuses on browser client files.
  const filtered = files.filter((f) => {
    const clientFile = isClientOnlyRelativePath(f.relPath)
    if (scope === 'browser') return clientFile
    return !clientFile
  })

  filtered.sort((a, b) => compareText(a.relPath, b.relPath))
  return { files: filtered, scanMode }
}

function getScriptKind(ts, filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts')) {
    return ts.ScriptKind.TS
  }
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  return ts.ScriptKind.JS
}

function getLineNumber(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function unwrapExpr(ts, expr) {
  let cur = expr
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression?.(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression?.(cur))
  ) {
    cur = cur.expression
  }
  return cur
}

function readStringLiteral(ts, node) {
  const expr = unwrapExpr(ts, node)
  if (!expr) return null
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  return null
}

function extractStringArray(ts, node) {
  const expr = unwrapExpr(ts, node)
  if (!expr || !ts.isArrayLiteralExpression(expr)) return { values: [], dynamic: true }
  const values = []
  let dynamic = false
  for (const el of expr.elements) {
    const str = readStringLiteral(ts, el)
    if (str !== null) values.push(str)
    else dynamic = true
  }
  return { values, dynamic }
}

/**
 * Parse `inject` initializer in either array form (`['a', 'b']`) or object form
 * (`{ required: ['a'], optional: ['b'] }` or `{ a: { required: true }, b: { required: false } }`).
 */
function parseInjectInitializer(ts, init) {
  const expr = unwrapExpr(ts, init)
  const required = []
  const optional = []
  let dynamic = false

  if (!expr) return { required, optional, dynamic: false }

  if (ts.isArrayLiteralExpression(expr)) {
    const arr = extractStringArray(ts, expr)
    required.push(...arr.values)
    dynamic = arr.dynamic
    return { required, optional, dynamic }
  }

  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        dynamic = true
        continue
      }
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (!key) {
        dynamic = true
        continue
      }
      if (key === 'required') {
        const arr = extractStringArray(ts, prop.initializer)
        required.push(...arr.values)
        if (arr.dynamic) dynamic = true
      } else if (key === 'optional') {
        const arr = extractStringArray(ts, prop.initializer)
        optional.push(...arr.values)
        if (arr.dynamic) dynamic = true
      } else {
        // Cordis record syntax: `{ svcName: { required: true/false } }` or `{ svcName: true/false }`
        const val = unwrapExpr(ts, prop.initializer)
        if (val?.kind === ts.SyntaxKind.FalseKeyword) {
          optional.push(key)
        } else if (val?.kind === ts.SyntaxKind.TrueKeyword) {
          required.push(key)
        } else if (val && ts.isObjectLiteralExpression(val)) {
          let isReq = true
          for (const sub of val.properties) {
            if (
              ts.isPropertyAssignment(sub) &&
              ((ts.isIdentifier(sub.name) && sub.name.text === 'required') ||
                (ts.isStringLiteral(sub.name) && sub.name.text === 'required'))
            ) {
              const subVal = unwrapExpr(ts, sub.initializer)
              if (subVal?.kind === ts.SyntaxKind.FalseKeyword) isReq = false
            }
          }
          if (isReq) required.push(key)
          else optional.push(key)
        } else {
          required.push(key)
        }
      }
    }
    return { required, optional, dynamic }
  }

  return { required, optional, dynamic: true }
}

function getPropertyNameText(ts, prop) {
  if (!prop) return null
  if (ts.isIdentifier(prop)) return prop.text
  if (ts.isStringLiteral(prop)) return prop.text
  return null
}

function isContextLikeReceiver(ts, expr) {
  if (!expr) return false
  if (ts.isIdentifier(expr)) {
    const n = expr.text
    return (
      n === 'ctx' ||
      n === 'context' ||
      n === 'scope' ||
      n === 'root' ||
      n === 'inner' ||
      n === 'child' ||
      n === 'parent' ||
      n.endsWith('Ctx') ||
      n.endsWith('Context')
    )
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text
    if (prop === 'ctx' || prop === 'root' || prop === 'context') return true
  }
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return true
  return false
}

function isServiceSuperclass(ts, classNode) {
  if (!classNode.heritageClauses) return false
  for (const clause of classNode.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
    for (const typeNode of clause.types) {
      const expr = typeNode.expression
      if (ts.isIdentifier(expr) && (expr.text === 'Service' || expr.text.endsWith('Service'))) {
        return true
      }
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'Service') {
        return true
      }
    }
  }
  return false
}

function isExported(ts, node) {
  const mods = ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : node.modifiers
  if (!mods) return false
  return mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

function hasStaticModifier(ts, node) {
  const mods = ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : node.modifiers
  if (!mods) return false
  return mods.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
}

/**
 * Scan one DSH package with TypeScript Compiler API AST traversal.
 */
export function scanPackageAst(
  packageDir,
  {
    packageName = '',
    scope = 'host',
    engineRoot = DEFAULT_ENGINE_ROOT,
  } = {},
) {
  const ts = loadTypeScript(engineRoot)
  const resolvedDir = path.resolve(packageDir)
  const { files, scanMode } = discoverPackageFiles(resolvedDir, scope)

  const providesMap = new Map()
  const hardServiceMap = new Map()
  const softConditionalMap = new Map()
  const softProbeMap = new Map()
  const eventCouplingMap = new Map()
  const penetrations = []
  const blockingHandles = []
  const blindSpots = []

  if (scanMode === 'lib-js-fallback' || scanMode === 'dist-js-fallback') {
    blindSpots.push({
      kind: 'compiled-js-fallback',
      subject: packageName || resolvedDir,
      packageName,
      file: resolvedDir,
      evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
      message: `Package "${packageName}" has no src/ directory; AST scan degraded gracefully to ${scanMode}`,
    })
  }

  const recordEdgeItem = (map, target, location) => {
    const key = String(target || '').trim()
    if (!key) return
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(location)
  }

  const recordPenetration = (kind, file, line, snippet) => {
    const rule = PENETRATION_RULES[kind]
    if (!rule) return
    penetrations.push({
      kind,
      severity: rule.severity,
      description: rule.description,
      file,
      line,
      snippet: String(snippet || '').trim().slice(0, 140),
      evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
    })
  }

  const recordBlockingHandle = (kind, detail, file, line) => {
    blockingHandles.push({
      kind,
      detail,
      file,
      line,
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
    })
  }

  for (const fileInfo of files) {
    let sourceText
    try {
      sourceText = fs.readFileSync(fileInfo.absPath, 'utf8')
    } catch {
      continue
    }
    // Skip very large bundled vendor/minified JS files (>1.5MB) and log a blindSpot
    if (sourceText.length > 1_500_000) {
      blindSpots.push({
        kind: 'oversized-bundle-skipped',
        subject: packageName,
        packageName,
        file: fileInfo.relPath,
        evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
        message: `Skipped oversized file ${fileInfo.relPath} (${sourceText.length} bytes) during AST scan`,
      })
      continue
    }

    const sf = ts.createSourceFile(
      fileInfo.absPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      getScriptKind(ts, fileInfo.absPath),
    )

    const seenBlockingInFile = new Set()
    const addBlockingOnce = (kind, detail, node) => {
      const k = `${kind}:${detail}`
      if (seenBlockingInFile.has(k)) return
      seenBlockingInFile.add(k)
      recordBlockingHandle(kind, detail, fileInfo.relPath, getLineNumber(sf, node))
    }

    // Track imports for blocking handle detection (child_process, node-pty, node:sqlite, etc.)
    const visit = (node, insideServiceClass = false) => {
      // 1. Module imports (for blocking handle classification)
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const mod = node.moduleSpecifier.text
        if (mod === 'node:child_process' || mod === 'child_process') {
          addBlockingOnce(BLOCKING_HANDLE_KINDS.MANAGED_SUBPROCESS, `import "${mod}"`, node)
        } else if (mod === 'node-pty' || mod.includes('pty')) {
          addBlockingOnce(BLOCKING_HANDLE_KINDS.PTY_TERMINAL, `import "${mod}"`, node)
        } else if (mod === 'chokidar') {
          addBlockingOnce(BLOCKING_HANDLE_KINDS.FS_WATCHER, `import "${mod}"`, node)
        } else if (
          mod === 'node:sqlite' ||
          mod === 'better-sqlite3' ||
          mod === 'ws' ||
          mod === 'node:net' ||
          mod === 'net'
        ) {
          addBlockingOnce(
            mod === 'ws' ? BLOCKING_HANDLE_KINDS.NETWORK_STREAM : BLOCKING_HANDLE_KINDS.PERSISTENT_CONNECTION,
            `import "${mod}"`,
            node,
          )
        }
      }

      // 2. `declare module '@deepseek-ai/cordis' { interface Context { svc: ... } }`
      if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
        const modName = node.name.text
        if (
          (modName === '@deepseek-ai/cordis' || modName === 'cordis') &&
          node.body &&
          ts.isModuleBlock(node.body)
        ) {
          for (const stmt of node.body.statements) {
            if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === 'Context') {
              for (const member of stmt.members) {
                if (ts.isPropertySignature(member)) {
                  const propName = getPropertyNameText(ts, member.name)
                  if (propName) {
                    recordEdgeItem(providesMap, propName, {
                      mechanism: 'declare-module-context',
                      file: fileInfo.relPath,
                      line: getLineNumber(sf, member),
                      evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                    })
                  }
                }
              }
            }
          }
        }
      }

      // If this is a `.d.ts` file, we only needed `declare module '@deepseek-ai/cordis'`
      if (fileInfo.isDts) {
        ts.forEachChild(node, (child) => visit(child, insideServiceClass))
        return
      }

      // 3. `export const inject = ...`
      if (ts.isVariableStatement(node) && isExported(ts, node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === 'inject' && decl.initializer) {
            const parsed = parseInjectInitializer(ts, decl.initializer)
            const line = getLineNumber(sf, decl)
            for (const svc of parsed.required) {
              recordEdgeItem(hardServiceMap, svc, {
                mechanism: 'export-inject',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
            for (const svc of parsed.optional) {
              recordEdgeItem(softConditionalMap, svc, {
                mechanism: 'export-inject-optional',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
            if (parsed.dynamic) {
              blindSpots.push({
                kind: 'dynamic-inject-declaration',
                subject: packageName,
                packageName,
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                message: `Dynamic export inject declaration in ${fileInfo.relPath}:${line}`,
              })
            }
          }
        }
      }

      // 4. `class Foo extends Service { static inject = ...; constructor(ctx) { super(ctx, 'svc') } }`
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const isSvc = isServiceSuperclass(ts, node)
        for (const member of node.members) {
          if (
            ts.isPropertyDeclaration(member) &&
            hasStaticModifier(ts, member) &&
            getPropertyNameText(ts, member.name) === 'inject' &&
            member.initializer
          ) {
            const parsed = parseInjectInitializer(ts, member.initializer)
            const line = getLineNumber(sf, member)
            for (const svc of parsed.required) {
              recordEdgeItem(hardServiceMap, svc, {
                mechanism: 'static-inject',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
            for (const svc of parsed.optional) {
              recordEdgeItem(softConditionalMap, svc, {
                mechanism: 'static-inject-optional',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
            if (parsed.dynamic) {
              blindSpots.push({
                kind: 'dynamic-static-inject',
                subject: packageName,
                packageName,
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                message: `Dynamic static inject on class in ${fileInfo.relPath}:${line}`,
              })
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, isSvc))
        return
      }

      // 4b. Compiled JS static inject assignment: `FooService.inject = [...]` or `Object.defineProperty(Foo, 'inject', ...)`
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === 'inject'
      ) {
        const parsed = parseInjectInitializer(ts, node.right)
        const line = getLineNumber(sf, node)
        for (const svc of parsed.required) {
          recordEdgeItem(hardServiceMap, svc, {
            mechanism: 'assigned-static-inject',
            file: fileInfo.relPath,
            line,
            evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
          })
        }
        for (const svc of parsed.optional) {
          recordEdgeItem(softConditionalMap, svc, {
            mechanism: 'assigned-static-inject-optional',
            file: fileInfo.relPath,
            line,
            evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
          })
        }
      }

      // 5. Call expressions
      if (ts.isCallExpression(node)) {
        const callee = node.expression
        const line = getLineNumber(sf, node)

        // 5a. `super(ctx, 'serviceName')` inside `extends Service`
        if (insideServiceClass && callee.kind === ts.SyntaxKind.SuperKeyword && node.arguments.length >= 2) {
          const svcName = readStringLiteral(ts, node.arguments[1])
          if (svcName) {
            recordEdgeItem(providesMap, svcName, {
              mechanism: 'extends-service-super',
              file: fileInfo.relPath,
              line,
              evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
            })
          }
        }

        if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text
          const receiver = callee.expression

          // 5b. `ctx.provide('name', ...)`
          if (method === 'provide' && isContextLikeReceiver(ts, receiver) && node.arguments.length >= 1) {
            const svcName = readStringLiteral(ts, node.arguments[0])
            if (svcName) {
              recordEdgeItem(providesMap, svcName, {
                mechanism: 'ctx-provide',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            } else {
              blindSpots.push({
                kind: 'dynamic-provide',
                subject: packageName,
                packageName,
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                message: `Dynamic ctx.provide(...) argument in ${fileInfo.relPath}:${line}`,
              })
            }
          }

          // 5c. `ctx.inject(['a', 'b'], cb)` — soft-conditional
          if (method === 'inject' && isContextLikeReceiver(ts, receiver) && node.arguments.length >= 2) {
            const parsed = parseInjectInitializer(ts, node.arguments[0])
            for (const svc of [...parsed.required, ...parsed.optional]) {
              recordEdgeItem(softConditionalMap, svc, {
                mechanism: 'ctx-inject',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
            if (parsed.dynamic) {
              blindSpots.push({
                kind: 'dynamic-ctx-inject',
                subject: packageName,
                packageName,
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                message: `Dynamic ctx.inject(...) dependency list in ${fileInfo.relPath}:${line}`,
              })
            }
          }

          // 5d. `ctx.get('svc')` — soft-probe
          if (method === 'get' && isContextLikeReceiver(ts, receiver) && node.arguments.length === 1) {
            const svcName = readStringLiteral(ts, node.arguments[0])
            if (svcName) {
              recordEdgeItem(softProbeMap, svcName, {
                mechanism: 'ctx-get',
                file: fileInfo.relPath,
                line,
                evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
              })
            }
          }

          // 5e. `ctx.on(...)` / `once` / `before` / `parallel` / `bail` / `emit` — event-coupling & internal/* penetrations
          if (
            (method === 'on' ||
              method === 'once' ||
              method === 'before' ||
              method === 'parallel' ||
              method === 'bail' ||
              method === 'emit') &&
            isContextLikeReceiver(ts, receiver) &&
            node.arguments.length >= 1
          ) {
            const evtName = readStringLiteral(ts, node.arguments[0])
            if (evtName) {
              if (
                evtName === 'internal/dispatch' ||
                evtName === 'internal/service' ||
                evtName === 'internal/plugin'
              ) {
                recordPenetration(evtName, fileInfo.relPath, line, node.getText(sf))
              } else if (!evtName.startsWith('internal/')) {
                recordEdgeItem(eventCouplingMap, evtName, {
                  mechanism: `ctx-${method}`,
                  direction:
                    method === 'emit' || method === 'parallel' || method === 'bail'
                      ? 'emit'
                      : 'listen',
                  file: fileInfo.relPath,
                  line,
                  evidenceSource: EVIDENCE_SOURCES.EXACT_STATIC,
                })
              }
            }
          }

          // 5f. Cordis private penetrations (method calls)
          if (
            method === 'entries' &&
            ts.isPropertyAccessExpression(receiver) &&
            receiver.name.text === 'loader'
          ) {
            recordPenetration('ctx.loader.entries()', fileInfo.relPath, line, node.getText(sf))
          }

          if (method === 'assertActive') {
            const recvText = receiver.getText(sf)
            if (recvText.includes('fiber') || recvText.includes('Fiber')) {
              recordPenetration('fiber.assertActive()', fileInfo.relPath, line, node.getText(sf))
            }
          }

          if (method === 'configure') {
            const recvText = receiver.getText(sf)
            if (recvText.endsWith('settings') || recvText.includes('settings')) {
              const argsText = node.arguments.map((a) => a.getText(sf)).join(', ')
              if (argsText.includes('.fiber') || argsText === 'fiber') {
                recordPenetration('settings.configure(fiber)', fileInfo.relPath, line, node.getText(sf))
              }
            }
          }

          // 5g. Blocking handle call signatures
          if (method === 'watch' || method === 'watchFile') {
            const recvText = receiver.getText(sf)
            if (recvText === 'fs' || recvText === 'fsp' || recvText === 'chokidar' || recvText.endsWith('.fs')) {
              addBlockingOnce(BLOCKING_HANDLE_KINDS.FS_WATCHER, `${recvText}.${method}()`, node)
            }
          }
          if (method === 'createServer') {
            const recvText = receiver.getText(sf)
            if (recvText === 'http' || recvText === 'https' || recvText === 'http2') {
              addBlockingOnce(BLOCKING_HANDLE_KINDS.NETWORK_STREAM, `${recvText}.createServer()`, node)
            } else if (recvText === 'net' || recvText === 'tls') {
              addBlockingOnce(BLOCKING_HANDLE_KINDS.PERSISTENT_CONNECTION, `${recvText}.createServer()`, node)
            }
          }
          if (method === 'spawn' || method === 'execFile' || method === 'fork') {
            const recvText = receiver.getText(sf)
            if (recvText === 'pty' || recvText.includes('pty')) {
              addBlockingOnce(BLOCKING_HANDLE_KINDS.PTY_TERMINAL, `${recvText}.${method}()`, node)
            } else if (recvText === 'cp' || recvText === 'child_process' || recvText === 'childProcess') {
              addBlockingOnce(BLOCKING_HANDLE_KINDS.MANAGED_SUBPROCESS, `${recvText}.${method}()`, node)
            }
          }
        }

        // Direct global calls: setInterval / spawn / EventSource / WebSocket
        if (ts.isIdentifier(callee)) {
          if (callee.text === 'setInterval') {
            addBlockingOnce(BLOCKING_HANDLE_KINDS.TIMER_BACKGROUND, 'setInterval()', node)
          } else if (callee.text === 'spawn' || callee.text === 'execFile') {
            addBlockingOnce(BLOCKING_HANDLE_KINDS.MANAGED_SUBPROCESS, `${callee.text}()`, node)
          }
        }
      }

      // 6. `new ReadableStream`, `new WebSocket`, `new EventSource`, `new DatabaseSync`
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        const ctor = node.expression.text
        if (ctor === 'ReadableStream' || ctor === 'WebSocket' || ctor === 'EventSource') {
          addBlockingOnce(BLOCKING_HANDLE_KINDS.NETWORK_STREAM, `new ${ctor}()`, node)
        } else if (ctor === 'DatabaseSync' || ctor === 'Database') {
          addBlockingOnce(BLOCKING_HANDLE_KINDS.PERSISTENT_CONNECTION, `new ${ctor}()`, node)
        }
      }

      // 7. Property access penetrations:
      //    `Context.filter`, `ctx.reflect.store`, `fiber.entry`, `fiber.inertia`, `ctx.registry`
      if (ts.isPropertyAccessExpression(node)) {
        const prop = node.name.text
        const recv = node.expression
        const line = getLineNumber(sf, node)

        if (prop === 'filter' && ts.isIdentifier(recv) && recv.text === 'Context') {
          recordPenetration('Context.filter', fileInfo.relPath, line, node.getText(sf))
        } else if (
          prop === 'store' &&
          ts.isPropertyAccessExpression(recv) &&
          recv.name.text === 'reflect'
        ) {
          recordPenetration('ctx.reflect.store', fileInfo.relPath, line, node.getText(sf))
        } else if (
          (prop === 'entry' || prop === 'inertia') &&
          ((ts.isIdentifier(recv) && (recv.text === 'fiber' || recv.text.endsWith('Fiber'))) ||
            (ts.isPropertyAccessExpression(recv) && recv.name.text === 'fiber'))
        ) {
          recordPenetration(`fiber.${prop}`, fileInfo.relPath, line, node.getText(sf))
        } else if (
          prop === 'registry' &&
          (recv.kind !== ts.SyntaxKind.ThisKeyword || packageName === '@deepseek-ai/cordis') &&
          isContextLikeReceiver(ts, recv)
        ) {
          recordPenetration('ctx.registry', fileInfo.relPath, line, node.getText(sf))
        }
      }

      // 8. SSE content-type header literals (`text/event-stream`)
      if (ts.isStringLiteral(node) && node.text.includes('text/event-stream')) {
        addBlockingOnce(BLOCKING_HANDLE_KINDS.NETWORK_STREAM, 'text/event-stream', node)
      }

      ts.forEachChild(node, (child) => visit(child, insideServiceClass))
    }

    visit(sf, false)
  }

  const mapToSortedEntries = (map) =>
    [...map.entries()]
      .sort(([a], [b]) => compareText(a, b))
      .map(([name, occurrences]) => ({
        name,
        occurrences: occurrences.sort(
          (a, b) => compareText(a.file, b.file) || (a.line - b.line),
        ),
      }))

  penetrations.sort(
    (a, b) =>
      compareText(a.severity, b.severity) ||
      compareText(a.kind, b.kind) ||
      compareText(a.file, b.file) ||
      (a.line - b.line),
  )

  // Deduplicate identical penetration hits at same kind+file+line
  const dedupPenetrations = []
  const seenPen = new Set()
  for (const p of penetrations) {
    const k = `${p.kind}:${p.file}:${p.line}`
    if (seenPen.has(k)) continue
    seenPen.add(k)
    dedupPenetrations.push(p)
  }

  blockingHandles.sort(
    (a, b) =>
      compareText(a.kind, b.kind) ||
      compareText(a.file, b.file) ||
      (a.line - b.line) ||
      compareText(a.detail, b.detail),
  )

  return {
    packageName,
    scope,
    scanMode,
    scannedFileCount: files.length,
    provides: mapToSortedEntries(providesMap),
    hardServices: mapToSortedEntries(hardServiceMap),
    softConditionals: mapToSortedEntries(softConditionalMap),
    softProbes: mapToSortedEntries(softProbeMap),
    eventCouplings: mapToSortedEntries(eventCouplingMap),
    penetrations: dedupPenetrations,
    blockingHandles,
    blindSpots,
    providedServiceNames: uniqueSorted(providesMap.keys()),
  }
}
