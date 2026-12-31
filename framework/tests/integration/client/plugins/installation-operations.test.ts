// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { createServerInstallationServices } from '../../../../../operations/applications/deployment/service/src/installation-services.js'
import type { BundleManifest } from '../../../../shared/plugin-contracts/bundle-manifest.js'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { ServerBundleHost } from '../../../../service/business-host/src/host/host.js'
import { startCore } from '../../../../client/core/src/runtime.js'
import { startDaemon } from '../../../../client/daemon/src/runtime.js'
import { createBusinessHost } from '../../../../service/business-host/src/runtime/server.js'
import { RemoteBusinessHost } from '../../../../../operations/tests/support/applications/deployment/remote-business-host.js'
import type { ComponentInstallation } from '../../../../shared/component-contracts/component-state.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../shared/installation-contracts/installation-state.js'
import type { HeartbeatRequest } from '../../../../../operations/devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { waitForTraceOperation } from '../../../../../engineering/testing/trace.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

async function fixture(observationEnabled = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-installation-operations-')))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'native-operation-test', enabled: observationEnabled, emit: record => { records.push(record) } })
  telemetry.provide(context)
  const createHost = () => new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  const hosts: BundleHost[] = []
  const start = async () => { const host = createHost(); hosts.push(host); await host.restore(); return host }
  const artifact = (version: string, fail = false, failCleanup = false) => {
    const manifest: BundleManifest = { id: 'owner-operation', version, hostApi: '2', activation: 'eager', business: 'business.mjs', contract: 'contract.mjs' }
    const bytes = Buffer.from(JSON.stringify({ manifest, files: {
      'contract.mjs': 'export const contract = 1',
      'business.mjs': `
        import { appendFile } from 'node:fs/promises';
        export const version = ${JSON.stringify(version)};
        export default async function(ctx) {
          await appendFile(${JSON.stringify(join(root, 'starts'))}, version + '\\n');
          const timer = setInterval(() => {}, 1000);
          ctx.effect(() => async () => { clearInterval(timer); await appendFile(${JSON.stringify(join(root, 'disposals'))}, version + '\\n'); ${failCleanup ? "throw new Error('cleanup failed with observation disabled')" : ''} });
          ctx.provide('owner-operation', { version, health() { ${fail ? "throw new Error('upgrade unhealthy')" : ''} }, async call() { return version; } });
        }`,
    } }))
    const release: ReleaseManifest = { componentId: manifest.id, version, artifact: 'http://127.0.0.1:1/unused.json', sha256: sha256(bytes), hostApi: '2', publisher: 'Ordinary Owner', dependencies: [] }
    return { release, bytes }
  }
  const upgrade = (id: string, baseline: ComponentInstallation | null, release: ReleaseManifest): ComponentOperationIntent => ({
    id, componentId: release.componentId, action: 'upgrade', version: release.version, sha256: release.sha256, guard: { changeSetId: 'change-set-one', baseline },
  })
  const restore = (original: ComponentOperationIntent): ComponentOperationIntent => ({ ...original, id: original.id + '.restore', action: 'restore', guard: { ...original.guard!, restoreOf: original.id } })
  return { root, records, start, artifact, upgrade, restore, async close() { await Promise.all(hosts.map(host => host.close())); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) } }
}

