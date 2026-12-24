/** Recorded Turn triggers and compact manual-continuation receipts. */
import { useId, useState, type ComponentType } from 'react'
import {
  LeadingHandle, IconAgentPresetOutlineRegular, IconClockOutlineRegular, IconBranchOutlineRegular,
  IconChevronDownOutlineRegular, IconContextInjectionOutlineRegular, IconCordisPluginOutlineRegular,
  IconGoalOutlineRegular, IconGlobeOutlineRegular, IconPaperPlaneOutlineRegular, IconQueueOutlineRegular,
  IconUsersOutlineRegular, IconPlayOutlineRegular, type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import { formatMessageClock } from './message-chrome.ts'
import { NoticeBody } from './ContextBody.tsx'
import { turnTriggerDetails, type TurnTriggerIcon } from './turn-trigger.ts'
import css from './TurnTriggerNodeView.module.css'

const TRIGGER_ICONS: Record<TurnTriggerIcon, ComponentType<IconProps>> = {
  continue: IconPlayOutlineRegular,
  request: IconContextInjectionOutlineRegular,
  goal: IconGoalOutlineRegular,
  agent: IconPaperPlaneOutlineRegular,
  team: IconAgentPresetOutlineRegular,
  subagent: IconUsersOutlineRegular,
  github: IconBranchOutlineRegular,
  webhook: IconGlobeOutlineRegular,
  schedule: IconClockOutlineRegular,
  job: IconQueueOutlineRegular,
  plugin: IconCordisPluginOutlineRegular,
}

/** Render recorded trigger attribution above the whole-Turn disclosure. */
export function TurnTriggerNodeView({
  node, t, disclosureOpen, onDisclosureOpenChange, leadingHandle,
}: Pick<ChatNodeViewProps<'turn-trigger'>, 'node' | 't' | 'disclosureOpen' | 'onDisclosureOpenChange' | 'leadingHandle'>) {
  const [localOpen, setLocalOpen] = useState(false)
  const isControlled = disclosureOpen !== undefined
  const open = isControlled ? disclosureOpen : localOpen
  const bodyId = useId()
  const details = turnTriggerDetails(node.data)
  const TriggerIcon = TRIGGER_ICONS[details.icon]
  if (details.compact) return (
    <div className={css.continuation} data-generation-continuation style={leadingHandle?.style}
      data-leading-handle-root={leadingHandle !== undefined ? '' : undefined}>
      {leadingHandle !== undefined ? <LeadingHandle icon={<TriggerIcon size={14} />} handle={leadingHandle} />
        : <span className={css.icon} aria-hidden><TriggerIcon size={14} /></span>}
      <span>{t(details.title)}</span>
    </div>
  )
  const date = new Date(node.data.time)
  const time = formatMessageClock(node.data.time, t)
  const toggleOpen = () => {
    const next = !open
    if (!isControlled) setLocalOpen(next)
    onDisclosureOpenChange?.(next)
  }
  return (
    <section className={css.root} data-turn-trigger style={leadingHandle?.style}
      data-leading-handle-root={leadingHandle !== undefined ? '' : undefined}>
      {leadingHandle !== undefined && <LeadingHandle icon={<TriggerIcon size={14} />} handle={leadingHandle} />}
      <button className={css.header} type="button" aria-expanded={open} aria-controls={bodyId} onClick={toggleOpen}>
        {leadingHandle === undefined && <span className={css.icon} aria-hidden><TriggerIcon size={14} /></span>}
        <span className={css.title}>{t(details.title)}</span>
        <time className={css.time} dateTime={date.toISOString()}>{time}</time>
        <IconChevronDownOutlineRegular size={12} className={open ? css.openChevron : css.chevron} />
      </button>
      {open && <div id={bodyId} className={css.body}>
        <p className={css.explanation}>{t('message.trigger.explanation')}</p>
        <div className={css.content}><NoticeBody content={node.data.content} source={node.data.source} t={t} /></div>
      </div>}
    </section>
  )
}
