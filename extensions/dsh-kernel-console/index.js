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

export const name = 'dsh-kernel-console'
export const inject = []

export async function apply(ctx, config = {}) {
  const service = new KernelConsoleService({
    ctx,
    profilePath: config.profilePath || DEFAULT_PROFILE_PATH,
    engineRoot: config.engineRoot || DEFAULT_ENGINE_ROOT,
    checkpointPath: config.checkpointPath || null,
  })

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

  const info = service.getKernelSessionInfo()
  ctx?.logger?.info?.(
    `[dsh-kernel-console] Active (mode=${info.mode}, applyEnabled=${info.applyEnabled})`,
  )
}
