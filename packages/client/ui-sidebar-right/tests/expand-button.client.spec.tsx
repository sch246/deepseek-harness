// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
/**
 * Mobile devices preserve the header control's identity; desktops release
 * its header space while open. Ownership notices disable expansion without creating a layout.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import * as uiPrimitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { allowAllAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { ExpandButton } from '../src/client/shell/ExpandButton.tsx'
import type { ExpandButtonProps } from '../src/client/shell/ExpandButton.tsx'
import { createSidebarRightStore } from '../src/client/stores.ts'
import { sessionLayoutGroup } from '../src/client/layout-group.ts'

const SESSION = 's-test' as SessionId
const GROUP = sessionLayoutGroup(SESSION)
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const unused = (): never => { throw new Error('This isolated component does not consume framework hooks') }
const standard: GlobalStandardProps & SessionStandardProps = {
  sessionId: SESSION, useSession: unused, useProjection: unused, useConversation: unused,
  useInput: unused, useChat: unused, useTrajectory: unused,
  usePanelInfo: unused, useSessions: unused, useSessionStatus: unused,
  useSessionRetainInfo: unused, useResource: unused, useWorkspaces: unused,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  inputActions: { insertQuote: () => false, captureInsertion: unused, insertText: unused, setDraft: unused, persistDraft: unused,
    addAttachments: unused, removeAttachment: unused, pruneAttachments: unused, submit: unused },
}

/** Mount the button over its real store and an empty shortcut catalog. */
function mountButton(
  shortcuts: readonly ShortcutCatalogEntry[] = [],
  mobile = false,
  notice?: 'pending' | 'invalid' | 'unavailable',
) {
  vi.spyOn(uiPrimitives, 'isMobileDevice').mockReturnValue(mobile)
  const instance = createSidebarRightStore(() => ({ kind: 'guide', title: 'Start' })).create()
  const props: ExpandButtonProps = {
    ...standard,
    useShortcuts: <T,>(selector: (entries: readonly ShortcutCatalogEntry[]) => T): T => selector(shortcuts),
    sessionId: SESSION,
    useNotice: selector => selector(notice),
    useExpanded: (selector) => {
      const snapshot = useSyncExternalStore(listener => instance.subscribe(listener), () => instance.getSnapshot())
      return selector(notice === undefined ? snapshot.byGroup[GROUP]?.layout.expanded ?? false : undefined)
    },
    expand: () => { instance.actions.setExpanded(GROUP, true) },
    t: (key: string) => key,
  }
  const view = render(<ExpandButton {...props} />)
  const control = (): HTMLButtonElement | null => view.container.querySelector('[data-sidebar-right-expand]')
  return { instance, view, control }
}

describe('ExpandButton', () => {
  it.each(['pending', 'invalid', 'unavailable'] as const)('keeps %s ownership visible without creating a layout', (notice) => {
    const { control, instance } = mountButton([], false, notice)
    expect(control()?.getAttribute('aria-label')).toBe(`state.${notice}`)
    expect(control()?.disabled).toBe(true)
    fireEvent.click(control()!)
    expect(instance.getSnapshot().byGroup).toEqual({})
  })

  it('advertises the configured expand binding', async () => {
    const { instance, control, view } = mountButton([{ id: 'sidebar.right.toggle' as never, label: 'Toggle', aliases: [],
      binding: null, keys: ['Ctrl', 'B'], aria: 'Control+B', modified: true, conflicts: [], issue: null }], true)
    expect(control()?.getAttribute('aria-keyshortcuts')).toBe('Control+B')
    fireEvent.pointerEnter(control()!)
    const tooltip = await view.findByRole('tooltip')
    expect(tooltip.textContent).toContain('chrome.expand')
    expect(Array.from(tooltip.querySelectorAll('kbd'), key => key.textContent)).toEqual(['Ctrl', 'B'])
    act(() => { instance.actions.setExpanded(GROUP, true) })
    expect(view.queryByRole('tooltip')).toBeNull()
  })

  it('offers the way in while the session has no surface yet, and asks the panel to expand', () => {
    const { instance, control } = mountButton()
    const button = control()
    if (button === null) throw new Error('expected the expand control')
    expect(button.getAttribute('aria-label')).toBe('chrome.expandAria')
    fireEvent.click(button)
    expect(instance.getSnapshot().byGroup[GROUP]?.layout.expanded).toBe(true)
    expect(control()).toBeNull()
    act(() => { instance.actions.setExpanded(GROUP, false) })
    expect(control()?.disabled).toBe(false)
  })

  it.each(['push', 'fullscreen'] as const)('retains the disabled control through mobile %s panel opening and closing', (mode) => {
    const { instance, control } = mountButton([], true)
    const button = control()
    if (button === null) throw new Error('expected the expand control')
    act(() => {
      instance.actions.setMode(GROUP, mode)
      instance.actions.setExpanded(GROUP, true)
    })
    expect(control()).toBe(button)
    expect(button.disabled).toBe(true)
    act(() => { instance.actions.setExpanded(GROUP, false) })
    expect(control()).toBe(button)
    expect(button.disabled).toBe(false)
  })

  it('releases header space for a manually fullscreen panel on desktop', () => {
    const { instance, control } = mountButton()
    act(() => {
      instance.actions.setMode(GROUP, 'fullscreen')
      instance.actions.setExpanded(GROUP, true)
    })
    expect(instance.getSnapshot().byGroup[GROUP]?.layout.mode).toBe('fullscreen')
    expect(control()).toBeNull()
    act(() => { instance.actions.setExpanded(GROUP, false) })
    expect(control()?.disabled).toBe(false)
  })
})
