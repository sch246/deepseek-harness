/** Core context type and root context implementation. */
export * from './context.ts'
/** Event bus, dispatch modes, and event augmentation types. */
export * from './events.ts'
/** Order-independent Factor transition planner, pending-change ledger, and 233 continuation checkpoints. */
export * from './factor-plan.ts'
/** Plugin fiber lifecycle, effects, and config validation helpers. */
export * from './fiber.ts'
/** Thin in-process micro-generation slots for stable-shell plugins. */
export * from './generation-slot.ts'
/** Public read-only diagnostic, topology observation, and scoped-service facade. */
export * from './kernel.ts'
/** Logger facade, logger service, message, exporter, and formatting types. */
export * from './logger.ts'
/** Plugin registry, dependency injection, and plugin entrypoint types. */
export * from './registry.ts'
/** Base service class and service lifecycle symbols. */
export * from './service.ts'
/** Generational Activation Slots (`operation-captured` cutover gates). */
export * from './slot.ts'
/** Shared internal helpers used by context, services, and plugin fibers. */
export * from './utils.ts'
/** Readonly references returned by volatile config schemas. */
export type { Volatile, VolatileSnapshot } from '@deepseek-ai/cosmokit'
