/** Browser wire client: Remote transport and connection generations. */
import type { Context } from '@deepseek-ai/cordis'
import {
  ConnectionController,
  type ConnectionRecoveryConfig,
  type ConnectionGeneration,
  type ConnectionGenerationSource,
  type ConnectionSinks,
  type ConnectionState,
} from './connection.ts'
import { createWebConnectionRpc, type RpcFetch, type RpcGenerationSignal, type RpcStreamOpen } from './rpc.ts'
import { isLoopbackHostname } from '../loopback-hostname.ts'
import {
  parseGatewayEpoch,
  parseGatewayGenId,
  type ClientConnectionRpc,
  type GatewayEpoch,
  type GatewayGenId,
} from '../rpc.ts'
import { resolveConnectionConfig } from '../recovery-config.ts'
import type { ConnectionInteractions } from '../connect-protocol.ts'
import { openConnectionWebSocket, type ConnectionWebSocket, type ConnectionWebSocketFactory } from './socket.ts'

export type { ConnectionInteractions } from '../connect-protocol.ts'
export type { ConnectionWebSocket, ConnectionWebSocketFactory } from './socket.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A connection generation was established. Wire-derived caches must
     * repull; long-lived streams own their own resume and baseline lifecycle.
     * @mode emit
     */
    'connection/reset'(): void
  }
}

// ---- Browser-safe protocol and shared value re-exports ----
export type {
  MessageId,
  GatewayEpoch,
  GatewayGenId,
  RpcRequest, RpcResponse, RpcResult,
  ClientRequest, ServerResponse, RpcMessage,
  SessionId, SessionEvent, ContentBlock, StreamChunk,
} from './api.ts'
export {
  RpcId,
  parseGatewayEpoch,
  parseGatewayGenId,
  transportError,
} from './api.ts'

// Connection loop types are public through ConnectionHandle.start; the
// controller remains package-internal.
export type {
  ConnectionRecoveryConfig,
  ConnectionGeneration,
  ConnectionGenerationSource,
  ConnectionHostInfo,
  ConnectionSinks,
  ConnectionState,
} from './connection.ts'
export type {
  ClientConnectionRpc, ConnectionRpcFailure, ConnectionRpcResult,
} from '../rpc.ts'
export type { RpcFetch, RpcGenerationSignal } from './rpc.ts'

/** Observable identity and Host facts for the active connection generation. */
export interface ConnectionGenerationState {
  /** Active generation, or undefined before readiness and while reconnecting. */
  getSnapshot(): ConnectionGeneration | undefined
  /** Subscribe to generation establishment, replacement, and loss. */
  subscribe(listener: () => void): () => void
}

/** Observable recovery lifecycle of the owned Connection loop. */
export interface ConnectionStateSource {
  /** Current state, or undefined before the first connection outcome. */
  getSnapshot(): ConnectionState | undefined
  /** Subscribe to state changes. */
  subscribe(listener: () => void): () => void
}

/** Required services (none — this is the wire root). */
export const inject: string[] = []

/**
 * Physical carrier selected when the Connection service is installed. The
 * served web app omits it and gets HTTP + WebSocket; a shell that owns a
 * different transport (the worker preview's postMessage tunnel) provides both
 * halves instead of forking this plugin.
 */
