import type { Context } from './context.ts'
import type { Fiber } from './fiber.ts'
import type { SlotCutoverEvent, SlotRegistry } from './slot.ts'
import { symbols } from './utils.ts'

/** Execution mode selected by the order-independent Factor transition planner. */
export type TransitionMode = 'slot-cutover' | 'cordis-cascade-reload' | 'shell-reboot-233'

/** Explicit order-independent decision overriding or resolving planner ambiguity. */
export interface TransitionDecision {
  readonly kind: 'force-restart' | 'keep-slot' | 'resolve-conflict'
  readonly target: string
  readonly value: string
}

/** Sentinel digest recorded when a pending file is absent from disk (e.g. an unlinked chunk). */
export const MISSING_FILE_DIGEST = 'missing' as const

/** Per-file SHA-256 hex digest (or {@link MISSING_FILE_DIGEST}) keyed by canonical URL or path. */
export type FileDigestMap = Readonly<Record<string, string>>

/** One file whose current digest no longer matches its approved digest. */
export interface DigestMismatch {
  readonly file: string
  readonly expected: string
  readonly actual: string
}

/** Fail-closed error raised when a transition plan or pending selection no longer matches recorded file digests. */
export class TransitionDigestMismatchError extends Error {
  readonly code = 'TRANSITION_DIGEST_MISMATCH'
  constructor(
    message: string,
    readonly mismatches: readonly DigestMismatch[],
  ) {
    super(message)
    this.name = 'TransitionDigestMismatchError'
  }
}

/** Input to {@link FactorTransitionPlanner.planTransition}. */
export interface TransitionPlanRequest {
  /** Changed targets (package names, plugin entry IDs, or service names) in arbitrary order. */
  readonly changedTargets: readonly string[]
  /** Optional explicit conflict/mode decisions (order-independent). */
  readonly decisions?: readonly TransitionDecision[]
  /** Optional additional shell-core targets that force a 233 shell reboot. */
  readonly shellCoreTargets?: readonly string[]
  /** Optional explicit mapping from target identifier to provided service names. */
  readonly targetServices?: Readonly<Record<string, readonly string[]>>
  /** Optional per-file content digests bound into `planId` (order-independent). */
  readonly fileDigests?: FileDigestMap
  /** Optional pending change IDs bound into this plan. */
  readonly selectedChangeIds?: readonly string[]
}

/** One `operation-captured` Activation Slot matched by a transition plan. */
export interface CutoverSlotPlan {
  readonly service: string
  readonly currentGenerationId: number
  readonly inFlightOps: number
  readonly providerId: string | undefined
}

/** Reason a shell-core change requires a Bot-style `exit 233` reboot. */
export interface ShellRebootTrigger {
  readonly target: string
  readonly matchedRule: string
  readonly reason: string
}

/** Byte-deterministic transition plan computed from an unordered change set. */
export interface TransitionPlan {
  readonly planId: string
  readonly mode: TransitionMode
  readonly changedTargets: readonly string[]
  readonly decisions: readonly TransitionDecision[]
  readonly cutoverSlots: readonly CutoverSlotPlan[]
  readonly protectedConsumers: readonly string[]
  readonly restartedEntries: readonly string[]
  readonly shellRebootTriggers: readonly ShellRebootTrigger[]
  /** Canonical per-file content digests bound into `planId` when available. */
  readonly fileDigests?: FileDigestMap
  /** Deterministic SHA-256 digest over `fileDigests` bound into `planId` when available. */
  readonly contentDigest?: string
  /** Sorted pending change IDs bound into this plan when derived from the pending ledger. */
  readonly selectedChangeIds?: readonly string[]
}

