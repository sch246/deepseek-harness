#!/usr/bin/env node
/**
 * Zero-dependency HTTP + WebSocket Dual-Generation Gateway for DSH isolated
 * instance (configured via `DSH_INSTANCE_DIR`, `DSH_PORT`, `DSH_TRUSTED_HOST`).
 *
 * Features:
 * - Dynamic internal loopback port allocation per generation (`13083+`)
 * - Raw TCP passthrough for WebSocket upgrades (0 framing overhead, 0 dropped frames)
 * - Tab-Affinity via `dsh_gen` cookie / `x-dsh-gen` header:
 *   - Existing WS upgrades stay pinned to their generation until closed
 *   - Non-navigation HTTP/RPC/SSE requests with `dsh_gen` stay on a live `draining` generation
 *   - Top-level document navigations (`sec-fetch-mode: navigate` or `GET /`), `?gen=latest`,
 *     or retired/unknown cookies route to `activeGen` and refresh `Set-Cookie: dsh_gen=<active>`
 * - Zero-disconnect blue/green rollout (`POST /_gateway/rollout`):
 *   1. Boot `Gen N+1` (candidate) and poll `/api/dsh-kernel-console.session` until core services are ready.
 *      Require a real disposable prompt and its matching reply before draining.
 *   2. Notify `Gen N` via `/api/dsh-kernel-console.internal.drain` (draining write barrier + stop HMR/schedule)
 *   3. Atomically switch `activeGen = Gen N+1`
 *   4. Monitor `Gen N` active WS, active streams, active HTTP, and OS `session.lock` fds;
 *      under default Erlang two-generation draining, the newest draining gen waits indefinitely
 *      while runningSessions > 0 and retires as soon as idle, while a 3rd generation arms a timed
 *      grace shutdown (`graceTimeoutMs`) on older draining generations.
 * - Supervise unexpected active exits, including clean SIGTERM exits and legacy exit 233
 */

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  statSync,
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function resolveCanonicalDir(dir) {
  if (!dir) return ''
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

const INSTANCE_DIR = process.env.DSH_INSTANCE_DIR || process.cwd()
const ENGINE_DIR = join(INSTANCE_DIR, 'engine')
const HOME_DIR = join(INSTANCE_DIR, 'home')
const CANONICAL_HOME_DIR = resolveCanonicalDir(HOME_DIR)
const LISTEN_HOST = process.env.DSH_HOST || '127.0.0.1'
const LISTEN_PORT = Number(process.env.DSH_PORT || 3083)
const TRUSTED_HOST = process.env.DSH_TRUSTED_HOST || ''
const PUBLIC_URL = (
  process.env.DSH_PUBLIC_URL || (TRUSTED_HOST ? `https://${TRUSTED_HOST}/` : '')
).trim()
const BASE_GEN_PORT = Number(process.env.DSH_BASE_GEN_PORT || 13083)
const MIN_GRACE_MS = 1_000
const MAX_GRACE_MS = 30 * 24 * 60 * 60 * 1000 // 30 days; guarantees Date(now + grace) is always representable
const FALLBACK_GRACE_MS = 1_800_000

export function sanitizeGraceTimeoutMs(value, fallback = FALLBACK_GRACE_MS) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= MIN_GRACE_MS && value <= MAX_GRACE_MS) {
    return value
  }
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= MIN_GRACE_MS && fallback <= MAX_GRACE_MS) {
    return fallback
  }
  return FALLBACK_GRACE_MS
}

export function formatIsoTimestamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  try {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
  } catch {
    return null
  }
}

const DEFAULT_GRACE_MS = sanitizeGraceTimeoutMs(Number(process.env.DSH_DRAIN_GRACE_MS), FALLBACK_GRACE_MS)
const DEFAULT_DRAIN_POLICY = normalizeDrainPolicy(process.env.DSH_DRAIN_POLICY, 'erlang')
const RAW_MAX_UNLIMITED_DRAINING_GENS = Number(process.env.DSH_MAX_UNLIMITED_DRAINING_GENS)
const MAX_UNLIMITED_DRAINING_GENS =
  process.env.DSH_MAX_UNLIMITED_DRAINING_GENS !== undefined &&
  Number.isInteger(RAW_MAX_UNLIMITED_DRAINING_GENS) &&
  RAW_MAX_UNLIMITED_DRAINING_GENS >= 0
    ? RAW_MAX_UNLIMITED_DRAINING_GENS
    : 1
const DRAIN_UNSUPPORTED_REPROBE_INTERVAL_MS = Number(
  process.env.DSH_DRAIN_UNSUPPORTED_REPROBE_INTERVAL_MS || 15_000,
)

export function normalizeDrainPolicy(value, fallback = 'erlang') {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'erlang' || normalized === 'timed') return normalized
  }
  return fallback === 'timed' ? 'timed' : 'erlang'
}
const DRAIN_IDLE_WS_GRACE_MS = Number(process.env.DSH_DRAIN_IDLE_WS_GRACE_MS || 10_000)
const DRAIN_PROBE_STALE_MS = Number(process.env.DSH_DRAIN_PROBE_STALE_MS || 10_000)
const RETIRE_DEBOUNCE_MS = Number(process.env.DSH_RETIRE_DEBOUNCE_MS || 5_000)
const ROUTING_INSPECT_MAX_BYTES = 64 * 1024
const HANDOFF_LOCK_WAIT_MS = Number(process.env.DSH_HANDOFF_LOCK_WAIT_MS || 400)
const DRAIN_PROBE_INTERVAL_MS = Number(process.env.DSH_DRAIN_PROBE_INTERVAL_MS || 1_000)
const DRAIN_ADMISSION_TIMEOUT_MS = Number(process.env.DSH_DRAIN_ADMISSION_TIMEOUT_MS || 5_000)
const DRAIN_STORAGE_TIMEOUT_MS = Number(process.env.DSH_DRAIN_STORAGE_TIMEOUT_MS || 2_000)
const DRAIN_HTTP_TIMEOUT_MS = Number(
  process.env.DSH_DRAIN_HTTP_TIMEOUT_MS || (DRAIN_ADMISSION_TIMEOUT_MS + DRAIN_STORAGE_TIMEOUT_MS + 3_000),
)
const DRAIN_STORAGE_RECONCILE_MAX_MS = Number(process.env.DSH_DRAIN_STORAGE_RECONCILE_MAX_MS || 15_000)
const READY_TIMEOUT_MS = Number(process.env.DSH_READY_TIMEOUT_MS || 120_000)
const ROLLOUT_PROBE_TIMEOUT_MS = Number(process.env.DSH_ROLLOUT_PROBE_TIMEOUT_MS || 90_000)
const ROLLOUT_PROBE_RPC_TIMEOUT_MS = Number(process.env.DSH_ROLLOUT_PROBE_RPC_TIMEOUT_MS || 30_000)
const ROLLOUT_PROBE_PROVIDER = process.env.DSH_ROLLOUT_PROBE_PROVIDER || 'acp-antigravity'
const ROLLOUT_PROBE_MODEL = process.env.DSH_ROLLOUT_PROBE_MODEL || 'gemini-4-neon'
const MAX_RETIRED_GENERATIONS = Number(process.env.DSH_MAX_RETIRED_GENS || 20)
const SYNC_FILE_PLUGINS_SCRIPT =
  process.env.DSH_SYNC_FILE_PLUGINS_SCRIPT || ''

const DEBUG_MARKER = '[agent-debug]'
const GATEWAY_PID_FILE = join(INSTANCE_DIR, 'gateway.pid')
const ACTIVE_PID_FILE = join(INSTANCE_DIR, 'demo.pid')
const GATEWAY_LOG_FILE = join(INSTANCE_DIR, 'gateway.log')
const DEMO_LOG_FILE = join(INSTANCE_DIR, 'demo.log')
const CHECKPOINT_FILE = join(INSTANCE_DIR, 'shell-reboot-checkpoint.json')
const TOKEN_FILE = join(INSTANCE_DIR, 'gateway-control.token')

const CONTROL_TOKEN =
  (process.env.DSH_GEN_CONTROL_TOKEN || '').trim() || randomBytes(24).toString('hex')
const GATEWAY_EPOCH =
  (process.env.DSH_GATEWAY_EPOCH || '').trim() || randomBytes(8).toString('hex')

let demoLogStream = null

function log(msg) {
  const line = `[${new Date().toISOString()}] [gateway:${process.pid}] ${msg}\n`
  try {
    appendFileSync(GATEWAY_LOG_FILE, line)
  } catch {
    // ignore log write failures
  }
  process.stdout.write(line)
}

function parseCookies(cookieHeader) {
  const out = {}
  if (!cookieHeader || typeof cookieHeader !== 'string') return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

function getRssMB(pid) {
  if (!pid) return null
  try {
    const text = readFileSync(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(text)
    if (!match) return null
    return Math.round((Number(match[1]) / 1024) * 10) / 10
  } catch {
    return null
  }
}

export function matchesHomeLockTarget(target, homeDirs = [HOME_DIR, CANONICAL_HOME_DIR]) {
  if (!target || !target.endsWith('/session.lock')) return false
  for (const dir of homeDirs) {
    if (!dir) continue
    const prefix = dir.endsWith('/') ? dir : dir + '/'
    if (target.startsWith(prefix)) return true
  }
  return false
}

export function listActiveSessionLocks(pid, homeDirs = [HOME_DIR, CANONICAL_HOME_DIR]) {
  if (!pid) return []
  const resolvedDirs = [...new Set(homeDirs.filter(Boolean).flatMap((d) => [d, resolveCanonicalDir(d)]))]
  const locks = []
  try {
    const fdDir = `/proc/${pid}/fd`
    for (const fd of readdirSync(fdDir)) {
      try {
        const target = readlinkSync(join(fdDir, fd))
        if (matchesHomeLockTarget(target, resolvedDirs)) {
          locks.push(target)
        }
      } catch {
        // fd closed between readdir and readlink
      }
    }
  } catch {
    // process already exited
  }
  return locks
}

/**
 * Pure retirement decision helper for a draining generation.
 *
 * When in-process drain-status is supported (the modern path):
 * - Fail-closed if the latest probe hasn't succeeded yet (do not kill while unknown).
 * - Stay busy whenever `runningSessions > 0` EVEN IF all browser tabs closed (`activeWs === 0`).
 * - Allow clean retirement once `runningSessions === 0` and active network connections are 0,
 *   even if the draining process still holds idle cached `session.lock` fds in memory.
 *
 * When `drainProbeUnsupported` is true (legacy generation without `/internal.drain-status`):
 * - Fall back to `activeSessionLocks > 0` alongside active network counts.
 */
export function evaluateDrainRetireDecision({
  activeWs = 0,
  activeStreams = 0,
  activeHttp = 0,
  activeUnaryHttp = Math.max(0, activeHttp - activeStreams),
  activeSessionLocks = 0,
  pendingAdmissions = 0,
  drainProbeUnsupported = false,
  drainProbeInFlight = false,
  lastDrainProbeOk = false,
  lastDrainProbeStartedAt = null,
  lastUnaryHttpCompletedAt = 0,
  runningSessions = null,
  drainedMs = 0,
  graceTimeoutMs = DEFAULT_GRACE_MS,
  graceDeadlineAt = undefined,
  idleWsGraceMs = DRAIN_IDLE_WS_GRACE_MS,
  noRunningSessionsSince = null,
  idleSince = null,
  now = Date.now(),
  retireDebounceMs = RETIRE_DEBOUNCE_MS,
}) {
  const graceExpired =
    graceDeadlineAt === null || graceDeadlineAt === Infinity
      ? false
      : typeof graceDeadlineAt === 'number' && Number.isFinite(graceDeadlineAt)
        ? now >= graceDeadlineAt
        : typeof graceTimeoutMs === 'number' && Number.isFinite(graceTimeoutMs) && drainedMs >= graceTimeoutMs

  if (graceExpired) {
    return {
      action: 'retire',
      reason: `grace-timeout-${graceTimeoutMs}ms`,
      busy: true,
      nextIdleSince: null,
      nextNoRunningSessionsSince: null,
    }
  }

  const probeCoversLastUnary =
    lastUnaryHttpCompletedAt <= 0 ||
    (typeof lastDrainProbeStartedAt === 'number' &&
      Number.isFinite(lastDrainProbeStartedAt) &&
      lastDrainProbeStartedAt >= lastUnaryHttpCompletedAt)

  const confirmedZeroRunning =
    !drainProbeUnsupported &&
    lastDrainProbeOk &&
    typeof runningSessions === 'number' &&
    runningSessions === 0 &&
    pendingAdmissions === 0 &&
    activeUnaryHttp === 0 &&
    probeCoversLastUnary
  const nextNoRunningSessionsSince = confirmedZeroRunning
    ? (noRunningSessionsSince === null ? now : noRunningSessionsSince)
    : null

  let busy = activeWs > 0 || activeStreams > 0 || activeHttp > 0 || activeUnaryHttp > 0 || pendingAdmissions > 0
  if (!drainProbeUnsupported) {
    if (!lastDrainProbeOk || typeof runningSessions !== 'number') {
      busy = true
    } else if (runningSessions > 0) {
      busy = true
    }
  } else if (activeSessionLocks > 0) {
    busy = true
  }

  // When a draining generation is confirmed to have 0 running sessions and 0
  // in-flight unary HTTP requests / pending admissions continuously for
  // `idleWsGraceMs`, lingering idle browser WS/SSE tabs must not pin an old
  // generation in RAM for the full 30-minute hard grace window.
  if (
    busy &&
    confirmedZeroRunning &&
    !drainProbeInFlight &&
    activeUnaryHttp === 0 &&
    pendingAdmissions === 0 &&
    Number.isFinite(idleWsGraceMs) &&
    idleWsGraceMs > 0 &&
    nextNoRunningSessionsSince !== null &&
    now - nextNoRunningSessionsSince >= idleWsGraceMs
  ) {
    return {
      action: 'retire',
      reason: `idle-ws-grace-${idleWsGraceMs}ms`,
      busy: false,
      nextIdleSince: null,
      nextNoRunningSessionsSince,
    }
  }

  if (busy) {
    return {
      action: 'wait',
      reason: 'busy',
      busy: true,
      nextIdleSince: null,
      nextNoRunningSessionsSince,
    }
  }

  // Never retire on a potentially stale runningSessions=0 while any probe (normal or
  // 404-recovery re-probe) is still in flight, while preserving idleSince so periodic
  // probes do not perpetually reset the debounce window.
  if (drainProbeInFlight) {
    return {
      action: 'wait',
      reason: 'probe-in-flight',
      busy: false,
      nextIdleSince: idleSince,
      nextNoRunningSessionsSince,
    }
  }

  if (idleSince === null) {
    return {
      action: 'wait',
      reason: 'debounce-start',
      busy: false,
      nextIdleSince: now,
      nextNoRunningSessionsSince,
    }
  }

  if (now - idleSince >= retireDebounceMs) {
    return {
      action: 'retire',
      reason: 'drained-clean',
      busy: false,
      nextIdleSince: idleSince,
      nextNoRunningSessionsSince,
    }
  }

  return {
    action: 'wait',
    reason: 'debouncing',
    busy: false,
    nextIdleSince: idleSince,
    nextNoRunningSessionsSince,
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.unref()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => {
      probe.close(() => resolve(true))
    })
  })
}

let nextGenId = 1
let nextPortCandidate = BASE_GEN_PORT
const generations = new Map()
let activeGen = null
let rolloutPromise = null
let pendingDeferredCutover = null
let recoveryPromise = null
let shuttingDown = false

function pruneRetiredGenerations() {
  if (!Number.isFinite(MAX_RETIRED_GENERATIONS) || MAX_RETIRED_GENERATIONS < 0) return
  const retired = [...generations.values()]
    .filter((g) => g.state === 'retired')
    .sort((a, b) => a.genId - b.genId)
  const excess = retired.length - MAX_RETIRED_GENERATIONS
  if (excess <= 0) return
  for (let i = 0; i < excess; i++) {
    generations.delete(retired[i].genId)
  }
}

async function allocatePort() {
  for (let attempts = 0; attempts < 200; attempts++) {
    const candidate = nextPortCandidate++
    if (nextPortCandidate > BASE_GEN_PORT + 500) nextPortCandidate = BASE_GEN_PORT
    const usedByKnown = [...generations.values()].some(
      (g) => g.state !== 'retired' && g.port === candidate,
    )
    if (usedByKnown) continue
    if (await isPortFree(candidate)) return candidate
  }
  throw new Error('Failed to allocate a free internal loopback port for new generation')
}

