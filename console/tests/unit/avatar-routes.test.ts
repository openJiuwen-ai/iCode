// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Readable, Writable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { caseTest, checkpoint } from '../../../engineering/testing/flow-test.js'
import { createAvatarRoutes, avatarRuntimeCapable, type AvatarServiceRuntime } from '../../src/routes/avatar.js'
import { RemoteBusinessHost } from '../../src/service-client.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import type { AccountServerCommand } from '../../../business/foundation/account-access/src/contract.js'

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const digest = createHash('sha256').update(bytes).digest('hex'), token = 'T'.repeat(43)
function request(method: string, body?: Buffer): IncomingMessage {
  return Object.assign(Readable.from(body ? [body] : []), { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'image/png' } }) as unknown as IncomingMessage
}
function response() {
  const chunks: Buffer[] = []
  const captured = { status: 0, chunks }
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done() } }) as unknown as ServerResponse
  stream.writeHead = ((status: number) => { captured.status = status; return stream }) as typeof stream.writeHead
  return { stream, captured }
}
type AvatarCommand = Extract<AccountServerCommand, { action: 'avatar-get' | 'avatar-image' | 'avatar-upload' }>
function runtime(call: (command: AvatarCommand) => Promise<unknown>): AvatarServiceRuntime {
  const businessRequest: AvatarServiceRuntime['businessRequest'] = async (componentId, input, credential) => {
    checkpoint.equal(componentId, 'account-access-server')
    checkpoint.equal(credential, token)
    checkpoint.equal('accessToken' in (input as object), false, 'identity travels only in the authenticated request header')
    return call(input as AvatarCommand)
  }
  return { businessRequest, components: () => [], revision: async () => { throw new Error('unused') }, operation: async () => { throw new Error('unused') }, executeOperation: async () => { throw new Error('unused') }, apply: async () => { throw new Error('unused') }, rollback: async () => { throw new Error('unused') }, disable: async () => {}, close: async () => {} }
}
const telemetry = setupTelemetry({ serviceName: 'avatar-test', emit: () => {} })
const url = (path: string) => new URL(path, 'http://localhost')
caseTest('console avatars use one authenticated upload command and read only the matching owner image', { category: 'unit', reason: 'Tests proxy ownership and rejection behavior without a second upload/commit/release protocol.' }, async () => {
  const calls: string[] = []
  const business = runtime(async command => {
    calls.push(command.action)
    if (command.action === 'avatar-upload') { checkpoint.equal(command.bytesBase64, bytes.toString('base64')); return { ok: true, avatar: { digest } } }
    return command.action === 'avatar-get' ? { digest } : { digest, contentType: 'image/png', bytesBase64: bytes.toString('base64') }
  })
  checkpoint.equal(avatarRuntimeCapable(business), true)
  const route = createAvatarRoutes({ requestTelemetry: telemetry, business })
  const uploaded = response()
  await route(request('PUT', bytes), uploaded.stream, url('/api/account/avatar'))
  checkpoint.equal(uploaded.captured.status, 200)
  checkpoint.deepEqual(calls, ['avatar-upload'])
  const read = response()
  await route(request('GET'), read.stream, url(`/api/account/avatar/${digest}`))
  checkpoint.equal(read.captured.status, 200)
  checkpoint.deepEqual(Buffer.concat(read.captured.chunks), bytes)
  await checkpoint.rejects(route(request('GET'), response().stream, url(`/api/account/avatar/${'0'.repeat(64)}`)), (error: unknown) => error instanceof HttpError && error.status === 403)
  const invalid = request('PUT', bytes); invalid.headers = {}
  const before = calls.length
  await checkpoint.rejects(route(invalid, response().stream, url('/api/account/avatar')), (error: unknown) => error instanceof HttpError && error.status === 401)
  checkpoint.equal(calls.length, before, 'invalid authorization never reaches the Service')
  const raced = createAvatarRoutes({ requestTelemetry: telemetry, business: runtime(async () => null) })
  await checkpoint.rejects(raced(request('GET'), response().stream, url(`/api/account/avatar/${digest}`)), (error: unknown) => error instanceof HttpError && error.status === 404)
})
caseTest('console preserves Service business statuses for avatar reads and uploads', { category: 'unit', reason: 'Exercises the actual RemoteBusinessHost and HTTP error mapping for both operations.' }, async () => {
  let status = 401
  const received: Array<{ path: string | undefined; credential: string | undefined; input: unknown }> = []
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    received.push({ path: request.url, credential: request.headers.authorization, input: JSON.parse(text).input })
    response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'fixture rejection' }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const remote = new RemoteBusinessHost(`http://127.0.0.1:${(server.address() as { port: number }).port}`, 'management', telemetry.observe)
  const route = createAvatarRoutes({ requestTelemetry: telemetry, business: remote })
  try {
    for (status of [401, 403, 409, 413, 422, 429, 503]) for (const method of ['GET', 'PUT']) {
      await checkpoint.rejects(route(request(method, method === 'PUT' ? bytes : undefined), response().stream, url(method === 'GET' ? `/api/account/avatar/${digest}` : '/api/account/avatar')), (error: unknown) => error instanceof HttpError && error.status === status)
      const last = received.at(-1)!
      checkpoint.equal(last.path, '/business/account-access-server/call')
      checkpoint.equal(last.credential, `Bearer ${token}`, 'the management token must not replace the business credential')
      checkpoint.equal('accessToken' in (last.input as object), false)
    }
    checkpoint.throws(() => remote.businessRequest('../components', {}, token), /invalid business component/)
  } finally { await remote.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
