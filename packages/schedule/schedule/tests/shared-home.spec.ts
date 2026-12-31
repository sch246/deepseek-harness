/** Independent Hosts must enqueue one due occurrence, and edits from a stale Host must preserve newer rows. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAfterScheduleRecord, ScheduleId } from '../src/domain.ts'
import ScheduleService from '../src/index.ts'
import { boundTask, seedTasks, storedUnit } from './harness.ts'

let home: string
const contexts: Context[] = []
const sessionId = SessionId('target')
const id = ScheduleId('reminder')
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'dsh-schedule-shared-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  try {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  } finally {
    vi.useRealTimers()
  }
  await rm(home, { recursive: true, force: true })
})

async function host() {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('profileContext', { home } as Context['profileContext'])
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(home, 'storages') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  return ctx
}

it('serializes two startup scans through the inbox flush and task receipt', async () => {
  const first = await host()
  const second = await host()
  const agent = await first.agentLoop.create(sessionId)
  const gate = Promise.withResolvers<undefined>()
  const resolving = Promise.withResolvers<undefined>()
  const maintenance = agent.runMaintenance(() => gate.promise)
  const warnings = [first, second].map(ctx => vi.spyOn(ctx.logger, 'warn'))
  const admitted: string[] = []
  first.on('agent/inbox/inserted', ({ message }) => { admitted.push(message.id) })
  const release = Promise.withResolvers<undefined>()
  try {
    await seedTasks(first.storageDomain, [boundTask(sessionId, createAfterScheduleRecord(id, 'Due', 1, Date.now() - 2000, 'Due'))])
    for (const ctx of [first, second]) {
      // Both dispatchers can reach the same destination. A Session writer lock must not mask a second enqueue.
      ctx.on('schedule/resolve-agent', async () => { resolving.resolve(undefined); await release.promise; return agent })
      await ctx.plugin(ScheduleService)
      if (ctx === first) await resolving.promise
    }
    release.resolve(undefined)
    // A management operation occupies the FIFO slot behind each startup scan.
    await Promise.all([first, second].map(ctx => ctx.schedule.edit({ id: ScheduleId('missing'), action: 'delete' })))
    const row = storedUnit(await readFile(join(home, 'storages', 'schedule.json'), 'utf8')).tables.tasks[id]!
    expect(warnings.flatMap(w => w.mock.calls)).toEqual([])
    expect(admitted).toHaveLength(1)
    expect(row).toMatchObject({ status: 'ended', lastDelivery: { messageId: admitted[0] } })
  } finally {
    release.resolve(undefined)
    agent.cancel({ kind: 'user' })
    gate.resolve(undefined)
    await maintenance
  }
})

it('rechecks revisions and keeps unrelated rows on concurrent edits from independent snapshots', async () => {
  const a = await host()
  const b = await host()
  const record = createAfterScheduleRecord(id, 'Original', 3600, Date.now(), 'Original')
  const other = ScheduleId('other')
  await seedTasks(a.storageDomain, [boundTask(sessionId, record), boundTask(sessionId, { ...record, id: other })])
  await a.plugin(ScheduleService)
  await b.plugin(ScheduleService)
  const stale = await b.schedule.view({ id })
  if ('code' in stale || stale.updatedAt === undefined) throw new Error('Missing seeded revision')
  await Promise.all([
    a.schedule.edit({ id, action: 'update', patch: { prompt: 'Latest' } }),
    b.schedule.edit({ id: other, action: 'delete' }),
  ])
  const conflict = await b.schedule.edit({ id, action: 'update', expectedUpdatedAt: stale.updatedAt, patch: { prompt: 'Stale' } })
  expect(conflict).toMatchObject({ code: 'schedule_conflict' })
  for (const ctx of [a, b]) expect(await ctx.schedule.catalog()).toMatchObject([{ id, prompt: 'Latest' }])
})

it('repairs an interrupted receipt from the durable inbox instead of sending a new message', async () => {
  const ctx = await host()
  const agent = await ctx.agentLoop.create(sessionId)
  const gate = Promise.withResolvers<undefined>()
  const maintenance = agent.runMaintenance(() => gate.promise)
  const messages: string[] = []
  ctx.on('agent/inbox/inserted', ({ message }) => { messages.push(message.id) })
  ctx.on('schedule/resolve-agent', async () => agent)
  const record = createAfterScheduleRecord(id, 'Recover', 1, Date.now() - 2000, 'Recover')
  await seedTasks(ctx.storageDomain, [boundTask(sessionId, record)])
  // The JSONL listener still flushes successfully. A second listener fails the combined acknowledgment.
  const interrupt = ctx.on('session/flush', () => { throw new Error('interrupted acknowledgment') })
  try {
    const schedule = await ctx.plugin(ScheduleService)
    expect(await ctx.schedule.view({ id })).toMatchObject({ status: 'active' })
    expect(messages).toHaveLength(1)
    await schedule.dispose()
    interrupt()
    await ctx.plugin(ScheduleService)
    expect(await ctx.schedule.view({ id })).toMatchObject({ status: 'ended', lastDelivery: { messageId: messages[0] } })
    expect(new Set(messages).size).toBe(1)
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([messages[0]])
  } finally {
    interrupt()
    agent.cancel({ kind: 'user' })
    gate.resolve(undefined)
    await maintenance
  }
})

it('an already running peer with no timer catches up the latest occurrence after the creator exits', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const creator = await host()
  const peer = await host()
  const agent = await peer.agentLoop.create(sessionId)
  await peer.sessions.flush(agent.session)
  const gate = Promise.withResolvers<undefined>()
  const maintenance = agent.runMaintenance(() => gate.promise)
  peer.on('schedule/resolve-agent', async () => agent)
  try {
    await peer.plugin(ScheduleService)
    expect(await peer.schedule.catalog()).toEqual([])
    await creator.plugin(ScheduleService)
    const task = await creator.schedule.create({
      title: 'Overdue', prompt: 'Latest', timing: { kind: 'every', every_seconds: 60 }, target: { kind: 'session', sessionId },
    })
    await creator.fiber.dispose()
    // Skip several occurrences without giving the peer an earlier mutation or a restart to wake it.
    vi.setSystemTime(Date.parse(task.scheduledAt) + 180_000)
    await vi.advanceTimersByTimeAsync(30_000)
    const row = await peer.schedule.view({ id: task.id })
    expect(row).toMatchObject({
      scheduledAt: new Date(Date.parse(task.scheduledAt) + 240_000).toISOString(),
      lastDelivery: { scheduledAt: new Date(Date.parse(task.scheduledAt) + 180_000).toISOString() },
    })
    expect(agent.inbox.nextTurn).toHaveLength(1)
  } finally {
    agent.cancel({ kind: 'user' })
    gate.resolve(undefined)
    await maintenance
  }
})
