import { defineProperty } from '@deepseek-ai/cosmokit'
import type { Context } from './context.ts'
import { FiberState, type Fiber } from './fiber.ts'
import type { Impl } from './reflect.ts'
import { isObject, symbols, withProps } from './utils.ts'

/** Binding granularity controlling how provider replacements affect consumers. */
export type BindingGranularity = 'operation-captured' | 'generation-captured'

/** Lifecycle state of a single provider generation inside an ActivationSlot. */
export type SlotGenerationState = 'active' | 'draining' | 'retired'

/** Initial piloted services that use operation-captured Activation Slots by default. */
export const DEFAULT_OPERATION_CAPTURED_SERVICES = [
  'tools',
  'llm',
  'fs',
  'subprocess',
  'systemPrompt',
  'workingDirectory',
  'commands',
  'skills',
] as const

/** Read-only snapshot of one generation within an ActivationSlot. */
export interface SlotGenerationSnapshot {
  readonly generationId: number
  readonly state: SlotGenerationState
  readonly inFlightOps: number
  readonly activatedAt: number
  readonly retiredAt: number | undefined
  readonly providerName: string | undefined
}

/** Read-only snapshot of an ActivationSlot. */
export interface SlotSnapshot {
  readonly name: string
  readonly granularity: BindingGranularity
  readonly activeGenerationId: number | undefined
  readonly inCutoverHold: boolean
  readonly consumerCount: number
  readonly protectedConsumers: readonly string[]
  readonly generations: readonly SlotGenerationSnapshot[]
}

/** Event emitted when an ActivationSlot cuts over to a new provider generation. */
export interface SlotCutoverEvent {
  readonly service: string
  readonly previousGenerationId: number | undefined
  readonly nextGenerationId: number
  readonly inFlightOpsOnPrevious: number
  readonly protectedConsumers: readonly string[]
  readonly reason: 'provider-replace' | 'reflect-set' | 'initial-activate'
  readonly timestamp: number
}

/** Event emitted when a draining generation finishes all in-flight operations and retires. */
export interface SlotRetiredEvent {
  readonly service: string
  readonly generationId: number
  readonly retiredAt: number
}

/** Result returned by {@link SlotRegistry.runAtomicCutover}. */
export interface AtomicCutoverResult<T> {
  readonly result: T
  readonly cutovers: readonly SlotCutoverEvent[]
  readonly protectedConsumers: readonly string[]
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function getLogicalFiberId(fiber: Fiber): string {
  const entry = (fiber as { entry?: { id?: string; options?: { name?: string } } }).entry
  if (entry?.id) return entry.id
  if (entry?.options?.name) return entry.options.name
  if (fiber.runtime?.name) return fiber.runtime.name
  return fiber.name
}

/**
 * One concrete provider generation tracked inside an {@link ActivationSlot}.
 */
export class SlotGeneration<T = any> {
  public state: SlotGenerationState = 'active'
  public inFlightOps = 0
  public readonly activatedAt: number = Date.now()
  public retiredAt: number | undefined = undefined
  private readonly _retiredCallbacks = new Set<(snapshot: SlotGenerationSnapshot) => void>()

  constructor(
    public readonly generationId: number,
    public readonly instance: T,
    public readonly impl: Impl | undefined,
    public readonly providerFiber: Fiber | undefined,
  ) {}

  /** Register a callback invoked once this generation reaches `'retired'`. */
  onRetired(callback: (snapshot: SlotGenerationSnapshot) => void): () => void {
    if (this.state === 'retired') {
      callback(this.snapshot())
      return () => {}
    }
    this._retiredCallbacks.add(callback)
    return () => {
      this._retiredCallbacks.delete(callback)
    }
  }

  /** Produce an immutable snapshot of this generation's state. */
  snapshot(): SlotGenerationSnapshot {
    return {
      generationId: this.generationId,
      state: this.state,
      inFlightOps: this.inFlightOps,
      activatedAt: this.activatedAt,
      retiredAt: this.retiredAt,
      providerName: this.providerFiber ? getLogicalFiberId(this.providerFiber) : undefined,
    }
  }

