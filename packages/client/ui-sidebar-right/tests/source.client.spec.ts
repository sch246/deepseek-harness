/** Native content preparation waits for exact source readiness and releases cancellable references. */
import { expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding, SessionListState, ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { prepareSidebarSource } from '../src/client/source.ts'

const SOURCE = 'source' as SessionId
const summary = { id: SOURCE, displayTitle: 'Source', running: false, blank: false, updatedAt: 0, retainedBy: {} }
const unused = (): never => { throw new Error('Source readiness does not consume binding services') }

function fixture() {
  const list = createSnapshotStore<SessionListState>({ phase: 'pending', byId: {}, ids: [], projectionsBySession: {} })
  const binding: SessionBinding = { sessionId: SOURCE,
    get session() { return unused() }, get eventSource() { return unused() }, get ctx() { return unused() },
  }
  const ready = Promise.withResolvers<SessionBinding>(), release = vi.fn()
  const retain = vi.fn<ISessions['retain']>(() => ({ sessionId: SOURCE, binding,
    ready: ready.promise, release, [Symbol.dispose]: release }))
  const sessions = { list, retain, binding: vi.fn<ISessions['binding']>(() => undefined) }
  const load = () => { list.set({ phase: 'ready', byId: { [SOURCE]: summary }, ids: [SOURCE], projectionsBySession: {} }) }
  return { sessions, ready, release, load, binding }
}

it('waits for the catalog before retaining the exact source and releases after opening', async () => {
  const h = fixture(), controller = new AbortController()
  const pending = prepareSidebarSource(h.sessions, SOURCE, controller.signal)
  expect(h.sessions.retain).not.toHaveBeenCalled()
  h.load()
  expect(h.sessions.retain).toHaveBeenCalledExactlyOnceWith(SOURCE, { source: 'sidebarView', signal: controller.signal })
  h.ready.resolve(h.binding)
  await pending
  expect(h.release).toHaveBeenCalledOnce()
})

it('rejects an unknown loaded source without creating a reference', async () => {
  const h = fixture()
  const pending = prepareSidebarSource(h.sessions, SOURCE, new AbortController().signal)
  h.sessions.list.set({ phase: 'ready', byId: {}, ids: [], projectionsBySession: {} })
  await expect(pending).rejects.toThrow('source Session is unavailable')
  expect(h.sessions.retain).not.toHaveBeenCalled()
})

it('preserves cancellation while waiting and never retains after a late catalog arrival', async () => {
  const h = fixture(), controller = new AbortController(), reason = new Error('handler unloaded')
  const pending = prepareSidebarSource(h.sessions, SOURCE, controller.signal)
  controller.abort(reason)
  await expect(pending).rejects.toBe(reason)
  h.load()
  expect(h.sessions.retain).not.toHaveBeenCalled()
})

it('releases a failed source acquisition without borrowing another source', async () => {
  const h = fixture(), failure = new Error('source open failed')
  h.load()
  const pending = prepareSidebarSource(h.sessions, SOURCE, new AbortController().signal)
  h.ready.reject(failure)
  await expect(pending).rejects.toBe(failure)
  expect(h.release).toHaveBeenCalledOnce()
})