flowTest('native change set restores installed, disabled and absent baselines with durable operation evidence', { category: 'business' }, async flow => {
  const f = await fixture()
  const operation = flow.operation({
    name: 'plugin.component-operation', componentId: 'owner-operation', terminal: 'ok',
    operationId: () => 'update.restore', read: () => f.records,
    checkpoints: { restored: { event: 'plugin.component-operation.committed', attributes: { action: 'restore', status: 'completed', installed: true, version: '1.0.0' } } },
  })
  await operation.checkpoint('restored', async (assert: Assertions) => {
    try {
    let host = await f.start()
    const one = f.artifact('1.0.0')
    const two = f.artifact('2.0.0')
    const install = f.upgrade('install', null, one.release)
    assert.equal((await host.executeOperation(install, one.release, one.bytes)).status, 'completed')
    const baseline = host.installation('owner-operation')!
    const update = f.upgrade('update', baseline, two.release)
    const result = await host.executeOperation(update, two.release, two.bytes)
    assert.equal(result.status, 'completed')
    assert.equal(await host.call('owner-operation', {}), '2.0.0')
    assert.equal(result.installation?.operationId, 'update')
    assert.deepEqual(await host.executeOperation(update, two.release, two.bytes), result)
    assert.deepEqual((await readFile(join(f.root, 'starts'), 'utf8')).trim().split('\n'), ['1.0.0', '2.0.0'], 'repeated IDs do not initialize plugin code')
    await host.close()
    host = await f.start()
    assert.deepEqual(host.operation('update'), result, 'restart retains commit evidence')
    const offset = f.records.length
    const restored = await host.executeOperation(f.restore(update))
    assert.equal(restored.status, 'completed')
    assert.deepEqual(restored.installation, { ...baseline, operationId: 'update.restore' })
    assert.equal(await host.call('owner-operation', {}), '1.0.0')
    const span = await waitForTraceOperation(() => f.records.slice(offset), { name: 'plugin.component-operation', componentId: 'owner-operation', status: 'ok' })
    assert.equal(span.operationId, 'update.restore')
    assert.equal(span.attributes?.['change-set.id'], 'change-set-one')
    assert.equal(span.attributes?.action, 'restore')
    await host.disable('owner-operation')
    const disabled = host.installation('owner-operation')!
    assert.equal(disabled.enabled, false)
    const fromDisabled = f.upgrade('from-disabled', disabled, two.release)
    await host.executeOperation(fromDisabled, two.release, two.bytes)
    assert.equal(await host.call('owner-operation', {}), '2.0.0')
    assert.equal((await host.executeOperation(f.restore(fromDisabled))).status, 'completed')
    assert.deepEqual(host.installation('owner-operation'), { ...disabled, operationId: 'from-disabled.restore' })
    assert.equal(host.components()[0].health, 'offline')
    await assert.rejects(host.call('owner-operation', {}), /not loaded/)
    await host.close()
    host = await f.start()
    assert.equal(host.components()[0].health, 'offline')
    assert.equal(host.loaded.size, 0)
    const disposed = (await readFile(join(f.root, 'disposals'), 'utf8')).trim().split('\n')
    assert.ok(disposed.includes('2.0.0'), 'superseded Workers released their resources')
    } finally { await f.close() }

    const absent = await fixture()
    try {
    let host = await absent.start()
    const artifact = absent.artifact('1.0.0')
    const install = absent.upgrade('initial-install', null, artifact.release)
    await host.executeOperation(install, artifact.release, artifact.bytes)
    const result = await host.executeOperation(absent.restore(install))
    assert.equal(result.status, 'completed')
    assert.equal(result.installation, null)
    assert.equal(result.result, undefined, 'absence has no invented component version')
    assert.deepEqual(host.components(), [])
    assert.deepEqual(host.installed(), [])
    await host.close()
    host = await absent.start()
    assert.deepEqual(host.operation(result.id), result, 'removal evidence survives with an empty installation inventory')
    assert.deepEqual(host.components(), [])
    assert.equal((await readFile(join(absent.root, 'disposals'), 'utf8')).trim(), '1.0.0')
    } finally { await absent.close() }
  })
})

flowTest('disabled optional observation cannot hide a real Worker cleanup failure after commit', { category: 'business' }, async flow => {
  const f = await fixture(false)
  const recoveryRecords: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', read: () => recoveryRecords,
    operationId: () => recoveryRecords.find(record => record.kind === 'span' && record.name === 'plugins.restore' && record.componentId === 'teams-core')?.operationId,
    checkpoints: { recovered: { event: 'plugins.restored', attributes: { installed: 1, active: 1 } } },
  })
  await operation.checkpoint('recovered', async (checkpoint: Assertions) => {
  let recovery: BundleHost | undefined
  let recoveryTelemetry: ReturnType<typeof setupTelemetry> | undefined
  try {
    const host = await f.start()
    const one = f.artifact('1.0.0', false, true), two = f.artifact('2.0.0')
    await host.applyRelease(one.release, '', undefined, 'baseline', one.bytes)
    const result = await host.executeOperation(f.upgrade('cleanup-disabled', host.installation('owner-operation'), two.release), two.release, two.bytes)
    checkpoint.equal(result.status, 'failed')
    checkpoint.equal(result.installation!.version, '2.0.0')
    checkpoint.match(result.error!, /cleanup failed with observation disabled/)
    checkpoint.equal(f.records.length, 0)
    await host.close()
    const restarted = await f.start()
    checkpoint.deepEqual(restarted.operation(result.id), result)
    checkpoint.equal(await restarted.call('owner-operation', {}), '2.0.0', 'the failure result preserves the actual committed installation')
    await restarted.close()
    const context = new Context()
    recoveryTelemetry = setupTelemetry({ serviceName: 'cleanup-recovery', emit(record) { recoveryRecords.push(record) } })
    recoveryTelemetry.provide(context)
    recovery = new BundleHost(context, createClientInstallationServices(join(f.root, 'artifacts'), join(f.root, 'inventory.json')), createPluginIsolationObservation, 5000)
    await recovery.restore()
    checkpoint.deepEqual(recovery.operation(result.id), result, 're-enabled observation reads the same durable failure receipt')
  } finally { await recovery?.close(); await recoveryTelemetry?.shutdown(); await f.close() }
  })
})

