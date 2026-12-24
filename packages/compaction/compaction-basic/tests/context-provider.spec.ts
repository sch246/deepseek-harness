import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { ContextProvider, ContextCompactSessionOutput } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const SIGNAL = new AbortController().signal

async function harness(handles = true, compactSession?: ContextProvider['compactSession']) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  const agent = await ctx.agentLoop.create(SessionId('external-compaction'), { provider: 'mock', model: 'mock' })
  const cp: ContextProvider = {
    handlesSession: vi.fn(() => handles),
    prepareStep: () => undefined,
    materialize: () => ({ messages: [], cursorId: 'cursor', prefixHashes: [] }),
    onStepCommitted: () => undefined,
    ...compactSession === undefined ? {} : { compactSession },
  }
  ctx.provide('contextProvider', cp)
  const compact = new BasicCompactionEngine(ctx, { headroomTokens: 0, maxTokens: 32 })
  const pruner = new ToolResultPruner(ctx)
  const prune = vi.spyOn(pruner, 'pruneSession')
  const region = vi.spyOn(compact, 'compactRegion')
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'old history '.repeat(500) }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  agent.session.append('step/start', { turn: 1, step: 1 })
  agent.session.append('request/header', {
    header: { config: { provider: 'mock', model: 'mock' } }, reason: 'initial',
  })
  agent.session.append('step/end', { turn: 1, step: 1 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'retained recent history' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return { ctx, agent, compact, cp, prune, region }
}

function preStep(ctx: Context, agent: Agent) {
  return agentEvents(ctx, agent).waterfall('agent/pre-step', {
    modelSelection: { provider: 'mock', model: 'mock' }, messages: [], turn: 2, step: 1, signal: SIGNAL,
  }, () => Promise.resolve({ kind: 'enter' as const, messages: [] }))
}

function recover(ctx: Context, agent: Agent, signal = SIGNAL) {
  const next = vi.fn(() => Promise.resolve(undefined))
  const result = agentEvents(ctx, agent).waterfall('agent/request-error', {
    turn: 2, step: 1, provider: 'mock', signal, retryPolicy: undefined,
    failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'overflow' },
  }, next)
  return { result, next }
}

