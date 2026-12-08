/** Slot-owned tab information derived from framework-bound store and navigation hooks. */
import type { SidebarRightLayoutGroupId } from './layout-group.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import { useMemo } from 'react'
import { findTabPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { KeyedSnapshotSelectorHook, PropsStore, SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots'
import type { SidebarRightTabActions, SidebarRightTabNavigation, UseSidebarRightTabInfo } from './contract/slots.ts'
import type { createSidebarRightStore } from './stores.ts'

/** Stable dispatch identity and framework hooks; never passed as tab component props. */
export interface NativeTabHookContext {
  readonly groupId: SidebarRightLayoutGroupId
  readonly shortcuts: readonly ShortcutCatalogEntry[]
  readonly tabId: TabId
  readonly title: boolean
  readonly fullscreen: boolean
  readonly active: boolean
  readonly signal: AbortSignal
  readonly actions: SidebarRightTabActions
  readonly useStore: PropsStore<ReturnType<typeof createSidebarRightStore>>['useStore']
  readonly useTabNavigation: KeyedSnapshotSelectorHook<SidebarRightTabNavigation>
}

/** Provider-owned tab reader; it does not require a docking store. */
export interface TabHookContext {
  readonly useTabInfo: UseSidebarRightTabInfo
}

/**
 * Forward the active layout provider's tab reader to a contributed body or title.
 * @param _standard - framework Session identity supplied to the renderer.
 * @param context - reader derived from the provider's authoritative instances.
 * @returns the provider-owned reader.
 */
export const tabInfoFactory: SlotHookFactory<'sidebar.right.pane.tab', UseSidebarRightTabInfo> =
  (_standard, context) => context.useTabInfo

/**
 * Bind native docking state and navigation to one Session occurrence.
 * @param sessionId - originating Session selected by the native seat.
 * @param context - native committed-record readers and lifetime.
 * @returns the tab information hook.
 */
export function createNativeTabInfoHook(sessionId: SessionId, context: NativeTabHookContext): UseSidebarRightTabInfo {
  const { groupId, tabId, title, fullscreen, active, signal, actions, useStore, useTabNavigation, shortcuts } = context
  return function useTabInfo() {
    const layout = useStore(state => state.byGroup[groupId]?.layout)
    const navigation = useTabNavigation(tabId)
    return useMemo(() => {
      const tab = layout?.tabs[tabId]
      if (layout === undefined || tab === undefined || navigation === undefined) {
        throw new Error(`sidebarRight: tab "${tabId}" is not committed in session "${sessionId}"`)
      }
      const pane = findTabPane(layout, tabId)
      return {
        sidebar: { expanded: layout.expanded, fullscreen },
        panel: { id: pane.id, isFloating: pane.host === 'float' },
        tab: {
          ...tab,
          sourceSessionId: sessionId,
          visible: active && (pane.host === 'float' || (layout.expanded && (title || pane.activeTabId === tabId))),
          navigation,
          signal,
          actions,
          refreshShortcut: shortcuts.find(row => row.id === 'page.refresh'),
        },
      }
    }, [layout, navigation, tabId, title, fullscreen, active, signal, actions, shortcuts])
  }
}

/**
 * Forward the framework-bound tab hook to guide content.
 * @param _standard - the guide's framework standard props.
 * @param useTabInfo - the enclosing tab's framework-bound reader.
 * @returns the same reader for the replacement.
 */
export const guideTabInfoFactory =
  (_standard: unknown, useTabInfo: UseSidebarRightTabInfo): UseSidebarRightTabInfo => useTabInfo
