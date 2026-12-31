/** Browser caller for generic Connection unary RPC channels. */

import {
  RpcId,
  parseGatewayEpoch,
  parseGatewayGenId,
  type ClientRequest,
  type GatewayEpoch,
  type GatewayGenId,
  type RpcId as RpcIdType,
} from '../rpc.ts'
import type { ClientConnectionRpc, ConnectionRpcResult } from '../rpc.ts'
import { randomUuid } from './random-uuid.ts'

const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

/**
 * Transport this caller posts through; same signature as the global `fetch`.
 * Receives the document-relative route so a carrier resolves it against its own base.
 */
export type RpcFetch = (input: string | URL, init: RequestInit) => Promise<Response>

/** Worker-local opener for decoded Gateway Remote streams; `uplink` carries the Client's items for the stream. */
export type RpcStreamOpen = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  uplink?: AsyncIterable<unknown>,
) => AsyncIterable<unknown>

/** Generation routing metadata observed on HTTP RPC responses from the Gateway. */
export interface RpcGenerationSignal {
  readonly epoch?: GatewayEpoch
  readonly genId?: GatewayGenId
  readonly cutoverGenId?: GatewayGenId
  readonly crossGen: boolean
}

const MAX_ROUTE_SESSION_IDS = 4

function isSafeRouteSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && !value.includes(',')
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0')
    && !value.includes('\r')
    && !value.includes('\n')
    && !value.includes('..')
}

/**
 * Extract safe Session routing identities from a unary RPC payload so the
 * dual-generation gateway can route large/streamed bodies without 64 KiB prefix heuristics.
 */
function extractRouteSessionHeader(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined
  const args = isRecord(payload.args) ? payload.args : payload
  const request = isRecord(args.request) ? args.request : undefined
  const address = isRecord(args.address) ? args.address : (request !== undefined && isRecord(request.address) ? request.address : undefined)
  const target = isRecord(args.target) ? args.target : undefined
  const candidates: unknown[] = [
    request?.sessionId,
    request?.childSessionId,
    args.sessionId,
    args.childSessionId,
    args.agentId,
    args.lead,
    args.sourceSessionId,
    typeof args.target === 'string' ? args.target : target?.sessionId,
    address?.childSessionId,
    address?.sessionId,
    args.id,
  ]
  const unique: string[] = []
  for (const candidate of candidates) {
    if (!isSafeRouteSessionId(candidate)) continue
    if (unique.includes(candidate)) continue
    unique.push(candidate)
    if (unique.length >= MAX_ROUTE_SESSION_IDS) break
  }
  return unique.length > 0 ? unique.join(',') : undefined
}

/**
 * Extract gateway generation signal headers from an HTTP Headers object.
 * @param headers - HTTP response headers carrying optional `x-dsh-gen*` signals.
 * @returns parsed generation signal, or `undefined` when no valid generation headers are present.
 */
export function readGenerationSignalFromHeaders(headers: Headers): RpcGenerationSignal | undefined {
  const epoch = parseGatewayEpoch(headers.get('x-dsh-gen-epoch'))
  const genId = parseGatewayGenId(headers.get('x-dsh-gen'))
  const cutoverGenId = parseGatewayGenId(headers.get('x-dsh-gen-cutover'))
  const crossGen = headers.get('x-dsh-gen-cross-gen') === '1'
  if (genId === undefined && cutoverGenId === undefined && epoch === undefined) return undefined
  return {
    ...(epoch === undefined ? {} : { epoch }),
    ...(genId === undefined ? {} : { genId }),
    ...(cutoverGenId === undefined ? {} : { cutoverGenId }),
    crossGen,
  }
}

/**
 * Create the browser-backed generic RPC caller.
 * @param doFetch - transport override; defaults to the page's global fetch.
 * @param openStream - optional worker-local Gateway stream carrier.
 * @param onGenerationSignal - optional observer for Gateway generation cutover headers.
 * @returns caller that owns request correlation and response-envelope validation.
 */
