/**
 * Host service facade for @local/dsh-kernel-console.
 *
 * Dual-mode adaptive facade:
 * - On legacy Cordis hosts (no `ctx.kernel.applyTransition`, e.g. 3083):
 *   stays strictly read-only (`applyEnabled: false`, `liveSlots: []`,
 *   `pendingChanges: []`, apply returns 501 `DRY_RUN_ONLY`).
 * - On Activation-Slot kernel hosts (`ctx.kernel.slots` + `ctx.kernel.applyTransition`,
 *   e.g. 3084): exposes live slot telemetry, perceived-not-yet-applied pending changes,
 *   truthful live-slot cut-gate projection, and gated real `applyTransition` execution.
 */

import {
  DEFAULT_ENGINE_ROOT,
  DEFAULT_PROFILE_PATH,
  DISCOVERY_SCOPES,
  EVIDENCE_SOURCES,
  SIMULATION_MODES,
  compareText,
  uniqueSorted,
} from '../core/constants.js'
import { buildDependencyGraph } from '../core/graph-builder.js'
import { previewImpact } from '../core/factor-engine.js'

const FIBER_STATE_LABELS = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'disposing',
  4: 'disposed',
  5: 'failed',
}

function getKernelFacade(ctx) {
  if (!ctx) return null
  return ctx.kernel || ctx.root?.kernel || null
}

function getHmrService(ctx) {
  if (!ctx) return null
  try {
    return ctx.hmr || ctx.get?.('hmr', false) || ctx.root?.get?.('hmr', false) || null
  } catch {
    return null
  }
}

export function isLiveKernelCapable(ctx) {
  const kernel = getKernelFacade(ctx)
  return Boolean(
    kernel &&
      kernel.slots &&
      typeof kernel.slots.listSlots === 'function' &&
      typeof kernel.applyTransition === 'function',
  )
}

function summarizeLiveSlot(snapshot) {
  const generations = Array.isArray(snapshot?.generations) ? snapshot.generations : []
  const activeGenId = snapshot?.activeGenerationId ?? null
  const activeGen =
    activeGenId !== null
      ? generations.find((g) => g.generationId === activeGenId) || generations[generations.length - 1]
      : generations[generations.length - 1]
  const totalInFlight = generations.reduce((sum, g) => sum + (Number(g.inFlightOps) || 0), 0)
  return {
    name: String(snapshot?.name ?? ''),
    granularity: snapshot?.granularity || 'operation-captured',
    generationId: activeGenId,
    state: activeGen?.state || (activeGenId !== null ? 'active' : 'offline'),
    inFlightOps: activeGen ? Number(activeGen.inFlightOps) || 0 : totalInFlight,
    totalInFlightOps: totalInFlight,
    cutoverCount: Math.max(0, generations.length - 1),
    generationCount: generations.length,
    consumerCount: Number(snapshot?.consumerCount) || 0,
    protectedConsumers: uniqueSorted(snapshot?.protectedConsumers || []),
    providerName: activeGen?.providerName || null,
    inCutoverHold: Boolean(snapshot?.inCutoverHold),
  }
}

export function probeKernelState(ctx) {
  const kernel = getKernelFacade(ctx)
  if (!isLiveKernelCapable(ctx)) {
    return {
      applyEnabled: false,
      slots: [],
      liveSlotServices: [],
      configuredSlotServices: [],
      pendingChanges: [],
      pendingPlan: null,
    }
  }

  let slots = []
  let configuredSlotServices = []
  try {
    const rawSlots = kernel.slots.listSlots() || []
    slots = rawSlots
      .map(summarizeLiveSlot)
      .filter((s) => s.name)
      .sort((a, b) => compareText(a.name, b.name))
  } catch {
    slots = []
  }

  try {
    if (typeof kernel.slots.listOperationCapturedNames === 'function') {
      configuredSlotServices = uniqueSorted(kernel.slots.listOperationCapturedNames() || [])
    }
  } catch {
    configuredSlotServices = []
  }

  const liveSlotServices = uniqueSorted(
    slots.filter((s) => s.generationId !== null && s.state !== 'retired').map((s) => s.name),
  )

  let pendingChanges = []
  let pendingPlan = null
  try {
    const rawPending =
      typeof kernel.getPendingChanges === 'function'
        ? kernel.getPendingChanges()
        : kernel.pendingChanges
    pendingChanges = Array.isArray(rawPending) ? [...rawPending] : []
  } catch {
    pendingChanges = []
  }
  try {
    pendingPlan =
      typeof kernel.getPendingPlan === 'function' ? kernel.getPendingPlan() || null : null
  } catch {
    pendingPlan = null
  }

  return {
    applyEnabled: true,
    slots,
    liveSlotServices,
    configuredSlotServices,
    pendingChanges,
    pendingPlan,
  }
}