function serializeGeneration(gen) {
  const alive = gen.state !== 'retired'
  const sessionLocks = alive ? listActiveSessionLocks(gen.pid) : []
  return {
    genId: gen.genId,
    pid: gen.pid,
    port: gen.port,
    state: gen.state,
    activeWs: gen.activeWs,
    activeStreams: gen.activeStreams,
    activeHttp: gen.activeHttp,
    activeUnaryHttp: gen.activeUnaryHttp ?? Math.max(0, gen.activeHttp - gen.activeStreams),
    activeSessionLocks: sessionLocks.length,
    runningSessions: alive ? gen.runningSessions : 0,
    runningSessionIds: alive && gen.runningSessionIds instanceof Set ? [...gen.runningSessionIds] : [],
    heldSessionIds: alive && gen.heldSessionIds instanceof Set ? [...gen.heldSessionIds] : [],
    pendingAdmissions: alive ? (gen.pendingAdmissions ?? 0) : 0,
    rssMB: alive ? getRssMB(gen.pid) : 0,
    startedAt: gen.startedAt,
    drainedAt: gen.drainedAt,
    retiredAt: gen.retiredAt,
    exitCode: gen.exitCode,
    drainPolicy: gen.drainPolicy ?? DEFAULT_DRAIN_POLICY,
    graceTimeoutMs: sanitizeGraceTimeoutMs(gen.graceTimeoutMs, DEFAULT_GRACE_MS),
    graceDeadlineAt: formatIsoTimestamp(gen.graceDeadlineAt),
    graceArmedByGenId: gen.graceArmedByGenId ?? null,
    drainProbeUnsupported: Boolean(gen.drainProbeUnsupported),
    lastDrainProbeOk: Boolean(gen.lastDrainProbeOk),
  }
}

async function spawnGeneration(role = 'active') {
  const genId = nextGenId++
  const port = await allocatePort()
  if (shuttingDown) throw new Error('Gateway is shutting down')
  const args = [
    join(ENGINE_DIR, 'apps/cli/lib/bin.js'),
    'web',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--trusted-host',
    TRUSTED_HOST,
    ...(PUBLIC_URL ? ['--public-url', PUBLIC_URL] : []),
    '--no-open',
  ]
  const env = {
    ...process.env,
    DSH_HOME: HOME_DIR,
    DSH_GENERATION_ID: String(genId),
    DSH_GATEWAY_EPOCH: GATEWAY_EPOCH,
    DSH_GATEWAY_URL: `http://${LISTEN_HOST}:${LISTEN_PORT}`,
    DSH_GEN_CONTROL_TOKEN: CONTROL_TOKEN,
    DSH_GEN_ROLE: role,
  }

  log(`Spawning Gen ${genId} (role=${role}) on 127.0.0.1:${port}`)
  const proc = spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  // Reject failed spawns before registering a child without a PID.
  await once(proc, 'spawn')
  const gen = {
    genId,
    pid: proc.pid,
    port,
    state: 'starting',
    activeWs: 0,
    activeStreams: 0,
    activeHttp: 0,
    activeUnaryHttp: 0,
    startedAt: new Date().toISOString(),
    drainedAt: null,
    retiredAt: null,
    exitCode: null,
    proc,
    idleSince: null,
    noRunningSessionsSince: null,
    wsSockets: new Set(),
    retiring: false,
    monitorInterval: null,
    killTimer: null,
    graceTimeoutMs: DEFAULT_GRACE_MS,
    drainPolicy: DEFAULT_DRAIN_POLICY,
    graceDeadlineAt: null,
    graceArmedAt: null,
    graceArmedByGenId: null,
    runningSessions: null,
    runningSessionIds: null,
    heldSessionIds: null,
    pendingAdmissions: 0,
    lastDrainProbeOk: false,
    lastDrainProbeAt: 0,
    lastDrainProbeStartedAt: 0,
    lastDrainProbeAttemptAt: 0,
    lastUnaryHttpCompletedAt: 0,
    drainProbeInFlight: false,
    drainProbeUnsupported: false,
    drainPhase: 'active',
    storageWritesDrained: true,
  }
  generations.set(genId, gen)

  const prefix = `[gen-${genId}:pid-${proc.pid}] `
  // Track this child's output before forwarding it to the shared log. A marker
  // may straddle chunks, and an older generation can still be writing.
  gen.debugMarker = false
  for (const stream of [proc.stdout, proc.stderr]) {
    let tail = ''
    stream.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      const combined = tail + text
      if (combined.includes(DEBUG_MARKER)) gen.debugMarker = true
      tail = combined.slice(1 - DEBUG_MARKER.length)
      demoLogStream?.write(prefix + text)
    })
  }

  proc.on('exit', (code, signal) => {
    gen.exitCode = code ?? signal ?? null
    if (gen.monitorInterval) {
      clearInterval(gen.monitorInterval)
      gen.monitorInterval = null
    }
    if (gen.killTimer) {
      clearTimeout(gen.killTimer)
      gen.killTimer = null
    }
    const prevState = gen.state
    gen.state = 'retired'
    gen.retiredAt = new Date().toISOString()
    log(`Gen ${gen.genId} (pid=${gen.pid}) exited (code=${code}, signal=${signal}, prevState=${prevState})`)
    pruneRetiredGenerations()
    if (prevState === 'draining' && activeGen && activeGen !== gen && !shuttingDown) {
      void syncDrainingOwnersToActiveGen()
    }

    if (shuttingDown || activeGen !== gen) return
    activeGen = null
    try {
      rmSync(ACTIVE_PID_FILE, { force: true })
      if (code === 233 && !existsSync(CHECKPOINT_FILE)) {
        writeFileSync(CHECKPOINT_FILE, JSON.stringify({
          version: 1, exitCode: 233, mode: 'shell-reboot-233',
          recordedBy: 'gateway.mjs', timestamp: new Date().toISOString(),
        }, null, 2) + '\n')
      }
    } catch (err) {
      log(`Failed to update gateway files after Gen ${genId} exited: ${err.message}`)
    }
    recoverActiveGeneration(gen)
  })

  return gen
}