  /** @internal Transition to `'retired'` and notify registered callbacks. */
  _markRetired(): void {
    if (this.state === 'retired') return
    this.state = 'retired'
    this.retiredAt = Date.now()
    const snap = this.snapshot()
    const callbacks = [...this._retiredCallbacks]
    this._retiredCallbacks.clear()
    for (const cb of callbacks) {
      cb(snap)
    }
  }
}

/**
 * Stable proxy and generational cutover gate for an `operation-captured` service.
 *
 * Consumers bind to `slotImpl` (whose `uid` never changes across provider
 * replacements) and invoke methods through `proxy`. Each call atomically
 * captures the currently active generation, keeping in-flight sync, Promise,
 * and AsyncIterable operations pinned to that generation until completion while
 * routing new calls immediately to the successor generation.
 */
export class ActivationSlot<T = any> {
  public readonly slotImpl: Impl
  public readonly proxy: T

  private _generationSeq = 0
  private _activeGeneration: SlotGeneration<T> | undefined
  private _holdGeneration: SlotGeneration<T> | undefined
  private _inCutoverHold = false
  private readonly _generations: SlotGeneration<T>[] = []
  private readonly _methodCache = new Map<PropertyKey, Function>()

  constructor(
    public readonly name: string,
    public readonly isolate: symbol,
    slotUid: number,
    private readonly rootCtx: Context,
    private readonly registry: SlotRegistry,
    callable: boolean,
  ) {
    const slot = this
    const proxyTarget: any = callable ? function () {} : {}

    this.proxy = new Proxy(proxyTarget, {
      get(_target, prop, receiver) {
        if (prop === symbols.slot) return slot
        const gen = slot.resolveCurrentGeneration()
        if (!gen) {
          if (prop === Symbol.toStringTag) return `ActivationSlot(${name})`
          if (prop === Symbol.for('nodejs.util.inspect.custom')) {
            return () => `ActivationSlot<${name}:offline>`
          }
          if (prop === symbols.tracker) return undefined
          return undefined
        }
        const instance: any = gen.instance
        if (prop === symbols.tracker) return instance?.[symbols.tracker]
        if (prop === symbols.original) return instance
        if (prop === 'constructor') return instance?.constructor
        const value = Reflect.get(instance, prop, instance)
        if (typeof value === 'function') {
          return slot._getWrappedMethod(prop)
        }
        return value
      },

      set(_target, prop, value) {
        const gen = slot.resolveCurrentGeneration()
        if (!gen) return false
        return Reflect.set(gen.instance as any, prop, value, gen.instance)
      },

      has(_target, prop) {
        if (prop === symbols.slot) return true
        const gen = slot.resolveCurrentGeneration()
        if (!gen) return false
        return prop in (gen.instance as any)
      },

      ownKeys() {
        const gen = slot.resolveCurrentGeneration()
        if (!gen || !isObject(gen.instance)) return []
        return Reflect.ownKeys(gen.instance as any)
      },

      getOwnPropertyDescriptor(_target, prop) {
        const gen = slot.resolveCurrentGeneration()
        if (!gen || !isObject(gen.instance)) return undefined
        const instance: any = gen.instance
        const trackerProp = instance[symbols.tracker]?.property
        // Expose tracker property (e.g. `ctx`) so Cordis's `createShadow` can read it.
        if (trackerProp !== undefined && prop === trackerProp) {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: instance[prop],
          }
        }
        // Only expose own enumerable data descriptors, wrapping functions so
        // `createTraceable` never bypasses operation capture.
        const desc = Reflect.getOwnPropertyDescriptor(instance, prop)
        if (!desc) return undefined
        if ('value' in desc && typeof desc.value === 'function') {
          return {
            configurable: true,
            enumerable: desc.enumerable ?? true,
            writable: true,
            value: slot._getWrappedMethod(prop),
          }
        }
        if ('value' in desc) {
          return {
            configurable: true,
            enumerable: desc.enumerable ?? true,
            writable: true,
            value: desc.value,
          }
        }
        return undefined
      },

      apply(_target, thisArg, args) {
        return slot._invokeCaptured(undefined, thisArg, args)
      },
    }) as T

    this.slotImpl = {
      uid: slotUid,
      name,
      ctx: rootCtx,
      dependents: new Set(),
      value: this.proxy,
      isolate,
      check: () => this.isAvailable(),
    }
  }

  /** Currently active generation, or `undefined` when offline/between cutovers. */
  get activeGeneration(): SlotGeneration<T> | undefined {
    return this._activeGeneration
  }

