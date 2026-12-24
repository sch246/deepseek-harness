/**
 * Persistent policy model & eligibility evaluator for @local/dsh-kernel-console
 * active disk probing, customizable auto hot-reload (default OFF), and agent
 * update controls.
 *
 * Zero `@deepseek-ai/*` dependencies.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_POLICY_FILENAME = 'kernel-console-policy.json'

export function createDefaultPolicy() {
  return {
    version: 1,
    probe: {
      onOpenAndRefresh: true,
      onForegroundPoll: false,
      minIntervalMs: 2000,
    },
    autoReload: {
      enabled: false,
      settleMs: 2000,
      allowSlotCutover: true,
      allowCascadeReload: false,
      allowGatewayRollout: false,
      blockOnBlockerPenetration: true,
      blockOnConflict: true,
      includeTargets: [],
      excludeTargets: [],
    },
    agentControl: {
      allowProbe: true,
      allowApply: true,
      allowRollout: true,
    },
  }
}

function clampNumber(value, fallback, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

function normalizeTargetList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/)
      : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = String(item ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function normalizePolicy(input, base = createDefaultPolicy()) {
  const src = input && typeof input === 'object' ? input : {}
  const probeSrc = src.probe && typeof src.probe === 'object' ? src.probe : {}
  const autoSrc = src.autoReload && typeof src.autoReload === 'object' ? src.autoReload : {}
  const agentSrc = src.agentControl && typeof src.agentControl === 'object' ? src.agentControl : {}

  return {
    version: 1,
    probe: {
      onOpenAndRefresh:
        typeof probeSrc.onOpenAndRefresh === 'boolean'
          ? probeSrc.onOpenAndRefresh
          : base.probe.onOpenAndRefresh,
      onForegroundPoll:
        typeof probeSrc.onForegroundPoll === 'boolean'
          ? probeSrc.onForegroundPoll
          : base.probe.onForegroundPoll,
      minIntervalMs: clampNumber(
        probeSrc.minIntervalMs,
        base.probe.minIntervalMs,
        500,
        60_000,
      ),
    },
    autoReload: {
      enabled:
        typeof autoSrc.enabled === 'boolean' ? autoSrc.enabled : base.autoReload.enabled,
      settleMs: clampNumber(autoSrc.settleMs, base.autoReload.settleMs, 300, 60_000),
      allowSlotCutover:
        typeof autoSrc.allowSlotCutover === 'boolean'
          ? autoSrc.allowSlotCutover
          : base.autoReload.allowSlotCutover,
      allowCascadeReload:
        typeof autoSrc.allowCascadeReload === 'boolean'
          ? autoSrc.allowCascadeReload
          : base.autoReload.allowCascadeReload,
      allowGatewayRollout:
        typeof autoSrc.allowGatewayRollout === 'boolean'
          ? autoSrc.allowGatewayRollout
          : base.autoReload.allowGatewayRollout,
      blockOnBlockerPenetration:
        typeof autoSrc.blockOnBlockerPenetration === 'boolean'
          ? autoSrc.blockOnBlockerPenetration
          : base.autoReload.blockOnBlockerPenetration,
      blockOnConflict:
        typeof autoSrc.blockOnConflict === 'boolean'
          ? autoSrc.blockOnConflict
          : base.autoReload.blockOnConflict,
      includeTargets:
        autoSrc.includeTargets !== undefined
          ? normalizeTargetList(autoSrc.includeTargets)
          : [...base.autoReload.includeTargets],
      excludeTargets:
        autoSrc.excludeTargets !== undefined
          ? normalizeTargetList(autoSrc.excludeTargets)
          : [...base.autoReload.excludeTargets],
    },
    agentControl: {
      allowProbe:
        typeof agentSrc.allowProbe === 'boolean'
          ? agentSrc.allowProbe
          : base.agentControl.allowProbe,
      allowApply:
        typeof agentSrc.allowApply === 'boolean'
          ? agentSrc.allowApply
          : base.agentControl.allowApply,
      allowRollout:
        typeof agentSrc.allowRollout === 'boolean'
          ? agentSrc.allowRollout
          : base.agentControl.allowRollout,
    },
  }
}

export function resolveDefaultPolicyPath(profilePath) {
  if (!profilePath || typeof profilePath !== 'string') return null
  return join(dirname(profilePath), DEFAULT_POLICY_FILENAME)
}

export function loadPolicyFromDisk(policyPath) {
  const defaults = createDefaultPolicy()
  if (!policyPath || !existsSync(policyPath)) return defaults
  try {
    const raw = JSON.parse(readFileSync(policyPath, 'utf8'))
    return normalizePolicy(raw, defaults)
  } catch {
    return defaults
  }
}

export function savePolicyToDisk(policyPath, policy) {
  if (!policyPath) return
  mkdirSync(dirname(policyPath), { recursive: true })
  writeFileSync(policyPath, JSON.stringify(policy, null, 2) + '\n', 'utf8')
}

function matchesExcluded(target, files, excludeSet) {
  if (excludeSet.size === 0) return false
  if (excludeSet.has(target)) return true
  for (const excluded of excludeSet) {
    if (target.endsWith(`/${excluded}`) || target.includes(excluded)) return true
    for (const file of files || []) {
      if (String(file).includes(excluded)) return true
    }
  }
  return false
}

/**
 * Decide whether the current pending kernel transition is eligible to execute
 * automatically under the user's configured policy.
 */
