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
 *   1. Boot `Gen N+1` (candidate) and poll `/api/dsh-kernel-console.session` until 200 OK
 *   2. Notify `Gen N` via `/api/dsh-kernel-console.internal.drain` (draining write barrier + stop HMR/schedule)
 *   3. Atomically switch `activeGen = Gen N+1`
 *   4. Monitor `Gen N` active WS, active streams, active HTTP, and OS `session.lock` fds;
 *      retire `Gen N` via SIGTERM once drained (or grace timeout)
 * - Exit-233 compatibility fallback if active generation exits with code 233 outside rollout
 */

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  createWriteStream,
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
const DEFAULT_GRACE_MS = Number(process.env.DSH_DRAIN_GRACE_MS || 1_800_000)
const RETIRE_DEBOUNCE_MS = Number(process.env.DSH_RETIRE_DEBOUNCE_MS || 5_000)
const DRAIN_PROBE_INTERVAL_MS = Number(process.env.DSH_DRAIN_PROBE_INTERVAL_MS || 1_000)
const READY_TIMEOUT_MS = Number(process.env.DSH_READY_TIMEOUT_MS || 60_000)
const MAX_RETIRED_GENERATIONS = Number(process.env.DSH_MAX_RETIRED_GENS || 20)
const SYNC_FILE_PLUGINS_SCRIPT =
  process.env.DSH_SYNC_FILE_PLUGINS_SCRIPT || ''

const GATEWAY_PID_FILE = join(INSTANCE_DIR, 'gateway.pid')
const ACTIVE_PID_FILE = join(INSTANCE_DIR, 'demo.pid')
const GATEWAY_LOG_FILE = join(INSTANCE_DIR, 'gateway.log')
const DEMO_LOG_FILE = join(INSTANCE_DIR, 'demo.log')
const CHECKPOINT_FILE = join(INSTANCE_DIR, 'shell-reboot-checkpoint.json')
const TOKEN_FILE = join(INSTANCE_DIR, 'gateway-control.token')

const CONTROL_TOKEN =
  (process.env.DSH_GEN_CONTROL_TOKEN || '').trim() || randomBytes(24).toString('hex')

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
  activeSessionLocks = 0,
  drainProbeUnsupported = false,
  drainProbeInFlight = false,
  lastDrainProbeOk = false,
  runningSessions = null,
  drainedMs = 0,
  graceTimeoutMs = DEFAULT_GRACE_MS,
  idleSince = null,
  now = Date.now(),
  retireDebounceMs = RETIRE_DEBOUNCE_MS,
}) {
  if (drainedMs >= graceTimeoutMs) {
    return { action: 'retire', reason: `grace-timeout-${graceTimeoutMs}ms`, busy: true, nextIdleSince: null }
  }

  let busy = activeWs > 0 || activeStreams > 0 || activeHttp > 0
  if (!drainProbeUnsupported) {
    if (!lastDrainProbeOk || typeof runningSessions !== 'number') {
      busy = true
    } else if (runningSessions > 0) {
      busy = true
    }
  } else if (activeSessionLocks > 0) {
    busy = true
  }

  if (busy) {
    return { action: 'wait', reason: 'busy', busy: true, nextIdleSince: null }
  }

  // Never retire on a potentially stale runningSessions=0 while a fresh probe is still in flight,
  // but preserve idleSince so periodic probes do not perpetually reset the debounce window.
  if (!drainProbeUnsupported && drainProbeInFlight) {
    return { action: 'wait', reason: 'probe-in-flight', busy: false, nextIdleSince: idleSince }
  }

  if (idleSince === null) {
    return { action: 'wait', reason: 'debounce-start', busy: false, nextIdleSince: now }
  }

  if (now - idleSince >= retireDebounceMs) {
    return { action: 'retire', reason: 'drained-clean', busy: false, nextIdleSince: idleSince }
  }

  return { action: 'wait', reason: 'debouncing', busy: false, nextIdleSince: idleSince }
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
    activeSessionLocks: sessionLocks.length,
    runningSessions: alive ? gen.runningSessions : 0,
    rssMB: alive ? getRssMB(gen.pid) : 0,
    startedAt: gen.startedAt,
    drainedAt: gen.drainedAt,
    retiredAt: gen.retiredAt,
    exitCode: gen.exitCode,
  }
}

