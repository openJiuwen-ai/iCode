// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { validateUiContribution } from '../../../../framework/client/ui/src/contracts/ui-contributions.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { packChrysReleaseCatalog } from '../../../domain/agent-adapter-icode/src/service/pack.js'
import { availableChrysUpdate, checkedChrysCatalog, chrysPlatforms, type ChrysPlatform, type ChrysRelease } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createChrysArchiveWorker } from '../../../../engineering/release/archive/chrys-archive-worker.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../../observability/telemetry/src/otlp.js'
import { chrysHttpArchiveFixtureOrigin, mapChrysArchiveTransport } from '../../support/chrys-archive-transport.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

flowTest('iCode Service authorizes only its configured HTTP Archive and does not expose control credentials', {category:'business'}, async(flow,t)=>{
  const root=await mkdtemp(join(tmpdir(),'icode-http-service-')),observed=observedTestContext('icode-http-service')
  const keys=['ICODE_CHRYS_ARCHIVE_ORIGIN','ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE','ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE','ICODE_CHRYS_ARCHIVE_SYNC_ENABLED'] as const
  const before=Object.fromEntries(keys.map(key=>[key,process.env[key]])),origin=chrysHttpArchiveFixtureOrigin
  const key='s'.repeat(43),token='fixture-archive-service-token',requests:Array<{url:string;authorization:string|null}>=[]
  let service:{call(input:unknown):Promise<{archiveOrigin:string;releases:ChrysRelease[]}>}|undefined
  let stop=async()=>{}
  try {
    await writeFile(join(root,'signing-key'),key);await writeFile(join(root,'service-token'),token)
    Object.assign(process.env,{ICODE_CHRYS_ARCHIVE_ORIGIN:origin+'/',ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE:join(root,'signing-key'),ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE:join(root,'service-token'),ICODE_CHRYS_ARCHIVE_SYNC_ENABLED:'false'})
    t.mock.method(globalThis,'fetch',async(input:Parameters<typeof fetch>[0],options?:RequestInit)=>{
      requests.push({url:String(input),authorization:new Headers(options?.headers).get('authorization')})
      return new Response(JSON.stringify([{version:'1.2.3',publishedAt:'2026-09-03T00:00:00Z',archiveOrigin:'http://untrusted.example',artifacts:[{id:'1.2.3:linux-x86_64',platform:'linux-x86_64',fileName:'icode.tar.gz',sha256:'a'.repeat(64),size:1,url:'https://upstream.example/ignored'}]}]))
    })
    await packChrysReleaseCatalog('1.0.0-test',join(root,'artifact.json'))
    const artifact=JSON.parse(await readFile(join(root,'artifact.json'),'utf8'))
    const plugin=await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['server.js']).toString('base64')}`)
    plugin.default({observe:observed.context.observe,effect(register:()=>void|(()=>Promise<void>)){const dispose=register();if(dispose)stop=dispose},provide(_name:string,value:typeof service){service=value}})
    await observedOperation(flow,()=>observed.records,{name:'chrys.release.catalog',componentId:'chrys-release-catalog-server',terminal:'ok'},async(assert:Assertions)=>{
      for (const rejected of ['ftp://archive.example','http://user:secret@archive.example','http://archive.example/path']) {
        process.env.ICODE_CHRYS_ARCHIVE_ORIGIN=rejected
        assert.throws(()=>plugin.default({}), /archive origin/)
      }
      process.env.ICODE_CHRYS_ARCHIVE_ORIGIN=origin
      assert.equal(requests.length,0,'invalid Service configuration fails before any credential-bearing request')
      const result=await service!.call({action:'catalog',archiveOrigin:'http://caller.example'})
      assert.equal(result.archiveOrigin,origin)
      const artifactUrl=new URL(result.releases[0].artifacts[0].url!)
      assert.equal(artifactUrl.origin,origin)
      assert.equal(artifactUrl.pathname,'/releases/1.2.3/icode.tar.gz')
      assert.ok(artifactUrl.searchParams.has('expires'));assert.ok(artifactUrl.searchParams.has('md5'))
      assert.deepEqual(requests,[{url:origin+'/internal/chrys-archive/releases',authorization:'Bearer '+token}])
      assert.equal(JSON.stringify(result).includes(token),false)
      assert.equal(JSON.stringify(result).includes(key),false)
      assert.equal(JSON.stringify(result).includes('untrusted.example'),false)
      assert.equal(JSON.stringify(result).includes('caller.example'),false)
    })
  } finally {
    await stop();t.mock.restoreAll();await observed.context.fiber.dispose()
    for(const name of keys){if(before[name]===undefined)delete process.env[name];else process.env[name]=before[name]}
    await rm(root,{recursive:true,force:true})
  }
})

caseTest('iCode and its containing Agent page publish the required observation UI API', { category: 'unit', reason: 'Checks frozen plugin declarations against the actual packed browser modules, including the containing page.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-observed-ui-artifacts-'))
  try {
    for (const [pack, expectedUiApi] of [[packAgentManagement, '8'], [packAgentAdapterIcode, '3']] as const) {
      const artifact = await pack('1.0.0', join(root, 'artifact.json'))
      checkpoint.equal(artifact.manifest.uiApi, expectedUiApi)
      for (const contribution of artifact.manifest.contributions) validateUiContribution(contribution, artifact.manifest.uiApi)
      if (pack === packAgentManagement) checkpoint.ok(artifact.manifest.contributions.some(value => value.slot === 'region' && value.target === 'agent.setup'))
      const server = createServer((request, response) => {
        if (request.url === '/ui.js') { response.setHeader('content-type', 'text/javascript'); response.end(artifact.files[artifact.manifest.ui!]); return }
        response.setHeader('content-type', 'text/html')
        response.end('<script type="module">import * as native from "/ui.js"; window.packedUi={version:native.version,uiApi:native.uiApi}</script>')
      })
      const browser = await launchTestBrowser()
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const page = await browser.newPage()
        await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
        await page.waitForFunction(() => !!(window as any).packedUi)
        const module = await page.evaluate(() => (window as any).packedUi) as {uiApi:string;version:string}
        checkpoint.equal(module.uiApi, artifact.manifest.uiApi)
        checkpoint.equal(module.version, artifact.manifest.version)
      } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }

    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('scheduled iCode archive reports wrapper and network failures, retries and stops cleanly', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-scheduler-'))
  const keys = ['ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let wrapperFails = true, networkFails = true, calls = 0
  const github = createServer((_request, response) => {
    calls++
    response.writeHead(networkFails ? 503 : 200, { 'content-type': 'application/json' }).end('[]')
  })
  let service: { health(): boolean; call(input: { action: 'status' }): Promise<{ status: { state: string; error?: string } }> } | undefined
  let worker: ReturnType<typeof createChrysArchiveWorker> | undefined
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  let stop = async () => {}
  const observed = observedTestContext('chrys-release-scheduler-test')
  try {
    await new Promise<void>(resolve => github.listen(0, '127.0.0.1', resolve))
    const githubTokenFile = join(root, 'github-token')
    const serviceTokenFile = join(root, 'service-token')
    await Promise.all([writeFile(githubTokenFile, 'test-token'), writeFile(serviceTokenFile, 'service-token'), writeFile(join(root, 'signing-key'), 'a'.repeat(43))])
    await mkdir(join(root, 'teams-releases'))
    await writeFile(join(root, '.publish.lock'), '')
    worker = createChrysArchiveWorker({
      root: join(root, 'archive'), teamsReleaseRoot: join(root, 'teams-releases'), githubTokenFile, serviceTokenFile, retention: 2,
      releasesUrl: `http://127.0.0.1:${(github.address() as { port: number }).port}/releases`,
    })
    await new Promise<void>((resolve, reject) => worker!.listen(0, '127.0.0.1', resolve).once('error', reject))
    transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(worker.address() as { port: number }).port}`)
    process.env.ICODE_CHRYS_SYNC_INTERVAL_MS = '20'
    process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'true'
    process.env.ICODE_CHRYS_ARCHIVE_ORIGIN = transport.origin
    process.env.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE = join(root, 'signing-key')
    process.env.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE = serviceTokenFile
    await packChrysReleaseCatalog('1.0.0', join(root, 'artifact.json'))
    const artifact = JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8'))
    const plugin = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['server.js']).toString('base64')}`)
    const successfulSync = () => {
      const matches = observed.records.filter(record => record.kind === 'span' && record.name === 'chrys.release.sync' && record.status === 'ok')
      const selected = matches.at(-1)
      return selected ? observed.records.filter(record => record.name !== 'chrys.release.sync' || record.spanId === selected.spanId) : observed.records
    }
    await observedOperation(flow, successfulSync, { name: 'chrys.release.sync', componentId: 'chrys-release-catalog-server', terminal: 'ok' }, async (assert: Assertions) => {
      plugin.default({
      observe: { run(name: string, attributes: Record<string, string | number | boolean | undefined>, callback: Parameters<typeof observed.context.observe.run>[2]) {
        if (name === 'chrys.release.sync' && wrapperFails) throw new Error('trace wrapper failed')
        return observed.context.observe.run(name, attributes, callback)
      } },
      effect(register: () => void | (() => void | Promise<void>)) {
        const dispose = register()
        if (dispose) stop = async () => { await dispose() }
      },
      provide(_name: string, value: typeof service) { service = value },
      })
      const waitStatus = async (accept: (status: { state: string; error?: string }) => boolean) => {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const { status } = await service!.call({ action: 'status' })
        if (accept(status)) return status
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      throw new Error('catalog status timed out')
      }
      const wrapperFailure = await waitStatus(status => status.state === 'failed' && Boolean(status.error?.includes('trace wrapper failed')))
      wrapperFails = false
      const networkFailure = await waitStatus(status => status.state === 'failed' && Boolean(status.error?.includes('503')))
      networkFails = false
      assert.match(wrapperFailure.error!, /trace wrapper failed/); assert.match(networkFailure.error!, /503/)
      assert.equal(service!.health(), false)
      await waitStatus(status => status.state === 'idle')
      assert.equal(service!.health(), true)
      await stop()
      const stoppedCalls = calls
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(calls, stoppedCalls)
    })
  } finally {
    await stop()
    const activeWorker = worker
    if (activeWorker) {
      await new Promise<void>(resolve => activeWorker.close(() => resolve()))
      await activeWorker.closeTrace()
    }
    transport?.close()
    await new Promise<void>(resolve => github.close(() => resolve()))
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('read-only iCode catalog signs the shared archive without starting a GitHub sync', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-read-only-'))
  const keys = ['ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let calls = 0
  const github = createServer((_request, response) => { calls++; response.writeHead(500).end() })
  let service: { call(input: { action: 'catalog' }): Promise<{ releases: Array<{ artifacts: Array<{ url: string }> }> }> } | undefined
  let worker: ReturnType<typeof createChrysArchiveWorker> | undefined
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  const observed = observedTestContext('chrys-read-only-catalog-test')
  try {
    await new Promise<void>(resolve => github.listen(0, '127.0.0.1', resolve))
    const archive = join(root, 'archive')
    await mkdir(join(archive, '1.2.3'), { recursive: true })
    await writeFile(join(archive, '1.2.3', 'catalog.json'), JSON.stringify({ version: '1.2.3', publishedAt: '2026-09-03T00:00:00Z', artifacts: chrysPlatforms.map(platform => ({
      id: `1.2.3:${platform}`, platform, fileName: `chrys-${platform}-v1.2.3-pip.${platform.startsWith('windows') ? 'zip' : 'tar.gz'}`, sha256: 'a'.repeat(64), size: 1,
    })) }))
    const signingKeyFile = join(root, 'signing-key')
    const githubTokenFile = join(root, 'github-token')
    const serviceTokenFile = join(root, 'service-token')
    await Promise.all([writeFile(signingKeyFile, 'a'.repeat(43)), writeFile(githubTokenFile, 'test-token'), writeFile(serviceTokenFile, 'service-token')])
    worker = createChrysArchiveWorker({
      root: archive, githubTokenFile, serviceTokenFile, retention: 2,
      releasesUrl: `http://127.0.0.1:${(github.address() as { port: number }).port}/releases`,
    })
    await new Promise<void>((resolve, reject) => worker!.listen(0, '127.0.0.1', resolve).once('error', reject))
    transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(worker.address() as { port: number }).port}`)
    Object.assign(process.env, {
      ICODE_CHRYS_SYNC_INTERVAL_MS: '20',
      ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'false',
      ICODE_CHRYS_ARCHIVE_ORIGIN: transport.origin,
      ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: signingKeyFile,
      ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: serviceTokenFile,
    })
    await packChrysReleaseCatalog('1.0.0', join(root, 'artifact.json'))
    const artifact = JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8'))
    const plugin = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['server.js']).toString('base64')}`)
    let invalidError: unknown
    try { process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'invalid'; plugin.default({}) } catch (error) { invalidError = error }
    process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'false'
    plugin.default({ observe: observed.context.observe, effect() {}, provide(_name: string, value: typeof service) { service = value } })
    await new Promise(resolve => setTimeout(resolve, 50))
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'ok' }, async (assert: Assertions) => {
      assert.match(String(invalidError), /must be true or false/)
      const catalog = await service!.call({ action: 'catalog' })
      assert.equal(calls, 0)
      assert.equal(catalog.releases[0].artifacts.length, chrysPlatforms.length)
      assert.ok(catalog.releases[0].artifacts.every(artifact => artifact.url.startsWith(process.env.ICODE_CHRYS_ARCHIVE_ORIGIN + '/releases/1.2.3/')))
    })
  } finally {
    const activeWorker = worker
    if (activeWorker) {
      await new Promise<void>(resolve => activeWorker.close(() => resolve()))
      await activeWorker.closeTrace()
    }
    transport?.close()
    await new Promise<void>(resolve => github.close(() => resolve()))
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode client and service candidate Bundles load, call and unload', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-bundles-'))
  const credential = 'chrys-bundle-local'
  const records: TelemetryRecord[] = []
  const gateway = createServer(async (request, response) => {
    if (request.url === '/api/telemetry') { response.writeHead(202, { 'content-type': 'application/json' }); return response.end('{"accepted":true}') }
    const signal = request.url === '/api/internal/business/otlp/v1/traces' ? 'traces' : request.url === '/api/internal/business/otlp/v1/logs' ? 'logs' : undefined
    if (signal) {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const decoded = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding'])
      records.push(...decodeTeamsOtlp(JSON.parse(decoded.toString('utf8')), signal, 'server'))
      response.writeHead(200, { 'content-type': 'application/json' }); return response.end('{}')
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
  })
  await new Promise<void>((resolve, reject) => gateway.listen(0, '127.0.0.1', resolve).once('error', reject))
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  const oldBinary = process.env.ICODE_CHRYS_BINARY
  const oldHome = process.env.HOME
  const oldPath = process.env.PATH
  const oldLocalAppData = process.env.LOCALAPPDATA
  const oldData = process.env.ICODE_DATA_DIR
  const serverEnvironment = Object.fromEntries(['ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE'].map(key => [key, process.env[key]]))
  process.env.ICODE_CHRYS_BINARY = join(root, 'missing-chrys')
  process.env.HOME = join(root, 'home')
  process.env.PATH = process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin'
  process.env.LOCALAPPDATA = join(root, 'AppData', 'Local')
  process.env.ICODE_DATA_DIR = join(root, 'client-data')
  await installClientPlatformFixture(join(root, 'client-data'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const core = await startCore({ credential, daemonUrl: gatewayUrl, dataDir: join(root, 'client-data'), recordTelemetry: record => records.push(record) })
  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let worker: ReturnType<typeof createChrysArchiveWorker> | undefined
  let transport: Awaited<ReturnType<typeof mapChrysArchiveTransport>> | undefined
  try {
    const clientFile = join(root, 'client.json')
    const packed = await packAgentAdapterIcode(declaredVersions.components['agent-adapter-icode'], clientFile)
    const clientDirectory = join(root, 'client')
    await mkdir(clientDirectory)
    await writeFile(join(clientDirectory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, source]) => writeFile(join(clientDirectory, name), source)))
    const applyOperation = bindObservedOperation(flow, () => records, { name: 'core.local_api', componentId: 'client-core', terminal: 'ok', checkpoints: { applied: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
    const applyClient = await applyOperation.run(() => fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...core.context.observe.headers() }, body: JSON.stringify({ manifest: packed.manifest, artifactPath: clientDirectory }),
    }))
    await applyOperation.checkpoint('applied', async (assert: Assertions) => {
      assert.equal(applyClient.status, 200, await applyClient.text())
    const status = await fetch(`http://127.0.0.1:${core.port}/api/bundles/agent-adapter-icode/call`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
    }).then(response => response.json()) as { result: { status: { installed: boolean } } }
      assert.equal(status.result.status.installed, false)
      assert.deepEqual(packed.manifest.contributions, [])
      const management = await packAgentManagement(declaredVersions.components['agent-management'], join(root, 'management.json'))
      assert.equal(management.manifest.contributions.some(value => value.hostPage === 'agent'), true)
      for (const contribution of management.manifest.contributions) validateUiContribution(contribution, management.manifest.uiApi)
      assert.equal(management.manifest.contributions.some(value => value.slot === 'region' && value.target === 'agent.setup'), true)

    const serverFile = join(root, 'server.json')
    const catalogVersion = declaredVersions.components['chrys-release-catalog-server']
    await packChrysReleaseCatalog(catalogVersion, serverFile)
    const bytes = await readFile(serverFile)
    const archive = join(root, 'archive')
    const tokenFile = join(root, 'github-token')
    await writeFile(tokenFile, 'fake-token')
    const serviceTokenFile = join(root, 'service-token')
    await writeFile(serviceTokenFile, 'service-token')
    const signingKeyFile = join(root, 'signing-key')
    await writeFile(signingKeyFile, 'a'.repeat(43))
    worker = createChrysArchiveWorker({ root: archive, githubTokenFile: tokenFile, serviceTokenFile, retention: 2 })
    await new Promise<void>((resolve, reject) => worker!.listen(0, '127.0.0.1', resolve).once('error', reject))
    transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(worker.address() as { port: number }).port}`)
    process.env.ICODE_CHRYS_SYNC_INTERVAL_MS = '3600000'
    process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'false'
    process.env.ICODE_CHRYS_ARCHIVE_ORIGIN = transport.origin
    process.env.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE = signingKeyFile
    process.env.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE = serviceTokenFile
    business = await createBusinessHost({ dataDir: join(root, 'business'), token: 'business-token', callToken: 'business-call-token', pg: testPgOptions(), controlUrl: gatewayUrl })
    const digest = sha256(bytes)
    const release: ReleaseManifest = {
      componentId: 'chrys-release-catalog-server', version: catalogVersion, type: 'feature', artifact: 'artifact.json', sha256: digest,
      publisher: 'test', hostApi: 'server-v2',
      businessScope: { id: 'agent-management', name: 'Agent 管理', owner: 'business-owner', role: 'server' },
    }
    const applied = await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer business-token', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      assert.equal(applied.status, 200, await applied.text())
    const feature = await fetch(`${business.url}/features/chrys-release-catalog`, { headers: { authorization: 'Bearer business-token' } }).then(response => response.json())
      assert.deepEqual(feature, { componentId: 'chrys-release-catalog-server', version: catalogVersion })
      const serviceCall = bindObservedOperation(flow, () => records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'ok', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'service.plugin.call', componentId: 'chrys-release-catalog-server' }], checkpoints: { called: { event: 'operation.completed', attributes: { name: 'chrys.release.catalog' } } } })
      const called = await serviceCall.run(() => fetch(`${business!.url}/components/chrys-release-catalog-server/call`, { method: 'POST', headers: { authorization: 'Bearer business-call-token', 'content-type': 'application/json', ...core.context.observe.headers() }, body: JSON.stringify({ input: { action: 'status' } }) }))
      await serviceCall.checkpoint('called', async (serviceAssert: Assertions) => {
        serviceAssert.equal(called.status, 200)
        serviceAssert.equal(((await called.json()) as { status: { state: string } }).status.state, 'idle')
      })
    })
  } finally {
    await business?.close()
    const activeWorker = worker
    if (activeWorker) {
      await new Promise<void>(resolve => activeWorker.close(() => resolve()))
      await activeWorker.closeTrace()
    }
    transport?.close()
    await core.close()
    await new Promise<void>(resolve => gateway.close(() => resolve()))
    if (oldBinary === undefined) delete process.env.ICODE_CHRYS_BINARY; else process.env.ICODE_CHRYS_BINARY = oldBinary
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocalAppData
    if (oldData === undefined) delete process.env.ICODE_DATA_DIR; else process.env.ICODE_DATA_DIR = oldData
    for (const [key, value] of Object.entries(serverEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('iCode catalog without local Archive configuration fails explicitly', { category: 'business' }, async (flow, t) => {
  const observed = observedTestContext('chrys-catalog-requires-archive-test')
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-catalog-requires-archive-'))
  const names = ['ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]))
  const originalFetch = globalThis.fetch
  let service: { call(input: { action: 'catalog' }): Promise<unknown> } | undefined
  try {
    for (const name of names) delete process.env[name]
    globalThis.fetch = async input => { throw new Error(`unexpected network request: ${String(input)}`) }
    await packChrysReleaseCatalog('1.0.0', join(root, 'artifact.json'))
    const artifact = JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8'))
    const plugin = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['server.js']).toString('base64')}`)
    plugin.default({ observe: observed.context.observe, effect() {}, provide(_name: string, value: typeof service) { service = value } })
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'error' }, async (assert: Assertions) => {
      for (const method of ['uv', 'offline', undefined]) {
        await assert.rejects(service!.call({ action: 'catalog', ...{ method } }), /only supports offline packages/)
      }
      await assert.rejects(service!.call({ action: 'catalog' }), /Archive is not configured/)
    })
  } finally {
    globalThis.fetch = originalFetch
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Chrys update helper selects the newest release with an artifact for this device', { category: 'unit', reason: 'Checks the pure Chrys contract helper that filters releases to those carrying an installable artifact for the device platform before comparing versions.' }, async () => {
  const artifact = (version: string, platform: ChrysPlatform, fileName: string, sha256: string) => ({ id: `${version}:${platform}`, platform, fileName, sha256, size: 1 })
  const release = (version: string, artifacts: ChrysRelease['artifacts']): ChrysRelease => ({ version, publishedAt: '2026-11-01T00:00:00Z', artifacts })
  const platformArtifactOnly = release('3.1.0', [artifact('3.1.0', 'linux-x86_64', 'chrys-linux.tar.gz', 'e'.repeat(64))])
  const unactionable = release('3.2.0', [artifact('3.2.0', 'macos-x86_64', 'chrys-macos.tar.gz', 'f'.repeat(64))])
  const noArtifacts = release('3.3.0', [])
  checkpoint.equal(availableChrysUpdate([unactionable, noArtifacts, platformArtifactOnly], 'linux-x86_64', '2.0.0'), '3.1.0')
  checkpoint.equal(availableChrysUpdate([platformArtifactOnly], 'linux-x86_64', '2.0.0'), '3.1.0')
  checkpoint.equal(availableChrysUpdate([unactionable, noArtifacts], 'linux-x86_64', '2.0.0'), undefined)
  checkpoint.equal(availableChrysUpdate([platformArtifactOnly], 'linux-x86_64', '3.1.0'), undefined)
})

