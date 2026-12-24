/**
 * DSH Host entrypoint for @local/dsh-kernel-console.
 *
 * Zero `@deepseek-ai/*` package dependencies — safe to mount via `link:` in
 * isolated test profiles without triggering dual Cordis instances.
 *
 * Exposes read-only dependency web & impact preview HTTP routes at:
 * - GET  /api/dsh-kernel-console.session
 * - GET  /api/dsh-kernel-console.graph
 * - POST /api/dsh-kernel-console.preview
 * - POST /api/dsh-kernel-console.apply (guarded 501 dry-run only in Slice 1)
 */

import { DEFAULT_ENGINE_ROOT, DEFAULT_PROFILE_PATH } from './src/core/constants.js'
import { KernelConsoleService } from './src/host/service.js'
import { registerKernelConsoleHttpRoutes } from './src/host/http.js'
import { registerKernelConsoleTools } from './src/host/tools.js'

export const name = 'dsh-kernel-console'
export const inject = []

const LIVE_UPDATE_PROMPT =
  'Live DSH hot-update workflow (`kernel_update` tool is mounted on this instance):\n'
  + '- Existing Host/linked plugin changes: build (for `file:` plugins also sync profile `node_modules` via `/root/dsh/bin/sync-file-plugins.mjs` first), then call `kernel_update(action="probe")` -> `preview` -> `apply` with `selectedChangeIds` targeting only the modules you changed (keeps sessions alive and avoids sweeping unrelated pending edits). Pure client-only static edits take effect on browser refresh.\n'
  + '- Core/shell-boundary changes, failed entries, or added/removed profile Bundle plugins: use `kernel_update(action="rollout")` for a zero-disconnect blue-green generation switch (old sessions drain safely with a 30-min grace window) instead of `systemctl restart`.\n'
  + '- Network URLs: the user accesses this GUI via `https://dsh.sch246.top/` (Nginx -> local gateway `http://127.0.0.1:3082` -> ephemeral internal generation ports `13682+`). Never hand `http://127.0.0.1:<port>` to the user; use `http://127.0.0.1:3082` for local curl checks, and load `host-network-topology` before sharing preview links or exposing host services.\n'
  + '- Reserve `systemctl restart` (explicit user authorization only) for changes to `gateway.mjs`, systemd unit/env, or gateway faults. High-risk boot/profile changes still require isolated verification before mutating live; load `dsh-self-modify` or `dsh-manage-plugin-changes` for full guidance.'

export async function apply(ctx, config = {}) {
  const service = new KernelConsoleService({
    ctx,
    profilePath: config.profilePath || DEFAULT_PROFILE_PATH,
    engineRoot: config.engineRoot || DEFAULT_ENGINE_ROOT,
    checkpointPath: config.checkpointPath || null,
    policyPath: config.policyPath || null,
  })
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => service.dispose(), 'dsh-kernel-console.service')
  }

  const mountHttp = (scope) => {
    if (!scope?.connection?.fetch?.register) return
    const register = () => registerKernelConsoleHttpRoutes(scope.connection, { service })
    if (typeof scope.effect === 'function') {
      scope.effect(register, 'dsh-kernel-console.http')
    } else {
      register()
    }
    const info = service.getKernelSessionInfo()
    scope.logger?.info?.(
      `[dsh-kernel-console] Registered HTTP routes at /api/dsh-kernel-console.* (mode=${info.mode}, liveSlots=${info.liveSlotServices.length})`,
    )
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['connection'], mountHttp)
  } else if (ctx?.connection?.fetch?.register) {
    mountHttp(ctx)
  }

  const mountTools = (scope) => {
    if (!scope?.tools?.register) return
    const register = () => registerKernelConsoleTools(scope.tools, { service })
    if (typeof scope.effect === 'function') {
      scope.effect(register, 'dsh-kernel-console.tools')
    } else {
      register()
    }
    scope.logger?.info?.('[dsh-kernel-console] Registered Agent tool `kernel_update` (selective apply/probe/rollout)')
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], mountTools)
  } else if (ctx?.tools?.register) {
    mountTools(ctx)
  }

  const mountSystemPrompt = (scope) => {
    if (!scope?.systemPrompt?.section) return
    const register = () => {
      let order = 800
      if (typeof scope.systemPrompt.getSectionOrder === 'function') {
        try {
          const base = scope.systemPrompt.getSectionOrder('WEB_SURFACE')
          if (typeof base === 'number' && Number.isFinite(base)) order = base + 1
        } catch {
          order = 800
        }
      }
      const dispose = scope.systemPrompt.section({
        name: 'kernel-console:live-update',
        order,
        interpolate: false,
        text: () => (service.getKernelSessionInfo().applyEnabled ? LIVE_UPDATE_PROMPT : ''),
      })
      return typeof dispose === 'function' ? dispose : () => {}
    }
    if (typeof scope.effect === 'function') {
      scope.effect(register, 'dsh-kernel-console.systemPrompt')
    } else {
      register()
    }
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['systemPrompt'], mountSystemPrompt)
  } else if (ctx?.systemPrompt?.section) {
    mountSystemPrompt(ctx)
  }

  const info = service.getKernelSessionInfo()
  ctx?.logger?.info?.(
    `[dsh-kernel-console] Active (mode=${info.mode}, applyEnabled=${info.applyEnabled})`,
  )
}
