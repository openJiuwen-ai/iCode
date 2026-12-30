// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { Context } from '@deepseek-ai/cordis'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { packAuthManagement, packAuthManagementService } from '../../../foundation/auth-management/pack.js'

const loadModule = (source: string) => importFixtureModule(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

const readBody = async (request: import('node:http').IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function sourceBackend(dataDir: string) {
  const artifact = await packAuthManagementService('1.0.0', join(dataDir, '..', 'server-artifact.json'))
  const serverModule = await loadModule(artifact.files['server.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'auth-handoff-server-test', emit: () => {} })
  telemetry.provide(ctx)
  await ctx.plugin(serverModule.default, { dataDir })
  const service = ctx.get('auth-management-server') as {
    call(input: unknown, principal?: unknown): Promise<any>
    configure(values: Record<string, string>): Promise<unknown>
  }
  return { service, close: async () => { await ctx.fiber.dispose(); await telemetry.shutdown() } }
}

interface App {
  call(input: unknown): Promise<any>
  handoffExport(): Promise<any>
  handoffImport(state: unknown): Promise<any>
  close(): Promise<void>
}

async function harness(dataDir: string, backend: Awaited<ReturnType<typeof sourceBackend>>): Promise<App> {
  const artifact = await packAuthManagement('1.0.0', join(dataDir, '..', 'client-artifact.json'))
  const businessModule = await loadModule(artifact.files['business.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'auth-handoff-test', emit: () => {} })
  telemetry.provide(ctx)
  await ctx.plugin(businessModule.default, { dataDir })
  const service = ctx.get('auth-management') as Record<string, (...args: unknown[]) => Promise<any>>
  const callPlugin = async (_pluginId: string, input: any) => backend.service.call(input.input, { subject: 'platform-user-1' })
  return {
    call: input => service.call(input, callPlugin),
    handoffExport: () => service.handoffExport(),
    handoffImport: state => service.handoffImport(state),
    close: async () => { await ctx.fiber.dispose(); await telemetry.shutdown() },
  }
}

test('api-token refresh materials survive a plugin instance switch through the host escrow contract', { category: 'unit', reason: 'Credential handoff contract between plugin instances against in-process fixtures; the full hot-swap flow is covered by the feature-bundle handoff test.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-handoff-'))
  let tokensIssued = 0
  const acceptedTokens = new Set<string>()
  const tokenServer: Server = createServer(async (request, response) => {
    if (request.method === 'GET') { response.writeHead(405).end(); return }
    const body = JSON.parse(await readBody(request)) as { account: string; password: string }
    if (body.account !== 'dept-1' || body.password !== 'pass-123456') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid credentials' })); return }
    tokensIssued += 1
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: `issued-token-${tokensIssued}` } }))
  })
  const targetServer: Server = createServer((request, response) => {
    const token = request.headers['x-auth-token'] as string | undefined
    if (token === undefined || !acceptedTokens.has(token)) { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid token' })); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, token }))
  })
  await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const exchangeUrl = `http://127.0.0.1:${(tokenServer.address() as import('node:net').AddressInfo).port}/tokens`
  const targetBaseUrl = `http://127.0.0.1:${(targetServer.address() as import('node:net').AddressInfo).port}`
  const backend = await sourceBackend(join(root, 'server-data'))
  const clientData = join(root, 'client-data')
  let app: App | undefined
  try {
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl,
      exchangeUrl, responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    app = await harness(clientData, backend)
    const login = await app.call({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'pass-123456' } })
    assert.equal(login.state.status, 'authenticated')
    acceptedTokens.add('issued-token-1')
    assert.equal((await app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } })).status, 200)

    const exported = await app.handoffExport()
    assert.deepEqual(exported, [{ sourceKey: 'market', account: 'dept-1', password: 'pass-123456' }])

    await app.close()
    app = await harness(clientData, backend)
    await app.handoffImport(exported)

    acceptedTokens.clear()
    acceptedTokens.add('issued-token-2')
    const recovered = await app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } })
    assert.equal(recovered.status, 200)
    assert.equal(recovered.body.token, 'issued-token-2')
    assert.equal(tokensIssued, 2)
    assert.deepEqual(await app.handoffExport(), [{ sourceKey: 'market', account: 'dept-1', password: 'pass-123456' }])
    await app.handoffImport([{ sourceKey: 'market', account: 'dept-9', password: 'pass-123456' }])
    assert.deepEqual(await app.handoffExport(), [{ sourceKey: 'market', account: 'dept-1', password: 'pass-123456' }])
  } finally {
    await app?.close()
    await backend.close()
    await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('handoff export drops logged-out sources and import fails closed on malformed payloads', { category: 'unit', reason: 'Credential handoff validation contract against in-process fixtures; no runtime business flow is exercised.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-handoff-guard-'))
  const tokenServer: Server = createServer(async (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: 'issued-token-1' } }))
  })
  const targetServer: Server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const backend = await sourceBackend(join(root, 'server-data'))
  let app: App | undefined
  try {
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: `http://127.0.0.1:${(targetServer.address() as import('node:net').AddressInfo).port}`,
      exchangeUrl: `http://127.0.0.1:${(tokenServer.address() as import('node:net').AddressInfo).port}/tokens`, responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    app = await harness(join(root, 'client-data'), backend)
    const login = await app.call({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'pass-123456' } })
    assert.equal(login.state.status, 'authenticated')

    await app.call({ action: 'logout', sourceKey: 'market' })
    assert.deepEqual(await app.handoffExport(), [])

    await app.handoffImport([{ sourceKey: 'market', account: 'dept-1', password: 'pass-123456' }])
    assert.deepEqual(await app.handoffExport(), [{ sourceKey: 'market', account: 'dept-1', password: 'pass-123456' }])

    await app.handoffImport([])
    await assert.rejects(() => app!.handoffImport({}), /invalid auth handoff payload/)
    await assert.rejects(() => app!.handoffImport([{ sourceKey: 'Market', account: 'dept-1', password: 'pass-123456' }]), /invalid auth source key/)
    await assert.rejects(() => app!.handoffImport([
      { sourceKey: 'market', account: 'dept-1', password: 'pass-123456' },
      { sourceKey: 'market', account: 'dept-2', password: 'pass-123456' },
    ]), /invalid auth handoff payload/)
  } finally {
    await app?.close()
    await backend.close()
    await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})
