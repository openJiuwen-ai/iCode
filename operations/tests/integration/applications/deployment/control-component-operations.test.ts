// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readDeploymentPageRecords } from '../../../support/applications/deployment/deployment-record-query.js'
import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { DeploymentOverview } from '../../../../applications/deployment/contracts/admin-deployment.js'
import type { ServerComponentState } from '../../../../applications/deployment/contracts/host-state.js'
import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { release } from '../../../support/applications/deployment/control-component-release.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'


async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000
  let last: T
  do { last = await read(); if (accept(last)) return last; await new Promise(resolve => setTimeout(resolve, 25)) } while (Date.now() < deadline)
  throw new Error(`deployment condition timed out: ${JSON.stringify(last!)}`)
}
async function fixture(flow: Flow) {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-coordinated-operation-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const dataFile = join(root, 'control.json')
  const serviceOptions = { dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions() }
  let service = await createBusinessHost(serviceOptions)
  let client = new RemoteBusinessHost(service.url, serviceOptions.token)
  const options = { dataFile, releaseDir: join(root, 'releases'), observationEnabled: true, baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options }
  const transport = () => new Proxy(client, { get(target, key) { const value = Reflect.get(target, key); return typeof value === 'function' ? (...args: unknown[]) => Reflect.apply(Reflect.get(target, key), target, args) : value } })
  let control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: transport() })
  const http = controlFlow(flow, () => control)
  let token = ''
  const post = (body: unknown, credential = token): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body) })
  token = await http.request('/api/admin/bootstrap', post({ username: 'owner', password: 'owner-password' }), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json(); assert.ok(value.accessToken); return value.accessToken as string })
  const preview = (version: string) => http.request('/api/deployments/preview', post({ targets: [{ componentId: 'sample-server', version }], nodeIds: [] }), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.ok(value.plan); return value })
  const start = (value: StoredDeploymentPreview, status = 200) => http.request(`/api/deployments/${value.id}/start`, post({}), { status }, async (assert: Assertions, response) => { const result = await response.json(); if (status === 200) assert.equal(result.id, value.id); else assert.ok(result.error); return result })
  const disk = async () => await readControlSnapshot(dataFile) as { deployments: StoredDeploymentExecution[]; users: Array<{ username: string }> }
  const settled = (id: string, phase = 'completed') => until(disk, value => value.deployments.find(item => item.plan.id === id)?.hosts.find(host => host.nodeId === 'server')?.phase === phase)
  const inspect = (check: (assert: Assertions, executions: StoredDeploymentExecution[]) => Promise<void> | void) => http.request('/api/deployments', { headers: { authorization: `Bearer ${token}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => { const value = await readDeploymentPageRecords(await response.json(), async id => { const record = await fetch(`${control.url}/api/deployments/${id}/record`, { headers: { authorization: `Bearer ${token}` } }); assert.equal(record.status, 200); return record.json() }); await check(assert, value.executions) })
  return { root, dataFile, http, post, preview, start, disk, settled, inspect, get token() { return token }, get client() { return client }, get control() { return control },
    async restart(serviceToo = false) { await control.close(); if (serviceToo) { await service.close(); service = await createBusinessHost(serviceOptions) }; client = new RemoteBusinessHost(service.url, serviceOptions.token); control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: transport() }) },
    async close() { await control.close(); await service.close(); await archive.close(); await rm(root, { recursive: true, force: true }) },
  }
}

flowTest('Control preserves a successful remote rollback when its result commit fails and confirms without re-execution', { category: 'business', timeout: 30_000 }, async flow => {
  const f = await fixture(flow)
  try {
    for (const version of ['1.0.0', '2.0.0']) { const value = await release(f.root, 'sample-server', version); await f.client.apply(value.manifest, value.bytes) }
    const rollback = await f.preview('1.0.0')
    const starts = await readFile(join(f.root, 'starts'), 'utf8')
    await mkdir(`${f.dataFile}.tmp`)
    await f.start(rollback, 500)
    await rm(`${f.dataFile}.tmp`, { recursive: true })
    await f.restart()
    await f.inspect(async (assert: Assertions, executions) => { assert.equal(executions.length, 0); assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts) })
    const execute = f.client.executeDeployment.bind(f.client)
    let executions = 0
    f.client.executeDeployment = async id => { executions++; const result = await execute(id); await mkdir(`${f.dataFile}.tmp`); return result }
    await f.start(rollback)
    await until(() => f.client.components(), value => value[0]?.version === '1.0.0')
    await until(async () => { try { await (await import('node:fs/promises')).stat(`${f.dataFile}.tmp`); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error } }, Boolean)
    const durable = await f.disk()
    await rm(`${f.dataFile}.tmp`, { recursive: true })
    const restoredStarts = await readFile(join(f.root, 'starts'), 'utf8')
    await f.restart()
    await f.settled(rollback.id)
    await f.start(rollback)
    await f.inspect(async (assert: Assertions, values) => {
      assert.equal(durable.deployments[0]!.hosts.find(host => host.nodeId === 'server')!.phase, 'switching')
      assert.equal(executions, 1); assert.equal(values[0]!.serverOperations[0]!.record!.result!.version, '1.0.0')
      assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), restoredStarts)
    })
    await release(f.root, 'sample-server', '3.0.0')
    const latest = await f.preview('3.0.0'); await f.start(latest); await f.settled(latest.id)
    const afterLatest = await readFile(join(f.root, 'starts'), 'utf8')
    await f.start(rollback)
    await f.restart(true)
    await f.inspect(async (assert: Assertions) => { assert.equal((await f.client.components())[0]!.version, '3.0.0'); assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), afterLatest + 'sample-server@3.0.0\n', 'Service restart activates its current selection once; Control must never replay the old downgrade') })
  } finally { await rm(`${f.dataFile}.tmp`, { recursive: true, force: true }); await f.close() }
})

flowTest('Control freezes a server rollback identity and executes it as rollback rather than a catalog downgrade', { category: 'business', timeout: 30_000 }, async flow => {
  const f = await fixture(flow)
  try {
    const first = await release(f.root, 'sample-server', '1.0.0'); await f.client.apply(first.manifest, first.bytes)
    const second = await release(f.root, 'sample-server', '2.0.0'); await f.client.apply(second.manifest, second.bytes)
    const current = await f.http.request('/api/server-overview?view=current', { headers: { authorization: `Bearer ${f.token}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { components: ServerComponentState[] }
      const component = value.components.find(item => item.id === 'sample-server')!
      assert.equal(component.version, '2.0.0')
      assert.equal(component.previousVersion, '1.0.0')
      assert.equal(component.previousSha256, first.manifest.sha256)
      return component
    })
    const selection = { scope: 'server' as const, nodeIds: [], action: 'rollback' as const, previousSha256: current.previousSha256!,
      targets: [{ componentId: 'sample-server', version: current.previousVersion! }] }
    const rollback = await f.http.request('/api/deployments/preview', f.post(selection), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => {
      const value = await response.json() as StoredDeploymentPreview
      assert.equal(value.plan?.action, 'rollback')
      assert.equal(value.selection.action, 'rollback')
      assert.equal(value.selection.previousSha256, first.manifest.sha256)
      assert.deepEqual(value.plan?.hosts.find(host => host.nodeId === 'server')?.components.filter(item => item.change)
        .map(item => [item.release.componentId, item.baseline?.version, item.release.version]), [['sample-server', '2.0.0', '1.0.0']])
      return value
    })
    await f.start(rollback)
    await f.settled(rollback.plan!.id, 'rolled-back')
    await f.inspect(async (assert: Assertions, values) => {
      assert.equal(values.find(item => item.plan.id === rollback.plan!.id)?.hosts.find(host => host.nodeId === 'server')?.phase, 'rolled-back')
      assert.equal((await f.client.components()).find(item => item.id === 'sample-server')?.version, '1.0.0')
    })
    await f.http.request('/api/deployments/overview?page=1', { headers: { authorization: `Bearer ${f.token}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as DeploymentOverview
      assert.equal(value.recent?.action, 'rollback')
      assert.equal(value.recent?.outcome, 'rolled-back')
    })
    await f.http.request('/api/deployments/preview', f.post(selection), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /rollback.*previous|previous.*rollback/i)
    })
  } finally { await f.close() }
})

flowTest('Control blocks a rollback when the catalog no longer carries the previous archive', { category: 'business', timeout: 30_000 }, async flow => {
  const f = await fixture(flow)
  try {
    const first = await release(f.root, 'sample-server', '1.0.0'); await f.client.apply(first.manifest, first.bytes)
    const second = await release(f.root, 'sample-server', '2.0.0'); await f.client.apply(second.manifest, second.bytes)
    const current = (await f.client.components()).find(item => item.id === 'sample-server')!
    await rm(join(f.root, 'releases', 'sample-server', '1.0.0'), { recursive: true, force: true })
    await f.http.request('/api/deployments/preview', f.post({ scope: 'server', nodeIds: [], action: 'rollback', previousSha256: current.previousSha256,
      targets: [{ componentId: 'sample-server', version: current.previousVersion }] }), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /missing from the catalog/)
    })
  } finally { await f.close() }
})

flowTest('Control releases the Store while Service applies and preserves an unknown result without retrying it', { category: 'business', timeout: 30_000 }, async flow => {
  const f = await fixture(flow)
  let entered!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), waiting = new Promise<void>(resolve => { resume = resolve })
  try {
    await release(f.root, 'sample-server', '1.0.0')
    const plan = await f.preview('1.0.0')
    const execute = f.client.executeDeployment.bind(f.client)
    let executions = 0
    f.client.executeDeployment = async id => { executions++; entered(); await waiting; await execute(id); throw new Error('connection lost after Service committed') }
    const authorizing = f.start(plan)
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('Service execution did not start')), 5_000))])
    await f.http.request('/api/admin/users', f.post({ username: 'during-service-wait', password: 'user-password' }), { status: 201 }, async (assert: Assertions, response) => { assert.ok((await response.json()).id) })
    await f.inspect((assert: Assertions, values) => { assert.equal(values[0]!.hosts.find(host => host.nodeId === 'server')!.phase, 'switching'); assert.equal(executions, 1) })
    resume(); await authorizing
    await f.settled(plan.id)
    await f.start(plan)
    await f.inspect(async (assert: Assertions) => { assert.equal(executions, 1); assert.equal((await f.disk()).users.some(user => user.username === 'during-service-wait'), true) })
    await release(f.root, 'sample-server', '2.0.0')
    const unknown = await f.preview('2.0.0')
    f.client.executeDeployment = async () => { executions++; throw new Error('connection lost before an execution receipt') }
    await f.start(unknown)
    await until(f.disk, value => Boolean(value.deployments.find(item => item.plan.id === unknown.id)?.error))
    await f.start(unknown)
    const query = f.client.deployment.bind(f.client)
    let queries = 0
    f.client.deployment = async id => { queries++; return query(id) }
    await until(async () => queries, value => value >= 2)
    await f.inspect(async (assert: Assertions, values) => { assert.equal(executions, 2); assert.equal(values.find(item => item.plan.id === unknown.id)!.hosts.find(host => host.nodeId === 'server')!.phase, 'switching'); assert.equal((await f.client.components())[0]!.version, '1.0.0') })
    await f.restart()
    let repeated = 0
    f.client.executeDeployment = async () => { repeated++; throw new Error('must query the prior unknown attempt') }
    const restartedQuery = f.client.deployment.bind(f.client); let restartedQueries = 0
    f.client.deployment = async id => { restartedQueries++; return restartedQuery(id) }
    await until(async () => restartedQueries, value => value >= 2)
    await f.inspect((assert: Assertions, values) => { assert.equal(repeated, 0); assert.equal(values.find(item => item.plan.id === unknown.id)!.hosts.find(host => host.nodeId === 'server')!.phase, 'switching') })
  } finally { resume(); await f.close() }
})

flowTest('Control artifact planning releases the Store and rejects changed targets before Service execution', { category: 'business', timeout: 20_000 }, async (flow, t) => {
  const f = await fixture(flow)
  const fs = await import('node:fs/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  let mockedRead: ReturnType<typeof t.mock.method> | undefined
  let resumeArtifact: (() => void) | undefined
  let resume!: () => void, entered!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  try {
    const first = await release(f.root, 'sample-client', '1.0.0', 'client')
    const second = await release(f.root, 'sample-client', '2.0.0', 'client')
    const serverRelease = await release(f.root, 'sample-server', '2.0.0')
    const node = await f.http.request('/api/nodes/register', f.post({ hostname: 'canary', platform: 'linux' }), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json(); assert.ok(value.credential); return value })
    const heartbeat = (value: typeof first) => f.http.request('/api/node/heartbeat', f.post({ nodeId: node.nodeId, hostname: 'canary', platform: 'linux', components: [{ id: 'sample-client', type: 'feature', version: value.manifest.version, health: 'healthy', installation: { version: value.manifest.version, digest: value.manifest.sha256, artifactSha256: value.manifest.sha256, enabled: true } }] }, node.credential), { status: 200 }, async (assert: Assertions, response) => { assert.ok(await response.json()) })
    await heartbeat(first)
    const execute = t.mock.method(f.client, 'executeDeployment')
    const components = f.client.components.bind(f.client)
    let block = true
    f.client.components = async () => { const result = await components(); if (block) { block = false; entered(); await waiting }; return result }
    const creating = f.http.request('/api/deployments/preview', f.post({ targets: [{ componentId: 'sample-client', version: '2.0.0' }, { componentId: 'sample-server', version: '2.0.0' }], nodeIds: [node.nodeId] }), { status: 409 }, async (assert: Assertions, response) => { assert.match((await response.json()).error, /installations changed during preview/) })
    await started
    await f.http.request('/api/admin/users', f.post({ username: 'during-preview', password: 'user-password' }), { status: 201 }, async (assert: Assertions, response) => { assert.ok((await response.json()).id) })
    await heartbeat(second)
    resume(); await creating
    await f.inspect((assert: Assertions, values) => { assert.equal(values.length, 0); assert.equal(execute.mock.callCount(), 0) })
    const stale = await f.http.request('/api/deployments/preview', f.post({ targets: [first.manifest, serverRelease.manifest], nodeIds: [node.nodeId] }), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.equal(value.plan!.hosts.length, 2); return value })
    let artifactEntered!: () => void
    const artifactStarted = new Promise<void>(resolve => { artifactEntered = resolve })
    const artifactWaiting = new Promise<void>(resolve => { resumeArtifact = resolve })
    const originalRead = fs.default.readFile
    mockedRead = t.mock.method(fs.default, 'readFile', async (...args: any[]) => {
      if (String(args[0]) === join(f.root, 'archive', serverRelease.manifest.sha256)) { artifactEntered(); await artifactWaiting }
      return Reflect.apply(originalRead, fs.default, args)
    })
    syncBuiltinESMExports()
    const preparing = f.start(stale)
    await artifactStarted
    await f.http.request('/api/admin/users', f.post({ username: 'during-artifact-read', password: 'user-password' }), { status: 201 }, async (assert: Assertions, response) => { assert.ok((await response.json()).id) })
    const updating = heartbeat(first)
    await until(async () => JSON.parse(await readFile(`${f.dataFile}.nodes.json`, 'utf8')).find((value: { id: string }) => value.id === node.nodeId).components[0].version as string, value => value === '1.0.0')
    resumeArtifact!(); await updating; await preparing
    await f.settled(stale.id, 'failed')
    await f.inspect((assert: Assertions, values) => { assert.equal(execute.mock.callCount(), 0); assert.match(values[0]!.hosts.find(host => host.nodeId === 'server')!.error!, /baseline changed/) })
    mockedRead.mock.restore(); syncBuiltinESMExports()
    const retry = await f.preview('2.0.0')
    await f.start(retry); await f.settled(retry.id)
    await f.inspect((assert: Assertions, values) => { assert.equal(execute.mock.callCount(), 1); assert.equal(values.find(item => item.plan.id === retry.id)!.hosts.find(host => host.nodeId === 'server')!.phase, 'completed') })

  } finally { resume(); resumeArtifact?.(); mockedRead?.mock.restore(); syncBuiltinESMExports(); await f.close() }
})
