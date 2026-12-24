/** Chat view extensions and the native presentation capabilities supplied to them. */
import type { ComponentType, ReactElement, ReactNode, RefObject } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ConversationGroupData, ConversationGroupedView, GroupKey, GroupSnapshot, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode } from './chat-nodes.ts'
import type { ChatSnapshot, TurnNavigationItem } from './snapshot.ts'
import type { ChatFlowSlotProps, ChatViewSlotProps } from './slots.ts'

/** Native presentation primitives borrowed from the Chat assembly for an extension's lifetime. */
export interface ChatExtensionHostKit {
  readonly components: {
    readonly ChatNodeSeat: typeof import('../chat/ChatNodeSeat.tsx').ChatNodeSeat
    readonly CompactionItem: typeof import('../chat/CompactionItem.tsx').CompactionItem
    readonly MessageIconActions: typeof import('../chat/MessageIconActions.tsx').MessageIconActions
    readonly RunningStatus: typeof import('../chat/RunningStatus.tsx').RunningStatus
    readonly PendingSteeringBubble: typeof import('../chat/MessageItem.tsx').PendingSteeringBubble
    readonly PendingSubmissionBubble: typeof import('../chat/MessageItem.tsx').PendingSubmissionBubble
  }
  readonly utils: {
    readonly isRunningTool: typeof import('./chat-nodes.ts').isRunningTool
    readonly processActivity: typeof import('../conversation-nodes/process-activity.ts').processActivity
    readonly contextForm: typeof import('../conversation-nodes/event-projection.ts').contextForm
    readonly contextProducer: typeof import('../conversation-nodes/event-projection.ts').contextProducer
    readonly markdownLabels: typeof import('../markdown-labels.ts').markdownLabels
    readonly formatRunDuration: typeof import('../chat/message-chrome.ts').formatRunDuration
    readonly bindControlledDisclosure: typeof import('../chat/use-disclosure.ts').bindControlledDisclosure
    readonly PartialArguments: typeof import('@deepseek-ai/dsh-util-values').PartialArguments
  }
  readonly styles: {
    readonly messageIconActions: Readonly<Record<string, string>>
    readonly messageItem: Readonly<Record<string, string>>
    readonly turnProcessNodeView: Readonly<Record<string, string>>
  }
}

/** Live view data supplied equally to every registered wrapper. */
export interface ChatViewExtensionInput {
  readonly sessionId: SessionId
  readonly running: boolean
  readonly blank: boolean
  readonly sessionRow: unknown
  readonly agentPreset: unknown
  readonly chatSnapshot: ChatSnapshot
  readonly entries: readonly RenderEntry[]
  readonly order: readonly string[]
  readonly groupedChat: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined
  readonly turnNavigationItems: readonly TurnNavigationItem[]
}

/** Alternate reading anchors and explicit native scroll-policy overrides. */
export interface ChatViewExtensionScrollOverride {
  readonly order: readonly string[]
  readonly lastKey: string | null
  readonly turns: readonly TurnNavigationItem[]
  readonly disableHistoryPaging?: boolean
  readonly disableDeferCollapse?: boolean
  readonly firstSeq?: number | null
  /** Incrementing token requesting the host scroll controller to release tail-follow ownership before reconciling layout. */
  readonly releaseFollowToken?: number
}

/** Branch-filtered projection of native rows and their navigation anchors. */
export interface ChatViewExtensionRawFilter {
  readonly entries: readonly RenderEntry[]
  readonly order: readonly string[]
  readonly railItems: readonly import('../chat/turn-rail-items.ts').TurnRailItem[]
  readonly loadedTurns: readonly TurnNavigationItem[]
  readonly filteredGroups?: ReadonlyMap<GroupKey, GroupSnapshot<ConversationGroupData<'chat'>>>
  readonly filteredNodes?: ReadonlyMap<string, ChatNode>
}

/** Live navigation and scroll container inputs supplied to an optional custom navigator rail. */
export interface ChatViewNavigatorSlotProps {
  readonly items: readonly import('../chat/turn-rail-items.ts').TurnRailItem[]
  readonly activeTurn: number | null
  readonly busyTurn: number | null
  readonly initialized: boolean
  readonly onNavigate: (item: import('../chat/turn-rail-items.ts').TurnRailItem) => void
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>
  readonly flowColumnRef: RefObject<HTMLDivElement | null>
  readonly t: ChatViewSlotProps['t']
}

/** Optional view replacements; omitted fields retain native behavior. */
export interface ChatViewExtensionOverride {
  readonly hasFloatingBar?: boolean
  readonly renderFloatingBar?: () => ReactNode
  readonly renderFlow?: (flowProps: ChatFlowSlotProps, hostKit: ChatExtensionHostKit) => ReactNode
  readonly renderNavigator?: (props: ChatViewNavigatorSlotProps, hostKit: ChatExtensionHostKit) => ReactNode
  readonly scrollOverride?: ChatViewExtensionScrollOverride | null
  readonly rawFilter?: ChatViewExtensionRawFilter | null
  readonly hideLoadOlder?: boolean
}

/** Wrapper inputs; children receives null while this extension is inactive. */
export interface ChatViewExtensionWrapperProps {
  readonly input: ChatViewExtensionInput
  readonly hostKit: ChatExtensionHostKit
  readonly children: (override: ChatViewExtensionOverride | null) => ReactElement
}

/** Stable wrapper identity and ascending priority; equal priorities retain registration order. */
export interface ChatViewExtension {
  readonly id: string
  readonly priority?: number
  readonly Wrapper: ComponentType<ChatViewExtensionWrapperProps>
}

/** Observable extension roster owned by one Chat plugin application. */
export interface ChatExtensionRegistry {
  readonly extensions: ObservableSnapshot<readonly ChatViewExtension[]>
  /**
   * Register or replace an id without moving its equal-priority position.
   * @param extension - Wrapper and ordering metadata.
   * @returns idempotent disposer that removes only this registration, never its replacement.
   */
  register(extension: ChatViewExtension): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Chat view wrappers; consumers own registration disposers through their plugin effects. */
    uiChatExtensions: ChatExtensionRegistry
  }
}

/**
 * Create an independently owned, synchronously published extension registry.
 * @returns registry with stable observable identity and replacement-safe disposal.
 */
export function createChatExtensionRegistry(): ChatExtensionRegistry {
  const extensions = createSnapshotStore<readonly ChatViewExtension[]>([])
  const registrations = new Map<string, { readonly extension: ChatViewExtension }>()
  const publish = (): void => {
    extensions.set([...registrations.values()].map(item => item.extension)
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)))
  }
  return {
    extensions,
    register(extension) {
      const registration = { extension }
      registrations.set(extension.id, registration)
      publish()
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        if (registrations.get(extension.id) !== registration) return
        registrations.delete(extension.id)
        publish()
      }
    },
  }
}
