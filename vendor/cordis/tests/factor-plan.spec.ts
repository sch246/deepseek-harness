import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  Context,
  TransitionDigestMismatchError,
  type PendingChangeEvent,
  type ShellRebootCheckpoint,
} from '../src/index.ts'

async function buildTopology(registrationOrder: readonly string[]) {
  const ctx = new Context()
  const plugins: Record<string, any> = {
    'pkg-tools': {
      name: 'pkg-tools',
      apply(c: Context) { c.provide('tools', { run: () => 'v1' }) },
    },
    'pkg-fs': {
      name: 'pkg-fs',
      apply(c: Context) { c.provide('fs', { read: () => 'v1' }) },
    },
    'pkg-sessions': {
      name: 'pkg-sessions',
      apply(c: Context) { c.provide('sessions', { list: () => [] }) },
    },
    'consumer-alpha': {
      name: 'consumer-alpha',
      inject: ['tools'],
      apply() {},
    },
    'consumer-beta': {
      name: 'consumer-beta',
      inject: ['tools', 'fs'],
      apply() {},
    },
    'consumer-gamma': {
      name: 'consumer-gamma',
      inject: ['sessions'],
      apply() {},
    },
  }

  const fibers = registrationOrder.map(name => ctx.plugin(plugins[name]))
  await Promise.all(fibers.map(fiber => fiber.await()))
  return ctx
}

