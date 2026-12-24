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
import {
  evaluateAutoReloadEligibility,
  loadPolicyFromDisk,
  normalizePolicy,
  resolveDefaultPolicyPath,
  savePolicyToDisk,
} from './policy.js'

const FIBER_STATE_LABELS = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'failed',
  4: 'disposed',
  5: 'unloading',
}

function isUninjectedAccessError(err) {
  const msg = err instanceof Error ? err.message : String(err)
  return /without inject/i.test(msg)
}

function resolveCordisServiceChecked(ctx, name) {
  if (!ctx) return { service: null, error: null }
  let lookupError = null
  if (typeof ctx.root?.get === 'function') {
    try {
      const val = ctx.root.get(name, false)
      if (val) return { service: val, error: null }
    } catch (err) {
      lookupError = err
    }
  }
  if (typeof ctx.get === 'function') {
    try {
      const val = ctx.get(name, false)
      if (val) return { service: val, error: null }
    } catch (err) {
      if (!lookupError) lookupError = err
    }
  }
  if (ctx.root) {
    try {
      if (ctx.root[name]) return { service: ctx.root[name], error: null }
    } catch (err) {
      if (!isUninjectedAccessError(err) && !lookupError) lookupError = err
    }
  }
  try {
    if (ctx[name]) return { service: ctx[name], error: null }
  } catch (err) {
    if (!isUninjectedAccessError(err) && !lookupError) lookupError = err
  }
  return { service: null, error: lookupError }
}

function safeGetCordisService(ctx, name) {
  return resolveCordisServiceChecked(ctx, name).service
}

function getKernelFacade(ctx) {
  return safeGetCordisService(ctx, 'kernel')
}

