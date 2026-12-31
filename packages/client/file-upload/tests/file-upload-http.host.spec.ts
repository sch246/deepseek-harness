import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { handleFileUploadHttp } from '../src/http-route.ts'
import { FileUploads } from '../src/index.ts'

function request(input: {
  method?: string
  sessionId?: string
  name?: string
  mediaType?: string
  contentType?: string
  body?: Uint8Array
} = {}): Request {
  const query = new URLSearchParams()
  if (input.sessionId !== undefined) query.set('sessionId', input.sessionId)
  if (input.name !== undefined) query.set('name', input.name)
  if (input.mediaType !== undefined) query.set('mediaType', input.mediaType)
  const suffix = query.size === 0 ? '' : `?${query.toString()}`
  return new Request(`http://host/api/session/uploadFileBinary${suffix}`, {
    method: input.method ?? 'POST',
    headers: input.contentType === undefined ? {} : { 'content-type': input.contentType },
    ...(input.body === undefined ? {} : { body: new Blob([Uint8Array.from(input.body).buffer]) }),
  })
}

function uploads(result: unknown): FileUploads & {
  uploadStream: Mock<FileUploads['uploadStream']>
  uploadedChunks: Uint8Array[]
} {
  const uploadedChunks: Uint8Array[] = []
  const uploadStream = vi.fn<FileUploads['uploadStream']>(async (input) => {
    for await (const chunk of input.data) uploadedChunks.push(chunk)
    return await result as Awaited<ReturnType<FileUploads['uploadStream']>>
  })
  return {
    uploadedChunks,
    uploadStream,
  } as unknown as FileUploads & {
    uploadStream: Mock<FileUploads['uploadStream']>
    uploadedChunks: Uint8Array[]
  }
}

