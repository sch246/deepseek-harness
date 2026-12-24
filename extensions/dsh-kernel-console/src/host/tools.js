/**
 * Native DSH Agent tool `kernel_update` for @local/dsh-kernel-console.
 *
 * Allows agents (subject to user-configurable `policy.agentControl`, open by
 * default) to:
 * - inspect live generation/slots/pending changes (`status`)
 * - actively probe loaded modules on disk (`probe`)
 * - preview blast radius & risk for specific targets (`preview`)
 * - selectively apply ALL or a SUBSET of pending changes (`apply` with `selectedChangeIds`)
 * - trigger a zero-disconnect dual-generation rollout (`rollout`)
 *
 * Policy mutation remains exclusively human Web-UI gated; agents cannot alter
 * their own permissions or enable/disable auto-reload.
 *
 * Zero `@deepseek-ai/*` imports.
 */

function asStringList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    const s = String(item ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function summarizePending(pendingChanges = []) {
  return pendingChanges.map((c) => ({
    id: c.id,
    target: c.target,
    source: c.source || 'hmr',
    files: Array.isArray(c.files) ? c.files : [],
  }))
}

export function createKernelUpdateTool(service) {
  return {
    name: 'kernel_update',
    description:
      'Inspect, actively probe, preview, and selectively apply live DSH runtime updates or trigger a zero-disconnect blue-green generation rollout. Default workflow for existing plugins: `probe` (~40ms active disk scan, no watcher needed) -> `preview` -> `apply` with `selectedChangeIds` targeting ONLY what you changed (leaves unrelated pending edits untouched and keeps sessions alive). Use `rollout` ONLY when changes touch core/shell boundaries, failed entries exist, or profile Bundle plugins were added/removed — prefer this over `systemctl restart`. Note: self-reloading `dsh-kernel-console` may briefly abort that single `apply` call while succeeding in-place; verify with `status`. Respects Kernel Console `policy.agentControl` (open by default; configurable via topbar gear icon).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'probe', 'preview', 'apply', 'rollout'],
          description:
            'status: inspect live generation, slots, pending changes, blueGreenNeeded, and policy; probe: actively stat loaded modules on disk (~40ms); preview: inspect blast radius and whether blue-green rollout is required; apply: apply selected (preferred via selectedChangeIds) or all pending changes in-place; rollout: trigger zero-disconnect blue-green generation switch via gateway (old gen drains cleanly with 30m grace window).',
        },
        selectedChangeIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'For action="apply": optional subset of pending change IDs (`chg-...`) or target names (e.g. `dsh-context-os`) to apply selectively; omitted applies the entire pending plan.',
        },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description:
            'For action="preview": optional package/node/entry IDs to preview; omitted previews current pending changes.',
        },
        planId: {
          type: 'string',
          description: 'Optional explicit planId for action="apply".',
        },
        reason: {
          type: 'string',
          description: 'Short human-readable reason recorded in audit logs.',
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
      const action = String(args.action || '').trim()
      const reason = typeof args.reason === 'string' && args.reason.trim()
        ? args.reason.trim()
        : `agent-${action || 'update'}`
      const actor = exec?.agent?.name || 'agent'
      const policy = service.getPolicy()

      if (action === 'status') {
        const info = service.getKernelSessionInfo()
        const pending = summarizePending(info.pendingChanges)
        const lines = [
          `Kernel Gen #${info.generationId ?? 'single'} (PID ${info.pid}, ${info.draining ? 'draining' : 'active'}, gateway=${info.gatewayEnabled ? 'on' : 'off'})`,
          `Live slots (${info.liveSlotServices.length}): ${info.liveSlotServices.join(', ') || 'none'}`,
          `Failed entries: ${(info.failedEntries || []).length > 0 ? info.failedEntries.join(', ') : 'none'}`,
          `Pending changes (${pending.length}): ${pending.map((c) => `${c.id}:${c.target}`).join(', ') || 'none'}`,
          `Pending plan: ${info.pendingPlan ? `${info.pendingPlan.planId} (${info.pendingPlan.mode})` : 'none'}`,
          `Auto-reload: ${policy.autoReload.enabled ? 'enabled' : 'disabled'} | Agent control: probe=${policy.agentControl.allowProbe}, apply=${policy.agentControl.allowApply}, rollout=${policy.agentControl.allowRollout}`,
        ]
        return {
          text: lines.join('\n'),
          data: {
            ok: true,
            action: 'status',
            generationId: info.generationId,
            pid: info.pid,
            draining: info.draining,
            gatewayEnabled: info.gatewayEnabled,
            applyEnabled: info.applyEnabled,
            liveSlotServices: info.liveSlotServices,
            failedEntries: info.failedEntries || [],
            pendingChanges: pending,
            pendingPlan: info.pendingPlan,
            policy,
            lastAutoReload: info.lastAutoReload,
            recentAgentActions: info.recentAgentActions || [],
          },
        }
      }

      if (action === 'probe') {
        if (!policy.agentControl.allowProbe) {
          return {
            text: 'Agent disk probing is disabled by Kernel Console policy (policy.agentControl.allowProbe=false).',
            data: { ok: false, action: 'probe', code: 'AGENT_PROBE_DISABLED' },
          }
        }
        const res = await service.probeDiskChanges({ force: true })
        const pending = summarizePending(res.pendingChanges)
        const scanned = res.probe?.scannedCount ?? 0
        const newly = res.probe?.newlyRecordedUrls?.length ?? 0
        const ms = res.probe?.durationMs ?? 0
        const text = res.supported
          ? `Probed ${scanned} loaded modules in ${ms}ms: ${newly} newly detected file(s), ${pending.length} pending change(s) [${pending.map((c) => `${c.id}:${c.target}`).join(', ') || 'none'}], plan=${res.pendingPlan ? `${res.pendingPlan.planId} (${res.pendingPlan.mode})` : 'none'}.`
          : `Active disk probing is unavailable on this generation (${res.reason || 'unsupported'}).`
        return {
          text,
          data: {
            ok: true,
            action: 'probe',
            supported: res.supported,
            probe: res.probe,
            pendingChanges: pending,
            pendingPlan: res.pendingPlan,
          },
        }
      }

      if (action === 'preview') {
        const requestedTargets = asStringList(args.targets)
        const info = service.getKernelSessionInfo()
        const effectiveTargets = requestedTargets.length > 0
          ? requestedTargets
          : (info.pendingChanges || []).map((c) => c.target)
        if (effectiveTargets.length === 0) {
          return {
            text: 'No targets provided and no pending changes to preview. Run action="probe" first or pass `targets`.',
            data: { ok: true, action: 'preview', targets: [], preview: null },
          }
        }
        const res = service.preview({ changedIds: effectiveTargets })
        const p = res.preview || {}
        const text = [
          `Preview for [${effectiveTargets.join(', ')}]:`,
          `Mode=${p.mode || 'unknown'}, direct=${(p.directAffectedNodes || []).length}, cascade=${(p.cascadeNodes || []).length}, protected=${(p.protectedNodes || []).length}, conflicts=${(p.conflicts || []).length}`,
        ].join('\n')
        return {
          text,
          data: {
            ok: true,
            action: 'preview',
            targets: effectiveTargets,
            preview: p,
          },
        }
      }

      if (action === 'apply') {
        if (!policy.agentControl.allowApply) {
          return {
            text: 'Agent selective apply is disabled by Kernel Console policy (policy.agentControl.allowApply=false). Ask the user to enable it in Kernel Console or apply manually.',
            data: { ok: false, action: 'apply', code: 'AGENT_APPLY_DISABLED' },
          }
        }
        const rawSelection = asStringList(args.selectedChangeIds)
        const beforeInfo = service.getKernelSessionInfo()
        const pending = beforeInfo.pendingChanges || []
        // Resolve target names or change IDs cleanly for selective partial apply
        let selectedChangeIds = null
        if (rawSelection.length > 0) {
          const resolved = []
          const seen = new Set()
          for (const token of rawSelection) {
            const match = pending.find((c) => c.id === token || c.target === token)
            const key = match ? match.id : token
            if (!seen.has(key)) {
              seen.add(key)
              resolved.push(key)
            }
          }
          selectedChangeIds = resolved
        }

        const result = await service.applyTransition({
          planId: typeof args.planId === 'string' && args.planId.trim() ? args.planId.trim() : null,
          selectedChangeIds,
        })
        service.recordAgentAction({
          actor,
          action: 'apply',
          reason,
          selectedChangeIds,
          ok: Boolean(result.ok),
          mode: result.receipt?.mode ?? beforeInfo.pendingPlan?.mode ?? null,
          rolloutTriggered: Boolean(result.rolloutTriggered),
          error: result.ok ? null : (result.error?.message || result.error?.code || 'apply-failed'),
        })
        if (!result.ok) {
          return {
            text: `Selective apply failed (${result.error?.code || 'ERROR'}): ${result.error?.message || 'unknown error'}`,
            data: { ok: false, action: 'apply', error: result.error },
          }
        }
        const remaining = summarizePending(result.pendingChanges)
        const text = result.rolloutTriggered
          ? `Triggered zero-disconnect dual-generation rollout for ${selectedChangeIds ? selectedChangeIds.join(', ') : 'pending plan'}. Current generation will drain cleanly; remaining pending=${remaining.length}.`
          : `Applied ${selectedChangeIds ? `selected [${selectedChangeIds.join(', ')}]` : 'pending plan'} (mode=${result.receipt?.mode || 'applied'}). Remaining pending changes: ${remaining.length}${remaining.length > 0 ? ` [${remaining.map((c) => `${c.id}:${c.target}`).join(', ')}]` : ''}.`
        return {
          text,
          data: {
            ok: true,
            action: 'apply',
            selectedChangeIds,
            rolloutTriggered: Boolean(result.rolloutTriggered),
            receipt: result.receipt,
            remainingPendingChanges: remaining,
            pendingPlan: result.pendingPlan,
          },
        }
      }

      if (action === 'rollout') {
        if (!policy.agentControl.allowRollout) {
          return {
            text: 'Agent generation rollout is disabled by Kernel Console policy (policy.agentControl.allowRollout=false).',
            data: { ok: false, action: 'rollout', code: 'AGENT_ROLLOUT_DISABLED' },
          }
        }
        const result = await service.triggerGatewayRollout({ reason })
        service.recordAgentAction({
          actor,
          action: 'rollout',
          reason,
          ok: Boolean(result.ok),
          activeGenId: result.rollout?.activeGenId ?? null,
          error: result.ok ? null : (result.error?.message || result.error?.code || 'rollout-failed'),
        })
        if (!result.ok) {
          return {
            text: `Generation rollout failed (${result.error?.code || 'ERROR'}): ${result.error?.message || 'unknown error'}`,
            data: { ok: false, action: 'rollout', error: result.error },
          }
        }
        const r = result.rollout || {}
        return {
          text: `Zero-disconnect rollout succeeded: Gen #${r.activeGenId} (PID ${r.activePid}, port ${r.activePort}) is now active; previous Gen #${r.previousGenId} is draining cleanly without interrupting this session.`,
          data: {
            ok: true,
            action: 'rollout',
            rollout: r,
          },
        }
      }

      return {
        text: `Unknown action "${action}". Use one of: status, probe, preview, apply, rollout.`,
        data: { ok: false, code: 'UNKNOWN_ACTION' },
      }
    },
  }
}

export function registerKernelConsoleTools(toolsService, { service }) {
  if (!toolsService || typeof toolsService.register !== 'function') {
    return () => {}
  }
  const definition = createKernelUpdateTool(service)
  return toolsService.register(definition)
}
