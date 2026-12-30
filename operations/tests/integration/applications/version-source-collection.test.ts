// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { SourceComparisonSnapshot } from '../../../../engineering/release/contracts/version-comparison.js'
import { createVersionSourceWorker } from '../../../../engineering/release/version-source-worker.js'
import { createVersionComparisonRoutes } from '../../../applications/src/routes/version-comparison.js'
import { createVersionSourceCollection } from '../../../applications/src/version-source-collection.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { createTeamsServer } from '../../../../console/src/server.js'

const listen = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${(server.address() as { port: number }).port}` }
const close = async (server: Server) => { const done = new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept())); server.closeAllConnections(); await done }
const waitFor = async (condition: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 5000
  while (!(await condition())) { if (Date.now() > deadline) throw new Error('collection state did not settle'); await new Promise(resolve => setTimeout(resolve, 10)) }
}
const catalog = (): ReleaseCatalogSnapshot => ({ schemaVersion: 2, revision: 'a'.repeat(64), platform: {}, bootstrap: {}, features: {}, combinations: {},
  releases: { 'control-host': { '1.0.0': { componentId: 'control-host', version: '1.0.0', hostApi: 'server-host-v1', artifact: 'host.tgz', sha256: 'b'.repeat(64), publisher: 'fixture', source: { ref: 'main', commit: 'c'.repeat(40) } } } } })
const snapshot = (branch: string): SourceComparisonSnapshot => ({ schemaVersion: 1, collectedAt: new Date().toISOString(), branch, commit: 'd'.repeat(40), catalogRevision: 'a'.repeat(64),
  components: [{ componentId: 'control-host', baseline: { version: '1.0.0', commit: 'c'.repeat(40), sha256: 'b'.repeat(64) }, inputSha256: 'e'.repeat(64), baselineInputSha256: 'e'.repeat(64), status: 'same', changedFiles: [] }] })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'source-collection-')), tokenFile = join(root, 'token'), sourceFile = join(root, 'source.json')
  await writeFile(tokenFile, 'worker-secret')
  const records: TelemetryRecord[] = [], telemetry = setupTelemetry({ serviceName: 'source-collection-test', enabled: true, record: value => records.push(value) })
  const loggedErrors: Array<{ branch: string; message: string }> = []
  let resume = () => {}, calls = 0, fail = false, failMessage = 'analysis failed', result: SourceComparisonSnapshot | undefined
  const worker = createVersionSourceWorker({ tokenFile, branches: ['main', 'feature/view'], observe: telemetry.observe,
    runRequest: work => work(),
    async collect(branch) { calls++; await new Promise<void>(resolve => { resume = resolve }); if (fail) throw new Error(failMessage); return result ?? snapshot(branch) } })
  const workerUrl = await listen(worker), currentCatalog = catalog()
  const capabilities = { currentEnvironment: 'test' as const, currentPurpose: 'main' as const, now: Date.now, observe: telemetry.observe,
    runCollection: (work: () => Promise<void>) => work(),
    logError: (branch: string, message: string) => { loggedErrors.push({ branch, message }) },
    options: { sourceFile, collector: { url: workerUrl, tokenFile, branch: 'main', intervalMs: 60_000 } },
    catalog: async () => structuredClone(currentCatalog), serverComponents: async () => [], publicNodes: async () => [],
    authenticate: async (request: import('node:http').IncomingMessage) => { if (request.headers.authorization !== 'Bearer admin') throw new HttpError(403, 'administrator required'); return { type: 'session' as const, userId: 'admin' } } }
  const route = createVersionComparisonRoutes(capabilities)
  const server = createServer((request, response) => { void route(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
    response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message }))
  }) })
  const url = await listen(server)
  const get = async () => (await fetch(`${url}/api/version-comparison`, { headers: { authorization: 'Bearer admin' } })).json()
  return { root, tokenFile, sourceFile, workerUrl, currentCatalog, route, capabilities, records, loggedErrors,
    get, calls: () => calls, resume: () => resume(), setFailure(value: boolean, message = 'analysis failed') { fail = value; failMessage = message }, setResult(value: SourceComparisonSnapshot) { result = value },
    post: (branch = 'main', token = 'admin') => fetch(`${url}/api/version-comparison/collect`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ branch }) }),
    async settle() {
      await waitFor(async () => records.some(record => record.kind === 'span' && record.name === 'control.version-comparison.collect')
        && (await get()).collection.status !== 'running')
      await telemetry.flush()
    },
    async close() { resume(); await route.close(); await close(server); await close(worker); await worker.drain(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) } }
}

caseTest('automatic source collection and authenticated manual retries use one worker and atomically publish validated evidence', {
  category: 'harness', reason: 'Real Control and collector HTTP servers exercise scheduling, authorization, deduplication and persisted snapshots; analyzer output is controlled.',
}, async () => {
  const test = await fixture()
  try {
    test.route.startAutomatic()
    await waitFor(() => test.calls() === 1)
    assert.equal((await test.get()).collection.status, 'running')
    assert.equal((await test.post('main', 'outsider')).status, 403)
    assert.equal((await test.post('../bad')).status, 400)
    assert.equal((await test.post()).status, 202)
    assert.equal((await test.post('feature/view')).status, 409)
    assert.equal(test.calls(), 1)
    test.resume(); await test.settle()
    assert.equal((await test.get()).collection.status, 'succeeded')
    const collected = await test.get()
    assert.equal(collected.source.status, 'ready')
    assert.equal(collected.schemaVersion, 2)
    assert.equal(collected.currentPurpose, 'main')
    assert.equal(collected.environments.main.status, 'ready')
    assert.equal(collected.environments.prod.status, 'unconfigured')
    const before = await readFile(test.sourceFile, 'utf8')
    assert.equal(JSON.parse(before).branch, 'main')
    assertTraceOperation(test.records, { name: 'control.version-comparison.collect', status: 'ok' })
    assert.equal((await test.post('feature/view')).status, 202)
    await waitFor(() => test.calls() === 2)
    test.resume()
    await waitFor(async () => test.records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').length === 2
      && (await test.get()).collection.status === 'succeeded')
    assert.equal(await readFile(test.sourceFile, 'utf8'), before)
    assert.ok((await readdir(test.root)).some(name => name.startsWith('source.json.') && name.endsWith('.json')))
    assert.equal((await test.post('untrusted')).status, 202)
    await waitFor(async () => test.records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').length === 3
      && (await test.get()).collection.status === 'failed')
    assert.equal(test.calls(), 2)
    assert.equal((await test.get()).collection.status, 'failed')
    assert.match((await test.get()).collection.message, /403/)
  } finally { await test.close() }
})

caseTest('source collection rejects stale catalogs, missing components, worker failures and invalid credentials without replacing prior evidence', {
  category: 'harness', reason: 'Real authenticated worker transport and filesystem preserve prior bytes and report each concrete failed collection.',
}, async () => {
  const test = await fixture()
  try {
    await writeFile(test.sourceFile, 'prior-evidence')
    assert.equal((await fetch(`${test.workerUrl}/internal/version-source/collect`, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{"branch":"main"}' })).status, 401)
    for (const mode of ['catalog', 'components', 'worker', 'credential']) {
      test.currentCatalog.revision = mode === 'catalog' ? 'f'.repeat(64) : 'a'.repeat(64)
      test.setResult(mode === 'components' ? { ...snapshot('main'), components: [] } : snapshot('main'))
      test.setFailure(mode === 'worker', 'analysis failed for https://user:secret@example.com/repo.git with Bearer tok123')
      await writeFile(test.tokenFile, mode === 'credential' ? '' : 'worker-secret')
      const count = test.calls(), previous = test.records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').length
      assert.equal((await test.post()).status, 202)
      if (mode !== 'credential') { await waitFor(() => test.calls() > count); test.resume() }
      await waitFor(async () => test.records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').length > previous
        && (await test.get()).collection.status === 'failed')
      const current = await test.get()
      assert.equal(current.collection.status, 'failed')
      assert.ok(current.collection.message)
      if (mode === 'worker') {
        assert.match(current.collection.message, /HTTP 500：analysis failed for \[URL\] with Bearer \[REDACTED\]/)
        assert.ok(!current.collection.message.includes('tok123') && !current.collection.message.includes('user:secret'))
        assert.ok(test.loggedErrors.some(item => item.branch === 'main' && item.message.includes('analysis failed')))
      }
      assert.equal(await readFile(test.sourceFile, 'utf8'), 'prior-evidence')
      assertTraceOperation(test.records.filter(record => record.operationId === test.records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').at(-1)?.operationId), { name: 'control.version-comparison.collect', status: 'error' })
    }
    assert.deepEqual((await readdir(test.root)).sort(), ['source.json', 'token'])
  } finally { await test.close() }
})

caseTest('automatic source collection repeats at its configured interval and stops on shutdown', {
  category: 'harness', reason: 'Controlled timer advances drive the production scheduler while HTTP collection and shutdown use real transports.',
}, async t => {
  const test = await fixture(), collection = createVersionSourceCollection(test.capabilities)
  try {
    t.mock.timers.enable({ apis: ['setInterval'] })
    collection.startAutomatic()
    await waitFor(() => test.calls() === 1)
    t.mock.timers.tick(60_000)
    assert.equal(test.calls(), 1)
    test.resume(); await waitFor(() => collection.status().status === 'succeeded')
    t.mock.timers.tick(60_000)
    await waitFor(() => test.calls() === 2)
    test.resume(); await waitFor(() => collection.status().status === 'succeeded')
    await collection.close()
    t.mock.timers.tick(60_000)
    assert.equal(test.calls(), 2)
    assert.throws(() => collection.start('main'), /已停止/)
  } finally { test.resume(); await collection.close(); t.mock.timers.reset(); await test.close() }
})

caseTest('installed Control starts automatic collection and retains the complete manual operation after returning HTTP 202', {
  category: 'trace-contract', reason: 'Real Control assembly, authenticated HTTP requests and primary journal files verify the background operation lifetime after the initiating request ends.',
}, async () => {
  const test = await fixture(), records: TelemetryRecord[] = []
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(test.root, 'live/control.json'), initialAdmin: { username: 'owner', password: 'owner-password' },
      localReleaseSource: { catalog: async () => catalog(), artifact: async () => { throw new Error('collection must not download artifacts') } },
      versionComparison: test.capabilities.options, recordTelemetry: record => records.push(record) })
    await waitFor(() => test.calls() === 1)
    test.resume()
    const controlUrl = control.url
    const login = await fetch(`${controlUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
    const token = (await login.json()).accessToken
    const collectionStatus = async () => (await (await fetch(`${controlUrl}/api/version-comparison`, { headers: { authorization: `Bearer ${token}` } })).json()).collection.status
    await waitFor(async () => records.some(record => record.kind === 'span' && record.name === 'control.version-comparison.collect')
      && await collectionStatus() === 'succeeded')
    const response = await fetch(`${controlUrl}/api/version-comparison/collect`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"branch":"main"}' })
    assert.equal(response.status, 202)
    await response.json()
    await waitFor(() => test.calls() === 2)
    test.resume()
    await waitFor(async () => records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').length === 2
      && await collectionStatus() === 'succeeded')
    await control.close(); control = undefined
    const directory = join(test.root, 'live/logs/control-version-source'), files = await readdir(directory)
    assert.equal(files.length, 2)
    const persisted: TelemetryRecord[] = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).flatMap(bytes => bytes.trim().split('\n').map(line => JSON.parse(line)))
    const manual = records.filter(record => record.kind === 'span' && record.name === 'control.version-comparison.collect').at(-1)!
    assertTraceOperation(persisted.filter(record => record.operationId === manual.operationId), { name: 'control.version-comparison.collect', status: 'ok' })
    assert.ok(persisted.some(record => record.name === 'control.version-comparison.collected'))
  } finally { test.resume(); await control?.close(); await test.close() }
})