flowTest('Service management restores exact archived installations and persists removal receipts across restart', { category: 'business' }, async flow => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-service-installation-')))
  const records: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'service.component-operation.request', componentId: 'owner-service', terminal: 'ok',
    operationId: () => 'update-service.restore', read: () => records,
    checkpoints: { restored: { event: 'service.component-operation.result', attributes: { action: 'restore', status: 'completed' } } },
  })
  await operation.checkpoint('restored', async (checkpoint: Assertions) => {
  const sink = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const { decodeOtlpBodyBuffer, decodeTeamsOtlp } = await import('../../../../../observability/telemetry/src/otlp.js')
    const payload = JSON.parse(decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']).toString('utf8'))
    if (request.url?.endsWith('/otlp/v1/traces') || request.url?.endsWith('/otlp/v1/logs')) {
      records.push(...decodeTeamsOtlp(payload, request.url.endsWith('/traces') ? 'traces' : 'logs', 'server'))
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
    } else if (request.url?.endsWith('/api/internal/business/server-logs')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"accepted":0,"dropped":0}')
    } else {
      records.push(...payload)
      response.writeHead(200).end('{}')
    }
  })
  await new Promise<void>(resolve => sink.listen(0, '127.0.0.1', resolve))
  const address = sink.address()
  checkpoint.ok(address && typeof address !== 'string')
  const options = { dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions(), controlUrl: `http://127.0.0.1:${address.port}` }
  let service = await createBusinessHost(options)
  let client = new RemoteBusinessHost(service.url, options.token)
  const artifact = (version: string) => {
    const componentId = 'owner-service'
    const bytes = Buffer.from(JSON.stringify({ componentId, version, featureId: 'owner-business', hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files: {
      'contract.json': '{}',
      'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => { ctx.provide('owner-service', { version, health() {}, async call() { return version } }) }`,
    } }))
    const release: ReleaseManifest = { componentId, version, hostApi: 'server-v1', artifact: 'unused.json', sha256: sha256(bytes), publisher: 'Ordinary Owner' }
    return { release, bytes }
  }
  const upgrade = (id: string, baseline: ComponentInstallation | null, release: ReleaseManifest): ComponentOperationIntent => ({ id, componentId: release.componentId, action: 'upgrade', version: release.version, sha256: release.sha256, guard: { changeSetId: 'service-change', baseline } })
  const restore = (operation: ComponentOperationIntent): ComponentOperationIntent => ({ ...operation, id: operation.id + '.restore', action: 'restore', guard: { ...operation.guard!, restoreOf: operation.id } })
  try {
    const one = artifact('1.0.0')
    const two = artifact('2.0.0')
    const install = upgrade('install-service', null, one.release)
    checkpoint.equal((await client.executeOperation(install, one.release, one.bytes)).status, 'completed')
    const baseline = (await client.components())[0].installation!
    const update = upgrade('update-service', baseline, two.release)
    const result = await client.executeOperation(update, two.release, two.bytes)
    checkpoint.equal(result.status, 'completed')
    checkpoint.deepEqual(await client.executeOperation(update, two.release, two.bytes), result)
    await client.close()
    await service.close()
    service = await createBusinessHost(options)
    client = new RemoteBusinessHost(service.url, options.token)
    checkpoint.deepEqual(await client.operation(update.id), result)
    const offset = records.length
    const restored = await client.executeOperation(restore(result))
    checkpoint.equal(restored.status, 'completed')
    checkpoint.deepEqual(restored.installation, { ...baseline, operationId: 'update-service.restore' })
    const response = await fetch(`${service.url}/components/owner-service/call`, { method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: JSON.stringify({ input: {} }) })
    checkpoint.equal(response.status, 200)
    checkpoint.equal(await response.json(), '1.0.0')
    const span = await waitForTraceOperation(() => records.slice(offset), { name: 'service.component-operation.request', componentId: 'owner-service', status: 'ok' })
    checkpoint.equal(span.operationId, 'update-service.restore')
    checkpoint.equal(span.attributes?.['change-set.id'], 'service-change')
    await client.disable('owner-service')
    const fresh = upgrade('fresh-service', null, two.release)
    const freshResult = await client.executeOperation(fresh, two.release, two.bytes)
    const removed = await client.executeOperation(restore(freshResult))
    checkpoint.equal(removed.status, 'completed')
    checkpoint.equal(removed.installation, null)
    checkpoint.equal(removed.result, undefined)
    checkpoint.deepEqual(await client.components(), [])
    await client.close()
    await service.close()
    service = await createBusinessHost(options)
    client = new RemoteBusinessHost(service.url, options.token)
    checkpoint.deepEqual(await client.components(), [])
    checkpoint.deepEqual(await client.operation(removed.id), removed)
  } finally {
    await client.close()
    await service.close()
    await closeTestServer(sink)
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Core management delivers durable installation results and removes restored-absent plugins from management', { category: 'business' }, async flow => {
  const f = await fixture()
  const artifact = f.artifact('1.0.0')
  const install = f.upgrade('managed-install', null, artifact.release)
  const restore = f.restore(install)
  const reports: ComponentOperationRecord[] = []
  let heartbeat: HeartbeatRequest | undefined
  let requested = install
  let queryOnly = true
  let queries = 0
  let downloads = 0
  let rejectFirstResult = true
  const coreRecords: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'plugin.component-operation', componentId: 'owner-operation', terminal: 'ok',
    operationId: () => 'managed-install.restore', read: () => {
      const traceId = coreRecords.find(record => record.kind === 'span' && record.name === 'plugin.component-operation' && record.operationId === 'managed-install.restore')?.traceId
      return traceId ? coreRecords.filter(record => record.traceId === traceId) : coreRecords
    },
    checkpoints: { restored: { event: 'plugin.component-operation.committed', attributes: { action: 'restore', status: 'completed', installed: false } } },
  })
  await operation.checkpoint('restored', async (checkpoint: Assertions) => {
  const server = createServer(async (request, response) => {
    if (request.url === '/artifact.json') { downloads++; response.writeHead(200).end(artifact.bytes); return }
    let contents = ''
    for await (const chunk of request) contents += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/otlp/v1/logs' || request.url === '/api/node/otlp/v1/traces') {
      response.end('{"partialSuccess":{}}')
    } else if (request.url === '/api/node/heartbeat') {
      const parsed = JSON.parse(contents) as HeartbeatRequest
      heartbeat = { ...parsed, components: parsed.components ?? heartbeat?.components ?? [] }
      if (queryOnly) queries++
      response.end(JSON.stringify({ desired: [], operations: [], componentOperations: [{ operation: requested, ...(queryOnly ? { queryOnly: true } : requested.action === 'upgrade' ? { release: artifact.release } : {}) }] }))
    } else if (request.url?.startsWith('/api/node/component-operations/')) {
      checkpoint.equal(request.headers.authorization, 'Bearer node-secret')
      if (rejectFirstResult) { rejectFirstResult = false; queryOnly = true; response.writeHead(503).end('{}'); return }
      const record = JSON.parse(contents) as ComponentOperationRecord
      if (!reports.some(item => item.id === record.id)) reports.push(record)
      response.end('{}')
    } else response.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  checkpoint.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  artifact.release.artifact = origin + '/artifact.json'
  const core = await startCore({ credential: 'local', supervised: true, nodeId: 'node-one', nodeCredential: 'node-secret', controlUrl: origin, dataDir: join(f.root, 'core'), heartbeatMs: 20, recordTelemetry: record => { coreRecords.push(record) } })
  const daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir: join(f.root, 'core'), serverUrl: origin, nodeId: 'node-one', nodeCredential: 'node-secret', heartbeatMs: 20 })
  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 5000
    while (!condition()) { checkpoint.ok(Date.now() < deadline, 'Core management operation did not converge'); await new Promise(resolve => setTimeout(resolve, 10)) }
  }
  try {
    await waitFor(() => queries >= 2)
    checkpoint.equal(downloads, 0, 'querying an unreceived intent cannot download or execute the upgrade')
    checkpoint.equal(reports.length, 0, 'missing executor receipts cannot be fabricated from absence')
    queryOnly = false
    await waitFor(() => reports.some(record => record.id === install.id) && heartbeat?.components?.some(component => component.installation?.operationId === install.id) === true)
    checkpoint.equal(reports[0].status, 'completed')
    checkpoint.equal((await readFile(join(f.root, 'starts'), 'utf8')).trim(), '1.0.0', 'a rejected result report does not replay plugin initialization')
    requested = restore
    queryOnly = false
    await waitFor(() => reports.some(record => record.id === restore.id) && !heartbeat?.components?.some(component => component.id === 'owner-operation'))
    checkpoint.equal(reports[1].status, 'completed')
    checkpoint.equal(reports[1].installation, null)
    const response = await fetch(`http://127.0.0.1:${core.port}/api/extensions`, { headers: { authorization: 'Bearer local' } })
    checkpoint.equal(response.status, 200)
    const { extensions } = await response.json() as { extensions: Array<{ id: string }> }
    checkpoint.ok(!extensions.some(extension => extension.id === 'owner-operation'), 'management removes a plugin restored to its absent baseline')
  } finally {
    await daemon.close({ preserveCore: true })
    await core.close()
    await closeTestServer(server)
    await f.close()
  }
  })
})