/**
 * Safely observe current Host Loader entries and (when present) live
 * Activation Slots + pending change ledger without mutating any state.
 */
export function probeHostRuntime(ctx) {
  const kernelState = probeKernelState(ctx)

  if (!ctx) {
    return {
      available: false,
      reason: 'no-host-context',
      applyEnabled: kernelState.applyEnabled,
      slots: kernelState.slots,
      liveSlotServices: kernelState.liveSlotServices,
      pendingChanges: kernelState.pendingChanges,
      pendingPlan: kernelState.pendingPlan,
      evidenceSource: EVIDENCE_SOURCES.RUNTIME_OBSERVED,
    }
  }

  const loader = ctx.loader || ctx.get?.('loader', false)
  if (!loader || typeof loader.entries !== 'function') {
    return {
      available: kernelState.applyEnabled,
      reason: kernelState.applyEnabled ? undefined : 'loader-entries-unavailable',
      observedAt: new Date().toISOString(),
      applyEnabled: kernelState.applyEnabled,
      slots: kernelState.slots,
      liveSlotServices: kernelState.liveSlotServices,
      configuredSlotServices: kernelState.configuredSlotServices,
      pendingChanges: kernelState.pendingChanges,
      pendingPlan: kernelState.pendingPlan,
      evidenceSource: EVIDENCE_SOURCES.RUNTIME_OBSERVED,
    }
  }

  const stateCounts = {}
  const entries = []
  let activeCount = 0
  let disabledCount = 0

  try {
    for (const entry of loader.entries()) {
      const id = String(entry?.id ?? '')
      const name = String(entry?.options?.name ?? entry?.name ?? '')
      const disabled = Boolean(entry?.options?.disabled ?? entry?.disabled)
      const fiber = entry?.fiber
      const rawState = fiber?.state
      const state =
        typeof rawState === 'number'
          ? FIBER_STATE_LABELS[rawState] || `state-${rawState}`
          : typeof rawState === 'string'
            ? rawState
            : disabled
              ? 'disabled'
              : 'unknown'

      stateCounts[state] = (stateCounts[state] || 0) + 1
      if (disabled) disabledCount += 1
      else activeCount += 1

      entries.push({ id, name, disabled, state })
    }
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
      applyEnabled: kernelState.applyEnabled,
      slots: kernelState.slots,
      liveSlotServices: kernelState.liveSlotServices,
      pendingChanges: kernelState.pendingChanges,
      pendingPlan: kernelState.pendingPlan,
      evidenceSource: EVIDENCE_SOURCES.RUNTIME_OBSERVED,
    }
  }

  entries.sort((a, b) => compareText(a.id, b.id))

  return {
    available: true,
    observedAt: new Date().toISOString(),
    totalLoaderEntries: entries.length,
    activeCount,
    disabledCount,
    stateCounts,
    entries,
    applyEnabled: kernelState.applyEnabled,
    slots: kernelState.slots,
    liveSlotServices: kernelState.liveSlotServices,
    configuredSlotServices: kernelState.configuredSlotServices,
    pendingChanges: kernelState.pendingChanges,
    pendingPlan: kernelState.pendingPlan,
    evidenceSource: EVIDENCE_SOURCES.RUNTIME_OBSERVED,
  }
}

export class KernelConsoleService {
  constructor({
    ctx = null,
    profilePath = DEFAULT_PROFILE_PATH,
    engineRoot = DEFAULT_ENGINE_ROOT,
    checkpointPath = null,
    onExit = null,
  } = {}) {
    this.ctx = ctx
    this.profilePath = profilePath
    this.engineRoot = engineRoot
    this.checkpointPath = checkpointPath
    this.onExit = onExit
    this._cache = new Map()
  }

  getKernelSessionInfo() {
    const kernel = getKernelFacade(this.ctx)
    const state = probeKernelState(this.ctx)
    const generationId =
      kernel?.generationId ??
      (process.env.DSH_GENERATION_ID ? String(process.env.DSH_GENERATION_ID).trim() : null)
    const draining = Boolean(
      kernel?.isDraining ?? globalThis[Symbol.for('dsh.kernel.draining')] === true,
    )
    const drainedAt = kernel?.drainedAt ?? null
    const gatewayEnabled = Boolean(
      process.env.DSH_GATEWAY_URL && process.env.DSH_GEN_CONTROL_TOKEN,
    )
    return {
      applyEnabled: state.applyEnabled,
      mode: state.applyEnabled ? 'live-kernel' : 'read-only-preview',
      slice: state.applyEnabled
        ? 'slice-3b-live-kernel-cutover'
        : 'slice-1-readonly-dependency-web',
      generationId,
      pid: process.pid,
      draining,
      drainedAt,
      gatewayEnabled,
      liveSlotServices: state.liveSlotServices,
      liveSlots: state.slots,
      pendingChanges: state.pendingChanges,
      pendingPlan: state.pendingPlan,
    }
  }

