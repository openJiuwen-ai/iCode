// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { release } from '../../../support/applications/deployment/control-component-release.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { publishHostCombination } from '../../../support/applications/deployment/host-release-combination.js'
import { writeCommittedCatalogFixture } from '../../../../../engineering/tests/support/release/committed-catalog.js'

import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'

flowTest('server all-latest freezes exact targets, survives restart and preserves an independent success after a later candidate fails', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { createControl: createTeamsServer })
  try {
    for (const id of ['alpha-server', 'beta-server']) await f.publish(id, '1.0.0', 'server')
    await f.complete((await f.change([['alpha-server', '1.0.0'], ['beta-server', '1.0.0']], false)).id)
    for (const id of ['alpha-server', 'beta-server']) await f.publish(id, '2.0.0', 'server')
    const preview = () => f.post<StoredDeploymentPreview>('/api/deployments/preview', { nodeIds: [], targets: [], allLatest: true, scope: 'server' }, f.session.accessToken)
    const plan = await preview(); await f.start(plan); await f.start(plan)
    const finished = await f.complete(plan.id)
    await f.restartControl()
    await f.inspect(async (assert: Assertions, value) => {
      assert.deepEqual(value.executions.find(item => item.plan.id === plan.id), finished)
      assert.deepEqual(plan.plan!.hosts.find(host => host.role === 'server')!.components.map(item => [item.release.componentId, item.baseline!.version, item.release.version]), [['alpha-server', '1.0.0', '2.0.0'], ['beta-server', '1.0.0', '2.0.0']])
      assert.deepEqual((await f.remote.components()).map(item => `${item.id}@${item.version}`).sort(), ['alpha-server@2.0.0', 'beta-server@2.0.0'])
      const noUpdate = await preview()
      assert.equal(noUpdate.plan!.hosts.flatMap(host => host.components.filter(item => item.change)).length, 0)
      const starts = await readFile(join(f.root, 'starts'), 'utf8')
      for (const id of ['alpha-server', 'beta-server']) assert.equal(starts.split(`${id}@2.0.0`).length - 1, 1)
    })
    await f.publish('alpha-server', '3.0.0', 'server')
    await f.publish('beta-server', '3.0.0', 'server', { fail: true })
    const failed = await preview(); await f.start(failed)
    const result = await f.waitFor(failed.id, item => ['rolled-back', 'failed'].includes(item.hosts.find(host => host.nodeId === 'server')!.phase))
    await f.inspect(async (assert: Assertions) => {
      assert.equal(result.hosts.find(host => host.nodeId === 'server')!.phase, 'rolled-back')
      assert.deepEqual((await f.remote.components()).map(item => `${item.id}@${item.version}`).sort(), ['alpha-server@3.0.0', 'beta-server@2.0.0'])
      assert.equal(result.serverOperations.find(item => item.intent.componentId === 'alpha-server' && item.intent.action === 'upgrade')!.record!.status, 'completed')
      assert.equal(result.serverOperations.find(item => item.intent.componentId === 'beta-server' && item.intent.action === 'upgrade')!.record!.status, 'failed')
    })
    await f.publish('alpha-server', '4.0.0', 'server')
    await f.publish('beta-server', '4.0.0', 'server', { dependencies: [{ componentId: 'alpha-server', range: '>=1.0.0 <2.0.0-0' }] })
    await f.http.request('/api/deployments/preview', f.init({ nodeIds: [], targets: [], allLatest: true, scope: 'server' }), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /requires alpha-server/)
      assert.deepEqual((await f.remote.components()).map(item => item.version), ['3.0.0', '2.0.0'])
    })
  } finally { await f.close() }
})

