/**
 * Shared constants, evidence taxonomy, cutover policy sets, and static
 * Cordis penetration / blocking-handle rules for @local/dsh-kernel-console.
 *
 * Every heuristic classification is explicitly tagged so consumers can
 * distinguish `exact-static`, `runtime-observed`, and `heuristic-policy`.
 */

import { join } from 'node:path'

export const DEFAULT_ENGINE_ROOT =
  process.env.DSH_CHECKOUT || '/root/dsh/instances/current/engine'
export const DEFAULT_PROFILE_PATH = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'profiles/web/package.json')
  : '/root/dsh/instances/current/home/profiles/web/package.json'

export const EVIDENCE_SOURCES = Object.freeze({
  EXACT_STATIC: 'exact-static',
  RUNTIME_OBSERVED: 'runtime-observed',
  HEURISTIC_POLICY: 'heuristic-policy',
})

export const DISCOVERY_SCOPES = Object.freeze({
  HOST: 'host',
  BROWSER: 'browser',
  ALL: 'all',
})

export const EDGE_LAYERS = Object.freeze({
  HARD_SERVICE: 'hard-service',
  SOFT_CONDITIONAL: 'soft-conditional',
  SOFT_PROBE: 'soft-probe',
  EVENT_COUPLING: 'event-coupling',
  CLIENT_MODULE: 'client-module',
})

export const SIMULATION_MODES = Object.freeze({
  CURRENT_CORDIS: 'current-cordis',
  TARGET_SLOT: 'target-slot',
})

/**
 * Deterministic codepoint comparator (locale-independent) so canonical sorting
 * produces byte-for-byte identical output across any locale or input permutation.
 */
export function compareText(a, b) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function uniqueSorted(values) {
  return [...new Set(values)].sort(compareText)
}

/**
 * L2 operation-captured services eligible for Activation Slot cutover gates
 * under `target-slot` simulation. Requests/operations capture their provider
 * generation per operation instead of pinning the consumer's entire generation,
 * allowing consumers to remain alive across provider replacement.
 *
 * Tagged `heuristic-policy`: represents target-architecture policy rather than
 * a current Cordis runtime guarantee.
 */
export const TARGET_SLOT_L2_OPERATION_SERVICES = new Set([
  'tools',
  'llm',
  'web',
  'fs',
  'subprocess',
  'systemPrompt',
  'typert',
  'skills',
  'commands',
  'jobs',
  'attachments',
  'spill',
  'storage',
  'credentials',
  'mcp',
  'schedule',
  'sessionProjection',
  'sessionQuery',
  'workingDirectory',
  'shellEnv',
  'sandbox',
  'approval',
  'permissions',
  'tokenMeter',
  'compaction',
  'otel',
  'userQuestions',
  'goals',
  'agentInstructions',
  'messageFeedback',
  'sessionTitle',
])

/**
 * Shell / boot / kernel-substrate packages whose modification cannot be
 * satisfied by in-process plugin hot-swap and requires a shell reboot (exit 233
 * + Bot-style conversation continuation fallback).
 */
export const SHELL_REBOOT_PACKAGES = new Map([
  ['@deepseek-ai/dsh-app-boot', 'Host boot sequence and root Context initialization require shell restart'],
  ['@deepseek-ai/dsh-hmr', 'Hot-module reload coordinator owns loader lifecycle watches and requires shell restart'],
  ['@deepseek-ai/dsh-typert-loader', 'Typert schema/module loader owns dynamic type registration across the process'],
  ['@deepseek-ai/dsh-launch-environment', 'Process launch environment & argv/env bootstrap cannot be re-evaluated in-place'],
  ['@deepseek-ai/cordis', 'Cordis kernel runtime itself (Context/Fiber/Registry) requires full process restart'],
  ['@deepseek-ai/cordis-loader', 'Cordis YAML/patch loader runtime requires full process restart'],
  ['@deepseek-ai/dsh-host-webserver', 'HTTP/TLS listener binding owns the root server socket and requires shell restart'],
  ['@deepseek-ai/dsh-web-app', 'Web app startup/static shell glue owns process lifecycle and HTTP fallback seat'],
  ['@deepseek-ai/dsh-client-modules', 'Dual-face module bootstrapper builds window.__DSH_BOOT__ and root module table'],
  ['@deepseek-ai/dsh-cli', 'CLI launcher entrypoint (apps/cli) runs outside hot-swappable plugin scope'],
  ['@deepseek-ai/dsh-profile-runtime', 'Profile package resolution & loader bootstrap requires shell restart'],
])

