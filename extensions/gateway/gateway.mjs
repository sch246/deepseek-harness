#!/usr/bin/env node
/**
 * Zero-dependency HTTP + WebSocket Dual-Generation Gateway for DSH isolated
 * instance (`127.0.0.1:3083` / `https://dsh-demo.sch246.top`).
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
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'

const INSTANCE_DIR = process.env.DSH_INSTANCE_DIR || '/root/dsh/instances/demo-kernel-3084'
const ENGINE_DIR = join(INSTANCE_DIR, 'engine')
const HOME_DIR = join(INSTANCE_DIR, 'home')
const LISTEN_HOST = process.env.DSH_HOST || '127.0.0.1'
const LISTEN_PORT = Number(process.env.DSH_PORT || 3083)
const TRUSTED_HOST = process.env.DSH_TRUSTED_HOST || 'dsh-demo.sch246.top'
const BASE_GEN_PORT = Number(process.env.DSH_BASE_GEN_PORT || 13083)
const DEFAULT_GRACE_MS = Number(process.env.DSH_DRAIN_GRACE_MS || 60_000)
const RETIRE_DEBOUNCE_MS = Number(process.env.DSH_RETIRE_DEBOUNCE_MS || 600)
const READY_TIMEOUT_MS = Number(process.env.DSH_READY_TIMEOUT_MS || 60_000)
const MAX_RETIRED_GENERATIONS = Number(process.env.DSH_MAX_RETIRED_GENS || 20)
const SYNC_FILE_PLUGINS_SCRIPT =
  process.env.DSH_SYNC_FILE_PLUGINS_SCRIPT || '/root/dsh/bin/sync-file-plugins.mjs'

const GATEWAY_PID_FILE = join(INSTANCE_DIR, 'gateway.pid')
const ACTIVE_PID_FILE = join(INSTANCE_DIR, 'demo.pid')
const GATEWAY_LOG_FILE = join(INSTANCE_DIR, 'gateway.log')
const DEMO_LOG_FILE = join(INSTANCE_DIR, 'demo.log')
const CHECKPOINT_FILE = join(INSTANCE_DIR, 'shell-reboot-checkpoint.json')
const TOKEN_FILE = join(INSTANCE_DIR, 'gateway-control.token')

const CONTROL_TOKEN =
  (process.env.DSH_GEN_CONTROL_TOKEN || '').trim() || randomBytes(24).toString('hex')

writeFileSync(TOKEN_FILE, CONTROL_TOKEN + '\n', { mode: 0o600 })
writeFileSync(GATEWAY_PID_FILE, String(process.pid) + '\n')

const demoLogStream = createWriteStream(DEMO_LOG_FILE, { flags: 'a' })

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

function listActiveSessionLocks(pid) {
  if (!pid) return []
  const locks = []
  try {
    const fdDir = `/proc/${pid}/fd`
    for (const fd of readdirSync(fdDir)) {
      try {
        const target = readlinkSync(join(fdDir, fd))
        if (target.startsWith(HOME_DIR) && target.endsWith('/session.lock')) {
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
  }
  generations.set(genId, gen)

  const prefix = `[gen-${genId}:pid-${proc.pid}] `
  proc.stdout.on('data', (chunk) => {
    demoLogStream.write(prefix + chunk.toString('utf8'))
  })
  proc.stderr.on('data', (chunk) => {
    demoLogStream.write(prefix + chunk.toString('utf8'))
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

function httpRequestJson(port, method, path, headers = {}, bodyObj = null, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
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
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode || 0, text, json })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

async function waitForReady(gen, timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (gen.state === 'retired') {
      throw new Error(`Gen ${gen.genId} exited prematurely (code=${gen.exitCode}) before becoming ready`)
    }
    try {
      const res = await httpRequestJson(
        gen.port,
        'GET',
        '/api/dsh-kernel-console.session',
        { host: `127.0.0.1:${gen.port}` },
        null,
        2000,
      )
      if (res.status === 200) {
        log(`Gen ${gen.genId} (pid=${gen.pid}, port=${gen.port}) is READY`)
        return
      }
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for Gen ${gen.genId} on port ${gen.port} to become ready`)
}

async function notifyDraining(gen, reason = 'gateway-rollout') {
  gen.state = 'draining'
  gen.drainedAt = new Date().toISOString()
  gen.idleSince = null
  try {
    const res = await httpRequestJson(
      gen.port,
      'POST',
      '/api/dsh-kernel-console.internal.drain',
      {
        host: `127.0.0.1:${gen.port}`,
        'x-dsh-gen-control-token': CONTROL_TOKEN,
      },
      { reason },
      3000,
    )
    log(`Notified Gen ${gen.genId} to enter draining (status=${res.status}, body=${res.text.slice(0, 200)})`)
  } catch (err) {
    log(`Warning: failed to notify Gen ${gen.genId} drain endpoint: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function retireGeneration(gen, reason) {
  if (gen.state === 'retired' || gen.retiring) return
  gen.retiring = true
  if (gen.monitorInterval) {
    clearInterval(gen.monitorInterval)
    gen.monitorInterval = null
  }
  const activeLocks = listActiveSessionLocks(gen.pid).length
  log(
    `Retiring Gen ${gen.genId} (pid=${gen.pid}, reason=${reason}, activeWs=${gen.activeWs}, activeStreams=${gen.activeStreams}, activeHttp=${gen.activeHttp}, activeSessionLocks=${activeLocks})`,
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
}

function checkDrainingRetire(gen) {
  if (!gen || gen.state !== 'draining' || gen.retiring) return
  const locks = listActiveSessionLocks(gen.pid)
  const busy = gen.activeWs > 0 || gen.activeStreams > 0 || gen.activeHttp > 0 || locks.length > 0
  const drainedMs = gen.drainedAt ? Date.now() - Date.parse(gen.drainedAt) : 0

  if (drainedMs >= gen.graceTimeoutMs) {
    retireGeneration(gen, `grace-timeout-${gen.graceTimeoutMs}ms`)
    return
  }

  if (!busy) {
    if (gen.idleSince === null) {
      gen.idleSince = Date.now()
    } else if (Date.now() - gen.idleSince >= RETIRE_DEBOUNCE_MS) {
      retireGeneration(gen, 'drained-clean')
    }
  } else {
    gen.idleSince = null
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

async function performRollout({ reason = 'gateway-rollout', graceTimeoutMs = DEFAULT_GRACE_MS } = {}) {
  if (rolloutPromise) return rolloutPromise
  rolloutPromise = (async () => {
    const oldGen = activeGen
    log(`Starting zero-disconnect rollout (oldGen=${oldGen?.genId ?? 'none'}, reason=${reason}, graceTimeoutMs=${graceTimeoutMs})`)

    await runSyncFilePluginsHook()

    const newGen = await spawnGeneration('candidate')
    try {
      await waitForReady(newGen)
    } catch (err) {
      retireGeneration(newGen, 'startup-failed')
      throw err
    }

    if (oldGen && oldGen.state === 'active') {
      await notifyDraining(oldGen, reason)
    }

    newGen.state = 'active'
    activeGen = newGen
    writeFileSync(ACTIVE_PID_FILE, String(newGen.pid) + '\n')
    log(`Atomic cutover complete: activeGen -> Gen ${newGen.genId} (pid=${newGen.pid}, port=${newGen.port})`)

    if (oldGen && oldGen.state === 'draining') {
      startDrainMonitor(oldGen, graceTimeoutMs)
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
    if (gen.state === 'draining') checkDrainingRetire(gen)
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
    if (gen.state === 'draining') checkDrainingRetire(gen)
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
    retireGeneration(gen, `gateway-${sig}`)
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

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

async function main() {
  log(`Starting Dual-Generation Gateway on ${LISTEN_HOST}:${LISTEN_PORT}`)
  await bootInitialOrReplace('initial-boot')
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    log(`Gateway listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> Gen ${activeGen.genId} (127.0.0.1:${activeGen.port})`)
  })
}

main().catch((err) => {
  log(`Fatal gateway startup error: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  process.exit(1)
})
