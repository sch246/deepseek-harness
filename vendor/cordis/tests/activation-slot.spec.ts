import { describe, expect, it } from 'vitest'
import {
  Context,
  Service,
  type SlotCutoverEvent,
  type SlotRetiredEvent,
} from '../src/index.ts'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ActivationSlot (operation-captured cutover gate)', () => {
  it('preserves in-flight async operations on gen 1, routes new calls to gen 2, retires gen 1 on drain, with zero consumer restarts', async () => {
    const ctx = new Context()
    const cutoverEvents: SlotCutoverEvent[] = []
    const retiredEvents: SlotRetiredEvent[] = []
    ctx.kernel.onSlotCutover(e => cutoverEvents.push(e))
    ctx.kernel.onSlotRetired(e => retiredEvents.push(e))

    const gate = createDeferred<string>()
    let gen1ReadsOwnState: string | undefined

    class ToolsV1 extends Service {
      readonly version = 'v1'
      constructor(ctx: Context) {
        super(ctx, 'tools')
      }
      async runSlow(tag: string) {
        const payload = await gate.promise
        // Must still read gen 1's own instance state even after gen 2 is active
        gen1ReadsOwnState = this.version
        return `${this.version}:${tag}:${payload}`
      }
      getVersion() {
        return this.version
      }
    }

    class ToolsV2 extends Service {
      readonly version = 'v2'
      constructor(ctx: Context) {
        super(ctx, 'tools')
      }
      async runSlow(tag: string) {
        return `${this.version}:${tag}:immediate`
      }
      getVersion() {
        return this.version
      }
    }

    let consumerInitCount = 0
    let consumerDisposeCount = 0
    let consumerCtx!: Context

    const consumerPlugin = {
      name: 'agent-consumer',
      inject: ['tools'],
      apply(c: Context) {
        consumerInitCount++
        consumerCtx = c
        return () => {
          consumerDisposeCount++
        }
      },
    }

    const provider1 = ctx.plugin(ToolsV1)
    const consumer = ctx.plugin(consumerPlugin)
    await Promise.all([provider1.await(), consumer.await()])

    expect(consumerInitCount).toBe(1)
    expect(consumerDisposeCount).toBe(0)
    expect((consumerCtx as any).tools.getVersion()).toBe('v1')

    const slot = ctx.kernel.slots.getSlot('tools')!
    expect(slot).toBeDefined()
    expect(slot.activeGenerationId).toBe(1)
    const gen1 = slot.getGeneration(1)!
    let gen1RetiredCallbackFired = false
    gen1.onRetired(() => {
      gen1RetiredCallbackFired = true
    })

    // Start an in-flight async call on gen 1 and keep it suspended
    const inFlightPromise = (consumerCtx as any).tools.runSlow('op-1')
    expect(gen1.inFlightOps).toBe(1)
    expect(gen1.state).toBe('active')

    // Hot-swap provider gen 1 -> gen 2 inside atomic cutover while op-1 is in flight
    const cutoverResult = await ctx.kernel.slots.runAtomicCutover(async () => {
      await provider1.dispose()
      const provider2 = ctx.plugin(ToolsV2)
      await provider2.await()
    })

    // Consumer fiber MUST NOT have restarted or disposed!
    expect(consumerInitCount).toBe(1)
    expect(consumerDisposeCount).toBe(0)
    expect(consumerInitCount - 1).toBe(0) // restartCount === 0

    // Slot is now at gen 2; gen 1 is draining with 1 in-flight op
    expect(slot.activeGenerationId).toBe(2)
    expect(gen1.state).toBe('draining')
    expect(gen1.inFlightOps).toBe(1)
    expect(gen1.retiredAt).toBeUndefined()
    expect(gen1RetiredCallbackFired).toBe(false)

    // Cutover evidence accurately reports gen 1 -> gen 2 and protected consumer
    expect(cutoverResult.cutovers).toHaveLength(1)
    expect(cutoverResult.cutovers[0]).toMatchObject({
      service: 'tools',
      previousGenerationId: 1,
      nextGenerationId: 2,
      inFlightOpsOnPrevious: 1,
      protectedConsumers: ['agent-consumer'],
    })
    expect(cutoverResult.protectedConsumers).toEqual(['agent-consumer'])
    expect(cutoverEvents.at(-1)?.nextGenerationId).toBe(2)

    // New calls immediately route to gen 2 while gen 1 is still draining
    expect((consumerCtx as any).tools.getVersion()).toBe('v2')
    expect(await (consumerCtx as any).tools.runSlow('op-2')).toBe('v2:op-2:immediate')
    expect(slot.getGeneration(2)!.inFlightOps).toBe(0)

    // Release gen 1's suspended operation -> completes cleanly and retires gen 1
    gate.resolve('done')
    const op1Result = await inFlightPromise
    expect(op1Result).toBe('v1:op-1:done')
    expect(gen1ReadsOwnState).toBe('v1')
    expect(gen1.inFlightOps).toBe(0)
    expect(gen1.state).toBe('retired')
    expect(gen1.retiredAt).toBeTypeOf('number')
    expect(gen1RetiredCallbackFired).toBe(true)
    expect(retiredEvents).toContainEqual(expect.objectContaining({
      service: 'tools',
      generationId: 1,
    }))

    // Consumer STILL never restarted
    expect(consumerInitCount).toBe(1)
    expect(consumerDisposeCount).toBe(0)
  })

  it('tracks in-flight AsyncIterable streams on gen 1 until iteration completes', async () => {
    const ctx = new Context()
    const chunkGate = createDeferred<string>()

    const v1 = {
      async *stream() {
        yield 'v1-chunk-1'
        yield await chunkGate.promise
      },
      tag: () => 'v1',
    }
    const v2 = {
      async *stream() {
        yield 'v2-chunk-1'
      },
      tag: () => 'v2',
    }

    const p1 = ctx.plugin({
      name: 'llm-v1',
      apply(c) { c.provide('llm', v1) },
    })
    let consumerRestarts = -1
    let consumerCtx!: Context
    const consumer = ctx.plugin({
      name: 'stream-consumer',
      inject: ['llm'],
      apply(c) {
        consumerRestarts++
        consumerCtx = c
      },
    })
    await Promise.all([p1.await(), consumer.await()])

    const slot = ctx.kernel.slots.getSlot('llm')!
    const gen1 = slot.getGeneration(1)!

    const iter = ((consumerCtx as any).llm.stream() as AsyncIterable<string>)[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(first).toEqual({ done: false, value: 'v1-chunk-1' })
    expect(gen1.inFlightOps).toBe(1)

    await ctx.kernel.slots.runAtomicCutover(async () => {
      await p1.dispose()
      const p2 = ctx.plugin({
        name: 'llm-v2',
        apply(c) { c.provide('llm', v2) },
      })
      await p2.await()
    })

    expect(consumerRestarts).toBe(0)
    expect(gen1.state).toBe('draining')
    expect((consumerCtx as any).llm.tag()).toBe('v2')

    chunkGate.resolve('v1-chunk-2')
    expect(await iter.next()).toEqual({ done: false, value: 'v1-chunk-2' })
    expect(gen1.state).toBe('draining')
    expect(await iter.next()).toEqual({ done: true, value: undefined })
    expect(gen1.inFlightOps).toBe(0)
    expect(gen1.state).toBe('retired')
  })

  it('supports reflect.set in-place cutover and Service.bindingGranularity static declaration', async () => {
    const ctx = new Context()

    class CustomOpService extends Service {
      static override bindingGranularity = 'operation-captured' as const
      constructor(ctx: Context, public label: string) {
        super(ctx, 'customOp')
      }
      who() {
        return this.label
      }
    }

    let restarts = -1
    let consumerCtx!: Context
    const provider = ctx.plugin({
      name: 'custom-provider',
      apply(c) {
        new CustomOpService(c, 'first')
      },
    })
    const consumer = ctx.plugin({
      name: 'custom-consumer',
      inject: ['customOp'],
      apply(c) {
        restarts++
        consumerCtx = c
      },
    })
    await Promise.all([provider.await(), consumer.await()])

    expect(ctx.kernel.slots.getGranularity('customOp')).toBe('operation-captured')
    expect((consumerCtx as any).customOp.who()).toBe('first')
    expect(restarts).toBe(0)

    // In-place reflect.set replacement cuts over gen 1 -> gen 2 without restarting consumer
    provider.ctx.set('customOp', { who: () => 'second' })
    expect((consumerCtx as any).customOp.who()).toBe('second')
    expect(ctx.kernel.slots.getSlot('customOp')!.activeGenerationId).toBe(2)
    expect(restarts).toBe(0)
  })

  it('honestly cascades restarts for generation-captured stateful services (e.g. sessions)', async () => {
    const ctx = new Context()

    let sessionConsumerInit = 0
    let sessionConsumerDispose = 0
    let currentSessionVersion = ''

    const makeSessionProvider = (version: string) => ({
      name: `sessions-${version}`,
      apply(c: Context) {
        c.provide('sessions', { version })
      },
    })

    const sessionConsumer = {
      name: 'session-consumer',
      inject: ['sessions'],
      apply(c: Context) {
        sessionConsumerInit++
        currentSessionVersion = (c as any).sessions.version
        return () => {
          sessionConsumerDispose++
        }
      },
    }

    expect(ctx.kernel.slots.getGranularity('sessions')).toBe('generation-captured')

    const p1 = ctx.plugin(makeSessionProvider('s1'))
    const consumer = ctx.plugin(sessionConsumer)
    await Promise.all([p1.await(), consumer.await()])

    expect(sessionConsumerInit).toBe(1)
    expect(sessionConsumerDispose).toBe(0)
    expect(currentSessionVersion).toBe('s1')

    // Even inside runAtomicCutover, a generation-captured service MUST cascade restart its consumers
    await ctx.kernel.slots.runAtomicCutover(async () => {
      await p1.dispose()
      const p2 = ctx.plugin(makeSessionProvider('s2'))
      await p2.await()
    })
    await consumer.await()

    expect(sessionConsumerInit).toBe(2)
    expect(sessionConsumerDispose).toBe(1)
    expect(currentSessionVersion).toBe('s2')
  })

  it('tears down consumers honestly when an operation-captured service goes offline without a successor', async () => {
    const ctx = new Context()
    let consumerDisposed = 0

    const p1 = ctx.plugin({
      name: 'fs-v1',
      apply(c) { c.provide('fs', { read: () => 'ok' }) },
    })
    const consumer = ctx.plugin({
      name: 'fs-consumer',
      inject: ['fs'],
      apply() {
        return () => { consumerDisposed++ }
      },
    })
    await Promise.all([p1.await(), consumer.await()])
    expect(consumerDisposed).toBe(0)

    // Disposing inside runAtomicCutover WITHOUT mounting a successor must release hold & tear down consumer
    await ctx.kernel.slots.runAtomicCutover(async () => {
      await p1.dispose()
    })
    await consumer.await()

    expect(consumerDisposed).toBe(1)
  })

  it('preserves callable thenable identity (ctx.effect disposers) yielded inside sync generator effects and retires cleanly', async () => {
    const ctx = new Context()
    const registered = new Set<string>()
    const asyncGate = createDeferred<void>()

    class CommandsService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'commands')
      }

      register(name: string) {
        return this.ctx.effect(() => {
          registered.add(name)
          return () => {
            registered.delete(name)
          }
        }, `commands.register(${name})`)
      }

      registerAsync(name: string) {
        return this.ctx.effect(async () => {
          await asyncGate.promise
          registered.add(name)
          return () => {
            registered.delete(name)
          }
        }, `commands.registerAsync(${name})`)
      }
    }

    const provider1 = ctx.plugin(CommandsService)
    let directDispose!: () => void

    const consumer = ctx.plugin({
      name: 'command-compact-like',
      inject: ['commands'],
      apply(c: Context) {
        // Exact pattern used by command-compact: yielding ctx.commands.register(...)
        // inside a synchronous generator effect.
        c.effect(function* () {
          yield (c as any).commands.register('compact')
        }, 'command-compact lifecycle')

        // Direct call must also return a callable disposer function (not a plain Promise).
        directDispose = (c as any).commands.register('direct')
      },
    })

    await Promise.all([provider1.await(), consumer.await()])

    expect(typeof directDispose).toBe('function')
    expect(typeof (directDispose as any).then).toBe('function')
    expect(registered.has('compact')).toBe(true)
    expect(registered.has('direct')).toBe(true)

    // Calling the returned disposer directly must unregister immediately.
    directDispose()
    expect(registered.has('direct')).toBe(false)

    // Async callable thenable must keep gen 1 in-flight until setup settles,
    // while still returning a callable disposer function.
    const slot = ctx.kernel.slots.getSlot('commands')!
    const gen1 = slot.getGeneration(1)!
    const asyncDispose = (consumer.ctx as any).commands.registerAsync('slow-cmd')
    expect(typeof asyncDispose).toBe('function')
    expect(typeof asyncDispose.then).toBe('function')
    expect(gen1.inFlightOps).toBe(1)

    // Cutover gen 1 -> gen 2 while async effect setup is still in flight.
    await ctx.kernel.slots.runAtomicCutover(async () => {
      await provider1.dispose()
      const provider2 = ctx.plugin(CommandsService)
      await provider2.await()
    })
    expect(gen1.state).toBe('draining')
    expect(gen1.inFlightOps).toBe(1)

    // Settling the async effect must release inFlightOps and retire gen 1 cleanly.
    asyncGate.resolve()
    await asyncDispose
    await Promise.resolve()
    expect(registered.has('slow-cmd')).toBe(true)
    expect(gen1.inFlightOps).toBe(0)
    expect(gen1.state).toBe('retired')

    // Disposing the consumer fiber must automatically run all yielded/owned disposers.
    await consumer.dispose()
    expect(registered.has('compact')).toBe(false)
    expect(registered.has('slow-cmd')).toBe(false)
  })
})