flowTest('native upgrade and restore failures are durable and guarded restoration cannot overwrite a later update', { category: 'business' }, async flow => {
  const f = await fixture()
  const operation = flow.operation({
    name: 'plugin.component-operation', componentId: 'owner-operation', terminal: 'error',
    operationId: () => 'rejected-upgrade', read: () => f.records,
    checkpoints: { rejected: { event: 'plugin.component-operation.rejected', attributes: { action: 'upgrade' } } },
  })
  await operation.checkpoint('rejected', async (checkpoint: Assertions) => {
  try {
    const host = await f.start()
    const one = f.artifact('1.0.0')
    await host.applyRelease(one.release, '', undefined, 'baseline', one.bytes)
    const baseline = host.installation('owner-operation')!
    const bad = f.artifact('2.0.0', true)
    const rejected = f.upgrade('rejected-upgrade', baseline, bad.release)
    const offset = f.records.length
    const failure = await host.executeOperation(rejected, bad.release, bad.bytes)
    checkpoint.equal(failure.status, 'failed')
    checkpoint.match(failure.error!, /upgrade unhealthy/)
    checkpoint.equal(failure.installation, undefined)
    checkpoint.equal(await host.call('owner-operation', {}), '1.0.0')
    const starts = await readFile(join(f.root, 'starts'), 'utf8')
    checkpoint.deepEqual(await host.executeOperation(rejected, bad.release, bad.bytes), failure)
    checkpoint.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts)
    await waitForTraceOperation(() => f.records.slice(offset), { name: 'plugin.component-operation', componentId: 'owner-operation', status: 'error' })
    checkpoint.equal((await host.executeOperation(f.restore(rejected))).status, 'completed')
    checkpoint.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts, 'restoring an uncommitted failure does not restart the healthy baseline')
    const two = f.artifact('3.0.0')
    const upgrade = f.upgrade('good-upgrade', host.installation('owner-operation'), two.release)
    await host.executeOperation(upgrade, two.release, two.bytes)
    await writeFile(join(f.root, 'artifacts', baseline.digest, 'business.mjs'), 'corrupt retained baseline')
    const restoreFailure = await host.executeOperation(f.restore(upgrade))
    checkpoint.equal(restoreFailure.status, 'failed')
    checkpoint.match(restoreFailure.error!, /address|archive/)
    checkpoint.equal(await host.call('owner-operation', {}), '3.0.0')
    const later = f.artifact('4.0.0')
    await host.applyRelease(later.release, '', undefined, 'later-release', later.bytes)
    const conflict = await host.executeOperation({ ...f.restore(upgrade), id: 'conflicting-restore' })
    checkpoint.equal(conflict.status, 'failed')
    checkpoint.match(conflict.error!, /changed after this operation.*conflicts/)
    checkpoint.equal(await host.call('owner-operation', {}), '4.0.0')
    await checkpoint.rejects(host.executeOperation({ ...rejected, guard: { ...rejected.guard!, changeSetId: 'different-change' } }, bad.release, bad.bytes), /different target/)
  } finally { await f.close() }
  })
})