flowTest('iCode Service serves a static catalog.json over an intranet release layout without Archive credentials or fallback', { category: 'business' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-static-catalog-service-'))
  const observed = observedTestContext('icode-static-catalog-service')
  const keys = ['ICODE_CHRYS_CATALOG_URL', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED'] as const
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const packageBytes = Buffer.from('intranet-icode-offline-package')
  const packageDigest = sha256(packageBytes)
  const fileName = 'icode-linux-x86_64-v2.1.0-offline.tar.gz'
  let failCatalog = false
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (pathname === '/icode/releases/catalog.json') {
      if (failCatalog) { response.writeHead(503).end('mirror down'); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' }).end(JSON.stringify({
        releases: [{
          version: '2.1.0',
          publishedAt: '2026-12-02T00:00:00Z',
          artifacts: [{ id: '2.1.0:linux-x86_64', platform: 'linux-x86_64', fileName, sha256: packageDigest, size: packageBytes.length, url: `2.1.0/${fileName}` }],
        }],
      }))
      return
    }
    if (pathname === `/icode/releases/2.1.0/${fileName}`) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(packageBytes)
      return
    }
    response.writeHead(404).end('not found')
  })
  let service: { health(): boolean; call(input: unknown): Promise<{ archiveOrigin?: string; releases?: ChrysRelease[]; status?: { state: string; error?: string } }> } | undefined
  let stop = async () => {}
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    for (const key of keys) delete process.env[key]
    await packChrysReleaseCatalog('1.0.0-test', join(root, 'artifact.json'))
    const artifact = JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8'))
    const plugin = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['server.js']).toString('base64')}`)
    const mount = () => plugin.default({
      observe: observed.context.observe,
      effect(register: () => void | (() => Promise<void>)) { const dispose = register(); if (dispose) stop = dispose },
      provide(_name: string, value: typeof service) { service = value },
    })

    process.env.ICODE_CHRYS_CATALOG_URL = `${origin}/icode/releases`
    process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'false'
    process.env.ICODE_CHRYS_ARCHIVE_ORIGIN = 'https://unused-archive.example.invalid'
    mount()
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'ok' }, async (assert: Assertions) => {
      process.env.ICODE_CHRYS_CATALOG_URL = 'ftp://release.internal/catalog.json'
      assert.throws(() => plugin.default({}), /ICODE_CHRYS_CATALOG_URL/, 'invalid static catalog URL fails at startup')
      process.env.ICODE_CHRYS_CATALOG_URL = `${origin}/icode/releases`
      process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'true'
      assert.throws(() => plugin.default({}), /cannot be enabled when ICODE_CHRYS_CATALOG_URL is configured/, 'conflicting archive sync fails at startup')
      process.env.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED = 'false'

      const result = await service!.call({ action: 'catalog' })
      const validated = checkedChrysCatalog(result)
      assert.equal(validated.archiveOrigin, origin)
      assert.equal(validated.releases.length, 1)
      assert.equal(validated.releases[0].version, '2.1.0')
      const artifactUrl = validated.releases[0].artifacts[0].url!
      assert.equal(artifactUrl, `${origin}/icode/releases/2.1.0/${fileName}`)
      const downloaded = Buffer.from(await (await fetch(artifactUrl, { redirect: 'error' })).arrayBuffer())
      assert.equal(sha256(downloaded), packageDigest)
      assert.equal(service!.health(), true)
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'ok' }, async (assert: Assertions) => {
      const statusResult = await service!.call({ action: 'status' })
      assert.equal(statusResult.status?.state, 'idle')
    })

    failCatalog = true
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(service!.call({ action: 'catalog' }), /iCode static catalog request failed \(503\)/)
      assert.equal(service!.health(), false)
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.release.catalog', componentId: 'chrys-release-catalog-server', terminal: 'ok' }, async (assert: Assertions) => {
      const statusResult = await service!.call({ action: 'status' })
      assert.equal(statusResult.status?.state, 'failed')
      assert.match(statusResult.status?.error ?? '', /503/)
    })
  } finally {
    await stop()
    t.mock.restoreAll()
    await observed.context.fiber.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    for (const key of keys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] }
    await rm(root, { recursive: true, force: true })
  }
})