export function httpRequestJson(port, method, path, headers = {}, bodyObj = null, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let gotResponse = false
    const resolveOnce = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const rejectOnce = (err) => {
      if (settled) return
      settled = true
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        timeout: timeoutMs,
        headers: {
          ...(payload !== null
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        gotResponse = true
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', rejectOnce)
        res.on('aborted', () => {
          rejectOnce(new Error(`HTTP response aborted prematurely for ${method} ${path}`))
        })
        res.on('close', () => {
          if (!res.complete) {
            rejectOnce(new Error(`HTTP response closed before end for ${method} ${path}`))
          }
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            // non-JSON response
          }
          resolveOnce({ status: res.statusCode || 0, text, json })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms`))
    })
    req.on('error', rejectOnce)
    req.on('close', () => {
      if (!gotResponse) {
        rejectOnce(new Error(`HTTP request closed before response for ${method} ${path}`))
      }
    })
    if (payload !== null) req.write(payload)
    req.end()
  })
}

export function validateReadyResponse(
  res,
  { requireHealthyEntries = false, requireCoreServices = false } = {},
) {
  if (!res || res.status !== 200 || res.json?.ok !== true) {
    return {
      ready: false,
      fatal: false,
      failedEntries: [],
      coreServicesReady: null,
      missingCoreServices: [],
      error: `HTTP ${res?.status ?? 0}`,
    }
  }
  const failedEntries = Array.isArray(res.json?.failedEntries)
    ? res.json.failedEntries.filter((id) => typeof id === 'string' && id.trim())
    : []
  const coreServicesReady =
    typeof res.json?.coreServicesReady === 'boolean' ? res.json.coreServicesReady : null
  const missingCoreServices = Array.isArray(res.json?.missingCoreServices)
    ? res.json.missingCoreServices.filter((id) => typeof id === 'string' && id.trim())
    : []
  if (failedEntries.length > 0 && requireHealthyEntries) {
    return {
      ready: false,
      fatal: true,
      failedEntries,
      coreServicesReady,
      missingCoreServices,
      error: `candidate reported failedEntries: ${failedEntries.join(', ')}`,
    }
  }
  if (requireCoreServices && coreServicesReady === false) {
    return {
      ready: false,
      fatal: false,
      failedEntries,
      coreServicesReady,
      missingCoreServices,
      error: `waiting for core services: ${missingCoreServices.join(', ') || 'unknown'}`,
    }
  }
  return {
    ready: true,
    fatal: false,
    failedEntries,
    coreServicesReady,
    missingCoreServices,
    error: null,
  }
}

function normalizeRunningSessionIds(ids) {
  if (!Array.isArray(ids)) return null
  const out = new Set()
  for (const id of ids) {
    if (typeof id === 'string' && id.trim().length > 0) out.add(id.trim())
  }
  return out
}

function invalidateDrainSnapshot(gen) {
  if (!gen) return
  gen.runningSessions = null
  gen.runningSessionIds = null
  gen.heldSessionIds = null
  gen.pendingAdmissions = 0
  gen.lastDrainProbeOk = false
}

function applyDrainSnapshot(
  gen,
  { runningSessions = null, runningSessionIds = null, heldSessionIds = null, pendingAdmissions = 0 } = {},
  now = Date.now(),
) {
  if (!gen) return false
  if (typeof runningSessions !== 'number' || !Number.isInteger(runningSessions) || runningSessions < 0) {
    invalidateDrainSnapshot(gen)
    return false
  }
  const normalizedIds =
    runningSessionIds instanceof Set ? new Set(runningSessionIds) : normalizeRunningSessionIds(runningSessionIds)
  if (normalizedIds !== null && normalizedIds.size !== runningSessions) {
    // Cardinality mismatch between runningSessions count and deduplicated ids -> fail closed.
    invalidateDrainSnapshot(gen)
    return false
  }
  const normalizedHeld =
    heldSessionIds instanceof Set ? new Set(heldSessionIds) : normalizeRunningSessionIds(heldSessionIds)
  gen.runningSessions = runningSessions
  gen.runningSessionIds = normalizedIds
  gen.heldSessionIds = normalizedHeld
  gen.pendingAdmissions =
    typeof pendingAdmissions === 'number' && Number.isInteger(pendingAdmissions) && pendingAdmissions >= 0
      ? pendingAdmissions
      : 0
  gen.lastDrainProbeOk = true
  gen.lastDrainProbeAt = now
  return true
}

export function validateDrainResponse(res, expectedRolloutId = null) {
  if (!res) {
    return {
      ok: false,
      draining: false,
      rolledBack: false,
      phase: 'unknown',
      admissionsDrained: null,
      storageWritesDrained: null,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions: 0,
      error: 'drain endpoint returned no response',
    }
  }
  if (res.status === 409 && res.json && res.json.draining === false) {
    return {
      ok: false,
      draining: false,
      rolledBack: true,
      phase: typeof res.json.phase === 'string' ? res.json.phase : 'active',
      admissionsDrained: false,
      storageWritesDrained: true,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions:
        typeof res.json.pendingAdmissions === 'number' && Number.isInteger(res.json.pendingAdmissions) && res.json.pendingAdmissions >= 0
          ? res.json.pendingAdmissions
          : 0,
      error:
        res.json.error?.message ||
        res.json.error ||
        'drain endpoint rolled back during closing-admissions',
    }
  }
  if (res.status !== 200) {
    return {
      ok: false,
      draining: false,
      rolledBack: false,
      phase: 'unknown',
      admissionsDrained: null,
      storageWritesDrained: null,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions: 0,
      error: `drain endpoint returned HTTP ${res.status ?? 0}`,
    }
  }
  if (!res.json || res.json.ok !== true || res.json.draining !== true) {
    return {
      ok: false,
      draining: false,
      rolledBack: false,
      phase: typeof res.json?.phase === 'string' ? res.json.phase : 'active',
      admissionsDrained: typeof res.json?.admissionsDrained === 'boolean' ? res.json.admissionsDrained : null,
      storageWritesDrained: typeof res.json?.storageWritesDrained === 'boolean' ? res.json.storageWritesDrained : null,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions: 0,
      error: `drain endpoint did not confirm draining state (body=${String(res.text || '').slice(0, 200)})`,
    }
  }
  if (
    expectedRolloutId &&
    res.json.rolloutId !== undefined &&
    res.json.rolloutId !== null &&
    res.json.rolloutId !== expectedRolloutId
  ) {
    return {
      ok: false,
      draining: false,
      rolledBack: false,
      phase: typeof res.json.phase === 'string' ? res.json.phase : 'unknown',
      admissionsDrained: null,
      storageWritesDrained: null,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions: 0,
      error: `drain endpoint rolloutId mismatch (expected=${expectedRolloutId}, got=${String(res.json.rolloutId)})`,
    }
  }
  const rawRunningSessions =
    typeof res.json.runningSessions === 'number' && Number.isInteger(res.json.runningSessions) && res.json.runningSessions >= 0
      ? res.json.runningSessions
      : null
  const normalizedIds = normalizeRunningSessionIds(res.json.runningSessionIds)
  const cardinalityMismatch =
    normalizedIds !== null && rawRunningSessions !== null && normalizedIds.size !== rawRunningSessions
  // Fail closed on cardinality mismatch: discard BOTH runningSessions and runningSessionIds.
  const runningSessions = cardinalityMismatch ? null : rawRunningSessions
  const runningSessionIds =
    !cardinalityMismatch && normalizedIds !== null ? [...normalizedIds] : null
  const normalizedHeld = normalizeRunningSessionIds(res.json.heldSessionIds)
  const heldSessionIds = normalizedHeld !== null ? [...normalizedHeld] : null
  const pendingAdmissions =
    typeof res.json.pendingAdmissions === 'number' && Number.isInteger(res.json.pendingAdmissions) && res.json.pendingAdmissions >= 0
      ? res.json.pendingAdmissions
      : 0

  if (res.json.admissionsDrained === false) {
    return {
      ok: false,
      draining: true,
      rolledBack: false,
      phase: typeof res.json.phase === 'string' ? res.json.phase : 'draining',
      admissionsDrained: false,
      storageWritesDrained: typeof res.json.storageWritesDrained === 'boolean' ? res.json.storageWritesDrained : true,
      runningSessions: null,
      runningSessionIds: null,
      heldSessionIds: null,
      pendingAdmissions,
      error: 'drain endpoint timed out waiting for in-flight session admissions to complete',
    }
  }
  if (res.json.storageWritesDrained === false) {
    return {
      ok: false,
      draining: true,
      rolledBack: false,
      phase: typeof res.json.phase === 'string' ? res.json.phase : 'draining-storage',
      admissionsDrained: true,
      storageWritesDrained: false,
      runningSessions,
      runningSessionIds,
      heldSessionIds,
      pendingAdmissions,
      error: 'drain endpoint timed out waiting for in-flight storage writes to drain',
    }
  }
  return {
    ok: true,
    draining: true,
    rolledBack: false,
    phase: typeof res.json.phase === 'string' ? res.json.phase : 'draining',
    admissionsDrained: true,
    storageWritesDrained: true,
    runningSessions,
    runningSessionIds,
    heldSessionIds,
    pendingAdmissions,
    error: null,
  }
}

export async function waitForReady(
  gen,
  timeoutMs = READY_TIMEOUT_MS,
  {
    requireHealthyEntries = false,
    requireCoreServices = false,
    requestJson = httpRequestJson,
    pollIntervalMs = 250,
  } = {},
) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    if (gen.state === 'retired') {
      throw new Error(`Gen ${gen.genId} exited prematurely (code=${gen.exitCode}) before becoming ready`)
    }
    let res = null
    try {
      res = await requestJson(
        gen.port,
        'GET',
        '/api/dsh-kernel-console.session',
        { host: `127.0.0.1:${gen.port}` },
        null,
        2000,
      )
    } catch {
      // still booting
      res = null
    }
    if (res) {
      const check = validateReadyResponse(res, { requireHealthyEntries, requireCoreServices })
      lastError = check.error
      if (check.fatal) {
        throw new Error(`Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}) failed readiness check: ${check.error}`)
      }
      if (check.ready) {
        if (check.failedEntries.length > 0) {
          log(
            `Warning: Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}) became ready with failedEntries=[${check.failedEntries.join(', ')}]`,
          )
        } else {
          log(`Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}) is READY`)
        }
        return check
      }
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw new Error(
    `Timed out waiting for Gen ${gen.genId} on port ${gen.port} to become ready${lastError ? ` (last=${lastError})` : ''}`,
  )
}

// Standalone probes lack the gateway's per-child streams. Inspect only new
// bytes and reject missing or rotated logs instead of reporting a clean run.
async function hasDebugMarker(path, before) {
  const after = statSync(path)
  if (!before || before.ino !== after.ino || before.dev !== after.dev || before.size > after.size) {
    throw new Error('Probe log unavailable or rotated')
  }
  let tail = ''
  for await (const chunk of createReadStream(path, { start: before.size, encoding: 'utf8' })) {
    const combined = tail + chunk
    if (combined.includes(DEBUG_MARKER)) return true
    tail = combined.slice(1 - DEBUG_MARKER.length)
  }
  return false
}

export async function generationRpc(
  port,
  method,
  args = {},
  timeoutMs = ROLLOUT_PROBE_RPC_TIMEOUT_MS,
  requestJson = httpRequestJson,
) {
  const rpcId = `gateway-probe-${randomBytes(8).toString('hex')}`
  const response = await requestJson(
    port,
    'POST',
    `/api/${method}`,
    { host: `127.0.0.1:${port}` },
    { type: 'client-request', rpcId, method, payload: { args } },
    timeoutMs,
  )
  if (response.status !== 200 || response.json?.rpcId !== rpcId || response.json?.result?.ok !== true) {
    const error = response.json?.result?.error
    throw new Error(`${method} failed: ${error?.message || `HTTP ${response.status}`}`)
  }
  return response.json.result.value
}

/** Verify a real turn against a fresh challenge, then archive the disposable session. */
async function runDisposablePrompt(gen, { provider, model, rpc, deadline, rpcTimeoutMs, now }) {
  const call = (method, request) => {
    const remaining = deadline - now()
    if (remaining <= 0) throw new Error('prompt probe timed out')
    if (gen.retiring || gen.state === 'retired') throw new Error('candidate exited during prompt probe')
    return rpc(gen.port, method, { request }, Math.min(rpcTimeoutMs, remaining))
  }
  const created = await call('session/create', { cwd: '/tmp', agentPreset: 'standard' })
  const sessionId = created?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('session/create returned no sessionId')

  const requestId = 'gateway-rollout-probe-' + randomBytes(12).toString('hex')
  const challenge = 'DSH_OK_' + randomBytes(8).toString('hex')
  let receipt
  try {
    const { selected } = await call('session/selectModel', { sessionId, provider, model })
    if (selected?.provider !== provider || selected?.model !== model) throw new Error('probe route mismatch')
    const response = await call('session/prompt', {
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Connectivity probe. Reply with exactly ' + challenge + ' and nothing else. Do not use tools.' }],
      clientTimeZone: 'UTC',
    })
    if (response?.accepted !== true) throw new Error('probe prompt was not accepted')
    while (now() < deadline) {
      const page = await call('session/events', { address: { kind: 'session', sessionId }, maxMessages: 200 })
      const events = page.records.map(record => record.event).filter(Boolean)
      const end = events.find(e => e.type === 'turn/end')
      if (!end) {
        await new Promise(resolve => setTimeout(resolve, 500))
        continue
      }

      const turn = end.data?.turn
      const reason = end.data?.reason?.kind
      if (reason !== 'completed') throw new Error('probe turn ended with ' + (reason || 'unknown reason'))
      const start = events.find(e => e.type === 'turn/start' && e.data.turn === turn)
      const step = events.find(e => e.type === 'step/start' && e.data.turn === turn)
      const input = events.find(e => e.type === 'user/message' && e.data.source?.rpcId === requestId)
      const reply = events.findLast(e => e.type === 'assistant/message' && e.data.turn === turn)
      const sequence = [start?.seq, step?.seq, input?.seq, reply?.seq, end.seq]
      if (!Number.isInteger(turn) || !sequence.every((seq, i) => Number.isInteger(seq) && (!i || seq > sequence[i - 1]))) {
        throw new Error('missing or out-of-order probe turn events')
      }
      const { content, source } = reply.data.message
      const output = content.filter(block => block.type === 'text').map(block => block.text).join('')
      if (source?.provider !== provider || source?.model !== model || output.trim() !== challenge) {
        throw new Error('probe reply or provider mismatch')
      }
      receipt = {
        sessionId, provider, model, turn, turnStart: start.seq, stepStart: step.seq,
        input: input.seq, reply: reply.seq, turnEnd: end.seq, reason, matchingReply: true,
      }
      break
    }
    if (!receipt || now() >= deadline) throw new Error('prompt probe timed out')
  } finally {
    // Cleanup gets its own bounded window even when the prompt exhausted its deadline.
    const archived = await rpc(gen.port, 'workspace/archiveSession', {
      request: { sessionId, stopActivity: true },
    }, rpcTimeoutMs)
    if (!archived?.archivedSessionIds?.includes(sessionId)) throw new Error('probe session was not archived')
  }
  return { ...receipt, archived: true }
}

export async function probeCandidateGeneration(
  gen,
  {
    timeoutMs = ROLLOUT_PROBE_TIMEOUT_MS,
    rpcTimeoutMs = ROLLOUT_PROBE_RPC_TIMEOUT_MS,
    provider = ROLLOUT_PROBE_PROVIDER,
    model = ROLLOUT_PROBE_MODEL,
    controlToken = CONTROL_TOKEN,
    requestJson = httpRequestJson,
    rpc = (port, method, args, timeout) => generationRpc(port, method, args, timeout, requestJson),
    now = () => Date.now(),
    logPath = DEMO_LOG_FILE,
  } = {},
) {
  if (!gen || gen.state === 'retired' || gen.retiring) {
    const probe = { ok: false, stage: 'alive', error: 'candidate is not alive for rollout probe' }
    throw Object.assign(new Error(`candidate probe failed: ${probe.error}`), { probe })
  }
  const startedAt = now()
  const logStart = gen.debugMarker === undefined ? statSync(logPath, { throwIfNoEntry: false }) : null
  const deadline = startedAt + timeoutMs

  // 1. Read-only SessionController RPC: proves typertGateway -> active sessionController
  //    works end-to-end with zero disk writes, zero session.lock fds, and zero LLM calls.
  let modelCatalogOk = false
  let modelCatalogError = null
  while (now() < deadline) {
    try {
      const remaining = Math.max(1000, Math.min(rpcTimeoutMs, deadline - now()))
      await rpc(gen.port, 'session/modelCatalog', {}, remaining)
      modelCatalogOk = true
      modelCatalogError = null
      break
    } catch (err) {
      modelCatalogError = err instanceof Error ? err.message : String(err)
      if (!/unavailable|ECONNREFUSED/i.test(modelCatalogError)) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (!modelCatalogOk) {
    const probe = {
      ok: false,
      stage: 'modelCatalog',
      modelCatalogOk: false,
      error: modelCatalogError || 'session/modelCatalog timed out',
      elapsedMs: now() - startedAt,
    }
    throw Object.assign(new Error(`candidate probe failed (modelCatalog): ${probe.error}`), { probe })
  }

  // 2. Zero-LLM in-process agent/pre-step waterfall probe: catches any plugin listener
  //    that omits `return next()` or throws during pre-step across all loaded plugins.
  let preStepOk = false
  let preStepError = null
  let preStepDetail = null
  try {
    const remaining = Math.max(1000, Math.min(rpcTimeoutMs, deadline - now()))
    const res = await requestJson(
      gen.port,
      'POST',
      '/api/dsh-kernel-console.internal.probe-prestep',
      {
        host: `127.0.0.1:${gen.port}`,
        'x-dsh-gen-control-token': controlToken,
      },
      {},
      remaining,
    )
    preStepDetail = res?.json ?? null
    if (res?.status === 200 && res.json?.ok === true) {
      preStepOk = true
    } else {
      preStepError = res?.json?.error?.message || res?.json?.error || `HTTP ${res?.status ?? 0}`
    }
  } catch (err) {
    preStepError = err instanceof Error ? err.message : String(err)
  }
  if (!preStepOk) {
    const probe = {
      ok: false,
      stage: 'pre-step',
      modelCatalogOk: true,
      preStepOk: false,
      preStepDetail,
      error: preStepError || 'agent/pre-step probe failed',
      elapsedMs: now() - startedAt,
    }
    throw Object.assign(new Error(`candidate probe failed (pre-step): ${probe.error}`), { probe })
  }

  // Fail closed on RPC rejection, missing user content, or a completed but
  // unrelated reply. Never retry a mutating RPC after an ambiguous timeout.
  let fullPromptResult
  try {
    fullPromptResult = await runDisposablePrompt(gen, { provider, model, rpc, deadline, rpcTimeoutMs, now })
  } catch (error) {
    const probe = { ok: false, stage: 'full-prompt', modelCatalogOk, preStepOk, error: error.message, elapsedMs: now() - startedAt }
    throw Object.assign(new Error(`candidate probe failed (full-prompt): ${error.message}`, { cause: error }), { probe })
  }

  const debugMarker = logStart === null ? gen.debugMarker : await hasDebugMarker(logPath, logStart)
  const result = {
    ok: !debugMarker,
    mode: 'full-prompt',
    modelCatalogOk,
    preStepOk,
    preStepDetail,
    fullPrompt: fullPromptResult,
    debugMarker,
    elapsedMs: now() - startedAt,
  }
  if (debugMarker) {
    throw Object.assign(new Error(`candidate probe failed: detected [agent-debug] marker in child log`), { probe: result })
  }
  return result
}

function markGenDraining(
  gen,
  runningSessions,
  runningSessionIds = null,
  { heldSessionIds = null, pendingAdmissions = 0 } = {},
) {
  gen.state = 'draining'
  gen.drainedAt = new Date().toISOString()
  gen.idleSince = null
  gen.noRunningSessionsSince = null
  gen.drainProbeUnsupported = false
  gen.drainPhase = 'draining'
  gen.storageWritesDrained = true
  const now = Date.now()
  if (applyDrainSnapshot(gen, { runningSessions, runningSessionIds, heldSessionIds, pendingAdmissions }, now)) {
    gen.lastDrainProbeAttemptAt = now
    gen.lastDrainProbeStartedAt = now
  } else {
    gen.lastDrainProbeAt = 0
    gen.lastDrainProbeAttemptAt = 0
    gen.lastDrainProbeStartedAt = 0
  }
}

async function reconcileDrainStateViaProbe(gen, requestJson, controlToken) {
  try {
    const probeRes = await requestJson(
      gen.port,
      'GET',
      '/api/dsh-kernel-console.internal.drain-status',
      {
        host: `127.0.0.1:${gen.port}`,
        'x-dsh-gen-control-token': controlToken,
      },
      null,
      2000,
    )
    if (probeRes && (probeRes.status === 200 || probeRes.status === 503) && probeRes.json && typeof probeRes.json.draining === 'boolean') {
      const rawRunningSessions =
        probeRes.status === 200 &&
        typeof probeRes.json.runningSessions === 'number' &&
        Number.isInteger(probeRes.json.runningSessions) &&
        probeRes.json.runningSessions >= 0
          ? probeRes.json.runningSessions
          : null
      const normalizedIds = probeRes.status === 200 ? normalizeRunningSessionIds(probeRes.json.runningSessionIds) : null
      const cardinalityMismatch =
        normalizedIds !== null && rawRunningSessions !== null && normalizedIds.size !== rawRunningSessions
      const runningSessions = cardinalityMismatch ? null : rawRunningSessions
      const runningSessionIds =
        !cardinalityMismatch && normalizedIds !== null ? [...normalizedIds] : null
      const normalizedHeld = probeRes.status === 200 ? normalizeRunningSessionIds(probeRes.json.heldSessionIds) : null
      const heldSessionIds = normalizedHeld !== null ? [...normalizedHeld] : null
      const pendingAdmissions =
        probeRes.status === 200 &&
        typeof probeRes.json.pendingAdmissions === 'number' &&
        Number.isInteger(probeRes.json.pendingAdmissions) &&
        probeRes.json.pendingAdmissions >= 0
          ? probeRes.json.pendingAdmissions
          : 0
      const drainPhase =
        typeof probeRes.json.drainPhase === 'string'
          ? probeRes.json.drainPhase
          : probeRes.json.draining
            ? 'draining'
            : 'active'
      const storageWritesDrained =
        typeof probeRes.json.storageWritesDrained === 'boolean'
          ? probeRes.json.storageWritesDrained
          : drainPhase !== 'draining-storage'
      return {
        known: true,
        draining: probeRes.json.draining,
        drainPhase,
        rolloutId: probeRes.json.rolloutId ?? null,
        storageWritesDrained,
        runningSessions,
        runningSessionIds,
        heldSessionIds,
        pendingAdmissions,
      }
    }
    return { known: false, error: `unexpected drain-status HTTP ${probeRes?.status ?? 0}` }
  } catch (err) {
    return { known: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function abortDrainingViaHttp(gen, rolloutId, requestJson, controlToken) {
  try {
    const res = await requestJson(
      gen.port,
      'POST',
      '/api/dsh-kernel-console.internal.drain-abort',
      {
        host: `127.0.0.1:${gen.port}`,
        'x-dsh-gen-control-token': controlToken,
      },
      { rolloutId },
      2000,
    )
    if (res && (res.status === 200 || res.status === 409) && res.json && typeof res.json.draining === 'boolean') {
      return {
        known: true,
        aborted: res.json.aborted === true,
        draining: res.json.draining,
        phase: typeof res.json.phase === 'string' ? res.json.phase : (res.json.draining ? 'draining' : 'active'),
        storageWritesDrained:
          typeof res.json.storageWritesDrained === 'boolean'
            ? res.json.storageWritesDrained
            : res.json.phase !== 'draining-storage',
      }
    }
    if (res && res.status === 404) {
      return { known: false, unsupported: true, error: 'drain-abort unsupported (404)' }
    }
    return { known: false, error: `unexpected drain-abort HTTP ${res?.status ?? 0}` }
  } catch (err) {
    return { known: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function notifyDraining(
  gen,
  reason = 'gateway-rollout',
  {
    rolloutId = randomBytes(8).toString('hex'),
    admissionDrainTimeoutMs = DRAIN_ADMISSION_TIMEOUT_MS,
    storageDrainTimeoutMs = DRAIN_STORAGE_TIMEOUT_MS,
    httpTimeoutMs = Math.max(DRAIN_HTTP_TIMEOUT_MS, admissionDrainTimeoutMs + storageDrainTimeoutMs + 3_000),
    storageReconcileTimeoutMs = DRAIN_STORAGE_RECONCILE_MAX_MS,
    storageReconcilePollMs = 150,
    requestJson = httpRequestJson,
    controlToken = CONTROL_TOKEN,
    reconcileProbe = (target) => reconcileDrainStateViaProbe(target, requestJson, controlToken),
    abortDrain = (target, rid) => abortDrainingViaHttp(target, rid, requestJson, controlToken),
  } = {},
) {
  if (!gen || gen.state === 'retired') {
    return { ok: true, skipped: true, reason: 'already-retired' }
  }

  const waitForCommittedStorageDrain = async (initialState) => {
    if (initialState.storageWritesDrained !== false && initialState.drainPhase !== 'draining-storage') {
      return initialState
    }
    const deadline = Date.now() + storageReconcileTimeoutMs
    let latest = initialState
    while (Date.now() < deadline) {
      if (gen.state === 'retired') {
        return { exited: true }
      }
      await new Promise((r) => setTimeout(r, storageReconcilePollMs))
      if (gen.state === 'retired') {
        return { exited: true }
      }
      const probed = await reconcileProbe(gen)
      if (probed.known && probed.draining === true) {
        latest = probed
        if (probed.storageWritesDrained !== false && probed.drainPhase !== 'draining-storage') {
          return probed
        }
      }
    }
    const err = new Error(
      `Gen ${gen.genId} committed draining mode but in-flight storage writes did not finish within ${storageReconcileTimeoutMs}ms`,
    )
    err.drainCommittedStoragePending = true
    err.rolloutId = rolloutId
    err.runningSessions = latest.runningSessions ?? null
    err.runningSessionIds = latest.runningSessionIds ?? null
    err.heldSessionIds = latest.heldSessionIds ?? null
    err.pendingAdmissions = latest.pendingAdmissions ?? 0
    throw err
  }

  let res = null
  let failureMsg = null
  let isAmbiguousTransportError = false
  try {
    res = await requestJson(
      gen.port,
      'POST',
      '/api/dsh-kernel-console.internal.drain',
      {
        host: `127.0.0.1:${gen.port}`,
        'x-dsh-gen-control-token': controlToken,
      },
      { reason, rolloutId, admissionDrainTimeoutMs, storageDrainTimeoutMs },
      httpTimeoutMs,
    )
  } catch (err) {
    isAmbiguousTransportError = true
    failureMsg = err instanceof Error ? err.message : String(err)
  }

  if (!isAmbiguousTransportError) {
    const check = validateDrainResponse(res, rolloutId)
    if (check.ok) {
      markGenDraining(gen, check.runningSessions, check.runningSessionIds, {
        heldSessionIds: check.heldSessionIds,
        pendingAdmissions: check.pendingAdmissions,
      })
      log(`Notified Gen ${gen.genId} to enter draining (status=${res.status}, runningSessions=${check.runningSessions ?? 'unknown'})`)
      return { ok: true, draining: true, runningSessions: check.runningSessions, runningSessionIds: check.runningSessionIds }
    }
    if (check.rolledBack) {
      const err = new Error(`Gen ${gen.genId} cleanly rolled back Phase-1 drain and remains active: ${check.error}`)
      err.oldGenStillActive = true
      log(`Info: ${err.message}; aborting cutover cleanly without locking oldGen`)
      throw err
    }
    if (check.draining === true && check.storageWritesDrained === false) {
      log(`Gen ${gen.genId} entered Phase-2 draining with storage writes still flushing; waiting for storage drain before cutover`)
      const settled = await waitForCommittedStorageDrain(check)
      if (settled.exited) {
        return { ok: true, skipped: true, reason: 'exited-during-storage-drain' }
      }
      markGenDraining(gen, settled.runningSessions, settled.runningSessionIds, {
        heldSessionIds: settled.heldSessionIds,
        pendingAdmissions: settled.pendingAdmissions,
      })
      return {
        ok: true,
        draining: true,
        storageWaited: true,
        runningSessions: settled.runningSessions,
        runningSessionIds: settled.runningSessionIds,
      }
    }
    failureMsg = check.error
  }

  if (gen.state === 'retired') {
    log(`Gen ${gen.genId} exited while sending drain notification (${failureMsg}); continuing rollout`)
    return { ok: true, skipped: true, reason: 'exited-during-drain' }
  }

  // On transport timeout/disconnect, reconcile oldGen's actual drain phase before
  // deciding whether to roll back Phase 1 (keeping oldGen writable) or finish cutover.
  if (isAmbiguousTransportError) {
    const reconciled = await reconcileProbe(gen)
    if (gen.state === 'retired') {
      log(`Gen ${gen.genId} exited during drain reconciliation (${failureMsg}); continuing rollout`)
      return { ok: true, skipped: true, reason: 'exited-during-drain' }
    }
    if (reconciled.known && reconciled.drainPhase === 'closing-admissions') {
      const aborted = await abortDrain(gen, rolloutId)
      if (gen.state === 'retired') {
        return { ok: true, skipped: true, reason: 'exited-during-drain-abort' }
      }
      if (aborted.known && aborted.aborted && !aborted.draining) {
        const err = new Error(
          `Aborted Gen ${gen.genId} reversible Phase-1 drain after "${failureMsg}"; oldGen restored to active`,
        )
        err.oldGenStillActive = true
        log(`Info: ${err.message}`)
        throw err
      }
      if (aborted.known && aborted.draining === true) {
        const settled = await waitForCommittedStorageDrain(aborted)
        if (settled.exited) return { ok: true, skipped: true, reason: 'exited-during-storage-drain' }
        markGenDraining(gen, settled.runningSessions ?? null, settled.runningSessionIds ?? null, {
          heldSessionIds: settled.heldSessionIds ?? null,
          pendingAdmissions: settled.pendingAdmissions ?? 0,
        })
        return {
          ok: true,
          draining: true,
          reconciledViaProbe: true,
          runningSessions: settled.runningSessions ?? null,
          runningSessionIds: settled.runningSessionIds ?? null,
        }
      }
      const err = new Error(
        `Failed to abort Gen ${gen.genId} closing-admissions phase after "${failureMsg}" (${aborted.error || 'unknown'})`,
      )
      err.drainStateUnknown = true
      throw err
    }
    if (reconciled.known && reconciled.draining === true) {
      const settled = await waitForCommittedStorageDrain(reconciled)
      if (settled.exited) {
        return { ok: true, skipped: true, reason: 'exited-during-storage-drain' }
      }
      markGenDraining(gen, settled.runningSessions, settled.runningSessionIds, {
        heldSessionIds: settled.heldSessionIds,
        pendingAdmissions: settled.pendingAdmissions,
      })
      log(
        `Reconciled Gen ${gen.genId} via drain-status after "${failureMsg}": draining=true, runningSessions=${settled.runningSessions ?? 'unknown'}`,
      )
      return {
        ok: true,
        draining: true,
        reconciledViaProbe: true,
        runningSessions: settled.runningSessions,
        runningSessionIds: settled.runningSessionIds,
      }
    }
    if (reconciled.known && reconciled.draining === false) {
      // Poison rolloutId best-effort so a delayed in-flight POST cannot flip oldGen later.
      const aborted = await abortDrain(gen, rolloutId)
      if (aborted.known && aborted.draining === true) {
        const settled = await waitForCommittedStorageDrain(aborted)
        if (settled.exited) return { ok: true, skipped: true, reason: 'exited-during-storage-drain' }
        markGenDraining(gen, settled.runningSessions ?? null, settled.runningSessionIds ?? null, {
          heldSessionIds: settled.heldSessionIds ?? null,
          pendingAdmissions: settled.pendingAdmissions ?? 0,
        })
        return {
          ok: true,
          draining: true,
          reconciledViaProbe: true,
          runningSessions: settled.runningSessions ?? null,
          runningSessionIds: settled.runningSessionIds ?? null,
        }
      }
      log(
        `Confirmed Gen ${gen.genId} is NOT draining after "${failureMsg}"; aborting cutover cleanly to keep oldGen active`,
      )
      const err = new Error(`Failed to notify Gen ${gen.genId} to enter draining (confirmed still active): ${failureMsg}`)
      err.oldGenStillActive = true
      throw err
    }
    const err = new Error(
      `Failed to notify Gen ${gen.genId} to enter draining (${failureMsg}); drain-status reconciliation inconclusive (${reconciled.error || 'unknown'})`,
    )
    err.drainStateUnknown = true
    log(`Error: ${err.message}; aborting cutover without marking oldGen drained`)
    throw err
  }

  log(`Error: Gen ${gen.genId} did not confirm draining (${failureMsg}); aborting cutover to prevent split-brain`)
  throw new Error(`Gen ${gen.genId} refused or failed draining: ${failureMsg}`)
}

export async function probeGenDrainStatus(
  gen,
  {
    requestJson = httpRequestJson,
    controlToken = CONTROL_TOKEN,
    onUpdated = () => { void syncDrainingOwnersToActiveGen({ requestJson, controlToken }) },
  } = {},
) {
  if (!gen || gen.state === 'retired' || gen.retiring) {
    return
  }
  if (gen.drainProbeInFlight) {
    if (gen.drainProbePromise) return await gen.drainProbePromise
    return
  }
  gen.drainProbeInFlight = true
  const probeStartedAt = Date.now()
  gen.lastDrainProbeAttemptAt = probeStartedAt
  const run = (async () => {
    try {
      const res = await requestJson(
        gen.port,
        'GET',
        '/api/dsh-kernel-console.internal.drain-status',
        {
          host: `127.0.0.1:${gen.port}`,
          'x-dsh-gen-control-token': controlToken,
        },
        null,
        2000,
      )
      if (res.status === 404) {
        const wasUnsupported = Boolean(gen.drainProbeUnsupported)
        gen.drainProbeUnsupported = true
        invalidateDrainSnapshot(gen)
        if (!wasUnsupported) {
          log(`Gen ${gen.genId} does not expose internal.drain-status (404); falling back to canonical session.lock tracking (re-probing periodically)`)
        }
        return
      }
      if (res.status === 200 && res.json && typeof res.json.runningSessions === 'number') {
        const recovered = Boolean(gen.drainProbeUnsupported)
        gen.drainProbeUnsupported = false
        const applied = applyDrainSnapshot(
          gen,
          {
            runningSessions: res.json.runningSessions,
            runningSessionIds: res.json.runningSessionIds,
            heldSessionIds: res.json.heldSessionIds,
            pendingAdmissions: res.json.pendingAdmissions,
          },
          Date.now(),
        )
        if (applied) {
          gen.lastDrainProbeStartedAt = probeStartedAt
          if (typeof res.json.drainPhase === 'string') gen.drainPhase = res.json.drainPhase
          if (typeof res.json.storageWritesDrained === 'boolean') gen.storageWritesDrained = res.json.storageWritesDrained
          if (recovered) {
            log(`Gen ${gen.genId} internal.drain-status recovered after prior 404; resumed runningSessions tracking`)
          }
        }
        return
      }
      invalidateDrainSnapshot(gen)
    } catch {
      invalidateDrainSnapshot(gen)
    } finally {
      gen.lastDrainProbeAttemptAt = Date.now()
      gen.drainProbeInFlight = false
      gen.drainProbePromise = null
      if (gen.state === 'draining' && !gen.retiring && typeof onUpdated === 'function') {
        try {
          onUpdated(gen)
        } catch {
          // best-effort sync
        }
      }
    }
  })()
  gen.drainProbePromise = run
  return await run
}

function extractSessionIdFromLockTarget(target) {
  if (typeof target !== 'string' || !target.endsWith('/session.lock')) return null
  const withoutLeaf = target.slice(0, -'/session.lock'.length)
  const slash = withoutLeaf.lastIndexOf('/')
  if (slash === -1) return null
  const sid = withoutLeaf.slice(slash + 1)
  return isSafeSessionIdValue(sid) ? sid : null
}

export async function syncDrainingOwnersToActiveGen({
  active = activeGen,
  allowCandidate = false,
  genMap = generations,
  listLocks = listActiveSessionLocks,
  requestJson = httpRequestJson,
  controlToken = CONTROL_TOKEN,
  now = Date.now(),
} = {}) {
  if (!active || (!allowCandidate && active.state !== 'active') || active.state === 'retired' || active.retiring) {
    return { ok: false, skipped: true }
  }
  const candidateSessionIds = new Set()
  const ports = []
  let uncertain = false
  for (const gen of [...genMap.values()].sort((a, b) => a.genId - b.genId)) {
    if (gen === active || gen.retiring || gen.state !== 'draining') continue
    if (Number.isInteger(gen.port)) ports.push(gen.port)
    const fresh =
      !gen.drainProbeUnsupported &&
      gen.lastDrainProbeOk &&
      (now - (gen.lastDrainProbeAt || 0)) <= DRAIN_PROBE_STALE_MS
    if (fresh && gen.runningSessionIds instanceof Set) {
      for (const sid of gen.runningSessionIds) {
        if (isSafeSessionIdValue(sid)) candidateSessionIds.add(sid)
      }
    } else {
      if (!fresh || gen.runningSessions !== 0) {
        uncertain = true
      }
      const locks = listLocks(gen.pid)
      if (Array.isArray(locks)) {
        for (const target of locks) {
          const sid = extractSessionIdFromLockTarget(target)
          if (sid) candidateSessionIds.add(sid)
        }
      }
    }
  }
  const sessions = []
  for (const sid of [...candidateSessionIds].sort()) {
    const owner = resolveDrainingOwnerForSession(sid, { active, genMap, listLocks, now })
    if (!owner) continue
    sessions.push({ sessionId: sid, genId: owner.genId, port: owner.port })
  }
  try {
    const res = await requestJson(
      active.port,
      'POST',
      '/api/dsh-kernel-console.internal.draining-owners',
      {
        host: `127.0.0.1:${active.port}`,
        'x-dsh-gen-control-token': controlToken,
      },
      { sessions, uncertain, ports },
      2000,
    )
    return {
      ok: Boolean(res && res.status === 200 && res.json && res.json.ok === true),
      sessions,
      uncertain,
    }
  } catch {
    return { ok: false, sessions, uncertain }
  }
}

export function retireGeneration(
  gen,
  reason,
  { allowActive = false, isActiveGen = (g) => g === activeGen } = {},
) {
  if (!gen || gen.state === 'retired' || gen.retiring) return false
  if (!allowActive && (gen.retireLocked || isActiveGen(gen))) {
    log(
      `Error: refusing to retire Gen ${gen.genId} (pid=${gen.pid}, reason=${reason}) because it is still activeGen or locked against automatic drain retirement`,
    )
    return false
  }
  gen.retiring = true
  if (gen.monitorInterval) {
    clearInterval(gen.monitorInterval)
    gen.monitorInterval = null
  }
  if (gen.wsSockets && gen.wsSockets.size > 0) {
    for (const sock of [...gen.wsSockets]) {
      try {
        sock.destroy()
      } catch {
        // already closed
      }
    }
    gen.wsSockets.clear()
  }
  const activeLocks = listActiveSessionLocks(gen.pid).length
  log(
    `Retiring Gen ${gen.genId} (pid=${gen.pid}, reason=${reason}, activeWs=${gen.activeWs}, activeStreams=${gen.activeStreams}, activeHttp=${gen.activeHttp}, activeSessionLocks=${activeLocks}, runningSessions=${gen.runningSessions ?? 'unknown'})`,
  )
  try {
    process.kill(gen.pid, 'SIGTERM')
  } catch {
    // already gone
  }
  gen.killTimer = setTimeout(() => {
    if (gen.state !== 'retired') {
      log(`Gen ${gen.genId} (pid=${gen.pid}) did not exit after SIGTERM; sending SIGKILL`)
      try {
        process.kill(gen.pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
  }, 5000)
  gen.killTimer.unref()
  return true
}

export function checkDrainingRetire(
  gen,
  {
    probe = probeGenDrainStatus,
    retire = retireGeneration,
    listLocks = listActiveSessionLocks,
    now = Date.now(),
    isActiveGen = (g) => g === activeGen,
  } = {},
) {
  if (!gen || gen.state !== 'draining' || gen.retiring) return
  if (gen.retireLocked || isActiveGen(gen)) {
    gen.idleSince = null
    return
  }
  const drainedMs = gen.drainedAt ? now - Date.parse(gen.drainedAt) : 0
  const lastAttemptAt = gen.lastDrainProbeAttemptAt ?? gen.lastDrainProbeAt ?? 0
  // Only the FIRST probe after a unary HTTP completes bypasses the interval;
  // if that probe fails (e.g. HTTP 503), wait DRAIN_PROBE_INTERVAL_MS before retrying
  // so failed probes never spin in a tight microtask loop.
  const needsImmediatePostUnaryProbe =
    (gen.lastUnaryHttpCompletedAt || 0) > 0 &&
    lastAttemptAt < gen.lastUnaryHttpCompletedAt

  const probeIntervalMs = gen.drainProbeUnsupported
    ? DRAIN_UNSUPPORTED_REPROBE_INTERVAL_MS
    : DRAIN_PROBE_INTERVAL_MS

  if (
    !gen.drainProbeInFlight &&
    ((!gen.drainProbeUnsupported && needsImmediatePostUnaryProbe) || now - lastAttemptAt >= probeIntervalMs)
  ) {
    void probe(gen).then(() => {
      if (gen.state === 'draining' && !gen.retiring && gen.lastDrainProbeOk === true) {
        checkDrainingRetire(gen, { probe, retire, listLocks, isActiveGen })
      }
    })
  }

  const locks = listLocks(gen.pid)
  const decision = evaluateDrainRetireDecision({
    activeWs: gen.activeWs,
    activeStreams: gen.activeStreams,
    activeHttp: gen.activeHttp,
    activeUnaryHttp: gen.activeUnaryHttp ?? Math.max(0, gen.activeHttp - gen.activeStreams),
    activeSessionLocks: locks.length,
    pendingAdmissions: gen.pendingAdmissions ?? 0,
    drainProbeUnsupported: gen.drainProbeUnsupported,
    drainProbeInFlight: Boolean(gen.drainProbeInFlight),
    lastDrainProbeOk: gen.lastDrainProbeOk,
    lastDrainProbeStartedAt: gen.lastDrainProbeStartedAt ?? null,
    lastUnaryHttpCompletedAt: gen.lastUnaryHttpCompletedAt ?? 0,
    runningSessions: gen.runningSessions,
    drainedMs,
    graceTimeoutMs: gen.graceTimeoutMs,
    graceDeadlineAt: gen.graceDeadlineAt,
    idleWsGraceMs: gen.idleWsGraceMs ?? DRAIN_IDLE_WS_GRACE_MS,
    noRunningSessionsSince: gen.noRunningSessionsSince ?? null,
    idleSince: gen.idleSince,
    now,
    retireDebounceMs: RETIRE_DEBOUNCE_MS,
  })

  gen.idleSince = decision.nextIdleSince
  gen.noRunningSessionsSince = decision.nextNoRunningSessionsSince
  if (decision.action === 'retire') {
    retire(gen, decision.reason)
  }
}

/**
 * Erlang two-generation draining window enforcement:
 * - At most `maxUnlimitedDrainingGens` (default 1, i.e. 1 active + 1 old = 2 live gens)
 *   newest draining generations using `drainPolicy === 'erlang'` remain unlimited
 *   (`graceDeadlineAt = null`) while `runningSessions > 0`.
 * - Any older live draining generation pushed beyond that window (e.g. when a 3rd gen
 *   activates) enters timed shutdown starting from `now` (`now + gen.graceTimeoutMs`).
 * - Arming is monotonic: once a generation has a finite `graceDeadlineAt`, it is never
 *   disarmed or extended on subsequent rollouts.
 */
export function reconcileErlangDrainDeadlines({
  active = activeGen,
  genMap = generations,
  extraDraining = [],
  maxUnlimitedDrainingGens = MAX_UNLIMITED_DRAINING_GENS,
  now = Date.now(),
  triggerGenId = active?.genId ?? null,
} = {}) {
  const limit =
    Number.isInteger(maxUnlimitedDrainingGens) && maxUnlimitedDrainingGens >= 0
      ? maxUnlimitedDrainingGens
      : MAX_UNLIMITED_DRAINING_GENS
  const candidates = new Set(genMap.values())
  for (const extra of extraDraining) {
    if (extra) candidates.add(extra)
  }
  const liveDraining = [...candidates]
    .filter((g) => g && g !== active && g.state === 'draining' && !g.retiring && !g.retireLocked)
    .sort((a, b) => b.genId - a.genId)

  const armed = []
  for (let idx = 0; idx < liveDraining.length; idx++) {
    const g = liveDraining[idx]
    const policy = normalizeDrainPolicy(g.drainPolicy, DEFAULT_DRAIN_POLICY)
    g.drainPolicy = policy
    const alreadyArmed = typeof g.graceDeadlineAt === 'number' && Number.isFinite(g.graceDeadlineAt)
    if (alreadyArmed) continue

    const mustArm = policy === 'timed' || idx >= limit
    if (mustArm) {
      const graceMs = sanitizeGraceTimeoutMs(g.graceTimeoutMs, DEFAULT_GRACE_MS)
      g.graceTimeoutMs = graceMs
      g.graceDeadlineAt = now + graceMs
      g.graceArmedAt = now
      g.graceArmedByGenId = triggerGenId
      const deadlineIso = formatIsoTimestamp(g.graceDeadlineAt)
      log(
        policy === 'timed'
          ? `Gen ${g.genId} entered timed drain shutdown in ${graceMs}ms (deadline=${deadlineIso ?? 'unknown'})`
          : `Gen ${g.genId} exceeded ${limit + 1}-generation Erlang window ` +
              `(active=Gen ${triggerGenId ?? 'unknown'}, liveDraining=${liveDraining.length}, maxUnlimited=${limit}); ` +
              `arming timed shutdown in ${graceMs}ms (deadline=${deadlineIso ?? 'unknown'})`,
      )
      armed.push({
        genId: g.genId,
        graceTimeoutMs: graceMs,
        graceDeadlineAt: deadlineIso,
        armedByGenId: triggerGenId,
      })
    } else {
      g.graceDeadlineAt = null
    }
  }
  return armed
}

function startDrainMonitor(gen, graceTimeoutMs = DEFAULT_GRACE_MS) {
  gen.graceTimeoutMs = sanitizeGraceTimeoutMs(graceTimeoutMs, DEFAULT_GRACE_MS)
  if (gen.monitorInterval) clearInterval(gen.monitorInterval)
  gen.monitorInterval = setInterval(() => checkDrainingRetire(gen), 250)
  gen.monitorInterval.unref()
  checkDrainingRetire(gen)
}

async function bootInitialOrReplace(reason = 'startup') {
  const gen = await spawnGeneration('active')
  try {
    await waitForReady(gen, READY_TIMEOUT_MS, { requireCoreServices: true })
    if (shuttingDown || gen.state === 'retired' || gen.retiring) throw new Error('Generation stopped during boot')
    writeFileSync(ACTIVE_PID_FILE, String(gen.pid) + '\n')
  } catch (error) {
    retireGeneration(gen, 'boot-failed')
    if (gen.state !== 'retired') await new Promise(resolve => gen.proc.once('exit', resolve))
    throw error
  }
  gen.state = 'active'
  activeGen = gen
  log(`Active generation set to Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}, reason=${reason})`)
  return gen
}

// With no serving child, recover as on cold boot. A provider outage must not
// lock users out of their history. A concurrent rollout owns its candidate
// until it either promotes it or fails, and must never race a second boot.
function recoverActiveGeneration(lost) {
  if (shuttingDown || activeGen || recoveryPromise) return
  log(`Active Gen ${lost.genId} exited unexpectedly (exit=${lost.exitCode}); recovering upstream`)
  recoveryPromise = (async () => {
    if (rolloutPromise) {
      try {
        await rolloutPromise
      } catch (error) {
        log(`In-flight rollout failed during recovery: ${error.message}`)
      }
    }
    if (pendingDeferredCutover && !pendingDeferredCutover.settled) {
      if (lost === pendingDeferredCutover.oldGen) {
        void pendingDeferredCutover.trigger()
      }
      try {
        await pendingDeferredCutover.promise
      } catch (error) {
        log(`Pending deferred cutover failed during recovery: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    let backoffMs = 1000
    while (!activeGen && !shuttingDown) {
      try {
        await bootInitialOrReplace(lost.exitCode === 233 ? 'exit-233-fallback' : 'active-exit-recovery')
      } catch (error) {
        if (shuttingDown) return
        log(`Upstream recovery failed: ${error.message}. Retrying in ${backoffMs}ms`)
        await new Promise(resolve => setTimeout(resolve, backoffMs))
        backoffMs = Math.min(30_000, backoffMs * 2)
      }
    }
  })().finally(() => { recoveryPromise = null })
}

