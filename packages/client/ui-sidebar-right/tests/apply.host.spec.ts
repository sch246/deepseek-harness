/** Host startup injects validated sidebar ownership before browser initialization. */
import { Context } from '@deepseek-ai/cordis'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import { expect, it } from 'vitest'
import { Config, apply } from '../src/index.ts'

it('injects the validated ownership mode through the Host index event', () => {
  const ctx = new Context(), table: IndexInjection[] = []
  apply(ctx, Config({ grouping: 'workspace' }))
  ctx.emit('webserver/index-inject', table)
  expect(table).toEqual([{ kind: 'global', name: '__DSH_SIDEBAR_RIGHT_CONFIG__', value: { grouping: 'workspace' } }])
})