/** A perceived-but-not-yet-applied change recorded in the pending ledger. */
export interface PendingChangeRecord {
  readonly id: string
  readonly target: string
  readonly source: 'hmr' | 'manual' | 'profile'
  readonly files: readonly string[]
  /** Per-file content digests (URL/path -> sha256 hex or `'missing'`), sorted by key. */
  readonly fileDigests?: FileDigestMap
  /** Deterministic SHA-256 digest over `fileDigests` when digests are present. */
  readonly contentDigest?: string
  readonly detectedAt: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Input to record one or more pending changes without executing a reload. */
export interface RecordPendingChangeInput {
  readonly target: string
  readonly source?: 'hmr' | 'manual' | 'profile'
  readonly files?: readonly string[]
  /** Per-file content digests captured when this change was observed. */
  readonly fileDigests?: FileDigestMap
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly decisions?: readonly TransitionDecision[]
  readonly shellCoreTargets?: readonly string[]
  readonly targetServices?: Readonly<Record<string, readonly string[]>>
}

/** Event emitted whenever the pending change ledger updates. */
export interface PendingChangeEvent {
  readonly pendingChanges: readonly PendingChangeRecord[]
  readonly plan: TransitionPlan | undefined
}

/** Structured Bot-style continuation checkpoint persisted before exiting with code 233. */
export interface ShellRebootCheckpoint {
  readonly version: 1
  readonly exitCode: 233
  readonly planId: string
  readonly mode: 'shell-reboot-233'
  readonly changedTargets: readonly string[]
  readonly reason: string
  readonly triggers: readonly ShellRebootTrigger[]
  readonly timestamp: string
  readonly activeSessions: readonly string[]
}

/** Options controlling {@link FactorTransitionPlanner.applyTransition}. */
export interface ApplyTransitionOptions {
  /** Executor performing the concrete reload/cutover work. Falls back to registered default executor if omitted. */
  readonly executor?: (plan: TransitionPlan) => Promise<void> | void
  /** File path where the Bot-style 233 continuation checkpoint JSON is written on `shell-reboot-233`. */
  readonly checkpointPath?: string
  /** Optional active session IDs persisted in the 233 checkpoint for post-reboot resumption. */
  readonly activeSessions?: readonly string[]
  /** Controlled exit hook (defaults to `process.exit(233)` in Node; injectable in tests). */
  readonly onExit?: (code: number, checkpoint: ShellRebootCheckpoint) => void | Promise<void>
  /** Clear pending changes after applying (default: `true`). */
  readonly clearPending?: boolean
  /**
   * Optional subset of pending change IDs (`PendingChangeRecord.id`) or target names to apply.
   * When omitted, applies the full `planId`. When provided, computes an order-independent
   * transition plan for only the selected pending changes and leaves unselected entries in
   * `pendingChanges`.
   */
  readonly selectedChangeIds?: readonly string[]
}

/** Execution evidence returned by {@link FactorTransitionPlanner.applyTransition}. */
export interface ApplyTransitionResult {
  readonly planId: string
  readonly mode: TransitionMode
  readonly status: 'applied' | 'rebooting-233'
  readonly cutovers: readonly SlotCutoverEvent[]
  readonly protectedConsumers: readonly string[]
  readonly restartedEntries: readonly string[]
  readonly checkpointPath?: string
  readonly checkpoint?: ShellRebootCheckpoint
  readonly exitCode?: number
}

/** Default shell-core package/entry names whose modification requires a 233 shell reboot. */
export const DEFAULT_SHELL_CORE_TARGETS = [
  '@deepseek-ai/dsh-app-boot',
  'dsh-app-boot',
  '@deepseek-ai/cordis',
  'cordis',
  '@deepseek-ai/cordis-plugin-loader',
  'cordis-plugin-loader',
  '@deepseek-ai/dsh-hmr',
  'dsh-hmr',
  '@deepseek-ai/dsh-cli',
  'dsh-cli',
  '@deepseek-ai/dsh-web',
  'dsh-web',
] as const

const SHELL_PATH_PATTERNS = [
  'packages/boot/app-boot',
  'vendor/cordis',
  'vendor/loader',
  'packages/boot/hmr',
] as const

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText)
}

function compareDecision(left: TransitionDecision, right: TransitionDecision): number {
  return compareText(left.kind, right.kind)
    || compareText(left.target, right.target)
    || compareText(left.value, right.value)
}

function canonicalizeDecisions(decisions: readonly TransitionDecision[] = []): TransitionDecision[] {
  const dedup = new Map<string, TransitionDecision>()
  for (const decision of decisions) {
    const normalized: TransitionDecision = {
      kind: decision.kind,
      target: decision.target,
      value: decision.value,
    }
    const key = `${normalized.kind}\0${normalized.target}\0${normalized.value}`
    dedup.set(key, normalized)
  }
  return [...dedup.values()].sort(compareDecision)
}

function canonicalizeFileDigests(fileDigests?: FileDigestMap): Record<string, string> | undefined {
  if (!fileDigests) return undefined
  const entries = Object.entries(fileDigests).sort(([left], [right]) => compareText(left, right))
  if (entries.length === 0) return undefined
  const sorted: Record<string, string> = Object.create(null)
  for (const [file, digest] of entries) {
    sorted[file] = digest
  }
  return sorted
}

