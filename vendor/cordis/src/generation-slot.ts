/**
 * Thin in-process micro-generation primitive for stable-shell plugins.
 *
 * A stable plugin shell (Cordis Fiber) registers its public routes, tools,
 * services, and durable ownership ONCE, and delegates swappable business
 * implementations to a {@link GenerationSlot}. Hot updates stage, validate,
 * and synchronously CAS-commit a new generation while existing operations hold
 * explicit {@link OperationalLease} tokens on the draining generation.
 */

/** Lifecycle state of a single generation inside a {@link GenerationSlot}. */
export type MicroGenerationState = 'staged' | 'active' | 'draining' | 'stalled' | 'retired'

/** Candidate implementation handed to {@link GenerationSlot.stage}. */
export interface GenerationCandidate<TImpl = unknown> {
  /** Swappable implementation object/handler. */
  readonly impl: TImpl
  /** Optional ABI version string; must match the slot's declared `abiVersion` when set. */
  readonly abiVersion?: string
  /** Optional human-readable label (e.g. build/version tag). */
  readonly label?: string
  /** Optional async readiness gate executed while invisible to traffic. */
  readonly ready?: () => void | Promise<void>
  /** Optional cleanup hook executed exactly once after the generation drains or aborts. */
  readonly dispose?: (impl: TImpl) => void | Promise<void>
}

/** Options when creating or registering a {@link GenerationSlot}. */
export interface GenerationSlotOptions<TImpl = unknown> {
  /** Logical slot name (unique within a {@link GenerationSlotRegistry}). */
  readonly name: string
  /** Expected stable ABI contract version between shell and swappable implementation. */
  readonly abiVersion?: string
  /** Owning Cordis Loader entry id (used by HMR to route swappable module changes). */
  readonly ownerEntryId?: string
  /** Canonical file:// URL of the swappable entry module (optional; enables HMR micro-gen swap). */
  readonly swappableEntryUrl?: string
  /** Factory building a {@link GenerationCandidate} from a freshly imported swappable module namespace. */
  readonly buildCandidate?: (moduleNamespace: unknown) => GenerationCandidate<TImpl> | Promise<GenerationCandidate<TImpl>>
  /** Optional timeout (ms) after which a still-draining generation transitions to `'stalled'` (never force-killed). */
  readonly drainTimeoutMs?: number
  /** Maximum number of lightweight retired summaries kept for telemetry (never retains strong refs to `impl`). */
  readonly maxRetiredHistory?: number
}

/** Token returned by {@link GenerationSlot.stage} and required for synchronous CAS {@link GenerationSlot.commit}. */
export interface StagedGenerationToken {
  readonly slotName: string
  readonly generationId: number
  readonly expectedActiveId: number | undefined
}

/** Optional metadata describing an acquired operational lease (useful for stalled diagnostics). */
export interface OperationalLeaseMetadata {
  readonly label?: string
  readonly kind?: string
}

/** Lightweight diagnostic view of one active lease. */
export interface OperationalLeaseInfo {
  readonly leaseId: number
  readonly label: string | undefined
  readonly kind: string | undefined
  readonly acquiredAt: number
}

/** Explicit operational lease binding one in-flight business operation to a specific generation. */
export interface OperationalLease<TImpl = unknown> {
  readonly leaseId: number
  readonly generationId: number
  readonly impl: TImpl
  readonly released: boolean
  /** Idempotently release this lease; disposes a draining generation once its last lease finishes. */
  release(): void
  /**
   * Wrap a Fetch `Response` so this lease stays held until its streaming body completes, errors,
   * or is cancelled — never releasing early when `fetch()` merely resolves headers.
   * For responses without a body stream, releases immediately.
   */
  bindResponse(response: Response): Response
}

/** Read-only lightweight snapshot of one generation (contains zero strong references to `impl`). */
export interface MicroGenerationSnapshot {
  readonly generationId: number
  readonly state: MicroGenerationState
  readonly label: string | undefined
  readonly abiVersion: string | undefined
  readonly activeLeases: number
  readonly heldLeases: readonly OperationalLeaseInfo[]
  readonly createdAt: number
  readonly committedAt: number | undefined
  readonly drainingAt: number | undefined
  readonly stalledAt: number | undefined
  readonly retiredAt: number | undefined
  readonly disposeCount: number
}

/** Read-only snapshot of a {@link GenerationSlot}. */
export interface GenerationSlotSnapshot {
  readonly name: string
  readonly abiVersion: string | undefined
  readonly ownerEntryId: string | undefined
  readonly swappableEntryUrl: string | undefined
  readonly active: MicroGenerationSnapshot | undefined
  readonly draining: MicroGenerationSnapshot | undefined
  readonly staged: MicroGenerationSnapshot | undefined
  readonly recentRetired: readonly MicroGenerationSnapshot[]
}