flowTest('a crashed Core retains an unknown installation operation and never replays or guesses restoration from absence', { category: 'business' }, async flow => {
  const f = await fixture()
  const operation = flow.operation({
    name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', read: () => f.records,
    operationId: () => f.records.find(record => record.kind === 'span' && record.name === 'plugins.restore' && record.componentId === 'teams-core')?.operationId,
    checkpoints: { recovered: { event: 'plugins.restored', attributes: { installed: 0, active: 0 } } },
  })
  await operation.checkpoint('recovered', async (checkpoint: Assertions) => {
  try {
    const artifact = f.artifact('1.0.0')
    const value = JSON.parse(artifact.bytes.toString('utf8'))
    value.files['business.mjs'] = `export const version = '1.0.0'; export default () => { process.kill(process.pid, 'SIGKILL'); }`
    const bytes = Buffer.from(JSON.stringify(value))
    const release = { ...artifact.release, sha256: sha256(bytes) }
    const intent = f.upgrade('interrupted-install', null, release)
    const code = `
      import { Context } from ${JSON.stringify(import.meta.resolve('@deepseek-ai/cordis'))};
      import { BundleHost } from ${JSON.stringify(new URL('../../../../client/plugins/src/bundle-host.ts', import.meta.url).href)};
      import { createClientInstallationServices } from ${JSON.stringify(new URL('../../../../client/plugins/src/installation-services.ts', import.meta.url).href)};
      import { setupTelemetry } from ${JSON.stringify(new URL('../../../../../observability/telemetry/src/telemetry.ts', import.meta.url).href)};
      import { createPluginIsolationObservation } from ${JSON.stringify(new URL('../../../../../observability/telemetry/src/adapters/plugin-isolation.ts', import.meta.url).href)};
      const context = new Context();
      const telemetry = setupTelemetry({ serviceName: 'interrupted-native-operation', emit() {} });
      telemetry.provide(context);
      const host = new BundleHost(context, createClientInstallationServices(${JSON.stringify(join(f.root, 'artifacts'))}, ${JSON.stringify(join(f.root, 'inventory.json'))}), createPluginIsolationObservation, 5000);
      await host.restore();
      const result = await host.executeOperation(${JSON.stringify(intent)}, ${JSON.stringify(release)}, Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64'));
      throw new Error('crash fixture did not interrupt execution: ' + JSON.stringify(result));
    `
    const script = join(f.root, 'interrupted-core.mjs')
    await writeFile(script, code)
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })) })
    checkpoint.equal(exit.signal, 'SIGKILL', output)
    const host = await f.start()
    const unknown = host.operation(intent.id)!
    checkpoint.equal(unknown.status, 'pending-confirmation')
    checkpoint.equal(unknown.installation, undefined)
    checkpoint.deepEqual(host.components(), [])
    checkpoint.deepEqual(await host.executeOperation(intent, release, bytes), unknown, 'duplicate delivery must not execute the crashing candidate again')
    await checkpoint.rejects(host.executeOperation(f.restore(intent)), /awaiting confirmation/)
    await checkpoint.rejects(host.applyRelease(release, '', undefined, 'unrelated-update', bytes), /awaiting confirmation/)
    checkpoint.deepEqual(host.operation(intent.id), unknown)
  } finally { await f.close() }
  })
})

