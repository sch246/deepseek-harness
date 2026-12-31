import { defineProperty } from '@deepseek-ai/cosmokit'
import { Context } from './context.ts'
import {
  FactorTransitionPlanner,
  type ApplyTransitionOptions,
  type ApplyTransitionResult,
  type PendingChangeEvent,
  type PendingChangeRecord,
  type RecordPendingChangeInput,
  type TransitionPlan,
  type TransitionPlanRequest,
} from './factor-plan.ts'
import type { Fiber, FiberState } from './fiber.ts'
import {
  GenerationSlotRegistry,
  type GenerationSlot,
  type GenerationSlotOptions,
  type GenerationSlotSnapshot,
} from './generation-slot.ts'
import {
  SlotRegistry,
  type SlotCutoverEvent,
  type SlotRetiredEvent,
} from './slot.ts'
import { symbols } from './utils.ts'

/** Read-only node in the runtime context/fiber topology snapshot. */
export interface RuntimeContextNode {
  /** Unwrapped runtime context at this position in the prototype chain. */
  readonly context: Context
  /** Fiber directly owned by `context`, if any. */
  readonly fiber: Fiber | undefined
  /** True when `context` is the root context of `fiber` (after unwrapping shadows). */
  readonly ownsFiber: boolean
  /** Child contexts ordered deterministically by owned fiber uid. */
  readonly children: readonly RuntimeContextNode[]
}

/** Bounded snapshot of reachable runtime contexts rooted at `ctx.root`. */
export interface RuntimeTreeInspection {
  readonly root: RuntimeContextNode
  readonly truncated: boolean
}

/** Observed provider entry for a service missing from a consumer context. */
export interface MissingServiceProviderInfo {
  /** Owning loader entry id when the provider belongs to a loader entry. */
  readonly entryId: string | undefined
  /** Current lifecycle state of the providing fiber. */
  readonly state: FiberState
  /** Whether the provider is registered in the consumer's isolation scope. */
  readonly visibility: 'same-scope' | 'other-scope'
}

/** Options controlling {@link ScopedServicesFacade.listProvided}. */
export interface ListProvidedOptions {
  /** When true, only return service names published into the root isolation realm. */
  readonly rootOnly?: boolean
}

/** Read-only view of services provided within a context or fiber subtree. */
export interface ScopedServicesFacade {
  /**
   * List service names published by `scopeRoot` or any descendant fiber in its subtree.
   * @param scopeRoot - Root context or fiber of the subtree to inspect.
   * @param options - Optional filter (e.g. `rootOnly` to detect root-realm leaks).
   * @returns Sorted unique service names.
   */
  listProvided(scopeRoot: Context | Fiber, options?: ListProvidedOptions): string[]
  /**
   * Read a service implementation owned by `scopeRoot` or any descendant fiber,
   * including services published inside isolated realms.
   * @param scopeRoot - Root context or fiber of the subtree to inspect.
   * @param name - Service name to look up.
   * @returns The service implementation value, or undefined when absent.
   */
  getForScope<K extends string & keyof Context>(scopeRoot: Context | Fiber, name: K): Context[K] | undefined
  getForScope(scopeRoot: Context | Fiber, name: string): unknown
}

function toFiber(target: Context | Fiber): Fiber {
  return Context.is(target) ? target.fiber : target
}

function withinFiber(fiber: Fiber, root: Fiber): boolean {
  let current = fiber
  while (true) {
    if (current === root) return true
    const parent = current.parent.fiber
    if (parent === current) return false
    current = parent
  }
}

function unwrapContext(value: unknown): unknown {
  let current = value
  while (typeof current === 'object' && current !== null && Object.hasOwn(current, symbols.shadow)) {
    current = Object.getPrototypeOf(current)
  }
  return current
}

function ownValue(value: object, key: PropertyKey): unknown {
  return Reflect.getOwnPropertyDescriptor(value, key)?.value
}

