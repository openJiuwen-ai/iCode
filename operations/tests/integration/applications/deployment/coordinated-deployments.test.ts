// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readDeploymentPageRecords } from '../../../support/applications/deployment/deployment-record-query.js'
import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { createTeamsServer, type TeamsServerOptions } from '../../../../../console/src/server.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { deploymentReleaseSnapshotId } from '../../../../applications/deployment/src/delivery/deployment-history.js'
import { deploymentExecutionSummary } from '../../../../applications/deployment/src/delivery/deployment-query.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../../devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import type { DeploymentInstruction, HostPlanReceipt } from '../../../../applications/deployment/contracts/deployment-plan.js'

import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../../../console/src/service-client.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'

async function fixture(flow: Flow, business?: TeamsServerOptions['businessRuntime']) {
  const root = await mkdtemp(join(tmpdir(), 'coordinated-deployment-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const options: TeamsServerOptions = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options, ...(business ? { businessRuntime: business } : {}) }
  let control = await createTeamsServer(options)
  const http = controlFlow(flow, () => control)
  const post = (body: unknown, credential: string) => ({ method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const session = await http.request('/api/admin/bootstrap', post({ username: 'owner', password: 'owner-password' }, ''), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as Session; assert.ok(value.accessToken); return value })
  const node = await http.request('/api/nodes/register', post({ hostname: 'protocol-client', platform: 'linux' }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as NodeRegistration; assert.ok(value.credential); return value })
  async function publish(componentId: string, version: string, server = false, dependencies: ReleaseManifest['dependencies'] = [], fail = false) {
    const code = `export const version = ${JSON.stringify(version)}; export default ctx => { ctx.provide(${JSON.stringify(componentId)}, { version, health() { ${fail ? "throw new Error('candidate health failed')" : ''} }, async call() { return ${JSON.stringify(version)} } }) }`
    const bytes = server ? Buffer.from(JSON.stringify({ componentId, version, hostApi: 'server-v1', featureId: 'coordination', entry: 'business.mjs', contract: 'contract.json', dependencies,
      pluginScope: { layer: 'business', id: 'coordination' }, files: { 'business.mjs': code, 'contract.json': '{}' } })) : Buffer.from(`${componentId}@${version}`)
    const release: ReleaseManifest = { componentId, version, hostApi: server ? 'server-v1' : '5', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', dependencies }
    const directory = join(options.releaseDir!, componentId, version)
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes); await writeFile(join(directory, 'manifest.json'), JSON.stringify(release))
    return { release, bytes }
  }
  const installed = (release: ReleaseManifest): ComponentState => ({ id: release.componentId, type: 'feature', version: release.version, health: 'healthy',
    installation: { version: release.version, digest: sha256(Buffer.from(`native:${release.sha256}`)), artifactSha256: release.sha256, enabled: true } })
  async function heartbeat(components: ComponentState[], receipts: HostPlanReceipt[] = [], inspect?: (assert: Assertions, value: HeartbeatResponse) => void | Promise<void>) {
    return http.request('/api/node/heartbeat', post({ nodeId: node.nodeId, hostname: 'protocol-client', platform: 'linux', components, deploymentReceipts: receipts }, node.credential), { status: 200, event: 'control.heartbeat.persisted' }, async (assert: Assertions, response) => {
      const value = await response.json() as HeartbeatResponse
      assert.deepEqual(value.desired, [])
      await inspect?.(assert, value)
      return value
    })
  }
  async function preview(targets: Array<{ componentId: string; version: string }>) {
    return http.request('/api/deployments/preview', post({ targets, nodeIds: [node.nodeId] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.match(value.id, /^[a-f0-9]{64}$/); return value })
  }
  async function start(preview: StoredDeploymentPreview, mode: boolean | 'independent' | 'coordinated' | 'manual' = false) {
    const body = mode === true ? { manual: true } : typeof mode === 'string' ? { policy: mode } : {}
    return http.request(`/api/deployments/${preview.id}/start`, post(body, session.accessToken), { status: 200, event: 'control.deployment.started' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.equal(value.id, preview.id); assert.ok(value.authorizedAt); return value })
  }
  async function switchPlan(preview: StoredDeploymentPreview) {
    return http.request(`/api/deployments/${preview.id}/switch`, post({}, session.accessToken), { status: 200, event: 'control.deployment.switch-authorized' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.equal(value.id, preview.id); return value })
  }
  async function inspect(check: (assert: Assertions, value: { previews: StoredDeploymentPreview[]; executions: StoredDeploymentExecution[] }) => void | Promise<void>) {
    return http.request('/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => { const value = await readDeploymentPageRecords(await response.json(), async id => { const record = await fetch(`${control.url}/api/deployments/${id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }); assert.equal(record.status, 200); return record.json() }); await check(assert, value); return value })
  }
  return { root, get control() { return control }, http, post, node, session, publish, installed, heartbeat, preview, start, switchPlan, inspect,
    async restart() { await control.close(); control = await createTeamsServer(options) },
    async close() { await control.close(); await archive.close(); await rm(root, { recursive: true, force: true }) },
  }
}
function receipt(instruction: DeploymentInstruction, phase: HostPlanReceipt['phase'], components: ComponentState[]): HostPlanReceipt {
  return { planId: instruction.planId, nodeId: instruction.host.nodeId, preparationId: instruction.preparationId, phase, confirmed: true,
    installations: Object.fromEntries(hostTransactionComponents(instruction.host).map(item => [item.release.componentId, components.find(component => component.id === item.release.componentId)?.installation ?? null])) }
}

flowTest('deployment overview and device detail require admin and keep frozen components behind a per-device query', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const current = (await f.publish('query-client', '1.0.0')).release
    const next = (await f.publish('query-client', '2.0.0')).release
    await f.heartbeat([f.installed(current)])
    const request = await f.preview([{ componentId: next.componentId, version: next.version }])
    await f.start(request)
    await f.inspect((assert: Assertions, value) => assert.equal(value.executions.find(item => item.plan.id === request.id)?.switchPolicy, 'independent'))
    await f.http.request('/api/deployments/overview', {}, { status: 401 }, async (assert: Assertions, response) => { assert.equal(response.status, 401) })
    await f.http.request('/api/deployments/overview?page=0', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 400 }, async (assert: Assertions, response) => { assert.equal(response.status, 400) })
    await f.http.request(`/api/deployments/${request.id}/warnings?key=bad`, { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 400 }, async (assert: Assertions, response) => { assert.equal(response.status, 400) })
    await f.http.request('/api/deployments/overview?page=1', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { active: Array<{ id: string; server: { phase: string }; clients: { total: number } }> }
      assert.equal(value.active[0]?.id, request.id)
      assert.equal(value.active[0]?.clients.total, 1)
      assert.equal(JSON.stringify(value).includes('preparationId'), false)
    })
    await f.http.request(`/api/deployments/${request.id}/detail?status=attention`, { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { devices: { total: number; items: Array<{ nodeId: string }> } }
      assert.equal(value.devices.total, 1)
      assert.equal(value.devices.items[0]?.nodeId, f.node.nodeId)
      assert.equal(JSON.stringify(value).includes('components'), false)
    })
    await f.http.request(`/api/deployments/${request.id}/detail?nodeId=${f.node.nodeId}`, { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { device: { components: Array<{ componentId: string; from: string; to: string }> } }
      assert.deepEqual(value.device.components, [{ componentId: 'query-client', from: '1.0.0', to: '2.0.0' }])
    })
  } finally { await f.close() }
})

flowTest('deployment start API rejects new coordinated work and keeps independent idempotent authorization', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const current = (await f.publish('policy-client', '1.0.0')).release
    const next = (await f.publish('policy-client', '2.0.0')).release
    await f.heartbeat([f.installed(current)])
    const preview = await f.preview([{ componentId: next.componentId, version: next.version }])
    await f.http.request(`/api/deployments/${preview.id}/start`, f.post({ policy: 'coordinated' }, f.session.accessToken),
      { status: 400 }, async (assert: Assertions, response) => assert.match((await response.json() as { error: string }).error, /invalid deployment action/))
    await f.start(preview, 'independent')
    await f.inspect((assert: Assertions, value) => assert.equal(value.executions.find(item => item.plan.id === preview.id)?.switchPolicy, 'independent'))
    await f.http.request(`/api/deployments/${preview.id}/start`, f.post({}, f.session.accessToken), { status: 200 }, async (assert: Assertions, response) => {
      assert.equal((await response.json() as StoredDeploymentPreview).id, preview.id)
    })
    await f.inspect((assert: Assertions, value) => assert.equal(value.executions.find(item => item.plan.id === preview.id)?.switchPolicy, 'independent', 'an unspecified idempotent retry retains frozen policy'))
    await f.http.request(`/api/deployments/${preview.id}/start`, f.post({ manual: true, policy: 'coordinated' }, f.session.accessToken),
      { status: 400 }, async (assert: Assertions, response) => assert.match((await response.json() as { error: string }).error, /invalid deployment action/))
  } finally { await f.close() }
})