for (const side of ['client', 'server'] as const) flowTest(`${side} process death during old Worker cleanup keeps committed installation evidence pending after restart`, { category: 'business',  timeout: 15000 }, async flow => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-cleanup-interruption-')))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'cleanup-interruption', emit(record) { records.push(record) } })
  telemetry.provide(context)
  const name = side === 'client' ? 'plugins.restore' : 'service.plugins.restore'
  const componentId = side === 'client' ? 'teams-core' : 'teams-business-host'
  const operation = flow.operation({
    name, componentId, terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === name && record.componentId === componentId)?.operationId,
    checkpoints: { recovered: side === 'client'
      ? { event: 'plugins.restored', attributes: { installed: 1, active: 1 } }
      : { event: 'operation.completed', attributes: { name: 'service.plugins.restore' } } },
  })
  await operation.checkpoint('recovered', async (checkpoint: Assertions) => {
  const native = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  const service = new ServerBundleHost(context, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation)
  try {
    const artifact = (version: string, interrupt: boolean) => {
      const files = { 'contract.mjs': 'export {}', 'business.mjs': `export const version=${JSON.stringify(version)}; export default ctx => {
        process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(join(root, 'starts'))}, version+'\\n');
        ${interrupt ? "ctx.effect(() => () => process.kill(process.pid, 'SIGKILL'));" : ''}
        ctx.provide('cleanup-owner', {version,health:()=>true,call:async()=>version}); }` }
      const metadata = { version, hostApi: side === 'client' ? '2' : 'server-v1', contract: 'contract.mjs' }
      const bytes = Buffer.from(JSON.stringify(side === 'client' ? { manifest: { ...metadata, id: 'cleanup-owner', activation: 'eager', business: 'business.mjs' }, files }
        : { ...metadata, componentId: 'cleanup-owner', featureId: 'cleanup-owner', entry: 'business.mjs', files }))
      const release: ReleaseManifest = { componentId: 'cleanup-owner', version, hostApi: metadata.hostApi, artifact: 'http://127.0.0.1:1/not-downloaded', sha256: sha256(bytes), publisher: 'Ordinary Owner' }
      return { release, base64: bytes.toString('base64') }
    }
    const one = artifact('1.0.0', true), two = artifact('2.0.0', false)
    const script = join(root, 'interrupt.mjs')
    await writeFile(script, `
      import {writeFile} from 'node:fs/promises';
      import {Context} from ${JSON.stringify(import.meta.resolve('@deepseek-ai/cordis'))};
      import {setupTelemetry} from ${JSON.stringify(new URL('../../../../../observability/telemetry/src/telemetry.ts', import.meta.url).href)};
      import {createPluginIsolationObservation} from ${JSON.stringify(new URL('../../../../../observability/telemetry/src/adapters/plugin-isolation.ts', import.meta.url).href)};
      import {createClientInstallationServices} from ${JSON.stringify(new URL('../../../../client/plugins/src/installation-services.ts', import.meta.url).href)};
      import {BundleHost} from ${JSON.stringify(new URL('../../../../client/plugins/src/bundle-host.ts', import.meta.url).href)};
      import {ServerBundleHost} from ${JSON.stringify(new URL('../../../../service/business-host/src/host/host.ts', import.meta.url).href)};
      import {createServerInstallationServices} from ${JSON.stringify(new URL('../../../../../operations/applications/deployment/service/src/installation-services.ts', import.meta.url).href)};
      const context=new Context(); setupTelemetry({serviceName:'interrupted-cleanup',emit(){}}).provide(context);
      const host=${side === 'client' ? `new BundleHost(context,createClientInstallationServices(${JSON.stringify(join(root, 'artifacts'))},${JSON.stringify(join(root, 'inventory.json'))}),createPluginIsolationObservation,5000)` : `new ServerBundleHost(context,createServerInstallationServices(${JSON.stringify(join(root, 'service'))}),createPluginIsolationObservation)`};
      await host.restore();
      const one=${JSON.stringify(one)},two=${JSON.stringify(two)};
      ${side === 'client' ? "await host.applyRelease(one.release,'',undefined,'baseline',Buffer.from(one.base64,'base64'));" : "await host.apply(one.release,Buffer.from(one.base64,'base64'));"}
      const intent={id:'interrupted-cleanup',componentId:'cleanup-owner',action:'upgrade',version:'2.0.0',sha256:two.release.sha256,guard:{changeSetId:'cleanup-change',baseline:host.installation('cleanup-owner')}};
      await writeFile(${JSON.stringify(join(root, 'intent.json'))},JSON.stringify(intent));
      await host.executeOperation(intent,two.release,Buffer.from(two.base64,'base64'));
      throw new Error('cleanup did not interrupt the host');
    `)
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
    const exit = await new Promise<NodeJS.Signals | null>((resolve, reject) => { child.once('error', reject); child.once('exit', (_code, signal) => resolve(signal)) })
    checkpoint.equal(exit, 'SIGKILL', output)
    const host = side === 'client' ? native : service
    await host.restore()
    const intent = JSON.parse(await readFile(join(root, 'intent.json'), 'utf8')) as ComponentOperationIntent
    const result = await host.operation(intent.id)
    checkpoint.equal(result!.status, 'pending-confirmation')
    checkpoint.equal(result!.installation!.version, '2.0.0', 'inventory commit is known but cleanup completion is not')
    checkpoint.equal(host.installation('cleanup-owner')!.version, '2.0.0')
    const starts = await readFile(join(root, 'starts'), 'utf8')
    checkpoint.deepEqual(await host.executeOperation(intent, two.release, Buffer.from(two.base64, 'base64')), result)
    checkpoint.equal(await readFile(join(root, 'starts'), 'utf8'), starts, 'querying the interrupted operation cannot replay initialization')
    await checkpoint.rejects(host.executeOperation({ ...intent, id: 'restore-cleanup', action: 'restore', guard: { ...intent.guard!, restoreOf: intent.id } }), /awaiting confirmation/)
  } finally { await native.close(); await service.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
  })
})