flowTest('a coordinated server operation retains frozen identities when an unrelated rejected request restores the Store', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { createControl: createTeamsServer })
  try {
    const names = ['alpha-server', 'beta-server', 'gamma-server']
    for (const id of names) await f.publish(id, '1.0.0', 'server')
    await f.complete((await f.change(names.map(id => [id, '1.0.0']), false)).id)
    for (const id of names) await f.publish(id, '2.0.0', 'server')
    let rejected = 0
    const reject = async () => { const response = await fetch(f.control.url + '/api/deployments'); if (response.status !== 401) throw new Error('expected unrelated request rejection'); await response.arrayBuffer(); rejected++ }
    const prepare = f.remote.prepareDeployment.bind(f.remote), execute = f.remote.executeDeployment.bind(f.remote)
    f.remote.prepareDeployment = async request => { await reject(); return prepare(request) }
    f.remote.executeDeployment = async id => { const result = await execute(id); await reject(); return result }
    const plan = await f.change(names.map(id => [id, '2.0.0']), false)
    const finished = await f.complete(plan.id)
    await f.inspect(async (assert: Assertions) => {
      assert.equal(rejected, 2)
      assert.equal(new Set(finished.serverOperations.map(item => item.intent.id)).size, 3)
      assert.ok(finished.serverOperations.every(item => item.record!.status === 'completed'))
      assert.deepEqual((await f.remote.components()).map(item => `${item.id}@${item.version}`).sort(), names.map(id => `${id}@2.0.0`))
      assert.deepEqual((await readFile(join(f.root, 'starts'), 'utf8')).trim().split('\n').sort(), names.flatMap(id => [`${id}@1.0.0`, `${id}@2.0.0`]).sort())
    })
    await f.restartControl()
    await f.inspect((assert: Assertions, value) => assert.deepEqual(value.executions.find(item => item.plan.id === plan.id), finished))
  } finally { await f.close() }
})

flowTest('server all-latest prepares a Control Host and holds Service admission until actual Control restart confirms it', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-batch-'))
  const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
  const target = await publishHostCombination(root, '2.1.0-test.1', { control: '2.1.0-test.1', business: '2.0.0' }, initial.combination)
  const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
  const service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions(),
    releaseIdentity: { version: initial.releases.business.version, sha256: initial.releases.business.sha256 } })
  const businessRuntime = new RemoteBusinessHost(service.url, 'management')
  const original = await release(root, 'sample-server', '1.0.0'); await businessRuntime.apply(original.manifest, original.bytes)
  const update = await release(root, 'sample-server', '2.0.0'); await writeFile(join(root, 'sha256', update.manifest.sha256), update.bytes)
  await writeCommittedCatalogFixture(join(root, 'releases'), '1.0.0', ['sample-server']); await writeCommittedCatalogFixture(join(root, 'releases'), '2.0.0', ['sample-server'])
  const keys = ['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'] as const
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  Object.assign(process.env, { ICODE_COMPONENT_VERSION: '2.0.0', ICODE_COMPONENT_SHA256: initial.releases.control.sha256 })
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), hostToken: 'host-token', deploymentPrepareTimeoutMs: 0, businessRuntime, ...archive.options }
  let control = await createTeamsServer(options)
  const http = controlFlow(flow, () => control)
  const call = async <T>(path: string, token: string, body?: unknown): Promise<T> => {
    const response = await fetch(control.url + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-icode-host-updater-contract': '4' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
    return response.json() as Promise<T>
  }
  const wait = async <T>(read: () => Promise<T>, predicate: (value: T) => boolean) => { const deadline = Date.now() + 10000; for (;;) { const value = await read(); if (predicate(value)) return value; if (Date.now() > deadline) throw new Error(JSON.stringify(value)); await new Promise(resolve => setTimeout(resolve, 20)) } }
  try {
    const session = await call<Session>('/api/admin/bootstrap', '', { username: 'owner', password: 'owner-password' })
    await call('/api/host/deployment', 'host-token')
    const plan = await call<StoredDeploymentPreview>('/api/deployments/preview', session.accessToken, { nodeIds: [], targets: [], allLatest: true, scope: 'server' })
    await call(`/api/deployments/${plan.id}/start`, session.accessToken, {})
    const prepared = await wait(() => call<HostDeploymentState | null>('/api/host/deployment', 'host-token'), item => !!item)
    const receipt = (status: string) => ({ id: prepared!.id, planId: prepared!.coordinated!.planId, preparationId: prepared!.coordinated!.preparationId, status,
      components: prepared!.components.map(item => ({ componentId: item.componentId, version: item.to.version, sha256: item.to.sha256 })) })
    await call('/api/host/deployment', 'host-token', receipt('ready'))
    const desired = await wait(() => call<HostDeploymentState | null>('/api/host/deployment', 'host-token'), item => item?.coordinated?.action === 'execute')
    await call('/api/host/deployment', 'host-token', receipt('applying')); await call('/api/host/deployment', 'host-token', receipt('completed'))
    await http.request(`/api/deployments/${plan.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
      assert.deepEqual(desired!.components.map(item => [item.componentId, item.from.version, item.to.version]), [['control-host', '2.0.0', '2.1.0-test.1']])
      assert.equal(execution.hosts.find(host => host.nodeId === 'server')!.phase, 'switching')
      assert.equal((await businessRuntime.components()).find(item => item.id === 'sample-server')!.version, '2.0.0')
      const blocked = await fetch(service.url + '/components/sample-server/call', { method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: '{}' })
      assert.equal(blocked.status, 503); await blocked.arrayBuffer()
    })
    await control.close()
    process.env.ICODE_COMPONENT_VERSION = target.releases.control.version; process.env.ICODE_COMPONENT_SHA256 = target.releases.control.sha256
    control = await createTeamsServer({ ...options, businessRuntime: new RemoteBusinessHost(service.url, 'management') })
    await wait(() => call<{ executions: StoredDeploymentExecution[] }>('/api/deployments', session.accessToken), value => value.executions.find(item => item.plan.id === plan.id)!.hosts.every(host => host.phase === 'completed'))
    await http.request(`/api/deployments/${plan.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const result = (await response.json() as { execution: StoredDeploymentExecution }).execution
      assert.equal(result.hosts.find(host => host.nodeId === 'server')!.phase, 'completed')
      assert.deepEqual(result.plan, plan.plan)
      const ready = await fetch(service.url + '/components/sample-server/call', { method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: '{}' })
      assert.equal(ready.status, 200); assert.equal(await ready.json(), '2.0.0')
      assert.equal((await readFile(join(root, 'starts'), 'utf8')).split('sample-server@2.0.0').length - 1, 1)
    })
  } finally { await control.close(); await service.close(); await archive.close(); for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; await rm(root, { recursive: true, force: true }) }
})

