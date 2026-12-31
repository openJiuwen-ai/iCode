// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, caseTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { writeCommittedCatalogFixture } from '../../../../engineering/tests/support/release/committed-catalog.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChrysArchiveWorker } from '../../../../engineering/release/archive/chrys-archive-worker.js'
import { RemoteChrysReleaseCatalog } from '../../../domain/agent-adapter-icode/src/service/chrys-release-catalog/remote.js'
import { chrysHttpArchiveFixtureOrigin, mapChrysArchiveTransport } from '../../support/chrys-archive-transport.js'

caseTest('remote iCode catalog binds HTTP URLs to its configured origin and keeps control credentials private', {
  category: 'unit', reason: 'Injected HTTP responses exercise the remote boundary and exact request options without contacting a real Archive or trusting response-supplied origins.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-http-remote-'))
  const token = join(root, 'service-token'), origin = chrysHttpArchiveFixtureOrigin
  let artifactUrl = origin + '/package'
  const calls: Array<{url:string;options?:RequestInit}> = []
  const request: typeof fetch = async (input, options) => {
    calls.push({url:String(input),options})
    return new Response(JSON.stringify([{version:'1.2.3',publishedAt:'2026-09-03T00:00:00Z',artifacts:[{id:'1.2.3:linux-x86_64',platform:'linux-x86_64',fileName:'icode.tar.gz',size:1,sha256:'a'.repeat(64),url:artifactUrl}]}]),{headers:{'content-type':'application/json'}})
  }
  try {
    await writeFile(token, 'fixture-control-token')
    const remote = new RemoteChrysReleaseCatalog(origin + '/', token, request)
    for (const rejected of ['ftp://archive.example','http://user:secret@archive.example','http://archive.example/path']) checkpoint.throws(() => new RemoteChrysReleaseCatalog(rejected,token,request), /archive origin/)
    checkpoint.equal(calls.length,0,'invalid configuration is rejected before reading credentials or making requests')
    checkpoint.equal((await remote.releases())[0].artifacts[0].url, artifactUrl)
    checkpoint.equal(calls[0].url, origin + '/internal/chrys-archive/releases')
    checkpoint.equal(calls[0].options?.redirect, 'error')
    checkpoint.equal(new Headers(calls[0].options?.headers).get('authorization'), 'Bearer fixture-control-token')
    for (const configured of ['http://other.example:8090','http://192.0.2.10:8083','http://127.0.0.1:8082','http://[::1]:8082']) {
      artifactUrl = configured + '/package'
      checkpoint.equal((await new RemoteChrysReleaseCatalog(configured,token,request).releases())[0].artifacts[0].url, artifactUrl)
      checkpoint.equal(calls.at(-1)?.url, configured + '/internal/chrys-archive/releases')
    }
    for (artifactUrl of ['http://other.example:8082/package','http://archive.example:8083/package']) {
      await checkpoint.rejects(remote.releases(), /artifact URL/)
    }
    checkpoint.equal(JSON.stringify(await new RemoteChrysReleaseCatalog(origin, token, async () => new Response('[]')).releases()).includes('fixture-control-token'), false)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('remote iCode archive refuses HTTP redirects without contacting the redirect target', {
  category:'harness', reason:'A real loopback HTTP transport verifies redirect rejection before a control credential could be forwarded to another endpoint.',
}, async () => {
  const root=await mkdtemp(join(tmpdir(),'icode-http-redirect-')),token=join(root,'service-token')
  let followed=0
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  const server=createServer((request,response)=>{
    if(request.url==='/target'){followed++;response.end('[]');return}
    response.writeHead(302,{location:'/target'}).end()
  })
  try {
    await writeFile(token,'fixture-control-token')
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    transport=await mapChrysArchiveTransport(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
    const origin=transport.origin
    await checkpoint.rejects(new RemoteChrysReleaseCatalog(origin,token).releases(), /fetch failed/)
    checkpoint.equal(followed,0)
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve()));transport?.close();await rm(root,{recursive:true,force:true}) }
})