export interface ClientTransportHooks {
  /**
   * Already decoded logical RPC carrier. When present it replaces the HTTP
   * caller outright: no envelopes, no `fetch`, no `openStream` (an in-process
   * Host such as a test mock plugs in here).
   */
  rpc?: ClientConnectionRpc
  /** Transport for generic unary RPC channels (the Typert gateway); unused when `rpc` is present. */
  fetch?: RpcFetch
  /** Worker-local Gateway stream carrier; absent when the page uses the Gateway WebSocket or `rpc` is present. */
  openStream?: RpcStreamOpen
  /**
   * Bundle transport for the module system, present when the carrier also owns
   * bundle bytes (the worker tunnel). Absent in the served web app, whose
   * bundles load over HTTP.
   */
  loadBundle?(url: string): Promise<void>
  /**
   * Package-asset resolver for the module system, present when the page cannot
   * request `plugins/<package>/assets/<path>` itself (the worker tunnel): it
   * maps each reference to a URL the page can load. Absent in the served web app.
   */
  resolveAsset?(reference: string): string
  /**
   * The transport owner declares the page owns the Host outright: the Host
   * runs inside a worker this page spawned, so no other party can reach it and
   * the loopback stand-in for "the owner's own machine" is vacuous.
   * `ctx.connection.isLoopback` then reports the privileged surface reachable
   * regardless of the page authority. Only a shell that assembles its own
   * transport can set this; served pages never carry the global at all.
   */
  ownsHost?: boolean
  /** Authenticated WebSocket factory; omission uses the browser API and its cookie jar. */
  createWebSocket?: ConnectionWebSocketFactory
  /** Host base URL for desktop or Node sockets; omission uses the document base. */
  streamBaseUrl?: string
}

/** Page global carrying {@link ClientTransportHooks}; absent in the served web app. */
interface ClientTransportGlobal {
  __DSH_TRANSPORT__?: ClientTransportHooks
  __DSH_CONNECTION_RECOVERY__?: unknown
}

/** Browser location fields used to classify loopback authority. */
export interface ConnectionLocation {
  readonly hostname: string
}

/** Instance-local inputs for installing a Connection service. */
export interface ConnectionInstallOptions {
  /** Forwarded-event participation; omission selects answer for a page and none otherwise. */
  readonly interactions?: ConnectionInteractions
  /** Explicit physical carrier; omit for the browser HTTP + WebSocket carrier. */
  readonly transport?: ClientTransportHooks
  /** Reconnect timing overrides; omitted fields use controller defaults. */
  readonly recovery?: ConnectionRecoveryConfig
  /** Page location; omit for a non-browser composition. */
  readonly location?: ConnectionLocation
}

/**
 * The ctx.connection service API. API Gateway supplies generation readiness
 * and reset callbacks; Connection stays independent of downstream domain state.
 */
export interface ConnectionHandle {
  /** Forwarded-event participation selected at installation. */
  readonly interactions: ConnectionInteractions
  /**
   * Whether the privileged surface is reachable: the page authority is
   * loopback, the transport declares the page owns the Host
   * ({@link ClientTransportHooks.ownsHost}), or the context is not a browser.
   */
  readonly isLoopback: boolean
  /** Current Remote event generation and the Host facts carried by its opening frame. */
  readonly generation: ConnectionGenerationState
  /** Current recovery lifecycle for connection-specific consumers. */
  readonly state: ConnectionStateSource
  /** Generic logical RPC channels over the same Connection transport. */
  readonly rpc: ClientConnectionRpc
  /**
   * Create a socket on the selected carrier; the channel owns framing and closing.
   * @param path - absolute logical channel path, resolved beneath the Host mount.
   * @returns a newly connecting socket using the installed authentication factory.
   */
  openWebSocket(path: string): ConnectionWebSocket
  /** Reset retry progression and replace the current attempt immediately. */
  reconnect(): void
  /**
   * Feed Gateway generation routing headers observed by non-RPC browser
   * transports (such as background file uploads) into the same cutover tracker.
   * @param signal - gateway epoch/generation metadata from HTTP response headers.
   */
  observeGenerationSignal?(signal: RpcGenerationSignal): void
  /**
   * Record the authoritative Host generation identity announced over the active
   * Remote-event WebSocket stream (delivered immediately after `ready`).
   * If an HTTP response already observed a newer generation or different epoch,
   * triggers an immediate WebSocket reconnect to converge onto the active Host.
   * @param epoch - opaque Gateway process epoch scoping {@link genId}, if present.
   * @param genId - authoritative Host generation serving the active WebSocket stream.
   */
  observeWsGeneration?(epoch: GatewayEpoch | undefined, genId: GatewayGenId): void
  /**
   * Register the sole source defining Host generations. The source reports
   * ready only after its incremental listeners are attached.
   * @param source - long-lived generation source owned by the push carrier.
   * @returns disposer withdrawing the source and stopping an active loop.
   */
  registerGenerationSource(source: ConnectionGenerationSource): () => void
  /**
   * Start the connect/reconnect loop with the consumer's state callbacks.
   * API Gateway owns the loop; a second call throws.
   * @param sinks - connection-state callbacks.
   * @param config - explicit timing overrides; omitted fields use Host bootstrap timing.
   * @returns lifecycle controls for the loop.
   */
  start(sinks: ConnectionSinks, config?: ConnectionRecoveryConfig): ConnectionLoop
}

