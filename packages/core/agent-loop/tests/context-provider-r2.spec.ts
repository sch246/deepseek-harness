import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop, {
  type ContextMaterializeInput,
  type ContextPrepareStepInput,
  type ContextProvider,
  type ContextStepCommitInput,
  type ContextTurnEndInput,
} from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'progress-rules': { kind: 'progress-rules' } & ContextFormed
  }
}

async function setupHarness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.tools.register({
    name: 'ping',
    description: 'ping test tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      render: () => [{ type: 'text', text: 'pong' }],
    },
    execute: async () => ({ ok: true }),
  })
  return ctx
}

describe('ContextProvider R2-7 cursor propagation seam', () => {
  it('propagates prepareStep returned cursorId immediately to materialize, onStepCommitted, and onTurnEnded across mid-turn injection', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call_1', 'ping', {}),
      textResponse('final after progress rules'),
    ])
    const ctx = await setupHarness(adapter)

    const prepareCalls: ContextPrepareStepInput[] = []
    const materializeCalls: ContextMaterializeInput[] = []
    const commitCalls: ContextStepCommitInput[] = []
    const turnEndCalls: ContextTurnEndInput[] = []

    // Simulated cursor chain keyed by cursorId -> messages accumulated along that branch
    const chainByCursor = new Map<string, Message[]>()
    let cursorSeq = 0
    let revision = 0

    const provider: ContextProvider = {
      handlesSession: () => true,
      prepareStep(input) {
        prepareCalls.push(input)
        const base = input.cursorId ? [...(chainByCursor.get(input.cursorId) ?? [])] : []
        const added = [...(input.admittedMessages ?? [])]
        let nextCursorId = input.cursorId ?? 'placement:p_root'
        const addedPlacementIds: string[] = []
        if (added.length > 0) {
          revision += 1
          cursorSeq += 1
          nextCursorId = `placement:p_prep_${cursorSeq}`
          addedPlacementIds.push(`p_prep_${cursorSeq}`)
          chainByCursor.set(nextCursorId, [...base, ...added])
        } else if (!chainByCursor.has(nextCursorId)) {
          chainByCursor.set(nextCursorId, base)
        }
        return {
          cursorId: nextCursorId,
          revision,
          receipt: {
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            cursorId: nextCursorId,
            revision,
            addedPlacementIds,
            addedNodeIds: [],
          },
        }
      },
      materialize(input) {
        materializeCalls.push(input)
        const cid = input.cursorId ?? 'placement:p_root'
        const msgs = chainByCursor.get(cid) ?? []
        return {
          cursorId: cid,
          messages: msgs,
          prefixHashes: msgs.map((_m, i) => `h_${i}`),
        }
      },
      onStepCommitted(input) {
        commitCalls.push(input)
        const base = [...(chainByCursor.get(input.cursorId) ?? [])]
        cursorSeq += 1
        const nextCursorId = `placement:p_commit_${cursorSeq}`
        chainByCursor.set(nextCursorId, [...base, input.assistant, ...input.toolResults])
        return { nextCursorId }
      },
      onTurnEnded(input) {
        turnEndCalls.push(input)
      },
    }

    ctx.provide('contextProvider', provider)

    // Inject a host progress-rules message on step 2 (replaying R2-7 Step 7!)
    ctx.on('agent/pre-step', (event, next) => {
      if (event.step === 2) {
        const progressMsg = createUserMessage({
          content: [{ type: 'text', text: '[progress-rules] finish up cleanly' }],
          source: { kind: 'progress-rules' },
        })
        return Promise.resolve({
          kind: 'enter',
          messages: [...event.messages, progressMsg],
        })
      }
      return next()
    })

    const agent = await ctx.agentLoop.create(SessionId('cp-r2-7'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'run ping then reply' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    // 2 steps prepared, materialized, committed, and 1 turn ended — all sharing the same runId
    expect(prepareCalls).toHaveLength(2)
    expect(materializeCalls).toHaveLength(2)
    expect(commitCalls).toHaveLength(2)
    expect(turnEndCalls).toHaveLength(1)

    const runId = prepareCalls[0]!.runId
    expect(runId).toBeTruthy()
    expect(prepareCalls[1]!.runId).toBe(runId)
    expect(materializeCalls[0]!.runId).toBe(runId)
    expect(materializeCalls[1]!.runId).toBe(runId)
    expect(commitCalls[0]!.runId).toBe(runId)
    expect(commitCalls[1]!.runId).toBe(runId)
    expect(turnEndCalls[0]!.runId).toBe(runId)

    // Step 1: prepareStep returns placement:p_prep_1 -> materialize & commit both receive placement:p_prep_1
    expect(prepareCalls[0]!.cursorId).toBeUndefined()
    expect(materializeCalls[0]!.cursorId).toBe('placement:p_prep_1')
    expect(commitCalls[0]!.cursorId).toBe('placement:p_prep_1')

    // Step 2: prepareStep receives Step 1 commit cursor (placement:p_commit_2), advances to placement:p_prep_3
    expect(prepareCalls[1]!.cursorId).toBe('placement:p_commit_2')
    expect(materializeCalls[1]!.cursorId).toBe('placement:p_prep_3')
    expect(commitCalls[1]!.cursorId).toBe('placement:p_prep_3')

    // Step 2 actual LLM request MUST contain the progress-rules message!
    const step2ReqTexts = adapter.requests[1]!.messages.flatMap(m =>
      m.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text),
    )
    expect(step2ReqTexts).toContain('[progress-rules] finish up cleanly')

    // onTurnEnded receives Step 2's final committed cursor
    expect(turnEndCalls[0]!.cursorId).toBe('placement:p_commit_4')
  })

  it('reuses the prepared step cursor across LLM retries without invoking prepareStep twice', async () => {
    const adapter = new MockAdapter([
      () => {
        throw LlmError.fromFailure({ code: 'RATE_LIMIT', message: 'retry me' })
      },
      textResponse('recovered after retry'),
    ])
    const ctx = await setupHarness(adapter)

    const prepareCalls: ContextPrepareStepInput[] = []
    const materializeCalls: ContextMaterializeInput[] = []
    const commitCalls: ContextStepCommitInput[] = []

    ctx.on('agent/request-error', async () => ({ kind: 'retry' }))

    const provider: ContextProvider = {
      handlesSession: () => true,
      prepareStep(input) {
        prepareCalls.push(input)
        return {
          cursorId: 'placement:p_retry_prep',
          revision: 1,
          receipt: {
            cursorId: 'placement:p_retry_prep',
            revision: 1,
            addedPlacementIds: ['p_retry_prep'],
            addedNodeIds: ['n_retry_prep'],
          },
        }
      },
      materialize(input) {
        materializeCalls.push(input)
        return {
          cursorId: input.cursorId ?? 'placement:p_fallback',
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
          prefixHashes: ['h_0'],
        }
      },
      onStepCommitted(input) {
        commitCalls.push(input)
        return { nextCursorId: 'placement:p_retry_commit' }
      },
    }
    ctx.provide('contextProvider', provider)

    const agent = await ctx.agentLoop.create(SessionId('cp-retry'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(prepareCalls).toHaveLength(1)
    expect(materializeCalls).toHaveLength(2)
    expect(materializeCalls[0]!.cursorId).toBe('placement:p_retry_prep')
    expect(materializeCalls[1]!.cursorId).toBe('placement:p_retry_prep')
    expect(commitCalls).toHaveLength(1)
    expect(commitCalls[0]!.cursorId).toBe('placement:p_retry_prep')
  })
})