function digestOfFileMap(fileDigests: FileDigestMap | undefined): string | undefined {
  if (!fileDigests) return undefined
  const entries = Object.entries(fileDigests).sort(([left], [right]) => compareText(left, right))
  if (entries.length === 0) return undefined
  return sha256Hex(JSON.stringify(entries))
}

function mergePendingFileDigests(records: Iterable<PendingChangeRecord>): Record<string, string> | undefined {
  const merged: Record<string, string> = Object.create(null)
  let count = 0
  for (const record of records) {
    if (!record.fileDigests) continue
    for (const [file, digest] of Object.entries(record.fileDigests)) {
      merged[file] = digest
      count += 1
    }
  }
  if (count === 0) return undefined
  return canonicalizeFileDigests(merged)
}

function findDigestMismatches(
  expected: FileDigestMap | undefined,
  actual: FileDigestMap | undefined,
  scopeFiles?: ReadonlySet<string>,
): DigestMismatch[] {
  if (!expected) return []
  const mismatches: DigestMismatch[] = []
  for (const [file, expectedDigest] of Object.entries(expected).sort(([left], [right]) => compareText(left, right))) {
    if (scopeFiles && !scopeFiles.has(file)) continue
    const actualDigest = actual?.[file]
    if (actualDigest !== undefined && actualDigest !== expectedDigest) {
      mismatches.push({ file, expected: expectedDigest, actual: actualDigest })
    }
  }
  return mismatches
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 (returns lowercase hex).
 * Zero Node-only imports so `@deepseek-ai/cordis` remains browser/worker safe.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6)
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25))
        ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14))
        ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15))
        ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13))
        ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(n => n.toString(16).padStart(8, '0'))
    .join('')
}

interface FactorNode {
  readonly id: string
  readonly aliases: ReadonlySet<string>
  readonly provides: readonly string[]
  readonly injects: readonly string[]
}

interface LoaderInventoryLike {
  allEntries(): Array<{ id: string; name: string; disabled: boolean; active: boolean }>
}

function getLogicalFiberId(fiber: Fiber): string {
  const entry = (fiber as { entry?: { id?: string; options?: { name?: string } } }).entry
  if (entry?.id) return entry.id
  if (entry?.options?.name) return entry.options.name
  if (fiber.runtime?.name) return fiber.runtime.name
  const provided = [...fiber.provisions].map(p => p.name).sort(compareText)
  if (provided.length > 0) return `provider:${provided.join('+')}`
  return fiber.name
}

/**
 * Order-independent Factor transition planner, pending-change ledger, and
 * gated apply / Bot-style `exit 233` continuation coordinator.
 */
export class FactorTransitionPlanner {
  private readonly _plans = new Map<string, TransitionPlan>()
  private readonly _pending = new Map<string, PendingChangeRecord>()
  private readonly _pendingListeners = new Set<(event: PendingChangeEvent) => void>()
  private _pendingDecisions: TransitionDecision[] = []
  private _pendingShellCoreTargets = new Set<string>()
  private _pendingTargetServices: Record<string, string[]> = Object.create(null)
  private _pendingPlan: TransitionPlan | undefined
  private _defaultExecutor: ((plan: TransitionPlan) => Promise<void> | void) | undefined

  constructor(
    private readonly rootCtx: Context,
    private readonly slots: SlotRegistry,
  ) {}

