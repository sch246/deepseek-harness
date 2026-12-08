/** Sidebar ownership mode shared by the Host configuration and browser startup. */
import z from '@deepseek-ai/schemastery'

/** Deployment choice adopted before any native layout is created. */
export interface Config {
  /** Session layouts by default; workspace mode waits for the independent ownership provider. */
  grouping: 'session' | 'workspace'
}

/** Validated native sidebar startup configuration. */
export const Config: z<{ grouping?: Config['grouping'] }, Config> = z.object({
  grouping: z.union(['session', 'workspace']).default('session'),
})