interface MutableRuntimeContextNode {
  readonly context: Context
  readonly fiber: Fiber | undefined
  readonly ownsFiber: boolean
  readonly children: MutableRuntimeContextNode[]
}

/** Draining lifecycle event payload emitted when a generation yields leadership to a successor. */
export interface KernelDrainingEvent {
  readonly generationId: string | null
  readonly pid: number
  readonly reason: string
  readonly drainedAt: string
}

const PROCESS_DRAINING_SYMBOL = Symbol.for('dsh.kernel.draining')

/**
 * Public read-only diagnostic, observation, and scoped-service facade over the
 * kernel runtime. Centralizes reflection, registry, and lifecycle topology
 * queries behind a narrow contract portable to Factor-based kernels.
 */
export class KernelFacade {
  readonly scopedServices: ScopedServicesFacade
  /** Generational Activation Slot registry for `operation-captured` services. */
  readonly slots: SlotRegistry
  /** Thin in-process micro-generation slot registry for stable-shell plugins. */
  readonly generations: GenerationSlotRegistry
  private readonly _planner: FactorTransitionPlanner
  private _draining = false
  private _drainedAt: string | null = null
  private _drainReason: string | null = null
  private readonly _drainListeners = new Set<(event: KernelDrainingEvent) => void>()

  constructor(private readonly ctx: Context) {
    defineProperty(this, symbols.tracker, {
      associate: 'kernel',
      property: 'ctx',
      noShadow: true,
    })

    this.slots = new SlotRegistry(ctx.root)
    this.generations = new GenerationSlotRegistry()
    this._planner = new FactorTransitionPlanner(ctx.root, this.slots)

    const facade = this
    this.scopedServices = {
      listProvided(scopeRoot: Context | Fiber, options?: ListProvidedOptions): string[] {
        const rootFiber = toFiber(scopeRoot)
        const store = facade.ctx.reflect.store
        const rootIsolate = facade.ctx.root[symbols.isolate]
        const rootOnly = options?.rootOnly === true
        const names = new Set<string>()
        for (const key of Object.getOwnPropertySymbols(store)) {
          const impl = store[key]
          if (impl === undefined) continue
          if (!withinFiber(impl.ctx.fiber, rootFiber)) continue
          if (rootOnly && rootIsolate[impl.name] !== key) continue
          names.add(impl.name)
        }
        return [...names].sort((left, right) => left.localeCompare(right))
      },
      getForScope(scopeRoot: Context | Fiber, name: string): any {
        const rootFiber = toFiber(scopeRoot)
        const store = facade.ctx.reflect.store
        for (const key of Object.getOwnPropertySymbols(store)) {
          const impl = store[key]
          if (impl === undefined) continue
          if (impl.name !== name) continue
          if (withinFiber(impl.ctx.fiber, rootFiber)) return impl.value
        }
        return undefined
      },
    }
  }