flowTest('deployment preview freezes eligible targets and persists explicit best-effort rejections', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const current = (await f.publish('preview-target', '1.0.0')).release
    const next = (await f.publish('preview-target', '2.0.0')).release
    await f.heartbeat([f.installed(current)])
    const preview = await f.http.request('/api/deployments/preview', f.post({ targets: [{ componentId: next.componentId, version: next.version }],
      nodeIds: [f.node.nodeId, f.node.nodeId, 'missing-client'] }, f.session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => {
      const value = await response.json() as StoredDeploymentPreview
      assert.deepEqual(value.selection.nodeIds, [f.node.nodeId])
      assert.deepEqual(value.requestedSelection, { nodeIds: [f.node.nodeId, 'missing-client'] })
      assert.deepEqual(value.rejectedTargets, [{ nodeId: 'missing-client', reason: 'client-not-found' }])
      return value
    })
    await f.inspect((assert: Assertions, value) => {
      const stored = value.previews.find(item => item.id === preview.id)!
      assert.deepEqual(stored.rejectedTargets, preview.rejectedTargets)
      assert.equal(stored.createdActor?.type, 'session')
    })
    await f.start(preview, true)
    await f.inspect((assert: Assertions, value) => assert.equal(value.previews.find(item => item.id === preview.id)?.authorizedActor?.type, 'session'))
  } finally { await f.close() }
})

