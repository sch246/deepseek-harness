/**
 * Native DSH Agent tool `kernel_eval` for @local/dsh-kernel-console.
 *
 * Gives full-permission (`danger-full-access`) sessions direct in-process
 * JavaScript introspection & debugging access to the live DSH Node host
 * process (Cordis root context, all mounted services, live agents/sessions,
 * persistent scratch `state`, and captured `console`/`print` output).
 *
 * Security & lifecycle boundary:
 * - Strictly reuses DSH's existing `sandboxPolicy` service: ONLY runs when the
 *   calling session resolves to `mode === 'danger-full-access'`. Fails closed
 *   for `read-only`, `workspace-write`, or missing `sandboxPolicy`.
 * - Intended for live inspection, debugging, and diagnostics — NOT for
 *   bypassing explicit `kernel_update` module/generation lifecycle.
 * - Zero `@deepseek-ai/*` imports.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { format, inspect } from 'node:util'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const hostRequire = createRequire(import.meta.url)

const REJECTION_GUARDS_SYMBOL = Symbol.for('dsh.appBoot.rejectionGuards')
const MAX_RECORDED_DETACHED_REJECTIONS = 20

function getOrCreateRejectionGuards() {
  const existing = globalThis[REJECTION_GUARDS_SYMBOL]
  if (existing instanceof Set) return existing
  const created = new Set()
  globalThis[REJECTION_GUARDS_SYMBOL] = created
  return created
}

const DEFAULT_TIMEOUT_MS = 15_000
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 60_000
const DEFAULT_MAX_OUTPUT_CHARS = 16_000
const MIN_MAX_OUTPUT_CHARS = 512
const MAX_MAX_OUTPUT_CHARS = 60_000
const DEFAULT_INSPECT_DEPTH = 4
const MAX_INSPECT_DEPTH = 10

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function resolveServiceSafe(ctx, name) {
  if (!ctx || typeof name !== 'string' || !name) return undefined
  if (typeof ctx.root?.get === 'function') {
    try {
      const val = ctx.root.get(name, false)
      if (val !== undefined) return val
    } catch {
      // fall through
    }
  }
  if (typeof ctx.get === 'function') {
    try {
      const val = ctx.get(name, false)
      if (val !== undefined) return val
    } catch {
      // fall through
    }
  }
  const root = ctx.root || ctx
  try {
    const val = root[name]
    if (val !== undefined) return val
  } catch {
    // ignore Cordis strict inject getters
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function collectServiceInventory(ctx) {
  const declared = new Set()
  const slotNames = new Set()
  const root = ctx?.root || ctx
  if (!root || typeof root !== 'object') {
    return { live: [], slots: [], declaredCount: 0, liveCount: 0, missingDeclared: [] }
  }

  const scanMapLike = (obj) => {
    if (!obj) return
    if (obj instanceof Map) {
      for (const k of obj.keys()) {
        if (typeof k === 'string' && k) declared.add(k)
      }
      return
    }
    if (typeof obj === 'object') {
      for (const k of Object.keys(obj)) {
        if (k && !k.startsWith('_')) declared.add(k)
      }
    }
  }

  try { scanMapLike(root.reflect?.props) } catch { /* ignore */ }
  try { scanMapLike(root.reflect?.store) } catch { /* ignore */ }
  try {
    for (const sym of Object.getOwnPropertySymbols(root)) {
      if (String(sym) === 'Symbol(cordis.isolate)') {
        scanMapLike(root[sym])
      }
    }
  } catch { /* ignore */ }
  try { scanMapLike(root._services) } catch { /* ignore */ }
  try { scanMapLike(root.services) } catch { /* ignore */ }
  try {
    const slots = root.kernel?.slots?.listSlots?.()
    if (Array.isArray(slots)) {
      for (const s of slots) {
        const key = typeof s === 'string' ? s : s?.name || s?.service
        if (typeof key === 'string' && key) {
          declared.add(key)
          slotNames.add(key)
        }
      }
    }
  } catch { /* ignore */ }

  const live = []
  const missingDeclared = []
  for (const name of [...declared].sort()) {
    if (resolveServiceSafe(ctx, name) !== undefined) {
      live.push(name)
    } else {
      missingDeclared.push(name)
    }
  }
  return {
    live,
    slots: [...slotNames].sort(),
    declaredCount: declared.size,
    liveCount: live.length,
    missingDeclared,
  }
}

function collectServiceNames(ctx) {
  return collectServiceInventory(ctx).live
}