  /**
   * Capture a read-only snapshot of the reachable Context/Fiber tree rooted at `ctx.root`.
   * @returns The root node and whether prototype-chain traversal hit its depth limit.
   */
  inspectRuntimeTree(): RuntimeTreeInspection {
    const root = this.ctx.root
    const contexts = new Map<Context, MutableRuntimeContextNode>()
    let truncated = false

    const describeContext = (value: Context): MutableRuntimeContextNode => {
      const fiber = ownValue(value, 'fiber') as Fiber | undefined
      return {
        context: value,
        fiber,
        ownsFiber: fiber !== undefined && unwrapContext(fiber.ctx) === value,
        children: [],
      }
    }

    const ensure = (candidate: unknown, depth = 0): MutableRuntimeContextNode | undefined => {
      if (depth > 100) {
        truncated = true
        return undefined
      }
      const value = unwrapContext(candidate)
      if (!Context.is(value)) return undefined
      const existing = contexts.get(value)
      if (existing !== undefined) return existing
      if (value === root) {
        const info = describeContext(value)
        contexts.set(value, info)
        return info
      }
      const prototype = unwrapContext(Object.getPrototypeOf(value) as unknown)
      const parent = ensure(prototype, depth + 1)
      if (parent === undefined) return undefined
      const info = describeContext(value)
      contexts.set(value, info)
      parent.children.push(info)
      return info
    }

    const rootInfo = ensure(root)!
    for (const runtime of root.registry.values()) {
      for (const fiber of runtime.fibers) {
        if (fiber.uid === null) continue
        ensure(fiber.parent)
        ensure(fiber.ctx)
      }
    }
    for (const key of Reflect.ownKeys(root.events._hooks)) {
      for (const hook of root.events._hooks[key] ?? []) ensure(hook.ctx)
    }
    const order = (info: MutableRuntimeContextNode): number => info.fiber?.uid ?? Number.MAX_SAFE_INTEGER
    for (const info of contexts.values()) {
      info.children.sort((left, right) => order(left) - order(right))
    }
    return { root: rootInfo, truncated }
  }