for (const fail of [false, true]) flowTest(`native download keeps old calls available until switching (download failure: ${fail})`, { category: 'business' }, async flow => {
  const f = await fixture()
  const operation = flow.operation({
    name: 'plugin.component-operation', componentId: 'owner-operation', terminal: fail ? 'error' : 'ok',
    operationId: () => 'slow-download', read: () => f.records,
    checkpoints: { switched: { event: fail ? 'plugin.component-operation.rejected' : 'plugin.component-operation.committed', attributes: { action: 'upgrade' } } },
  })
  await operation.checkpoint('switched', async (checkpoint: Assertions) => {
  let send!: () => void
  let entered!: () => void
  const downloading = new Promise<void>(resolve => { entered = resolve })
  const two = f.artifact('2.0.0')
  const source = createServer((request, response) => {
    request.resume()
    send = () => { response.statusCode = fail ? 503 : 200; response.end(fail ? 'unavailable' : two.bytes) }
    entered()
  })
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve))
  let execution: Promise<ComponentOperationRecord> | undefined
  try {
    const host = await f.start()
    const one = f.artifact('1.0.0')
    await host.applyRelease(one.release, '', undefined, 'baseline', one.bytes)
    const baseline = host.installation('owner-operation')!
    const release = { ...two.release, artifact: `http://127.0.0.1:${(source.address() as { port: number }).port}/artifact` }
    execution = host.executeOperation(f.upgrade('slow-download', baseline, release), release)
    await downloading
    checkpoint.equal(host.operation('slow-download')!.status, 'pending-confirmation')
    checkpoint.deepEqual(await Promise.all(Array.from({ length: 5 }, () => host.call('owner-operation', {}))), Array(5).fill('1.0.0'))
    checkpoint.deepEqual(host.installation('owner-operation'), baseline)
    send()
    const result = await execution
    checkpoint.equal(result.status, fail ? 'failed' : 'completed')
    checkpoint.equal(await host.call('owner-operation', {}), fail ? '1.0.0' : '2.0.0')
    if (fail) checkpoint.deepEqual(host.installation('owner-operation'), baseline)
    const span = await waitForTraceOperation(() => f.records, { name: 'plugin.component-operation', componentId: 'owner-operation', status: fail ? 'error' : 'ok' })
    checkpoint.equal(span.operationId, 'slow-download')
  } finally {
    send?.()
    await execution
    await closeTestServer(source)
    await f.close()
  }
  })
})

