// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { createServerInstallationServices } from '../../../../applications/deployment/service/src/installation-services.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { observedOperation, observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { release } from '../../../support/applications/deployment/control-component-release.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { ServerBundleHost } from '../../../../../framework/service/business-host/src/host/host.js'

import { createDeploymentPlan, hostPreparationId } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'

flowTest('Control queries an uncertain Service attempt across restart and fences withdrawal before a late execute arrives', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'service-execution-authority-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const serviceOptions = { dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions() }
  let service = await createBusinessHost(serviceOptions)
  let attempts = 0, queries = 0
  const client = () => {
    const remote = new RemoteBusinessHost(service.url, 'management')
    const query = remote.deployment.bind(remote)
    remote.deployment = async id => { queries++; return query(id) }
    remote.executeDeployment = async () => { attempts++; throw new Error('execute transport disconnected before delivery') }
    return remote
  }
  let remote = client()
  const first = await release(root, 'provider', '1.0.0'), target = await release(root, 'provider', '2.0.0')
  await remote.apply(first.manifest, first.bytes)
  const starts = await readFile(join(root, 'starts'), 'utf8')
  const options = { dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options }
  let control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: remote })
  const http = controlFlow(flow, () => control)
  const post = (body: unknown, credential = '') => ({ method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const session = await http.request('/api/admin/bootstrap', post({ username: 'owner', password: 'owner-password' }), { status: 201 }, async (assert: Assertions, response) => { const value = await response.json() as Session; assert.ok(value.accessToken); return value })
    const preview = await http.request('/api/deployments/preview', post({ nodeIds: [], targets: [{ componentId: 'provider', version: target.manifest.version }] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.ok(value.plan); return value })
    const preparationId = hostPreparationId(preview.plan!, 'server')
    await http.request(`/api/deployments/${preview.id}/start`, post({}, session.accessToken), { status: 200, event: 'control.deployment.started' }, async (assert: Assertions, response) => { assert.equal((await response.json() as StoredDeploymentPreview).id, preview.id) })
    const executionDeadline = Date.now() + 5000
    for (;;) {
      const attempted = await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
        const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
        assert.equal(execution.requestId, preview.id)
        assert.ok(attempts <= 1, 'an uncertain Service attempt must not be resubmitted')
        assert.ok(['preparing', 'switching'].includes(execution.hosts[0]!.phase))
        return Boolean(execution.serviceExecutionAttempt && execution.error)
      })
      if (attempted) break
      if (Date.now() >= executionDeadline) throw new Error('Control did not record the uncertain Service execution')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
      assert.equal(attempts, 1); assert.equal(execution.serviceExecutionAttempt!.preparationId, preparationId)
      assert.equal(execution.hosts[0]!.phase, 'switching'); assert.match(execution.error!, /transport disconnected/)
      assert.equal((await remote.deployment(preparationId)).phase, 'ready')
      assert.equal(await readFile(join(root, 'starts'), 'utf8'), starts)
    })
    await control.close()
    remote = client()
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: remote })
    const previousQueries = queries, deadline = Date.now() + 5000
    while (queries === previousQueries) { if (Date.now() > deadline) throw new Error('Control did not query the pending preparation after restart'); await new Promise(resolve => setTimeout(resolve, 20)) }
    await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
      assert.equal(attempts, 1); assert.equal(execution.hosts[0]!.phase, 'switching')
      assert.equal((await remote.deployment(preparationId)).phase, 'ready', 'ready does not prove cancellation or completed execution')
    })
    await http.request(`/api/deployments/${preview.id}/withdraw`, post({}, session.accessToken), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => { assert.ok((await response.json() as StoredDeploymentExecution).withdrawnAt) })
    const withdrawalDeadline = Date.now() + 5000
    while (true) {
      const phase = await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
        const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
        assert.ok(execution.withdrawnAt); assert.equal(attempts, 1)
        const phase = execution.hosts[0]!.phase
        assert.ok(phase === 'switching' || phase === 'rolled-back', `unexpected withdrawal phase: ${phase}`)
        return phase
      })
      if (phase === 'rolled-back') break
      if (Date.now() >= withdrawalDeadline) throw new Error('withdrawn Service execution did not finish restoration')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
      assert.equal(execution.hosts[0]!.phase, 'rolled-back'); assert.equal(attempts, 1)
      const cancelled = await remote.deployment(preparationId)
      assert.equal(cancelled.phase, 'rolled-back'); assert.deepEqual(cancelled.operations, [])
      const late = new RemoteBusinessHost(service.url, 'management')
      try { assert.equal((await late.executeDeployment(preparationId)).phase, 'rolled-back') } finally { await late.close() }
      assert.equal(await readFile(join(root, 'starts'), 'utf8'), starts)
    })
    await control.close(); await service.close()
    service = await createBusinessHost(serviceOptions)
    remote = client(); control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: remote })
    await http.request(`/api/deployments/${preview.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      assert.equal((await response.json() as { execution: StoredDeploymentExecution }).execution.hosts[0]!.phase, 'rolled-back')
      const afterRestore = await readFile(join(root, 'starts'), 'utf8')
      const late = new RemoteBusinessHost(service.url, 'management')
      try { assert.equal((await late.executeDeployment(preparationId)).phase, 'rolled-back') } finally { await late.close() }
      assert.equal(await readFile(join(root, 'starts'), 'utf8'), afterRestore, 'the cancellation fence survives Service restart')
      assert.equal((await remote.components())[0]!.version, '1.0.0')
    })
  } finally { await control.close(); await service.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service serializes ready cancellation before concurrent execute and prepare retries without starting a candidate', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'service-cancel-fence-'))
  const telemetry = observedTestContext('teams-business-host')
  const host = new ServerBundleHost(telemetry.context, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation)
  try {
    const first = await release(root, 'provider', '1.0.0'), target = await release(root, 'provider', '2.0.0')
    await observedOperation(flow, () => telemetry.records, { name: 'service.plugin.apply', componentId: 'provider', terminal: 'ok' }, async (assert: Assertions) => { assert.equal((await host.apply(first.manifest, first.bytes)).version, '1.0.0') })
    const plan = createDeploymentPlan({ catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 0,
      targets: [{ componentId: 'provider', version: '2.0.0' }], nodeIds: [], releases: [first.manifest, target.manifest],
      baselines: [{ nodeId: 'server', role: 'server', components: [{ release: first.manifest, installation: host.components()[0]!.installation! }] }] })
    const preparationId = hostPreparationId(plan, 'server')
    const request = { planId: plan.id, preparationId, host: plan.hosts[0]!, holdUntilReleased: false, artifacts: { [target.manifest.sha256]: target.bytes.toString('base64') } }
    await observedOperation(flow, () => telemetry.records, { name: 'service.deployment.prepare', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.prepared' }, async (assert: Assertions) => { assert.equal((await host.prepareDeployment(request)).phase, 'ready') })
    const starts = await readFile(join(root, 'starts'), 'utf8')
    await observedOperation(flow, () => telemetry.records, { name: 'service.deployment.restore', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.cancelled' }, async (assert: Assertions) => {
      const [cancelled, delayedExecute, retriedPrepare] = await Promise.all([host.restoreDeployment(preparationId), host.executeDeployment(preparationId), host.prepareDeployment(request)])
      assert.equal(cancelled.phase, 'rolled-back'); assert.equal(delayedExecute.phase, 'rolled-back'); assert.equal(retriedPrepare.phase, 'rolled-back')
      assert.deepEqual((await host.deployment(preparationId)).operations, [])
      assert.equal(host.components()[0]!.version, '1.0.0'); assert.equal(await readFile(join(root, 'starts'), 'utf8'), starts)
    })
  } finally { await host.close(); await telemetry.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