  /**
   * Compute a byte-deterministic {@link TransitionPlan} from an unordered set
   * of changed targets and live runtime topology.
   */
  planTransition(request: TransitionPlanRequest): TransitionPlan {
    const changedTargets = uniqueSorted(request.changedTargets)
    const decisions = canonicalizeDecisions(request.decisions)
    const forceRestartServices = new Set(
      decisions
        .filter(d => d.kind === 'force-restart')
        .map(d => d.target),
    )

    const shellRules = new Set<string>([
      ...DEFAULT_SHELL_CORE_TARGETS,
      ...(request.shellCoreTargets ?? []),
    ])

    const shellRebootTriggers: ShellRebootTrigger[] = []
    for (const target of changedTargets) {
      const matched = this._matchShellCoreRule(target, shellRules)
      if (matched) {
        shellRebootTriggers.push({
          target,
          matchedRule: matched,
          reason: `target "${target}" modifies shell-core runtime boundary (${matched})`,
        })
      }
    }
    shellRebootTriggers.sort(
      (left, right) => compareText(left.target, right.target) || compareText(left.matchedRule, right.matchedRule),
    )

    // Snapshot live runtime factors in canonical order (completely independent of fiber uid / registration order).
    const factorNodes = this._collectFactorNodes()
    const nodeById = new Map<string, FactorNode>()
    for (const node of factorNodes) {
      nodeById.set(node.id, node)
    }

    const providersByService = new Map<string, string[]>()
    const consumersByService = new Map<string, string[]>()
    for (const node of factorNodes) {
      for (const service of node.provides) {
        const list = providersByService.get(service) ?? []
        list.push(node.id)
        providersByService.set(service, list)
      }
      for (const service of node.injects) {
        const list = consumersByService.get(service) ?? []
        list.push(node.id)
        consumersByService.set(service, list)
      }
    }
    for (const [service, list] of providersByService) {
      providersByService.set(service, uniqueSorted(list))
    }
    for (const [service, list] of consumersByService) {
      consumersByService.set(service, uniqueSorted(list))
    }

    // Also include Loader inventory entries that may not have active fibers yet.
    const loaderInventory = this.rootCtx.get('loader', false)?.pluginInventory as LoaderInventoryLike | undefined
    const inventoryEntries = loaderInventory ? loaderInventory.allEntries() : []

    const directChangedNodeIds = new Set<string>()
    const directChangedServices = new Set<string>()
    const directlyRestarted = new Set<string>()

    for (const target of changedTargets) {
      let matchedAny = false

      // Explicit target -> service hints from request
      const hintedServices = request.targetServices?.[target]
      if (hintedServices) {
        for (const service of hintedServices) {
          directChangedServices.add(service)
          matchedAny = true
        }
      }

      // Match live factor nodes by logical id, entry name, runtime name, or provided service
      for (const node of factorNodes) {
        if (node.id === target || node.aliases.has(target) || node.provides.includes(target)) {
          directChangedNodeIds.add(node.id)
          directlyRestarted.add(node.id)
          for (const service of node.provides) {
            directChangedServices.add(service)
          }
          matchedAny = true
        }
      }

      // Match loader inventory entries
      for (const entry of inventoryEntries) {
        if (entry.id === target || entry.name === target) {
          directlyRestarted.add(entry.id)
          matchedAny = true
        }
      }

      // Match direct service name even if provided on root fiber
      if (this.slots.getSlot(target) || this._isServiceInStore(target)) {
        directChangedServices.add(target)
        matchedAny = true
      }

      // Preserve unmatched non-shell target deterministically as an entry to reload
      if (!matchedAny && !shellRebootTriggers.some(trigger => trigger.target === target)) {
        directlyRestarted.add(target)
      }
    }

    // Partition affected services into slot-cutover vs generation-captured cascade.
    const cutoverSlotMap = new Map<string, CutoverSlotPlan>()
    const protectedConsumerSet = new Set<string>()
    const restartedSet = new Set<string>(directlyRestarted)
    const cascadeQueue: string[] = []

    const processAffectedService = (service: string) => {
      const isOpCaptured = this.slots.isOperationCaptured(service) && !forceRestartServices.has(service)
      const slot = this.slots.getSlot(service)
      const providerIds = providersByService.get(service) ?? []

      if (isOpCaptured) {
        const snapshot = slot?.snapshot()
        const activeGen = slot?.activeGeneration
        cutoverSlotMap.set(service, {
          service,
          currentGenerationId: snapshot?.activeGenerationId ?? 0,
          inFlightOps: activeGen?.inFlightOps ?? 0,
          providerId: snapshot?.generations.find(g => g.generationId === snapshot.activeGenerationId)?.providerName
            ?? providerIds[0],
        })
        for (const consumer of snapshot?.protectedConsumers ?? []) {
          protectedConsumerSet.add(consumer)
        }
        for (const consumer of consumersByService.get(service) ?? []) {
          protectedConsumerSet.add(consumer)
        }
      } else {
        for (const consumerId of consumersByService.get(service) ?? []) {
          if (!restartedSet.has(consumerId)) {
            restartedSet.add(consumerId)
            cascadeQueue.push(consumerId)
          }
        }
      }
    }

    for (const service of uniqueSorted(directChangedServices)) {
      processAffectedService(service)
    }

    // Propagate transitive cascade for restarted generation-captured consumers.
    cascadeQueue.sort(compareText)
    while (cascadeQueue.length > 0) {
      const nodeId = cascadeQueue.shift()!
      const node = nodeById.get(nodeId)
      if (!node) continue
      for (const providedService of node.provides) {
        processAffectedService(providedService)
      }
    }

    // A consumer that is itself restarting (directly changed or hit by a
    // generation-captured cascade) cannot be listed as protected.
    for (const restarting of restartedSet) {
      protectedConsumerSet.delete(restarting)
    }

    const cutoverSlots = [...cutoverSlotMap.values()].sort((left, right) => compareText(left.service, right.service))
    const protectedConsumers = uniqueSorted(protectedConsumerSet)
    const restartedEntries = uniqueSorted(restartedSet)

    const hasCascadeBeyondDirect = restartedEntries.some(id => !directlyRestarted.has(id))
    const hasNonCutoverDirectService = [...directChangedServices].some(
      service => !cutoverSlotMap.has(service),
    )

    let mode: TransitionMode
    if (shellRebootTriggers.length > 0) {
      mode = 'shell-reboot-233'
    } else if (cutoverSlots.length > 0 && !hasCascadeBeyondDirect && !hasNonCutoverDirectService) {
      mode = 'slot-cutover'
    } else {
      mode = 'cordis-cascade-reload'
    }

    const fileDigests = canonicalizeFileDigests(request.fileDigests)
    const contentDigest = digestOfFileMap(fileDigests)
    const selectedChangeIds = request.selectedChangeIds?.length
      ? uniqueSorted(request.selectedChangeIds)
      : undefined

    const canonicalPayload = {
      mode,
      changedTargets,
      decisions,
      cutoverSlots,
      protectedConsumers,
      restartedEntries,
      shellRebootTriggers,
      ...(fileDigests !== undefined ? { fileDigests, contentDigest } : {}),
      ...(selectedChangeIds !== undefined ? { selectedChangeIds } : {}),
    }
    const planId = `plan-${sha256Hex(JSON.stringify(canonicalPayload)).slice(0, 16)}`
    const plan: TransitionPlan = {
      planId,
      ...canonicalPayload,
    }
    this._plans.set(planId, plan)
    return plan
  }