function createDebugHelpers({ ctx, service, exec }) {
  const defaultSessionId =
    typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id.trim()
      ? exec.agent.session.id.trim()
      : undefined

  return {
    services() {
      return collectServiceInventory(ctx)
    },
    kernel() {
      const info = service?.getKernelSessionInfo?.() ?? null
      const status = service?.getStatus?.() ?? null
      return {
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        memoryMB: {
          rss: Math.round(process.memoryUsage().rss / 1048576),
          heapUsed: Math.round(process.memoryUsage().heapUsed / 1048576),
        },
        sessionInfo: info,
        ...(status && !info ? { status } : {}),
      }
    },
    session(sid = defaultSessionId) {
      const sessions = resolveServiceSafe(ctx, 'sessions')
      const agents = resolveServiceSafe(ctx, 'agents')
      const targetId = sid || defaultSessionId
      let sessionObj = targetId && targetId === defaultSessionId ? exec?.agent?.session : undefined
      if (!sessionObj && targetId && typeof sessions?.get === 'function') {
        try { sessionObj = sessions.get(targetId) } catch { /* ignore */ }
      }
      const runningAgents = typeof agents?.list === 'function'
        ? (() => { try { return agents.list() } catch { return undefined } })()
        : undefined
      return {
        sessionId: targetId ?? null,
        callerAgent: exec?.agent ? { id: exec.agent.id ?? null, name: exec.agent.name ?? null } : null,
        hasSessionObject: Boolean(sessionObj),
        sessionKeys: sessionObj && typeof sessionObj === 'object' ? Object.keys(sessionObj) : [],
        activeAgentCount: Array.isArray(runningAgents) ? runningAgents.length : null,
      }
    },
    context(sid = defaultSessionId) {
      const cp = resolveServiceSafe(ctx, 'contextProvider')
      if (!cp) return { available: false, reason: 'contextProvider service not mounted' }
      const targetId = sid || defaultSessionId
      if (typeof cp.debugSnapshot === 'function') {
        return cp.debugSnapshot(targetId)
      }
      if (typeof cp.getDebugSnapshot === 'function') {
        return cp.getDebugSnapshot(targetId)
      }
      return {
        available: true,
        sessionId: targetId ?? null,
        hasWorkspace: targetId && typeof cp.hasWorkspace === 'function' ? cp.hasWorkspace(targetId) : null,
        rules: typeof cp.getCompressionRules === 'function' ? cp.getCompressionRules() : null,
        legacyIngressPolicy: typeof cp.getIngressProjectionPolicy === 'function' ? cp.getIngressProjectionPolicy() : null,
      }
    },
  }
}

function createServicesProxy(ctx) {
  return new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === 'toJSON') {
        return () => {
          const out = {}
          for (const k of collectServiceNames(ctx)) out[k] = typeof resolveServiceSafe(ctx, k)
          return out
        }
      }
      return resolveServiceSafe(ctx, prop)
    },
    has(_target, prop) {
      return typeof prop === 'string' && resolveServiceSafe(ctx, prop) !== undefined
    },
    ownKeys() {
      return collectServiceNames(ctx)
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== 'string') return undefined
      const val = resolveServiceSafe(ctx, prop)
      if (val === undefined) return undefined
      return { configurable: true, enumerable: true, value: val, writable: false }
    },
  })
}

function checkDangerFullAccess(ctx, exec) {
  const sandboxPolicy = resolveServiceSafe(ctx, 'sandboxPolicy')
  if (!sandboxPolicy || typeof sandboxPolicy.resolve !== 'function') {
    return {
      allowed: false,
      mode: 'unavailable',
      message: 'kernel_eval refused: host `sandboxPolicy` service is unavailable (fail-closed; requires danger-full-access).',
    }
  }
  let resolved
  try {
    resolved = sandboxPolicy.resolve(exec?.agent?.session ? { session: exec.agent.session } : {})
  } catch (err) {
    return {
      allowed: false,
      mode: 'error',
      message: `kernel_eval refused: failed to resolve session sandbox policy (${err instanceof Error ? err.message : String(err)}).`,
    }
  }
  const mode = typeof resolved?.mode === 'string' ? resolved.mode : 'unknown'
  if (mode !== 'danger-full-access') {
    return {
      allowed: false,
      mode,
      message: `kernel_eval requires session file policy "danger-full-access", but current effective mode is "${mode}".`,
    }
  }
  return { allowed: true, mode }
}

