/** Selection and retention policy for independently owned Sidebar Session views. */
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { SidebarSessionView } from './session-view.ts'

/** The reference is exclusively a framework SessionProvider target, not a business-component service. */
export interface SidebarSessionViewSnapshot {
  readonly sessionId: SessionId
  readonly reference: SessionReference
  readonly selected: boolean
  /** Stable for this View's lifetime, independently of Session injection bindings. */
  readonly retainTab: SidebarSessionView['retainTab']
}

/** Selects and retires views; the Sidebar plugin's injected dependencies own global teardown. */
export class SidebarSessionViews {
  /** Selected and retained View targets observed by the root renderer. */
  readonly source = createSnapshotStore<readonly SidebarSessionViewSnapshot[]>([])
  private readonly views = new Map<SessionId, SidebarSessionView>()
  private readonly viewsByReference = new Map<SessionReference, SidebarSessionView>()
  private selected: SessionId | undefined
  private closed = false

  constructor(private readonly sessions: ISessions) {}

  /**
   * Change the foreground Session while preserving retained background Views.
   * @param sessionId - main selection, or absence.
   */
  select(sessionId: SessionId | undefined): void {
    if (this.closed || this.selected === sessionId) return
    this.selected = sessionId
    if (sessionId !== undefined && !this.views.has(sessionId)) {
      const view = this.create(sessionId)
      this.acquire(view)
    }
    for (const view of this.views.values()) this.prune(view)
    this.publish()
  }

  /**
   * Retain the exact source generation for one native record.
   * @param sessionId - persisted business source.
   * @param tabId - group-qualified native record.
   * @param signal - native occurrence lifetime.
   * @returns release of this record's source reference hold.
   */
  hold(sessionId: SessionId, tabId: TabId, signal: AbortSignal): () => void {
    if (this.closed || signal.aborted) return () => {}
    const existing = this.views.get(sessionId)
    const view = existing ?? this.create(sessionId)
    const release = view.retainTab(tabId, signal)
    if (existing === undefined) {
      try { this.acquire(view) }
      catch (error) { release(); throw error }
    }
    this.publish()
    return release
  }

  /**
   * Bind a committed root; release retired references after that root unmounts.
   * @param reference - framework target published by this owner.
   * @returns releases this committed mount.
   */
  mount(reference: SessionReference): () => void {
    const view = this.viewsByReference.get(reference)
    if (view === undefined) {
      if (this.closed) return () => {}
      throw new Error('Sidebar Session view reference is no longer owned')
    }
    return view.mount()
  }

  /** Plugin shutdown releases every view, including any awaiting a React unmount. */
  dispose(): void {
    this.closed = true
    const views = new Set([...this.views.values(), ...this.viewsByReference.values()])
    this.views.clear()
    this.source.set([])
    for (const view of views) view.dispose()
  }

  private create(sessionId: SessionId): SidebarSessionView {
    const view = new SidebarSessionView(sessionId, (disposed) => {
      if (disposed.acquired !== undefined) this.viewsByReference.delete(disposed.acquired)
    }, (released) => { this.prune(released) })
    // retain() publishes the Session catalog synchronously; reentrant holds must find this view.
    this.views.set(sessionId, view)
    return view
  }

  private acquire(view: SidebarSessionView): void {
    try { view.acquire(this.sessions) }
    catch (error) {
      if (this.views.get(view.sessionId) === view) this.views.delete(view.sessionId)
      view.dispose()
      throw error
    }
    if (this.views.get(view.sessionId) === view) this.viewsByReference.set(view.reference, view)
  }

  private prune(view: SidebarSessionView): void {
    if (view.sessionId === this.selected || view.hasRetainedTabs || this.views.get(view.sessionId) !== view) return
    this.views.delete(view.sessionId)
    // Render targets must be withdrawn before an unmounted view can release its reference.
    this.publish()
    view.retire()
  }

  private publish(): void {
    const views = [...this.views.values()].filter(view => view.acquired !== undefined)
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    this.source.set(views.map(view => ({
      sessionId: view.sessionId, reference: view.reference, selected: view.sessionId === this.selected, retainTab: view.retainTab,
    })))
  }
}