flowTest('isolation E01: changed installed facts reject authorization while unrelated publication preserves an exact target', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const first = (await f.publish('frozen-client', '1.0.0')).release
    const intermediate = (await f.publish('frozen-client', '1.1.0')).release
    const target = (await f.publish('frozen-client', '2.0.0')).release
    await f.heartbeat([f.installed(first)])
    const stale = await f.preview([target])
    await f.heartbeat([f.installed(intermediate)])
    await f.http.request(`/api/deployments/${stale.id}/start`, f.post({}, f.session.accessToken), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /installed baseline changed after preview/)
    })
    const fresh = await f.preview([target])
    await f.publish('unrelated-client', '9.0.0')
    await f.publish('frozen-client', '3.0.0')
    await f.start(fresh)
    await f.heartbeat([f.installed(intermediate)], [], (assert: Assertions, value) => {
      const instruction = value.deploymentInstructions!.find(item => item.planId === fresh.id)!
      assert.ok(instruction)
      assert.deepEqual(instruction.host.components.map(({ release }) => ({ componentId: release.componentId, version: release.version, sha256: release.sha256, dependencies: release.dependencies })),
        [{ componentId: target.componentId, version: target.version, sha256: target.sha256, dependencies: target.dependencies }])
      assert.equal(instruction.host.components[0]!.baseline!.version, intermediate.version)
    })
    await f.inspect((assert: Assertions, value) => {
      assert.equal(value.previews.find(item => item.id === stale.id)!.authorizedAt, undefined)
      assert.equal(value.executions.some(item => item.plan.id === stale.id), false)
    })
  } finally { await f.close() }
})

flowTest('concurrent previews deduplicate identical signed snapshots and preserve frozen identity after restart', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const current = (await f.publish('snapshot-target', '1.0.0')).release
    const candidates = await Promise.all(Array.from({ length: 20 }, (_, index) => f.publish('snapshot-target', `2.0.${index}`)))
    await f.heartbeat([f.installed(current)])
    const previews = await Promise.all(candidates.map(candidate => f.preview([candidate.release])))
    const durable = await readControlSnapshot(join(f.root, 'control.json'))
    await f.inspect(async (assert: Assertions, value) => {
      assert.equal(value.previews.length, 20)
      const snapshots = await Promise.all(durable.deploymentReleaseSnapshotFiles.map(async (reference: { id: string; sha256: string }) => {
        const bytes = await readFile(join(`${f.root}/control.json.release-snapshots`, `${reference.id}.json`))
        assert.equal(sha256(bytes), reference.sha256)
        return JSON.parse(bytes.toString('utf8')) as { id: string; catalogRevision: string; releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }
      }))
      const referenced = new Set(durable.deploymentPreviews.map((item: StoredDeploymentPreview) => item.releaseSnapshotId))
      assert.deepEqual(referenced, new Set(snapshots.map(snapshot => snapshot.id)), 'every distinct signed snapshot is referenced and identical ones are deduplicated')
      assert.ok(snapshots.length < value.previews.length)
      for (const snapshot of snapshots) {
        assert.equal(snapshot.id, deploymentReleaseSnapshotId(snapshot.catalogRevision, snapshot.releases, snapshot.baselineReleases))
      }
      const releaseContent = (items: ReleaseManifest[]) => items.map(({ artifact: _transportCapability, ...manifest }) => manifest)
      assert.equal(new Set(snapshots.map(snapshot => JSON.stringify({
        revision: snapshot.catalogRevision, releases: releaseContent(snapshot.releases), baselineReleases: releaseContent(snapshot.baselineReleases),
      }))).size, 1, 'the captured release content must not drift while signed download URLs rotate')
      assert.equal(durable.deploymentPreviews.some((item: Record<string, unknown>) => Object.hasOwn(item, 'releases') || Object.hasOwn(item, 'baselineReleases')), false)
    })
    const selected = previews[7]!, expected = candidates[7]!.release
    await f.restart(); await f.start(selected)
    await f.inspect((assert: Assertions, value) => {
      const plan = value.executions.find(item => item.plan.id === selected.id)!.plan
      assert.equal(plan.hosts.find(host => host.nodeId === f.node.nodeId)!.components.find(item => item.change)!.release.sha256, expected.sha256)
    })
  } finally { await f.close() }
})