/** Structured error thrown when a slot cannot stage a new generation because one is already draining or staged. */
export class GenerationSlotBusyError extends Error {
  readonly code = 'GENERATION_SLOT_BUSY'
  constructor(
    readonly slotName: string,
    readonly reason: 'draining' | 'staged' | 'disposed',
    readonly activeGenerationId: number | undefined,
    readonly blockingGenerationId: number | undefined,
    readonly heldLeases: readonly OperationalLeaseInfo[] = [],
  ) {
    const leaseDetail = heldLeases.length > 0
      ? ` (held leases: ${heldLeases.map(l => l.label ?? `#${l.leaseId}`).join(', ')})`
      : ''
    super(`GenerationSlot "${slotName}" is busy (${reason}, blocking gen=${blockingGenerationId ?? 'none'})${leaseDetail}`)
    this.name = 'GenerationSlotBusyError'
  }
}

/** Structured error thrown when a candidate's `abiVersion` does not match the slot's declared ABI. */
export class GenerationAbiMismatchError extends Error {
  readonly code = 'GENERATION_ABI_MISMATCH'
  constructor(
    readonly slotName: string,
    readonly expectedAbi: string,
    readonly actualAbi: string | undefined,
  ) {
    super(`GenerationSlot "${slotName}" ABI mismatch: expected "${expectedAbi}", got "${actualAbi ?? 'undefined'}"`)
    this.name = 'GenerationAbiMismatchError'
  }
}

interface InternalGeneration<TImpl> {
  readonly generationId: number
  state: MicroGenerationState
  impl: TImpl | undefined
  disposeFn: ((impl: TImpl) => void | Promise<void>) | undefined
  readonly label: string | undefined
  readonly abiVersion: string | undefined
  readonly createdAt: number
  committedAt: number | undefined
  drainingAt: number | undefined
  stalledAt: number | undefined
  retiredAt: number | undefined
  disposeCount: number
  disposingPromise: Promise<void> | undefined
  stallTimer: ReturnType<typeof setTimeout> | undefined
  readonly leases: Map<number, OperationalLeaseInfo>
}

function toSnapshot<TImpl>(gen: InternalGeneration<TImpl>): MicroGenerationSnapshot {
  return {
    generationId: gen.generationId,
    state: gen.state,
    label: gen.label,
    abiVersion: gen.abiVersion,
    activeLeases: gen.leases.size,
    heldLeases: [...gen.leases.values()],
    createdAt: gen.createdAt,
    committedAt: gen.committedAt,
    drainingAt: gen.drainingAt,
    stalledAt: gen.stalledAt,
    retiredAt: gen.retiredAt,
    disposeCount: gen.disposeCount,
  }
}

/**
 * Bind a `Response` body stream to an {@link OperationalLease} so the lease is only released
 * once the body reaches EOF, errors, or is cancelled by the client.
 */
export function bindLeaseToResponse<TImpl>(lease: OperationalLease<TImpl>, response: Response): Response {
  const source = response.body
  if (!source) {
    lease.release()
    return response
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const wrapped = new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader()
    },
    async pull(controller) {
      try {
        const result = await reader!.read()
        if (result.done) {
          lease.release()
          controller.close()
          return
        }
        controller.enqueue(result.value)
      } catch (error) {
        lease.release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      try {
        await reader?.cancel(reason)
      } finally {
        lease.release()
      }
    },
  })

  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * Generational switch for one swappable business implementation inside a stable plugin shell.
 * Enforces v1 concurrency cap (`<= 1 active + <= 1 draining`), synchronous CAS commit,
 * explicit operational leases, fail-closed ABI verification, and strong-ref release on retire.
 */
export class GenerationSlot<TImpl = unknown> {
  readonly name: string
  readonly abiVersion: string | undefined
  readonly ownerEntryId: string | undefined
  readonly swappableEntryUrl: string | undefined
  readonly buildCandidate: GenerationSlotOptions<TImpl>['buildCandidate']
  private readonly _drainTimeoutMs: number | undefined
  private readonly _maxRetiredHistory: number