function formatValue(value, depth) {
  if (typeof value === 'string') return value
  return inspect(value, {
    depth,
    colors: false,
    maxArrayLength: 100,
    maxStringLength: 8000,
    breakLength: 100,
    getters: false,
    showHidden: false,
  })
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  const omitted = text.length - maxChars
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars; pass larger maxOutputChars or narrow the query]`,
    truncated: true,
  }
}

function compileUserCode(code, paramNames) {
  const trimmed = code.trim()
  if (!trimmed) {
    return new AsyncFunction(...paramNames, 'return undefined')
  }
  // Prefer single-expression auto-return (like a REPL) when syntactically valid as an expression,
  // unless the code already uses an explicit top-level `return` or multi-statement syntax.
  try {
    return new AsyncFunction(...paramNames, `return (\n${trimmed}\n)`)
  } catch {
    return new AsyncFunction(...paramNames, code)
  }
}

export function createKernelEvalTool({ ctx, service, registerDisposer } = {}) {
  // Persistent in-process scratch bag across calls (resettable via `resetState: true`)
  const persistentState = Object.create(null)
  const evalContextStorage = new AsyncLocalStorage()
  const instanceToken = Symbol('kernel_eval_instance')

  const rejectionGuard = (err) => {
    const store = evalContextStorage.getStore()
    if (!store || store.instanceToken !== instanceToken) return false
    const formatted = err instanceof Error
      ? (err.stack || `${err.name}: ${err.message}`)
      : inspect(err, { depth: 3, colors: false, maxStringLength: 1000 })
    if (store.containedRejections.length < MAX_RECORDED_DETACHED_REJECTIONS) {
      store.containedRejections.push(formatted)
    } else {
      store.droppedRejections += 1
    }
    try {
      process.stderr.write(
        `[dsh-kernel-console] contained detached unhandledRejection from kernel_eval (runId=${store.runId}, session=${store.sourceSessionId || 'unknown'}): ${formatted}\n`,
      )
    } catch {
      // ignore stderr write errors
    }
    return true
  }

  const guards = getOrCreateRejectionGuards()
  guards.add(rejectionGuard)
  let guardDisposed = false
  const disposeGuard = () => {
    if (guardDisposed) return
    guardDisposed = true
    guards.delete(rejectionGuard)
  }
  if (typeof registerDisposer === 'function') {
    registerDisposer(disposeGuard)
  }
  if (typeof ctx?.on === 'function') {
    try {
      ctx.on('dispose', disposeGuard)
    } catch {
      // ignore if ctx does not support lifecycle events
    }
  }

  return {
    name: 'kernel_eval',
    description:
      'Execute async JavaScript directly inside the live DSH Node host process for real-time debugging and object introspection (requires session file policy `danger-full-access`; fails closed otherwise). '
      + 'Injected globals: `ctx`, `root` (Cordis root context), `services` (live service proxy), `get(name)` (safe service lookup), `listServices()`, `debug` (`debug.services()`, `debug.kernel()`, `debug.session(sid?)`, `debug.context(sid?)`), `kernelService` (KernelConsoleService), `agent`, `session`, `state` (persistent scratch object across calls), `print`/`console` (captured per-call with util.format), `inspect`, `require`, `process`, `globalThis`. '
      + 'Single expressions auto-return; multi-statement blocks may use `await` and `return`. '
      + 'WARNING: Runs unsandboxed in the live host event loop (`timeoutMs` is an async wait deadline, not a hard CPU kill) — avoid synchronous infinite loops or mutating core runtime state to bypass `kernel_update`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['code'],
      properties: {
        code: {
          type: 'string',
          description:
            'JavaScript expression or async function body to execute in the live DSH host process. Single expressions auto-return; multi-line blocks can use `await` and `return`.',
        },
        timeoutMs: {
          type: 'number',
          description: `Async execution timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, range ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}).`,
        },
        maxOutputChars: {
          type: 'number',
          description: `Maximum total output characters returned (default ${DEFAULT_MAX_OUTPUT_CHARS}, max ${MAX_MAX_OUTPUT_CHARS}).`,
        },
        depth: {
          type: 'number',
          description: `util.inspect depth for formatting return values (default ${DEFAULT_INSPECT_DEPTH}, max ${MAX_INSPECT_DEPTH}).`,
        },
        resetState: {
          type: 'boolean',
          description: 'If true, clears the persistent cross-call `state` object before running `code`.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'data'],
        properties: {
          text: { type: 'string' },
          data: { type: 'object' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(rawArgs, exec) {
      exec?.signal?.throwIfAborted?.()
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const code = typeof args.code === 'string' ? args.code : ''
      const timeoutMs = clampInt(args.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
      const maxOutputChars = clampInt(args.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS, MIN_MAX_OUTPUT_CHARS, MAX_MAX_OUTPUT_CHARS)
      const depth = clampInt(args.depth, DEFAULT_INSPECT_DEPTH, 0, MAX_INSPECT_DEPTH)
      const actor = exec?.agent?.name || exec?.agent?.id || 'agent'
      const sourceSessionId =
        typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id.trim()
          ? exec.agent.session.id.trim()
          : typeof exec?.agent?.id === 'string' && exec.agent.id.trim()
            ? exec.agent.id.trim()
            : null

      const gate = checkDangerFullAccess(ctx, exec)
      if (!gate.allowed) {
        return {
          text: gate.message,
          data: {
            ok: false,
            code: 'DANGER_FULL_ACCESS_REQUIRED',
            effectiveMode: gate.mode,
          },
        }
      }

      if (args.resetState) {
        for (const k of Object.keys(persistentState)) delete persistentState[k]
      }

      const logs = []
      const maxLogLines = 500
      const maxLogChars = Math.max(maxOutputChars * 2, 32_000)
      let capturedLogChars = 0
      let droppedLogLines = 0
      const appendLogLine = (line) => {
        if (logs.length >= maxLogLines || capturedLogChars >= maxLogChars) {
          droppedLogLines += 1
          return
        }
        const remaining = maxLogChars - capturedLogChars
        const clipped = line.length > remaining ? `${line.slice(0, remaining)}…` : line
        logs.push(clipped)
        capturedLogChars += clipped.length + 1
      }
      const pushLog = (level, items) => {
        const rendered = items.length > 0 && typeof items[0] === 'string'
          ? format(...items)
          : items.map((item) => (typeof item === 'string' ? item : formatValue(item, depth))).join(' ')
        appendLogLine(level === 'log' ? rendered : `[${level}] ${rendered}`)
      }
      const capturedConsole = {
        log: (...items) => pushLog('log', items),
        info: (...items) => pushLog('info', items),
        warn: (...items) => pushLog('warn', items),
        error: (...items) => pushLog('error', items),
        dir: (item, opts) => appendLogLine(inspect(item, { depth, colors: false, ...(opts && typeof opts === 'object' ? opts : {}) })),
      }
      const print = (...items) => pushLog('log', items)
      const root = ctx?.root || ctx
      const services = createServicesProxy(ctx)
      const get = (name) => resolveServiceSafe(ctx, name)
      const listServices = () => collectServiceNames(ctx)
      const debug = createDebugHelpers({ ctx, service, exec })

      const bindings = {
        ctx,
        root,
        services,
        get,
        listServices,
        debug,
        kernelService: service,
        agent: exec?.agent,
        session: exec?.agent?.session,
        state: persistentState,
        print,
        console: capturedConsole,
        inspect,
        require: hostRequire,
      }
      const paramNames = Object.keys(bindings)
      const paramValues = Object.values(bindings)

      let fn
      try {
        fn = compileUserCode(code, paramNames)
      } catch (err) {
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        return {
          text: `SyntaxError compiling code: ${msg}`,
          data: { ok: false, code: 'SYNTAX_ERROR', error: msg },
        }
      }

      const startedAt = Date.now()
      const runCtx = {
        runId: `keval-${randomBytes(4).toString('hex')}`,
        instanceToken,
        actor,
        sourceSessionId,
        containedRejections: [],
        droppedRejections: 0,
      }
      let timer = null
      let onAbort = null
      let raceSettled = false
      const formatContainedWarnings = () => {
        if (runCtx.containedRejections.length === 0) return null
        const dropNote = runCtx.droppedRejections > 0 ? `, +${runCtx.droppedRejections} more` : ''
        const lines = runCtx.containedRejections.map((entry, idx) => `[${idx + 1}] ${entry}`)
        return (
          `--- warnings (${runCtx.containedRejections.length} detached rejection${runCtx.containedRejections.length === 1 ? '' : 's'} contained${dropNote}) ---\n`
          + `${lines.join('\n')}\n`
          + '(Hint: an async call inside kernel_eval rejected without await/.catch(); contained so host process stays alive)'
        )
      }
      try {
        const evalPromise = evalContextStorage.run(runCtx, () =>
          Promise.resolve().then(() => fn(...paramValues)),
        )
        // Always attach a rejection consumer so rejections arriving AFTER timeout/abort
        // cannot escape into an unhandledRejection and kill the host process.
        evalPromise.catch((lateErr) => {
          if (!raceSettled) return
          const msg = lateErr instanceof Error
            ? (lateErr.stack || `${lateErr.name}: ${lateErr.message}`)
            : formatValue(lateErr, depth)
          try {
            process.stderr.write(
              `[dsh-kernel-console] contained late kernel_eval rejection after timeout/abort (runId=${runCtx.runId}, session=${sourceSessionId || 'unknown'}): ${msg}\n`,
            )
          } catch {
            // ignore stderr write errors
          }
        })
        const racePromises = [evalPromise]

        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(`kernel_eval timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' }))
          }, timeoutMs)
          timer.unref?.()
        })
        racePromises.push(timeoutPromise)

        if (exec?.signal) {
          racePromises.push(new Promise((_, reject) => {
            if (exec.signal.aborted) {
              reject(Object.assign(new Error('kernel_eval aborted'), { code: 'ABORTED' }))
              return
            }
            onAbort = () => reject(Object.assign(new Error('kernel_eval aborted'), { code: 'ABORTED' }))
            exec.signal.addEventListener('abort', onAbort, { once: true })
          }))
        }

        const result = await Promise.race(racePromises)
        raceSettled = true
        // Give immediately-failing unawaited promises one turn to surface into runCtx.containedRejections.
        await new Promise((resolve) => setImmediate(resolve))
        const durationMs = Date.now() - startedAt
        const sections = []
        if (logs.length > 0 || droppedLogLines > 0) {
          const dropNote = droppedLogLines > 0 ? `, +${droppedLogLines} dropped` : ''
          sections.push(`--- output (${logs.length} line${logs.length === 1 ? '' : 's'}${dropNote}) ---\n${logs.join('\n')}`)
        }
        const warningBlock = formatContainedWarnings()
        if (warningBlock) sections.push(warningBlock)
        const formattedResult = formatValue(result, depth)
        sections.push(sections.length > 0 ? `--- result ---\n${formattedResult}` : formattedResult)
        const { text, truncated } = truncateText(sections.join('\n'), maxOutputChars)

        service?.recordAgentAction?.({
          actor,
          sourceSessionId,
          action: 'eval',
          reason: code.trim().split('\n')[0].slice(0, 100),
          ok: true,
          durationMs,
        })

        return {
          text,
          data: {
            ok: true,
            durationMs,
            logLines: logs.length,
            resultType: result === null ? 'null' : typeof result,
            containedRejections: runCtx.containedRejections.length + runCtx.droppedRejections,
            truncated,
          },
        }
      } catch (err) {
        raceSettled = true
        await new Promise((resolve) => setImmediate(resolve))
        const durationMs = Date.now() - startedAt
        const errCode = (err && typeof err === 'object' && typeof err.code === 'string') ? err.code : 'EVAL_ERROR'
        const formattedErr = err instanceof Error ? (err.stack || `${err.name}: ${err.message}`) : formatValue(err, depth)
        const sections = []
        if (logs.length > 0 || droppedLogLines > 0) {
          const dropNote = droppedLogLines > 0 ? `, +${droppedLogLines} dropped` : ''
          sections.push(`--- output (${logs.length} line${logs.length === 1 ? '' : 's'}${dropNote}) ---\n${logs.join('\n')}`)
        }
        const warningBlock = formatContainedWarnings()
        if (warningBlock) sections.push(warningBlock)
        sections.push(`--- error (${errCode}) ---\n${formattedErr}`)
        const { text, truncated } = truncateText(sections.join('\n'), maxOutputChars)

        service?.recordAgentAction?.({
          actor,
          sourceSessionId,
          action: 'eval',
          reason: code.trim().split('\n')[0].slice(0, 100),
          ok: false,
          durationMs,
          error: err instanceof Error ? err.message : String(err),
        })

        return {
          text,
          data: {
            ok: false,
            code: errCode,
            durationMs,
            logLines: logs.length,
            containedRejections: runCtx.containedRejections.length + runCtx.droppedRejections,
            error: err instanceof Error ? err.message : String(err),
            truncated,
          },
        }
      } finally {
        raceSettled = true
        if (timer) clearTimeout(timer)
        if (onAbort && exec?.signal) {
          exec.signal.removeEventListener('abort', onAbort)
        }
      }
    },
  }
}
