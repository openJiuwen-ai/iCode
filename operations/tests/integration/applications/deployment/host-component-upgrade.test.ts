// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { publishHostCombination } from '../../../support/applications/deployment/host-release-combination.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

import { buildReleaseCatalog } from '../../../../../engineering/release/src/release-catalog.js'
import { businessRuntimeIdentity } from '../../../../../engineering/tests/support/release/business-runtime-identity.js'
import { createHostDeploymentCoordinator } from '../../../../applications/deployment/src/host-deployment-coordinator.js'
import { createServerDeploymentRunner } from '../../../../applications/deployment/src/delivery/deployment-server-runner.js'
import { deploymentPlanId, hostPreparationId } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { startDeployment } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'

flowTest('Control freezes exact component identities for independent and joint Host upgrades', { category: 'business' }, async flow => {
  let records: TelemetryRecord[] = []
  let startedPath = ''
  const operation = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', read: () => records,
    operationId: () => records.findLast(record => record.kind === 'event' && record.name === 'http.request.result' && record.attributes?.['url.path'] === startedPath && record.attributes?.['http.response.status_code'] === 200)?.operationId,
    checkpoints: { result: { event: 'http.request.result', attributes: { 'http.request.method': 'POST', 'http.response.status_code': 200, outcome: 'ok' } } } })
  await operation.checkpoint('result', async (assert: Assertions) => {
  for (const [name, versions] of [
    ['control', { control: '2.1.0-test.1', business: '2.0.0' }],
    ['business', { control: '2.0.0', business: '2.1.0-test.1' }],
    ['both', { control: '2.1.0-test.1', business: '2.1.0-test.1' }],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), `icode-host-${name}-`))
    const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
    const target = await publishHostCombination(root, '2.1.0-test.1', versions, initial.combination)
    const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
    const saved = Object.fromEntries(['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'].map(key => [key, process.env[key]]))
    process.env.ICODE_COMPONENT_VERSION = '2.0.0'
    process.env.ICODE_COMPONENT_SHA256 = initial.releases.control.sha256
    const options = { environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), hostToken: 'host-token', baselineComponents: [],
      businessRuntime: businessRuntimeIdentity('2.0.0', initial.releases.business.sha256), ...archive.options }
    let control = await createTeamsServer(options)
    const call = async <T>(path: string, method = 'GET', token?: string, body?: unknown, updater = false) => {
      const response = await fetch(`${control.url}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(updater ? { 'x-icode-host-updater-contract': '4' } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: response.status, body: await response.json() as T }
    }
    try {
      const admin = (await call<{ accessToken: string }>('/api/admin/bootstrap', 'POST', undefined, { username: 'owner', password: 'owner-password' })).body.accessToken
      assert.equal((await call('/api/host/deployment', 'GET', 'host-token')).status, 426)
      assert.equal((await call('/api/host/deployment', 'GET', 'host-token', undefined, true)).body, null)
      const selection = await call<{ components: Array<{ componentId: string; version: string }> }>('/api/server-host-target', 'GET', admin)
      assert.deepEqual(Object.fromEntries(selection.body.components.map(item => [item.componentId, item.version])),
        { 'control-host': versions.control, 'business-host': versions.business })
      const selectedHost = name === 'business' ? 'business-host' : 'control-host'
      const singleHost = await call<StoredDeploymentPreview>('/api/deployments/preview', 'POST', admin,
        { targets: [{ componentId: selectedHost, version: versions[name === 'business' ? 'business' : 'control'] }], nodeIds: [] })
      assert.equal(singleHost.status, 201, JSON.stringify(singleHost.body))
      const selectedPlan = singleHost.body.plan!.hosts.find(item => item.nodeId === 'server')!
      assert.deepEqual(selectedPlan.components.filter(item => item.release.componentId === selectedHost).map(item => item.change), [true])
      assert.deepEqual(selectedPlan.components.filter(item => item.release.hostApi === 'server-host-v1').map(item => item.release.componentId), [selectedHost], 'single Host preview does not freeze its unrelated peer')
      const preview = await call<StoredDeploymentPreview>('/api/deployments/preview', 'POST', admin, { targets: [], nodeIds: [], allLatest: true, scope: 'server' })
      assert.equal(preview.status, 201, JSON.stringify(preview.body))
      const host = preview.body.plan!.hosts.find(item => item.nodeId === 'server')!
      assert.equal(host.components.find(item => item.release.componentId === 'control-host')!.release.version, versions.control)
      assert.equal(host.components.find(item => item.release.componentId === 'business-host')!.release.version, versions.business)
      startedPath = `/api/deployments/${preview.body.id}/start`
      const single = await call<StoredDeploymentPreview>(startedPath, 'POST', admin, {})
      assert.equal(single.status, 200)
      const repeated = await call<StoredDeploymentPreview>(startedPath, 'POST', admin, {})
      assert.equal(repeated.body.id, single.body.id)
      const wait = async <T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> => {
        const deadline = Date.now() + 8_000
        let last: T
        do { last = await read(); if (accept(last)) return last; await new Promise(resolve => setTimeout(resolve, 25)) } while (Date.now() < deadline)
        throw new Error('Host condition timed out: ' + JSON.stringify(last!))
      }
      const desired = await wait(() => call<HostDeploymentState | null>('/api/host/deployment', 'GET', 'host-token', undefined, true), value => Boolean(value.body))
      const locked = desired.body!
      assert.equal(locked.coordinated!.planId, single.body.id)
      assert.equal(locked.coordinated!.action, 'prepare')
      assert.deepEqual(locked.components.map(item => item.componentId).sort(),
        (name === 'both' ? ['business-host', 'control-host'] : [`${name}-host`]).sort())
      for (const component of locked.components) {
        assert.equal(component.to.version, versions[component.componentId === 'control-host' ? 'control' : 'business'])
        assert.equal(component.from.sha256, initial.releases[component.componentId === 'control-host' ? 'control' : 'business'].sha256)
      }
      const identity = { id: locked.id, planId: locked.coordinated!.planId, preparationId: locked.coordinated!.preparationId }
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...identity, status: 'applying' })).status, 409, 'downloading does not authorize switching')
      const receiptComponents = locked.components.map(item => ({ componentId: item.componentId, version: item.to.version, sha256: item.to.sha256 }))
      const receipt = { ...identity, status: 'completed', components: receiptComponents }
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...receipt, status: 'ready', preparationId: 'f'.repeat(64) })).status, 409)
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...receipt, status: 'ready' })).status, 200)
      await wait(() => call<HostDeploymentState>('/api/host/deployment', 'GET', 'host-token', undefined, true), value => value.body?.coordinated?.action === 'execute')
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...identity, status: 'applying' })).status, 200)
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...receipt, components: receiptComponents.map((item, index) => index ? item : { ...item, sha256: 'f'.repeat(64) }) })).status, 409)
      if (receiptComponents.length === 2) assert.equal((await call('/api/host/deployment', 'POST', 'host-token', { ...receipt,
        components: [receiptComponents[0], receiptComponents[0]] })).status, 409)
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', receipt)).status, 200)
      assert.equal((await call('/api/host/deployment', 'POST', 'host-token', receipt)).status, 200)
      await control.close()
      process.env.ICODE_COMPONENT_VERSION = versions.control
      process.env.ICODE_COMPONENT_SHA256 = target.releases.control.sha256
      control = await createTeamsServer({ ...options, businessRuntime: businessRuntimeIdentity(versions.business, target.releases.business.sha256) })
      const components = (await call<Array<{ id: string; version: string }>>('/api/server-components', 'GET', admin)).body
      assert.equal(components.find(item => item.id === 'control-host')?.version, versions.control)
      assert.equal(components.find(item => item.id === 'business-host')?.version, versions.business)
      assert.equal((await call('/api/host/deployment', 'GET', 'host-token', undefined, true)).body, null)
      await wait(() => call<{ executions: StoredDeploymentExecution[] }>('/api/deployments', 'GET', admin), value => value.body.executions.find(item => item.plan.id === preview.body.id)?.hosts.find(item => item.nodeId === 'server')?.phase === 'completed')
      const rollbackPreview = await call<StoredDeploymentPreview>('/api/deployments/preview', 'POST', admin, { targets: [{ componentId: 'control-host', version: '2.0.0' }, { componentId: 'business-host', version: '2.0.0' }], nodeIds: [] })
      assert.equal(rollbackPreview.status, 201, JSON.stringify(rollbackPreview.body))
      startedPath = `/api/deployments/${rollbackPreview.body.id}/start`
      const rollbackStart = await call<StoredDeploymentPreview>(startedPath, 'POST', admin, {})
      assert.equal(rollbackStart.status, 200)
      const rollback = (await wait(() => call<HostDeploymentState | null>('/api/host/deployment', 'GET', 'host-token', undefined, true), value => Boolean(value.body))).body!
      assert.deepEqual(Object.fromEntries(rollback.components.map(item => [item.componentId, item.to.sha256])),
        Object.fromEntries((name === 'both' ? ['control', 'business'] : [name]).map(component =>
          [`${component}-host`, initial.releases[component as 'control' | 'business'].sha256])))
      assert.equal(rollback.coordinated!.action, 'prepare')

    } finally {
      await control.close()
      if (name === 'both') records = (await Promise.all((await readdir(join(root, 'logs/control-operations'))).map(async file => (await readFile(join(root, 'logs/control-operations', file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
      await archive.close()
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
      await rm(root, { recursive: true, force: true })
    }
  }
  })
})

caseTest('Archive rejects a Host combination with conflicting dependency ranges', { category: 'unit', reason: 'The same committed catalog validator used by Control rejects an incompatible frozen pair.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-dependency-'))
  try {
    const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
    await publishHostCombination(root, '2.1.0-test.1', { control: '2.1.0-test.1', business: '2.0.0' }, initial.combination,
      { control: [{ componentId: 'business-host', range: '>=1.9.0 <2.0.0-0' }] })
    await checkpoint.rejects(buildReleaseCatalog(join(root, 'releases')), /combination dependency missing or conflicting/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('Control rejects an explicitly selected Host with an incompatible Host API', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-incompatible-'))
  const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
  await publishHostCombination(root, '2.1.0-test.1', { control: '2.1.0-test.1', business: '2.0.0' }, initial.combination, {}, { control: 'server-host-v2' })
  const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
  const saved = { version: process.env.ICODE_COMPONENT_VERSION, sha256: process.env.ICODE_COMPONENT_SHA256 }
  process.env.ICODE_COMPONENT_VERSION = initial.releases.control.version; process.env.ICODE_COMPONENT_SHA256 = initial.releases.control.sha256
  const control = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), baselineComponents: [],
    businessRuntime: businessRuntimeIdentity(initial.releases.business.version, initial.releases.business.sha256), ...archive.options })
  try {
    const session = await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) }).then(response => response.json()) as { accessToken: string }
    let blockedId = ''
    await controlFlow(flow, () => control).request('/api/deployments/preview', { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [{ componentId: 'control-host', version: '2.1.0-test.1' }], nodeIds: [] }) }, { status: 201 }, async (assert: Assertions, response) => {
      const blocked = await response.json() as StoredDeploymentPreview
      blockedId = blocked.id
      assert.equal(blocked.plan, undefined)
      assert.match(blocked.blockingReasons?.join('\n') ?? '', /Host|host/)
      assert.deepEqual(blocked.desiredTargets, [{ nodeId: 'server', targets: [{ componentId: 'control-host', version: '2.1.0-test.1' }] }])
    })
    await controlFlow(flow, () => control).request(`/api/deployments/${blockedId}/start`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, body: '{}' },
      { status: 409 }, async (assert: Assertions, response) => { assert.match((await response.json()).error, /Host|host/) })
  } finally {
    await control.close(); await archive.close(); await rm(root, { recursive: true, force: true })
    if (saved.version === undefined) delete process.env.ICODE_COMPONENT_VERSION; else process.env.ICODE_COMPONENT_VERSION = saved.version
    if (saved.sha256 === undefined) delete process.env.ICODE_COMPONENT_SHA256; else process.env.ICODE_COMPONENT_SHA256 = saved.sha256
  }
})

caseTest('Host coordinator and server deployment runner preserve underlying deployment error on rollback and preparation failure', {
  category: 'unit', reason: 'Verifies advanceHosts and prepareHosts preserve host updater error diagnostics in rolled-back and failed execution receipts while keeping default messages unchanged when no detail is reported.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-error-preserve-'))
  const telemetry = setupTelemetry({ serviceName: 'host-error-preserve' })
  try {
    const fromControl = fixtureRelease('control-host', '2.0.0', [], { type: 'platform', hostApi: 'server-host-v1', sha256: '1'.repeat(64) })
    const toControl = fixtureRelease('control-host', '2.1.0', [], { type: 'platform', hostApi: 'server-host-v1', sha256: '2'.repeat(64) })
    const fromBusiness = fixtureRelease('business-host', '2.0.0', [], { type: 'platform', hostApi: 'server-host-v1', sha256: '3'.repeat(64) })
    const baselineInstall = { version: fromControl.version, digest: fromControl.sha256, artifactSha256: fromControl.sha256, enabled: true }
    const hostPlan = {
      nodeId: 'server',
      role: 'server' as const,
      requiresConfirmation: false,
      transactionComponentIds: ['control-host'],
      components: [{ release: toControl, baseline: baselineInstall, enabled: true, change: true }],
    }
    const planBody = {
      schemaVersion: 2 as const,
      catalogRevision: 'a'.repeat(64),
      createdBy: 'admin',
      createdAt: new Date().toISOString(),
      prepareDeadline: new Date(Date.now() + 60_000).toISOString(),
      hosts: [hostPlan],
    }
    const plan = { ...planBody, id: deploymentPlanId(planBody) }
    const preparationId = hostPreparationId(plan, 'server')
    const makeExecution = (hostDeploymentId: string): StoredDeploymentExecution => ({
      ...startDeployment(plan, 'independent'),
      requestId: plan.id,
      hostDeploymentId,
      serverOperations: [],
    })
    const runScenario = async (reportedError?: string) => {
      const execution = makeExecution(`${plan.id}.host`)
      execution.hosts[0]!.phase = 'switching'
      const hostDeployment: HostDeploymentState = {
        id: execution.hostDeploymentId!,
        coordinated: { planId: plan.id, preparationId, action: 'execute' },
        action: 'upgrade',
        contractVersion: 3,
        components: [{ componentId: 'control-host', from: fromControl, to: toControl }],
        status: 'rolled-back',
        createdAt: plan.createdAt,
        completedAt: new Date().toISOString(),
        ...(reportedError !== undefined ? { error: reportedError } : {}),
      }
      const store = { deployments: [execution], deploymentPreviews: [] as StoredDeploymentPreview[], hostDeployments: [hostDeployment] }
      const coordinator = createHostDeploymentCoordinator({
        state: { current: store },
        withStore: async work => work(),
        save: async () => {},
        remoteCatalog: async () => undefined,
        currentHostReleases: async () => ({ control: fromControl, business: fromBusiness }),
        lastUpdaterPoll: () => Date.now(),
        now: () => Date.now(),
      })
      const advanced = await coordinator.advanceHosts(execution)
      if (reportedError) checkpoint.deepEqual(advanced, { outcome: 'failed', error: reportedError })
      else checkpoint.equal(advanced, 'failed')
      const runner = createServerDeploymentRunner({
        dataDir: root,
        business: {},
        observe: telemetry.observe,
        timestamp: () => new Date().toISOString(),
        withStore: async work => work(),
        save: async () => {},
        snapshotNodes: () => [],
        findExecution: async id => store.deployments.find(item => item.plan.id === id),
        findPreview: async () => undefined,
        releaseSnapshot: async () => ({ releases: [toControl], baselineReleases: [fromControl] }),
        serverComponents: async () => [{ id: 'control-host', type: 'platform', version: fromControl.version, health: 'healthy', installation: baselineInstall }],
        artifact: async () => Buffer.alloc(0),
        toolArtifact: async () => Buffer.alloc(0),
        prepareHosts: async exec => coordinator.prepareHosts(exec),
        advanceHosts: async exec => coordinator.advanceHosts(exec),
      })
      await runner.execute(execution, hostPlan)
      return execution
    }
    const withDetail = await runScenario('control-host health check failed on port 45830')
    checkpoint.equal(withDetail.hosts[0]!.phase, 'rolled-back')
    checkpoint.equal(withDetail.hosts[0]!.error, 'Host upgrade failed; complete server baseline restored: control-host health check failed on port 45830')
    checkpoint.equal(withDetail.hosts[0]!.receipt?.error, 'Host upgrade failed; complete server baseline restored: control-host health check failed on port 45830')

    const withoutDetail = await runScenario(undefined)
    checkpoint.equal(withoutDetail.hosts[0]!.phase, 'rolled-back')
    checkpoint.equal(withoutDetail.hosts[0]!.error, 'Host upgrade failed; complete server baseline restored')

    const failedPrepExecution = makeExecution(`${plan.id}.prep`)
    const failedPrepHost: HostDeploymentState = {
      id: failedPrepExecution.hostDeploymentId!,
      coordinated: { planId: plan.id, preparationId, action: 'prepare' },
      action: 'upgrade',
      contractVersion: 3,
      components: [{ componentId: 'control-host', from: fromControl, to: toControl }],
      status: 'failed',
      createdAt: plan.createdAt,
      completedAt: new Date().toISOString(),
      error: 'artifact digest mismatch',
    }
    const prepCoordinator = createHostDeploymentCoordinator({
      state: { current: { deployments: [failedPrepExecution], deploymentPreviews: [], hostDeployments: [failedPrepHost] } },
      withStore: async work => work(),
      save: async () => {},
      remoteCatalog: async () => undefined,
      currentHostReleases: async () => ({ control: fromControl, business: fromBusiness }),
      lastUpdaterPoll: () => Date.now(),
      now: () => Date.now(),
    })
    checkpoint.deepEqual(await prepCoordinator.prepareHosts(failedPrepExecution), { outcome: 'failed', error: 'artifact digest mismatch' })
  } finally {
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