  private _nextGenId = 0
  private _nextLeaseId = 0
  private _active: InternalGeneration<TImpl> | undefined
  private _draining: InternalGeneration<TImpl> | undefined
  private _staged: InternalGeneration<TImpl> | undefined
  private _disposed = false
  private readonly _recentRetired: MicroGenerationSnapshot[] = []
  private readonly _drainWaiters = new Set<() => void>()
  private readonly _stallListeners = new Set<(snapshot: MicroGenerationSnapshot) => void>()
  private readonly _commitListeners = new Set<(snapshot: MicroGenerationSnapshot) => void>()

  constructor(options: GenerationSlotOptions<TImpl>) {
    this.name = options.name
    this.abiVersion = options.abiVersion
    this.ownerEntryId = options.ownerEntryId
    this.swappableEntryUrl = options.swappableEntryUrl
    this.buildCandidate = options.buildCandidate
    this._drainTimeoutMs = options.drainTimeoutMs
    this._maxRetiredHistory = Math.max(1, options.maxRetiredHistory ?? 16)
  }

  /** Whether a new candidate can currently be staged (respecting v1 `1 active + 1 draining` cap). */
  canStage(): boolean {
    return !this._disposed && this._draining === undefined && this._staged === undefined
  }

  /** Current active generation id, or `undefined` before first commit. */
  get activeGenerationId(): number | undefined {
    return this._active?.generationId
  }

  /** Current draining/stalled generation id, or `undefined` when idle. */
  get drainingGenerationId(): number | undefined {
    return this._draining?.generationId
  }

  /** Subscribe to stalled-drain notifications (never force-kills active operations). */
  onStalled(listener: (snapshot: MicroGenerationSnapshot) => void): () => void {
    this._stallListeners.add(listener)
    return () => {
      this._stallListeners.delete(listener)
    }
  }

  /** Subscribe to synchronous post-commit notifications whenever a new generation becomes active. */
  onCommit(listener: (snapshot: MicroGenerationSnapshot) => void): () => void {
    this._commitListeners.add(listener)
    return () => {
      this._commitListeners.delete(listener)
    }
  }

  /**
   * Build, ABI-check, and readiness-verify a candidate while invisible to traffic.
   * Rejects without modifying the active generation if the slot is busy, ABI mismatches, or `ready()` throws.
   */
  async stage(candidate: GenerationCandidate<TImpl>): Promise<StagedGenerationToken> {
    if (this._disposed) {
      throw new GenerationSlotBusyError(this.name, 'disposed', this._active?.generationId, undefined)
    }
    if (this._draining !== undefined) {
      throw new GenerationSlotBusyError(
        this.name,
        'draining',
        this._active?.generationId,
        this._draining.generationId,
        [...this._draining.leases.values()],
      )
    }
    if (this._staged !== undefined) {
      throw new GenerationSlotBusyError(
        this.name,
        'staged',
        this._active?.generationId,
        this._staged.generationId,
      )
    }
    if (this.abiVersion !== undefined && candidate.abiVersion !== this.abiVersion) {
      await this._safeDisposeImpl(candidate.impl, candidate.dispose)
      throw new GenerationAbiMismatchError(this.name, this.abiVersion, candidate.abiVersion)
    }

    const gen: InternalGeneration<TImpl> = {
      generationId: ++this._nextGenId,
      state: 'staged',
      impl: candidate.impl,
      disposeFn: candidate.dispose,
      label: candidate.label,
      abiVersion: candidate.abiVersion,
      createdAt: Date.now(),
      committedAt: undefined,
      drainingAt: undefined,
      stalledAt: undefined,
      retiredAt: undefined,
      disposeCount: 0,
      disposingPromise: undefined,
      stallTimer: undefined,
      leases: new Map(),
    }
    this._staged = gen
    const expectedActiveId = this._active?.generationId

    if (candidate.ready) {
      try {
        await candidate.ready()
      } catch (error) {
        if (this._staged === gen) this._staged = undefined
        await this._retireGeneration(gen, false)
        throw error
      }
    }

    // Re-check in case slot was disposed or aborted during async readiness
    if (this._disposed || this._staged !== gen) {
      if (this._staged === gen) this._staged = undefined
      await this._retireGeneration(gen, false)
      throw new GenerationSlotBusyError(this.name, 'disposed', this._active?.generationId, gen.generationId)
    }

    return {
      slotName: this.name,
      generationId: gen.generationId,
      expectedActiveId,
    }
  }