export function createWebConnectionRpc(
  doFetch?: RpcFetch,
  openStream?: RpcStreamOpen,
  onGenerationSignal?: (signal: RpcGenerationSignal) => void,
): ClientConnectionRpc {
  const send: RpcFetch = doFetch ?? ((input, init) => globalThis.fetch(input, init))
  return {
    async call(channel, endpoint, payload, signal, options) {
      assertTarget(channel, endpoint)
      const rpcId = RpcId(randomUuid())
      const message: ClientRequest = {
        type: 'client-request',
        rpcId,
        method: endpoint,
        payload,
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      const routeSession = extractRouteSessionHeader(payload)
      if (routeSession !== undefined) headers['x-dsh-route-session'] = routeSession
      if (options?.targetGenId !== undefined && options.targetGenId.length > 0) {
        headers['x-dsh-target-gen'] = options.targetGenId
      }
      if (options?.targetEpoch !== undefined && options.targetEpoch.length > 0) {
        headers['x-dsh-target-epoch'] = options.targetEpoch
      }
      // The channel key is absolute; a page posts the document-relative form, and
      // a carrier that resolves against the Host root accepts the same form.
      const route = `${channel}/${endpoint}`.slice(1)
      const response = await send(
        route,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
          ...signal === undefined ? {} : { signal },
        },
      )
      if (onGenerationSignal !== undefined && response.status < 500) {
        const genSignal = readGenerationSignalFromHeaders(response.headers)
        if (genSignal !== undefined) {
          try {
            onGenerationSignal(genSignal)
          } catch (_signalError: unknown) {
            // Generation cutover signaling is best-effort and must never break an RPC response.
          }
        }
      }
      if (!response.ok) {
        throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`)
      }
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      const full = mediaType === 'multipart/form-data'
        ? await parseBinaryResponse(response)
        : parseConnectionResponse(await response.json())
      signal?.throwIfAborted()
      if (full.rpcId !== rpcId) {
        throw new Error(`rpcId mismatch for ${endpoint}: sent ${rpcId}, got ${full.rpcId}`)
      }
      return full.result
    },
    ...openStream === undefined ? {} : {
      open(channel, endpoint, payload, signal, uplink) {
        assertTarget(channel, endpoint)
        if (channel !== '/api') {
          throw new Error(`connection: worker-local streams require the /api channel, got ${JSON.stringify(channel)}`)
        }
        return openStream(endpoint, payload, signal, uplink)
      },
    },
  }
}

async function parseBinaryResponse(response: Response): Promise<ReturnType<typeof parseConnectionResponse>> {
  const body = await response.formData()
  const fields = new Map<string, string | Blob>()
  for (const [name, value] of body) {
    if (fields.has(name)) throw new TypeError('connection: invalid binary response fields')
    fields.set(name, value)
  }
  const metadata = fields.get('metadata')
  fields.delete('metadata')
  if (typeof metadata !== 'string') {
    throw new TypeError('connection: invalid binary response fields')
  }
  const envelope: unknown = JSON.parse(metadata)
  const full = parseConnectionResponse(envelope)
  if (!full.result.ok || !isRecord(envelope) || !Array.isArray(envelope.attachments) || envelope.attachments.length === 0) {
    throw new TypeError('connection: invalid binary response result')
  }
  const root = { value: full.result.value }
  for (const attachment of envelope.attachments) {
    if (!isRecord(attachment) || attachment.codec !== 'bytes' || typeof attachment.part !== 'string'
      || !Array.isArray(attachment.path)) {
      throw new TypeError('connection: invalid binary response attachment')
    }
    const data = fields.get(attachment.part)
    fields.delete(attachment.part)
    if (!(data instanceof Blob)) {
      throw new TypeError('connection: invalid binary response fields')
    }
    let parent: object = root
    let key: string | number = 'value'
    for (const segment of attachment.path) {
      const value: unknown = Reflect.get(parent, key)
      if (typeof value !== 'object' || value === null) {
        throw new TypeError('connection: invalid binary response path')
      }
      if (Array.isArray(value)) {
        if (typeof segment !== 'number' || !Number.isSafeInteger(segment) || segment < 0 || segment >= value.length) {
          throw new TypeError('connection: invalid binary response path')
        }
      } else if (typeof segment !== 'string') {
        throw new TypeError('connection: invalid binary response path')
      }
      if (!Object.hasOwn(value, segment)) throw new TypeError('connection: invalid binary response path')
      parent = value
      key = segment
    }
    if (Reflect.get(parent, key) !== null) throw new TypeError('connection: invalid binary response placeholder')
    Object.defineProperty(parent, key, {
      value: new Uint8Array(await data.arrayBuffer()), enumerable: true, writable: true, configurable: true,
    })
  }
  if (fields.size !== 0) throw new TypeError('connection: invalid binary response fields')
  return {
    rpcId: full.rpcId,
    result: { ok: true, value: root.value },
  }
}

function parseConnectionResponse(value: unknown): {
  readonly rpcId: RpcIdType
  readonly result: ConnectionRpcResult<unknown>
} {
  if (!isRecord(value) || value.type !== 'server-response' || typeof value.rpcId !== 'string') {
    throw new TypeError('connection: invalid server-response envelope')
  }
  const result = value.result
  if (!isRecord(result)) throw new TypeError('connection: invalid server-response result')
  if (result.ok === true) {
    return {
      rpcId: RpcId(value.rpcId),
      result: { ok: true, value: result.value },
    }
  }
  if (result.ok !== false || !isRecord(result.error)) {
    throw new TypeError('connection: invalid server-response result')
  }
  const error = result.error
  if (typeof error.code !== 'string' || typeof error.message !== 'string' || !isRecord(error.details)) {
    throw new TypeError('connection: invalid server-response failure')
  }
  return {
    rpcId: RpcId(value.rpcId),
    result: {
      ok: false,
      error: { code: error.code, message: error.message, details: error.details },
    },
  }
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertTarget(channel: string, endpoint: string): void {
  const segments = endpoint.split('/')
  if (!CHANNEL_PATTERN.test(channel)
    || segments.some(segment =>
      segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    throw new Error(`connection: invalid RPC target ${JSON.stringify(`${channel}/${endpoint}`)}`)
  }
}