describe('FactorTransitionPlanner (order independence, pending ledger, apply & 233 checkpoint)', () => {
  it('produces byte-identical TransitionPlan JSON regardless of plugin registration order or changedTargets order', async () => {
    const orderA = ['pkg-tools', 'pkg-fs', 'pkg-sessions', 'consumer-alpha', 'consumer-beta', 'consumer-gamma']
    const orderB = ['consumer-gamma', 'consumer-beta', 'pkg-sessions', 'consumer-alpha', 'pkg-fs', 'pkg-tools']
    const orderC = ['pkg-fs', 'consumer-alpha', 'pkg-tools', 'consumer-gamma', 'pkg-sessions', 'consumer-beta']

    const [ctxA, ctxB, ctxC] = await Promise.all([
      buildTopology(orderA),
      buildTopology(orderB),
      buildTopology(orderC),
    ])

    // Case 1: pure slot-cutover across multiple operation-captured packages in different target orders
    const planA1 = ctxA.kernel.planTransition({ changedTargets: ['pkg-tools', 'pkg-fs'] })
    const planB1 = ctxB.kernel.planTransition({ changedTargets: ['pkg-fs', 'pkg-tools', 'pkg-fs'] })
    const planC1 = ctxC.kernel.planTransition({ changedTargets: ['pkg-tools', 'pkg-fs'] })

    expect(JSON.stringify(planA1)).toBe(JSON.stringify(planB1))
    expect(JSON.stringify(planA1)).toBe(JSON.stringify(planC1))
    expect(planA1.mode).toBe('slot-cutover')
    expect(planA1.cutoverSlots.map(s => s.service)).toEqual(['fs', 'tools'])
    expect(planA1.protectedConsumers).toEqual(['consumer-alpha', 'consumer-beta'])
    expect(planA1.restartedEntries).toEqual(['pkg-fs', 'pkg-tools'])

    // Case 2: mixed operation-captured + generation-captured + decisions in shuffled orders
    const planA2 = ctxA.kernel.planTransition({
      changedTargets: ['pkg-sessions', 'pkg-tools'],
      decisions: [
        { kind: 'keep-slot', target: 'tools', value: 'true' },
        { kind: 'resolve-conflict', target: 'sessions', value: 'cascade' },
      ],
    })
    const planB2 = ctxB.kernel.planTransition({
      changedTargets: ['pkg-tools', 'pkg-sessions'],
      decisions: [
        { kind: 'resolve-conflict', target: 'sessions', value: 'cascade' },
        { kind: 'keep-slot', target: 'tools', value: 'true' },
      ],
    })

    expect(JSON.stringify(planA2)).toBe(JSON.stringify(planB2))
    expect(planA2.mode).toBe('cordis-cascade-reload')
    expect(planA2.cutoverSlots.map(s => s.service)).toEqual(['tools'])
    expect(planA2.protectedConsumers).toEqual(['consumer-alpha', 'consumer-beta'])
    expect(planA2.restartedEntries).toEqual(['consumer-gamma', 'pkg-sessions', 'pkg-tools'])
  })

  it('perceives changes without executing, then applies slot-cutover with zero consumer restarts', async () => {
    const ctx = new Context()
    let consumerInits = 0
    let consumerDisposes = 0
    let executorRuns = 0
    let activeProvider = ctx.plugin({
      name: 'pkg-tools',
      apply(c) { c.provide('tools', { version: () => '1.0' }) },
    })
    const consumer = ctx.plugin({
      name: 'agent-worker',
      inject: ['tools'],
      apply() {
        consumerInits++
        return () => { consumerDisposes++ }
      },
    })
    await Promise.all([activeProvider.await(), consumer.await()])

    const pendingEvents: PendingChangeEvent[] = []
    ctx.kernel.onPendingChange(event => pendingEvents.push(event))

    // Perceive change without applying
    const event = ctx.kernel.recordPendingChange({
      target: 'pkg-tools',
      source: 'hmr',
      files: ['packages/core/tools/src/index.ts'],
    })

    expect(executorRuns).toBe(0)
    expect(ctx.kernel.pendingChanges).toHaveLength(1)
    expect(event.plan?.mode).toBe('slot-cutover')
    expect(event.plan?.protectedConsumers).toEqual(['agent-worker'])
    expect(pendingEvents).toHaveLength(1)
    expect((ctx.get('tools') as any).version()).toBe('1.0')

    // Explicitly apply the confirmed plan
    const result = await ctx.kernel.applyTransition(event.plan!.planId, {
      executor: async () => {
        executorRuns++
        await activeProvider.dispose()
        activeProvider = ctx.plugin({
          name: 'pkg-tools',
          apply(c) { c.provide('tools', { version: () => '2.0' }) },
        })
        await activeProvider.await()
      },
    })

    expect(executorRuns).toBe(1)
    expect(result.status).toBe('applied')
    expect(result.mode).toBe('slot-cutover')
    expect(result.cutovers).toHaveLength(1)
    expect(result.cutovers[0]?.nextGenerationId).toBe(2)
    expect(result.protectedConsumers).toEqual(['agent-worker'])
    expect((ctx.get('tools') as any).version()).toBe('2.0')
    expect(consumerInits).toBe(1)
    expect(consumerDisposes).toBe(0)
    expect(ctx.kernel.pendingChanges).toHaveLength(0)
  })

  it('detects shell-core changes (dsh-app-boot), writes Bot-style exit 233 continuation checkpoint, and triggers exit code 233', async () => {
    const ctx = new Context()
    const tempDir = mkdtempSync(join(tmpdir(), 'cordis-233-'))
    const checkpointPath = join(tempDir, 'nested', 'reboot-233.json')

    try {
      const event = ctx.kernel.recordPendingChange({
        target: '@deepseek-ai/dsh-app-boot',
        source: 'hmr',
        files: ['packages/boot/app-boot/src/index.ts'],
      })

      expect(event.plan).toBeDefined()
      expect(event.plan!.mode).toBe('shell-reboot-233')
      expect(event.plan!.shellRebootTriggers).toHaveLength(1)
      expect(event.plan!.shellRebootTriggers[0]?.target).toBe('@deepseek-ai/dsh-app-boot')

      let capturedCode: number | undefined
      let capturedCheckpoint: ShellRebootCheckpoint | undefined

      const result = await ctx.kernel.applyTransition(event.plan!.planId, {
        checkpointPath,
        activeSessions: ['sess-101', 'sess-202'],
        onExit: (code, checkpoint) => {
          capturedCode = code
          capturedCheckpoint = checkpoint
        },
      })

      expect(result.status).toBe('rebooting-233')
      expect(result.mode).toBe('shell-reboot-233')
      expect(result.exitCode).toBe(233)
      expect(capturedCode).toBe(233)
      expect(capturedCheckpoint?.exitCode).toBe(233)

      const persisted = JSON.parse(readFileSync(checkpointPath, 'utf8')) as ShellRebootCheckpoint
      expect(persisted).toMatchObject({
        version: 1,
        exitCode: 233,
        planId: event.plan!.planId,
        mode: 'shell-reboot-233',
        changedTargets: ['@deepseek-ai/dsh-app-boot'],
        activeSessions: ['sess-101', 'sess-202'],
      })
      expect(persisted.reason).toContain('dsh-app-boot')
      expect(typeof persisted.timestamp).toBe('string')
      expect(ctx.kernel.pendingChanges).toHaveLength(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('supports order-independent selective apply (selectedChangeIds) while retaining unselected pending changes', async () => {
    const ctx = new Context()
    let appliedPlans: string[][] = []

    const evtA = ctx.kernel.recordPendingChange({
      target: 'plugin-tools',
      source: 'hmr',
      files: ['tools.mjs'],
      targetServices: { 'plugin-tools': ['tools'] },
    })
    const evtB = ctx.kernel.recordPendingChange({
      target: 'plugin-alpha',
      source: 'hmr',
      files: ['alpha.mjs'],
    })
    const evtC = ctx.kernel.recordPendingChange({
      target: '@deepseek-ai/dsh-app-boot',
      source: 'hmr',
      files: ['boot.mjs'],
    })

    expect(evtC.pendingChanges).toHaveLength(3)
    const idA = evtA.pendingChanges.find(c => c.target === 'plugin-tools')!.id
    const idB = evtB.pendingChanges.find(c => c.target === 'plugin-alpha')!.id

    // Order-independent subset plan check
    const subPlan1 = ctx.kernel.planPendingSubset([idB, idA])
    const subPlan2 = ctx.kernel.planPendingSubset([idA, idB])
    expect(subPlan1.planId).toBe(subPlan2.planId)
    expect(subPlan1.changedTargets).toEqual(['plugin-alpha', 'plugin-tools'])
    expect(subPlan1.mode).not.toBe('shell-reboot-233')

    // Apply ONLY plugin-tools via selectedChangeIds
    const res1 = await ctx.kernel.applyTransition(evtC.plan!.planId, {
      selectedChangeIds: [idA],
      executor: (plan) => { appliedPlans.push([...plan.changedTargets]) },
    })
    expect(res1.status).toBe('applied')
    expect(res1.mode).toBe('slot-cutover')
    expect(appliedPlans).toEqual([['plugin-tools']])

    // Unselected items remain pending, and pendingPlan is recomputed for them
    const remaining = ctx.kernel.getPendingChanges()
    expect(remaining.map(r => r.target)).toEqual(['@deepseek-ai/dsh-app-boot', 'plugin-alpha'])
    expect(ctx.kernel.getPendingPlan()?.changedTargets).toEqual(['@deepseek-ai/dsh-app-boot', 'plugin-alpha'])
    expect(ctx.kernel.getPendingPlan()?.mode).toBe('shell-reboot-233')

    // Apply plugin-alpha by target name; shell-core item still stays pending
    const res2 = await ctx.kernel.applyTransition('', {
      selectedChangeIds: ['plugin-alpha'],
      executor: (plan) => { appliedPlans.push([...plan.changedTargets]) },
    })
    expect(res2.status).toBe('applied')
    expect(appliedPlans).toEqual([['plugin-tools'], ['plugin-alpha']])
    expect(ctx.kernel.getPendingChanges().map(r => r.target)).toEqual(['@deepseek-ai/dsh-app-boot'])
  })

  it('binds content digests into change ids and plan ids, rejects stale plans on same-path mutation, and keeps B pending when approving A', async () => {
    const ctx = new Context()
    const applied: string[][] = []

    const evtA1 = ctx.kernel.recordPendingChange({
      target: 'plugin-a',
      source: 'hmr',
      files: ['file:///tmp/a.mjs'],
      fileDigests: { 'file:///tmp/a.mjs': 'aaaa1111' },
    })
    const recA1 = evtA1.pendingChanges[0]!
    const planA1 = evtA1.plan!
    expect(recA1.contentDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(planA1.contentDigest).toBe(recA1.contentDigest)
    expect(planA1.fileDigests).toEqual({ 'file:///tmp/a.mjs': 'aaaa1111' })
    expect(planA1.selectedChangeIds).toEqual([recA1.id])

    // Adding unrelated plugin B does not invalidate approving planA1 and must not pull B in
    const evtAB1 = ctx.kernel.recordPendingChange({
      target: 'plugin-b',
      source: 'hmr',
      files: ['file:///tmp/b.mjs'],
      fileDigests: { 'file:///tmp/b.mjs': 'bbbb1111' },
    })
    const recB1 = evtAB1.pendingChanges.find(c => c.target === 'plugin-b')!
    const planAB1 = evtAB1.plan!
    expect(planAB1.planId).not.toBe(planA1.planId)

    // Same-path content change on A mints a new change id, contentDigest, and planId
    const evtAB2 = ctx.kernel.recordPendingChange({
      target: 'plugin-a',
      source: 'hmr',
      files: ['file:///tmp/a.mjs'],
      fileDigests: { 'file:///tmp/a.mjs': 'aaaa2222' },
    })
    const recA2 = evtAB2.pendingChanges.find(c => c.target === 'plugin-a')!
    expect(recA2.id).not.toBe(recA1.id)
    expect(recA2.contentDigest).not.toBe(recA1.contentDigest)
    expect(evtAB2.plan!.planId).not.toBe(planAB1.planId)

    // Old planA1, old planAB1, old recA1.id, and mixed planAB1 + recA2.id MUST all reject
    await expect(ctx.kernel.applyTransition(planA1.planId, {
      executor: (plan) => { applied.push([...plan.changedTargets]) },
    })).rejects.toThrow(TransitionDigestMismatchError)

    await expect(ctx.kernel.applyTransition(planAB1.planId, {
      executor: (plan) => { applied.push([...plan.changedTargets]) },
    })).rejects.toThrow(TransitionDigestMismatchError)

    await expect(ctx.kernel.applyTransition('', {
      selectedChangeIds: [recA1.id],
      executor: (plan) => { applied.push([...plan.changedTargets]) },
    })).rejects.toThrow('unknown pending change selection')

    await expect(ctx.kernel.applyTransition(planAB1.planId, {
      selectedChangeIds: [recA2.id],
      executor: (plan) => { applied.push([...plan.changedTargets]) },
    })).rejects.toThrow(TransitionDigestMismatchError)

    expect(applied).toEqual([])

    // Fresh plan for A@aaaa2222 only applies A and leaves B@bbbb1111 pending with its original digest
    const planA2 = ctx.kernel.planPendingSubset([recA2.id])
    const res = await ctx.kernel.applyTransition(planA2.planId, {
      executor: (plan) => { applied.push([...plan.changedTargets]) },
    })
    expect(res.status).toBe('applied')
    expect(applied).toEqual([['plugin-a']])
    const remaining = ctx.kernel.getPendingChanges()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.id).toBe(recB1.id)
    expect(remaining[0]!.fileDigests).toEqual({ 'file:///tmp/b.mjs': 'bbbb1111' })
    expect(ctx.kernel.getPendingPlan()?.fileDigests).toEqual({ 'file:///tmp/b.mjs': 'bbbb1111' })
  })
})

it('preserves a newer revision recorded during activation and rejects replay after consumption', async () => {
  const ctx = new Context()
  const record = (digest: string) => ctx.kernel.recordPendingChange({
    target: 'leaf', files: ['leaf.js'], fileDigests: { 'leaf.js': digest },
  }).plan!
  const first = record('one')
  await ctx.kernel.applyTransition(first.planId, { executor: async () => { record('two') } })
  const second = ctx.kernel.getPendingPlan()!
  expect(second.fileDigests).toEqual({ 'leaf.js': 'two' })
  await ctx.kernel.applyTransition(second.planId, { executor: async () => {} })
  await expect(ctx.kernel.applyTransition(second.planId)).rejects.toThrow('expired')
})