function runSyncFilePluginsHook() {
  if (!SYNC_FILE_PLUGINS_SCRIPT || !existsSync(SYNC_FILE_PLUGINS_SCRIPT)) {
    return Promise.resolve({ ran: false })
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SYNC_FILE_PLUGINS_SCRIPT],
      {
        env: { ...process.env, DSH_HOME: HOME_DIR },
        timeout: 60_000,
      },
      (err, stdout, stderr) => {
        const out = String(stdout || '').trim()
        const errOut = String(stderr || '').trim()
        if (err) {
          log(`Pre-rollout sync-file-plugins warning: ${err.message}${errOut ? ` | ${errOut}` : ''}`)
          resolve({ ran: true, ok: false, error: err.message })
          return
        }
        if (out) log(`Pre-rollout sync-file-plugins: ${out.replace(/\s+/g, ' ')}`)
        resolve({ ran: true, ok: true, output: out })
      },
    )
  })
}

export async function executeRolloutSteps({
  oldGen = null,
  reason = 'gateway-rollout',
  sourceSessionId = null,
  actor = null,
  graceTimeoutMs = DEFAULT_GRACE_MS,
  drainPolicy = DEFAULT_DRAIN_POLICY,
  genMap = generations,
  getCurrentActiveGen = null,
  onDeferredCutoverState = null,
  maxUnlimitedDrainingGens = MAX_UNLIMITED_DRAINING_GENS,
  now = () => Date.now(),
  syncHook = runSyncFilePluginsHook,
  spawnGen = spawnGeneration,
  waitReady = waitForReady,
  probeCandidate = probeCandidateGeneration,
  drainGen = notifyDraining,
  retireGen = retireGeneration,
  syncOwners = syncDrainingOwnersToActiveGen,
  reconcileStorageDrain = (target) => reconcileDrainStateViaProbe(target, httpRequestJson, CONTROL_TOKEN),
  storagePendingCutoverTimeoutMs = 30_000,
  storagePendingCutoverPollMs = 500,
  onStoragePendingCutover = null,
  writePidFile = (pid) => writeFileSync(ACTIVE_PID_FILE, String(pid) + '\n'),
  activateGen = (newGen) => {
    newGen.state = 'active'
    activeGen = newGen
    try {
      writePidFile(newGen.pid)
    } catch (err) {
      log(
        `Error: failed to persist active PID file for Gen ${newGen.genId} (pid=${newGen.pid}); continuing with in-memory cutover and drain monitor: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  },
  monitorDrain = startDrainMonitor,
} = {}) {
  const syncResult = await syncHook()
  if (syncResult && syncResult.ran && !syncResult.ok) {
    throw new Error(
      `Pre-rollout sync-file-plugins failed; aborting rollout before spawning candidate: ${syncResult.error || 'unknown error'}`,
    )
  }

  const requireHealthyEntries = Boolean(oldGen)
  const newGen = await spawnGen('candidate')
  let probeReceipt = null
  try {
    await waitReady(newGen, READY_TIMEOUT_MS, {
      requireHealthyEntries,
      requireCoreServices: true,
    })
    probeReceipt = await probeCandidate(newGen)
    if (probeReceipt?.ok !== true || newGen.retiring || newGen.state === 'retired' || newGen.debugMarker) {
      throw Object.assign(new Error(`Gen ${newGen.genId} failed the final pre-drain check`), {
        probe: { ok: false, stage: 'before-drain' },
      })
    }
    log(
      `Candidate Gen ${newGen.genId} rollout probe passed ` +
        `(mode=${probeReceipt?.mode ?? 'custom'}, modelCatalogOk=${probeReceipt?.modelCatalogOk ?? true}, ` +
        `preStepOk=${probeReceipt.preStepOk ?? true}, elapsedMs=${probeReceipt.elapsedMs ?? 0}, ` +
        `debugMarker=${probeReceipt.debugMarker}, prompt=${JSON.stringify(probeReceipt.fullPrompt)})`,
    )
  } catch (err) {
    log(`Rejecting candidate Gen ${newGen.genId} before drain: ${err.message}`)
    retireGen(newGen, err?.probe ? 'probe-failed' : 'startup-failed')
    throw err
  }

  const resolvedDrainPolicy = normalizeDrainPolicy(drainPolicy, DEFAULT_DRAIN_POLICY)
  const resolvedGraceTimeoutMs = sanitizeGraceTimeoutMs(graceTimeoutMs, DEFAULT_GRACE_MS)

  const lockOldGenOnCandidateAbort = () => {
    const currentActive = typeof getCurrentActiveGen === 'function' ? getCurrentActiveGen() : null
    if (currentActive && currentActive !== oldGen && currentActive !== newGen) {
      return
    }
    if (oldGen && oldGen.state === 'draining') {
      oldGen.retireLocked = true
      if (oldGen.monitorInterval) {
        clearInterval(oldGen.monitorInterval)
        oldGen.monitorInterval = null
      }
      oldGen.idleSince = null
    }
  }

  const finalizeCutoverDraining = (shouldSyncOwners) => {
    const cutoverNow = now()
    if (oldGen && oldGen.state === 'draining') {
      oldGen.retireLocked = false
      oldGen.graceTimeoutMs = resolvedGraceTimeoutMs
      oldGen.drainPolicy = resolvedDrainPolicy
    }
    const armed = reconcileErlangDrainDeadlines({
      active: newGen,
      genMap,
      extraDraining: oldGen && oldGen.state === 'draining' ? [oldGen] : [],
      maxUnlimitedDrainingGens,
      now: cutoverNow,
      triggerGenId: newGen.genId,
    })
    if (oldGen && oldGen.state === 'draining') {
      monitorDrain(oldGen, resolvedGraceTimeoutMs)
      if (shouldSyncOwners) {
        void syncOwners({ active: newGen })
      }
    }
    return armed
  }

  // Single synchronous commit gate shared by both atomic cutover and deferred Phase-2 cutover.
  // Must run AFTER the final `await` with no intervening suspension points before `activateGen`.
  const commitCandidateActivation = ({ preCutoverSyncOk, label }) => {
    if (newGen.state === 'retired' || newGen.retiring) {
      lockOldGenOnCandidateAbort()
      const msg =
        `Candidate Gen ${newGen.genId} exited (code=${newGen.exitCode ?? 'unknown'}) before cutover; ` +
        `refusing to mark retired candidate active (oldGen=${oldGen?.genId ?? 'none'}, oldState=${oldGen?.state ?? 'none'}). ` +
        `Old Gen ${oldGen?.genId ?? 'none'} remains active and locked against automatic drain retirement until a subsequent rollout replaces it (note: its HMR watcher is closed).`
      log(`Error: ${msg}`)
      return { ok: false, armed: [], error: new Error(msg) }
    }

    const currentActive = typeof getCurrentActiveGen === 'function' ? getCurrentActiveGen() : null
    if (currentActive && currentActive !== oldGen && currentActive !== newGen) {
      const msg =
        `Refusing stale ${label} for Gen ${newGen.genId}: activeGen already moved to Gen ${currentActive.genId} ` +
        `(expected oldGen=${oldGen?.genId ?? 'none'})`
      log(`Warning: ${msg}`)
      retireGen(newGen, 'stale-cutover')
      return { ok: false, armed: [], error: new Error(msg) }
    }

    let armed = []
    try {
      activateGen(newGen)
      log(`${label} complete: activeGen -> Gen ${newGen.genId} (pid=${newGen.pid}, port=${newGen.port})`)
    } finally {
      if (newGen.state === 'active') {
        armed = finalizeCutoverDraining(!preCutoverSyncOk)
      }
    }
    return { ok: true, armed }
  }

  const isStorageDrainPending = (gen) =>
    Boolean(
      gen &&
        (gen.storageDrainPending === true ||
          gen.storageWritesDrained === false ||
          gen.drainPhase === 'draining-storage'),
    )
  const clearStorageDrainPending = (gen) => {
    if (!gen) return
    gen.storageDrainPending = false
    if (gen.storageWritesDrained === false) gen.storageWritesDrained = true
    if (gen.drainPhase === 'draining-storage') gen.drainPhase = 'draining'
  }
  const isStorageDrainConfirmedFlushed = (probed) =>
    Boolean(
      probed &&
        probed.known &&
        probed.draining === true &&
        probed.storageWritesDrained !== false &&
        probed.drainPhase !== 'draining-storage',
    )

  const enterDeferredStorageCutover = (err) => {
    oldGen.storageDrainPending = true
    oldGen.retireLocked = true
    let cutoverStarted = false
    let deferredSettled = false
    let pollTimer = null
    const deferredCompletion = Promise.withResolvers()
    const settleDeferred = () => {
      if (deferredSettled) return
      deferredSettled = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      onDeferredCutoverState?.({ phase: 'settled', oldGen, newGen })
      deferredCompletion.resolve()
    }
    const completeDeferredCutover = async () => {
      if (deferredSettled || cutoverStarted) return deferredCompletion.promise
      cutoverStarted = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      try {
        if (deferredSettled) return
        if (newGen.state === 'retired' || newGen.retiring) {
          lockOldGenOnCandidateAbort()
          return
        }
        let syncedOk = false
        try {
          const synced = await syncOwners({ active: newGen, allowCandidate: true })
          syncedOk = Boolean(synced?.ok)
        } catch {
          syncedOk = false
        }
        if (deferredSettled) return
        const committedDeferred = commitCandidateActivation({
          preCutoverSyncOk: syncedOk,
          label: 'Deferred cutover after storage drain',
        })
        if (committedDeferred.ok) {
          clearStorageDrainPending(oldGen)
        }
      } finally {
        settleDeferred()
      }
    }
    onDeferredCutoverState?.({
      phase: 'pending',
      oldGen,
      newGen,
      promise: deferredCompletion.promise,
      trigger: completeDeferredCutover,
    })
    newGen.proc?.once?.('exit', () => {
      if (!deferredSettled && !cutoverStarted) {
        lockOldGenOnCandidateAbort()
        settleDeferred()
      }
    })
    if (typeof onStoragePendingCutover === 'function') {
      onStoragePendingCutover({ oldGen, newGen, completeDeferredCutover, err })
    } else {
      const deadline = Date.now() + Math.max(100, storagePendingCutoverTimeoutMs)
      let polling = false
      pollTimer = setInterval(async () => {
        if (deferredSettled || polling || cutoverStarted || newGen.state === 'active') {
          return
        }
        if (newGen.state === 'retired' || newGen.retiring) {
          lockOldGenOnCandidateAbort()
          settleDeferred()
          return
        }
        if (oldGen.state === 'retired') {
          clearStorageDrainPending(oldGen)
          await completeDeferredCutover()
          return
        }
        polling = true
        try {
          const probed = await reconcileStorageDrain(oldGen)
          if (deferredSettled || cutoverStarted) return
          if (oldGen.state === 'retired' || isStorageDrainConfirmedFlushed(probed)) {
            clearStorageDrainPending(oldGen)
            await completeDeferredCutover()
            return
          }
        } catch {
          // retry on next interval until deadline
        } finally {
          polling = false
        }
        if (deferredSettled || cutoverStarted) return
        if (Date.now() >= deadline) {
          log(
            `Warning: Gen ${oldGen.genId} storage drain exceeded ${storagePendingCutoverTimeoutMs}ms; ` +
              `forcing deferred cutover to Gen ${newGen.genId} to prevent read-only deadlock`,
          )
          await completeDeferredCutover()
        }
      }, Math.max(10, storagePendingCutoverPollMs))
      pollTimer.unref()
    }
    err.candidateRetained = true
    err.pendingCutover = true
    err.candidateGenId = newGen.genId
    log(
      `Warning: Gen ${oldGen.genId} committed Phase-2 draining with storage writes still flushing; ` +
        `retaining candidate Gen ${newGen.genId} for deferred cutover instead of retiring it`,
    )
    throw err
  }

  if (oldGen && oldGen.state === 'active') {
    try {
      await drainGen(oldGen, reason)
    } catch (err) {
      if (err?.drainCommittedStoragePending === true && oldGen.state !== 'retired') {
        // Phase 2 draining is already irreversible on oldGen. NEVER retire newGen here
        // (doing so would leave the read-only draining oldGen as the sole active Host).
        // Mark oldGen draining + retireLocked and keep coordinating cutover in background
        // until oldGen's in-flight storage writes flush or oldGen exits.
        markGenDraining(oldGen, err.runningSessions ?? null, err.runningSessionIds ?? null, {
          heldSessionIds: err.heldSessionIds ?? null,
          pendingAdmissions: err.pendingAdmissions ?? 0,
        })
        enterDeferredStorageCutover(err)
      }
      if (oldGen.state !== 'retired') {
        retireGen(newGen, err?.drainStateUnknown ? 'drain-state-unknown' : 'drain-notify-failed')
        throw err
      }
      log(`Old Gen ${oldGen.genId} exited during drain failure; proceeding with cutover to Gen ${newGen.genId}`)
    }
  } else if (oldGen && oldGen.state === 'draining' && isStorageDrainPending(oldGen)) {
    // A previous candidate exited before oldGen finished flushing Phase-2 storage writes.
    // Re-verify the storage barrier before allowing a replacement candidate to cut over.
    let flushed = false
    try {
      const probed = await reconcileStorageDrain(oldGen)
      if (oldGen.state === 'retired' || isStorageDrainConfirmedFlushed(probed)) {
        clearStorageDrainPending(oldGen)
        flushed = true
      }
    } catch {
      flushed = false
    }
    if (!flushed && oldGen.state !== 'retired') {
      const pendingErr = new Error(
        `Gen ${oldGen.genId} Phase-2 storage writes are still flushing from an earlier rollout; deferring cutover to Gen ${newGen.genId}`,
      )
      pendingErr.drainCommittedStoragePending = true
      enterDeferredStorageCutover(pendingErr)
    }
  }

  if (newGen.state === 'retired' || newGen.retiring) {
    const aborted = commitCandidateActivation({ preCutoverSyncOk: false, label: 'Atomic cutover' })
    throw aborted.error
  }

  let preCutoverSyncOk = false
  if (oldGen && oldGen.state === 'draining' && newGen.state !== 'retired' && !newGen.retiring) {
    try {
      const synced = await syncOwners({ active: newGen, allowCandidate: true })
      preCutoverSyncOk = Boolean(synced?.ok)
    } catch {
      preCutoverSyncOk = false
    }
  }

  const committed = commitCandidateActivation({ preCutoverSyncOk, label: 'Atomic cutover' })
  if (!committed.ok) {
    throw committed.error
  }

  return {
    ok: true,
    reason,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    ...(actor ? { actor } : {}),
    ...(probeReceipt ? { probe: probeReceipt } : {}),
    previousGenId: oldGen?.genId ?? null,
    previousPid: oldGen?.pid ?? null,
    previousState: oldGen?.state ?? null,
    activeGenId: newGen.genId,
    activePid: newGen.pid,
    activePort: newGen.port,
    drainPolicy: resolvedDrainPolicy,
    graceTimeoutMs: resolvedGraceTimeoutMs,
    armedDrainingGenerations: committed.armed,
    timestamp: new Date().toISOString(),
  }
}

async function performRollout({
  reason = 'gateway-rollout',
  graceTimeoutMs = DEFAULT_GRACE_MS,
  drainPolicy = DEFAULT_DRAIN_POLICY,
  sourceSessionId = null,
  actor = null,
} = {}) {
  if (rolloutPromise) return rolloutPromise
  if (pendingDeferredCutover && !pendingDeferredCutover.settled) {
    throw new Error(
      `Gateway has a pending deferred cutover (Gen ${pendingDeferredCutover.oldGen?.genId ?? 'unknown'} -> ` +
        `Gen ${pendingDeferredCutover.newGen?.genId ?? 'unknown'}) waiting for storage drain; retry once it settles`,
    )
  }
  if (shuttingDown || recoveryPromise || !activeGen) throw new Error('Gateway has no available active generation')
  rolloutPromise = (async () => {
    const oldGen = activeGen
    const resolvedDrainPolicy = normalizeDrainPolicy(drainPolicy, DEFAULT_DRAIN_POLICY)
    const resolvedGraceTimeoutMs = sanitizeGraceTimeoutMs(graceTimeoutMs, DEFAULT_GRACE_MS)
    log(
      `Starting zero-disconnect rollout (oldGen=${oldGen?.genId ?? 'none'}, reason=${reason}, ` +
        `actor=${actor ?? 'unknown'}, sourceSessionId=${sourceSessionId ?? 'none'}, ` +
        `drainPolicy=${resolvedDrainPolicy}, graceTimeoutMs=${resolvedGraceTimeoutMs})`,
    )
    return await executeRolloutSteps({
      oldGen,
      reason,
      graceTimeoutMs: resolvedGraceTimeoutMs,
      drainPolicy: resolvedDrainPolicy,
      sourceSessionId,
      actor,
      getCurrentActiveGen: () => activeGen,
      onDeferredCutoverState: (event) => {
        if (event.phase === 'pending') {
          pendingDeferredCutover = {
            oldGen: event.oldGen,
            newGen: event.newGen,
            promise: event.promise,
            trigger: event.trigger,
            settled: false,
          }
        } else if (event.phase === 'settled' && pendingDeferredCutover?.newGen === event.newGen) {
          pendingDeferredCutover.settled = true
          pendingDeferredCutover = null
        }
      },
    })
  })()

  try {
    return await rolloutPromise
  } finally {
    rolloutPromise = null
  }
}

function isLocalControlRequest(req) {
  const remote = req.socket?.remoteAddress || ''
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (!isLoopback) return false
  if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']) return false
  const host = String(req.headers.host || '').toLowerCase()
  if (host && !host.startsWith('127.0.0.1:') && !host.startsWith('localhost:') && host !== '127.0.0.1' && host !== 'localhost') {
    return false
  }
  return true
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

const GLOBAL_CUTOVER_EXACT_PATHS = new Set([
  '/api/session/create',
  '/api/session/fork',
  '/api/session/initializeDefaultModel',
  '/api/directoryPicker/createDirectory',
  '/api/settings/update',
  '/api/settings/replace',
  '/api/settings/mutate',
  '/api/credentials/set',
  '/api/credentials/unset',
  '/api/pluginMarket/setIndexes',
])

const GLOBAL_CUTOVER_PREFIXES = [
  '/api/workspace/',
  '/api/pluginManager/',
  '/api/schedule/',
]

const CROSS_GEN_CANCEL_PATHS = new Set([
  '/api/session/cancel',
  '/api/subagents/interruptByUser',
])

const SESSION_MUTATION_EXACT_PATHS = new Set([
  '/api/session/prompt',
  '/api/session/selectModel',
  '/api/session/rename',
  '/api/session/updateQueue',
  '/api/session/cancel',
  '/api/fileUploads/upload',
  '/api/session/uploadFileBinary',
  '/api/commands/execute',
  '/api/agentTeams/setEnabled',
  '/api/agentPresets/select',
])

const SESSION_MUTATION_PREFIXES = [
  '/api/subagents/',
  '/api/goals/',
  '/api/dshAcp/',
  '/api/job/',
  '/api/terminal/',
]

const SESSION_READ_OWNER_EXACT_PATHS = new Set([
  '/api/session/state',
  '/api/session/page',
  '/api/session/projections',
  '/api/session/attachment',
])

const FILE_UPLOAD_BINARY_PATH = '/api/session/uploadFileBinary'
const REMOTE_EVENT_RESULT_PATH = '/api/$events/result'
const WORKSPACE_ARCHIVE_SESSION_PATH = '/api/workspace/archiveSession'
const STRIPPED_GATEWAY_ROUTING_HEADERS = new Set([
  'x-dsh-route-session',
  'x-dsh-target-gen',
  'x-dsh-target-epoch',
])

function isInternalKernelEndpoint(pathname) {
  return pathname.startsWith('/api/dsh-kernel-console.internal.')
}

function isGlobalCutoverPath(pathname) {
  if (isInternalKernelEndpoint(pathname)) return false
  if (pathname.startsWith('/api/dsh-kernel-console.')) return true
  if (GLOBAL_CUTOVER_EXACT_PATHS.has(pathname)) return true
  return GLOBAL_CUTOVER_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

export function isSessionMutationPath(pathname) {
  if (isInternalKernelEndpoint(pathname) || isGlobalCutoverPath(pathname)) return false
  if (SESSION_MUTATION_EXACT_PATHS.has(pathname)) return true
  return SESSION_MUTATION_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

export function isSessionOwnerRoutablePath(pathname) {
  if (isSessionMutationPath(pathname)) return true
  return SESSION_READ_OWNER_EXACT_PATHS.has(pathname)
}

function isSafeSessionIdValue(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes(',') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    !value.includes('..')
  )
}

export function parseRouteSessionHeader(headerVal) {
  if (headerVal === undefined || headerVal === null) return []
  const raw = Array.isArray(headerVal) ? headerVal.join(',') : String(headerVal)
  const out = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!isSafeSessionIdValue(trimmed) || out.includes(trimmed)) continue
    out.push(trimmed)
    if (out.length >= 4) break
  }
  return out
}

function genHoldsSessionLock(gen, sessionId, listLocks = listActiveSessionLocks) {
  if (!gen || gen.state === 'retired' || gen.retiring || !isSafeSessionIdValue(sessionId)) return false
  const suffix = `/${sessionId}/session.lock`
  const locks = listLocks(gen.pid)
  return Array.isArray(locks) && locks.some((target) => typeof target === 'string' && target.endsWith(suffix))
}

export function genOwnsRunningSession(
  gen,
  sessionId,
  { listLocks = listActiveSessionLocks, now = Date.now() } = {},
) {
  if (!gen || gen.state === 'retired' || gen.retiring || !isSafeSessionIdValue(sessionId)) return false
  const probeFresh =
    !gen.drainProbeUnsupported &&
    gen.lastDrainProbeOk &&
    Number.isFinite(gen.lastDrainProbeAt) &&
    now - gen.lastDrainProbeAt <= DRAIN_PROBE_STALE_MS
  if (probeFresh && gen.runningSessionIds instanceof Set) {
    return gen.runningSessionIds.has(sessionId)
  }
  if (probeFresh && gen.runningSessions === 0) {
    return false
  }
  // Fallback when probe is stale, failed, unsupported, or runningSessionIds is unavailable:
  // check live OS session.lock fds held by that generation's PID.
  return genHoldsSessionLock(gen, sessionId, listLocks)
}

export function resolveDrainingOwnerForSession(
  sessionId,
  { active = activeGen, genMap = generations, listLocks = listActiveSessionLocks, now = Date.now() } = {},
) {
  if (!isSafeSessionIdValue(sessionId)) return null
  // Authoritative ground truth: if activeGen already holds the OS session.lock for this
  // session, activeGen owns it; never bounce requests back to a draining generation's stale cache.
  if (active && !active.retiring && active.state === 'active' && genHoldsSessionLock(active, sessionId, listLocks)) {
    return null
  }

  const liveDraining = [...genMap.values()]
    .filter((gen) => gen && gen !== active && !gen.retiring && gen.state === 'draining')
    .sort((a, b) => a.genId - b.genId)
  if (liveDraining.length === 0) return null

  const claims = liveDraining.filter((gen) => genOwnsRunningSession(gen, sessionId, { listLocks, now }))
  if (claims.length === 0) return null
  if (claims.length === 1) return claims[0]

  // Disambiguate multiple draining claims deterministically (shared by both HTTP routing
  // and draining-owners push): OS session.lock holder first, then highest genId (newest owner).
  const lockVerified = claims.filter((gen) => genHoldsSessionLock(gen, sessionId, listLocks))
  const pool = lockVerified.length > 0 ? lockVerified : claims
  pool.sort((a, b) => b.genId - a.genId)
  return pool[0]
}

export function findDrainingOwnerForSessions(
  sessionIds,
  { active = activeGen, genMap = generations, listLocks = listActiveSessionLocks, now = Date.now() } = {},
) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return null
  const validIds = sessionIds.filter(isSafeSessionIdValue)
  if (validIds.length === 0) return null
  for (const sid of validIds) {
    const owner = resolveDrainingOwnerForSession(sid, { active, genMap, listLocks, now })
    if (owner) return owner
  }
  return null
}

export function extractSessionIdsFromRpcPrefix(prefix, ended = true) {
  if (!prefix || prefix.length === 0) return []
  const text = Buffer.isBuffer(prefix) ? prefix.toString('utf8') : String(prefix)
  const unique = []
  const push = (candidate) => {
    if (!isSafeSessionIdValue(candidate) || unique.includes(candidate)) return
    unique.push(candidate)
  }
  if (ended) {
    try {
      const parsed = JSON.parse(text)
      const args = parsed?.payload?.args
      const candidates = [
        args?.request?.sessionId,
        args?.request?.childSessionId,
        args?.sessionId,
        args?.childSessionId,
        args?.parentSessionId,
        args?.leadSessionId,
        args?.agentId,
        args?.lead,
        args?.sourceSessionId,
        typeof args?.target === 'string' ? args.target : args?.target?.sessionId,
        args?.address?.childSessionId,
        args?.address?.sessionId,
        args?.request?.address?.childSessionId,
        args?.request?.address?.sessionId,
        args?.id,
        parsed?.payload?.sessionId,
        parsed?.payload?.address?.sessionId,
        parsed?.sessionId,
      ]
      for (const candidate of candidates) {
        push(candidate)
        if (unique.length >= 4) break
      }
      return unique
    } catch {
      return []
    }
  }
  // Streaming prefix (> ROUTING_INSPECT_MAX_BYTES, e.g. large inline base64 image from unrefreshed tab):
  // look for routing session ids inside payload.args without buffering the full body.
  const argsIdx = text.indexOf('"args"')
  const payloadIdx = argsIdx >= 0 ? argsIdx : text.indexOf('"payload"')
  const scope = payloadIdx >= 0 ? text.slice(payloadIdx) : text
  const re = /"(?:sessionId|childSessionId|parentSessionId|leadSessionId|agentId|lead|sourceSessionId|target)"\s*:\s*"([^"\\]{1,256})"/g
  for (const match of scope.matchAll(re)) {
    push(match[1])
    if (unique.length >= 4) break
  }
  return unique
}

export function extractSessionIdFromRpcPrefix(prefix, ended = true) {
  return extractSessionIdsFromRpcPrefix(prefix, ended)[0] ?? null
}

export function readRequestPrefixForRouting(req, maxBytes = ROUTING_INSPECT_MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const cleanup = () => {
      req.off('readable', onReadable)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onReadable = () => {
      while (!settled && total < maxBytes) {
        const remaining = maxBytes - total
        const chunk = req.read(remaining) ?? req.read()
        if (chunk === null) break
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        chunks.push(buf)
        total += buf.length
      }
      if (total >= maxBytes) {
        finish({ prefix: Buffer.concat(chunks), ended: false, aborted: false })
      }
    }
    const onEnd = () => {
      finish({ prefix: Buffer.concat(chunks), ended: true, aborted: false })
    }
    const onAborted = () => {
      finish({ prefix: Buffer.concat(chunks), ended: false, aborted: true })
    }
    const onClose = () => {
      if (req.complete && req.readableEnded) {
        finish({ prefix: Buffer.concat(chunks), ended: true, aborted: false })
      } else if (req.complete) {
        finish({ prefix: Buffer.concat(chunks), ended: false, aborted: false })
      } else {
        finish({ prefix: Buffer.concat(chunks), ended: false, aborted: true })
      }
    }
    const onError = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    req.on('readable', onReadable)
    req.once('end', onEnd)
    req.once('aborted', onAborted)
    req.once('close', onClose)
    req.once('error', onError)
    onReadable()
  })
}

function hasLiveDrainingGeneration(genMap, active) {
  for (const gen of genMap.values()) {
    if (gen !== active && !gen.retiring && gen.state === 'draining') return true
  }
  return false
}

export function selectTargetGeneration(
  req,
  isUpgrade = false,
  {
    active = activeGen,
    genMap = generations,
    sessionId = null,
    sessionIds = null,
    listLocks = listActiveSessionLocks,
    now = Date.now(),
    gatewayEpoch = GATEWAY_EPOCH,
  } = {},
) {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
  const pathname = urlObj.pathname
  const forceLatest = urlObj.searchParams.get('gen') === 'latest'
  const secFetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase()
  const accept = String(req.headers.accept || '').toLowerCase()
  const isRootHtmlNav =
    !isUpgrade &&
    req.method === 'GET' &&
    (secFetchMode === 'navigate' ||
      (pathname === '/' && !req.headers['x-dsh-gen'] && (accept.includes('text/html') || accept === '*/*' || accept === '')))

  const headerGen = req.headers['x-dsh-gen'] ? Number(req.headers['x-dsh-gen']) : null
  const cookies = parseCookies(req.headers.cookie)
  const cookieGen = cookies.dsh_gen ? Number(cookies.dsh_gen) : null
  const explicitGenPin = Number.isInteger(headerGen)
  const requestedGenId = explicitGenPin ? headerGen : Number.isInteger(cookieGen) ? cookieGen : null

  const candidateRaw = requestedGenId !== null ? genMap.get(requestedGenId) : null
  const candidate =
    candidateRaw && !candidateRaw.retiring && (candidateRaw.state === 'active' || candidateRaw.state === 'draining')
      ? candidateRaw
      : null

  if (forceLatest) {
    return { gen: active, refreshCookie: true, stickyDrain: false, cutover: false, crossGen: false }
  }

  // Top-level HTML navigation ALWAYS enters the active generation (unless explicitly pinned via x-dsh-gen),
  // so browser refresh / new tabs never remain trapped on a read-only draining generation.
  if (isRootHtmlNav) {
    if (explicitGenPin && candidate) {
      return { gen: candidate, refreshCookie: false, stickyDrain: false, cutover: false, crossGen: false }
    }
    return { gen: active, refreshCookie: true, stickyDrain: false, cutover: false, crossGen: false }
  }

  if (explicitGenPin && candidate) {
    return { gen: candidate, refreshCookie: false, stickyDrain: false, cutover: false, crossGen: false }
  }

  // Remote event answers ($events/result) must return to the exact generation that owns the pending event,
  // even if the browser's dsh_gen cookie already cut over to a newer generation.
  if (!isUpgrade && req.method === 'POST' && pathname === REMOTE_EVENT_RESULT_PATH) {
    const rawTargetGen = req.headers['x-dsh-target-gen']
    const rawTargetEpoch = typeof req.headers['x-dsh-target-epoch'] === 'string'
      ? req.headers['x-dsh-target-epoch'].trim()
      : ''
    const targetGenId = rawTargetGen !== undefined ? Number(rawTargetGen) : NaN
    const epochMatches = !rawTargetEpoch || rawTargetEpoch === String(gatewayEpoch)
    if (epochMatches && Number.isInteger(targetGenId) && targetGenId > 0) {
      const targetGen = genMap.get(targetGenId)
      if (targetGen && !targetGen.retiring && (targetGen.state === 'active' || targetGen.state === 'draining')) {
        return {
          gen: targetGen,
          refreshCookie: false,
          stickyDrain: false,
          cutover: false,
          crossGen: targetGen !== active,
        }
      }
    }
  }

  // Internal kernel endpoints never cut over or redirect across generations.
  if (isInternalKernelEndpoint(pathname)) {
    if (candidate) {
      return {
        gen: candidate,
        refreshCookie: !cookieGen && candidate === active,
        stickyDrain: false,
        cutover: false,
        crossGen: false,
      }
    }
    return { gen: active, refreshCookie: true, stickyDrain: false, cutover: false, crossGen: false }
  }

  // Host-global / storage-mutating endpoints ALWAYS route to activeGen immediately
  // (draining generations reject storage-json writes and new session creation/fork/archive).
  if (!isUpgrade && isGlobalCutoverPath(pathname) && active) {
    const isDrainingCutover = Boolean(candidate && candidate !== active && candidate.state === 'draining')
    return {
      gen: active,
      refreshCookie: cookieGen !== active.genId,
      stickyDrain: false,
      cutover: isDrainingCutover,
      crossGen: false,
    }
  }

  // Collect safe session routing IDs from explicit opts, x-dsh-route-session header, and upload query param.
  const headerSessionIds = parseRouteSessionHeader(req.headers['x-dsh-route-session'])
  const querySessionId =
    pathname === FILE_UPLOAD_BINARY_PATH ? urlObj.searchParams.get('sessionId') : null
  const resolvedSessionIds = []
  for (const id of [
    ...(Array.isArray(sessionIds) ? sessionIds : []),
    sessionId,
    ...headerSessionIds,
    querySessionId,
  ]) {
    if (isSafeSessionIdValue(id) && !resolvedSessionIds.includes(id)) {
      resolvedSessionIds.push(id)
    }
  }

  // Draining-owner-first routing: across ALL live draining generations (including 3+ gen stacks),
  // any session-scoped request for a session actively running on a draining generation MUST hit
  // its real owner directly — regardless of whether the browser cookie is on activeGen, an
  // intermediate draining gen, or missing.
  if (!isUpgrade && resolvedSessionIds.length > 0 && isSessionOwnerRoutablePath(pathname)) {
    const drainingOwner = findDrainingOwnerForSessions(resolvedSessionIds, {
      active,
      genMap,
      listLocks,
      now,
    })
    if (drainingOwner) {
      return {
        gen: drainingOwner,
        refreshCookie: false,
        stickyDrain: false,
        cutover: false,
        crossGen: !candidate || drainingOwner !== candidate,
      }
    }
  }

  if (candidate) {
    if (candidate.state === 'draining' && active && active !== candidate) {
      // 1. Confirmed fresh zero running sessions and zero pending admissions on the draining gen ->
      //    migrate any /api/ traffic (including WebSocket upgrades) to activeGen. Keep non-/api/
      //    hashed static bundles on candidate so unrefreshed tabs don't hit 404 chunks.
      const probeFresh =
        !candidate.drainProbeUnsupported &&
        candidate.lastDrainProbeOk &&
        Number.isFinite(candidate.lastDrainProbeAt) &&
        now - candidate.lastDrainProbeAt <= DRAIN_PROBE_STALE_MS
      const drainingZeroRunning =
        probeFresh && candidate.runningSessions === 0 && (candidate.pendingAdmissions || 0) === 0
      if (drainingZeroRunning && (isUpgrade || pathname.startsWith('/api/'))) {
        return { gen: active, refreshCookie: true, stickyDrain: false, cutover: true, crossGen: false }
      }

      // 2. Session-scoped mutation for a session NOT owned by any draining generation ->
      //    cut over seamlessly to activeGen so idle sessions are never stuck on read-only draining gens.
      if (!isUpgrade && isSessionMutationPath(pathname) && resolvedSessionIds.length > 0) {
        return { gen: active, refreshCookie: true, stickyDrain: false, cutover: true, crossGen: false }
      }
    }

    return {
      gen: candidate,
      refreshCookie: !cookieGen && candidate === active,
      stickyDrain: false,
      cutover: false,
      crossGen: false,
    }
  }

  return { gen: active, refreshCookie: true, stickyDrain: false, cutover: false, crossGen: false }
}

function appendSetCookie(headers, cookieStr) {
  const existing = headers['set-cookie']
  if (!existing) {
    headers['set-cookie'] = [cookieStr]
  } else if (Array.isArray(existing)) {
    headers['set-cookie'] = [...existing, cookieStr]
  } else {
    headers['set-cookie'] = [existing, cookieStr]
  }
}

async function waitForDrainingLocksToClear({
  sessionIds,
  active,
  genMap,
  listLocks,
  maxWaitMs,
  isAborted,
}) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0 || maxWaitMs <= 0) return
  const anyDrainingHoldsLock = () => {
    for (const g of genMap.values()) {
      if (!g || g === active || g.retiring || g.state !== 'draining') continue
      for (const sid of sessionIds) {
        if (genHoldsSessionLock(g, sid, listLocks)) return true
      }
    }
    return false
  }
  if (!anyDrainingHoldsLock()) return
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (isAborted()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
    if (!anyDrainingHoldsLock()) return
  }
}

export function createGatewayHttpHandler({
  getActiveGen = () => activeGen,
  genMap = generations,
  isRecovering = () => Boolean(recoveryPromise),
  isRollingOut = () => Boolean(rolloutPromise || (pendingDeferredCutover && !pendingDeferredCutover.settled)),
  listLocks = listActiveSessionLocks,
  onCheckDrainingRetire = checkDrainingRetire,
  probeDrain = probeGenDrainStatus,
  syncOwners = syncDrainingOwnersToActiveGen,
  gatewayEpoch = GATEWAY_EPOCH,
  handoffLockWaitMs = HANDOFF_LOCK_WAIT_MS,
  routingInspectMaxBytes = ROUTING_INSPECT_MAX_BYTES,
  now = () => Date.now(),
  onPerformRollout = performRollout,
  handleControlRoutes = true,
  upstreamHost = '127.0.0.1',
} = {}) {
  return async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)

    // Local-only Gateway control endpoints
    if (handleControlRoutes && urlObj.pathname === '/_gateway/status' && req.method === 'GET') {
      if (!isLocalControlRequest(req)) {
        return sendJson(res, 403, { ok: false, error: 'FORBIDDEN_GATEWAY_CONTROL' })
      }
      const currentActive = getActiveGen()
      const list = [...genMap.values()]
        .sort((a, b) => a.genId - b.genId)
        .map(serializeGeneration)
      return sendJson(res, 200, {
        ok: Boolean(currentActive),
        recovering: isRecovering(),
        gatewayPid: process.pid,
        gatewayEpoch,
        listenHost: LISTEN_HOST,
        listenPort: LISTEN_PORT,
        activeGenId: currentActive?.genId ?? null,
        rollingOut: isRollingOut(),
        generations: list,
      })
    }

    if (handleControlRoutes && urlObj.pathname === '/_gateway/rollout' && req.method === 'POST') {
      if (!isLocalControlRequest(req)) {
        return sendJson(res, 403, { ok: false, error: 'FORBIDDEN_GATEWAY_CONTROL' })
      }
      try {
        const raw = await readReqBody(req)
        const body = raw.trim() ? JSON.parse(raw) : {}
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'manual-rollout'
        const sourceSessionId =
          typeof body.sourceSessionId === 'string' && body.sourceSessionId.trim()
            ? body.sourceSessionId.trim()
            : null
        const actor =
          typeof body.actor === 'string' && body.actor.trim()
            ? body.actor.trim()
            : null
        const hasExplicitGrace = body.graceTimeoutMs !== undefined && body.graceTimeoutMs !== null
        if (
          hasExplicitGrace &&
          !(
            typeof body.graceTimeoutMs === 'number' &&
            Number.isFinite(body.graceTimeoutMs) &&
            body.graceTimeoutMs >= MIN_GRACE_MS &&
            body.graceTimeoutMs <= MAX_GRACE_MS
          )
        ) {
          return sendJson(res, 400, {
            ok: false,
            error: `INVALID_GRACE_TIMEOUT_MS: graceTimeoutMs must be a finite number between ${MIN_GRACE_MS} and ${MAX_GRACE_MS}`,
          })
        }
        const graceTimeoutMs = hasExplicitGrace ? body.graceTimeoutMs : DEFAULT_GRACE_MS
        const drainPolicy = normalizeDrainPolicy(body.drainPolicy, DEFAULT_DRAIN_POLICY)
        const receipt = await onPerformRollout({ reason, graceTimeoutMs, drainPolicy, sourceSessionId, actor })
        return sendJson(res, 200, receipt)
      } catch (err) {
        return sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Header-first session routing avoids body peeking for refreshed clients; fall back to
    // bounded prefix peeking only when draining gens exist and no route header/query was provided.
    const currentActiveBefore = getActiveGen()
    const hasDraining = hasLiveDrainingGeneration(genMap, currentActiveBefore)
    const hasExplicitGenHeader = Boolean(req.headers['x-dsh-gen'] && Number.isInteger(Number(req.headers['x-dsh-gen'])))
    const headerSessionIds = parseRouteSessionHeader(req.headers['x-dsh-route-session'])
    const querySessionId =
      urlObj.pathname === FILE_UPLOAD_BINARY_PATH ? urlObj.searchParams.get('sessionId') : null
    const knownSessionIds = [...headerSessionIds]
    if (isSafeSessionIdValue(querySessionId) && !knownSessionIds.includes(querySessionId)) {
      knownSessionIds.push(querySessionId)
    }

    let bodyPeek = null
    const needsSessionBodyInspect =
      !hasExplicitGenHeader &&
      knownSessionIds.length === 0 &&
      req.method === 'POST' &&
      hasDraining &&
      (isSessionOwnerRoutablePath(urlObj.pathname) || urlObj.pathname === WORKSPACE_ARCHIVE_SESSION_PATH)

    if (needsSessionBodyInspect) {
      try {
        bodyPeek = await readRequestPrefixForRouting(req, routingInspectMaxBytes)
      } catch {
        if (!res.headersSent) {
          return sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST_BODY' })
        }
        res.destroy()
        return
      }
      // Node marks req.destroyed=true once a small (<64 KiB) body completes 'end' cleanly (req.complete===true).
      // Only abort when the stream truly aborted or closed incomplete, or the response socket is gone.
      if (bodyPeek.aborted || req.aborted || (req.destroyed && !req.complete) || res.destroyed) {
        return
      }
      for (const sid of extractSessionIdsFromRpcPrefix(bodyPeek.prefix, bodyPeek.ended)) {
        if (!knownSessionIds.includes(sid)) knownSessionIds.push(sid)
      }
    }

    const activeAtRoute = getActiveGen()
    // Before forwarding workspace/archiveSession to activeGen while draining generations exist,
    // refresh draining probes and synchronize draining owners so activeGen enforces authentic
    // active-session archive protection without a stale-owner race window. Fail closed (HTTP 503)
    // if draining-owners synchronization fails or activeGen cannot accept the sync.
    if (
      req.method === 'POST' &&
      urlObj.pathname === WORKSPACE_ARCHIVE_SESSION_PATH &&
      activeAtRoute &&
      hasLiveDrainingGeneration(genMap, activeAtRoute)
    ) {
      const runArchiveSync = async (targetActive) => {
        const drainingGens = [...genMap.values()].filter(
          (g) => g && g !== targetActive && !g.retiring && g.state === 'draining',
        )
        await Promise.all(
          drainingGens.map((g) =>
            Promise.resolve(probeDrain(g, { onUpdated: () => {} })).catch(() => {}),
          ),
        )
        return await Promise.resolve(
          syncOwners({ active: targetActive, genMap, listLocks, now: now() }),
        ).catch(() => ({ ok: false }))
      }
      let targetForSync = activeAtRoute
      let syncResult = await runArchiveSync(targetForSync)
      const activeAfterSync = getActiveGen()
      if (activeAfterSync && activeAfterSync !== targetForSync) {
        targetForSync = activeAfterSync
        syncResult = await runArchiveSync(targetForSync)
      }
      if (req.aborted || (req.destroyed && !req.complete) || res.destroyed) {
        return
      }
      if (!syncResult || syncResult.ok !== true) {
        const liveDrainingGens = [...genMap.values()].filter(
          (g) => g && g !== targetForSync && !g.retiring && g.state === 'draining',
        )
        const targetMightBeOwnedByDraining = liveDrainingGens.some((g) => {
          if (knownSessionIds.length > 0) {
            return knownSessionIds.some(
              (sid) =>
                genHoldsSessionLock(g, sid, listLocks) ||
                (g.runningSessionIds instanceof Set && g.runningSessionIds.has(sid)) ||
                (g.heldSessionIds instanceof Set && g.heldSessionIds.has(sid)),
            )
          }
          return (
            (g.runningSessions ?? 0) > 0 ||
            (g.runningSessionIds instanceof Set && g.runningSessionIds.size > 0) ||
            (g.heldSessionIds instanceof Set && g.heldSessionIds.size > 0) ||
            listLocks(g.pid).length > 0
          )
        })
        if (targetMightBeOwnedByDraining) {
          res.setHeader('retry-after', '1')
          return sendJson(res, 503, {
            ok: false,
            error: 'DRAINING_OWNERS_SYNC_FAILED',
            message: 'This session is finishing work on a previous server version; please retry in a moment.',
          })
        }
        log(
          `Warning: archiveSession owner sync failed for idle session(s) ${knownSessionIds.join(',') || '<unknown>'}; ` +
            `no draining generation holds this session, proceeding to active Gen ${targetForSync.genId}`,
        )
      }
    }

    // Contradiction refresh (R2-I2): if a draining generation's fresh drain-status cache claims
    // a session while live OS session.lock contradicts that claim (e.g., activeGen or another
    // generation holds the lock, or a previously lock-backed session released its lock), trigger
    // one bounded live drain-status refresh before routing.
    if (
      !hasExplicitGenHeader &&
      knownSessionIds.length > 0 &&
      isSessionOwnerRoutablePath(urlObj.pathname) &&
      hasLiveDrainingGeneration(genMap, getActiveGen())
    ) {
      const currentNow = now()
      const currentActiveForCheck = getActiveGen()
      const liveDraining = [...genMap.values()].filter(
        (g) => g && g !== currentActiveForCheck && !g.retiring && g.state === 'draining',
      )
      const toRefresh = []
      for (const g of liveDraining) {
        const probeFresh =
          !g.drainProbeUnsupported &&
          g.lastDrainProbeOk &&
          Number.isFinite(g.lastDrainProbeAt) &&
          currentNow - g.lastDrainProbeAt <= DRAIN_PROBE_STALE_MS
        if (!probeFresh || !(g.runningSessionIds instanceof Set)) continue
        const contradicted = knownSessionIds.some((sid) => {
          const claimed = g.runningSessionIds.has(sid)
          const holdsLock = genHoldsSessionLock(g, sid, listLocks)
          // Direction 1: cache claims running, yet live OS lock is absent (or held by another gen).
          if (claimed && !holdsLock) return true
          // Direction 2: cache omits sid, yet this draining gen actually holds its live OS lock.
          if (!claimed && holdsLock) return true
          return false
        })
        if (contradicted) toRefresh.push(g)
      }
      if (toRefresh.length > 0) {
        await Promise.all(
          toRefresh.map((g) => Promise.resolve(probeDrain(g, { onUpdated: () => {} })).catch(() => {})),
        )
        if (req.aborted || (req.destroyed && !req.complete) || res.destroyed) {
          return
        }
      }
    }

    let routing = selectTargetGeneration(req, false, {
      active: getActiveGen(),
      genMap,
      sessionIds: knownSessionIds,
      listLocks,
      now: now(),
      gatewayEpoch,
    })

    // Handoff lock-wait: if a session mutation is routing to activeGen right after a draining
    // generation finished its turn (no longer in runningSessionIds) while it is still evicting
    // the idle agent's session.lock, pause briefly so activeGen avoids a transient writer-held error.
    if (
      routing.gen &&
      routing.gen === getActiveGen() &&
      knownSessionIds.length > 0 &&
      isSessionMutationPath(urlObj.pathname) &&
      hasLiveDrainingGeneration(genMap, routing.gen)
    ) {
      await waitForDrainingLocksToClear({
        sessionIds: knownSessionIds,
        active: routing.gen,
        genMap,
        listLocks,
        maxWaitMs: handoffLockWaitMs,
        isAborted: () => Boolean(req.aborted || (req.destroyed && !req.complete) || res.destroyed),
      })
      if (req.aborted || (req.destroyed && !req.complete) || res.destroyed) {
        return
      }
      routing = selectTargetGeneration(req, false, {
        active: getActiveGen(),
        genMap,
        sessionIds: knownSessionIds,
        listLocks,
        now: now(),
        gatewayEpoch,
      })
    }

    let { gen, refreshCookie, stickyDrain, cutover, crossGen } = routing
    if (gen && (gen.state === 'retired' || gen.retiring)) {
      gen = getActiveGen()
      refreshCookie = Boolean(gen)
      cutover = Boolean(gen && !crossGen)
      crossGen = false
    }
    if (!gen) {
      res.setHeader('retry-after', '2')
      return sendJson(res, 503, { ok: false, error: 'NO_ACTIVE_GENERATION', recovering: isRecovering() })
    }

    gen.activeHttp = (gen.activeHttp || 0) + 1
    // Classify HTTP requests as unary until the upstream response confirms `text/event-stream`
    // (never trust request `Accept` alone, which can misclassify JSON RPCs as SSE streams).
    let isStream = false
    let countedUnary = true
    gen.activeUnaryHttp = (gen.activeUnaryHttp || 0) + 1

    let released = false
    const release = () => {
      if (released) return
      released = true
      gen.activeHttp = Math.max(0, (gen.activeHttp || 0) - 1)
      if (isStream) gen.activeStreams = Math.max(0, (gen.activeStreams || 0) - 1)
      if (countedUnary) {
        countedUnary = false
        gen.activeUnaryHttp = Math.max(0, (gen.activeUnaryHttp || 0) - 1)
        if (gen.state === 'draining' && gen !== getActiveGen() && !gen.retireLocked) {
          gen.lastUnaryHttpCompletedAt = now()
          gen.noRunningSessionsSince = null
        }
      }
      if (gen.state === 'draining' && gen !== getActiveGen() && !gen.retireLocked) {
        onCheckDrainingRetire(gen)
      }
    }

    const upstreamHeaders = { ...req.headers }
    for (const stripped of STRIPPED_GATEWAY_ROUTING_HEADERS) {
      delete upstreamHeaders[stripped]
    }

    const proxyReq = http.request(
      {
        hostname: upstreamHost,
        port: gen.port,
        path: req.url,
        method: req.method,
        headers: upstreamHeaders,
      },
      (proxyRes) => {
        const ct = String(proxyRes.headers['content-type'] || '').toLowerCase()
        if (!isStream && ct.includes('text/event-stream')) {
          isStream = true
          gen.activeStreams = (gen.activeStreams || 0) + 1
          if (countedUnary) {
            countedUnary = false
            gen.activeUnaryHttp = Math.max(0, (gen.activeUnaryHttp || 0) - 1)
          }
        }

        const statusCode = proxyRes.statusCode || 502
        const currentActive = getActiveGen()
        const canAuthoritativelyCutover = statusCode < 500 && gen === currentActive
        const respHeaders = { ...proxyRes.headers }
        respHeaders['x-dsh-gen'] = String(gen.genId)
        respHeaders['x-dsh-gen-pid'] = String(gen.pid)
        respHeaders['x-dsh-gen-epoch'] = String(gatewayEpoch)
        if (stickyDrain) {
          respHeaders['x-dsh-gen-sticky-drain'] = '1'
          if (currentActive) respHeaders['x-dsh-latest-gen'] = String(currentActive.genId)
        }
        if (cutover && canAuthoritativelyCutover) {
          respHeaders['x-dsh-gen-cutover'] = String(gen.genId)
        }
        if (crossGen) {
          respHeaders['x-dsh-gen-cross-gen'] = '1'
        }
        if (refreshCookie && canAuthoritativelyCutover) {
          appendSetCookie(respHeaders, `dsh_gen=${gen.genId}; Path=/; SameSite=Lax`)
        }

        res.writeHead(statusCode, proxyRes.statusMessage, respHeaders)
        proxyRes.pipe(res)
        proxyRes.on('end', release)
        proxyRes.on('error', release)
      },
    )

    proxyReq.on('error', (err) => {
      release()
      if (!res.headersSent) {
        sendJson(res, 502, {
          ok: false,
          error: 'UPSTREAM_ERROR',
          genId: gen.genId,
          message: err.message,
        })
      } else {
        res.destroy()
      }
    })

    res.on('close', () => {
      if (!res.writableEnded) {
        proxyReq.destroy()
      }
      release()
    })

    if (bodyPeek !== null) {
      if (bodyPeek.prefix.length > 0) {
        proxyReq.write(bodyPeek.prefix)
      }
      // Never use `req.complete` here: HTTP parser completion does not mean
      // Node's readable buffer is drained (`complete=true, readableEnded=false`).
      if (bodyPeek.ended || req.readableEnded) {
        proxyReq.end()
      } else {
        req.pipe(proxyReq)
      }
    } else {
      req.pipe(proxyReq)
    }
  }
}

export function createGatewayUpgradeHandler({
  getActiveGen = () => activeGen,
  genMap = generations,
  listLocks = listActiveSessionLocks,
  onCheckDrainingRetire = checkDrainingRetire,
  gatewayEpoch = GATEWAY_EPOCH,
  now = () => Date.now(),
  upstreamHost = '127.0.0.1',
} = {}) {
  return (req, clientSocket, head) => {
    const { gen, refreshCookie } = selectTargetGeneration(req, true, {
      active: getActiveGen(),
      genMap,
      listLocks,
      now: now(),
      gatewayEpoch,
    })
    if (!gen) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
      return
    }

    gen.activeWs = (gen.activeWs || 0) + 1
    if (!gen.wsSockets) gen.wsSockets = new Set()
    gen.wsSockets.add(clientSocket)
    let upstreamSocket = null
    let closed = false
    const releaseWs = () => {
      if (closed) return
      closed = true
      gen.wsSockets?.delete(clientSocket)
      if (upstreamSocket) gen.wsSockets?.delete(upstreamSocket)
      gen.activeWs = Math.max(0, (gen.activeWs || 0) - 1)
      if (gen.state === 'draining' && gen !== getActiveGen() && !gen.retireLocked) {
        onCheckDrainingRetire(gen)
      }
    }

    upstreamSocket = net.connect(gen.port, upstreamHost, () => {
      gen.wsSockets?.add(upstreamSocket)
      clientSocket.setNoDelay(true)
      upstreamSocket.setNoDelay(true)

      // Reconstruct raw HTTP Upgrade request preserving exact header names & order,
      // stripping internal gateway routing headers.
      let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]
        if (STRIPPED_GATEWAY_ROUTING_HEADERS.has(String(name).toLowerCase())) continue
        rawReq += `${name}: ${req.rawHeaders[i + 1]}\r\n`
      }
      rawReq += '\r\n'
      upstreamSocket.write(rawReq)
      if (head && head.length > 0) {
        upstreamSocket.write(head)
      }

      if (refreshCookie) {
        const headerChunks = []
        let headerBytes = 0
        let handedOff = false
        const MAX_UPGRADE_HEADER_BYTES = 16 * 1024
        const handoff = (outBuf) => {
          if (handedOff) return
          handedOff = true
          upstreamSocket.off('data', onUpgradeHeaderChunk)
          upstreamSocket.off('end', onUpgradeHeaderEnd)
          if (outBuf && outBuf.length > 0) clientSocket.write(outBuf)
          upstreamSocket.pipe(clientSocket)
        }
        const onUpgradeHeaderChunk = (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          headerChunks.push(buf)
          headerBytes += buf.length
          const combined = Buffer.concat(headerChunks)
          const sep = combined.indexOf('\r\n\r\n')
          if (sep !== -1) {
            const headPart = combined.subarray(0, sep)
            const tailPart = combined.subarray(sep + 4)
            const is101 = /^HTTP\/\d+\.\d+\s+101\b/.test(headPart.toString('latin1'))
            if (is101 && gen === getActiveGen()) {
              const cookieLine = Buffer.from(
                `\r\nSet-Cookie: dsh_gen=${gen.genId}; Path=/; SameSite=Lax\r\n\r\n`,
                'latin1',
              )
              handoff(Buffer.concat([headPart, cookieLine, tailPart]))
            } else {
              handoff(combined)
            }
            return
          }
          if (headerBytes >= MAX_UPGRADE_HEADER_BYTES) {
            handoff(combined)
          }
        }
        const onUpgradeHeaderEnd = () => {
          if (!handedOff) {
            handedOff = true
            upstreamSocket.off('data', onUpgradeHeaderChunk)
            if (headerChunks.length > 0) clientSocket.write(Buffer.concat(headerChunks))
          }
        }
        upstreamSocket.on('data', onUpgradeHeaderChunk)
        upstreamSocket.once('end', onUpgradeHeaderEnd)
      } else {
        upstreamSocket.pipe(clientSocket)
      }
      clientSocket.pipe(upstreamSocket)
    })

    upstreamSocket.on('error', () => {
      clientSocket.destroy()
      releaseWs()
    })
    clientSocket.on('error', () => {
      upstreamSocket.destroy()
      releaseWs()
    })
    upstreamSocket.on('close', () => {
      clientSocket.destroy()
      releaseWs()
    })
    clientSocket.on('close', () => {
      upstreamSocket.destroy()
      releaseWs()
    })
  }
}

const server = http.createServer(createGatewayHttpHandler())

// Raw TCP passthrough for WebSocket Upgrade connections
server.on('upgrade', createGatewayUpgradeHandler())

async function shutdown(sig) {
  if (shuttingDown) return
  shuttingDown = true
  log(`Received ${sig}; shutting down gateway and all live generations`)
  server.close()
  const live = [...generations.values()].filter((gen) => gen.state !== 'retired')
  for (const gen of live) {
    retireGeneration(gen, `gateway-${sig}`, { allowActive: true })
  }
  if (live.length > 0) {
    const deadline = Date.now() + 4500
    while (Date.now() < deadline && live.some((gen) => gen.state !== 'retired')) {
      await new Promise((r) => setTimeout(r, 100))
    }
    const stubborn = live.filter((gen) => gen.state !== 'retired')
    for (const gen of stubborn) {
      log(`Force-killing stubborn Gen ${gen.genId} (pid=${gen.pid}) during gateway ${sig}`)
      try {
        process.kill(gen.pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    if (stubborn.length > 0) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  try {
    rmSync(GATEWAY_PID_FILE, { force: true })
    rmSync(ACTIVE_PID_FILE, { force: true })
  } catch {
    // ignore
  }
  process.exit(0)
}

async function main() {
  writeFileSync(TOKEN_FILE, CONTROL_TOKEN + '\n', { mode: 0o600 })
  writeFileSync(GATEWAY_PID_FILE, String(process.pid) + '\n')
  demoLogStream = createWriteStream(DEMO_LOG_FILE, { flags: 'a' })
  // Keep the long-lived proxy gateway resilient against stray socket/async errors.
  process.on('unhandledRejection', (err) => {
    log(`Warning: gateway unhandledRejection contained: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  })
  process.on('uncaughtException', (err) => {
    const code = err && typeof err === 'object' ? err.code : ''
    if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ECONNABORTED' || code === 'ERR_STREAM_DESTROYED' || code === 'ECANCELED') {
      log(`Warning: gateway transient socket error ignored (${code}): ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    log(`Warning: gateway uncaughtException contained: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  })
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  log(`Starting Dual-Generation Gateway on ${LISTEN_HOST}:${LISTEN_PORT} (home=${CANONICAL_HOME_DIR})`)
  await bootInitialOrReplace('initial-boot')
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    log(`Gateway listening on http://${LISTEN_HOST}:${LISTEN_PORT}`)
  })
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolveCanonicalDir(process.argv[1])).href

if (isMainModule) {
  main().catch((err) => {
    log(`Fatal gateway startup error: ${err instanceof Error ? err.stack || err.message : String(err)}`)
    process.exit(1)
  })
}