/** Controls retained by the sole owner of a running connection loop. */
export interface ConnectionLoop {
  /** Stop the loop and withdraw its active generation. */
  stop(): void
}

interface ConnectionOwner {
  readonly token: object
  readonly source: ConnectionGenerationSource
  readonly controller: ConnectionController
  readonly stopNetworkWatch: () => void
}

interface BrowserNetworkTarget {
  readonly navigator?: { readonly onLine?: boolean }
  addEventListener(type: 'online' | 'offline', listener: () => void): void
  removeEventListener(type: 'online' | 'offline', listener: () => void): void
}

function watchBrowserNetwork(controller: ConnectionController): () => void {
  const browser = (globalThis as { readonly window?: BrowserNetworkTarget }).window
  const initiallyAvailable = browser?.navigator?.onLine
  if (browser === undefined || initiallyAvailable === undefined) return () => {}
  const online = (): void => { controller.setNetworkAvailable(true) }
  const offline = (): void => { controller.setNetworkAvailable(false) }
  controller.setNetworkAvailable(initiallyAvailable)
  browser.addEventListener('online', online)
  browser.addEventListener('offline', offline)
  return () => {
    browser.removeEventListener('online', online)
    browser.removeEventListener('offline', offline)
  }
}

/**
 * Install one Context-owned Connection service from explicit composition inputs.
 * @param ctx - client Cordis context.
 * @param options - interaction participation, physical carrier, reconnect timing, and page location.
 */
