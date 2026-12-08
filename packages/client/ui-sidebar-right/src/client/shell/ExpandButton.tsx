/**
 * The way into a hidden panel: one button in the conversation header's corner
 * seat, visible only while the panel is collapsed.
 *
 * On mobile devices, the disabled button stays mounted and hidden while the
 * panel is shown, preserving the title's width during the overlay slide.
 * Desktop devices collapse the seat while the panel is shown. It reads native
 * root expansion through injected observables; the header owns no layout store.
 */
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { InjectFace, HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconPanelLeftOutlineRegular, isMobileDevice, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import css from './ExpandButton.module.css'

/** The button's props: the header corner seat, root expansion observables, and copy. */
export type ExpandButtonProps =
  & PropsRuntime<'conversation.session.header.corner'>
  & PropsLocale<'sidebarRight'>
  & InjectFace<{
    hooks: {
      shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
      expanded: HostObservable<boolean | undefined>
      notice: HostObservable<'pending' | 'invalid' | 'unavailable' | undefined>
    }
    expand: () => void
  }>

/** Opens a collapsed panel; when expanded, hides and disables on mobile devices and renders nothing on desktop devices. */
export function ExpandButton({ useExpanded, useNotice, expand, t, useShortcuts }: ExpandButtonProps): ReactNode {
  const shortcut = useShortcuts(entries => entries.find(entry => entry.id === 'sidebar.right.toggle'))
  const expanded = useExpanded(value => value)
  const notice = useNotice(value => value)
  const label = notice === undefined ? t('chrome.expand') : t(`state.${notice}`)
  if (expanded === true && !isMobileDevice()) return null
  return (
    <Tooltip label={label} shortcutKeys={shortcut?.keys} side="bottom" delayMs={500} disabled={expanded === true}>
      <Button
        size="sm"
        className={clsx(css.button, expanded === true && css.expanded)}
        aria-label={notice === undefined ? t('chrome.expandAria') : label}
        aria-keyshortcuts={shortcut?.aria}
        data-sidebar-right-expand
        disabled={expanded !== false}
        onClick={expand}
      >
        <IconPanelLeftOutlineRegular className={css.icon} />
      </Button>
    </Tooltip>
  )
}