flowTest('Control replays completed receipts without rewriting deployment state', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const first = (await f.publish('replay-target', '1.0.0')).release
    const next = (await f.publish('replay-target', '2.0.0')).release
    const baseline = [f.installed(first)], completed = [f.installed(next)]
    await f.heartbeat(baseline)
    const preview = await f.preview([next]); await f.start(preview)
    const prepare = (await f.heartbeat(baseline)).deploymentInstructions![0]!
    const execute = (await f.heartbeat(baseline, [receipt(prepare, 'ready', baseline)])).deploymentInstructions![0]!
    const done = receipt(execute, 'completed', completed)
    await f.heartbeat(completed, [done])
    const committed = await readFile(join(f.root, 'control.json'), 'utf8')
    await f.http.request('/api/node/heartbeat', f.post({ nodeId: f.node.nodeId, hostname: 'replayed-client', platform: 'linux', components: completed, deploymentReceipts: [done] }, f.node.credential),
      { status: 200, event: 'control.heartbeat.persisted' }, async (assert: Assertions, response) => {
        await response.arrayBuffer()
        assert.equal(await readFile(join(f.root, 'control.json'), 'utf8'), committed)
        assert.equal(JSON.parse(await readFile(join(f.root, 'control.json.nodes.json'), 'utf8'))[0].hostname, 'replayed-client')
        assert.equal((await readControlSnapshot(join(f.root, 'control.json'), assert)).deployments.find((item: StoredDeploymentExecution) => item.plan.id === preview.id).hosts.find((item: { nodeId: string }) => item.nodeId === f.node.nodeId).phase, 'completed')
      })
    await f.restart()
    await f.inspect((assert, value) => assert.equal(value.executions.find(item => item.plan.id === preview.id)!.hosts.find(item => item.nodeId === f.node.nodeId)!.phase, 'completed'))
  } finally { await f.close() }
})

flowTest('Control persists disjoint queued ownership and rejects conflicting replacement targets across restart', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const a1 = (await f.publish('alpha', '1.0.0')).release, b1 = (await f.publish('beta', '1.0.0')).release
    const a2 = (await f.publish('alpha', '1.1.0')).release, a3 = (await f.publish('alpha', '1.2.0')).release
    const b2 = (await f.publish('beta', '1.1.0')).release
    const baseline = [f.installed(a1), f.installed(b1)]
    await f.heartbeat(baseline)
    const old = await f.preview([a2]); await f.start(old)
    const oldInstruction = (await f.heartbeat(baseline)).deploymentInstructions!.find(item => item.planId === old.id)!
    const second = await f.preview([b2]); await f.start(second)
    const latest = await f.preview([a3])
    await f.http.request(`/api/deployments/${latest.id}/start`, f.post({}, f.session.accessToken), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /alpha.*1\.1\.0.*1\.2\.0/)
    })
    await f.restart()
    const response = await f.heartbeat(baseline, [receipt(oldInstruction, 'ready', baseline)])
    await f.inspect((assert: Assertions, value) => {
      assert.equal(value.executions.find(item => item.plan.id === old.id)!.hosts.find(item => item.nodeId === f.node.nodeId)!.phase, 'switching')
      assert.equal(value.previews.find(item => item.id === second.id)!.childPlanId, undefined)
      assert.equal(value.previews.find(item => item.id === latest.id)!.authorizedAt, undefined)
      assert.deepEqual(value.previews.find(item => item.id === latest.id)!.operationConflicts?.map(item => [item.componentId, item.activeTargetVersion, item.requestedTargetVersion]),
        [['alpha', a2.version, a3.version]])
      assert.equal(response.deploymentInstructions!.find(item => item.planId === old.id)!.action, 'execute')
      assert.deepEqual(response.desired, [])
    })
  } finally { await f.close() }
})