  /** Current active generation id, or `undefined` if offline. */
  get activeGenerationId(): number | undefined {
    return this._activeGeneration?.generationId
  }

  /** True while the slot is protected by an active atomic cutover hold. */
  get inCutoverHold(): boolean {
    return this._inCutoverHold
  }

  /** All known generations (oldest to newest). */
  get generations(): readonly SlotGeneration<T>[] {
    return this._generations
  }

  /** Look up a generation by its per-slot generationId. */
  getGeneration(generationId: number): SlotGeneration<T> | undefined {
    return this._generations.find(gen => gen.generationId === generationId)
  }

  /** Logical names of live consumer fibers currently bound to this slot, sorted canonically. */
  getProtectedConsumers(): string[] {
    const consumers = new Set<string>()
    for (const fiber of this.slotImpl.dependents) {
      if (fiber.uid === null) continue
      consumers.add(getLogicalFiberId(fiber))
    }
    return [...consumers].sort(compareText)
  }

  /**
   * Whether the slot can currently serve dependents.
   *
   * Returns `true` when an active generation's provider fiber is ACTIVE and
   * passes its optional `check` predicate, OR while held open during an atomic
   * cutover transaction.
   */
  isAvailable(): boolean {
    if (this._activeGeneration) {
      const impl = this._activeGeneration.impl
      if (impl) {
        if (impl.ctx.fiber.state !== FiberState.ACTIVE) return this._inCutoverHold
        if (impl.check) {
          try {
            if (!impl.check.call(this._activeGeneration.instance)) return false
          } catch (error) {
            impl.ctx.logger.error(error)
            return false
          }
        }
      }
      return true
    }
    return this._inCutoverHold && this._holdGeneration !== undefined
  }

  /** Resolve the generation that should serve reads/calls right now. */
  resolveCurrentGeneration(): SlotGeneration<T> | undefined {
    return this._activeGeneration ?? (this._inCutoverHold ? this._holdGeneration : undefined)
  }

  /** Begin an atomic cutover hold on this slot if it currently has an active generation. */
  beginCutoverHold(): void {
    if (!this._activeGeneration) return
    this._inCutoverHold = true
    this._holdGeneration = this._activeGeneration
  }

  /**
   * Release the atomic cutover hold.
   * @returns `true` if the slot ended up offline without a successor (caller must notify dependents).
   */
  endCutoverHold(): boolean {
    if (!this._inCutoverHold) return false
    this._inCutoverHold = false
    const held = this._holdGeneration
    this._holdGeneration = undefined
    if (held && held !== this._activeGeneration) {
      this._tryRetire(held)
    }
    return this._activeGeneration === undefined
  }

  /** Activate a new generation from a provider `Impl` or `reflect.set` update. */
  activate(
    instance: T,
    impl: Impl | undefined,
    reason: SlotCutoverEvent['reason'],
  ): SlotGeneration<T> {
    const previous = this._activeGeneration ?? this._holdGeneration
    // Idempotent guard: same active impl & same instance should not bump generation.
    if (
      this._activeGeneration
      && this._activeGeneration.impl === impl
      && this._activeGeneration.instance === instance
      && reason !== 'reflect-set'
    ) {
      this._inCutoverHold = false
      this._holdGeneration = undefined
      return this._activeGeneration
    }

    const nextGen = new SlotGeneration<T>(
      ++this._generationSeq,
      instance,
      impl,
      impl?.ctx.fiber,
    )
    this._generations.push(nextGen)
    this._activeGeneration = nextGen
    this._inCutoverHold = false
    this._holdGeneration = undefined

    let inFlightOnPrevious = 0
    if (previous && previous !== nextGen) {
      inFlightOnPrevious = previous.inFlightOps
      if (previous.state === 'active') {
        previous.state = 'draining'
      }
      this._tryRetire(previous)
    }

    const event: SlotCutoverEvent = {
      service: this.name,
      previousGenerationId: previous?.generationId,
      nextGenerationId: nextGen.generationId,
      inFlightOpsOnPrevious: inFlightOnPrevious,
      protectedConsumers: this.getProtectedConsumers(),
      reason: previous ? (reason === 'initial-activate' ? 'provider-replace' : reason) : 'initial-activate',
      timestamp: Date.now(),
    }
    this.registry._emitCutover(event)
    return nextGen
  }

