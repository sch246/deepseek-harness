/** Deployment-owned admission preserves request trust and browser owner identity. */
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it } from 'vitest'
import { apply, Config, inject, type ConnectionConfig, type HostConnectionHandle, type PeerScope } from '../src/index.ts'
import { RecordCredentials } from './browser-credentials.ts'

async function serve(config: ConnectionConfig) {
  const ctx = new Context()
  const credentials = new RecordCredentials()
  ctx.provide('credentials', credentials as unknown as CredentialProvider)
  const routes = new Set<WebRoute>()
  ctx.provide('webServer', {
    register(route: WebRoute) {
      routes.add(route)
      return () => { routes.delete(route) }
    },
  } as WebServer)
  const fiber = ctx.plugin({ inject, apply }, config)
  await fiber.await()
  const connection = ctx.get('connection') as HostConnectionHandle
  const peers: PeerScope[] = []
  const remove = connection.rpc.intercept('/api', endpoint => endpoint === 'fixture/read', async (_endpoint, _payload, _signal, peer) => {
    peers.push(peer)
    return { ok: true, value: 'accepted' }
  })
  const server = createServer((req, res) => {
    if (req.url === '/') {
      if (connection.authorizeIndex(req, res)) res.end('index')
      return
    }
    const route = [...routes].find(candidate => req.url?.startsWith(candidate.path))
    if (route === undefined) { res.writeHead(404); res.end(); return }
    void route.handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const call = (url: string, headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'probe', method: 'fixture/read', payload: {} })
    const req = request({ hostname: '127.0.0.1', port, path: url, method: url === '/' ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', connection: 'close', ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }) })
    })
    req.on('error', reject)
    req.end(url === '/' ? undefined : body)
  })
  return { connection, credentials, peers, call, remove, async close() {
    await remove()
    await fiber.dispose()
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve() }))
    expect(routes.size).toBe(0)
  } }
}

describe('trusted network credential selection', () => {
  it('defaults to token and refuses unsupported credential policies', () => {
    expect(Config({}).authMode).toBe('token')
    expect(() => Config({ authMode: 'trusted' })).toThrow()
  })

  it('keeps default authentication over real index and HTTP requests', async () => {
    const fixture = await serve({ trustedHosts: ['harness.example'] })
    try {
      expect(fixture.credentials.modifies).toBe(1)
      expect(new URL(fixture.connection.authenticatedUrl('http://harness.example/')).searchParams.has('token')).toBe(true)
      for (const url of ['/', '/api/fixture/read']) {
        expect((await fixture.call(url, { host: 'harness.example' })).status).toBe(401)
        expect((await fixture.call(url, { host: 'other.example' })).status).toBe(403)
      }
      expect(fixture.peers).toEqual([])
    } finally { await fixture.close() }
  })

  it('omits credentials only for explicitly selected network admission, retaining every trust rejection and the browser owner Peer', async () => {
    const fixture = await serve({ authMode: 'none', trustedHosts: ['harness.example'] })
    try {
      expect(fixture.credentials.modifies).toBe(0)
      expect(fixture.connection.authenticatedUrl('http://harness.example/mount/')).toBe('http://harness.example/mount/')
      for (const url of ['/', '/api/fixture/read']) {
        expect((await fixture.call(url, { host: 'harness.example' })).status).toBe(200)
        for (const headers of [
          { host: 'other.example' },
          { host: 'harness.example', origin: 'http://other.example' },
          { host: 'harness.example', 'sec-fetch-site': 'cross-site' },
        ]) expect((await fixture.call(url, headers)).status).toBe(403)
      }
      expect(fixture.peers).toEqual([fixture.connection.browserPeer])
      await fixture.remove()
      expect((await fixture.call('/api/fixture/read', { host: 'harness.example' })).status).toBe(404)
    } finally { await fixture.close() }
  })
})