function getHmrService(ctx) {
  return safeGetCordisService(ctx, 'hmr')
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
  } catch (err) {
    console.warn(`[dsh-kernel-console] failed to read kernel.slots.listSlots(): ${err instanceof Error ? err.message : String(err)}`)
    slots = []
  }

  try {
    if (typeof kernel.slots.listOperationCapturedNames === 'function') {
      configuredSlotServices = uniqueSorted(kernel.slots.listOperationCapturedNames() || [])
    }
  } catch (err) {
    console.warn(`[dsh-kernel-console] failed to read kernel.slots.listOperationCapturedNames(): ${err instanceof Error ? err.message : String(err)}`)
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
  } catch (err) {
    console.warn(`[dsh-kernel-console] failed to read kernel pending changes: ${err instanceof Error ? err.message : String(err)}`)
    pendingChanges = []
  }
  try {
    pendingPlan =
      typeof kernel.getPendingPlan === 'function' ? kernel.getPendingPlan() || null : null
  } catch (err) {
    console.warn(`[dsh-kernel-console] failed to read kernel pending plan: ${err instanceof Error ? err.message : String(err)}`)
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

  const loader = safeGetCordisService(ctx, 'loader')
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
    policyPath = null,
    onExit = null,
  } = {}) {
    this.ctx = ctx
    this.profilePath = profilePath
    this.engineRoot = engineRoot
    this.checkpointPath = checkpointPath
    this.policyPath = policyPath === false ? null : (policyPath || resolveDefaultPolicyPath(profilePath))
    this.onExit = onExit
    this._cache = new Map()
    this._policy = loadPolicyFromDisk(this.policyPath)
    this._lastProbeAt = 0
    this._lastProbeResult = null
    this._autoReloadTimer = null
    this._autoReloadRunning = false
    this._lastAutoReload = null
    this._recentAgentActions = []
    this._unsubscribePending = null
    this._observedRunningSessions = new Set()
    this._runningDisposers = []
    this._attachPendingWatcher()
    this._attachRunningSessionTrackers()
  }

  _attachRunningSessionTrackers() {
    const emitter = this.ctx?.root && typeof this.ctx.root.on === 'function'
      ? this.ctx.root
      : this.ctx && typeof this.ctx.on === 'function'
        ? this.ctx
        : null
    if (!emitter) return
    const register = (event, handler) => {
      try {
        const off = emitter.on(event, handler, { global: true })
        if (typeof off === 'function') this._runningDisposers.push(off)
      } catch {
        try {
          const off = emitter.on(event, handler)
          if (typeof off === 'function') this._runningDisposers.push(off)
        } catch {
          // ignore if host emitter rejects optional event
        }
      }
    }
    register('api-session/status', (sessionId, running) => {
      if (typeof sessionId !== 'string' || !sessionId) return
      if (running) this._observedRunningSessions.add(sessionId)
      else this._observedRunningSessions.delete(sessionId)
    })
    register('api-session/removed', (sessionId) => {
      if (typeof sessionId === 'string' && sessionId) {
        this._observedRunningSessions.delete(sessionId)
      }
    })
    register('session/disposed', (session) => {
      const id = typeof session === 'string' ? session : session?.id
      if (typeof id === 'string' && id) {
        this._observedRunningSessions.delete(id)
      }
    })
  }

  _log(level, message, err) {
    const detail = err !== undefined && err !== null
      ? `: ${err instanceof Error ? err.message : String(err)}`
      : ''
    const line = `[dsh-kernel-console] ${message}${detail}`
    const logger = safeGetCordisService(this.ctx, 'logger')
    if (logger && typeof logger[level] === 'function') {
      try {
        logger[level](line)
        return
      } catch {
        // fall through to console sink
      }
    }
    if (level === 'error') console.error(line)
    else console.warn(line)
  }

  _attachPendingWatcher() {
    const kernel = getKernelFacade(this.ctx)
    if (!kernel || typeof kernel.onPendingChange !== 'function') return
    try {
      this._unsubscribePending = kernel.onPendingChange((event) => {
        const list = Array.isArray(event?.pendingChanges) ? event.pendingChanges : []
        if (list.length === 0) {
          this._clearAutoReloadTimer()
          return
        }
        if (this._policy.autoReload.enabled) {
          this._scheduleAutoReload()
        }
      })
    } catch (err) {
      this._log('warn', 'failed to attach kernel pending-change watcher', err)
      this._unsubscribePending = null
    }
  }

  _clearAutoReloadTimer() {
    if (this._autoReloadTimer) {
      clearTimeout(this._autoReloadTimer)
      this._autoReloadTimer = null
    }
  }

  _scheduleAutoReload() {
    this._clearAutoReloadTimer()
    if (!this._policy.autoReload.enabled) return
    const delay = this._policy.autoReload.settleMs
    this._autoReloadTimer = setTimeout(() => {
      this._autoReloadTimer = null
      void this._runAutoReloadPass()
    }, delay)
    if (typeof this._autoReloadTimer.unref === 'function') {
      this._autoReloadTimer.unref()
    }
  }

  dispose() {
    this._clearAutoReloadTimer()
    if (typeof this._unsubscribePending === 'function') {
      try {
        this._unsubscribePending()
      } catch {
        // ignore unsubscribe errors
      }
      this._unsubscribePending = null
    }
    for (const off of this._runningDisposers.splice(0)) {
      try {
        off()
      } catch {
        // ignore listener dispose errors
      }
    }
    this._observedRunningSessions.clear()
  }

  getPolicy() {
    return normalizePolicy(this._policy)
  }

  getLastAutoReload() {
    return this._lastAutoReload ? { ...this._lastAutoReload } : null
  }

  recordAgentAction(entry) {
    const rec = {
      ...(entry && typeof entry === 'object' ? entry : {}),
      at: new Date().toISOString(),
    }
    this._recentAgentActions.unshift(rec)
    if (this._recentAgentActions.length > 20) {
      this._recentAgentActions.length = 20
    }
    return rec
  }

  getRecentAgentActions() {
    return this._recentAgentActions.map((r) => ({ ...r }))
  }

  updatePolicy(patch) {
    const next = normalizePolicy(patch, this._policy)
    this._policy = next
    if (this.policyPath) {
      try {
        savePolicyToDisk(this.policyPath, next)
      } catch (err) {
        this._log('warn', `failed to persist policy to ${this.policyPath}`, err)
      }
    }
    if (!next.autoReload.enabled) {
      this._clearAutoReloadTimer()
    } else {
      const state = probeKernelState(this.ctx)
      if (state.pendingChanges.length > 0) {
        this._scheduleAutoReload()
      }
    }
    return this.getPolicy()
  }

  _inspectPendingRisk(pendingChanges) {
    let hasBlockerPenetration = false
    let hasUnresolvedConflict = false
    let riskInspectionError = null
    if (!Array.isArray(pendingChanges) || pendingChanges.length === 0) {
      return { hasBlockerPenetration, hasUnresolvedConflict, riskInspectionError }
    }
    try {
      const { graph, runtimeObservation } = this.getGraph({ scope: DISCOVERY_SCOPES.ALL, refresh: false })
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
      const changedIds = []
      const seen = new Set()
      for (const chg of pendingChanges) {
        const target = String(chg?.target || '').trim()
        const files = Array.isArray(chg?.files) ? chg.files : []
        for (const n of nodes) {
          if (seen.has(n.id)) continue
          const matchedTarget =
            n.id === target ||
            n.packageName === target ||
            (Array.isArray(n.entries) && n.entries.some((e) => e.id === target || e.specifier === target))
          const matchedFile =
            !matchedTarget &&
            typeof n.dir === 'string' &&
            n.dir.startsWith('/') &&
            files.some((f) => String(f).replace(/^file:\/\//, '').startsWith(n.dir))
          if (matchedTarget || matchedFile) {
            seen.add(n.id)
            changedIds.push(n.id)
          }
        }
      }
      if (changedIds.length === 0) {
        return { hasBlockerPenetration, hasUnresolvedConflict, riskInspectionError }
      }
      const res = previewImpact(graph, changedIds, {
        simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
        decisions: [],
        scope: DISCOVERY_SCOPES.ALL,
        liveSlotServices: runtimeObservation.applyEnabled ? runtimeObservation.liveSlotServices : null,
      })
      hasUnresolvedConflict = Array.isArray(res?.conflicts) && res.conflicts.length > 0
      const impactedIds = new Set([
        ...changedIds,
        ...(res?.cascadeNodes || []).map((n) => n.id),
        ...(res?.directAffectedNodes || []).map((n) => n.id),
      ])
      for (const n of nodes) {
        if (!impactedIds.has(n.id)) continue
        if (Array.isArray(n.penetrations) && n.penetrations.some((p) => p?.severity === 'blocker')) {
          hasBlockerPenetration = true
          break
        }
      }
    } catch (err) {
      riskInspectionError = err instanceof Error ? err.message : String(err)
      this._log('warn', 'pending risk inspection failed; failing closed for auto-reload', err)
    }
    return { hasBlockerPenetration, hasUnresolvedConflict, riskInspectionError }
  }

  async _runAutoReloadPass() {
    if (this._autoReloadRunning || !this._policy.autoReload.enabled) return null
    const info = this.getKernelSessionInfo()
    const pendingChanges = info.pendingChanges || []
    const pendingPlan = info.pendingPlan || null
    if (pendingChanges.length === 0 || !pendingPlan) return null

    const risk =
      this._policy.autoReload.blockOnBlockerPenetration || this._policy.autoReload.blockOnConflict
        ? this._inspectPendingRisk(pendingChanges)
        : { hasBlockerPenetration: false, hasUnresolvedConflict: false, riskInspectionError: null }

    const decision = evaluateAutoReloadEligibility({
      policy: this._policy,
      pendingChanges,
      pendingPlan,
      draining: info.draining,
      gatewayEnabled: info.gatewayEnabled,
      hasBlockerPenetration: risk.hasBlockerPenetration,
      hasUnresolvedConflict: risk.hasUnresolvedConflict,
      riskInspectionError: risk.riskInspectionError,
    })

    const targets = pendingChanges.map((c) => c.target)
    if (!decision.eligible) {
      this._lastAutoReload = {
        status: 'skipped',
        reason: decision.reason,
        mode: pendingPlan.mode ?? null,
        targets,
        at: new Date().toISOString(),
      }
      return this._lastAutoReload
    }

    this._autoReloadRunning = true
    try {
      if (decision.action === 'rollout') {
        const res = await this.triggerGatewayRollout({ reason: 'kernel-console-auto-rollout' })
        this._lastAutoReload = {
          status: res.ok ? 'applied' : 'failed',
          action: 'rollout',
          mode: pendingPlan.mode,
          targets,
          ...(res.ok ? { activeGenId: res.rollout?.activeGenId ?? null } : { reason: res.error?.message || 'rollout-failed' }),
          at: new Date().toISOString(),
        }
      } else {
        const res = await this.applyTransition({ planId: pendingPlan.planId })
        this._lastAutoReload = {
          status: res.ok ? 'applied' : 'failed',
          action: 'apply',
          mode: pendingPlan.mode,
          targets,
          ...(res.ok ? {} : { reason: res.error?.message || 'apply-failed' }),
          at: new Date().toISOString(),
        }
      }
      return this._lastAutoReload
    } catch (err) {
      this._lastAutoReload = {
        status: 'failed',
        action: decision.action,
        mode: pendingPlan.mode,
        targets,
        reason: err instanceof Error ? err.message : String(err),
        at: new Date().toISOString(),
      }
      return this._lastAutoReload
    } finally {
      this._autoReloadRunning = false
    }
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
    const runtime = probeHostRuntime(this.ctx)
    const failedEntries = Array.isArray(runtime.entries)
      ? runtime.entries.filter((e) => e.state === 'failed' && !e.disabled).map((e) => e.id)
      : []
    const blueGreenReasons = []
    if (state.pendingPlan?.mode === 'shell-reboot-233') {
      const triggers = uniqueSorted(
        (state.pendingPlan.shellRebootTriggers && state.pendingPlan.shellRebootTriggers.length > 0
          ? state.pendingPlan.shellRebootTriggers
          : state.pendingChanges.map((c) => c.target)
        ).filter(Boolean),
      )
      blueGreenReasons.push({
        code: 'shell-boundary',
        title: '改动触及底层核心',
        detail: triggers.length > 0
          ? `涉及 ${triggers.join('、')}，单进程内无法代际热切，需要蓝绿滚动拉起新进程生效。`
          : '当前待生效变更超出单进程插槽热切边界，需要蓝绿滚动拉起新进程生效。',
        targets: triggers,
      })
    }
    if (failedEntries.length > 0) {
      blueGreenReasons.push({
        code: 'failed-entries',
        title: `当前进程存在 ${failedEntries.length} 个启动失败模块`,
        detail: `失败项：${failedEntries.join('、')}。建议通过蓝绿滚动拉起干净的新进程恢复。`,
        targets: failedEntries,
      })
    }
    const blueGreenNeeded = {
      needed: blueGreenReasons.length > 0,
      reasons: blueGreenReasons,
    }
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
      failedEntries,
      blueGreenNeeded,
      policy: this.getPolicy(),
      lastAutoReload: this.getLastAutoReload(),
      recentAgentActions: this.getRecentAgentActions(),
    }
  }

  getDrainStatus() {
    const kernel = getKernelFacade(this.ctx)
    const generationId =
      kernel?.generationId ??
      (process.env.DSH_GENERATION_ID ? String(process.env.DSH_GENERATION_ID).trim() : null)
    const draining = Boolean(
      kernel?.isDraining ?? globalThis[Symbol.for('dsh.kernel.draining')] === true,
    )
    const drainedAt = kernel?.drainedAt ?? null

    const errors = []
    let nativeReadFailed = false
    const nativeRunningSet = new Set()
    const nativeKnownAgents = new Map()
    const agentsLookup = resolveCordisServiceChecked(this.ctx, 'agents')
    if (agentsLookup.error) {
      nativeReadFailed = true
      const message = agentsLookup.error instanceof Error ? agentsLookup.error.message : String(agentsLookup.error)
      errors.push({ source: 'agents.lookup', message })
      this._log('error', 'getDrainStatus failed to look up agents service; failing closed', agentsLookup.error)
    } else if (agentsLookup.service && typeof agentsLookup.service.list === 'function') {
      try {
        for (const agent of agentsLookup.service.list()) {
          const id = agent?.id
          if (typeof id !== 'string' || !id) continue
          nativeKnownAgents.set(id, agent.status)
          if (agent.status === 'running') {
            nativeRunningSet.add(id)
          }
        }
      } catch (err) {
        nativeReadFailed = true
        const message = err instanceof Error ? err.message : String(err)
        errors.push({ source: 'agents.list', message })
        this._log('error', 'getDrainStatus failed to read agents.list(); failing closed', err)
      }
    }

    let externalReadFailed = false
    const externalRunningSet = new Set()
    const controllerLookup = resolveCordisServiceChecked(this.ctx, 'sessionController')
    if (controllerLookup.error) {
      externalReadFailed = true
      const message = controllerLookup.error instanceof Error ? controllerLookup.error.message : String(controllerLookup.error)
      errors.push({ source: 'sessionController.lookup', message })
      this._log('error', 'getDrainStatus failed to look up sessionController service; failing closed', controllerLookup.error)
    } else if (controllerLookup.service) {
      try {
        const controllerExternal = controllerLookup.service.externalObservedRunning
        if (controllerExternal && typeof controllerExternal[Symbol.iterator] === 'function') {
          for (const id of controllerExternal) {
            if (typeof id === 'string' && id && !nativeRunningSet.has(id)) {
              externalRunningSet.add(id)
            }
          }
        }
      } catch (err) {
        externalReadFailed = true
        const message = err instanceof Error ? err.message : String(err)
        errors.push({ source: 'sessionController.externalObservedRunning', message })
        this._log('error', 'getDrainStatus failed to read externalObservedRunning; failing closed', err)
      }
    }
    for (const id of this._observedRunningSessions) {
      if (nativeRunningSet.has(id)) continue
      // If a native agent exists and is explicitly no longer running, drop stale observed entry
      if (!nativeReadFailed && nativeKnownAgents.has(id) && nativeKnownAgents.get(id) !== 'running') {
        this._observedRunningSessions.delete(id)
        continue
      }
      externalRunningSet.add(id)
    }

    const runningSessionIds = uniqueSorted([...nativeRunningSet, ...externalRunningSet])
    if (errors.length > 0) {
      return {
        ok: false,
        statusCode: 503,
        error: {
          code: 'DRAIN_STATUS_UNAVAILABLE',
          message: `Unable to determine running sessions safely: ${errors.map((e) => `${e.source}: ${e.message}`).join('; ')}`,
          errors,
        },
        generationId,
        pid: process.pid,
        draining,
        drainedAt,
        runningSessions: null,
        runningSessionIds: null,
        observedRunningSessionIds: runningSessionIds,
        nativeRunningCount: nativeReadFailed ? null : nativeRunningSet.size,
        externalRunningCount: externalReadFailed ? null : externalRunningSet.size,
      }
    }

    return {
      ok: true,
      generationId,
      pid: process.pid,
      draining,
      drainedAt,
      runningSessions: runningSessionIds.length,
      runningSessionIds,
      nativeRunningCount: nativeRunningSet.size,
      externalRunningCount: externalRunningSet.size,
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
    } catch (err) {
      this._log('warn', 'failed to close HMR watcher while entering draining mode', err)
    }
    const drainStatus = this.getDrainStatus()
    return {
      ok: true,
      draining: true,
      drainStatusOk: drainStatus.ok,
      runningSessions: drainStatus.ok ? drainStatus.runningSessions : null,
      ...(drainStatus.ok ? {} : { drainStatusError: drainStatus.error }),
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

  _readPendingShellCoreTargets(kernel) {
    if (!kernel) return []
    const rules = []
    if (typeof kernel.getPendingShellCoreTargets === 'function') {
      const value = kernel.getPendingShellCoreTargets()
      if (value && typeof value[Symbol.iterator] === 'function') {
        for (const r of value) {
          if (typeof r === 'string' && r.trim()) rules.push(r.trim())
        }
      }
      return uniqueSorted(rules)
    }
    if (kernel._pendingShellCoreTargets && typeof kernel._pendingShellCoreTargets[Symbol.iterator] === 'function') {
      for (const r of kernel._pendingShellCoreTargets) {
        if (typeof r === 'string' && r.trim()) rules.push(r.trim())
      }
      return uniqueSorted(rules)
    }
    return []
  }

  async _recoverPendingAfterRolloutFailure(snapshotPending, kernel, hmr, reason, snapshotShellCoreTargets = []) {
    try {
      if (hmr && typeof hmr.probeDiskChanges === 'function') {
        await hmr.probeDiskChanges()
      }
    } catch (err) {
      this._log('warn', `active disk probe during rollout recovery (${reason}) failed`, err)
    }
    if (!kernel || typeof kernel.recordPendingChange !== 'function') return
    const current = probeKernelState(this.ctx).pendingChanges || []
    const presentTargets = new Set(current.map((c) => c?.target).filter(Boolean))
    const currentShellCore = new Set(this._readPendingShellCoreTargets(kernel))
    const missingShellCoreTargets = uniqueSorted(
      snapshotShellCoreTargets.filter((r) => typeof r === 'string' && r.trim() && !currentShellCore.has(r.trim())),
    )
    let shellCoreRestored = missingShellCoreTargets.length === 0
    let restoredCount = 0
    for (const rec of snapshotPending) {
      if (!rec?.target || presentTargets.has(rec.target)) continue
      try {
        const mergedShellCore = uniqueSorted([
          ...(Array.isArray(rec.shellCoreTargets) ? rec.shellCoreTargets : []),
          ...(!shellCoreRestored ? missingShellCoreTargets : []),
        ])
        kernel.recordPendingChange({
          target: rec.target,
          source: rec.source || 'hmr',
          files: Array.isArray(rec.files) ? [...rec.files] : [],
          ...(mergedShellCore.length > 0 ? { shellCoreTargets: mergedShellCore } : {}),
          ...(rec.metadata && typeof rec.metadata === 'object' ? { metadata: { ...rec.metadata } } : {}),
        })
        shellCoreRestored = true
        presentTargets.add(rec.target)
        restoredCount += 1
      } catch (err) {
        this._log('warn', `failed to restore pending change "${rec.target}" after rollout failure`, err)
      }
    }
    // If probeDiskChanges() already re-added every target without the dynamic shellCoreTargets rules,
    // merge the missing rules onto an existing snapshot target so the plan stays shell-reboot-233.
    if (!shellCoreRestored && snapshotPending.length > 0 && snapshotPending[0]?.target) {
      const anchor = snapshotPending[0]
      try {
        kernel.recordPendingChange({
          target: anchor.target,
          source: anchor.source || 'hmr',
          files: Array.isArray(anchor.files) ? [...anchor.files] : [],
          shellCoreTargets: missingShellCoreTargets,
          ...(anchor.metadata && typeof anchor.metadata === 'object' ? { metadata: { ...anchor.metadata } } : {}),
        })
        shellCoreRestored = true
        this._log(
          'warn',
          `restored ${missingShellCoreTargets.length} dynamic shellCoreTarget rule(s) after rollout failure (${reason})`,
        )
      } catch (err) {
        this._log('warn', `failed to restore dynamic shellCoreTarget rules after rollout failure`, err)
      }
    }
    if (restoredCount > 0) {
      this._log('warn', `restored ${restoredCount} cleared pending change(s) after rollout failure (${reason})`)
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

    // Snapshot pending records and dynamic shellCoreTargets before applyTransition clears them on
    // shell-reboot-233, so an async gateway rollout failure can restore both for retry.
    const preApplyPending = (probeKernelState(this.ctx).pendingChanges || [])
      .filter((c) => {
        if (!normalizedSelection) return true
        return normalizedSelection.includes(c.id) || normalizedSelection.includes(c.target)
      })
      .map((c) => ({
        ...c,
        files: Array.isArray(c.files) ? [...c.files] : [],
        ...(Array.isArray(c.shellCoreTargets) ? { shellCoreTargets: [...c.shellCoreTargets] } : {}),
        ...(c.metadata && typeof c.metadata === 'object' ? { metadata: { ...c.metadata } } : {}),
      }))
    const preApplyShellCoreTargets = this._readPendingShellCoreTargets(kernel)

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
                graceTimeoutMs: 30 * 60 * 1000,
              }),
            })
              .then(async (resp) => {
                const json = await resp.json().catch(() => null)
                if (!resp.ok || !json?.ok) {
                  const message = json?.error || `HTTP ${resp.status}`
                  this._log(
                    'error',
                    `gateway rollout request rejected for plan ${resolvedPlanId ?? 'unknown'}; keeping active generation running`,
                    message,
                  )
                  this.recordAgentAction({
                    actor: 'kernel-console',
                    action: 'rollout-async',
                    planId: resolvedPlanId,
                    ok: false,
                    statusCode: resp.status,
                    error: message,
                  })
                  await this._recoverPendingAfterRolloutFailure(preApplyPending, kernel, hmr, message, preApplyShellCoreTargets)
                  return
                }
                this.recordAgentAction({
                  actor: 'kernel-console',
                  action: 'rollout-async',
                  planId: resolvedPlanId,
                  ok: true,
                  activeGenId: json.activeGenId ?? null,
                })
              })
              .catch(async (err) => {
                const message = err instanceof Error ? err.message : String(err)
                this._log(
                  'error',
                  `gateway rollout request failed for plan ${resolvedPlanId ?? 'unknown'}; not killing active generation with exit(${code})`,
                  err,
                )
                this.recordAgentAction({
                  actor: 'kernel-console',
                  action: 'rollout-async',
                  planId: resolvedPlanId,
                  ok: false,
                  error: message,
                })
                await this._recoverPendingAfterRolloutFailure(preApplyPending, kernel, hmr, message, preApplyShellCoreTargets)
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

  async probeDiskChanges({ force = false } = {}) {
    const hmr = getHmrService(this.ctx)
    if (!hmr || typeof hmr.probeDiskChanges !== 'function') {
      const state = probeKernelState(this.ctx)
      return {
        ok: true,
        supported: false,
        reason: 'hmr-probe-unavailable',
        probe: null,
        pendingChanges: state.pendingChanges,
        pendingPlan: state.pendingPlan,
        liveSlots: state.slots,
        liveSlotServices: state.liveSlotServices,
      }
    }
    const now = Date.now()
    const minIntervalMs = this._policy.probe.minIntervalMs
    if (!force && this._lastProbeResult && now - this._lastProbeAt < minIntervalMs) {
      const state = probeKernelState(this.ctx)
      return {
        ok: true,
        supported: true,
        throttled: true,
        probe: this._lastProbeResult,
        pendingChanges: state.pendingChanges,
        pendingPlan: state.pendingPlan,
        liveSlots: state.slots,
        liveSlotServices: state.liveSlotServices,
      }
    }
    const probe = await hmr.probeDiskChanges()
    this._lastProbeAt = Date.now()
    this._lastProbeResult = probe
    const state = probeKernelState(this.ctx)
    return {
      ok: true,
      supported: true,
      throttled: false,
      probe,
      pendingChanges: state.pendingChanges,
      pendingPlan: state.pendingPlan,
      liveSlots: state.slots,
      liveSlotServices: state.liveSlotServices,
    }
  }

  async triggerGatewayRollout({ reason = 'kernel-console-rollout', graceTimeoutMs = 30 * 60 * 1000 } = {}) {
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
    const effectiveGraceMs =
      typeof graceTimeoutMs === 'number' && Number.isFinite(graceTimeoutMs) && graceTimeoutMs >= 1000
        ? graceTimeoutMs
        : 30 * 60 * 1000
    const payload = {
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'kernel-console-rollout',
      graceTimeoutMs: effectiveGraceMs,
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

  async reloadSelectedNodes({ nodeIds = [] } = {}) {
    const requested = uniqueSorted(
      (Array.isArray(nodeIds) ? nodeIds : [])
        .map((id) => String(id ?? '').trim())
        .filter(Boolean),
    )
    if (requested.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          code: 'EMPTY_SELECTION',
          message: '请至少选中一个 Host 模块再执行重载。',
        },
      }
    }

    const kernel = getKernelFacade(this.ctx)
    const loader = safeGetCordisService(this.ctx, 'loader')
    if (!loader || typeof loader.entries !== 'function') {
      return {
        ok: false,
        statusCode: 501,
        error: {
          code: 'LOADER_UNAVAILABLE',
          message: '当前运行态无法访问 Loader，无法执行进程内重载。',
        },
      }
    }

    const { graph, runtimeObservation } = this.getGraph({
      scope: DISCOVERY_SCOPES.HOST,
      refresh: false,
    })
    const hostNodes = Array.isArray(graph?.nodes) ? graph.nodes : []
    const matchedNodes = []
    const skippedNodes = []

    for (const token of requested) {
      const node = hostNodes.find(
        (n) =>
          n.id === token ||
          n.packageName === token ||
          (Array.isArray(n.entries) && n.entries.some((e) => e.id === token || e.specifier === token)),
      )
      if (!node) {
        skippedNodes.push({ id: token, reason: 'not-host-node' })
        continue
      }
      matchedNodes.push(node)
    }

    if (matchedNodes.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          code: 'NO_HOST_NODES_SELECTED',
          message: '当前选中的节点中没有可进程内重载的 Host 模块（Web 前端模块刷新页面即可生效）。',
        },
      }
    }

    // Preview blast radius to guard against shell-233 boundaries
    const previewRes = previewImpact(graph, matchedNodes.map((n) => n.id), {
      simulationMode: SIMULATION_MODES.CURRENT_CORDIS,
      decisions: [],
      scope: DISCOVERY_SCOPES.HOST,
      liveSlotServices: runtimeObservation.applyEnabled ? runtimeObservation.liveSlotServices : null,
    })
    const shellTriggers = Array.isArray(previewRes?.shellRebootTriggers)
      ? previewRes.shellRebootTriggers
      : []
    if (shellTriggers.length > 0) {
      return {
        ok: false,
        statusCode: 409,
        error: {
          code: 'SHELL_BOUNDARY_REQUIRES_BLUE_GREEN',
          triggers: shellTriggers,
          message: `所选模块触及底层核心（${shellTriggers.join('、')}），单进程内无法原地重载，请改用「蓝绿滚动」。`,
        },
      }
    }

    // 1) If any selected nodes have pending disk changes, apply them via real HMR first (fresh ESM re-import)
    const stateBefore = probeKernelState(this.ctx)
    const pendingChanges = stateBefore.pendingChanges || []
    const matchedPendingIds = []
    const pendingCoveredNodeIds = new Set()
    for (const node of matchedNodes) {
      const entryIds = new Set((node.entries || []).map((e) => e.id).filter(Boolean))
      for (const chg of pendingChanges) {
        const t = String(chg.target || '')
        const files = Array.isArray(chg.files) ? chg.files : []
        const hitsTarget = t === node.id || t === node.packageName || entryIds.has(t)
        const hitsFile =
          !hitsTarget &&
          typeof node.dir === 'string' &&
          node.dir.startsWith('/') &&
          files.some((f) => String(f).replace(/^file:\/\//, '').startsWith(node.dir))
        if (hitsTarget || hitsFile) {
          if (!matchedPendingIds.includes(chg.id)) matchedPendingIds.push(chg.id)
          pendingCoveredNodeIds.add(node.id)
        }
      }
    }

    let applyReceipt = null
    if (matchedPendingIds.length > 0) {
      const applyRes = await this.applyTransition({ selectedChangeIds: matchedPendingIds })
      if (!applyRes.ok) return applyRes
      applyReceipt = applyRes.receipt || null
    }

    // 2) For remaining selected Host nodes without pending disk changes, reload live Cordis entries in-place
    const liveEntries = [...loader.entries()]
    const toReloadEntries = []
    const seenEntryIds = new Set()
    for (const node of matchedNodes) {
      if (pendingCoveredNodeIds.has(node.id)) continue
      const wantedIds = new Set((node.entries || []).map((e) => e.id).filter(Boolean))
      const wantedSpecifiers = new Set([
        node.packageName,
        ...(node.entries || []).map((e) => e.specifier).filter(Boolean),
      ])
      let foundAny = false
      for (const entry of liveEntries) {
        const eid = String(entry?.id ?? '')
        const ename = String(entry?.options?.name ?? entry?.name ?? '')
        const disabled = Boolean(entry?.options?.disabled ?? entry?.disabled)
        if (disabled) continue
        if (wantedIds.has(eid) || wantedSpecifiers.has(ename)) {
          foundAny = true
          if (!seenEntryIds.has(eid) && entry?.fiber && typeof entry.fiber.update === 'function') {
            seenEntryIds.add(eid)
            toReloadEntries.push(entry)
          }
        }
      }
      if (!foundAny) {
        skippedNodes.push({ id: node.id, reason: 'no-active-loader-entry' })
      }
    }

    const reloadedEntries = []
    if (toReloadEntries.length > 0) {
      const runReload = async () => {
        for (const entry of toReloadEntries) {
          await entry.fiber.update(entry.options?.config, true)
          reloadedEntries.push(String(entry.id))
        }
      }
      if (kernel?.slots && typeof kernel.slots.runAtomicCutover === 'function') {
        await kernel.slots.runAtomicCutover(runReload)
      } else {
        await runReload()
      }
      if (typeof loader.await === 'function') {
        await loader.await()
      }
    }

    if (matchedPendingIds.length === 0 && reloadedEntries.length === 0) {
      return {
        ok: false,
        statusCode: 409,
        error: {
          code: 'NOTHING_RELOADABLE',
          message: '所选模块当前未作为活跃插件挂载在 Loader 中（可能是纯工具库包），无法单独重载。',
          skippedNodes,
        },
      }
    }

    const afterState = probeKernelState(this.ctx)
    return {
      ok: true,
      statusCode: 200,
      appliedPendingIds: matchedPendingIds,
      reloadedEntries,
      skippedNodes,
      applyReceipt,
      slots: afterState.slots,
      liveSlotServices: afterState.liveSlotServices,
      pendingChanges: afterState.pendingChanges,
      pendingPlan: afterState.pendingPlan,
    }
  }
}