flowTest('remote iCode archive requires its control credential and proxies catalog operations', { category: 'business',  skip: process.platform === 'win32' && 'Archive service requires POSIX flock; Windows client plan selection is covered separately' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-worker-'))
  const githubTokenFile = join(root, 'github-token')
  const serviceTokenFile = join(root, 'service-token')
  const wrongTokenFile = join(root, 'wrong-token')
  const authorizations: Array<string | undefined> = []
  const records: TelemetryRecord[] = []
  const github = createServer((request, response) => {
    authorizations.push(request.headers.authorization)
    response.writeHead(200, { 'content-type': 'application/json' }).end('[]')
  })
  let configured: ReturnType<typeof createChrysArchiveWorker> | undefined
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  try {
    await Promise.all([
      writeFile(join(root, '.publish.lock'), ''),
      writeFile(githubTokenFile, 'github-token'),
      writeFile(serviceTokenFile, 'service-token'),
      writeFile(wrongTokenFile, 'wrong-token'),
    ])
    await new Promise<void>((resolve, reject) => github.listen(0, '127.0.0.1', resolve).once('error', reject))
    const githubUrl = `http://127.0.0.1:${(github.address() as { port: number }).port}/releases`
    const teamsReleaseRoot = join(root, 'teams-releases')
    await mkdir(join(teamsReleaseRoot, 'client-core', '3.0.0-test.1'), { recursive: true })
    await writeFile(join(teamsReleaseRoot, 'client-core', '3.0.0-test.1', 'manifest.json'), JSON.stringify({ componentId: 'client-core', version: '3.0.0-test.1' }))
    await writeCommittedCatalogFixture(teamsReleaseRoot, '3.0.0-test.1', ['client-core'])
    const archiveServer = createChrysArchiveWorker({ root: join(root, 'archive'), githubTokenFile, serviceTokenFile, retention: 2, releasesUrl: githubUrl, teamsReleaseRoot })
    configured = archiveServer
    await new Promise<void>((resolve, reject) => archiveServer.listen(0, '127.0.0.1', resolve).once('error', reject))
    transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(archiveServer.address() as { port: number }).port}`)
    const origin = transport.origin
    const requestHeaders = (headers: Record<string, string> = {}) => { traceHeaders(headers); return headers }
    const check = async (path: string, method: string, status: number, body: (assert: Assertions) => Promise<void>) => {
      const operation = bindObservedOperation(flow, () => records, { name: 'archive.http.request', componentId: 'chrys-archive', terminal: status >= 400 ? 'error' : 'ok', checkpoints: {
        response: { event: 'http.request.result', attributes: { 'url.path': `/internal/chrys-archive/${path}`, 'http.request.method': method, 'http.response.status_code': status, outcome: status >= 400 ? 'rejected' : 'ok' } },
      } })
      await operation.checkpoint('response', async (assert: Assertions) => {
        await operation.run(() => body(assert))
        await archiveServer.flushTrace()
        const directory = join(root, 'archive/logs/operations')
        records.splice(0, records.length, ...(await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
      })
    }
    await check('health', 'GET', 200, async (assert: Assertions) => {
      assert.equal((await fetch(`${origin}/internal/chrys-archive/health`, { headers: requestHeaders() })).status, 200)
    })
    await check('teams-catalog', 'GET', 401, async (assert: Assertions) => {
      assert.equal((await fetch(`${origin}/internal/chrys-archive/teams-catalog`, { headers: requestHeaders() })).status, 401)
    })
    for (const path of ['teams-catalog', 'client-install-catalog']) await check(path, 'GET', 404, async (assert: Assertions) => {
      const response = await fetch(`${origin}/internal/chrys-archive/${path}`, { headers: requestHeaders({ authorization: 'Bearer service-token' }) })
      assert.equal(response.status, 404, 'iCode Worker cannot expose a second Teams publication authority')
    })
    const remote = new RemoteChrysReleaseCatalog(origin, serviceTokenFile)
    await check('sync', 'POST', 200, async (assert: Assertions) => {
      assert.equal(await remote.sync(), 0)
      assert.deepEqual(authorizations, ['Bearer github-token'])
    })
    await check('releases', 'GET', 200, async (assert: Assertions) => { assert.deepEqual(await remote.releases(), []) })
    await check('releases', 'GET', 404, async (assert: Assertions) => {
      const response = await fetch(`${origin}/internal/chrys-archive/releases?method=uv`, { headers: requestHeaders({ authorization: 'Bearer service-token' }) })
      assert.equal(response.status, 404, 'the catalog exposes a single release list without per-method selection')
    })
    await check('status', 'GET', 200, async (assert: Assertions) => { assert.equal((await remote.status()).state, 'idle') })
    await check('releases', 'GET', 401, async (assert: Assertions) => {
      await assert.rejects(new RemoteChrysReleaseCatalog(origin, wrongTokenFile).releases(), /401/)
    })
    await check('unknown', 'GET', 404, async (assert: Assertions) => {
      const unknown = await fetch(`${origin}/internal/chrys-archive/unknown`, { headers: requestHeaders({ authorization: 'Bearer service-token' }) })
      assert.equal(unknown.status, 404)
    })
  } finally {
    const active = configured
    if (active) { await new Promise<void>(resolve => active.close(() => resolve())); await active.closeTrace() }
    transport?.close()
    await new Promise<void>(resolve => github.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('remote iCode catalog reads the archive release list through its historic URL', { category: 'unit', reason: 'A loopback archive stub records the exact request line, proving the offline catalog keeps the single historical releases URL and sends no channel parameter.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-remote-'))
  const serviceTokenFile = join(root, 'service-token')
  const requests: string[] = []
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  const archive = createServer((request, response) => {
    requests.push(request.url ?? '')
    if (request.headers.authorization !== 'Bearer service-token') { response.writeHead(401); return response.end() }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify([{ version: '1.2.3', publishedAt: '2026-09-03T00:00:00Z', artifacts: [] }]))
  })
  try {
    await writeFile(serviceTokenFile, 'service-token')
    await new Promise<void>((resolve, reject) => archive.listen(0, '127.0.0.1', resolve).once('error', reject))
    transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(archive.address() as { port: number }).port}`)
    const remote = new RemoteChrysReleaseCatalog(transport.origin, serviceTokenFile)
    checkpoint.deepEqual((await remote.releases()).map(release => release.version), ['1.2.3'])
    checkpoint.deepEqual(requests, ['/internal/chrys-archive/releases'])
  } finally {
    await new Promise<void>(resolve => archive.close(() => resolve()))
    transport?.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Archive configuration rejection stays synchronous and persists evidence before any listener starts', { category: 'business' }, async flow => {
  const { context, propagation } = await import('@opentelemetry/api')
  const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks')
  const { W3CTraceContextPropagator } = await import('@opentelemetry/core')
  const { waitForTraceOperation } = await import('../../../../engineering/testing/trace.js')
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const root = await mkdtemp(join(tmpdir(), 'icode-archive-rejected-'))
  const records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'chrys.catalog.configure', componentId: 'chrys-archive', terminal: 'error', checkpoints: {
    rejected: { event: 'chrys.catalog.configure.rejected', attributes: { reason: 'invalid-retention' } },
  } })
  try {
    await operation.checkpoint('rejected', async (assert: Assertions) => {
      assert.throws(() => operation.run(() => createChrysArchiveWorker({ root, githubTokenFile: join(root, 'unused'), serviceTokenFile: join(root, 'unused'), retention: 0 })), /positive integer/)
      await waitForTraceOperation(async () => {
        let files: string[]
        const directory = join(root, 'logs/operations')
        try { files = await readdir(directory) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return records; throw error }
        records.splice(0, records.length, ...(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
        return operation.records()
      }, { name: 'chrys.catalog.configure', componentId: 'chrys-archive', status: 'error' })
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})