  enterDraining({ reason = 'gateway-rollout' } = {}) {
    const kernel = getKernelFacade(this.ctx)
    let event
    if (kernel && typeof kernel.enterDraining === 'function') {
      event = kernel.enterDraining(reason)
    } else {
      globalThis[Symbol.for('dsh.kernel.draining')] = true
      event = {
        generationId: process.env.DSH_GENERATION_ID
          ? String(process.env.DSH_GENERATION_ID).trim()
          : null,
        pid: process.pid,
        reason,
        drainedAt: new Date().toISOString(),
      }
    }
    const hmr = getHmrService(this.ctx)
    try {
      if (hmr && typeof hmr.watcher?.close === 'function') {
        void hmr.watcher.close()
      }
    } catch {
      // ignore watcher close errors during drain
    }
    return {
      ok: true,
      draining: true,
      ...event,
    }
  }

  getGraph({ scope = DISCOVERY_SCOPES.ALL, refresh = false } = {}) {
    const normalizedScope =
      scope === DISCOVERY_SCOPES.HOST || scope === DISCOVERY_SCOPES.BROWSER
        ? scope
        : DISCOVERY_SCOPES.ALL

    if (refresh || !this._cache.has(normalizedScope)) {
      const graph = buildDependencyGraph({
        profilePath: this.profilePath,
        engineRoot: this.engineRoot,
        scope: normalizedScope,
      })
      this._cache.set(normalizedScope, graph)
    }

    const graph = this._cache.get(normalizedScope)
    const runtimeProbe = probeHostRuntime(this.ctx)

    return {
      ok: true,
      mode: runtimeProbe.applyEnabled ? 'live-kernel' : 'read-only-preview',
      graph,
      runtimeObservation: runtimeProbe,
    }
  }

  preview({
    changedIds = [],
    simulationMode = null,
    decisions = [],
    scope = DISCOVERY_SCOPES.ALL,
    refresh = false,
  } = {}) {
    const { graph, runtimeObservation } = this.getGraph({ scope, refresh })
    const explicitMode =
      simulationMode === SIMULATION_MODES.CURRENT_CORDIS ||
      simulationMode === SIMULATION_MODES.TARGET_SLOT
        ? simulationMode
        : null

    // When simulationMode is not explicitly overridden, faithfully reflect the
    // real active Activation Slots in this Host process (empty on legacy Cordis).
    const liveSlotServices =
      explicitMode === null && runtimeObservation.applyEnabled
        ? runtimeObservation.liveSlotServices
        : null

    const result = previewImpact(graph, changedIds, {
      simulationMode: explicitMode || SIMULATION_MODES.CURRENT_CORDIS,
      decisions,
      scope:
        scope === DISCOVERY_SCOPES.HOST || scope === DISCOVERY_SCOPES.BROWSER
          ? scope
          : DISCOVERY_SCOPES.ALL,
      liveSlotServices,
    })

    return {
      ok: true,
      mode: runtimeObservation.applyEnabled ? 'live-kernel' : 'read-only-preview',
      preview: result,
      runtimeObservation: {
        available: runtimeObservation.available,
        totalLoaderEntries: runtimeObservation.totalLoaderEntries ?? null,
        applyEnabled: runtimeObservation.applyEnabled,
        liveSlotServices: runtimeObservation.liveSlotServices,
        slots: runtimeObservation.slots,
        pendingChanges: runtimeObservation.pendingChanges,
        pendingPlan: runtimeObservation.pendingPlan,
        evidenceSource: runtimeObservation.evidenceSource,
      },
    }
  }

