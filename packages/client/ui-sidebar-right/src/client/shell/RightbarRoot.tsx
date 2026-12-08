/** Root renderer of native layout groups; Session scopes belong to individual tabs. */
import type { HostObservable, InjectFace, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SidebarRightSelection } from '../selection.ts'
import type { SidebarRightState } from '../stores.ts'
import type { SidebarRightLayoutGroupId } from '../layout-group.ts'
import type {} from '../contract/slots.ts'
import css from './SidebarRight.module.css'

/** Native selected ownership and root tree projections. */
export interface RightbarRootInjected {
  readonly hooks: {
    readonly selection: HostObservable<SidebarRightSelection>
    readonly groups: HostObservable<SidebarRightState>
    readonly defaults: HostObservable<ReadonlyMap<SidebarRightLayoutGroupId, SessionId>>
  }
}

type RootProps = PropsRuntime<'rightbar'> & PropsRenderSlots<'rightbar.group'> & InjectFace<RightbarRootInjected>

/**
 * Render one stable subtree per native group, independent of selected Session changes.
 * @param props - native group projections and frame geometry.
 * @returns foreground and retained background native layouts.
 */
export function RightbarRoot({ usePanelInfo, useSelection, useGroups, useDefaults, renderSlot, width, viewportWidth, canShow }: RootProps) {
  const visible = usePanelInfo(info => info.activePanelId === null)
  const selection = useSelection(value => value)
  const groups = useGroups(value => value.byGroup)
  const defaults = useDefaults(value => value)
  return <>{[...defaults].filter(([groupId]) => groups[groupId] !== undefined).map(([groupId, sessionId]) => {
    const active = visible && selection.status === 'ready' && selection.groupId === groupId
    return <div className={css.session} hidden={!active} key={groupId} data-sidebar-right-group={groupId}>
      {renderSlot('rightbar.group', { width, viewportWidth, canShow, groupId, sessionId, active })}
    </div>
  })}</>
}