  /** Handle provider deactivation (unload or dispose). */
  deactivate(impl: Impl): void {
    const current = this._activeGeneration
    if (!current || current.impl !== impl) return

    this._activeGeneration = undefined
    if (current.state === 'active') {
      current.state = 'draining'
    }

    if (this.registry.isInAtomicCutover) {
      this._inCutoverHold = true
      this._holdGeneration = current
    } else {
      this._inCutoverHold = false
      this._holdGeneration = undefined
      this._tryRetire(current)
    }
  }

  /** Produce a read-only snapshot of this slot. */
  snapshot(): SlotSnapshot {
    return {
      name: this.name,
      granularity: 'operation-captured',
      activeGenerationId: this._activeGeneration?.generationId,
      inCutoverHold: this._inCutoverHold,
      consumerCount: this.slotImpl.dependents.size,
      protectedConsumers: this.getProtectedConsumers(),
      generations: this._generations.map(gen => gen.snapshot()),
    }
  }

  private _getWrappedMethod(prop: PropertyKey): Function {
    let wrapped = this._methodCache.get(prop)
    if (!wrapped) {
      const slot = this
      wrapped = function (this: any, ...args: any[]) {
        return slot._invokeCaptured(prop, this, args)
      }
      this._methodCache.set(prop, wrapped)
    }
    return wrapped
  }

  private _invokeCaptured(prop: PropertyKey | undefined, thisArg: any, args: any[]): any {
    const gen = this.resolveCurrentGeneration()
    if (!gen) {
      throw new Error(`activation slot "${this.name}" has no active generation`)
    }
    const instance: any = gen.instance
    const fn = prop === undefined ? instance : Reflect.get(instance, prop, instance)
    if (typeof fn !== 'function') {
      throw new TypeError(
        `property ${JSON.stringify(String(prop))} on activation slot "${this.name}" is not callable`,
      )
    }

    // Pin `this` to the captured generation's instance so in-flight work never
    // reads a successor generation's fields. Preserve Cordis traceable `ctx`
    // shadow when `thisArg` came from `createShadowMethod`.
    let callThis: any = instance
    if (isObject(thisArg) && thisArg !== this.proxy && thisArg !== instance) {
      const trackerProp = instance?.[symbols.tracker]?.property
      if (trackerProp && trackerProp in thisArg && thisArg[trackerProp] !== instance[trackerProp]) {
        callThis = withProps(instance, { [trackerProp]: thisArg[trackerProp] })
      }
    }

    gen.inFlightOps++
    let released = false
    const release = () => {
      if (released) return
      released = true
      this._releaseOperation(gen)
    }

    let result: any
    try {
      result = Reflect.apply(fn, callThis, args)
    } catch (error) {
      release()
      throw error
    }

    if (typeof result === 'function') {
      if (typeof (result as PromiseLike<any>).then === 'function') {
        // Callable thenables (e.g. Cordis `ctx.effect()` AsyncDisposable) must
        // keep their exact function identity, WeakMap keys, and symbol metadata
        // instead of being replaced with a plain Promise.
        Promise.resolve(result).then(release, release)
      } else {
        release()
      }
      return result
    }

    if (typeof result === 'object' && result !== null) {
      if (typeof (result as PromiseLike<any>).then === 'function') {
        return (result as PromiseLike<any>).then(
          (value) => {
            release()
            return value
          },
          (error) => {
            release()
            throw error
          },
        )
      }

      if (typeof (result as AsyncIterable<any>)[Symbol.asyncIterator] === 'function') {
        return this._wrapAsyncIterable(result as AsyncIterable<any>, release)
      }
    }

    release()
    return result
  }