describe('external context owner compaction', () => {
  it('skips pre-step and model-switch pressure before native compaction or pruning', async () => {
    const { ctx, agent, compact, prune, region } = await harness()
    const automatic = vi.spyOn(compact, 'compactIfNeeded')
    const before = agent.session.snapshotEvents()
    await expect(preStep(ctx, agent)).resolves.toEqual({ kind: 'enter', messages: [] })
    const selected = { provider: 'smaller', model: 'smaller' }
    await expect(agentEvents(ctx, agent).waterfall('agent/request', {
      turn: 2, step: 1, signal: SIGNAL,
    }, () => Promise.resolve(selected))).resolves.toEqual(selected)
    expect(automatic).not.toHaveBeenCalled()
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it.each(['pressure', 'context-overflow'] as const)('also bypasses direct %s calls', async (trigger) => {
    const { agent, compact, prune, region } = await harness()
    await expect(compact.compactIfNeeded(agent, trigger, SIGNAL)).resolves.toBeNull()
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
  })

  it('delegates overflow and retries only up to the configured limit without surface progress', async () => {
    const delegate = vi.fn(() => ({ foldedCount: 2 }))
    const { ctx, agent, prune, region } = await harness(true, delegate)
    const before = agent.session.snapshotEvents()
    await expect(recover(ctx, agent).result).resolves.toEqual({ kind: 'retry' })
    expect(delegate).toHaveBeenCalledWith({ sessionId: agent.session.id, trigger: 'context-overflow', signal: SIGNAL })
    const exhausted = recover(ctx, agent)
    await expect(exhausted.result).resolves.toBeUndefined()
    expect(exhausted.next).toHaveBeenCalledOnce()
    expect(delegate).toHaveBeenCalledOnce()
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it.each([null, { foldedCount: 0 }, { foldedCount: -1 }] satisfies (ContextCompactSessionOutput | null)[])(
    'preserves the original overflow when delegation makes no progress: %j', async (output) => {
      const { ctx, agent, prune, region } = await harness(true, () => output)
      const { result, next } = recover(ctx, agent)
      await expect(result).resolves.toBeUndefined()
      expect(next).toHaveBeenCalledOnce()
      expect(prune).not.toHaveBeenCalled()
      expect(region).not.toHaveBeenCalled()
    },
  )

  it('preserves overflow when the provider has no compaction method or throws', async () => {
    for (const delegate of [undefined, () => { throw new Error('provider failed') }]) {
      const { ctx, agent, prune, region } = await harness(true, delegate)
      const { result, next } = recover(ctx, agent)
      await expect(result).resolves.toBeUndefined()
      expect(next).toHaveBeenCalledOnce()
      expect(prune).not.toHaveBeenCalled()
      expect(region).not.toHaveBeenCalled()
    }
  })

  it('does not retry after cancellation during delegated overflow recovery', async () => {
    const controller = new AbortController()
    const { ctx, agent } = await harness(true, () => {
      controller.abort('cancelled')
      return { foldedCount: 1 }
    })
    const { result, next } = recover(ctx, agent, controller.signal)
    await expect(result).resolves.toBeUndefined()
    expect(next).toHaveBeenCalledOnce()
  })

  it('delegates manual compaction within maintenance and maps a read-only command result', async () => {
    const delegate = vi.fn(() => ({ foldedCount: 20, freedTokens: 123.6, summary: 'external summary' }))
    const { agent, compact, prune, region } = await harness(true, delegate)
    const maintenance = vi.spyOn(agent, 'runMaintenance')
    const before = agent.session.snapshotEvents()
    const command = CommandId('external-compact')
    const result = await compact.compactNow(agent, SIGNAL, command)
    expect(maintenance).toHaveBeenCalledOnce()
    expect(delegate).toHaveBeenCalledOnce()
    expect(delegate).toHaveBeenCalledWith(expect.objectContaining({ sessionId: agent.session.id, trigger: 'manual' }))
    if (result && 'disposition' in result) throw new Error('expected a local fold')
    expect(result?.shadowedSeqs).toHaveLength(20)
    expect(result?.shadowedTokenCount).toBe(124)
    expect(result?.summarySeq).toBe(before.at(-1)?.seq)
    expect(result?.summary).toEqual([{ type: 'text', text: 'external summary' }])
    expect(result?.sourceCommandId).toBe(command)
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
  })

  it.each([undefined, () => null, () => ({ foldedCount: 0 })])('returns null for an unavailable manual fold', async (delegate) => {
    const { agent, compact, prune, region } = await harness(true, delegate)
    const before = agent.session.snapshotEvents()
    await expect(compact.compactNow(agent, SIGNAL)).resolves.toBeNull()
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
  })

  it('retains native entry dispatch and overflow pruning when the provider declines the session', async () => {
    const delegate = vi.fn(() => ({ foldedCount: 2 }))
    const { ctx, agent, compact, prune, region } = await harness(false, delegate)
    const nativeResult = {
      compactionId: CompactionId('native'), startSeq: SessionSeq(0), summarySeq: SessionSeq(0), endSeq: SessionSeq(0),
      summary: [], shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) }, shadowedSeqs: [], shadowedTokenCount: 0,
    }
    region.mockResolvedValue(nativeResult)
    await expect(compact.compactIfNeeded(agent, 'context-overflow', SIGNAL)).resolves.toEqual(nativeResult)
    expect(prune).toHaveBeenCalledOnce()
    expect(region).toHaveBeenCalledOnce()
    expect(delegate).not.toHaveBeenCalled()
    const automatic = vi.spyOn(compact, 'compactIfNeeded').mockResolvedValue(null)
    await preStep(ctx, agent)
    expect(automatic).toHaveBeenCalledWith(expect.objectContaining({ session: agent.session }), 'pressure', SIGNAL)
  })

  it('admits one plain command for an external route without local summary or automatic recovery', async () => {
    const delegate = vi.fn(() => ({ foldedCount: 1 }))
    const { ctx, cp, agent, compact, prune, region } = await harness(false, delegate)
    cp.resolveCompaction = async () => 'external'
    const sent = vi.spyOn(agent, 'followup').mockImplementation(() => {})
    const before = agent.session.snapshotEvents()
    await preStep(ctx, agent)
    await expect(recover(ctx, agent).result).resolves.toBeUndefined()
    await expect(compact.compactIfNeeded(agent, 'context-overflow', SIGNAL)).resolves.toBeNull()
    expect(sent).not.toHaveBeenCalled()
    await expect(compact.compactNow(agent, SIGNAL, CommandId('forward'))).resolves.toEqual({ disposition: 'queued' })
    expect(sent).toHaveBeenCalledOnce()
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }],
    }))
    expect(delegate).not.toHaveBeenCalled()
    expect(prune).not.toHaveBeenCalled()
    expect(region).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it('never falls back to native history on denial, failed lookup, cancellation or a concurrent model change', async () => {
    const { cp, agent, compact } = await harness(false)
    const sent = vi.spyOn(agent, 'followup').mockImplementation(() => {})
    const id = CommandId('refused')
    cp.resolveCompaction = async () => 'unsupported'
    await expect(compact.compactNow(agent, SIGNAL, id)).resolves.toEqual({ disposition: 'unsupported' })
    cp.resolveCompaction = async () => { throw new Error('discovery failed') }
    await expect(compact.compactNow(agent, SIGNAL, id)).resolves.toEqual({ disposition: 'unavailable' })
    const controller = new AbortController()
    cp.resolveCompaction = async () => { controller.abort('stop'); return 'external' }
    await expect(compact.compactNow(agent, controller.signal, id)).rejects.toBe('stop')
    cp.resolveCompaction = async () => {
      agent.model.select({ provider: 'other', model: 'm' })
      return 'external'
    }
    await expect(compact.compactNow(agent, SIGNAL, id)).resolves.toEqual({ disposition: 'unavailable' })
    expect(sent).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().some(e => e.type === 'compaction/start')).toBe(false)
  })
})
