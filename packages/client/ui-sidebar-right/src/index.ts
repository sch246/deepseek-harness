/** Host configuration injected before the native sidebar's browser startup. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Config } from './config.ts'

export { Config } from './config.ts'

/**
 * Embed the validated ownership mode before any browser layout is created.
 * @param ctx - Host context serving the product page.
 * @param config - native sidebar grouping choice.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_SIDEBAR_RIGHT_CONFIG__', value: config })
  })
}