export function installConnection(ctx: Context, options: ConnectionInstallOptions = {}): void {
  const pageLocation = options.location
  const transport = options.transport
  const recovery = options.recovery ?? {}
  const interactions = options.interactions ?? (pageLocation === undefined ? 'none' : 'answer')
  let generationSource: ConnectionGenerationSource | undefined
  let owner: ConnectionOwner | undefined
  let generationId = 0
  let generation: ConnectionGeneration | undefined
  let state: ConnectionState | undefined
  let wsEpoch: GatewayEpoch | undefined
  let wsGenId: GatewayGenId | undefined
  let fallbackEpoch: GatewayEpoch | undefined
  let fallbackHttpGenId: GatewayGenId | undefined
  let requestedCutover: { readonly epoch?: GatewayEpoch; readonly genId: GatewayGenId } | undefined
  const handleGenerationSignal = (signal: RpcGenerationSignal): void => {
    if (signal.crossGen) return
    const targetGenId = signal.cutoverGenId ?? signal.genId
    if (targetGenId === undefined) return

    const currentEpoch = wsEpoch ?? fallbackEpoch
    const epochChanged = signal.epoch !== undefined
      && currentEpoch !== undefined
      && signal.epoch !== currentEpoch

    if (epochChanged) {
      if (requestedCutover?.epoch === signal.epoch && requestedCutover.genId === targetGenId) return
      fallbackEpoch = signal.epoch
      fallbackHttpGenId = targetGenId
      if (owner !== undefined) {
        requestedCutover = { epoch: signal.epoch, genId: targetGenId }
        owner.controller.reconnect()
      }
      return
    }

    if (signal.epoch !== undefined && fallbackEpoch === undefined) {
      fallbackEpoch = signal.epoch
    }

    // Authoritative WS ready genId takes precedence over HTTP inference.
    const baselineGenId = wsGenId ?? fallbackHttpGenId
    if (baselineGenId === undefined) {
      fallbackHttpGenId = targetGenId
      if (signal.cutoverGenId !== undefined && owner !== undefined) {
        requestedCutover = {
          ...(signal.epoch === undefined ? {} : { epoch: signal.epoch }),
          genId: targetGenId,
        }
        owner.controller.reconnect()
      }
      return
    }

    if (targetGenId === baselineGenId) return

    const prevNum = Number(baselineGenId)
    const nextNum = Number(targetGenId)
    // Within the same gateway epoch, never move backwards on late/out-of-order responses
    // (even when the stale response carried an explicit cutover header).
    if (Number.isInteger(prevNum) && Number.isInteger(nextNum) && nextNum < prevNum) return

    if (requestedCutover !== undefined
      && (signal.epoch === undefined || requestedCutover.epoch === undefined || requestedCutover.epoch === signal.epoch)) {
      if (requestedCutover.genId === targetGenId) return
      const reqNum = Number(requestedCutover.genId)
      if (Number.isInteger(reqNum) && Number.isInteger(nextNum) && nextNum < reqNum) return
    }

    fallbackHttpGenId = targetGenId
    if (owner !== undefined) {
      requestedCutover = {
        ...(signal.epoch === undefined ? {} : { epoch: signal.epoch }),
        genId: targetGenId,
      }
      owner.controller.reconnect()
    }
  }
  const rpc = transport?.rpc ?? createWebConnectionRpc(transport?.fetch, transport?.openStream, handleGenerationSignal)
  const generationListeners = new Set<() => void>()
  const stateListeners = new Set<() => void>()
  const publishGeneration = (next: ConnectionGeneration | undefined): void => {
    if (Object.is(generation, next)) return
    generation = next
    for (const listener of [...generationListeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[connection] generation listener threw:', error)
      }
    }
  }
  const publishState = (next: ConnectionState | undefined): void => {
    if (state === next) return
    state = next
    for (const listener of [...stateListeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[connection] state listener threw:', error)
      }
    }
  }
  const releaseOwner = (current: ConnectionOwner): void => {
    if (owner !== current) return
    owner = undefined
    wsEpoch = undefined
    wsGenId = undefined
    fallbackEpoch = undefined
    fallbackHttpGenId = undefined
    requestedCutover = undefined
    current.stopNetworkWatch()
    current.controller.stop()
    publishGeneration(undefined)
    publishState(undefined)
  }
  const handle: ConnectionHandle = {
    interactions,
    openWebSocket: path => openConnectionWebSocket(path, transport?.createWebSocket, transport?.streamBaseUrl),
    isLoopback: transport?.ownsHost === true || pageLocation === undefined || isLoopbackHostname(pageLocation.hostname),
    generation: {
      getSnapshot: () => generation,
      subscribe: (listener) => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        stateListeners.add(listener)
        return () => { stateListeners.delete(listener) }
      },
    },
    rpc,
    reconnect() {
      owner?.controller.reconnect()
    },
    observeGenerationSignal(signal) {
      const epoch = parseGatewayEpoch(signal.epoch)
      const genId = parseGatewayGenId(signal.genId)
      const cutoverGenId = parseGatewayGenId(signal.cutoverGenId)
      if (epoch === undefined && genId === undefined && cutoverGenId === undefined) return
      handleGenerationSignal({
        ...(epoch === undefined ? {} : { epoch }),
        ...(genId === undefined ? {} : { genId }),
        ...(cutoverGenId === undefined ? {} : { cutoverGenId }),
        crossGen: signal.crossGen === true,
      })
    },
    observeWsGeneration(epoch, genId) {
      const priorFallbackEpoch = fallbackEpoch
      const priorFallbackGenId = fallbackHttpGenId
      wsEpoch = epoch
      wsGenId = genId
      if (generation !== undefined) {
        publishGeneration({
          id: generation.id,
          host: {
            home: generation.host.home,
            ...(epoch === undefined ? {} : { gatewayEpoch: epoch }),
            gatewayGenId: genId,
          },
        })
      }
      // If an HTTP response already landed from a different epoch or a newer
      // generation before this WS metadata frame arrived, converge immediately.
      const epochAdvanced = priorFallbackEpoch !== undefined
        && epoch !== undefined
        && priorFallbackEpoch !== epoch
      let genAdvanced = false
      if (!epochAdvanced && priorFallbackGenId !== undefined && priorFallbackGenId !== genId) {
        const wsNum = Number(genId)
        const httpNum = Number(priorFallbackGenId)
        genAdvanced = !(Number.isInteger(wsNum) && Number.isInteger(httpNum) && httpNum < wsNum)
      }
      if ((epochAdvanced || genAdvanced) && priorFallbackGenId !== undefined && owner !== undefined) {
        const alreadyRequested = requestedCutover?.genId === priorFallbackGenId
          && (priorFallbackEpoch === undefined || requestedCutover?.epoch === priorFallbackEpoch)
        if (!alreadyRequested) {
          requestedCutover = {
            ...(priorFallbackEpoch === undefined ? {} : { epoch: priorFallbackEpoch }),
            genId: priorFallbackGenId,
          }
          owner.controller.reconnect()
        }
        return
      }
      fallbackEpoch = epoch
      fallbackHttpGenId = genId
      requestedCutover = undefined
    },
    registerGenerationSource(source) {
      if (generationSource !== undefined) {
        throw new Error('connection: a generation source is already registered')
      }
      generationSource = source
      return () => {
        if (generationSource !== source) return
        generationSource = undefined
        const current = owner
        if (current?.source === source) releaseOwner(current)
      }
    },
    start(sinks, config) {
      if (owner !== undefined) throw new Error('connection: the stream loop is already owned by another consumer')
      const source = generationSource
      if (source === undefined) throw new Error('connection: no generation source is registered')
      const token = {}
      const ownsGeneration = (): boolean => owner?.token === token
      const controller = new ConnectionController(source, {
        ...sinks,
        onConnected: (host) => {
          if (host.gatewayGenId !== undefined) {
            wsEpoch = host.gatewayEpoch
            wsGenId = host.gatewayGenId
            fallbackEpoch = host.gatewayEpoch
            fallbackHttpGenId = host.gatewayGenId
            requestedCutover = undefined
          } else {
            wsEpoch = host.gatewayEpoch
            wsGenId = undefined
            // Legacy Host without ready genId: if this reconnect was triggered by
            // an explicit cutover, preserve that target as fallbackHttpGenId; on
            // an unsolicited reconnect (e.g. gateway restart), clear the baseline.
            if (requestedCutover !== undefined) {
              fallbackEpoch = requestedCutover.epoch
              fallbackHttpGenId = requestedCutover.genId
              requestedCutover = undefined
            } else {
              fallbackEpoch = host.gatewayEpoch
              fallbackHttpGenId = undefined
            }
          }
          const nextGeneration = { id: ++generationId, host }
          publishGeneration(nextGeneration)
          if (!ownsGeneration() || !Object.is(generation, nextGeneration)) return
          sinks.onConnected?.(host)
        },
        onStateChange: (state) => {
          if (state !== 'connected') {
            publishGeneration(undefined)
          }
          if (!ownsGeneration()) return
          publishState(state)
          sinks.onStateChange?.(state)
        },
      }, { ...recovery, ...config })
      const current = { token, source, controller, stopNetworkWatch: watchBrowserNetwork(controller) }
      owner = current
      controller.start()
      return {
        stop: () => { releaseOwner(current) },
      }
    },
  }
  ctx.provide('connection', handle)
}

/**
 * Client plugin body: read the page composition and install its Connection service.
 * @param ctx - client Cordis context.
 */
export function apply(ctx: Context): void {
  const globals = globalThis as ClientTransportGlobal
  const pageLocation = typeof location === 'undefined' ? undefined : location
  const transport = globals.__DSH_TRANSPORT__
  installConnection(ctx, {
    ...(transport === undefined ? {} : { transport }),
    recovery: resolveConnectionConfig(globals.__DSH_CONNECTION_RECOVERY__),
    ...(pageLocation === undefined ? {} : { location: pageLocation }),
  })
}
