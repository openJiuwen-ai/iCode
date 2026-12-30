// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { loadDeploymentState } from '../../../../../console/src/persistence.js'
import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../../devices/contracts/device.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { Store } from '../../../../../console/src/types.js'

flowTest('Control retires every legacy upgrade authority while retaining history and device maintenance', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'retired-upgrade-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), baselineComponents: ['missing-baseline'], ...archive.options }
  let control = await createTeamsServer(options)
  const http = controlFlow(flow, () => control)
  const post = (body: unknown, credential = '') => ({ method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const session = await http.request('/api/admin/bootstrap', post({ username: 'owner', password: 'owner-password' }), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as Session; assert.ok(value.accessToken); return value })
    const node = await http.request('/api/nodes/register', post({ hostname: 'legacy-history', platform: 'linux' }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as NodeRegistration; assert.ok(value.credential); return value })
    const legacyId = '11111111-1111-4111-8111-111111111111'
    const paths = ['/api/release-change-sets', ...['reconcile', 'rollback', 'expand', 'accept'].map(action => `/api/release-change-sets/${legacyId}/${action}`),
      ...['feature', 'server-hosts'].flatMap(component => ['upgrade', 'rollback'].map(action => `/api/server-components/${component}/${action}`)),
      '/api/server-upgrade-batches/plan', `/api/server-upgrade-batches/${legacyId}/start`, '/api/rollouts', `/api/rollouts/${legacyId}/cancel`]
    for (const path of paths) {
      await http.request(path, post({}), { status: 401 }, async (assert: Assertions, response) => { assert.equal(response.status, 401) })
      await http.request(path, post({}, session.accessToken), { status: 410 }, async (assert: Assertions, response) => { assert.match(await response.text(), /\/api\/deployments.*preview/i) })
    }
    for (const kind of ['update-component', 'rollback-component']) {
      await http.request('/api/operations', post({ nodeId: node.nodeId, kind, componentId: 'feature', version: '2.0.0' }, session.accessToken), { status: 410 }, async (assert: Assertions, response) => { assert.match(await response.text(), /\/api\/deployments/) })
    }
    await control.close()
    const persisted = JSON.parse(await readFile(options.dataFile, 'utf8')) as Store & { operationSnapshot: { slot: number; sha256: string } }
    await loadDeploymentState(options.dataFile, persisted)
    const createdAt = new Date().toISOString(), createdBy = persisted.users[0]!.id
    persisted.rollouts.push({ id: legacyId, componentId: 'feature', version: '2.0.0', nodeIds: [node.nodeId], status: 'active', createdAt, createdBy })
    const legacyRelease: ReleaseManifest = { componentId: 'feature', version: '2.0.0', hostApi: '5', artifact: 'artifact.json', sha256: 'a'.repeat(64), publisher: 'test', dependencies: [] }
    persisted.featureRollouts.push({ id: legacyId, releaseId: 'feature@2.0.0', nodeIds: [node.nodeId], status: 'active', phase: 'upgrade',
      components: [{ role: 'client', release: legacyRelease }], targets: [{ role: 'client', nodeId: node.nodeId, componentId: 'feature', baseline: null,
        upgrade: { status: 'planned', operation: { id: legacyId, componentId: 'feature', action: 'upgrade', version: '2.0.0', sha256: legacyRelease.sha256 } } }],
      createdAt, updatedAt: createdAt, createdBy, catalogRevision: 'b'.repeat(64), creationRequest: { components: [{ componentId: 'feature', version: '2.0.0' }], nodeIds: [node.nodeId] },
      traceGate: { required: 1, passed: 0, failed: 0 }, validationGate: { startedAt: createdAt, operations: 0, passed: 0, reviews: 0, failed: 0 } })
    persisted.serverUpgradeBatches.push({ id: legacyId, status: 'running', items: [], createdAt, createdBy })
    const operations = ['update-component', 'rollback-component', 'rollback-component'].map((kind, index) => ({ id: `${legacyId.slice(0, -1)}${index}`, nodeId: node.nodeId, kind,
      componentId: index === 2 ? 'client-core' : 'feature', version: '2.0.0', status: 'pending', createdAt, createdBy }))
    const history = JSON.stringify(operations)
    await writeFile(`${options.dataFile}.operations.${persisted.operationSnapshot.slot}.json`, history)
    persisted.operationSnapshot.sha256 = sha256(Buffer.from(history))
    await writeFile(options.dataFile, JSON.stringify(persisted))
    control = await createTeamsServer(options)
    for (const path of ['/api/rollouts', '/api/server-upgrade-batches', '/api/server-deployments', '/api/host-deployments']) {
      await http.request(path, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
        const rows = await response.json() as Array<{ id: string; status: string }>
        if (path === '/api/rollouts' || path === '/api/server-upgrade-batches') { assert.equal(rows[0]!.id, legacyId); assert.equal(rows[0]!.status, path === '/api/rollouts' ? 'active' : 'running') }
        else assert.deepEqual(rows, [])
      })
    }
    await http.request('/api/node/heartbeat', post({ nodeId: node.nodeId, hostname: 'legacy-history', platform: 'linux', components: [] }, node.credential), { status: 200, event: 'control.heartbeat.persisted' }, async (assert: Assertions, response) => {
      const body = await response.json() as HeartbeatResponse
      assert.deepEqual(body.desired, []); assert.deepEqual(body.operations, []); assert.equal(body.componentOperations, undefined); assert.equal(body.deploymentInstructions, undefined)
      const actual = await readControlSnapshot(options.dataFile, assert) as Store
      assert.deepEqual(actual.rollouts, persisted.rollouts); assert.deepEqual(actual.featureRollouts, persisted.featureRollouts); assert.deepEqual(actual.serverUpgradeBatches, persisted.serverUpgradeBatches)
      assert.deepEqual(actual.deployments, []); assert.deepEqual(actual.deploymentPreviews, [])
    })
    await http.request('/api/node/recovery-heartbeat', post({ nodeId: node.nodeId }, node.credential), { status: 200 }, async (assert: Assertions, response) => { assert.deepEqual(await response.json(), { operations: [] }) })
    await http.request(`/api/node/component-operations/${legacyId}/result`, post({}, node.credential), { status: 410 }, async (assert: Assertions, response) => { assert.match(await response.text(), /deployment receipts/) })
    await http.request(`/api/node/operations/${operations[0]!.id}/result`, post({ status: 'succeeded' }, node.credential), { status: 410 }, async (assert: Assertions, response) => { assert.match(await response.text(), /read-only/) })
    for (const kind of ['diagnose', 'refresh-state', 'flush-telemetry', 'restart-core']) {
      await http.request('/api/operations', post({ nodeId: node.nodeId, kind }, session.accessToken), { status: 201, event: 'control.operation.committed' }, async (assert: Assertions, response) => { assert.equal((await response.json() as { kind: string }).kind, kind) })
    }
    await http.request('/api/node/heartbeat', post({ nodeId: node.nodeId, hostname: 'legacy-history', platform: 'linux', components: [] }, node.credential), { status: 200 }, async (assert: Assertions, response) => {
      assert.deepEqual((await response.json() as HeartbeatResponse).operations.map(item => item.kind), ['diagnose', 'refresh-state', 'flush-telemetry'])
    })
    await http.request('/api/node/recovery-heartbeat', post({ nodeId: node.nodeId }, node.credential), { status: 200 }, async (assert: Assertions, response) => { assert.deepEqual((await response.json() as { operations: Array<{ kind: string }> }).operations.map(item => item.kind), ['restart-core']) })
  } finally { await control.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})