for (const localBuild of ['unpublished', 'different-bytes'] as const) flowTest(`Control handles ${localBuild} plugin history while an independent Service upgrade completes`, { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { createControl: createTeamsServer })
  try {
    const local = await f.publish('local-server', '1.0.0', 'server')
    await f.publish('ordinary-server', '1.0.0', 'server')
    await f.complete((await f.change([['local-server', '1.0.0'], ['ordinary-server', '1.0.0']], false)).id)
    const localDirectory = join(f.root, 'releases', 'local-server', '1.0.0')
    if (localBuild === 'unpublished') await rm(localDirectory, { recursive: true })
    else {
      const bytes = Buffer.concat([await readFile(join(localDirectory, 'artifact.json')), Buffer.from('\n')])
      await writeFile(join(localDirectory, 'artifact.json'), bytes)
      await writeFile(join(localDirectory, 'manifest.json'), JSON.stringify({ ...local, sha256: (await import('../../../../../engineering/release/src/releases.js')).sha256(bytes) }))
    }
    const nextLocal = await f.publish('local-server', '2.0.0', 'server')
    await f.publish('ordinary-server', '2.0.0', 'server')
    await f.http.request('/api/deployments/isolation', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 200, event: 'control.deployment.isolation.read' }, async (assert: Assertions, response) => {
      const isolated = await response.json() as Array<{ componentId: string; reason: string }>
      assert.equal(isolated.length, 1)
      assert.equal(isolated[0]!.componentId, 'local-server')
      assert.match(isolated[0]!.reason, localBuild === 'unpublished' ? /未发布版本/ : /制品不一致/)
    })
    await f.http.request('/api/server-overview?view=current', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const overview = await response.json() as { components: Array<{ id: string }> }
      assert.ok(overview.components.some(item => item.id === 'local-server'))
      assert.ok(overview.components.some(item => item.id === 'ordinary-server'))
    })
    await f.http.request('/api/deployments/preview', f.init({ targets: [{ componentId: 'local-server', version: '2.0.0' }], scope: 'server', nodeIds: [] }), { status: 201 }, async (assert: Assertions, response) => {
      const blocked = await response.json() as StoredDeploymentPreview
      if (localBuild === 'unpublished') {
        assert.deepEqual(blocked.blockingReasons ?? [], [])
        assert.equal(blocked.plan!.hosts.find(host => host.nodeId === 'server')!.components.find(item => item.release.componentId === 'local-server')!.baseline!.artifactSha256, local.sha256)
      } else {
        assert.equal(blocked.plan, undefined)
        assert.deepEqual(blocked.impact?.server.blocked.map(item => item.componentId), ['local-server'])
        await assert.rejects(() => f.start(blocked), /所选目标无法形成可执行计划/)
      }
    })
    const plan = await f.post<StoredDeploymentPreview>('/api/deployments/preview', { targets: [], nodeIds: [], scope: 'server', allLatest: true }, f.session.accessToken)
    await f.start(plan); await f.complete(plan.id)
    await f.inspect(async (assert: Assertions, snapshot) => {
      const server = plan.plan!.hosts.find(host => host.nodeId === 'server')!
      assert.deepEqual(server.components.filter(item => item.change).map(item => item.release.componentId), localBuild === 'unpublished' ? ['local-server', 'ordinary-server'] : ['ordinary-server'])
      assert.equal(server.isolated?.some(item => item.componentId === 'local-server') ?? false, localBuild === 'different-bytes')
      const installed = await f.remote.components()
      assert.equal(installed.find(item => item.id === 'ordinary-server')!.version, '2.0.0')
      assert.equal(installed.find(item => item.id === 'local-server')!.installation!.artifactSha256, localBuild === 'unpublished' ? nextLocal.sha256 : local.sha256)
      assert.deepEqual(snapshot.previews.find(item => item.id === plan.id)!.isolated, plan.isolated)
    })
    await f.restartControl()
    await f.inspect((assert: Assertions, snapshot) => assert.deepEqual(snapshot.previews.find(item => item.id === plan.id)!.isolated, plan.isolated))
  } finally { await f.close() }
})