flowTest('deployment receipt conflicts do not roll back node liveness or component facts', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const release = (await f.publish('alpha', '1.0.0')).release
    const baseline = [f.installed(release)]
    await f.heartbeat(baseline)
    const reported = [{ ...baseline[0]!, health: 'critical' as const, lastError: 'reported with conflicting receipt' }]
    const unknown: HostPlanReceipt = { planId: 'f'.repeat(64), preparationId: 'e'.repeat(64), nodeId: f.node.nodeId,
      phase: 'failed', confirmed: true, installations: {}, error: 'retained terminal failure' }
    await f.heartbeat(reported, [unknown], async (assert: Assertions, response) => {
      const stored = JSON.parse(await readFile(join(f.root, 'control.json.nodes.json'), 'utf8')).find((item: { id: string }) => item.id === f.node.nodeId)
      assert.equal(response.deploymentReceiptErrors?.[0]?.planId, unknown.planId)
      assert.match(response.deploymentReceiptErrors?.[0]?.error ?? '', /unknown plan/)
      assert.equal(stored.health, 'critical')
      assert.deepEqual(stored.components, reported)
    })
  } finally { await f.close() }
})

flowTest('Control executes real Service artifacts before admitting dependent clients and restores a failed service batch', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'coordinated-service-'))
  const telemetry = setupTelemetry({ serviceName: 'coordinated-test' })
  const service = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'business', controlUrl: 'http://127.0.0.1:1', pg: testPgOptions() })
  const remote = new RemoteBusinessHost(service.url, 'management', telemetry.observe)
  const f = await fixture(flow, remote)
  try {
    const first = await f.publish('provider', '1.0.0', true), target = await f.publish('provider', '2.0.0', true)
    const serviceConsumer1 = await f.publish('service-consumer', '1.0.0', true, [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }])
    const serviceConsumer2 = await f.publish('service-consumer', '2.0.0', true, [{ componentId: 'provider', range: '>=2.0.0 <3.0.0-0' }])
    const client1 = (await f.publish('consumer', '1.0.0', false, [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0', host: 'service' }])).release
    const client2 = (await f.publish('consumer', '2.0.0', false, [{ componentId: 'provider', range: '>=2.0.0 <3.0.0-0', host: 'service' }])).release
    await remote.apply(first.release, first.bytes)
    await remote.apply(serviceConsumer1.release, serviceConsumer1.bytes)
    const baseline = [f.installed(client1)]
    await f.heartbeat(baseline)
    const preview = await f.preview([target.release, serviceConsumer2.release, client2]); await f.start(preview)
    const prepared = (await f.heartbeat(baseline)).deploymentInstructions!.find(item => item.planId === preview.id)!
    const admitted = (await f.heartbeat(baseline, [receipt(prepared, 'ready', baseline)])).deploymentInstructions?.find(item => item.planId === preview.id)
    const deadline = Date.now() + 10_000
    for (;;) {
      const data = await readControlSnapshot(join(f.root, 'control.json')) as { deployments: StoredDeploymentExecution[] }
      if (data.deployments.find(item => item.plan.id === preview.id)!.hosts.find(item => item.nodeId === 'server')!.phase === 'completed') break
      if (Date.now() > deadline) throw new Error('server completion deadline exceeded')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const refreshed = await f.heartbeat(baseline)
    const execute = refreshed.deploymentInstructions?.find(item => item.planId === preview.id)
    if (!execute) throw new Error(`dependent client execution was not admitted: ${JSON.stringify(refreshed)}`)
    await f.inspect((assert: Assertions, value) => {
      assert.ok(!admitted || admitted.action === 'execute')
      assert.equal(execute.action, 'execute'); assert.equal(execute.serviceInstallations!.provider!.version, '2.0.0')
      assert.equal(execute.host.components[0]!.release.sha256, client2.sha256)
      assert.equal(value.executions[0]!.serverOperations[0]!.record!.status, 'completed')
      assert.equal(value.executions[0]!.serverOperations.find(item => item.intent.componentId === 'service-consumer')!.record!.result!.version, '2.0.0')
    })
    const complete = [f.installed(client2)]; await f.heartbeat(complete, [receipt(execute, 'completed', complete)])
    const compatibleProvider = await f.publish('provider', '2.1.0', true)
    const failedClient = (await f.publish('consumer', '2.1.0', false, [{ componentId: 'provider', range: '>=2.1.0 <3.0.0-0', host: 'service' }])).release
    const partial = await f.preview([compatibleProvider.release, failedClient]); await f.start(partial)
    const partialPrepare = (await f.heartbeat(complete)).deploymentInstructions!.find(item => item.planId === partial.id)!
    await f.heartbeat(complete, [receipt(partialPrepare, 'ready', complete)])
    const partialDeadline = Date.now() + 10_000
    let partialExecute: DeploymentInstruction | undefined
    while (!partialExecute) {
      partialExecute = (await f.heartbeat(complete)).deploymentInstructions?.find(item => item.planId === partial.id && item.action === 'execute')
      if (Date.now() > partialDeadline) throw new Error('partial cross-side execution deadline exceeded')
      if (!partialExecute) await new Promise(resolve => setTimeout(resolve, 20))
    }
    await f.heartbeat(complete, [{ ...receipt(partialExecute, 'rolled-back', complete), error: 'injected client readiness failure; baseline restored' }])
    await f.inspect((assert: Assertions, value) => {
      const execution = value.executions.find(item => item.plan.id === partial.id)!
      assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
      assert.equal(execution.hosts.find(item => item.nodeId === f.node.nodeId)!.phase, 'rolled-back')
      assert.equal(execution.hosts.find(item => item.nodeId === f.node.nodeId)!.receipt!.installations.consumer!.version, '2.0.0')
    })
    await flow.precondition('the real Service provider remains upgraded after the independent client recovery', async (assert: Assertions) => {
      assert.equal((await remote.components()).find(item => item.id === 'provider')?.version, '2.1.0')
    })
    const broken = await f.publish('provider', '3.0.0', true)
    const brokenServiceConsumer = await f.publish('service-consumer', '3.0.0', true, [{ componentId: 'provider', range: '>=3.0.0 <4.0.0-0' }], true)
    const brokenClient = (await f.publish('consumer', '3.0.0', false, [{ componentId: 'provider', range: '>=3.0.0 <4.0.0-0', host: 'service' }])).release
    const failed = await f.preview([broken.release, brokenServiceConsumer.release, brokenClient]); await f.start(failed, true)
    const readyDeadline = Date.now() + 10_000
    for (;;) {
      const data = await readControlSnapshot(join(f.root, 'control.json')) as { deployments: StoredDeploymentExecution[] }
      if (data.deployments.find(item => item.plan.id === failed.id)!.hosts.find(item => item.nodeId === 'server')!.phase === 'ready') break
      if (Date.now() > readyDeadline) throw new Error('server preparation deadline exceeded')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await f.switchPlan(failed)
    const failureDeadline = Date.now() + 10_000
    for (;;) {
      const data = await readControlSnapshot(join(f.root, 'control.json')) as { deployments: StoredDeploymentExecution[] }
      if (['rolled-back', 'failed'].includes(data.deployments.find(item => item.plan.id === failed.id)!.hosts.find(item => item.nodeId === 'server')!.phase)) break
      if (Date.now() > failureDeadline) throw new Error('server restoration deadline exceeded')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await f.inspect((assert: Assertions, value) => {
      const execution = value.executions.find(item => item.plan.id === failed.id)!
      assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'rolled-back')
      assert.equal(execution.serverOperations.find(item => item.intent.action === 'restore')!.record!.status, 'completed')
      assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.receipt!.installations.provider!.version, '2.1.0')
      assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.receipt!.installations['service-consumer']!.version, '2.0.0')
      assert.equal(execution.hosts.find(item => item.nodeId === f.node.nodeId)!.phase, 'revoked')
    })
    const provider4 = await f.publish('provider', '4.0.0', true)
    const serviceConsumer4 = await f.publish('service-consumer', '4.0.0', true, [{ componentId: 'provider', range: '>=4.0.0 <5.0.0-0' }])
    const client4 = (await f.publish('consumer', '4.0.0', false, [{ componentId: 'provider', range: '>=4.0.0 <5.0.0-0', host: 'service' }])).release
    const next = await f.preview([provider4.release, serviceConsumer4.release, client4]); await f.start(next)
    await f.inspect((assert: Assertions, value) => {
      assert.equal(value.executions.find(item => item.plan.id === failed.id)!.hosts.every(item => ['rolled-back', 'revoked'].includes(item.phase)), true)
      assert.equal(value.previews.find(item => item.id === next.id)!.childPlanId, next.plan!.id, 'restored failure releases the next frozen task')
    })
  } finally { await f.close(); await service.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Control preserves an unrelated client dependency anomaly without warning or preparing that client for a Service upgrade', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'coordinated-warning-'))
  const telemetry = setupTelemetry({ serviceName: 'coordinated-warning-test' })
  const service = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'business', pg: testPgOptions() })
  const remote = new RemoteBusinessHost(service.url, 'management', telemetry.observe)
  const f = await fixture(flow, remote)
  try {
    const installedServer = await f.publish('provider', '1.0.0', true)
    const candidate = await f.publish('provider', '2.0.0', true)
    const retained = await f.publish('data-access', '0.0.1-test.23', false,
      [{ componentId: 'data-access-server', range: '>=0.0.1-0 <1.0.0-0', host: 'service' }])
    await remote.apply(installedServer.release, installedServer.bytes)
    const baseline = [f.installed(retained.release)]
    await f.heartbeat(baseline)
    const preview = await f.preview([candidate.release])
    await f.inspect((assert: Assertions) => {
      assert.deepEqual(preview.plan!.hosts.map(host => host.nodeId), ['server'])
      assert.equal(preview.compatibilityWarnings?.length, 0)
      assert.equal(preview.plan!.hosts[0]!.components.some(item => item.release.componentId === 'data-access-server'), false)
    })
    await f.start(preview, true)
    const heartbeat = await f.heartbeat(baseline)
    await f.inspect((assert: Assertions) => assert.equal(heartbeat.deploymentInstructions?.some(item => item.planId === preview.id) ?? false, false))
  } finally { await f.close(); await service.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Control withdraws authorized queued requests durably and resolves the original request after its child plan freezes', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const versions = await Promise.all(['1.0.0', '1.1.0', '1.2.0'].map(async version => (await f.publish('alpha', version)).release))
    const beta = await Promise.all(['1.0.0', '1.1.0', '1.2.0'].map(async version => (await f.publish('beta', version)).release))
    const baseline = [f.installed(versions[0]!), f.installed(beta[0]!)]
    await f.heartbeat(baseline)
    const first = await f.preview([versions[1]!]); await f.start(first)
    const preparation = (await f.heartbeat(baseline)).deploymentInstructions!.find(item => item.planId === first.id)!
    const firstExecute = (await f.heartbeat(baseline, [receipt(preparation, 'ready', baseline)])).deploymentInstructions!.find(item => item.planId === first.id)!
    const cancelled = await f.preview([beta[1]!]); await f.start(cancelled)
    await f.http.request(`/api/deployments/${cancelled.id}/withdraw`, f.post({}, f.session.accessToken), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => {
      const value = await response.json() as StoredDeploymentPreview
      assert.equal(value.id, cancelled.id); assert.ok(value.withdrawnAt); assert.equal(value.childPlanId, undefined)
    })
    await f.restart()
    const secondBaseline = [f.installed(versions[1]!), f.installed(beta[0]!)]
    await f.heartbeat(secondBaseline, [receipt(firstExecute, 'completed', secondBaseline)])
    const afterCancellation = await f.heartbeat(secondBaseline)
    await f.inspect((assert: Assertions, value) => {
      assert.equal(value.previews.find(item => item.id === cancelled.id)!.childPlanId, undefined)
      assert.ok(value.previews.find(item => item.id === cancelled.id)!.withdrawnAt)
      assert.equal(value.executions.length, 1)
      assert.equal(afterCancellation.deploymentInstructions, undefined)
    })
    await f.http.request(`/api/deployments/${cancelled.id}/start`, f.post({}, f.session.accessToken), { status: 409 }, async (assert: Assertions, response) => assert.match((await response.json() as { error: string }).error, /withdrawn/))
    const second = await f.preview([versions[2]!]); await f.start(second)
    const secondPrepare = (await f.heartbeat(secondBaseline)).deploymentInstructions!.find(item => item.planId === second.id)!
    const secondExecute = (await f.heartbeat(secondBaseline, [receipt(secondPrepare, 'ready', secondBaseline)])).deploymentInstructions!.find(item => item.planId === second.id)!
    const queued = await f.preview([beta[2]!]); await f.start(queued)
    const thirdBaseline = [f.installed(versions[2]!), f.installed(beta[0]!)]
    await f.heartbeat(thirdBaseline, [receipt(secondExecute, 'completed', thirdBaseline)])
    const childPrepare = (await f.heartbeat(thirdBaseline)).deploymentInstructions!.find(item => item.action === 'prepare')!
    await f.http.request(`/api/deployments/${queued.id}/withdraw`, f.post({}, f.session.accessToken), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => {
      const value = await response.json() as StoredDeploymentExecution
      assert.equal(value.requestId, queued.id); assert.equal(value.plan.id, childPrepare.planId); assert.notEqual(value.plan.id, queued.id)
      assert.ok(value.withdrawnAt); assert.equal(value.hosts.find(host => host.nodeId === f.node.nodeId)!.phase, 'revoked')
    })
    await f.restart()
    const late = await f.heartbeat(thirdBaseline, [receipt(childPrepare, 'ready', thirdBaseline)])
    await f.inspect((assert: Assertions, value) => {
      assert.equal(value.executions.find(item => item.plan.id === childPrepare.planId)!.hosts.find(host => host.nodeId === f.node.nodeId)!.phase, 'revoked')
      assert.ok(value.previews.find(item => item.id === queued.id)!.withdrawnAt)
      assert.equal(late.deploymentInstructions, undefined)
    })
  } finally { await f.close() }
})

