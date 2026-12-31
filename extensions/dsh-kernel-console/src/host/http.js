/**
 * Read-only HTTP API routes for @local/dsh-kernel-console under
 * `/api/dsh-kernel-console.*` via DSH `connection.fetch.register`.
 *
 * Security model (aligned with @local/dsh-workspace-intent-tree):
 * - Per-instance `uiSessionToken` lives strictly in Host process memory.
 * - `GET /api/dsh-kernel-console.session` issues the token only to trusted
 *   same-origin Web UI browser requests (never to agent-marked callers).
 * - `POST /api/dsh-kernel-console.apply` enforces same-origin + anti-agent
 *   headers + constant-time `uiSessionToken` check, and in Slice 1 always
 *   returns structured `501` (`DRY_RUN_ONLY`) to prevent premature mutation.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { DISCOVERY_SCOPES, SIMULATION_MODES } from '../core/constants.js'

export const UI_TOKEN_HEADER = 'x-dsh-kernel-console-ui-token'
export const GEN_CONTROL_TOKEN_HEADER = 'x-dsh-gen-control-token'

const AGENT_MARKER_HEADERS = [
  'x-dsh-agent',
  'x-agent-id',
  'x-dsh-session-id',
  'x-dsh-tool-call',
]

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })
}

async function readJsonBody(request) {
  const text = await request.text()
  if (!text.trim()) return {}
  return JSON.parse(text)
}

function parseAuthority(rawHost, fallbackScheme = 'http:') {
  if (!rawHost || typeof rawHost !== 'string') return null
  try {
    return new URL(`${fallbackScheme}//${rawHost.trim()}`).host.toLowerCase()
  } catch {
    return null
  }
}

function resolveRequestHost(request) {
  const hostHeader = request.headers.get('host')
  if (hostHeader) {
    const scheme = request.headers.get('x-forwarded-proto') === 'https' ? 'https:' : 'http:'
    return parseAuthority(hostHeader, scheme)
  }
  try {
    return new URL(request.url).host.toLowerCase()
  } catch {
    return null
  }
}

function isSameHostUrl(rawUrl, expectedHost) {
  if (!rawUrl || !expectedHost) return false
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.host.toLowerCase() === expectedHost
  } catch {
    return false
  }
}

export function hasAgentMarker(request, body = null) {
  for (const h of AGENT_MARKER_HEADERS) {
    const val = request.headers.get(h)
    if (val && val.trim()) return true
  }
  const roleHeader = request.headers.get('x-actor-role')
  if (roleHeader && roleHeader.trim().toLowerCase() === 'agent') return true
  if (
    body &&
    typeof body === 'object' &&
    String(body.actorRole || '').trim().toLowerCase() === 'agent'
  ) {
    return true
  }
  return false
}

export function isTrustedWebUiOrigin(request) {
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase()
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'same-site' &&
    secFetchSite !== 'none'
  ) {
    return false
  }

  const expectedHost = resolveRequestHost(request)
  const origin = request.headers.get('origin')
  const referer = request.headers.get('referer')
  const cookie = request.headers.get('cookie')

  if (origin !== null && !isSameHostUrl(origin, expectedHost)) {
    return false
  }

  if (secFetchSite === 'same-origin') return true
  if (origin && isSameHostUrl(origin, expectedHost)) return true
  if (referer && isSameHostUrl(referer, expectedHost)) return true
  if (cookie && cookie.trim().length > 0 && origin === null) return true

  return false
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function verifyApplyRequest(request, body, uiToken) {
  if (hasAgentMarker(request, body)) {
    return { ok: false, reason: 'agent_marker_rejected' }
  }
  if (!isTrustedWebUiOrigin(request)) {
    return { ok: false, reason: 'untrusted_origin_or_missing_session' }
  }
  const provided = (request.headers.get(UI_TOKEN_HEADER) || '').trim()
  if (!provided || !constantTimeEquals(provided, uiToken)) {
    return { ok: false, reason: 'missing_or_invalid_ui_token' }
  }
  return { ok: true }
}

function canInvokeHttpProbe(request, policy) {
  const isAgent = hasAgentMarker(request)
  if (!isAgent && isTrustedWebUiOrigin(request)) {
    return { allowed: true, reason: 'trusted-web-ui' }
  }
  if (policy?.agentControl?.allowProbe === true) {
    return { allowed: true, reason: 'agent-probe-allowed' }
  }
  return {
    allowed: false,
    reason: isAgent ? 'agent_probe_disabled' : 'untrusted_origin_probe_disabled',
  }
}

export function registerKernelConsoleHttpRoutes(connection, { service }) {
  const disposers = []
  const uiSessionToken = randomBytes(24).toString('hex')

  const maybeUiTokenHeader = (request) => {
    if (!hasAgentMarker(request) && isTrustedWebUiOrigin(request)) {
      return { [UI_TOKEN_HEADER]: uiSessionToken }
    }
    return {}
  }

  const mount = (routePath, methods, handler) => {
    disposers.push(
      connection.fetch.register({
        path: routePath,
        methods,
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const url = new URL(request.url, 'http://localhost')
            return await handler(request, url)
          } catch (err) {
            const status = err instanceof SyntaxError ? 400 : 500
            return jsonResponse(
              {
                ok: false,
                error: {
                  code: status === 400 ? 'INVALID_JSON' : 'INTERNAL_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                },
              },
              status,
            )
          }
        },
      }),
    )
  }

  // GET /api/dsh-kernel-console.session?probe=1
  mount('/api/dsh-kernel-console.session', ['GET'], async (req, url) => {
    const trusted = !hasAgentMarker(req) && isTrustedWebUiOrigin(req)
    const probeRaw = url.searchParams.get('probe')
    const shouldProbe = probeRaw === '1' || probeRaw === 'true'
    let probeResult = null
    let probeError = null
    let probeDenied = false
    if (shouldProbe) {
      const probeGate = canInvokeHttpProbe(req, service.getPolicy())
      if (probeGate.allowed) {
        try {
          probeResult = await service.probeDiskChanges({ force: false })
        } catch (err) {
          probeError = err instanceof Error ? err.message : String(err)
          service._log?.('warn', 'active disk probe during session request failed', err)
          probeResult = null
        }
      } else {
        probeDenied = true
      }
    }
    const kernelInfo = service.getKernelSessionInfo()
    return jsonResponse(
      {
        ok: true,
        mode: kernelInfo.mode,
        slice: kernelInfo.slice,
        applyEnabled: kernelInfo.applyEnabled,
        generationId: kernelInfo.generationId ?? null,
        pid: kernelInfo.pid ?? process.pid,
        draining: Boolean(kernelInfo.draining),
        drainedAt: kernelInfo.drainedAt ?? null,
        gatewayEnabled: Boolean(kernelInfo.gatewayEnabled),
        coreServicesReady: kernelInfo.coreServicesReady ?? null,
        missingCoreServices: kernelInfo.missingCoreServices ?? [],
        liveSlotServices: kernelInfo.liveSlotServices,
        liveSlots: kernelInfo.liveSlots,
        generationSlots: kernelInfo.generationSlots ?? [],
        pendingChanges: kernelInfo.pendingChanges,
        pendingPlan: kernelInfo.pendingPlan,
        failedEntries: kernelInfo.failedEntries ?? [],
        blueGreenNeeded: kernelInfo.blueGreenNeeded ?? { needed: false, reasons: [] },
        policy: kernelInfo.policy,
        lastAutoReload: kernelInfo.lastAutoReload ?? null,
        recentAgentActions: kernelInfo.recentAgentActions ?? [],
        ...(probeResult
          ? {
              probeSupported: Boolean(probeResult.supported),
              probeThrottled: Boolean(probeResult.throttled),
              lastProbe: probeResult.probe ?? null,
            }
          : {}),
        ...(probeError ? { probeError } : {}),
        ...(probeDenied ? { probeDenied: true } : {}),
        trustedWebUi: trusted,
        tokenHeader: UI_TOKEN_HEADER,
        ...(trusted ? { uiSessionToken } : {}),
        supportedScopes: Object.values(DISCOVERY_SCOPES),
        supportedSimulationModes: Object.values(SIMULATION_MODES),
        profilePath: service.profilePath,
        engineRoot: service.engineRoot,
      },
      200,
      maybeUiTokenHeader(req),
    )
  })

  // POST /api/dsh-kernel-console.probe
  // Actively stats loaded modules on disk via HMR without applying or restarting anything.
  // Allowed for trusted same-origin Web UI, or for external/agent callers when policy.agentControl.allowProbe is true.
  mount('/api/dsh-kernel-console.probe', ['POST'], async (req) => {
    const probeGate = canInvokeHttpProbe(req, service.getPolicy())
    if (!probeGate.allowed) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_PROBE',
            reason: probeGate.reason,
            message:
              'Active disk probing via HTTP is disabled for non-UI/agent callers by Kernel Console policy (policy.agentControl.allowProbe=false).',
          },
        },
        403,
      )
    }
    const result = await service.probeDiskChanges({ force: true })
    return jsonResponse(result, 200, maybeUiTokenHeader(req))
  })

  // GET / POST /api/dsh-kernel-console.policy
  // Note: DSH connection.fetch.register rejects duplicate exact paths, so GET and POST share one registration.
  // Updating probe / auto-reload / agent-control policies requires trusted Web UI auth.
  mount('/api/dsh-kernel-console.policy', ['GET', 'POST'], async (req) => {
    if (req.method === 'GET') {
      return jsonResponse(
        {
          ok: true,
          policy: service.getPolicy(),
          lastAutoReload: service.getLastAutoReload(),
        },
        200,
        maybeUiTokenHeader(req),
      )
    }
    const body = await readJsonBody(req)
    const auth = verifyApplyRequest(req, body, uiSessionToken)
    if (!auth.ok) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_POLICY',
            reason: auth.reason,
            message:
              'Updating kernel console policy requires a trusted same-origin Web UI session with a valid in-memory UI token.',
          },
        },
        403,
      )
    }
    const patch = body && typeof body.policy === 'object' && body.policy !== null ? body.policy : body
    const policy = service.updatePolicy(patch)
    return jsonResponse(
      {
        ok: true,
        policy,
        lastAutoReload: service.getLastAutoReload(),
      },
      200,
      maybeUiTokenHeader(req),
    )
  })

  // GET /api/dsh-kernel-console.internal.health
  mount('/api/dsh-kernel-console.internal.health', ['GET'], async () => {
    const kernelInfo = service.getKernelSessionInfo()
    const drainStatus = service.getDrainStatus()
    return jsonResponse({
      ok: true,
      generationId: kernelInfo.generationId ?? null,
      pid: kernelInfo.pid ?? process.pid,
      draining: Boolean(kernelInfo.draining),
      drainedAt: kernelInfo.drainedAt ?? null,
      coreServicesReady: kernelInfo.coreServicesReady ?? null,
      missingCoreServices: kernelInfo.missingCoreServices ?? [],
      drainStatusOk: drainStatus.ok,
      runningSessions: drainStatus.ok ? drainStatus.runningSessions : null,
      ...(drainStatus.ok ? {} : { drainStatusError: drainStatus.error }),
      rssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    })
  })

  // GET /api/dsh-kernel-console.internal.drain-status
  // Authoritative in-process running-turn telemetry for the dual-generation gateway.
  mount('/api/dsh-kernel-console.internal.drain-status', ['GET'], async (req) => {
    const expectedToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    const providedToken = (req.headers.get(GEN_CONTROL_TOKEN_HEADER) || '').trim()
    if (!expectedToken || !providedToken || !constantTimeEquals(providedToken, expectedToken)) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_CONTROL',
            message: 'Invalid or missing generation control token.',
          },
        },
        403,
      )
    }
    const drainStatus = service.getDrainStatus()
    return jsonResponse(drainStatus, drainStatus.ok ? 200 : (drainStatus.statusCode || 503))
  })

  // POST /api/dsh-kernel-console.internal.probe-prestep
  // Zero-LLM, zero-side-effect in-process verification that the `agent/pre-step`
  // waterfall chain forwards `next()` and returns a valid PreStepDecision across all loaded plugins.
  mount('/api/dsh-kernel-console.internal.probe-prestep', ['POST'], async (req) => {
    const expectedToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    const providedToken = (req.headers.get(GEN_CONTROL_TOKEN_HEADER) || '').trim()
    if (!expectedToken || !providedToken || !constantTimeEquals(providedToken, expectedToken)) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_CONTROL',
            message: 'Invalid or missing generation control token.',
          },
        },
        403,
      )
    }
    const result = await service.probePreStepWaterfall()
    return jsonResponse(result, result.ok ? 200 : 503)
  })

  const requireGenControlToken = (req) => {
    const expectedToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    const providedToken = (req.headers.get(GEN_CONTROL_TOKEN_HEADER) || '').trim()
    if (!expectedToken || !providedToken || !constantTimeEquals(providedToken, expectedToken)) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_CONTROL',
            message: 'Invalid or missing generation control token.',
          },
        },
        403,
      )
    }
    return null
  }

  // POST /api/dsh-kernel-console.internal.drain
  mount('/api/dsh-kernel-console.internal.drain', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'gateway-rollout'
    const rolloutId = typeof body.rolloutId === 'string' && body.rolloutId.trim() ? body.rolloutId.trim() : null
    const admissionDrainTimeoutMs =
      typeof body.admissionDrainTimeoutMs === 'number' && Number.isFinite(body.admissionDrainTimeoutMs)
        ? body.admissionDrainTimeoutMs
        : undefined
    const storageDrainTimeoutMs =
      typeof body.storageDrainTimeoutMs === 'number' && Number.isFinite(body.storageDrainTimeoutMs)
        ? body.storageDrainTimeoutMs
        : undefined
    const result = await service.enterDraining({
      reason,
      rolloutId,
      ...(admissionDrainTimeoutMs !== undefined ? { admissionDrainTimeoutMs } : {}),
      ...(storageDrainTimeoutMs !== undefined ? { storageDrainTimeoutMs } : {}),
    })
    return jsonResponse(result, result.statusCode || (result.ok ? 200 : 409))
  })

  // POST /api/dsh-kernel-console.internal.drain-abort
  mount('/api/dsh-kernel-console.internal.drain-abort', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const rolloutId = typeof body.rolloutId === 'string' && body.rolloutId.trim() ? body.rolloutId.trim() : null
    const result = service.abortDraining({ rolloutId })
    return jsonResponse(result, result.statusCode || (result.ok ? 200 : 409))
  })

  // POST /api/dsh-kernel-console.internal.draining-owners
  // Pushed by the dual-generation gateway to inform the active generation of sessions
  // still running on live draining generations (for live UI state, tailing, and archive coordination).
  mount('/api/dsh-kernel-console.internal.draining-owners', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const result = service.updateDrainingOwners({
      sessions: Array.isArray(body.sessions) ? body.sessions : [],
      uncertain: Boolean(body.uncertain),
      ports: Array.isArray(body.ports) ? body.ports : [],
    })
    return jsonResponse(result, result.statusCode || (result.ok ? 200 : 503))
  })

  // POST /api/dsh-kernel-console.internal.archive-activity
  // Invoked by the active generation during `workspace.archiveSession` to discover
  // active turns, subagent descendants, and background jobs still live on this draining generation.
  mount('/api/dsh-kernel-console.internal.archive-activity', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const result = await service.archiveActivitySession(body.sessionId)
    return jsonResponse(result, result.ok ? 200 : (result.statusCode || 500))
  })

  // POST /api/dsh-kernel-console.internal.archive-stop
  // Invoked by the active generation when `workspace.archiveSession(..., { stopActivity: true })`
  // archives a session whose active turn/subagents/jobs still live on this draining generation.
  mount('/api/dsh-kernel-console.internal.archive-stop', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const result = await service.archiveStopSession(body.sessionId)
    return jsonResponse(result, result.ok ? 200 : (result.statusCode || 400))
  })

  // POST /api/dsh-kernel-console.internal.session-state
  // Returns live Agent execution, queue, and pending-input state from a retiring owner generation.
  mount('/api/dsh-kernel-console.internal.session-state', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const result = service.getLocalSessionState(body.sessionId)
    return jsonResponse(result, result.ok ? 200 : (result.statusCode || 400))
  })

  // POST /api/dsh-kernel-console.internal.session-follow
  // Streams live committed Session events and optional assistant-stream deltas as NDJSON,
  // terminating with an exact `handoff` cursor once the retiring owner finishes or disposes.
  mount('/api/dsh-kernel-console.internal.session-follow', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return jsonResponse(
        { ok: false, error: { code: 'INVALID_SESSION_ID', message: 'sessionId is required' } },
        400,
      )
    }
    const stream = service.createLocalSessionFollowStream({
      sessionId: body.sessionId.trim(),
      afterSeq: Number.isInteger(body.afterSeq) ? body.afterSeq : -1,
      assistantStream: body.assistantStream === true,
      signal: req.signal,
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  })

  // POST /api/dsh-kernel-console.internal.remote-events
  // Streams unsettled and future waterfall remote events (approvals, user questions)
  // from this retiring generation to the active generation's cross-gen bridge.
  mount('/api/dsh-kernel-console.internal.remote-events', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const stream = service.createLocalRemoteEventsStream({ signal: req.signal })
    if (!stream) {
      return jsonResponse(
        { ok: false, error: { code: 'GATEWAY_UNAVAILABLE', message: 'typertGateway cross-gen bridge is unavailable' } },
        503,
      )
    }
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  })

  // POST /api/dsh-kernel-console.internal.remote-event-result
  // Receives a bridged browser outcome from the active generation and settles the
  // corresponding pending waterfall event inside this retiring generation.
  mount('/api/dsh-kernel-console.internal.remote-event-result', ['POST'], async (req) => {
    const denied = requireGenControlToken(req)
    if (denied) return denied
    const body = await readJsonBody(req)
    const result = service.receiveLocalRemoteEventResult({
      eventId: body.eventId,
      outcome: body.outcome,
    })
    return jsonResponse(result, result.statusCode || (result.ok ? 200 : 400))
  })

  // GET /api/dsh-kernel-console.graph?scope=host|browser|all&refresh=1
  mount('/api/dsh-kernel-console.graph', ['GET'], async (req, url) => {
    const scope = url.searchParams.get('scope') || DISCOVERY_SCOPES.ALL
    const refreshRaw = url.searchParams.get('refresh')
    const refresh = refreshRaw === '1' || refreshRaw === 'true'
    const res = service.getGraph({ scope, refresh })
    return jsonResponse(res, 200, maybeUiTokenHeader(req))
  })

  // POST /api/dsh-kernel-console.preview
  mount('/api/dsh-kernel-console.preview', ['POST'], async (req) => {
    const body = await readJsonBody(req)
    const changedIds = Array.isArray(body.changedIds)
      ? body.changedIds
      : typeof body.changedIds === 'string'
        ? [body.changedIds]
        : []
    const simulationMode =
      body.simulationMode === SIMULATION_MODES.CURRENT_CORDIS ||
      body.simulationMode === SIMULATION_MODES.TARGET_SLOT
        ? body.simulationMode
        : null
    const decisions = Array.isArray(body.decisions) ? body.decisions : []
    const scope = body.scope || DISCOVERY_SCOPES.ALL
    const refresh = body.refresh === true

    const res = service.preview({
      changedIds,
      simulationMode,
      decisions,
      scope,
      refresh,
    })
    return jsonResponse(res, 200, maybeUiTokenHeader(req))
  })

  // POST /api/dsh-kernel-console.apply
  // - Legacy Cordis hosts: returns structured 501 (`DRY_RUN_ONLY`).
  // - Live Activation-Slot hosts: executes real `ctx.kernel.applyTransition(planId)`.
  mount('/api/dsh-kernel-console.apply', ['POST'], async (req) => {
    const body = await readJsonBody(req)
    const auth = verifyApplyRequest(req, body, uiSessionToken)
    if (!auth.ok) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_APPLY',
            reason: auth.reason,
            message:
              'Confirmed kernel apply requires a trusted same-origin Web UI session with a valid in-memory UI token; agent or cross-origin requests are rejected.',
          },
        },
        403,
      )
    }

    const result = await service.applyTransition({
      planId: typeof body.planId === 'string' ? body.planId : null,
      selectedChangeIds: Array.isArray(body.selectedChangeIds) ? body.selectedChangeIds : null,
      checkpointPath: typeof body.checkpointPath === 'string' ? body.checkpointPath : null,
      sourceSessionId: typeof body.sourceSessionId === 'string' ? body.sourceSessionId : null,
      actor: 'web-ui',
    })

    if (!result.ok) {
      return jsonResponse(
        {
          ok: false,
          ...(result.dryRunOnly ? { dryRunOnly: true } : {}),
          error: result.error,
          receivedPreviewId: body.previewId || null,
          receivedPlanId: body.planId || null,
          receivedChangedIds: Array.isArray(body.changedIds) ? body.changedIds : [],
          receivedSelectedChangeIds: Array.isArray(body.selectedChangeIds) ? body.selectedChangeIds : null,
        },
        result.statusCode || 500,
      )
    }

    return jsonResponse(
      {
        ok: true,
        mode: result.mode,
        rolloutTriggered: Boolean(result.rolloutTriggered),
        receipt: result.receipt,
        slots: result.slots,
        liveSlotServices: result.liveSlotServices,
        pendingChanges: result.pendingChanges,
        pendingPlan: result.pendingPlan,
      },
      200,
      maybeUiTokenHeader(req),
    )
  })

  // POST /api/dsh-kernel-console.reload
  // Manually reloads user-selected Host plugin nodes in-place (applying any pending disk edits
  // for them via HMR first, and otherwise re-executing their active Cordis fiber inside an atomic slot cutover).
  mount('/api/dsh-kernel-console.reload', ['POST'], async (req) => {
    const body = await readJsonBody(req)
    const auth = verifyApplyRequest(req, body, uiSessionToken)
    if (!auth.ok) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_RELOAD',
            reason: auth.reason,
            message:
              'Manual module reload requires a trusted same-origin Web UI session with a valid in-memory UI token.',
          },
        },
        403,
      )
    }

    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : []
    const result = await service.reloadSelectedNodes({ nodeIds })
    if (!result.ok) {
      return jsonResponse({ ok: false, error: result.error }, result.statusCode || 500)
    }
    return jsonResponse(
      {
        ok: true,
        appliedPendingIds: result.appliedPendingIds,
        reloadedEntries: result.reloadedEntries,
        skippedNodes: result.skippedNodes,
        slots: result.slots,
        liveSlotServices: result.liveSlotServices,
        pendingChanges: result.pendingChanges,
        pendingPlan: result.pendingPlan,
      },
      200,
      maybeUiTokenHeader(req),
    )
  })

  // POST /api/dsh-kernel-console.rollout
  // Triggers a zero-disconnect dual-generation rollout via the local gateway.
  mount('/api/dsh-kernel-console.rollout', ['POST'], async (req) => {
    const body = await readJsonBody(req)
    const auth = verifyApplyRequest(req, body, uiSessionToken)
    if (!auth.ok) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'FORBIDDEN_ROLLOUT',
            reason: auth.reason,
            message:
              'Generation rollout requires a trusted same-origin Web UI session with a valid in-memory UI token.',
          },
        },
        403,
      )
    }

    const result = await service.triggerGatewayRollout({
      reason: typeof body.reason === 'string' ? body.reason : 'kernel-console-rollout',
      graceTimeoutMs: body.graceTimeoutMs !== undefined ? body.graceTimeoutMs : null,
      drainPolicy: typeof body.drainPolicy === 'string' ? body.drainPolicy : null,
      sourceSessionId: typeof body.sourceSessionId === 'string' ? body.sourceSessionId : null,
      actor: 'web-ui',
    })
    if (!result.ok) {
      return jsonResponse({ ok: false, error: result.error }, result.statusCode || 500)
    }
    return jsonResponse(
      {
        ok: true,
        rollout: result.rollout,
      },
      200,
      maybeUiTokenHeader(req),
    )
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // ignore disposal errors
      }
    }
  }
}
