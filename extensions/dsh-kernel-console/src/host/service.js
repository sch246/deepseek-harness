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

function safeGetCordisService(ctx, name) {
  if (!ctx) return null
  try {
    if (typeof ctx.root?.get === 'function') {
      const val = ctx.root.get(name, false)
      if (val) return val
    }
  } catch {
    // ignore uninjected access
  }
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(name, false)
      if (val) return val
    }
  } catch {
    // ignore uninjected access
  }
  try {
    if (ctx.root && ctx.root[name]) return ctx.root[name]
  } catch {
    // ignore uninjected access
  }
  try {
    if (ctx[name]) return ctx[name]
  } catch {
    // ignore uninjected access
  }
  return null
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
    } catch {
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
      } catch {
        // Keep updated in-memory policy even if disk write fails in read-only tests.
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
    if (!Array.isArray(pendingChanges) || pendingChanges.length === 0) {
      return { hasBlockerPenetration, hasUnresolvedConflict }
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
        return { hasBlockerPenetration, hasUnresolvedConflict }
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
    } catch {
      // If graph risk inspection fails, fail open on unknown static metadata rather than crashing timer.
    }
    return { hasBlockerPenetration, hasUnresolvedConflict }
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
        : { hasBlockerPenetration: false, hasUnresolvedConflict: false }

    const decision = evaluateAutoReloadEligibility({
      policy: this._policy,
      pendingChanges,
      pendingPlan,
      draining: info.draining,
      gatewayEnabled: info.gatewayEnabled,
      hasBlockerPenetration: risk.hasBlockerPenetration,
      hasUnresolvedConflict: risk.hasUnresolvedConflict,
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

    const nativeRunningSet = new Set()
    const nativeKnownAgents = new Map()
    const agentsSvc = safeGetCordisService(this.ctx, 'agents')
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      try {
        for (const agent of agentsSvc.list()) {
          const id = agent?.id
          if (typeof id !== 'string' || !id) continue
          nativeKnownAgents.set(id, agent.status)
          if (agent.status === 'running') {
            nativeRunningSet.add(id)
          }
        }
      } catch {
        // ignore transient agent registry read errors
      }
    }

    const externalRunningSet = new Set()
    const sessionController = safeGetCordisService(this.ctx, 'sessionController')
    const controllerExternal = sessionController?.externalObservedRunning
    if (controllerExternal && typeof controllerExternal[Symbol.iterator] === 'function') {
      try {
        for (const id of controllerExternal) {
          if (typeof id === 'string' && id && !nativeRunningSet.has(id)) {
            externalRunningSet.add(id)
          }
        }
      } catch {
        // ignore
      }
    }
    for (const id of this._observedRunningSessions) {
      if (nativeRunningSet.has(id)) continue
      // If a native agent exists and is explicitly no longer running, drop stale observed entry
      if (nativeKnownAgents.has(id) && nativeKnownAgents.get(id) !== 'running') {
        this._observedRunningSessions.delete(id)
        continue
      }
      externalRunningSet.add(id)
    }

    const runningSessionIds = uniqueSorted([...nativeRunningSet, ...externalRunningSet])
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
    } catch {
      // ignore watcher close errors during drain
    }
    const drainStatus = this.getDrainStatus()
    return {
      ok: true,
      draining: true,
      runningSessions: drainStatus.runningSessions,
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
                graceTimeoutMs: 30 * 60 * 1000,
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
