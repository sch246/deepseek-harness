/** Content metadata and prepared publication owned by native tab transactions. */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId, PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import type { SidebarRightTarget } from './focus.ts'
import type { SidebarRightOpenRequest, SidebarRightRequestOptions, SidebarRightOpenResult } from './service.ts'
import type { TabOccurrence } from './tab-domain.ts'

/** Native placement selected by a prepared planner, before synchronous publication. */
export interface SidebarRightContentDestination {
  readonly groupId: SidebarRightLayoutGroupId
  readonly sourceSessionId: SessionId
  readonly tabId: TabId
  readonly paneId: PaneId
}

/** Serializable content checkpoint; source identity remains a native record field. */
export interface SidebarRightContentCheckpoint {
  readonly metadata: JsonValue
  readonly title?: string
  readonly resourceMissing?: boolean
}

/** One proposed navigation, including an explicit source change when required. */
export interface SidebarRightContentNavigation extends SidebarRightContentCheckpoint {
  readonly sourceSessionId?: SessionId
  /** Explicitly pinning also removes preview status; omission preserves both fields. */
  readonly pin?: boolean
  /** Expand and select the captured tab with its content commit; omission preserves selection. */
  readonly reveal?: boolean
}

/** A prepared in-memory participant; rollback restores captured state after a partial apply failure. */
export interface SidebarRightPreparedPublication {
  /** @param destination - native planner's actual committed identity; apply is synchronous, nonreentrant and performs no I/O. */
  apply(destination: SidebarRightContentDestination): void
  /** Restore captured feature state synchronously without deleting drafts or performing I/O. */
  rollback(): void
}

/** One retained content destination, including its exact source. */
export interface SidebarRightContentHistoryEntry extends SidebarRightContentCheckpoint {
  readonly sourceSessionId: SessionId
}

/** Legacy persisted tab history accepted on read; live navigation belongs to the native group. */
export interface SidebarRightContentHistory {
  readonly entries: readonly SidebarRightContentHistoryEntry[]
  readonly cursor: number
}

/** Arguments captured before waiting for native selected ownership. */
export interface SidebarRightNavigationOptions {
  readonly target?: SidebarRightTarget
  readonly signal?: AbortSignal
  /** The same request object reuses its native entry promise. */
  readonly request?: object
}

/** Native cancellation and generation validation for asynchronous content preparation. */
export interface SidebarRightNavigation {
  readonly groupId: SidebarRightLayoutGroupId
  readonly sourceSessionId: SessionId
  readonly signal: AbortSignal
  /** @returns whether the captured owner, layout and navigation remain current. */
  current(): boolean
  /**
   * Release preparation from lifecycle observers, including during publication, without writing layout state.
   * @param reason - original cancellation reason; cancellation never deletes a record.
   */
  cancel(reason?: unknown): void
  /** @param target - native destination to claim. @returns whether its current occurrence is attributable to this request. */
  claim(target: SidebarRightTarget): boolean
  /**
   * Open prepared content using this request's existing native operation.
   * @param request - resource or page and placement.
   * @param options - prepared participant and callbacks; source defaults to the token source.
   * @returns actual committed identity, or unchanged veto/stale outcome.
   */
  open(request: SidebarRightOpenRequest, options?: Omit<SidebarRightRequestOptions, 'signal'>): Promise<SidebarRightOpenResult>
  /**
   * Await source readiness and confirmations, then publish content and one native layout entry.
   * Publication is synchronous and nonreentrant; apply failures restore captured feature state before propagating.
   * @param content - validated metadata and optional source, pin or reveal request.
   * @param publication - reversible in-memory feature publication at the native commit point.
   * @returns the actual committed occurrence, or an unchanged vetoed/stale request.
   */
  commit(content: SidebarRightContentNavigation, publication?: SidebarRightPreparedPublication): Promise<SidebarRightOpenResult>
}

/** Exact source and occurrence offered after native source readiness. */
export interface SidebarRightRestoreContext extends SidebarRightContentDestination {
  readonly metadata: JsonValue | undefined
  readonly occurrence: TabOccurrence
  readonly signal: AbortSignal
}

/** Content lifecycle callbacks retained by the native occurrence owner. */
export interface SidebarRightContentCallbacks {
  /**
   * @param reason - explicit close, replacement or content navigation.
   * @param signal - request cancellation.
   * @returns confirmation before cleanup or publication.
   */
  readonly onClose?: (reason: 'close' | 'replace' | 'navigate', signal: AbortSignal) => boolean | Promise<boolean>
  /** Observe only a committed explicit removal, once; unload and source absence never notify. */
  readonly onClosed?: () => void
  /** Observe one successful readiness and restoration of this occurrence. */
  readonly onRestored?: () => void
  /**
   * @param metadata - retained navigation entry.
   * @param navigation - native preparation and publication request.
   * @returns whether content preparation accepted the entry.
   */
  readonly onNavigate?: (metadata: JsonValue, navigation: SidebarRightNavigation) => boolean | Promise<boolean>
}

/** Cold restoration's prepared in-memory state and lifetime callbacks. */
export interface SidebarRightRestoredContent {
  readonly callbacks: SidebarRightContentCallbacks
  readonly publication?: SidebarRightPreparedPublication
}

/** Native availability of durable feature occurrences; no layout state is stored here. */
export type SidebarRightContentStatus = 'pending' | 'ready' | 'unavailable'

/**
 * Restore feature metadata without duplicating native layout or source ownership.
 * @param context - native source-ready occurrence and its durable metadata.
 * @returns prepared publication and callbacks, or undefined while its feature is unavailable.
 */
export type SidebarRightContentRestorer =
  (context: SidebarRightRestoreContext) => SidebarRightRestoredContent | undefined | Promise<SidebarRightRestoredContent | undefined>