  /**
   * Synchronously CAS-commit a previously staged generation into the active slot.
   * Zero `await`s inside commit so pointer swap is atomic across microtasks.
   */
  commit(token: StagedGenerationToken): MicroGenerationSnapshot {
    if (this._disposed) {
      throw new GenerationSlotBusyError(this.name, 'disposed', this._active?.generationId, token.generationId)
    }
    if (token.slotName !== this.name) {
      throw new Error(`GenerationSlot commit token mismatch: expected "${this.name}", got "${token.slotName}"`)
    }
    const staged = this._staged
    if (!staged || staged.generationId !== token.generationId) {
      throw new Error(`GenerationSlot "${this.name}" has no matching staged generation #${token.generationId}`)
    }
    if (this._active?.generationId !== token.expectedActiveId) {
      throw new Error(
        `GenerationSlot "${this.name}" CAS failed: expected active=${token.expectedActiveId}, actual=${this._active?.generationId}`,
      )
    }

    const previous = this._active
    const now = Date.now()
    staged.state = 'active'
    staged.committedAt = now
    this._staged = undefined
    this._active = staged

    if (previous) {
      previous.state = 'draining'
      previous.drainingAt = now
      this._draining = previous
      if (previous.leases.size === 0) {
        void this._retireGeneration(previous, true)
      } else if (this._drainTimeoutMs !== undefined && this._drainTimeoutMs > 0) {
        previous.stallTimer = setTimeout(() => {
          if (this._draining === previous && previous.state === 'draining' && previous.leases.size > 0) {
            previous.state = 'stalled'
            previous.stalledAt = Date.now()
            const snap = toSnapshot(previous)
            for (const listener of [...this._stallListeners]) {
              try { listener(snap) } catch {}
            }
          }
        }, this._drainTimeoutMs)
        previous.stallTimer.unref?.()
      }
    }

    const committed = toSnapshot(staged)
    for (const listener of [...this._commitListeners]) {
      try { listener(committed) } catch {}
    }
    return committed
  }

  /** Destroy an unpublished staged candidate without touching the active generation. */
  async abortStage(token?: StagedGenerationToken): Promise<boolean> {
    const staged = this._staged
    if (!staged) return false
    if (token && staged.generationId !== token.generationId) return false
    this._staged = undefined
    await this._retireGeneration(staged, false)
    return true
  }

  /** Convenience helper: stage a candidate and synchronously commit it if ready succeeds. */
  async swap(candidate: GenerationCandidate<TImpl>): Promise<MicroGenerationSnapshot> {
    const token = await this.stage(candidate)
    try {
      return this.commit(token)
    } catch (error) {
      await this.abortStage(token)
      throw error
    }
  }

  /**
   * Acquire an explicit operational lease against the current active generation.
   * Callers MUST call `lease.release()` (or `lease.bindResponse(res)`) when the full business
   * operation completes (including deferred streaming, tool waits, or settlement tails).
   */
  acquire(meta?: OperationalLeaseMetadata): OperationalLease<TImpl> {
    if (this._disposed || !this._active || this._active.impl === undefined) {
      throw new Error(`GenerationSlot "${this.name}" has no active generation`)
    }
    const gen = this._active
    const impl = gen.impl as TImpl
    const leaseId = ++this._nextLeaseId
    gen.leases.set(leaseId, {
      leaseId,
      label: meta?.label,
      kind: meta?.kind,
      acquiredAt: Date.now(),
    })

    let isReleased = false
    const release = () => {
      if (isReleased) return
      isReleased = true
      gen.leases.delete(leaseId)
      if ((gen.state === 'draining' || gen.state === 'stalled') && gen.leases.size === 0) {
        void this._retireGeneration(gen, true)
      }
    }

    const lease: OperationalLease<TImpl> = {
      leaseId,
      generationId: gen.generationId,
      impl,
      get released() {
        return isReleased
      },
      release,
      bindResponse(response: Response): Response {
        return bindLeaseToResponse(lease, response)
      },
    }
    return lease
  }

  /** Run a finite operation under an automatically acquired and released lease. */
  async withLease<TResult>(
    operation: (impl: TImpl, lease: OperationalLease<TImpl>) => TResult | Promise<TResult>,
    meta?: OperationalLeaseMetadata,
  ): Promise<TResult> {
    const lease = this.acquire(meta)
    try {
      return await operation(lease.impl, lease)
    } finally {
      lease.release()
    }
  }

  /** Wait until any currently draining generation has finished retiring and released its resources. */
  async waitDrained(): Promise<void> {
    if (this._draining === undefined) return
    if (this._draining.disposingPromise) {
      await this._draining.disposingPromise
      return
    }
    await new Promise<void>((resolve) => {
      this._drainWaiters.add(resolve)
    })
  }