  /**
   * Record a perceived change into the pending ledger without executing any
   * reload or restart, recomputing the aggregate {@link TransitionPlan}.
   */
  recordPendingChange(input: RecordPendingChangeInput): PendingChangeEvent {
    const existing = this._pending.get(input.target)
    const mergedFiles = uniqueSorted([
      ...(existing?.files ?? []),
      ...(input.files ?? []),
    ])
    const mergedDigestMap = input.fileDigests || existing?.fileDigests
      ? canonicalizeFileDigests({
          ...(existing?.fileDigests ?? {}),
          ...(input.fileDigests ?? {}),
        })
      : undefined
    const contentDigest = digestOfFileMap(mergedDigestMap)
    const id = contentDigest !== undefined
      ? `chg-${sha256Hex(`${input.target}\0${contentDigest}`).slice(0, 12)}`
      : `chg-${sha256Hex(input.target).slice(0, 12)}`
    const record: PendingChangeRecord = {
      id,
      target: input.target,
      source: input.source ?? existing?.source ?? 'manual',
      files: mergedFiles,
      ...(mergedDigestMap !== undefined ? { fileDigests: mergedDigestMap, contentDigest } : {}),
      detectedAt: existing?.detectedAt ?? Date.now(),
      ...(input.metadata || existing?.metadata
        ? { metadata: { ...(existing?.metadata ?? {}), ...(input.metadata ?? {}) } }
        : {}),
    }
    this._pending.set(input.target, record)

    if (input.decisions?.length) {
      this._pendingDecisions = canonicalizeDecisions([...this._pendingDecisions, ...input.decisions])
    }
    if (input.shellCoreTargets?.length) {
      for (const target of input.shellCoreTargets) {
        this._pendingShellCoreTargets.add(target)
      }
    }
    if (input.targetServices) {
      for (const [target, services] of Object.entries(input.targetServices)) {
        this._pendingTargetServices[target] = uniqueSorted([
          ...(this._pendingTargetServices[target] ?? []),
          ...services,
        ])
      }
    }

    const pendingChanges = this.getPendingChanges()
    const plan = this._planFromPendingRecords(pendingChanges)
    this._pendingPlan = plan

    const event: PendingChangeEvent = { pendingChanges, plan }
    for (const listener of [...this._pendingListeners]) {
      listener(event)
    }
    return event
  }

