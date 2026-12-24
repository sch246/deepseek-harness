/**
 * Verifies that entering kernel `draining` mode releases idle agents immediately
 * (closing their `session.lock` handles for prompt successor handoff), while
 * allowing agents with an active running turn to finish uninterrupted and then
 * auto-releasing their lock as soon as they become idle.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentLoop from '../src/index.ts'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for('dsh.kernel.draining')]
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true })
  }
})

async function mountPersistentHarness(root: string, adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('AgentLoop draining idle session.lock release', () => {
  it('immediately releases idle agents on draining without interrupting an active running turn, then releases the busy agent once idle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-drain-idle-'))
    dirs.push(root)

    const turnStarted = Promise.withResolvers<void>()
    const releaseTurn = Promise.withResolvers<void>()

    class GatedAdapter extends MockAdapter {
      override async *stream(options: Parameters<MockAdapter['stream']>[0]) {
        turnStarted.resolve()
        await new Promise<void>((resolve, reject) => {
          if (options.signal?.aborted) { reject(new Error('aborted')); return }
          const onAbort = (): void => { reject(new Error('aborted')) }
          options.signal?.addEventListener('abort', onAbort, { once: true })
          void releaseTurn.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        for (const chunk of textResponse('turn-finished-cleanly')) {
          if (options.signal?.aborted) throw new Error('aborted')
          yield chunk
        }
      }
    }
    const idleId = SessionId('session-idle-drain-1')
    const busyId = SessionId('session-busy-drain-1')

    // Pre-materialize both sessions on disk (as existing sessions reopened by Gen 1)
    const seeder = await mountPersistentHarness(root, new MockAdapter([textResponse('seed-1'), textResponse('seed-2')]))
    for (const sid of [idleId, busyId]) {
      const h = await seeder.agents.create({
        sessionId: sid,
        agentOptions: { provider: 'mock', model: 'mock-model' },
      })
      h.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'seed' }], source: { kind: 'user' } }))
      await h.agent.whenIdle()
      await h.dispose()
    }
    await seeder.fiber.dispose()

    const gen1Adapter = new GatedAdapter([])
    const gen1 = await mountPersistentHarness(root, gen1Adapter)

    // Resume both sessions in Gen 1 so Gen 1 actively holds session.lock for both
    const idleHandle = await gen1.agents.resume({
      resumeSessionId: idleId,
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const busyHandle = await gen1.agents.resume({
      resumeSessionId: busyId,
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })

    // Start a real in-flight turn on busyAgent
    busyHandle.agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'run while draining' }], source: { kind: 'user' } }),
    )
    await turnStarted.promise
    expect(busyHandle.agent.status).toBe('running')
    expect(idleHandle.agent.status).toBe('idle')

    // Transition Gen 1 into draining mode
    gen1.kernel.enterDraining('test-rollout')

    // Idle agent MUST release promptly without waiting for grace timeout
    await waitFor(() => gen1.agents.get(idleId) === undefined)
    // Busy agent MUST stay alive and keep running its turn!
    expect(gen1.agents.get(busyId)).toBe(busyHandle.agent)
    expect(busyHandle.agent.status).toBe('running')

    // A second host generation (Gen 2) can immediately acquire session.lock for idleId
    const gen2 = await mountPersistentHarness(root, new MockAdapter([]))
    const reopenedIdle = await gen2.agents.resume({
      resumeSessionId: idleId,
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    expect(reopenedIdle.agent.id).toBe(idleId)
    await reopenedIdle.dispose()

    // While busyId is still running on Gen 1, Gen 2 gets SessionAlreadyOwnedError (lock still held!)
    await expect(
      gen2.agents.resume({
        resumeSessionId: busyId,
        agentOptions: { provider: 'mock', model: 'mock-model' },
      }),
    ).rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })

    // Let Gen 1's active turn finish cleanly -> must auto-release busyId lock right after idle
    releaseTurn.resolve()
    await waitFor(() => gen1.agents.get(busyId) === undefined)

    // Now Gen 2 can cleanly open busyId and observe the completed assistant response!
    const reopenedBusy = await gen2.agents.resume({
      resumeSessionId: busyId,
      agentOptions: { provider: 'mock', model: 'mock-model' },
    })
    const events = reopenedBusy.agent.session.snapshotEvents()
    expect(events.some(e => e.type === 'turn/end' && e.data.reason.kind === 'completed')).toBe(true)
    await reopenedBusy.dispose()
  })
})