export function evaluateAutoReloadEligibility({
  policy,
  pendingChanges = [],
  pendingPlan = null,
  draining = false,
  gatewayEnabled = false,
  hasBlockerPenetration = false,
  hasUnresolvedConflict = false,
  riskInspectionError = null,
}) {
  const auto = policy?.autoReload
  if (!auto?.enabled) {
    return { eligible: false, action: 'skip', reason: 'auto-reload-disabled' }
  }
  if (draining) {
    return { eligible: false, action: 'skip', reason: 'generation-draining' }
  }
  if (!Array.isArray(pendingChanges) || pendingChanges.length === 0 || !pendingPlan) {
    return { eligible: false, action: 'skip', reason: 'no-pending-changes' }
  }

  const excludeSet = new Set(auto.excludeTargets || [])
  if (excludeSet.size > 0) {
    const excluded = pendingChanges
      .filter((c) => matchesExcluded(String(c.target || ''), c.files, excludeSet))
      .map((c) => c.target)
    if (excluded.length > 0) {
      return {
        eligible: false,
        action: 'skip',
        reason: `excluded-target:${excluded.join(',')}`,
      }
    }
  }

  const includeSet = new Set(auto.includeTargets || [])
  if (includeSet.size > 0) {
    const outside = pendingChanges
      .filter((c) => !matchesExcluded(String(c.target || ''), c.files, includeSet))
      .map((c) => c.target)
    if (outside.length > 0) {
      return {
        eligible: false,
        action: 'skip',
        reason: `outside-include-targets:${outside.join(',')}`,
      }
    }
  }

  if (riskInspectionError && (auto.blockOnConflict || auto.blockOnBlockerPenetration)) {
    return { eligible: false, action: 'skip', reason: 'risk-inspection-failed' }
  }

  if (auto.blockOnConflict && hasUnresolvedConflict) {
    return { eligible: false, action: 'skip', reason: 'unresolved-conflict' }
  }

  if (auto.blockOnBlockerPenetration && hasBlockerPenetration) {
    return { eligible: false, action: 'skip', reason: 'blocker-penetration' }
  }

  const mode = pendingPlan.mode
  if (mode === 'slot-cutover') {
    if (!auto.allowSlotCutover) {
      return { eligible: false, action: 'skip', reason: 'slot-cutover-disallowed' }
    }
    return { eligible: true, action: 'apply', mode }
  }

  if (mode === 'cordis-cascade-reload') {
    if (!auto.allowCascadeReload) {
      return { eligible: false, action: 'skip', reason: 'cascade-reload-disallowed' }
    }
    return { eligible: true, action: 'apply', mode }
  }

  if (mode === 'shell-reboot-233') {
    if (!auto.allowGatewayRollout) {
      return { eligible: false, action: 'skip', reason: 'gateway-rollout-disallowed' }
    }
    if (!gatewayEnabled) {
      return { eligible: false, action: 'skip', reason: 'gateway-unavailable' }
    }
    return { eligible: true, action: 'rollout', mode }
  }

  return { eligible: false, action: 'skip', reason: `unsupported-mode:${String(mode)}` }
}