  private _wrapAsyncIterable<U>(iterable: AsyncIterable<U>, release: () => void): AsyncIterable<U> {
    return new Proxy(iterable as any, {
      get(target, prop, receiver) {
        if (prop === Symbol.asyncIterator) {
          return () => {
            let iterator: AsyncIterator<U>
            try {
              iterator = target[Symbol.asyncIterator]()
            } catch (error) {
              release()
              throw error
            }
            return {
              next: (...args: [] | [undefined]) => {
                try {
                  return Promise.resolve(iterator.next(...args)).then(
                    (res) => {
                      if (res.done) release()
                      return res
                    },
                    (error) => {
                      release()
                      throw error
                    },
                  )
                } catch (error) {
                  release()
                  throw error
                }
              },
              return: (value?: any) => {
                if (!iterator.return) {
                  release()
                  return Promise.resolve({ done: true as const, value })
                }
                try {
                  return Promise.resolve(iterator.return(value)).finally(release)
                } catch (error) {
                  release()
                  throw error
                }
              },
              throw: (error?: any) => {
                if (!iterator.throw) {
                  release()
                  return Promise.reject(error)
                }
                try {
                  return Promise.resolve(iterator.throw(error)).finally(release)
                } catch (err) {
                  release()
                  throw err
                }
              },
              [Symbol.asyncIterator]() {
                return this
              },
            }
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  private _releaseOperation(gen: SlotGeneration<T>): void {
    if (gen.inFlightOps > 0) {
      gen.inFlightOps--
    }
    if (gen.state === 'draining') {
      this._tryRetire(gen)
    }
  }

  private _tryRetire(gen: SlotGeneration<T>): void {
    if (gen.state === 'retired') return
    if (gen.inFlightOps > 0) return
    if (gen === this._activeGeneration) return
    if (this._inCutoverHold && gen === this._holdGeneration) return
    gen._markRetired()
    this.registry._emitRetired({
      service: this.name,
      generationId: gen.generationId,
      retiredAt: gen.retiredAt!,
    })
  }
}

interface CutoverScope {
  readonly cutovers: SlotCutoverEvent[]
  readonly protectedConsumers: Set<string>
}

/**
 * Registry owning `operation-captured` service declarations, live
 * {@link ActivationSlot} instances, and transactional atomic cutover windows.
 */
export class SlotRegistry {
  private readonly _operationCaptured = new Set<string>(DEFAULT_OPERATION_CAPTURED_SERVICES)
  private readonly _slots = new Map<symbol, ActivationSlot>()
  private readonly _cutoverListeners = new Set<(event: SlotCutoverEvent) => void>()
  private readonly _retiredListeners = new Set<(event: SlotRetiredEvent) => void>()
  private _cutoverDepth = 0
  private readonly _cutoverScopes: CutoverScope[] = []

  constructor(private readonly rootCtx: Context) {
    defineProperty(this, symbols.tracker, {
      associate: 'kernel',
      property: 'ctx',
      noShadow: true,
    })
  }

  /** Whether an atomic cutover transaction is currently active. */
  get isInAtomicCutover(): boolean {
    return this._cutoverDepth > 0
  }

  /** Register one or more service names as `operation-captured`. */
  registerOperationCaptured(serviceNames: Iterable<string>): void {
    for (const name of serviceNames) {
      this._operationCaptured.add(name)
      // If a provider is already active in root/isolated scopes, materialize its slot now.
      const store = this.rootCtx.reflect.store
      for (const key of Object.getOwnPropertySymbols(store)) {
        const impl = store[key]
        if (!impl || impl.name !== name) continue
        if (impl.ctx.fiber.state === FiberState.ACTIVE) {
          this.onProviderActivated(impl)
        }
      }
    }
  }

  /** Remove one or more service names from the `operation-captured` registry. */
  unregisterOperationCaptured(serviceNames: Iterable<string>): void {
    for (const name of serviceNames) {
      this._operationCaptured.delete(name)
    }
  }

  /** Return whether `name` is configured as `operation-captured`. */
  isOperationCaptured(name: string): boolean {
    return this._operationCaptured.has(name)
  }

  /** Return the effective binding granularity for `name`. */
  getGranularity(name: string): BindingGranularity {
    return this._operationCaptured.has(name) ? 'operation-captured' : 'generation-captured'
  }

  /** Return all currently registered `operation-captured` service names, sorted canonically. */
  listOperationCapturedNames(): string[] {
    return [...this._operationCaptured].sort(compareText)
  }

  /** Look up an existing ActivationSlot by service name (and optional isolation symbol). */
  getSlot<T = any>(name: string, isolate?: symbol): ActivationSlot<T> | undefined {
    const key = isolate ?? this.rootCtx[symbols.isolate][name]
    if (!key) return undefined
    return this._slots.get(key) as ActivationSlot<T> | undefined
  }

  /** Return deterministic read-only snapshots of all materialized ActivationSlots. */
  listSlots(): SlotSnapshot[] {
    return [...this._slots.values()]
      .map(slot => slot.snapshot())
      .sort((left, right) => compareText(left.name, right.name))
  }

  /** Subscribe to ActivationSlot cutover events. */
  onSlotCutover(listener: (event: SlotCutoverEvent) => void): () => void {
    this._cutoverListeners.add(listener)
    return () => {
      this._cutoverListeners.delete(listener)
    }
  }

  /** Subscribe to ActivationSlot generation retirement events. */
  onSlotRetired(listener: (event: SlotRetiredEvent) => void): () => void {
    this._retiredListeners.add(listener)
    return () => {
      this._retiredListeners.delete(listener)
    }
  }

  /**
   * Execute a provider replacement inside an atomic cutover transaction.
   *
   * All active `operation-captured` slots remain available across the unload →
   * reload window so consumers bound to those slots do not tear down or restart.
   * Any slot whose provider leaves without a successor activating before `fn`
   * finishes is released when the transaction ends, notifying dependents honestly.
   */
  async runAtomicCutover<T>(fn: () => Promise<T> | T): Promise<AtomicCutoverResult<T>> {
    const scope: CutoverScope = {
      cutovers: [],
      protectedConsumers: new Set(),
    }
    this._cutoverScopes.push(scope)
    if (this._cutoverDepth === 0) {
      for (const slot of this._slots.values()) {
        slot.beginCutoverHold()
      }
    }
    this._cutoverDepth++
    try {
      const result = await fn()
      return {
        result,
        cutovers: [...scope.cutovers],
        protectedConsumers: [...scope.protectedConsumers].sort(compareText),
      }
    } finally {
      this._cutoverDepth--
      this._cutoverScopes.pop()
      if (this._cutoverDepth === 0) {
        const offlineSlots: ActivationSlot[] = []
        for (const slot of this._slots.values()) {
          if (slot.endCutoverHold()) {
            offlineSlots.push(slot)
          }
        }
        for (const slot of offlineSlots) {
          this.rootCtx.isolate(slot.name, slot.isolate).reflect.notify([slot.name])
        }
      }
    }
  }

  /** @internal Resolve the stable slot `Impl` for `ReflectService._getImpl`. */
  resolveSlotImpl(name: string, isolate: symbol, strict: boolean): Impl | undefined {
    if (!this._operationCaptured.has(name)) return undefined
    const slot = this._slots.get(isolate)
    if (!slot) return undefined
    if (strict && !slot.isAvailable()) return undefined
    if (!strict && !slot.resolveCurrentGeneration()) return undefined
    return slot.slotImpl
  }

  /** @internal Called when a provider fiber becomes ACTIVE or provides while ACTIVE. */
  onProviderActivated(impl: Impl): void {
    if (!this._operationCaptured.has(impl.name)) return
    const slot = this._ensureSlot(impl.name, impl.isolate, typeof impl.value === 'function')
    slot.activate(impl.value, impl, 'initial-activate')
  }

  /** @internal Called when a provider fiber leaves ACTIVE or disposes its provision. */
  onProviderDeactivated(impl: Impl): void {
    const slot = this._slots.get(impl.isolate)
    if (!slot) return
    slot.deactivate(impl)
  }

  /** @internal Called when `reflect.set(name, value)` replaces a service value in place. */
  onProviderValueUpdated(impl: Impl, value: any): void {
    if (!this._operationCaptured.has(impl.name)) return
    const slot = this._ensureSlot(impl.name, impl.isolate, typeof value === 'function')
    slot.activate(value, impl, 'reflect-set')
  }

  /** @internal */
  _emitCutover(event: SlotCutoverEvent): void {
    for (const scope of this._cutoverScopes) {
      scope.cutovers.push(event)
      for (const consumer of event.protectedConsumers) {
        scope.protectedConsumers.add(consumer)
      }
    }
    for (const listener of [...this._cutoverListeners]) {
      listener(event)
    }
  }

  /** @internal */
  _emitRetired(event: SlotRetiredEvent): void {
    for (const listener of [...this._retiredListeners]) {
      listener(event)
    }
  }

  private _ensureSlot(name: string, isolate: symbol, callable: boolean): ActivationSlot {
    let slot = this._slots.get(isolate)
    if (!slot) {
      const uid = this.rootCtx.reflect._nextUid()
      slot = new ActivationSlot(name, isolate, uid, this.rootCtx, this, callable)
      this._slots.set(isolate, slot)
    }
    return slot
  }
}