  /**
   * Subscribe to plugin topology or fiber status mutations across the runtime.
   * The subscription is automatically cleaned up when the calling context disposes.
   * @param listener - Callback invoked on topology or status transitions.
   * @returns Disposer unregistering the listeners.
   */
  onTopologyChange(listener: () => void): () => void {
    const disposers = [
      this.ctx.on('internal/plugin', () => { listener() }, { global: true }),
      this.ctx.on('internal/status', () => { listener() }, { global: true }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }

  /**
   * Inspect registered providers for a service currently missing from `consumer`.
   * @param consumer - Consumer context or fiber missing `service`.
   * @param service - Missing service name.
   * @returns Observed provider entries and whether each matches the consumer's isolation scope.
   */
  diagnoseMissingService(consumer: Context | Fiber, service: string): MissingServiceProviderInfo[] {
    const consumerCtx = Context.is(consumer) ? consumer : consumer.ctx
    const scope = consumerCtx[symbols.isolate][service]
    const store = this.ctx.reflect.store
    const providers: MissingServiceProviderInfo[] = []
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (impl?.name !== service) continue
      const entry = (impl.ctx.fiber as { entry?: { id: string } }).entry
      providers.push({
        entryId: entry?.id,
        state: impl.ctx.fiber.state,
        visibility: key === scope ? 'same-scope' : 'other-scope',
      })
    }
    return providers
  }

  /**
   * Compute a byte-deterministic, order-independent Factor {@link TransitionPlan}
   * against the live runtime topology and Activation Slot registry.
   */
  planTransition(request: TransitionPlanRequest): TransitionPlan {
    return this._planner.planTransition(request)
  }

  /**
   * Record a perceived change into the pending ledger without executing any
   * reload or restart, recomputing the aggregate {@link TransitionPlan}.
   */
  recordPendingChange(input: RecordPendingChangeInput): PendingChangeEvent {
    return this._planner.recordPendingChange(input)
  }

  /** Read-only list of perceived-but-not-yet-applied pending changes. */
  get pendingChanges(): readonly PendingChangeRecord[] {
    return this._planner.getPendingChanges()
  }

  /** Return all currently pending changes sorted canonically by target. */
  getPendingChanges(): readonly PendingChangeRecord[] {
    return this._planner.getPendingChanges()
  }

  /** Return the latest aggregate {@link TransitionPlan} derived from pending changes. */
  getPendingPlan(): TransitionPlan | undefined {
    return this._planner.getPendingPlan()
  }

  /** Return a previously computed {@link TransitionPlan} by its `planId`, if known. */
  getPlan(planId: string): TransitionPlan | undefined {
    return this._planner.getPlan(planId)
  }

  /** Return dynamic shell-core target rules currently registered in the pending ledger. */
  getPendingShellCoreTargets(): readonly string[] {
    return this._planner.getPendingShellCoreTargets()
  }

  /** Compute an order-independent {@link TransitionPlan} for a selected subset of pending changes. */
  planPendingSubset(selectedChangeIds: readonly string[]): TransitionPlan {
    return this._planner.planPendingSubset(selectedChangeIds)
  }

  /** Clear all pending changes from the ledger. */
  clearPendingChanges(): void {
    this._planner.clearPendingChanges()
  }

  /** Subscribe to pending-change ledger updates. */
  onPendingChange(listener: (event: PendingChangeEvent) => void): () => void {
    return this._planner.onPendingChange(listener)
  }

  /** Subscribe to Activation Slot cutover events. */
  onSlotCutover(listener: (event: SlotCutoverEvent) => void): () => void {
    return this.slots.onSlotCutover(listener)
  }

  /** Subscribe to Activation Slot generation retirement events. */
  onSlotRetired(listener: (event: SlotRetiredEvent) => void): () => void {
    return this.slots.onSlotRetired(listener)
  }

  /** Register a default executor (e.g. HMR) used by `applyTransition` when no explicit executor is passed. */
  setTransitionExecutor(executor: ((plan: TransitionPlan) => Promise<void> | void) | undefined): void {
    this._planner.setDefaultExecutor(executor)
  }

  /**
   * Execute an explicitly confirmed {@link TransitionPlan} by its `planId`.
   */
  applyTransition(planId: string, options?: ApplyTransitionOptions): Promise<ApplyTransitionResult> {
    return this._planner.applyTransition(planId, options)
  }

  /** Identifier of this host generation when running under a dual-generation gateway. */
  get generationId(): string | null {
    const raw = process.env.DSH_GENERATION_ID
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
  }

  /** Whether this host generation has entered draining mode after yielding leadership. */
  get isDraining(): boolean {
    return this._draining
  }

  /** ISO timestamp of when draining began, or `null` if still active. */
  get drainedAt(): string | null {
    return this._drainedAt
  }

  /** Reason recorded when entering draining mode, or `null` if still active. */
  get drainReason(): string | null {
    return this._drainReason
  }

  /**
   * Transition this host generation into `draining` mode (idempotent).
   * Sets the process-wide draining write barrier for non-session global JSON
   * storage and notifies background single-active services (HMR, Schedule, etc.)
   * to suspend new background work while existing connections and active
   * session writes finish naturally.
   */
  enterDraining(reason = 'gateway-rollout'): KernelDrainingEvent {
    if (!this._draining) {
      this._draining = true
      this._drainedAt = new Date().toISOString()
      this._drainReason = reason
      ;(globalThis as Record<PropertyKey, unknown>)[PROCESS_DRAINING_SYMBOL] = true
      const event: KernelDrainingEvent = {
        generationId: this.generationId,
        pid: process.pid,
        reason,
        drainedAt: this._drainedAt,
      }
      for (const listener of [...this._drainListeners]) {
        try {
          listener(event)
        } catch {
          // Listeners must not block draining barrier activation.
        }
      }
      return event
    }
    return {
      generationId: this.generationId,
      pid: process.pid,
      reason: this._drainReason ?? reason,
      drainedAt: this._drainedAt!,
    }
  }

  /**
   * Subscribe to the draining transition. If already draining, invokes the
   * listener asynchronously on the next microtask.
   */
  onDraining(listener: (event: KernelDrainingEvent) => void): () => void {
    this._drainListeners.add(listener)
    if (this._draining && this._drainedAt) {
      const event: KernelDrainingEvent = {
        generationId: this.generationId,
        pid: process.pid,
        reason: this._drainReason ?? 'gateway-rollout',
        drainedAt: this._drainedAt,
      }
      queueMicrotask(() => {
        if (this._drainListeners.has(listener)) {
          try { listener(event) } catch { /* ignore */ }
        }
      })
    }
    return () => {
      this._drainListeners.delete(listener)
    }
  }
}