flowTest('a missing receipt must not starve an independent client Change Set', { category: 'business' }, async flow => {
  const f = await fixture()
  const artifact = f.artifact('1.0.0')
  const missing = { id: 'missing.upgrade', componentId: 'missing-plugin', version: '1.0.0', action: 'upgrade', sha256: 'a'.repeat(64), guard: { changeSetId: 'change-missing', baseline: null } }
  const independent = { ...f.upgrade('independent.upgrade', null, artifact.release), guard: { changeSetId: 'change-independent', baseline: null } }
  let heartbeats = 0, downloads = 0, reports = 0
  const coreRecords: TelemetryRecord[] = []
  const operation = flow.operation({
    name: 'plugin.component-operation', componentId: 'owner-operation', terminal: 'ok',
    operationId: () => 'independent.upgrade', read: () => {
      const traceId = coreRecords.find(record => record.kind === 'span' && record.name === 'plugin.component-operation' && record.operationId === 'independent.upgrade')?.traceId
      return traceId ? coreRecords.filter(record => record.traceId === traceId) : coreRecords
    },
    checkpoints: { installed: { event: 'plugin.component-operation.committed', attributes: { action: 'upgrade', status: 'completed', installed: true, version: '1.0.0' } } },
  })
  await operation.checkpoint('installed', async (checkpoint: Assertions) => {
  const server = createServer(async (request, response) => {
    if (request.url === '/artifact.json') { downloads++; response.end(artifact.bytes); return }
    let contents = ''
    for await (const chunk of request) contents += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/otlp/v1/logs' || request.url === '/api/node/otlp/v1/traces') {
      response.end('{"partialSuccess":{}}')
    } else if (request.url === '/api/node/heartbeat') {
      heartbeats++
      response.end(JSON.stringify({ desired: [], operations: [], componentOperations: [{ operation: missing, queryOnly: true }, { operation: independent, release: artifact.release }] }))
    } else { if(request.url?.startsWith('/api/node/component-operations/')) reports++; response.end('{}') }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`
  artifact.release.artifact = origin + '/artifact.json'
  const core = await startCore({ credential: 'local', supervised: true, nodeId: 'node-one', nodeCredential: 'node-secret', controlUrl: origin, dataDir: join(f.root, 'core'), heartbeatMs: 20, recordTelemetry: record => { coreRecords.push(record) } })
  const daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir: join(f.root, 'core'), serverUrl: origin, nodeId: 'node-one', nodeCredential: 'node-secret', heartbeatMs: 20 })
  try {
    const deadline = Date.now() + 3000
    while (heartbeats < 5 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.ok(heartbeats >= 5)
    checkpoint.equal(downloads, 1, 'completed independent operation is not downloaded again')
    checkpoint.ok(reports > 0)
    checkpoint.ok(downloads > 0, 'the independent installation must be allowed despite another unknown outcome')
  } finally { await daemon.close({ preserveCore: true }); await core.close(); await closeTestServer(server); await f.close() }
  })
})
