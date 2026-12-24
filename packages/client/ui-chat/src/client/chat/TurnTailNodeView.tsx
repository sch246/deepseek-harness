import { memo } from 'react'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatNodeViewProps, PerformanceUsageInjected, TurnTailOwnerProps } from '../contract/slots.ts'
import { MessageIconActions } from './MessageIconActions.tsx'
import { TurnUsagePanel } from './TurnUsagePanel.tsx'
import { assistantText } from './turn-assistant.ts'
import { hasAssistantReplyContent } from '../contract/assistant-content.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import css from './TurnTailNodeView.module.css'

type TurnTailNodeViewProps = ChatNodeViewProps<'turn-tail'>
  & PropsRenderSlots<'conversation.chat.turnTail' | 'conversation.chat.assistant-actions'>
  & InjectFace<PerformanceUsageInjected>

function lastContent(snapshot: ChatSnapshot, turn: number, skipWarning: boolean): ChatNode | undefined {
  const keys = snapshot.locations.getTurn(turn)
  for (let index = keys.length - 1; index >= 0; index--) {
    const node = snapshot.nodes.get(keys[index] as string) as ChatNode | undefined
    if (node === undefined || node.kind === 'turn-tail' || node.kind === 'turn-process'
      || (skipWarning && node.kind === 'turn-max-tokens')) continue
    return node
  }
  return undefined
}

/** Turn-local actions and feature tail over the Location index, independent of Assistant placement. */
export const TurnTailNodeView = memo(function TurnTailNodeView({
  node, openFile, forkAt, renderSlot, t, useAccess, useChat, usePerformanceUsage,
  leadingTailActions, extraTailActions, trailingTailActions, fallbackUsageAction, tailActionsReveal,
}: TurnTailNodeViewProps) {
  const detailed = usePerformanceUsage(mode => mode) === 'detailed'
  const forkAllowed = useAccess('session/fork')
  const data = node.data
  const hasLaterChatNode = useChat(snapshot =>
    data.seq > 0 && (lastContent(snapshot, data.turn, true)?.anchorSeq ?? -1) > (data.closing?.finalNode.seq ?? data.seq))
  const endsWithResponse = useChat((snapshot) => {
    if (data.turn <= 0 || snapshot.timeline.turnOrder.at(-1) !== data.turn) return false
    const last = lastContent(snapshot, data.turn, false)
    const block = last?.kind === 'assistant-step' ? last.data.blocks.findLast(candidate =>
      (candidate.kind !== 'text' && candidate.kind !== 'reasoning') || candidate.text.trim() !== '') : undefined
    return block !== undefined && hasAssistantReplyContent([block])
  })
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const isSyntheticTail = turn === undefined
    && (leadingTailActions !== undefined || extraTailActions !== undefined || trailingTailActions !== undefined
      || fallbackUsageAction !== undefined || tailActionsReveal !== undefined)
  if (turn === undefined && !isSyntheticTail) return null
  const closing = data.closing
  const tail = turn === undefined
    ? null
    : renderSlot('conversation.chat.turnTail', {
      turn,
      seq: closing?.finalNode.seq ?? data.seq,
      openFile,
    } satisfies TurnTailOwnerProps)
  if (closing === null) return tail === null ? null : <div className={css.root} data-turn-tail={data.turn}>{tail}</div>
  // Interruption-frozen partials carry no messageId, so they address no
  // durable message and contribute no per-message actions.
  const messageId = closing.finalNode.messageId
  const assistantActions = messageId === undefined
    ? null
    : renderSlot('conversation.chat.assistant-actions', { messageId })
  const combinedExtraActions = extraTailActions === undefined
    ? assistantActions
    : (
      <>
        {extraTailActions}
        {assistantActions}
      </>
    )
  const canFork = forkAllowed && data.seq > 0
  const reveal = tailActionsReveal ?? (endsWithResponse ? 'always' : 'hover')
  const usageAction = detailed && data.tokenUsage !== undefined
    ? <TurnUsagePanel usage={data.tokenUsage} t={t} />
    : (fallbackUsageAction ?? null)
  return (
    <div
      className={css.root}
      data-turn-tail={data.turn}
      data-actions-reveal={reveal}
    >
      {tail}
      <MessageIconActions
        text={assistantText(closing.blocks)}
        time={closing.time}
        clock="end"
        // The branch action owns boundary resolution: it sends the real
        // turn/end seq it already has, and the Host cuts exactly there.
        onBranch={canFork ? () => { forkAt(data.seq) } : undefined}
        branchUnavailable={data.branchUnavailable || hasLaterChatNode}
        className={css.actions}
        leadingActions={leadingTailActions}
        extraActions={combinedExtraActions}
        trailingActions={trailingTailActions}
        usageAction={usageAction}
        t={t}
      />
    </div>
  )
})