describe('background file upload Fetch route', () => {
  it('accepts one authenticated streaming POST request', async () => {
    const service = uploads(Promise.resolve({}))
    expect((await handleFileUploadHttp(service, request({
      sessionId: 's1', contentType: 'application/octet-stream',
    }))).status).toBe(200)
  })

  it('rejects the wrong method, media type, and missing Session id without storing', async () => {
    const service = uploads(Promise.resolve({}))
    const wrongMethod = await handleFileUploadHttp(service, request({ method: 'GET' }))
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    const wrongType = await handleFileUploadHttp(service, request({ contentType: 'application/json' }))
    expect(wrongType.status).toBe(415)
    expect(await wrongType.text()).toBe('content type must be application/octet-stream')

    const missingSession = await handleFileUploadHttp(
      service,
      request({ contentType: 'application/octet-stream' }),
    )
    expect(missingSession.status).toBe(400)
    expect(await missingSession.text()).toBe('sessionId is required')
    expect(service.uploadStream).not.toHaveBeenCalled()
  })

  it('stores the request bytes and returns the staged receipt', async () => {
    const value = {
      receiptId: 'receipt-1',
      file: { attachmentId: 'file-1', name: 'large & final.bin', bytes: 4 },
    }
    const service = uploads(Promise.resolve(value))
    const response = await handleFileUploadHttp(service, request({
      sessionId: 's1',
      name: 'large & final.bin',
      contentType: 'application/octet-stream; charset=binary',
      body: Uint8Array.of(1, 2, 3, 4),
    }))
    expect(service.uploadStream).toHaveBeenCalledOnce()
    const upload = service.uploadStream.mock.calls[0]?.[0]
    expect(upload).toMatchObject({ sessionId: 's1', name: 'large & final.bin' })
    expect(upload?.signal).toBeInstanceOf(AbortSignal)
    expect(service.uploadedChunks).toEqual([Uint8Array.of(1, 2, 3, 4)])
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, value })
  })

  it('stages the body as a prompt image when the request names its media type', async () => {
    const value: Awaited<ReturnType<FileUploads['uploadImageStream']>> = {
      receiptId: 'receipt-2' as never,
      image: { attachmentId: 'image-1' as never, mediaType: 'image/png', bytes: 2, width: 1, height: 1 },
    }
    const imageChunks: Uint8Array[] = []
    const uploadImageStream = vi.fn<FileUploads['uploadImageStream']>(async (input) => {
      for await (const chunk of input.data) imageChunks.push(chunk)
      return value
    })
    const service = Object.assign(uploads(Promise.resolve({})), { uploadImageStream })
    const response = await handleFileUploadHttp(service, request({
      sessionId: 's1', name: 'shot.png', mediaType: 'image/png',
      contentType: 'application/octet-stream', body: Uint8Array.of(7, 8),
    }))
    expect(service.uploadStream).not.toHaveBeenCalled()
    expect(uploadImageStream.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's1', name: 'shot.png', mediaType: 'image/png' })
    expect(imageChunks).toEqual([Uint8Array.of(7, 8)])
    expect(await response.json()).toEqual({ ok: true, value })
  })

  it('returns business and internal storage failures and keeps an absent name absent', async () => {
    const business = uploads(Promise.reject(new RemoteError(
      'session/attachment-invalid', 'denied', { reason: 'NOPE' },
    )))
    const businessResponse = await handleFileUploadHttp(business, request({
      sessionId: 's1', contentType: 'application/octet-stream',
    }))
    expect(business.uploadStream).toHaveBeenCalledOnce()
    const upload = business.uploadStream.mock.calls[0]?.[0]
    expect(upload).toMatchObject({ sessionId: 's1' })
    expect(upload?.signal).toBeInstanceOf(AbortSignal)
    expect(business.uploadedChunks).toEqual([])
    expect(await businessResponse.json()).toEqual({
      ok: false,
      error: { code: 'session/attachment-invalid', message: 'denied', details: { reason: 'NOPE' } },
    })

    const internal = uploads(Promise.reject(new Error('disk offline')))
    expect(await (await handleFileUploadHttp(internal, request({
      sessionId: 's1', contentType: 'application/octet-stream',
    }))).json()).toEqual({
      ok: false, error: { code: 'gateway/internal', message: 'disk offline', details: {} },
    })

    const foreignError = runInNewContext('new Error("disk exception")') as unknown as Error
    const exception = uploads(Promise.reject(foreignError))
    expect(await (await handleFileUploadHttp(exception, request({
      sessionId: 's1', contentType: 'application/octet-stream',
    }))).json()).toEqual({
      ok: false, error: { code: 'gateway/internal', message: 'Error: disk exception', details: {} },
    })
  })

  it('persists staged upload receipts across generations, enforces session isolation, and retires after user/message', async () => {
    const stagedDir = mkdtempSync(join(tmpdir(), 'dsh-staged-uploads-'))
    const prevDir = process.env.DSH_STAGED_UPLOADS_DIR
    process.env.DSH_STAGED_UPLOADS_DIR = stagedDir

    const makeGen = (sessionId: SessionId) => {
      const ctx = new Context()
      const session = { id: sessionId, header: { id: sessionId, cwd: '/tmp', createdAt: 1 } }
      const agent = { id: sessionId, session }
      ctx.provide('agents' as never, {
        get: (id: SessionId) => (id === sessionId ? agent : undefined),
      } as never)
      ctx.provide('attachments' as never, {
        saveFileStream: async () => ({ attachmentId: 'att-cross-gen', name: 'note.txt', bytes: 5 }),
        isAttachmentError: () => false,
      } as never)
      ctx.provide('commands' as never, {
        registerFileReceiptResolver: () => () => {},
      } as never)
      ctx.provide('connection' as never, {
        fetch: { register: () => () => {} },
      } as never)
      const service = new FileUploads(ctx)
      return { ctx, agent, session, service }
    }

    const sessionA = SessionId('sess-cross-gen-a')
    const sessionB = SessionId('sess-cross-gen-b')
    const gen1 = makeGen(sessionA)
    const gen2 = makeGen(sessionA)
    const gen2Other = makeGen(sessionB)
    try {
      // Gen 1 stages a streamed file upload for sessionA.
      const staged = await gen1.service.uploadStream({
        sessionId: sessionA,
        name: 'note.txt',
        data: (async function *() { yield Uint8Array.of(104, 101, 108, 108, 111) })(),
      })

      // Gen 2 (fresh instance, empty in-memory WeakMap) hydrates the receipt for sessionA.
      expect(gen2.service.resolve(gen2.agent as never, staged.receiptId)).toEqual({
        type: 'file',
        attachment: { attachmentId: 'att-cross-gen', name: 'note.txt', bytes: 5 },
      })

      // Session isolation: sessionB cannot hydrate or bind sessionA's receipt.
      expect(gen2Other.service.resolve(gen2Other.agent as never, staged.receiptId)).toBeUndefined()
      expect(() => gen2Other.service.bindPrompt(gen2Other.agent as never, [staged.receiptId], 'req-other'))
        .toThrow()

      // Gen 2 binds and commits the receipt, then retires it when user/message lands;
      // a subsequent Gen 3 must NOT re-hydrate the retired receipt from disk.
      const binding = gen2.service.bindPrompt(gen2.agent as never, [staged.receiptId], 'req-1')
      binding.commit()
      gen2.ctx.emit('session/event' as never, gen2.session as never, {
        seq: 0,
        time: 2,
        type: 'user/message',
        data: { content: [], source: { kind: 'user', rpcId: 'req-1' } },
      } as never)

      const gen3 = makeGen(sessionA)
      try {
        expect(gen3.service.resolve(gen3.agent as never, staged.receiptId)).toBeUndefined()
      } finally {
        await gen3.ctx.fiber.dispose()
      }
    } finally {
      await gen1.ctx.fiber.dispose()
      await gen2.ctx.fiber.dispose()
      await gen2Other.ctx.fiber.dispose()
      if (prevDir === undefined) delete process.env.DSH_STAGED_UPLOADS_DIR
      else process.env.DSH_STAGED_UPLOADS_DIR = prevDir
      rmSync(stagedDir, { recursive: true, force: true })
    }
  })

  it('quarantines corrupt persisted receipts without deadlocking uploads, degrades on persistence IO failure, blocks resurrection after retirement failure, and holds activity leases', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'dsh-staged-fail-'))
    const blockingFile = join(rootDir, 'not-a-dir')
    writeFileSync(blockingFile, 'occupied', 'utf8')
    const prevDir = process.env.DSH_STAGED_UPLOADS_DIR

    const sessionId = SessionId('sess-persist-fail')
    const retainCalls: SessionId[] = []
    const releaseCalls: SessionId[] = []
    const makeEnv = () => {
      const ctx = new Context()
      const session = { id: sessionId, header: { id: sessionId, cwd: '/tmp', createdAt: 1 } }
      const agent = { id: sessionId, session }
      ctx.provide('agents' as never, {
        get: (id: SessionId) => (id === sessionId ? agent : undefined),
        retainActivity: (id: SessionId) => {
          retainCalls.push(id)
          return () => { releaseCalls.push(id) }
        },
      } as never)
      ctx.provide('attachments' as never, {
        saveFileStream: async () => ({ attachmentId: 'att-1', name: 'doc.txt', bytes: 3 }),
        isAttachmentError: () => false,
      } as never)
      ctx.provide('commands' as never, {
        registerFileReceiptResolver: () => () => {},
      } as never)
      ctx.provide('connection' as never, {
        fetch: { register: () => () => {} },
      } as never)
      const service = new FileUploads(ctx)
      return { ctx, agent, session, service }
    }

    try {
      // 1. Auxiliary cross-gen persistence write failure logs a warning without breaking live upload,
      //    keeps the in-memory receipt usable, and releases the activity lease.
      process.env.DSH_STAGED_UPLOADS_DIR = blockingFile
      const env1 = makeEnv()
      try {
        const liveUploaded = await env1.service.uploadStream({
          sessionId,
          name: 'doc.txt',
          data: (async function *() { yield Uint8Array.of(1, 2, 3) })(),
        })
        expect(env1.service.resolve(env1.agent as never, liveUploaded.receiptId)).toBeDefined()
        expect(retainCalls).toEqual([sessionId])
        expect(releaseCalls).toEqual([sessionId])
      } finally {
        await env1.ctx.fiber.dispose()
      }

      // 2. Corrupt persisted JSON is quarantined and self-healed instead of permanently deadlocking uploads.
      const goodDir = join(rootDir, 'good')
      process.env.DSH_STAGED_UPLOADS_DIR = goodDir
      const env2 = makeEnv()
      try {
        const staged = await env2.service.uploadStream({
          sessionId,
          name: 'doc.txt',
          data: (async function *() { yield Uint8Array.of(4, 5, 6) })(),
        })
        // Corrupt the persisted receipt file on disk.
        const storedPath = join(goodDir, `${sessionId}.json`)
        writeFileSync(storedPath, '{not-valid-json', 'utf8')
        const envCorrupt = makeEnv()
        try {
          expect(envCorrupt.service.resolve(envCorrupt.agent as never, staged.receiptId)).toBeUndefined()
          // Subsequent upload on the same session must succeed cleanly after quarantine.
          const healed = await envCorrupt.service.uploadStream({
            sessionId,
            name: 'healed.txt',
            data: (async function *() { yield Uint8Array.of(9, 9) })(),
          })
          expect(envCorrupt.service.resolve(envCorrupt.agent as never, healed.receiptId)).toBeDefined()
        } finally {
          await envCorrupt.ctx.fiber.dispose()
        }

        // 3. Retirement persistence failure blocks local resurrection and retries on next persistence write.
        // Restore a valid store, hydrate in env3, commit, then corrupt path before user/message retire.
        writeFileSync(storedPath, JSON.stringify({
          [staged.receiptId]: {
            attachment: { type: 'file', attachment: { attachmentId: 'att-1', name: 'doc.txt', bytes: 3 } },
            createdAt: Date.now(),
          },
        }), 'utf8')
        const env3 = makeEnv()
        try {
          expect(env3.service.resolve(env3.agent as never, staged.receiptId)).toBeDefined()
          const binding = env3.service.bindPrompt(env3.agent as never, [staged.receiptId], 'req-retire')
          binding.commit()
          // Point dir at blocking file so disk removal fails during user/message retirement.
          process.env.DSH_STAGED_UPLOADS_DIR = blockingFile
          env3.ctx.emit('session/event' as never, env3.session as never, {
            seq: 0,
            time: 2,
            type: 'user/message',
            data: { content: [], source: { kind: 'user', rpcId: 'req-retire' } },
          } as never)
          // Point back at goodDir (old receipt still physically on disk): env3 must NOT resurrect it!
          process.env.DSH_STAGED_UPLOADS_DIR = goodDir
          expect(env3.service.resolve(env3.agent as never, staged.receiptId)).toBeUndefined()
          // Next successful upload in env3 flushes the pending retirement to disk too!
          const nextStaged = await env3.service.uploadStream({
            sessionId,
            name: 'doc2.txt',
            data: (async function *() { yield Uint8Array.of(7, 8) })(),
          })
          const env4 = makeEnv()
          try {
            expect(env4.service.resolve(env4.agent as never, staged.receiptId)).toBeUndefined()
            expect(env4.service.resolve(env4.agent as never, nextStaged.receiptId)).toBeDefined()
          } finally {
            await env4.ctx.fiber.dispose()
          }
        } finally {
          await env3.ctx.fiber.dispose()
        }
      } finally {
        await env2.ctx.fiber.dispose()
      }
    } finally {
      if (prevDir === undefined) delete process.env.DSH_STAGED_UPLOADS_DIR
      else process.env.DSH_STAGED_UPLOADS_DIR = prevDir
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})