flowTest('Control rejects withdraw for a terminal deployment without rewriting its outcome', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const current = (await f.publish('terminal-target', '1.0.0')).release
    const next = (await f.publish('terminal-target', '2.0.0')).release
    const baseline = [f.installed(current)], completed = [f.installed(next)]
    await f.heartbeat(baseline)
    const request = await f.preview([next]); await f.start(request)
    const prepare = (await f.heartbeat(baseline)).deploymentInstructions!.find(item => item.planId === request.id)!
    const execute = (await f.heartbeat(baseline, [receipt(prepare, 'ready', baseline)])).deploymentInstructions!.find(item => item.planId === request.id)!
    await f.heartbeat(completed, [receipt(execute, 'completed', completed)])
    const terminal = await f.inspect((assert: Assertions, value) => {
      const execution = value.executions.find(item => item.plan.id === request.id)!
      assert.equal(execution.hosts.every(host => host.phase === 'completed'), true)
      assert.equal(execution.withdrawnAt, undefined)
      assert.equal(deploymentExecutionSummary({ nodes: [], deploymentPreviews: value.previews }, execution).outcome, 'succeeded')
    })
    const phases = terminal.executions.find(item => item.plan.id === request.id)!.hosts.map(host => [host.nodeId, host.phase])
    await f.http.request(`/api/deployments/${request.id}/withdraw`, f.post({}, f.session.accessToken), { status: 409 }, async (assert: Assertions, response) => {
      assert.match((await response.json() as { error: string }).error, /终态任务不可撤回/)
    })
    await f.inspect((assert: Assertions, value) => {
      const execution = value.executions.find(item => item.plan.id === request.id)!
      assert.equal(execution.withdrawnAt, undefined)
      assert.deepEqual(execution.hosts.map(host => [host.nodeId, host.phase]), phases)
      assert.equal(deploymentExecutionSummary({ nodes: [], deploymentPreviews: value.previews }, execution).outcome, 'succeeded')
      assert.equal(value.previews.find(item => item.id === request.id)!.withdrawnAt, undefined)
    })
  } finally { await f.close() }
})

flowTest('catalog-missing plugin start rejects an installation changed after preview', { category: 'business' }, async flow => {
  const f = await fixture(flow)
  try {
    const next = (await f.publish('migrated-client', '2.0.0')).release
    const old = { ...f.installed(next), version: '1.0.0-test.4', dependencies: [],
      installation: { version: '1.0.0-test.4', digest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), enabled: true } }
    await f.heartbeat([old])
    const preview = await f.preview([next])
    await f.heartbeat([{ ...old, installation: { ...old.installation, digest: 'c'.repeat(64) } }])
    await f.http.request(`/api/deployments/${preview.id}/start`, f.post({}, f.session.accessToken), { status: 409 }, async (assert: Assertions, response) => {
      assert.deepEqual(preview.blockingReasons ?? [], [])
      assert.deepEqual(preview.plan!.hosts.find(host => host.nodeId === f.node.nodeId)!.components[0]!.baseline, old.installation)
      assert.match((await response.json() as { error: string }).error, /installed baseline changed after preview/)
    })
  } finally { await f.close() }
})