/**
 * Determine if a package requires shell-level reboot based on package name or
 * workspace-relative directory (`apps/cli`, `vendor/*`, `packages/boot/*`).
 */
export function resolveShellRebootReason(packageName, relDir = '') {
  if (SHELL_REBOOT_PACKAGES.has(packageName)) {
    return {
      reason: SHELL_REBOOT_PACKAGES.get(packageName),
      rule: 'explicit-package',
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
    }
  }
  const normalized = String(relDir || '').replace(/\\/g, '/')
  if (normalized === 'apps/cli' || normalized.startsWith('apps/cli/')) {
    return {
      reason: 'CLI launcher under apps/cli runs as the outer host shell process',
      rule: 'path:apps/cli',
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
    }
  }
  if (normalized === 'vendor' || normalized.startsWith('vendor/')) {
    return {
      reason: 'Vendored kernel substrate under vendor/* is loaded before plugin isolation',
      rule: 'path:vendor/*',
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
    }
  }
  if (normalized.startsWith('packages/boot/')) {
    return {
      reason: 'Bootstrap package under packages/boot/* executes prior to plugin hot-swap boundary',
      rule: 'path:packages/boot/*',
      evidenceSource: EVIDENCE_SOURCES.HEURISTIC_POLICY,
    }
  }
  return null
}

/**
 * Cordis private penetration taxonomy.
 * - `blocker`: directly reaches into Cordis internal dispatch/service/plugin hooks,
 *   Context.filter symbol, or reflect.store — blocks clean Factor/Slot isolation.
 * - `warn`: relies on Fiber/Loader/Registry internals that need explicit adapter seams.
 * - `idiom`: known Cordis lifecycle idioms (`settings.configure(..., ctx.fiber)`,
 *   `fiber.assertActive()`) that are mechanical to migrate once slot APIs land.
 */
export const PENETRATION_RULES = Object.freeze({
  'internal/dispatch': {
    severity: 'blocker',
    description: 'Hooks Cordis internal/dispatch event bus directly',
  },
  'internal/service': {
    severity: 'blocker',
    description: 'Hooks Cordis internal/service lifecycle mutation directly',
  },
  'internal/plugin': {
    severity: 'blocker',
    description: 'Hooks Cordis internal/plugin lifecycle directly',
  },
  'ctx.reflect.store': {
    severity: 'blocker',
    description: 'Reads or mutates Cordis internal reflect.store map directly',
  },
  'Context.filter': {
    severity: 'blocker',
    description: 'Intercepts or overrides Cordis Context.filter symbol',
  },
  'fiber.entry': {
    severity: 'warn',
    description: 'Accesses Cordis Fiber entry metadata directly',
  },
  'fiber.inertia': {
    severity: 'warn',
    description: 'Relies on Cordis Fiber inertia scheduling internals',
  },
  'ctx.loader.entries()': {
    severity: 'warn',
    description: 'Enumerates raw Cordis Loader entry table directly',
  },
  'ctx.registry': {
    severity: 'warn',
    description: 'Inspects or manipulates Cordis Context registry directly',
  },
  'settings.configure(fiber)': {
    severity: 'idiom',
    description: 'Passes ctx.fiber explicitly to settings.configure(...)',
  },
  'fiber.assertActive()': {
    severity: 'idiom',
    description: 'Guards async continuations with Cordis fiber.assertActive()',
  },
})

/**
 * Static categories for potentially drain-blocking handles.
 */
export const BLOCKING_HANDLE_KINDS = Object.freeze({
  NETWORK_STREAM: 'network-stream',
  MANAGED_SUBPROCESS: 'managed-subprocess',
  PTY_TERMINAL: 'pty-terminal',
  FS_WATCHER: 'fs-watcher',
  TIMER_BACKGROUND: 'timer-background',
  PERSISTENT_CONNECTION: 'persistent-connection',
})

/**
 * Built-in Cordis / Host ambient services that are provided by the kernel or
 * launcher outside ordinary plugin `extends Service` declarations.
 */
export const AMBIENT_KERNEL_SERVICES = Object.freeze({
  loader: '@deepseek-ai/cordis-loader',
  root: '@deepseek-ai/cordis',
  logger: '@deepseek-ai/cordis',
  profileContext: '@deepseek-ai/dsh-app-boot',
  cmdlineArgs: '@deepseek-ai/dsh-app-boot',
  launchEnvironment: '@deepseek-ai/dsh-launch-environment',
})
