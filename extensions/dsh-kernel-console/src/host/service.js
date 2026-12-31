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

import { randomBytes } from 'node:crypto'
import http from 'node:http'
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

const CORE_READY_SERVICES = [
  'sessionController',
  'agents',
  'sessions',
  'typertGateway',
]

function getCoreServicesReadiness(ctx) {
  if (!ctx) {
    return { coreServicesReady: null, missingCoreServices: [] }
  }
  const missingCoreServices = []
  for (const name of CORE_READY_SERVICES) {
    const { service } = resolveCordisServiceChecked(ctx, name)
    if (!service) missingCoreServices.push(name)
  }
  return {
    coreServicesReady: missingCoreServices.length === 0,
    missingCoreServices,
  }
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
    pendingChanges = Array.isArray(rawPending)
      ? rawPending.map((change) => change.metadata?.stableShellReload && change.metadata?.microGenSlot
        ? { ...change, requiresRollout: true }
        : change)
      : []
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
    this._drainState = {
      phase: 'active',
      rolloutId: null,
      drainedAt: null,
      admissionsDrained: true,
      storageWritesDrained: true,
      storageDrainPromise: null,
    }
    this._abortedRolloutIds = new Set()
    this._drainAbortResolvers = new Set()
    this._remoteEventBridgeByPort = new Map()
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
      const controller = safeGetCordisService(this.ctx, 'sessionController')
      if (
        controller &&
        typeof controller.isDrainingCrossGenRunning === 'function' &&
        controller.isDrainingCrossGenRunning(sessionId)
      ) {
        // Cross-generation mirror broadcast from SessionController.setDrainingCrossGenRunning:
        // never record another retiring generation's session as locally owned by this Host.
        this._observedRunningSessions.delete(sessionId)
        return
      }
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
    this._teardownCrossGenBridges()
    for (const wake of this._drainAbortResolvers) {
      try {
        wake()
      } catch {
        // ignore
      }
    }
    this._drainAbortResolvers.clear()
    this._observedRunningSessions.clear()
  }

  _resolveDrainPhase(draining) {
    if (this._drainState.phase === 'closing-admissions') return 'closing-admissions'
    if (draining) {
      return this._drainState.phase === 'draining-storage' ? 'draining-storage' : 'draining'
    }
    return 'active'
  }

  _isLocallyDraining() {
    const kernel = getKernelFacade(this.ctx)
    return Boolean(
      kernel?.isDraining ?? globalThis[Symbol.for('dsh.kernel.draining')] === true,
    )
  }

  _teardownCrossGenBridges() {
    for (const entry of this._remoteEventBridgeByPort.values()) {
      entry.closed = true
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer)
        entry.reconnectTimer = null
      }
      try {
        entry.abortController?.abort()
      } catch {
        // ignore abort errors
      }
      for (const dispose of entry.disposers.values()) {
        try {
          dispose()
        } catch {
          // ignore bridge disposer errors
        }
      }
      entry.disposers.clear()
    }
    this._remoteEventBridgeByPort.clear()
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

    if (getHmrService(this.ctx)?.config?.confirmBeforeApply) {
      return this._lastAutoReload = {
        status: 'skipped', reason: 'confirmation-required', mode: pendingPlan.mode,
        targets: pendingChanges.map(c => c.target), at: new Date().toISOString(),
      }
    }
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
        const res = await this.triggerGatewayRollout({
          reason: 'kernel-console-auto-rollout',
          actor: 'auto-reload',
        })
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
    const mixedTargets = state.pendingChanges.filter((c) => c.requiresRollout).map((c) => c.target)
    if (mixedTargets.length > 0) {
      blueGreenReasons.push({
        code: 'mixed-generation-reload',
        title: '插件入口和内部实现同时变更',
        detail: `${mixedTargets.join('、')} 需要重载整个插件，可能中断正在使用它的会话。请通过蓝绿滚动应用这批变更。`,
        targets: mixedTargets,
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
    const coreReadiness = getCoreServicesReadiness(this.ctx)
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
      coreServicesReady: coreReadiness.coreServicesReady,
      missingCoreServices: coreReadiness.missingCoreServices,
      liveSlotServices: state.liveSlotServices,
      liveSlots: state.slots,
      generationSlots: typeof kernel?.generations?.snapshots === 'function' ? kernel.generations.snapshots() : [],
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
    const draining = this._isLocallyDraining()
    const drainedAt = kernel?.drainedAt ?? this._drainState.drainedAt ?? null
    const drainPhase = this._resolveDrainPhase(draining)
    const rolloutId = this._drainState.rolloutId
    const admissionsDrained = this._drainState.admissionsDrained
    const storageWritesDrained = draining ? this._drainState.storageWritesDrained : true

    const errors = []
    let nativeReadFailed = false
    const nativeRunningSet = new Set()
    const heldSessionSet = new Set()
    const nativeKnownAgents = new Map()
    const agentsLookup = resolveCordisServiceChecked(this.ctx, 'agents')
    if (agentsLookup.error) {
      nativeReadFailed = true
      const message = agentsLookup.error instanceof Error ? agentsLookup.error.message : String(agentsLookup.error)
      errors.push({ source: 'agents.lookup', message })
      this._log('error', 'getDrainStatus failed to look up agents service; failing closed', agentsLookup.error)
    } else if (agentsLookup.service && typeof agentsLookup.service.list === 'function') {
      try {
        const agentsService = agentsLookup.service
        for (const agent of agentsService.list()) {
          const id = agent?.id
          if (typeof id !== 'string' || !id) continue
          heldSessionSet.add(id)
          nativeKnownAgents.set(id, agent.status)
          const hasPendingInbox =
            agent.inbox?.hasPending === true ||
            (Array.isArray(agent.inbox?.nextTurn) && agent.inbox.nextTurn.length > 0) ||
            (Array.isArray(agent.inbox?.nextStep) && agent.inbox.nextStep.length > 0)
          const hasLease =
            typeof agentsService.hasActivityLease === 'function' && agentsService.hasActivityLease(id) === true
          if (agent.status === 'running' || hasPendingInbox || hasLease) {
            nativeRunningSet.add(id)
          }
        }
        if (typeof agentsService.activeLeaseSessionIds === 'function') {
          for (const leasedId of agentsService.activeLeaseSessionIds()) {
            if (typeof leasedId === 'string' && leasedId) {
              nativeRunningSet.add(leasedId)
              heldSessionSet.add(leasedId)
            }
          }
        }
      } catch (err) {
        nativeReadFailed = true
        const message = err instanceof Error ? err.message : String(err)
        errors.push({ source: 'agents.list', message })
        this._log('error', 'getDrainStatus failed to read agents.list(); failing closed', err)
      }
    }

    // Include in-flight session create/fork admissions and any legacy prompt admission
    // markers so draining status never falsely reports 0 running during admission windows.
    const pendingAdmissionMap = globalThis[Symbol.for('dsh.kernel.pendingAdmissionSessions')]
    if (pendingAdmissionMap instanceof Map) {
      for (const [id, count] of pendingAdmissionMap) {
        if (typeof id === 'string' && id && count > 0) {
          nativeRunningSet.add(id)
          heldSessionSet.add(id)
        }
      }
    } else if (pendingAdmissionMap instanceof Set) {
      for (const id of pendingAdmissionMap) {
        if (typeof id === 'string' && id) {
          nativeRunningSet.add(id)
          heldSessionSet.add(id)
        }
      }
    }
    const pendingPromptMap = globalThis[Symbol.for('dsh.kernel.pendingPromptSessions')]
    if (pendingPromptMap instanceof Map) {
      for (const [id, count] of pendingPromptMap) {
        if (typeof id === 'string' && id && count > 0) {
          nativeRunningSet.add(id)
          heldSessionSet.add(id)
        }
      }
    }
    const admissionWaiters = globalThis[Symbol.for('dsh.kernel.admissionWaiters')]
    const pendingAdmissions = admissionWaiters instanceof Set ? admissionWaiters.size : 0

    let externalReadFailed = false
    const externalRunningSet = new Set()
    const controllerLookup = resolveCordisServiceChecked(this.ctx, 'sessionController')
    const controllerService = controllerLookup.error ? null : controllerLookup.service
    const isCrossGenMirror = (id) =>
      Boolean(
        controllerService &&
        typeof controllerService.isDrainingCrossGenRunning === 'function' &&
        controllerService.isDrainingCrossGenRunning(id),
      )

    if (controllerLookup.error) {
      externalReadFailed = true
      const message = controllerLookup.error instanceof Error ? controllerLookup.error.message : String(controllerLookup.error)
      errors.push({ source: 'sessionController.lookup', message })
      this._log('error', 'getDrainStatus failed to look up sessionController service; failing closed', controllerLookup.error)
    } else if (controllerService) {
      try {
        const controllerExternal = controllerService.externalObservedRunning
        if (controllerExternal && typeof controllerExternal[Symbol.iterator] === 'function') {
          for (const id of controllerExternal) {
            if (typeof id === 'string' && id && !nativeRunningSet.has(id) && !isCrossGenMirror(id)) {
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
    for (const id of [...this._observedRunningSessions]) {
      if (isCrossGenMirror(id)) {
        this._observedRunningSessions.delete(id)
        continue
      }
      if (nativeRunningSet.has(id)) continue
      // If a native agent exists and is explicitly no longer running, drop stale observed entry
      if (!nativeReadFailed && nativeKnownAgents.has(id) && nativeKnownAgents.get(id) !== 'running') {
        this._observedRunningSessions.delete(id)
        continue
      }
      externalRunningSet.add(id)
    }

    const runningSessionIds = uniqueSorted([...nativeRunningSet, ...externalRunningSet])
    const heldSessionIds = uniqueSorted([...heldSessionSet, ...runningSessionIds])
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
        drainPhase,
        rolloutId,
        admissionsDrained,
        storageWritesDrained,
        drainedAt,
        runningSessions: null,
        runningSessionIds: null,
        heldSessionIds: null,
        pendingAdmissions,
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
      drainPhase,
      rolloutId,
      admissionsDrained,
      storageWritesDrained,
      drainedAt,
      runningSessions: runningSessionIds.length,
      runningSessionIds,
      heldSessionIds,
      pendingAdmissions,
      nativeRunningCount: nativeRunningSet.size,
      externalRunningCount: externalRunningSet.size,
    }
  }

  async probePreStepWaterfall() {
    const startedAt = Date.now()
    const rootCtx = this.ctx?.root || this.ctx
    if (!rootCtx || typeof rootCtx.waterfall !== 'function') {
      return {
        ok: false,
        elapsedMs: Date.now() - startedAt,
        error: 'Host context does not expose waterfall() for agent/pre-step probe',
      }
    }
    const coreReadiness = getCoreServicesReadiness(this.ctx)
    if (coreReadiness.coreServicesReady === false) {
      return {
        ok: false,
        elapsedMs: Date.now() - startedAt,
        missingCoreServices: coreReadiness.missingCoreServices,
        error: `Core services not ready: ${coreReadiness.missingCoreServices.join(', ')}`,
      }
    }
    const sessions = safeGetCordisService(this.ctx, 'sessions')
    if (!sessions || typeof sessions.prepare !== 'function' || typeof sessions.enter !== 'function') {
      return {
        ok: false,
        elapsedMs: Date.now() - startedAt,
        error: 'SessionStore service (sessions.prepare/enter) is unavailable for agent/pre-step probe',
      }
    }

    const probeId = `__gateway_probe__-${Date.now()}-${randomBytes(4).toString('hex')}`
    const modelSelection = Object.freeze({
      provider: '__gateway_probe__',
      model: '__gateway_probe__',
    })
    const controller = new AbortController()
    let detach = null
    let terminalReached = false

    try {
      // Prepare + enter WITHOUT announce so zero session/created events, zero
      // session_projcache files, and zero session.lock fds are created, while
      // sessions.flush(session) (used by session-checkpoint-policy) stays valid.
      const probeSession = sessions.prepare(probeId, { meta: { cwd: '/tmp' } })
      detach = sessions.enter(probeSession)
      const probeAgent = {
        id: probeId,
        name: 'gateway-probe',
        status: 'running',
        session: probeSession,
        ctx: rootCtx,
        options: {},
        inbox: {
          nextTurn: [],
          nextStep: [],
          clear() {},
          append() {},
          prepend() {},
          remove() { return false },
          replace() { return false },
        },
        model: {
          current: () => modelSelection,
        },
        cancel() {},
      }
      const decision = await rootCtx.waterfall(
        'agent/pre-step',
        {
          agent: probeAgent,
          messages: [],
          turn: 1,
          step: 1,
          signal: controller.signal,
          modelSelection,
        },
        async () => {
          terminalReached = true
          return { kind: 'enter', messages: [] }
        },
      )
      const validDecision =
        typeof decision === 'object' &&
        decision !== null &&
        (decision.kind === 'enter' || decision.kind === 'reject')
      if (!validDecision) {
        return {
          ok: false,
          probeId,
          terminalReached,
          decisionKind: decision?.kind ?? null,
          elapsedMs: Date.now() - startedAt,
          error:
            'agent/pre-step waterfall returned an invalid decision (a listener likely omitted return next())',
        }
      }
      if (!terminalReached && decision.kind !== 'reject') {
        return {
          ok: false,
          probeId,
          terminalReached,
          decisionKind: decision.kind,
          elapsedMs: Date.now() - startedAt,
          error: 'agent/pre-step waterfall returned enter without reaching terminal next()',
        }
      }
      return {
        ok: true,
        probeId,
        terminalReached,
        decisionKind: decision.kind,
        elapsedMs: Date.now() - startedAt,
      }
    } catch (err) {
      return {
        ok: false,
        probeId,
        terminalReached,
        elapsedMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      if (typeof detach === 'function') {
        try {
          detach()
        } catch {
          // ignore probe detach cleanup errors
        }
      }
    }
  }

  async enterDraining({
    reason = 'gateway-rollout',
    rolloutId = null,
    admissionDrainTimeoutMs = 5000,
    storageDrainTimeoutMs = 2000,
  } = {}) {
    const rid = typeof rolloutId === 'string' && rolloutId.trim() ? rolloutId.trim() : null
    const storTimeoutMs =
      typeof storageDrainTimeoutMs === 'number' && Number.isFinite(storageDrainTimeoutMs) && storageDrainTimeoutMs > 0
        ? storageDrainTimeoutMs
        : 2000

    // Already irreversibly draining: wait for any still-pending storage drain up to timeout and return current state.
    if (
      this._isLocallyDraining() ||
      this._drainState.phase === 'draining' ||
      this._drainState.phase === 'draining-storage'
    ) {
      let pendingStoragePromise = this._drainState.storageDrainPromise
      if (!pendingStoragePromise) {
        const waiters = globalThis[Symbol.for('dsh.kernel.drainWaiters')]
        if (waiters instanceof Set && waiters.size > 0) {
          this._drainState.phase = 'draining-storage'
          this._drainState.storageWritesDrained = false
          const pending = [...waiters].map((waiter) => {
            try {
              return Promise.resolve(waiter())
            } catch {
              return Promise.resolve()
            }
          })
          const settleAll = Promise.allSettled(pending).then(() => {
            this._drainState.storageWritesDrained = true
            if (this._drainState.phase === 'draining-storage') {
              this._drainState.phase = 'draining'
            }
            if (this._drainState.storageDrainPromise === settleAll) {
              this._drainState.storageDrainPromise = null
            }
          })
          this._drainState.storageDrainPromise = settleAll
          pendingStoragePromise = settleAll
        }
      }
      if (pendingStoragePromise) {
        let timer
        await Promise.race([
          pendingStoragePromise,
          new Promise((resolve) => {
            timer = setTimeout(resolve, storTimeoutMs)
            timer.unref?.()
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
      }
      const drainStatus = this.getDrainStatus()
      return {
        ok: true,
        statusCode: 200,
        draining: true,
        phase: this._resolveDrainPhase(true),
        rolloutId: this._drainState.rolloutId,
        admissionsDrained: true,
        admissionDrainTimedOut: false,
        storageWritesDrained: this._drainState.storageWritesDrained,
        storageDrainTimedOut: !this._drainState.storageWritesDrained,
        drainStatusOk: drainStatus.ok,
        runningSessions: drainStatus.ok ? drainStatus.runningSessions : null,
        runningSessionIds: drainStatus.ok ? drainStatus.runningSessionIds : null,
        heldSessionIds: drainStatus.ok ? drainStatus.heldSessionIds : null,
        pendingAdmissions: drainStatus.pendingAdmissions ?? 0,
        ...(drainStatus.ok ? {} : { drainStatusError: drainStatus.error }),
        generationId: drainStatus.generationId,
        pid: process.pid,
        reason,
        drainedAt: drainStatus.drainedAt,
      }
    }

    if (rid && this._abortedRolloutIds.has(rid)) {
      return {
        ok: false,
        statusCode: 409,
        draining: false,
        phase: 'active',
        rolloutId: rid,
        aborted: true,
        admissionsDrained: false,
        admissionDrainTimedOut: false,
        storageWritesDrained: true,
        storageDrainTimedOut: false,
        error: {
          code: 'DRAIN_ABORTED',
          message: `Rollout "${rid}" was already aborted before entering draining`,
        },
      }
    }

    // Phase 1 (REVERSIBLE): Close new multi-step session admissions (`create`/`fork`) FIRST
    // and await any already-admitted `create`/`fork -> workspace.attachSession` lease.
    // If Phase 1 times out or is aborted by the gateway, roll back `closingAdmissions` cleanly
    // so this Host generation stays healthy, active, and writable (never self-locked read-only).
    this._drainState.phase = 'closing-admissions'
    this._drainState.rolloutId = rid
    this._drainState.admissionsDrained = false
    globalThis[Symbol.for('dsh.kernel.closingAdmissions')] = true

    let admissionsDrained = true
    let admissionDrainTimedOut = false
    let aborted = false
    const isAborted = () => Boolean(
      (rid && this._abortedRolloutIds.has(rid)) ||
      this._drainState.phase !== 'closing-admissions' ||
      (rid && this._drainState.rolloutId !== rid),
    )

    const admissionWaiters = globalThis[Symbol.for('dsh.kernel.admissionWaiters')]
    if (admissionWaiters instanceof Set && admissionWaiters.size > 0) {
      const admTimeoutMs =
        typeof admissionDrainTimeoutMs === 'number' && Number.isFinite(admissionDrainTimeoutMs) && admissionDrainTimeoutMs > 0
          ? admissionDrainTimeoutMs
          : 5000
      const deadline = Date.now() + admTimeoutMs
      while (admissionWaiters.size > 0) {
        if (isAborted()) {
          admissionsDrained = false
          aborted = true
          break
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          admissionsDrained = false
          admissionDrainTimedOut = true
          this._log(
            'warn',
            `timed out after ${admTimeoutMs}ms waiting for ${admissionWaiters.size} in-flight session admission(s); rolling back closing-admissions`,
          )
          break
        }
        let timer
        let wakeAbort
        const abortPromise = new Promise((resolve) => {
          wakeAbort = () => resolve('aborted')
          this._drainAbortResolvers.add(wakeAbort)
        })
        const snapshot = [...admissionWaiters]
        const outcome = await Promise.race([
          Promise.allSettled(snapshot).then(() => 'drained'),
          abortPromise,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), remaining)
            timer.unref?.()
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
        if (wakeAbort) this._drainAbortResolvers.delete(wakeAbort)
        if (outcome === 'aborted' || isAborted()) {
          admissionsDrained = false
          aborted = true
          break
        }
        if (outcome !== 'drained') {
          admissionsDrained = false
          admissionDrainTimedOut = true
          this._log(
            'warn',
            `timed out after ${admTimeoutMs}ms waiting for in-flight session admissions; rolling back closing-admissions`,
          )
          break
        }
      }
    }

    if (isAborted()) {
      admissionsDrained = false
      aborted = true
    }

    if (!admissionsDrained) {
      globalThis[Symbol.for('dsh.kernel.closingAdmissions')] = false
      if (this._drainState.phase === 'closing-admissions') {
        this._drainState.phase = 'active'
        this._drainState.rolloutId = null
      }
      this._drainState.admissionsDrained = false
      const pendingAdmissions = admissionWaiters instanceof Set ? admissionWaiters.size : 0
      return {
        ok: false,
        statusCode: 409,
        draining: false,
        phase: 'active',
        rolloutId: rid,
        aborted,
        admissionsDrained: false,
        admissionDrainTimedOut: !aborted && admissionDrainTimedOut,
        storageWritesDrained: true,
        storageDrainTimedOut: false,
        pendingAdmissions,
        error: {
          code: aborted ? 'DRAIN_ABORTED' : 'ADMISSION_DRAIN_TIMEOUT',
          message: aborted
            ? 'Drain aborted during closing-admissions; host generation restored to active'
            : `Timed out waiting for ${pendingAdmissions} in-flight session admission(s); host generation restored to active`,
        },
      }
    }

    // Phase 2 (IRREVERSIBLE): Clear any cross-generation mirrors/bridges BEFORE
    // flipping the draining barrier so this newly draining generation never
    // claims an older generation's sessions or relays an older generation's prompts.
    this._drainState.admissionsDrained = true
    this._teardownCrossGenBridges()
    const controller = safeGetCordisService(this.ctx, 'sessionController')
    if (controller && typeof controller.setDrainingCrossGenRunning === 'function') {
      try {
        controller.setDrainingCrossGenRunning([], {
          uncertain: false,
          hasLiveDrainingGenerations: false,
        })
      } catch (err) {
        this._log('warn', 'failed to clear cross-gen mirror while entering draining mode', err)
      }
    }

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
    this._drainState.drainedAt = event?.drainedAt ?? new Date().toISOString()

    const hmr = getHmrService(this.ctx)
    try {
      if (hmr && typeof hmr.watcher?.close === 'function') {
        void hmr.watcher.close()
      }
    } catch (err) {
      this._log('warn', 'failed to close HMR watcher while entering draining mode', err)
    }

    // Wait for any storage-json atomic writes admitted *before* the draining
    // barrier flipped so a late Gen-1 publish cannot clobber Gen-2's state.
    let storageWritesDrained = true
    let storageDrainTimedOut = false
    const waiters = globalThis[Symbol.for('dsh.kernel.drainWaiters')]
    if (waiters instanceof Set && waiters.size > 0) {
      this._drainState.phase = 'draining-storage'
      this._drainState.storageWritesDrained = false
      const pending = [...waiters].map((waiter) => {
        try {
          return Promise.resolve(waiter())
        } catch {
          return Promise.resolve()
        }
      })
      const settleAll = Promise.allSettled(pending).then(() => {
        this._drainState.storageWritesDrained = true
        if (this._drainState.phase === 'draining-storage') {
          this._drainState.phase = 'draining'
        }
        if (this._drainState.storageDrainPromise === settleAll) {
          this._drainState.storageDrainPromise = null
        }
      })
      this._drainState.storageDrainPromise = settleAll

      let timer
      const outcome = await Promise.race([
        settleAll.then(() => 'drained'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), storTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome !== 'drained') {
        storageWritesDrained = false
        storageDrainTimedOut = true
        this._log(
          'warn',
          `timed out after ${storTimeoutMs}ms waiting for in-flight storage writes while entering draining mode`,
        )
      }
    } else {
      this._drainState.storageWritesDrained = true
      this._drainState.phase = 'draining'
    }

    const drainStatus = this.getDrainStatus()
    return {
      ok: true,
      statusCode: 200,
      draining: true,
      phase: this._resolveDrainPhase(true),
      rolloutId: rid,
      admissionsDrained: true,
      admissionDrainTimedOut: false,
      storageWritesDrained,
      storageDrainTimedOut,
      drainStatusOk: drainStatus.ok,
      runningSessions: drainStatus.ok ? drainStatus.runningSessions : null,
      runningSessionIds: drainStatus.ok ? drainStatus.runningSessionIds : null,
      heldSessionIds: drainStatus.ok ? drainStatus.heldSessionIds : null,
      pendingAdmissions: drainStatus.pendingAdmissions ?? 0,
      ...(drainStatus.ok ? {} : { drainStatusError: drainStatus.error }),
      ...event,
    }
  }

  /**
   * Abort a reversible Phase-1 (`closing-admissions`) drain attempt so an aborted
   * rollout leaves the active Host generation fully writable instead of self-locked.
   * Refuses with HTTP 409 once Phase 2 (`draining-storage` / `draining`) has begun.
   */
  abortDraining({ rolloutId = null } = {}) {
    const rid = typeof rolloutId === 'string' && rolloutId.trim() ? rolloutId.trim() : null
    if (
      this._isLocallyDraining() ||
      this._drainState.phase === 'draining' ||
      this._drainState.phase === 'draining-storage'
    ) {
      return {
        ok: false,
        statusCode: 409,
        aborted: false,
        draining: true,
        phase: this._resolveDrainPhase(true),
        rolloutId: this._drainState.rolloutId,
        storageWritesDrained: this._drainState.storageWritesDrained,
        error: {
          code: 'DRAIN_ALREADY_COMMITTED',
          message: 'Host generation has already committed irreversible draining phase',
        },
      }
    }
    if (
      this._drainState.phase === 'closing-admissions' &&
      rid &&
      this._drainState.rolloutId &&
      this._drainState.rolloutId !== rid
    ) {
      return {
        ok: false,
        statusCode: 409,
        aborted: false,
        draining: false,
        phase: 'closing-admissions',
        rolloutId: this._drainState.rolloutId,
        error: {
          code: 'ROLLOUT_ID_MISMATCH',
          message: `Closing admissions belongs to rollout "${this._drainState.rolloutId}", not "${rid}"`,
        },
      }
    }
    if (rid) {
      this._abortedRolloutIds.add(rid)
      if (this._abortedRolloutIds.size > 64) {
        const first = this._abortedRolloutIds.values().next().value
        if (first !== undefined) this._abortedRolloutIds.delete(first)
      }
    }
    globalThis[Symbol.for('dsh.kernel.closingAdmissions')] = false
    this._drainState.phase = 'active'
    this._drainState.rolloutId = null
    for (const wake of [...this._drainAbortResolvers]) {
      try {
        wake()
      } catch {
        // ignore
      }
    }
    return {
      ok: true,
      statusCode: 200,
      aborted: true,
      draining: false,
      phase: 'active',
    }
  }

  _internalPostJson(port, routePath, bodyObj, { timeoutMs = 3000, signal = null } = {}) {
    const controlToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
        return
      }
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        fn(value)
      }
      const payload = JSON.stringify(bodyObj ?? {})
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: routePath,
          method: 'POST',
          timeout: timeoutMs,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-dsh-gen-control-token': controlToken,
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('error', (err) => settle(reject, err))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let json = null
            try {
              json = text.trim() ? JSON.parse(text) : {}
            } catch {
              settle(reject, new Error(`${routePath} on port ${port} returned invalid JSON (HTTP ${res.statusCode})`))
              return
            }
            const status = res.statusCode || 500
            if (status >= 200 && status < 300 && json?.ok !== false) {
              settle(resolve, json)
            } else {
              const msg = json?.error?.message || json?.error || `HTTP ${status}`
              settle(reject, new Error(`${routePath} on port ${port} failed: ${msg}`))
            }
          })
        },
      )
      const onAbort = () => {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        req.destroy(err)
        settle(reject, err)
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      req.on('timeout', () => {
        req.destroy(new Error(`${routePath} on port ${port} timed out after ${timeoutMs}ms`))
      })
      req.on('error', (err) => settle(reject, err))
      req.end(payload)
    })
  }

  _syncRemoteEventBridges(portsSet) {
    const gateway = safeGetCordisService(this.ctx, 'typertGateway')
    const canBridge = Boolean(gateway && typeof gateway.bridgeExternalRemoteEvent === 'function')

    // Tear down bridges for ports that are no longer live draining generations (or if gateway cannot bridge).
    for (const [port, entry] of [...this._remoteEventBridgeByPort.entries()]) {
      if (canBridge && portsSet.has(port)) continue
      entry.closed = true
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer)
        entry.reconnectTimer = null
      }
      try {
        entry.abortController?.abort()
      } catch {
        // ignore
      }
      for (const dispose of entry.disposers.values()) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
      entry.disposers.clear()
      this._remoteEventBridgeByPort.delete(port)
    }

    if (!canBridge) return
    for (const port of portsSet) {
      if (this._remoteEventBridgeByPort.has(port)) continue
      const entry = {
        port,
        closed: false,
        abortController: null,
        reconnectTimer: null,
        disposers: new Map(),
      }
      this._remoteEventBridgeByPort.set(port, entry)
      void this._runRemoteEventBridgeLoop(entry)
    }
  }

  _runRemoteEventBridgeLoop(entry) {
    if (entry.closed || this._isLocallyDraining()) return
    const gateway = safeGetCordisService(this.ctx, 'typertGateway')
    if (!gateway || typeof gateway.bridgeExternalRemoteEvent !== 'function') return

    const controlToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
    const abortController = new AbortController()
    entry.abortController = abortController

    const clearEntryDisposers = () => {
      for (const dispose of entry.disposers.values()) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
      entry.disposers.clear()
    }

    const scheduleReconnect = () => {
      clearEntryDisposers()
      if (entry.closed || this._isLocallyDraining()) return
      if (this._remoteEventBridgeByPort.get(entry.port) !== entry) return
      if (entry.reconnectTimer) return
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = null
        void this._runRemoteEventBridgeLoop(entry)
      }, 500)
      entry.reconnectTimer.unref?.()
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: entry.port,
        path: '/api/dsh-kernel-console.internal.remote-events',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': 2,
          'x-dsh-gen-control-token': controlToken,
        },
      },
      (res) => {
        if ((res.statusCode || 500) !== 200) {
          res.resume()
          scheduleReconnect()
          return
        }
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (entry.closed) return
          buffer += chunk
          let idx
          while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (!line) continue
            let frame
            try {
              frame = JSON.parse(line)
            } catch {
              continue
            }
            if (frame?.type === 'waterfall' && typeof frame.eventId === 'string') {
              if (entry.disposers.has(frame.eventId)) continue
              const currentGateway = safeGetCordisService(this.ctx, 'typertGateway')
              if (!currentGateway || typeof currentGateway.bridgeExternalRemoteEvent !== 'function') continue
              const eventId = frame.eventId
              const dispose = currentGateway.bridgeExternalRemoteEvent(frame, async (outcome) => {
                await this._internalPostJson(
                  entry.port,
                  '/api/dsh-kernel-console.internal.remote-event-result',
                  { eventId, outcome },
                  { timeoutMs: 5000 },
                )
                entry.disposers.delete(eventId)
              })
              entry.disposers.set(eventId, dispose)
            } else if (frame?.type === 'cancel' && typeof frame.eventId === 'string') {
              const dispose = entry.disposers.get(frame.eventId)
              if (dispose) {
                entry.disposers.delete(frame.eventId)
                try {
                  dispose()
                } catch {
                  // ignore
                }
              }
            }
          }
        })
        res.on('end', scheduleReconnect)
        res.on('error', scheduleReconnect)
      },
    )

    abortController.signal.addEventListener('abort', () => {
      req.destroy()
    }, { once: true })
    req.on('error', scheduleReconnect)
    req.end('{}')
  }

  /**
   * Synchronize cross-generation draining session ownership pushed by the gateway
   * into the local `SessionController` so the active generation reports accurate
   * live state, streams live owner events/assistant chunks, bridges pending
   * approvals/questions, and coordinates fail-closed archive checks & stops.
   */
  updateDrainingOwners({ sessions = [], uncertain = false, ports = [] } = {}) {
    if (this._isLocallyDraining()) {
      return {
        ok: false,
        statusCode: 409,
        error: {
          code: 'HOST_DRAINING',
          message: 'Cannot sync draining owners onto a Host generation that is already draining',
        },
      }
    }
    const controller = safeGetCordisService(this.ctx, 'sessionController')
    if (!controller || typeof controller.setDrainingCrossGenRunning !== 'function') {
      return {
        ok: false,
        statusCode: 503,
        error: {
          code: 'SESSION_CONTROLLER_UNAVAILABLE',
          message: 'SessionController service is unavailable for draining-owners synchronization',
        },
      }
    }

    const ownerPortBySession = new Map()
    const fallbackPorts = new Set()
    if (Array.isArray(ports)) {
      for (const p of ports) {
        if (Number.isInteger(p) && p > 0 && p <= 65535) fallbackPorts.add(p)
      }
    }
    if (Array.isArray(sessions)) {
      for (const entry of sessions) {
        if (!entry || typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) continue
        const sid = entry.sessionId.trim()
        const port = Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535 ? entry.port : null
        ownerPortBySession.set(sid, port)
        if (port !== null) fallbackPorts.add(port)
      }
    }

    const archiveActivity = async (sessionId) => {
      const targetPorts = [...fallbackPorts]
      if (targetPorts.length === 0) return []
      const results = await Promise.all(
        targetPorts.map((port) =>
          this._internalPostJson(
            port,
            '/api/dsh-kernel-console.internal.archive-activity',
            { sessionId },
            { timeoutMs: 3000 },
          ),
        ),
      )
      const merged = []
      for (const res of results) {
        if (!Array.isArray(res?.activities)) {
          throw new Error(`archive-activity returned malformed activities for "${sessionId}"`)
        }
        for (const activity of res.activities) {
          if (activity && typeof activity === 'object') merged.push(activity)
        }
      }
      return merged
    }

    const archiveStop = async (sessionId) => {
      const targetPorts = [...fallbackPorts]
      if (targetPorts.length === 0) return
      const results = await Promise.allSettled(
        targetPorts.map((port) =>
          this._internalPostJson(
            port,
            '/api/dsh-kernel-console.internal.archive-stop',
            { sessionId },
            { timeoutMs: 5000 },
          ),
        ),
      )
      const failures = results
        .filter((r) => r.status === 'rejected')
        .map((r) => r.reason)
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `Failed to archive-stop session "${sessionId}" on ${failures.length}/${targetPorts.length} draining generation(s)`,
        )
      }
    }

    const readExternalState = async (sessionId, signal) => {
      const targetPort = ownerPortBySession.get(sessionId)
      if (!targetPort) return undefined
      const res = await this._internalPostJson(
        targetPort,
        '/api/dsh-kernel-console.internal.session-state',
        { sessionId },
        { timeoutMs: 3000, signal },
      )
      if (!res?.state || typeof res.state !== 'object') return undefined
      return res.state
    }

    const openOwnerFollow = (sessionId, afterSeq, assistantStream, signal) => {
      const targetPort = ownerPortBySession.get(sessionId)
      const self = this
      return (async function* () {
        if (!targetPort || signal?.aborted) return
        const controlToken = (process.env.DSH_GEN_CONTROL_TOKEN || '').trim()
        const payload = JSON.stringify({
          sessionId,
          afterSeq: Number.isInteger(afterSeq) ? afterSeq : -1,
          assistantStream: Boolean(assistantStream),
        })
        const queue = []
        let done = false
        let streamError = null
        let notify = null
        const wake = () => {
          if (notify) {
            const fn = notify
            notify = null
            fn()
          }
        }
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: targetPort,
            path: '/api/dsh-kernel-console.internal.session-follow',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-dsh-gen-control-token': controlToken,
            },
          },
          (res) => {
            if ((res.statusCode || 500) !== 200) {
              res.resume()
              streamError = new Error(`session-follow on port ${targetPort} returned HTTP ${res.statusCode}`)
              done = true
              wake()
              return
            }
            let buffer = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => {
              buffer += chunk
              let idx
              while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).trim()
                buffer = buffer.slice(idx + 1)
                if (!line) continue
                try {
                  const frame = JSON.parse(line)
                  if (frame && typeof frame === 'object') {
                    queue.push(frame)
                    wake()
                  }
                } catch {
                  // ignore malformed frame line
                }
              }
            })
            res.on('end', () => {
              done = true
              wake()
            })
            res.on('error', (err) => {
              streamError = err
              done = true
              wake()
            })
          },
        )
        const onAbort = () => {
          req.destroy()
          done = true
          wake()
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true })
        req.on('error', (err) => {
          if (!signal?.aborted) streamError = err
          done = true
          wake()
        })
        req.end(payload)
        try {
          while (true) {
            while (queue.length > 0) {
              yield queue.shift()
            }
            if (done) break
            await new Promise((resolve) => {
              notify = resolve
            })
          }
          if (streamError && !signal?.aborted) throw streamError
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort)
          req.destroy()
          void self
        }
      })()
    }

    const hasLiveDraining = fallbackPorts.size > 0 || ownerPortBySession.size > 0 || Boolean(uncertain)
    controller.setDrainingCrossGenRunning([...ownerPortBySession.keys()], {
      uncertain: Boolean(uncertain),
      hasLiveDrainingGenerations: hasLiveDraining,
      archiveActivity: fallbackPorts.size > 0 ? archiveActivity : undefined,
      archiveStop: fallbackPorts.size > 0 ? archiveStop : undefined,
      readExternalState: ownerPortBySession.size > 0 ? readExternalState : undefined,
      openOwnerFollow: ownerPortBySession.size > 0 ? openOwnerFollow : undefined,
    })

    this._syncRemoteEventBridges(fallbackPorts)

    return {
      ok: true,
      statusCode: 200,
      syncedSessions: ownerPortBySession.size,
      uncertain: Boolean(uncertain),
    }
  }

  /**
   * Query authentic local `workspace/session-activity` (active turns, subagent
   * descendants, and background jobs) on this draining generation.
   */
  async archiveActivitySession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, statusCode: 400, error: { code: 'INVALID_SESSION_ID', message: 'sessionId is required' } }
    }
    const sid = sessionId.trim()
    const rootCtx = this.ctx?.root || this.ctx
    try {
      const activities =
        rootCtx && typeof rootCtx.waterfall === 'function'
          ? await rootCtx.waterfall('workspace/session-activity', { sessionId: sid }, () => Promise.resolve([]))
          : []
      return {
        ok: true,
        sessionId: sid,
        activities: Array.isArray(activities) ? activities : [],
      }
    } catch (err) {
      return {
        ok: false,
        statusCode: 500,
        error: {
          code: 'ARCHIVE_ACTIVITY_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  /**
   * Execute authentic archive-stop (`workspace/session-stop`) inside this
   * (draining) generation so turns cancel without `keepInbox`, subagents stop,
   * and jobs terminate according to the Host's real archive-stop contract.
   */
  async archiveStopSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, statusCode: 400, error: { code: 'INVALID_SESSION_ID', message: 'sessionId is required' } }
    }
    const sid = sessionId.trim()
    const rootCtx = this.ctx?.root || this.ctx
    try {
      if (rootCtx && typeof rootCtx.parallel === 'function') {
        await rootCtx.parallel('workspace/session-stop', { sessionId: sid })
      }
      return { ok: true, sessionId: sid }
    } catch (err) {
      return {
        ok: false,
        statusCode: 500,
        error: {
          code: 'ARCHIVE_STOP_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  /**
   * Read live Session state (cursor, active, running, queue, pendingInput) directly
   * from a locally owned Agent on this retiring Host generation.
   */
  getLocalSessionState(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, statusCode: 400, error: { code: 'INVALID_SESSION_ID', message: 'sessionId is required' } }
    }
    const sid = sessionId.trim()
    const agents = safeGetCordisService(this.ctx, 'agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : undefined
    if (!agent || !agent.session) {
      return { ok: true, state: null }
    }
    const formatQueued = (message, placement) => ({
      id: message.id,
      placement,
      ...(message.source?.kind === 'user' && 'rpcId' in message.source ? { rpcId: message.source.rpcId } : {}),
      content: message.content,
    })
    const nextTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn : []
    const nextStep = Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep : []
    const queue = [
      ...nextTurn.map((m) => formatQueued(m, 'queued')),
      ...nextStep.map((m) => formatQueued(m, m.source?.kind === 'user' ? 'steering' : 'context')),
    ]
    const pendingKinds = new Set()
    const gateway = safeGetCordisService(this.ctx, 'typertGateway')
    if (gateway && typeof gateway.getPendingRemoteEvents === 'function') {
      for (const pending of gateway.getPendingRemoteEvents()) {
        if (String(pending.agentId) !== sid) continue
        pendingKinds.add(
          pending.event === 'approval/request'
            ? 'approval'
            : pending.event === 'user-questions/request'
              ? 'question'
              : 'other',
        )
      }
    }
    const hasLease = typeof agents.hasActivityLease === 'function' && agents.hasActivityLease(sid) === true
    return {
      ok: true,
      state: {
        cursor: (typeof agent.session.seq === 'number' ? agent.session.seq : 0) - 1,
        active: true,
        running: agent.status === 'running' || hasLease,
        queue,
        pendingInput: [...pendingKinds],
      },
    }
  }

  /**
   * Stream live committed events and optional assistant-stream deltas for a locally
   * owned Session on this retiring generation as NDJSON frames, ending with an exact
   * `handoff` cursor once the local Agent finishes or disposes.
   */
  createLocalSessionFollowStream({ sessionId, afterSeq = -1, assistantStream = false, signal = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    const startAfterSeq = Number.isInteger(afterSeq) ? afterSeq : -1
    const encoder = new TextEncoder()
    const self = this

    return new ReadableStream({
      start(controller) {
        let closed = false
        let lastSentSeq = startAfterSeq
        const disposers = []

        const cleanup = () => {
          if (closed) return
          closed = true
          for (const off of disposers.splice(0).reverse()) {
            try {
              off()
            } catch {
              // ignore listener cleanup errors
            }
          }
          try {
            controller.close()
          } catch {
            // already closed
          }
        }

        const sendFrame = (frame) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
          } catch {
            cleanup()
          }
        }

        if (!sid || signal?.aborted) {
          sendFrame({ type: 'handoff', finalCursor: startAfterSeq })
          cleanup()
          return
        }

        const agents = safeGetCordisService(self.ctx, 'agents')
        const sessions = safeGetCordisService(self.ctx, 'sessions')
        const rootCtx = self.ctx?.root || self.ctx

        const getLiveSession = () =>
          agents?.get?.(sid)?.session ?? sessions?.get?.(sid) ?? null

        const isSessionLocallyBusy = () => {
          const agent = agents?.get?.(sid)
          const hasLease = typeof agents?.hasActivityLease === 'function' && agents.hasActivityLease(sid) === true
          if (hasLease) return true
          if (!agent) return false
          const hasPendingInbox =
            agent.inbox?.hasPending === true ||
            (Array.isArray(agent.inbox?.nextTurn) && agent.inbox.nextTurn.length > 0) ||
            (Array.isArray(agent.inbox?.nextStep) && agent.inbox.nextStep.length > 0)
          return agent.status === 'running' || hasPendingInbox
        }

        const flushCommitted = (liveSession) => {
          if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return
          const slice = liveSession.snapshotEvents(Math.max(0, lastSentSeq + 1))
          if (Array.isArray(slice) && slice.length > 0) {
            const fresh = slice.filter((e) => typeof e?.seq === 'number' && e.seq > lastSentSeq)
            if (fresh.length > 0) {
              lastSentSeq = fresh[fresh.length - 1].seq
              sendFrame({ type: 'events', events: fresh })
            }
          }
        }

        const finishWithHandoff = (liveSession) => {
          if (closed) return
          flushCommitted(liveSession)
          const sessionCursor = liveSession && typeof liveSession.seq === 'number' ? liveSession.seq - 1 : lastSentSeq
          sendFrame({ type: 'handoff', finalCursor: Math.max(lastSentSeq, sessionCursor) })
          cleanup()
        }

        const onAbort = () => cleanup()
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true })
          disposers.push(() => signal.removeEventListener('abort', onAbort))
        }

        // Attach live listeners BEFORE reading the opening snapshot so zero events are lost.
        const register = (event, handler) => {
          if (!rootCtx || typeof rootCtx.on !== 'function') return
          try {
            const off = rootCtx.on(event, handler, { global: true })
            if (typeof off === 'function') disposers.push(off)
          } catch {
            try {
              const off = rootCtx.on(event, handler)
              if (typeof off === 'function') disposers.push(off)
            } catch {
              // ignore
            }
          }
        }

        const pendingEvents = []
        let initialized = false

        register('session/event', (session, event) => {
          if (closed || session?.id !== sid || !event) return
          if (!initialized) {
            pendingEvents.push(event)
            return
          }
          if (typeof event.seq === 'number' && event.seq > lastSentSeq) {
            lastSentSeq = event.seq
            sendFrame({ type: 'events', events: [event] })
          }
        })

        if (assistantStream) {
          register('agent/assistant-stream', ({ agent, frame }) => {
            if (closed || agent?.session?.id !== sid || !frame) return
            const wire =
              frame.type === 'start'
                ? { ...frame, startedAfterSeq: agent.session.seq === 0 ? -1 : agent.session.seq - 1 }
                : frame
            sendFrame({ type: 'assistant-stream', frame: wire })
          })
        }

        const checkHandoff = () => {
          if (closed || !initialized) return
          if (!isSessionLocallyBusy()) {
            finishWithHandoff(getLiveSession())
          }
        }

        register('agent/status', ({ agent }) => {
          if (agent?.id === sid) checkHandoff()
        })
        register('agent/disposed', ({ agent }) => {
          if (agent?.id === sid) finishWithHandoff(agent.session ?? getLiveSession())
        })
        register('session/disposed', (session) => {
          const id = typeof session === 'string' ? session : session?.id
          if (id === sid) finishWithHandoff(typeof session === 'object' ? session : null)
        })
        if (agents && typeof agents.onActivityLeaseReleased === 'function') {
          disposers.push(
            agents.onActivityLeaseReleased((releasedId) => {
              if (releasedId === sid) checkHandoff()
            }),
          )
        }

        const liveSession = getLiveSession()
        if (!liveSession) {
          finishWithHandoff(null)
          return
        }
        flushCommitted(liveSession)
        for (const event of pendingEvents.splice(0)) {
          if (typeof event?.seq === 'number' && event.seq > lastSentSeq) {
            lastSentSeq = event.seq
            sendFrame({ type: 'events', events: [event] })
          }
        }
        initialized = true
        if (!isSessionLocallyBusy()) {
          finishWithHandoff(liveSession)
        }
      },
    })
  }

  /**
   * Stream unsettled and future local waterfall remote events (approvals, user
   * questions) from this retiring Host generation to the active generation bridge.
   */
  createLocalRemoteEventsStream({ signal = null } = {}) {
    const gateway = safeGetCordisService(this.ctx, 'typertGateway')
    if (!gateway || typeof gateway.attachCrossGenEventBridge !== 'function') {
      return null
    }
    const encoder = new TextEncoder()
    return new ReadableStream({
      start(controller) {
        let closed = false
        let detach = null
        const cleanup = () => {
          if (closed) return
          closed = true
          if (signal) signal.removeEventListener('abort', cleanup)
          if (typeof detach === 'function') {
            const off = detach
            detach = null
            try {
              off()
            } catch {
              // ignore
            }
          }
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
        const send = (frame) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
          } catch {
            cleanup()
          }
        }
        if (signal?.aborted) {
          cleanup()
          return
        }
        if (signal) signal.addEventListener('abort', cleanup, { once: true })
        send({ type: 'ready' })
        detach = gateway.attachCrossGenEventBridge((frame) => {
          send(frame)
        })
      },
    })
  }

  /**
   * Deliver an active-generation browser's answer back to a pending waterfall
   * event waiting inside this retiring Host generation.
   */
  receiveLocalRemoteEventResult({ eventId, outcome } = {}) {
    if (typeof eventId !== 'string' || !eventId.trim()) {
      return { ok: false, statusCode: 400, error: { code: 'INVALID_EVENT_ID', message: 'eventId is required' } }
    }
    if (
      !outcome ||
      typeof outcome !== 'object' ||
      !['result', 'next', 'rejected'].includes(outcome.kind) ||
      (outcome.kind === 'rejected' && (!outcome.error || typeof outcome.error !== 'object'))
    ) {
      return { ok: false, statusCode: 400, error: { code: 'INVALID_OUTCOME', message: 'valid outcome is required' } }
    }
    const gateway = safeGetCordisService(this.ctx, 'typertGateway')
    if (!gateway || typeof gateway.receiveCrossGenEventResult !== 'function') {
      return {
        ok: false,
        statusCode: 503,
        error: { code: 'GATEWAY_UNAVAILABLE', message: 'typertGateway cross-gen result bridge is unavailable' },
      }
    }
    const accepted = gateway.receiveCrossGenEventResult(eventId.trim(), outcome)
    return { ok: true, statusCode: 200, accepted: Boolean(accepted) }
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
          ...(rec.fileDigests ? { fileDigests: { ...rec.fileDigests } } : {}),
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
    sourceSessionId = null,
    actor = null,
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
                ...(typeof sourceSessionId === 'string' && sourceSessionId.trim()
                  ? { sourceSessionId: sourceSessionId.trim() }
                  : {}),
                ...(typeof actor === 'string' && actor.trim()
                  ? { actor: actor.trim() }
                  : {}),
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
    let receipt
    if (sourceSessionId && actor !== 'web-ui') {
      // The caller can be disposed by its own apply before recordAgentAction runs.
      console.info('[dsh-kernel-console] apply requested', JSON.stringify({
        sourceSessionId, planId: pendingPlan?.planId, changes: preApplyPending.map((c) => c.id),
      }))
    }
    try {
      receipt = hmr && typeof hmr.applyPending === 'function'
        ? await hmr.applyPending(effectivePlanId, applyOptions)
        : await kernel.applyTransition(effectivePlanId, applyOptions)
    } catch (error) {
      if (error?.code !== 'HMR_RELOAD_REJECTED') throw error
      return {
        ok: false,
        statusCode: 409,
        error: { code: error.code, message: error.message, rejections: error.rejections },
      }
    }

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

  async triggerGatewayRollout({
    reason = 'kernel-console-rollout',
    graceTimeoutMs = null,
    drainPolicy = null,
    sourceSessionId = null,
    actor = null,
  } = {}) {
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
    const hasExplicitGrace = graceTimeoutMs !== null && graceTimeoutMs !== undefined
    if (hasExplicitGrace && (typeof graceTimeoutMs !== 'number' || !Number.isFinite(graceTimeoutMs))) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          code: 'INVALID_GRACE_TIMEOUT_MS',
          message: 'graceTimeoutMs must be a finite number in milliseconds.',
        },
      }
    }
    const normalizedPolicy =
      typeof drainPolicy === 'string' && (drainPolicy.trim().toLowerCase() === 'erlang' || drainPolicy.trim().toLowerCase() === 'timed')
        ? drainPolicy.trim().toLowerCase()
        : null
    const payload = {
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'kernel-console-rollout',
      ...(hasExplicitGrace ? { graceTimeoutMs } : {}),
      ...(normalizedPolicy ? { drainPolicy: normalizedPolicy } : {}),
      ...(typeof sourceSessionId === 'string' && sourceSessionId.trim()
        ? { sourceSessionId: sourceSessionId.trim() }
        : {}),
      ...(typeof actor === 'string' && actor.trim()
        ? { actor: actor.trim() }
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