  private _planFromPendingRecords(records: readonly PendingChangeRecord[]): TransitionPlan {
    const targets = records.map(item => item.target)
    const fileDigests = mergePendingFileDigests(records)
    const selectedChangeIds = records.map(item => item.id)
    const targetServices: Record<string, string[]> = Object.create(null)
    for (const target of targets) {
      const services = this._pendingTargetServices[target]
      if (services?.length) {
        targetServices[target] = [...services]
      }
    }
    return this.planTransition({
      changedTargets: targets,
      decisions: this._pendingDecisions,
      shellCoreTargets: [...this._pendingShellCoreTargets],
      targetServices,
      ...(fileDigests !== undefined ? { fileDigests } : {}),
      ...(selectedChangeIds.length > 0 ? { selectedChangeIds } : {}),
    })
  }

  /** Return all currently pending changes sorted deterministically by target. */
  getPendingChanges(): readonly PendingChangeRecord[] {
    return [...this._pending.values()].sort((left, right) => compareText(left.target, right.target))
  }

  /** Return the latest aggregate {@link TransitionPlan} for pending changes, if any. */
  getPendingPlan(): TransitionPlan | undefined {
    return this._pendingPlan
  }

  /** Return a previously computed {@link TransitionPlan} by its `planId`, if known. */
  getPlan(planId: string): TransitionPlan | undefined {
    return this._plans.get(planId)
  }

  /** Return dynamic shell-core target rules currently registered in the pending ledger, sorted canonically. */
  getPendingShellCoreTargets(): readonly string[] {
    return uniqueSorted(this._pendingShellCoreTargets)
  }

  /**
   * Compute an order-independent {@link TransitionPlan} for a selected subset
   * of currently pending changes (matched by `PendingChangeRecord.id` or `target`).
   */
  planPendingSubset(selectedChangeIds: readonly string[]): TransitionPlan {
    const requested = uniqueSorted(selectedChangeIds.map(id => id.trim()).filter(Boolean))
    if (requested.length === 0) {
      throw new Error('selectedChangeIds must contain at least one pending change id or target')
    }
    const byId = new Map<string, PendingChangeRecord>()
    for (const record of this._pending.values()) {
      byId.set(record.id, record)
    }

    const matchedTargets = new Set<string>()
    const missing: string[] = []
    for (const selector of requested) {
      const byRecordId = byId.get(selector)
      if (byRecordId) {
        matchedTargets.add(byRecordId.target)
        continue
      }
      const byTarget = this._pending.get(selector)
      if (byTarget) {
        matchedTargets.add(byTarget.target)
        continue
      }
      missing.push(selector)
    }
    if (missing.length > 0) {
      throw new Error(`unknown pending change selection: ${missing.join(', ')}`)
    }

    const selectedTargets = uniqueSorted(matchedTargets)
    const selectedRecords = selectedTargets
      .map(target => this._pending.get(target))
      .filter((record): record is PendingChangeRecord => record !== undefined)
    return this._planFromPendingRecords(selectedRecords)
  }

  /** Clear the pending change ledger. */
  clearPendingChanges(): void {
    this._pending.clear()
    this._pendingDecisions = []
    this._pendingShellCoreTargets.clear()
    this._pendingTargetServices = Object.create(null)
    this._pendingPlan = undefined
    const event: PendingChangeEvent = { pendingChanges: [], plan: undefined }
    for (const listener of [...this._pendingListeners]) {
      listener(event)
    }
  }

  /** Subscribe to pending-change ledger updates. */
  onPendingChange(listener: (event: PendingChangeEvent) => void): () => void {
    this._pendingListeners.add(listener)
    return () => {
      this._pendingListeners.delete(listener)
    }
  }

  /** Register a default executor (e.g. HMR) used when `applyTransition` omits `options.executor`. */
  setDefaultExecutor(executor: ((plan: TransitionPlan) => Promise<void> | void) | undefined): void {
    this._defaultExecutor = executor
  }