  /** Return a lightweight, strong-ref-free snapshot of this slot's state. */
  snapshot(): GenerationSlotSnapshot {
    return {
      name: this.name,
      abiVersion: this.abiVersion,
      ownerEntryId: this.ownerEntryId,
      swappableEntryUrl: this.swappableEntryUrl,
      active: this._active ? toSnapshot(this._active) : undefined,
      draining: this._draining ? toSnapshot(this._draining) : undefined,
      staged: this._staged ? toSnapshot(this._staged) : undefined,
      recentRetired: [...this._recentRetired],
    }
  }

  /** Dispose the entire slot (called when the stable shell itself unloads). */
  async dispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    const targets = [this._staged, this._active, this._draining].filter(
      (g): g is InternalGeneration<TImpl> => g !== undefined,
    )
    this._staged = undefined
    this._active = undefined
    this._draining = undefined
    await Promise.allSettled(targets.map(g => this._retireGeneration(g, false)))
    this._notifyDrainWaiters()
  }

  private async _retireGeneration(gen: InternalGeneration<TImpl>, recordHistory: boolean): Promise<void> {
    if (gen.disposingPromise) return gen.disposingPromise
    const run = async () => {
      if (gen.stallTimer !== undefined) {
        clearTimeout(gen.stallTimer)
        gen.stallTimer = undefined
      }
      const impl = gen.impl
      const disposeFn = gen.disposeFn
      // Drop strong references immediately before/after dispose so retired generations never leak memory.
      gen.impl = undefined
      gen.disposeFn = undefined
      if (impl !== undefined && disposeFn) {
        gen.disposeCount += 1
        await this._safeDisposeImpl(impl, disposeFn)
      }
      gen.state = 'retired'
      gen.retiredAt = Date.now()
      if (recordHistory) {
        this._recentRetired.push(toSnapshot(gen))
        if (this._recentRetired.length > this._maxRetiredHistory) {
          this._recentRetired.splice(0, this._recentRetired.length - this._maxRetiredHistory)
        }
      }
      if (this._draining === gen) {
        this._draining = undefined
        this._notifyDrainWaiters()
      }
    }
    gen.disposingPromise = run()
    return gen.disposingPromise
  }

  private async _safeDisposeImpl(impl: TImpl, disposeFn?: (impl: TImpl) => void | Promise<void>): Promise<void> {
    if (!disposeFn) return
    try {
      await disposeFn(impl)
    } catch {
      // Disposal errors are contained so slot retirement and drain notifications always complete.
    }
  }

  private _notifyDrainWaiters(): void {
    const waiters = [...this._drainWaiters]
    this._drainWaiters.clear()
    for (const resolve of waiters) resolve()
  }
}

/**
 * Kernel-wide registry of plugin {@link GenerationSlot} instances.
 * Allows stable-shell plugins to expose their swappable entry URL and lets HMR route
 * swappable-only changes through in-process micro-generation swaps.
 */
export class GenerationSlotRegistry {
  private readonly _slots = new Map<string, GenerationSlot<any>>()

  /** Register a new {@link GenerationSlot}. Throws if a slot with the same name already exists. */
  register<TImpl = unknown>(options: GenerationSlotOptions<TImpl>): GenerationSlot<TImpl> {
    if (this._slots.has(options.name)) {
      throw new Error(`GenerationSlot "${options.name}" is already registered`)
    }
    const slot = new GenerationSlot<TImpl>(options)
    this._slots.set(options.name, slot)
    return slot
  }

  /** Look up a registered slot by name. */
  get<TImpl = unknown>(name: string): GenerationSlot<TImpl> | undefined {
    return this._slots.get(name) as GenerationSlot<TImpl> | undefined
  }

  /** Find a slot whose `swappableEntryUrl` matches the given canonical file:// URL. */
  findBySwappableUrl(url: string): GenerationSlot<any> | undefined {
    for (const slot of this._slots.values()) {
      if (slot.swappableEntryUrl === url) return slot
    }
    return undefined
  }

  /** List all registered slots. */
  list(): GenerationSlot<any>[] {
    return [...this._slots.values()]
  }

  /** List all slots owned by a specific Cordis Loader entry id. */
  listByOwnerEntry(entryId: string): GenerationSlot<any>[] {
    return [...this._slots.values()].filter(slot => slot.ownerEntryId === entryId)
  }

  /** Return lightweight snapshots for all registered slots. */
  snapshots(): GenerationSlotSnapshot[] {
    return [...this._slots.values()].map(slot => slot.snapshot())
  }

  /** Unregister and dispose a slot by name (usually invoked from the stable shell's dispose effect). */
  async unregister(name: string): Promise<void> {
    const slot = this._slots.get(name)
    if (!slot) return
    this._slots.delete(name)
    await slot.dispose()
  }
}