async function spawnGeneration(role = 'active') {
  const genId = nextGenId++
  const port = await allocatePort()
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
    DSH_GATEWAY_URL: `http://${LISTEN_HOST}:${LISTEN_PORT}`,
    DSH_GEN_CONTROL_TOKEN: CONTROL_TOKEN,
    DSH_GEN_ROLE: role,
  }

  log(`Spawning Gen ${genId} (role=${role}) on 127.0.0.1:${port}`)
  const proc = spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const gen = {
    genId,
    pid: proc.pid,
    port,
    state: 'starting',
    activeWs: 0,
    activeStreams: 0,
    activeHttp: 0,
    startedAt: new Date().toISOString(),
    drainedAt: null,
    retiredAt: null,
    exitCode: null,
    proc,
    idleSince: null,
    retiring: false,
    monitorInterval: null,
    killTimer: null,
    graceTimeoutMs: DEFAULT_GRACE_MS,
    runningSessions: null,
    lastDrainProbeOk: false,
    lastDrainProbeAt: 0,
    lastDrainProbeAttemptAt: 0,
    drainProbeInFlight: false,
    drainProbeUnsupported: false,
  }
  generations.set(genId, gen)

  const prefix = `[gen-${genId}:pid-${proc.pid}] `
  proc.stdout.on('data', (chunk) => {
    demoLogStream?.write(prefix + chunk.toString('utf8'))
  })
  proc.stderr.on('data', (chunk) => {
    demoLogStream?.write(prefix + chunk.toString('utf8'))
  })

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

    if (shuttingDown) return

    // Compatibility fallback for direct exit(233) outside an explicit rollout
    if (activeGen && activeGen.genId === gen.genId && code === 233 && !rolloutPromise) {
      log(`Captured exit 233 from active Gen ${gen.genId}; recording fallback checkpoint & starting successor`)
      if (!existsSync(CHECKPOINT_FILE)) {
        writeFileSync(
          CHECKPOINT_FILE,
          JSON.stringify(
            {
              version: 1,
              exitCode: 233,
              mode: 'shell-reboot-233',
              recordedBy: 'gateway.mjs',
              timestamp: new Date().toISOString(),
            },
            null,
            2,
          ) + '\n',
        )
      }
      void bootInitialOrReplace('exit-233-fallback').catch((err) => {
        log(`Fallback restart after exit 233 failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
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

export function validateReadyResponse(res, { requireHealthyEntries = false } = {}) {
  if (!res || res.status !== 200 || res.json?.ok !== true) {
    return { ready: false, fatal: false, failedEntries: [], error: `HTTP ${res?.status ?? 0}` }
  }
  const failedEntries = Array.isArray(res.json?.failedEntries)
    ? res.json.failedEntries.filter((id) => typeof id === 'string' && id.trim())
    : []
  if (failedEntries.length > 0 && requireHealthyEntries) {
    return {
      ready: false,
      fatal: true,
      failedEntries,
      error: `candidate reported failedEntries: ${failedEntries.join(', ')}`,
    }
  }
  return { ready: true, fatal: false, failedEntries, error: null }
}

export function validateDrainResponse(res) {
  if (!res || res.status !== 200) {
    return {
      ok: false,
      draining: false,
      runningSessions: null,
      error: `drain endpoint returned HTTP ${res?.status ?? 0}`,
    }
  }
  if (!res.json || res.json.ok !== true || res.json.draining !== true) {
    return {
      ok: false,
      draining: false,
      runningSessions: null,
      error: `drain endpoint did not confirm draining state (body=${String(res.text || '').slice(0, 200)})`,
    }
  }
  const runningSessions =
    typeof res.json.runningSessions === 'number' && Number.isFinite(res.json.runningSessions)
      ? res.json.runningSessions
      : null
  return { ok: true, draining: true, runningSessions, error: null }
}

export async function waitForReady(
  gen,
  timeoutMs = READY_TIMEOUT_MS,
  {
    requireHealthyEntries = false,
    requestJson = httpRequestJson,
    pollIntervalMs = 250,
  } = {},
) {
  const deadline = Date.now() + timeoutMs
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
      const check = validateReadyResponse(res, { requireHealthyEntries })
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
  throw new Error(`Timed out waiting for Gen ${gen.genId} on port ${gen.port} to become ready`)
}

function markGenDraining(gen, runningSessions) {
  gen.state = 'draining'
  gen.drainedAt = new Date().toISOString()
  gen.idleSince = null
  gen.drainProbeUnsupported = false
  if (typeof runningSessions === 'number' && Number.isFinite(runningSessions)) {
    gen.runningSessions = runningSessions
    gen.lastDrainProbeOk = true
    const now = Date.now()
    gen.lastDrainProbeAt = now
    gen.lastDrainProbeAttemptAt = now
  } else {
    gen.runningSessions = null
    gen.lastDrainProbeOk = false
    gen.lastDrainProbeAt = 0
    gen.lastDrainProbeAttemptAt = 0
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
      const runningSessions =
        probeRes.status === 200 &&
        typeof probeRes.json.runningSessions === 'number' &&
        Number.isFinite(probeRes.json.runningSessions)
          ? probeRes.json.runningSessions
          : null
      return { known: true, draining: probeRes.json.draining, runningSessions }
    }
    return { known: false, error: `unexpected drain-status HTTP ${probeRes?.status ?? 0}` }
  } catch (err) {
    return { known: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function notifyDraining(
  gen,
  reason = 'gateway-rollout',
  {
    requestJson = httpRequestJson,
    controlToken = CONTROL_TOKEN,
    reconcileProbe = (target) => reconcileDrainStateViaProbe(target, requestJson, controlToken),
  } = {},
) {
  if (!gen || gen.state === 'retired') {
    return { ok: true, skipped: true, reason: 'already-retired' }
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
      { reason },
      3000,
    )
  } catch (err) {
    isAmbiguousTransportError = true
    failureMsg = err instanceof Error ? err.message : String(err)
  }

  if (!isAmbiguousTransportError) {
    const check = validateDrainResponse(res)
    if (check.ok) {
      markGenDraining(gen, check.runningSessions)
      log(`Notified Gen ${gen.genId} to enter draining (status=${res.status}, runningSessions=${check.runningSessions ?? 'unknown'})`)
      return { ok: true, draining: true, runningSessions: check.runningSessions }
    }
    failureMsg = check.error
  }

  if (gen.state === 'retired') {
    log(`Gen ${gen.genId} exited while sending drain notification (${failureMsg}); continuing rollout`)
    return { ok: true, skipped: true, reason: 'exited-during-drain' }
  }

  // On transport timeout/disconnect, oldGen may have already committed enterDraining() before replying.
  // Probe drain-status once to reconcile actual state before deciding whether to cut over or abort.
  if (isAmbiguousTransportError) {
    const reconciled = await reconcileProbe(gen)
    if (gen.state === 'retired') {
      log(`Gen ${gen.genId} exited during drain reconciliation (${failureMsg}); continuing rollout`)
      return { ok: true, skipped: true, reason: 'exited-during-drain' }
    }
    if (reconciled.known && reconciled.draining === true) {
      markGenDraining(gen, reconciled.runningSessions)
      log(
        `Reconciled Gen ${gen.genId} via drain-status after "${failureMsg}": draining=true, runningSessions=${reconciled.runningSessions ?? 'unknown'}`,
      )
      return {
        ok: true,
        draining: true,
        reconciledViaProbe: true,
        runningSessions: reconciled.runningSessions,
      }
    }
    if (reconciled.known && reconciled.draining === false) {
      log(
        `Confirmed Gen ${gen.genId} is NOT draining after "${failureMsg}"; aborting cutover cleanly to keep oldGen active`,
      )
      throw new Error(`Failed to notify Gen ${gen.genId} to enter draining (confirmed still active): ${failureMsg}`)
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
  { requestJson = httpRequestJson, controlToken = CONTROL_TOKEN } = {},
) {
  if (!gen || gen.state === 'retired' || gen.retiring || gen.drainProbeUnsupported || gen.drainProbeInFlight) {
    return
  }
  gen.drainProbeInFlight = true
  gen.lastDrainProbeAttemptAt = Date.now()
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
      gen.drainProbeUnsupported = true
      gen.lastDrainProbeOk = false
      log(`Gen ${gen.genId} does not expose internal.drain-status (404); falling back to canonical session.lock tracking`)
      return
    }
    if (res.status === 200 && res.json && typeof res.json.runningSessions === 'number') {
      gen.runningSessions = res.json.runningSessions
      gen.lastDrainProbeOk = true
      gen.lastDrainProbeAt = Date.now()
      return
    }
    gen.lastDrainProbeOk = false
  } catch {
    gen.lastDrainProbeOk = false
  } finally {
    gen.lastDrainProbeAttemptAt = Date.now()
    gen.drainProbeInFlight = false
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

  if (
    !gen.drainProbeUnsupported &&
    !gen.drainProbeInFlight &&
    now - lastAttemptAt >= DRAIN_PROBE_INTERVAL_MS
  ) {
    void probe(gen).then(() => {
      if (gen.state === 'draining' && !gen.retiring) {
        checkDrainingRetire(gen, { probe, retire, listLocks, isActiveGen })
      }
    })
  }

  const locks = listLocks(gen.pid)
  const decision = evaluateDrainRetireDecision({
    activeWs: gen.activeWs,
    activeStreams: gen.activeStreams,
    activeHttp: gen.activeHttp,
    activeSessionLocks: locks.length,
    drainProbeUnsupported: gen.drainProbeUnsupported,
    drainProbeInFlight: Boolean(gen.drainProbeInFlight),
    lastDrainProbeOk: gen.lastDrainProbeOk,
    runningSessions: gen.runningSessions,
    drainedMs,
    graceTimeoutMs: gen.graceTimeoutMs,
    idleSince: gen.idleSince,
    now,
    retireDebounceMs: RETIRE_DEBOUNCE_MS,
  })

  gen.idleSince = decision.nextIdleSince
  if (decision.action === 'retire') {
    retire(gen, decision.reason)
  }
}

function startDrainMonitor(gen, graceTimeoutMs = DEFAULT_GRACE_MS) {
  gen.graceTimeoutMs = graceTimeoutMs
  if (gen.monitorInterval) clearInterval(gen.monitorInterval)
  gen.monitorInterval = setInterval(() => checkDrainingRetire(gen), 250)
  gen.monitorInterval.unref()
  checkDrainingRetire(gen)
}

async function bootInitialOrReplace(reason = 'startup') {
  const gen = await spawnGeneration('active')
  await waitForReady(gen)
  gen.state = 'active'
  activeGen = gen
  writeFileSync(ACTIVE_PID_FILE, String(gen.pid) + '\n')
  log(`Active generation set to Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}, reason=${reason})`)
  return gen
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
  graceTimeoutMs = DEFAULT_GRACE_MS,
  syncHook = runSyncFilePluginsHook,
  spawnGen = spawnGeneration,
  waitReady = waitForReady,
  drainGen = notifyDraining,
  retireGen = retireGeneration,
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

  const requireHealthyEntries = Boolean(oldGen && oldGen.state === 'active')
  const newGen = await spawnGen('candidate')
  try {
    await waitReady(newGen, READY_TIMEOUT_MS, { requireHealthyEntries })
  } catch (err) {
    retireGen(newGen, 'startup-failed')
    throw err
  }

  if (oldGen && oldGen.state === 'active') {
    try {
      await drainGen(oldGen, reason)
    } catch (err) {
      if (oldGen.state !== 'retired') {
        retireGen(newGen, err?.drainStateUnknown ? 'drain-state-unknown' : 'drain-notify-failed')
        throw err
      }
      log(`Old Gen ${oldGen.genId} exited during drain failure; proceeding with cutover to Gen ${newGen.genId}`)
    }
  }

  if (newGen.state === 'retired' || newGen.retiring) {
    if (oldGen && oldGen.state === 'draining') {
      oldGen.retireLocked = true
      if (oldGen.monitorInterval) {
        clearInterval(oldGen.monitorInterval)
        oldGen.monitorInterval = null
      }
      oldGen.idleSince = null
    }
    const msg =
      `Candidate Gen ${newGen.genId} exited (code=${newGen.exitCode ?? 'unknown'}) before cutover; ` +
      `refusing to mark retired candidate active (oldGen=${oldGen?.genId ?? 'none'}, oldState=${oldGen?.state ?? 'none'}). ` +
      `Old Gen ${oldGen?.genId ?? 'none'} remains active and locked against automatic drain retirement until a subsequent rollout replaces it (note: its HMR watcher is closed).`
    log(`Error: ${msg}`)
    throw new Error(msg)
  }

  try {
    activateGen(newGen)
    log(`Atomic cutover complete: activeGen -> Gen ${newGen.genId} (pid=${newGen.pid}, port=${newGen.port})`)
  } finally {
    if (newGen.state === 'active' && oldGen && oldGen.state === 'draining') {
      oldGen.retireLocked = false
      monitorDrain(oldGen, graceTimeoutMs)
    }
  }

  return {
    ok: true,
    reason,
    previousGenId: oldGen?.genId ?? null,
    previousPid: oldGen?.pid ?? null,
    previousState: oldGen?.state ?? null,
    activeGenId: newGen.genId,
    activePid: newGen.pid,
    activePort: newGen.port,
    graceTimeoutMs,
    timestamp: new Date().toISOString(),
  }
}

async function performRollout({ reason = 'gateway-rollout', graceTimeoutMs = DEFAULT_GRACE_MS } = {}) {
  if (rolloutPromise) return rolloutPromise
  rolloutPromise = (async () => {
    const oldGen = activeGen
    log(`Starting zero-disconnect rollout (oldGen=${oldGen?.genId ?? 'none'}, reason=${reason}, graceTimeoutMs=${graceTimeoutMs})`)
    return await executeRolloutSteps({ oldGen, reason, graceTimeoutMs })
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

function selectTargetGeneration(req, isUpgrade = false) {
  if (!activeGen) return { gen: null, refreshCookie: false }

  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
  const forceLatest = urlObj.searchParams.get('gen') === 'latest'
  const secFetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase()
  const accept = String(req.headers.accept || '').toLowerCase()
  const isRootHtmlNav =
    !isUpgrade &&
    req.method === 'GET' &&
    (secFetchMode === 'navigate' ||
      (urlObj.pathname === '/' && !req.headers['x-dsh-gen'] && (accept.includes('text/html') || accept === '*/*' || accept === '')))

  if (forceLatest || isRootHtmlNav) {
    return { gen: activeGen, refreshCookie: true }
  }

  const headerGen = req.headers['x-dsh-gen'] ? Number(req.headers['x-dsh-gen']) : null
  const cookies = parseCookies(req.headers.cookie)
  const cookieGen = cookies.dsh_gen ? Number(cookies.dsh_gen) : null
  const requestedGenId = Number.isInteger(headerGen) ? headerGen : Number.isInteger(cookieGen) ? cookieGen : null

  if (requestedGenId !== null) {
    const candidate = generations.get(requestedGenId)
    if (candidate && (candidate.state === 'active' || candidate.state === 'draining')) {
      return {
        gen: candidate,
        refreshCookie: !cookieGen && candidate.genId === activeGen.genId,
      }
    }
  }

  return { gen: activeGen, refreshCookie: true }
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

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)

  // Local-only Gateway control endpoints
  if (urlObj.pathname === '/_gateway/status' && req.method === 'GET') {
    if (!isLocalControlRequest(req)) {
      return sendJson(res, 403, { ok: false, error: 'FORBIDDEN_GATEWAY_CONTROL' })
    }
    const list = [...generations.values()]
      .sort((a, b) => a.genId - b.genId)
      .map(serializeGeneration)
    return sendJson(res, 200, {
      ok: true,
      gatewayPid: process.pid,
      listenHost: LISTEN_HOST,
      listenPort: LISTEN_PORT,
      activeGenId: activeGen?.genId ?? null,
      rollingOut: Boolean(rolloutPromise),
      generations: list,
    })
  }

  if (urlObj.pathname === '/_gateway/rollout' && req.method === 'POST') {
    if (!isLocalControlRequest(req)) {
      return sendJson(res, 403, { ok: false, error: 'FORBIDDEN_GATEWAY_CONTROL' })
    }
    try {
      const raw = await readReqBody(req)
      const body = raw.trim() ? JSON.parse(raw) : {}
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'manual-rollout'
      const graceTimeoutMs =
        typeof body.graceTimeoutMs === 'number' && Number.isFinite(body.graceTimeoutMs) && body.graceTimeoutMs >= 1000
          ? body.graceTimeoutMs
          : DEFAULT_GRACE_MS
      const receipt = await performRollout({ reason, graceTimeoutMs })
      return sendJson(res, 200, receipt)
    } catch (err) {
      return sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Proxy normal HTTP / SSE traffic
  const { gen, refreshCookie } = selectTargetGeneration(req, false)
  if (!gen) {
    return sendJson(res, 503, { ok: false, error: 'NO_ACTIVE_GENERATION' })
  }

  gen.activeHttp += 1
  let isStream = String(req.headers.accept || '').toLowerCase().includes('text/event-stream')
  if (isStream) gen.activeStreams += 1

  let released = false
  const release = () => {
    if (released) return
    released = true
    gen.activeHttp = Math.max(0, gen.activeHttp - 1)
    if (isStream) gen.activeStreams = Math.max(0, gen.activeStreams - 1)
    if (gen.state === 'draining' && gen !== activeGen && !gen.retireLocked) checkDrainingRetire(gen)
  }

  const upstreamHeaders = { ...req.headers }
  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: gen.port,
      path: req.url,
      method: req.method,
      headers: upstreamHeaders,
    },
    (proxyRes) => {
      const ct = String(proxyRes.headers['content-type'] || '').toLowerCase()
      if (!isStream && ct.includes('text/event-stream')) {
        isStream = true
        gen.activeStreams += 1
      }

      const respHeaders = { ...proxyRes.headers }
      respHeaders['x-dsh-gen'] = String(gen.genId)
      respHeaders['x-dsh-gen-pid'] = String(gen.pid)
      if (refreshCookie) {
        appendSetCookie(respHeaders, `dsh_gen=${gen.genId}; Path=/; SameSite=Lax`)
      }

      res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, respHeaders)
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

  req.pipe(proxyReq)
})

// Raw TCP passthrough for WebSocket Upgrade connections
server.on('upgrade', (req, clientSocket, head) => {
  const { gen } = selectTargetGeneration(req, true)
  if (!gen) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
    clientSocket.destroy()
    return
  }

  gen.activeWs += 1
  let closed = false
  const releaseWs = () => {
    if (closed) return
    closed = true
    gen.activeWs = Math.max(0, gen.activeWs - 1)
    if (gen.state === 'draining' && gen !== activeGen && !gen.retireLocked) checkDrainingRetire(gen)
  }

  const upstreamSocket = net.connect(gen.port, '127.0.0.1', () => {
    clientSocket.setNoDelay(true)
    upstreamSocket.setNoDelay(true)

    // Reconstruct raw HTTP Upgrade request preserving exact header names & order
    let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawReq += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`
    }
    rawReq += '\r\n'
    upstreamSocket.write(rawReq)
    if (head && head.length > 0) {
      upstreamSocket.write(head)
    }

    upstreamSocket.pipe(clientSocket)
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
})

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
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  log(`Starting Dual-Generation Gateway on ${LISTEN_HOST}:${LISTEN_PORT} (home=${CANONICAL_HOME_DIR})`)
  await bootInitialOrReplace('initial-boot')
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    log(`Gateway listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> Gen ${activeGen.genId} (127.0.0.1:${activeGen.port})`)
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