flowTest('Control keeps corrupt release metadata as a catalog error instead of hiding it as an isolated plugin', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { createControl: createTeamsServer })
  try {
    await f.publish('ordinary-server', '1.0.0', 'server')
    await writeFile(join(f.root, 'releases', 'ordinary-server', '1.0.0', 'manifest.json'), '{broken')
    await f.http.request('/api/deployments/isolation', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 400 }, async (assert: Assertions, response) => {
      assert.ok((await response.json() as { error: string }).error)
    })
    await f.inspect((assert: Assertions, snapshot) => {
      assert.equal(snapshot.executions.length, 0)
      assert.equal(snapshot.previews.length, 0)
    })
  } finally { await f.close() }
})

flowTest('a catalog-missing client stays unchanged while its compatible Service provider upgrades', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { createControl: createTeamsServer })
  try {
    await f.publish('provider', '1.0.0', 'server')
    await f.publish('ordinary', '1.0.0', 'server')
    const local = await f.publish('local-client', '1.0.0', 'client', { dependencies: [{ componentId: 'provider', range: '>=1.0.0 <3.0.0-0', host: 'service' }] })
    const mixedBaseline = await f.change([['provider', '1.0.0'], ['ordinary', '1.0.0']], false)
    await f.complete(mixedBaseline.id)
    await f.installClientBaseline([local])
    await rm(join(f.root, 'releases', 'local-client', '1.0.0'), { recursive: true })
    await f.publish('provider', '2.0.0', 'server')
    await f.publish('ordinary', '2.0.0', 'server')
    const preview = await f.post<StoredDeploymentPreview>('/api/deployments/preview', { nodeIds: [], targets: [], allLatest: true, scope: 'server' }, f.session.accessToken)
    await f.start(preview); await f.complete(preview.id)
    await f.inspect(async (assert: Assertions) => {
      const installed = await f.remote.components()
      const clients = await f.clientComponents()
      assert.equal(installed.find(item => item.id === 'provider')!.version, '2.0.0')
      assert.equal(installed.find(item => item.id === 'ordinary')!.version, '2.0.0')
      assert.equal(clients.find(item => item.id === 'local-client')!.version, '1.0.0')
      assert.equal(clients.find(item => item.id === 'local-client')!.installation!.artifactSha256, local.sha256)
    })
    const noUpdate = await f.post<StoredDeploymentPreview>('/api/deployments/preview', { nodeIds: [], targets: [], allLatest: true, scope: 'server' }, f.session.accessToken)
    await f.start(noUpdate)
    const unchanged = await f.complete(noUpdate.id)
    await f.inspect(async (assert: Assertions) => {
      assert.equal(unchanged.hosts.find(host => host.nodeId === 'server')!.phase, 'completed')
      assert.deepEqual(unchanged.serverOperations, [])
      assert.equal((await f.clientComponents()).find(item => item.id === 'local-client')!.installation!.artifactSha256, local.sha256)
    })
  } finally { await f.close() }
})