  /**
   * Execute an explicitly confirmed {@link TransitionPlan} by its `planId`.
   *
   * - `slot-cutover`: runs inside `slots.runAtomicCutover` so consumers stay alive with zero restarts.
   * - `cordis-cascade-reload`: performs honest reload (protecting any mixed `operation-captured` slots).
   * - `shell-reboot-233`: writes a structured Bot-style continuation checkpoint JSON (`exitCode: 233`)
   *   and invokes the controlled exit handler (defaulting to `process.exit(233)`).
   */
  async applyTransition(
    planId: string,
    options: ApplyTransitionOptions = {},
  ): Promise<ApplyTransitionResult> {
    let plan: TransitionPlan | undefined
    if (options.selectedChangeIds !== undefined) {
      let basePlan: TransitionPlan | undefined
      if (planId) {
        basePlan = this._plans.get(planId)
        if (!basePlan) {
          throw new Error(`unknown transition plan "${planId}"`)
        }
      }
      plan = this.planPendingSubset(options.selectedChangeIds)
      if (basePlan?.selectedChangeIds && plan.selectedChangeIds) {
        const allowedIds = new Set(basePlan.selectedChangeIds)
        const driftedIds = plan.selectedChangeIds.filter(id => !allowedIds.has(id))
        if (driftedIds.length > 0) {
          const mismatches = findDigestMismatches(
            basePlan.fileDigests,
            plan.fileDigests,
            plan.fileDigests ? new Set(Object.keys(plan.fileDigests)) : undefined,
          )
          throw new TransitionDigestMismatchError(
            `transition plan "${planId}" does not match selected pending change revisions (${driftedIds.join(', ')})`,
            mismatches,
          )
        }
      }
      if (basePlan?.fileDigests && plan.fileDigests) {
        const mismatches = findDigestMismatches(
          basePlan.fileDigests,
          plan.fileDigests,
          new Set(Object.keys(plan.fileDigests)),
        )
        if (mismatches.length > 0) {
          throw new TransitionDigestMismatchError(
            `transition plan "${planId}" is stale for selected changes: ${mismatches.map(m => `${m.file} (${m.expected.slice(0, 12)} != ${m.actual.slice(0, 12)})`).join(', ')}`,
            mismatches,
          )
        }
      }
    } else {
      plan = this._plans.get(planId)
      if (!plan) {
        throw new Error(`unknown transition plan "${planId}"`)
      }
      const currentRecords = plan.changedTargets
        .map(target => this._pending.get(target))
        .filter((record): record is PendingChangeRecord => record !== undefined)
      if (plan.fileDigests && plan.selectedChangeIds && currentRecords.length !== plan.selectedChangeIds.length) {
        throw new TransitionDigestMismatchError(`transition plan "${planId}" has expired`, [])
      }
      if (plan.selectedChangeIds && currentRecords.length > 0) {
        const allowedIds = new Set(plan.selectedChangeIds)
        const drifted = currentRecords.filter(record => !allowedIds.has(record.id))
        if (drifted.length > 0) {
          const currentDigests = mergePendingFileDigests(drifted)
          const mismatches = findDigestMismatches(plan.fileDigests, currentDigests)
          throw new TransitionDigestMismatchError(
            `transition plan "${planId}" is stale for targets: ${drifted.map(r => r.target).join(', ')}`,
            mismatches,
          )
        }
      }
      if (plan.fileDigests) {
        const currentDigests = mergePendingFileDigests(currentRecords)
        const mismatches = findDigestMismatches(plan.fileDigests, currentDigests)
        if (mismatches.length > 0) {
          throw new TransitionDigestMismatchError(
            `transition plan "${planId}" is stale: ${mismatches.map(m => `${m.file} (${m.expected.slice(0, 12)} != ${m.actual.slice(0, 12)})`).join(', ')}`,
            mismatches,
          )
        }
      }
    }

    const shouldClear = options.clearPending !== false

    if (plan.mode === 'shell-reboot-233') {
      const reason = plan.shellRebootTriggers.map(t => t.reason).join('; ')
        || 'shell-core transition requires process reboot (exit 233)'
      const checkpoint: ShellRebootCheckpoint = {
        version: 1,
        exitCode: 233,
        planId: plan.planId,
        mode: 'shell-reboot-233',
        changedTargets: [...plan.changedTargets],
        reason,
        triggers: [...plan.shellRebootTriggers],
        timestamp: new Date().toISOString(),
        activeSessions: [...(options.activeSessions ?? [])],
      }

      if (options.checkpointPath) {
        const [{ mkdirSync, writeFileSync }, { dirname }] = await Promise.all([
          import('node:fs'),
          import('node:path'),
        ])
        mkdirSync(dirname(options.checkpointPath), { recursive: true })
        writeFileSync(options.checkpointPath, JSON.stringify(checkpoint, null, 2) + '\n', 'utf8')
      }

      if (shouldClear) {
        this._clearAppliedTargets(plan)
      }

      if (options.onExit) {
        await options.onExit(233, checkpoint)
      } else if (typeof process !== 'undefined' && typeof process.exit === 'function') {
        process.exit(233)
      }

      return {
        planId: plan.planId,
        mode: 'shell-reboot-233',
        status: 'rebooting-233',
        cutovers: [],
        protectedConsumers: [],
        restartedEntries: [...plan.restartedEntries],
        ...(options.checkpointPath ? { checkpointPath: options.checkpointPath } : {}),
        checkpoint,
        exitCode: 233,
      }
    }

    const executor = options.executor ?? this._defaultExecutor
    let cutovers: readonly SlotCutoverEvent[] = []
    let protectedConsumers: readonly string[] = []

    if (plan.mode === 'slot-cutover' || plan.cutoverSlots.length > 0) {
      const outcome = await this.slots.runAtomicCutover(async () => {
        if (executor) {
          await executor(plan)
        }
      })
      cutovers = outcome.cutovers
      protectedConsumers = outcome.protectedConsumers.length > 0
        ? outcome.protectedConsumers
        : [...plan.protectedConsumers]
    } else if (executor) {
      await executor(plan)
    }

    if (shouldClear) {
      this._clearAppliedTargets(plan)
    }

    return {
      planId: plan.planId,
      mode: plan.mode,
      status: 'applied',
      cutovers,
      protectedConsumers,
      restartedEntries: [...plan.restartedEntries],
    }
  }