  async applyTransition({
    planId = null,
    selectedChangeIds = null,
    checkpointPath = null,
    onExit = null,
  } = {}) {
    const kernel = getKernelFacade(this.ctx)
    if (!isLiveKernelCapable(this.ctx)) {
      return {
        ok: false,
        dryRunOnly: true,
        statusCode: 501,
        error: {
          code: 'DRY_RUN_ONLY',
          message:
            'Slice 1 is read-only preview only (dry-run). Live cutover execution is intentionally disabled until Activation Slot runtime lands.',
        },
      }
    }

    const hasExplicitSelection = Array.isArray(selectedChangeIds)
    const normalizedSelection = hasExplicitSelection
      ? uniqueSorted(selectedChangeIds.map((id) => String(id ?? '').trim()).filter(Boolean))
      : null

    if (hasExplicitSelection && normalizedSelection.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          code: 'EMPTY_SELECTION',
          message: 'selectedChangeIds must contain at least one pending change id or target.',
        },
      }
    }

    const pendingPlan =
      typeof kernel.getPendingPlan === 'function' ? kernel.getPendingPlan() : undefined
    const resolvedPlanId =
      (typeof planId === 'string' && planId.trim()) || pendingPlan?.planId || null

    if (!resolvedPlanId && !normalizedSelection) {
      return {
        ok: false,
        statusCode: 409,
        error: {
          code: 'NO_PENDING_TRANSITION',
          message:
            'No pending kernel transition or explicit planId available to apply.',
        },
      }
    }

    const hmr = getHmrService(this.ctx)
    const effectiveCheckpointPath =
      checkpointPath || hmr?.config?.checkpointPath || this.checkpointPath || undefined

    const gatewayUrl = (process.env.DSH_GATEWAY_URL || '').trim().replace(/\/+$/, '')
    const gatewayToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()

    // Under the dual-generation gateway, trigger zero-disconnect blue/green
    // rollout instead of hard-killing the current process with exit(233).
    // Without a gateway (or when a test injects custom onExit), defer exit(233)
    // slightly so the HTTP response flushes cleanly first.
    let rolloutTriggered = false
    const effectiveOnExit =
      onExit ||
      this.onExit ||
      ((code) => {
        if (code === 233 && gatewayUrl && gatewayToken) {
          rolloutTriggered = true
          setTimeout(() => {
            void fetch(`${gatewayUrl}/_gateway/rollout`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-dsh-gen-control-token': gatewayToken,
              },
              body: JSON.stringify({
                reason: 'kernel-console-apply',
                planId: resolvedPlanId,
                checkpointPath: effectiveCheckpointPath || null,
              }),
            }).catch(() => {
              // Fallback to 233 exit only if gateway control call itself fails.
              process.exit(code)
            })
          }, 120)
          return
        }
        setTimeout(() => {
          process.exit(code)
        }, 150)
      })

    const applyOptions = {
      ...(effectiveCheckpointPath ? { checkpointPath: effectiveCheckpointPath } : {}),
      ...(normalizedSelection ? { selectedChangeIds: normalizedSelection } : {}),
      onExit: effectiveOnExit,
    }

    const effectivePlanId = resolvedPlanId || ''
    const receipt =
      hmr && typeof hmr.applyPending === 'function'
        ? await hmr.applyPending(effectivePlanId, applyOptions)
        : await kernel.applyTransition(effectivePlanId, applyOptions)

    const afterState = probeKernelState(this.ctx)
    return {
      ok: true,
      statusCode: 200,
      mode: 'live-kernel',
      rolloutTriggered,
      receipt,
      slots: afterState.slots,
      liveSlotServices: afterState.liveSlotServices,
      pendingChanges: afterState.pendingChanges,
      pendingPlan: afterState.pendingPlan,
    }
  }

  async triggerGatewayRollout({ reason = 'kernel-console-rollout', graceTimeoutMs = null } = {}) {
    const gatewayUrl = (process.env.DSH_GATEWAY_URL || '').trim().replace(/\/+$/, '')
    const gatewayToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    if (!gatewayUrl || !gatewayToken) {
      return {
        ok: false,
        statusCode: 501,
        error: {
          code: 'GATEWAY_DISABLED',
          message: 'Dual-generation gateway rollout is not configured on this instance.',
        },
      }
    }
    const payload = {
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'kernel-console-rollout',
      ...(typeof graceTimeoutMs === 'number' && Number.isFinite(graceTimeoutMs) && graceTimeoutMs >= 1000
        ? { graceTimeoutMs }
        : {}),
    }
    const resp = await fetch(`${gatewayUrl}/_gateway/rollout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-gen-control-token': gatewayToken,
      },
      body: JSON.stringify(payload),
    })
    const json = await resp.json().catch(() => null)
    if (!resp.ok || !json?.ok) {
      return {
        ok: false,
        statusCode: resp.status || 502,
        error: {
          code: 'GATEWAY_ROLLOUT_FAILED',
          message: json?.error || `Gateway rollout failed with HTTP ${resp.status}`,
        },
      }
    }
    return {
      ok: true,
      statusCode: 200,
      rollout: json,
    }
  }
}
