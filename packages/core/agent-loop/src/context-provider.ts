import type {
  AssistantMessage,
  Message,
  TokenUsage,
  ToolResultMessage,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

export interface ContextPrepareStepInput {
  readonly sessionId: SessionId
  /** Stable identifier for the current turn execution run. */
  readonly runId?: string
  /** Explicit turn-bound write cursor carried across steps in this run. */
  readonly cursorId?: string
  /** Optional idempotency key for this step's prepare phase (e.g. runId:sN). */
  readonly prepareKey?: string
  readonly cwd?: string
  readonly turn: number
  readonly step: number
  readonly renderedSystemPrompt: string
  readonly runtimeContext?: UserMessage
  readonly newUserMessages: readonly UserMessage[]
  /** Ordered messages admitted to the session on this step (including host context injections & runtime-context snapshots). */
  readonly admittedMessages?: readonly Message[]
  /** Message IDs claimed from the inbox that woke/triggered this turn (maps to native turn-trigger). */
  readonly wakingMessageIds?: readonly string[]
  /** Prior derived session messages before this step's new user messages (used on initial takeover / fork seeding). */
  readonly seedMessages?: readonly Message[]
  /** Durable host lineage metadata for fork/subagent sessions. */
  readonly lineage?: {
    readonly parentSessionId?: string
    readonly isSeeded?: boolean
  }
}

export interface ContextPrepareStepReceipt {
  readonly runId?: string
  readonly cursorId: string
  readonly revision: number
  readonly addedPlacementIds: readonly string[]
  readonly addedNodeIds: readonly string[]
}

export interface ContextPrepareStepOutput {
  /** Advanced write cursor after admitting this step's inputs, propagated immediately to materialize & onStepCommitted. */
  readonly cursorId: string
  /** Workspace revision observed after prepareStep completes. */
  readonly revision: number
  /** Receipt summarizing placements/nodes admitted during this prepareStep call. */
  readonly receipt: ContextPrepareStepReceipt
}

export interface ContextMaterializeInput {
  readonly sessionId: SessionId
  readonly runId?: string
  readonly turn: number
  readonly step: number
  /** Optional turn-bound cursor captured from prepareStep or an earlier step in this same turn. */
  readonly cursorId?: string
  readonly renderedSystemPrompt: string
  readonly runtimeContext?: UserMessage
  readonly provider: string
  readonly model: string
}

export interface ContextMaterializeOutput {
  readonly messages: readonly Message[]
  readonly cursorId: string
  readonly prefixHashes: readonly string[]
}

export interface ContextToolEventMeta {
  readonly meta?: unknown
  readonly error?: unknown
  readonly content?: readonly unknown[]
}

export interface ContextStepCommitInput {
  readonly sessionId: SessionId
  readonly runId?: string
  readonly turn: number
  readonly step: number
  readonly cursorId: string
  /** Durable idempotency key derived from session event identity (e.g. session:turn:step:seq). */
  readonly commitKey?: string
  readonly attemptId?: string
  readonly provider: string
  readonly model: string
  readonly requestMessages: readonly Message[]
  readonly prefixHashes: readonly string[]
  readonly toolNames: readonly string[]
  readonly assistant: AssistantMessage
  readonly toolResults: readonly ToolResultMessage[]
  readonly toolEventMeta?: Readonly<Record<string, ContextToolEventMeta>>
  readonly usage?: TokenUsage
  readonly finishReason: string
  readonly interrupted?: boolean
  readonly startedAt: number
  readonly finishedAt: number
}

export interface ContextStepCommitOutput {
  /** Cursor resulting from committing this step, propagated to subsequent steps/retries in the same turn. */
  readonly nextCursorId?: string
}

export interface ContextTurnEndInput {
  readonly sessionId: SessionId
  readonly runId?: string
  readonly turn: number
  readonly reason: {
    readonly kind: string
    readonly [key: string]: unknown
  }
  /** Final cursor tracked across steps in this turn, when at least one step materialized/committed. */
  readonly cursorId?: string
  readonly startedAt: number
  readonly finishedAt: number
}

/** Why the context owner is asked to reduce its working history. */
export type ContextCompactionTrigger = 'manual' | 'pressure' | 'context-overflow'

/** Session and cancellation scope for provider-owned compaction. */
export interface ContextCompactSessionInput {
  readonly sessionId: SessionId
  readonly trigger: ContextCompactionTrigger
  readonly signal: AbortSignal
}

/** Completed provider-owned folds; a non-positive count means no progress. */
export interface ContextCompactSessionOutput {
  readonly foldedCount: number
  readonly freedTokens?: number
  readonly summary?: string
}

/**
 * Optional Cordis service seam allowing an out-of-tree context manager (e.g. dsh-context-os)
 * to own mutable working context & independent run traces while reusing DSH's agent-loop and tools.
 */
export interface ContextProvider {
  handlesSession(sessionId: SessionId): boolean
  /** Select the history owner independently of step admission. Only manual calls may forward a command. */
  resolveCompaction?(
    sessionId: SessionId, provider: string, manual: boolean,
  ): Promise<'provider' | 'native' | 'external' | 'unsupported' | 'unavailable'>
  /**
   * Reduce provider-owned history without replacing the native session surface.
   * @param input - session, trigger, and operation cancellation signal.
   * @returns completed folds, or `null` when no useful reduction is available.
   */
  compactSession?(
    input: ContextCompactSessionInput,
  ): Promise<ContextCompactSessionOutput | null> | ContextCompactSessionOutput | null
  prepareStep(input: ContextPrepareStepInput): Promise<ContextPrepareStepOutput | void> | ContextPrepareStepOutput | void
  materialize(input: ContextMaterializeInput): Promise<ContextMaterializeOutput> | ContextMaterializeOutput
  onStepCommitted(input: ContextStepCommitInput): Promise<ContextStepCommitOutput | void> | ContextStepCommitOutput | void
  onTurnEnded?(input: ContextTurnEndInput): Promise<void> | void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    contextProvider?: ContextProvider
  }
}