  private _clearAppliedTargets(plan: TransitionPlan): void {
    let changed = false
    for (const target of plan.changedTargets) {
      const current = this._pending.get(target)
      if (current && plan.selectedChangeIds && !plan.selectedChangeIds.includes(current.id)) continue
      if (this._pending.delete(target)) {
        changed = true
      }
      this._pendingShellCoreTargets.delete(target)
      delete this._pendingTargetServices[target]
    }
    if (!changed) return
    if (this._pending.size === 0) {
      this._pendingDecisions = []
      this._pendingShellCoreTargets.clear()
      this._pendingPlan = undefined
    } else {
      this._pendingPlan = this._planFromPendingRecords(this.getPendingChanges())
    }
    const event: PendingChangeEvent = {
      pendingChanges: this.getPendingChanges(),
      plan: this._pendingPlan,
    }
    for (const listener of [...this._pendingListeners]) {
      listener(event)
    }
  }

  private _matchShellCoreRule(target: string, rules: ReadonlySet<string>): string | undefined {
    const normalized = target.replace(/\\/g, '/')
    if (rules.has(normalized)) return normalized
    for (const rule of [...rules].sort(compareText)) {
      if (normalized === rule || normalized.endsWith(`/${rule}`) || normalized.includes(`/${rule}/`)) {
        return rule
      }
    }
    for (const pattern of SHELL_PATH_PATTERNS) {
      if (normalized.includes(pattern)) return pattern
    }
    return undefined
  }

  private _isServiceInStore(name: string): boolean {
    const store = this.rootCtx.reflect.store
    for (const key of Object.getOwnPropertySymbols(store)) {
      if (store[key]?.name === name) return true
    }
    return false
  }

  private _collectFactorNodes(): FactorNode[] {
    const byId = new Map<string, {
      aliases: Set<string>
      provides: Set<string>
      injects: Set<string>
    }>()

    const addFiber = (fiber: Fiber) => {
      if (fiber.uid === null) return
      const id = getLogicalFiberId(fiber)
      let entry = byId.get(id)
      if (!entry) {
        entry = { aliases: new Set(), provides: new Set(), injects: new Set() }
        byId.set(id, entry)
      }
      const loaderEntry = (fiber as { entry?: { id?: string; options?: { name?: string } } }).entry
      if (loaderEntry?.id) entry.aliases.add(loaderEntry.id)
      if (loaderEntry?.options?.name) entry.aliases.add(loaderEntry.options.name)
      if (fiber.runtime?.name) entry.aliases.add(fiber.runtime.name)

      for (const provision of fiber.provisions) {
        entry.provides.add(provision.name)
      }
      for (const service of Object.keys(fiber.inject)) {
        entry.injects.add(service)
      }
    }

    for (const runtime of this.rootCtx.registry.values()) {
      for (const fiber of runtime.fibers) {
        addFiber(fiber)
      }
    }

    // Also inspect root provisions directly attached to root fiber (if any)
    const store = this.rootCtx.reflect.store
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (!impl || impl.ctx.fiber.uid !== 0) continue
      const id = `root:${impl.name}`
      let entry = byId.get(id)
      if (!entry) {
        entry = { aliases: new Set([impl.name]), provides: new Set([impl.name]), injects: new Set() }
        byId.set(id, entry)
      }
    }

    return [...byId.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([id, data]): FactorNode => ({
        id,
        aliases: data.aliases,
        provides: uniqueSorted(data.provides),
        injects: uniqueSorted(data.injects),
      }))
  }
}
