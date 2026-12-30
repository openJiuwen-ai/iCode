// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { publishHostCombination } from '../../../support/applications/deployment/host-release-combination.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

import { businessRuntimeIdentity } from '../../../../../engineering/tests/support/release/business-runtime-identity.js'

flowTest('restart fences a historical rolled-back owner and updater confirms cancellation through the receipt contract', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  let cancellationOperationId = ''
  const operation = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', read: () => records,
    operationId: () => cancellationOperationId,
    checkpoints: { cancelled: { event: 'http.request.result', attributes: { 'http.request.method': 'GET', 'http.response.status_code': 200, outcome: 'ok' } } } })
  await operation.checkpoint('cancelled', async (check: Assertions) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-reconcile-'))
  const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
  await publishHostCombination(root, '2.1.0-test.1', { control: '2.1.0-test.1', business: '2.1.0-test.1' }, initial.combination)
  const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
  const saved = Object.fromEntries(['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'].map(key => [key, process.env[key]]))
  process.env.ICODE_COMPONENT_VERSION = initial.releases.control.version
  process.env.ICODE_COMPONENT_SHA256 = initial.releases.control.sha256
  const dataFile = join(root, 'control.json')
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, releaseDir: join(root, 'releases'), hostToken: 'host-token', baselineComponents: [], recordTelemetry: (record: TelemetryRecord) => records.push(record),
    businessRuntime: businessRuntimeIdentity(initial.releases.business.version, initial.releases.business.sha256), ...archive.options }
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    control = await createTeamsServer(options)
    const call = async <T>(path: string, token: string, method = 'GET', body?: unknown, updater = false) => {
      const response = await fetch(control!.url + path, { method, headers: { authorization: `Bearer ${token}`, ...(updater ? { 'x-icode-host-updater-contract': '4' } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: response.status, body: await response.json() as T }
    }
    const admin = (await call<{ accessToken: string }>('/api/admin/bootstrap', '', 'POST', { username: 'owner', password: 'owner-password' })).body.accessToken
    await call('/api/host/deployment', 'host-token', 'GET', undefined, true)
    const preview = await call<StoredDeploymentPreview>('/api/deployments/preview', admin, 'POST', { targets: [], nodeIds: [], allLatest: true, scope: 'server' })
    check.equal(preview.status, 201)
    await call(`/api/deployments/${preview.body.id}/start`, admin, 'POST', {})
    let host: HostDeploymentState | null = null
    for (let i = 0; i < 100 && !host; i++) {
      host = (await call<HostDeploymentState | null>('/api/host/deployment', 'host-token', 'GET', undefined, true)).body
      if (!host) await new Promise(resolve => setTimeout(resolve, 20))
    }
    check.ok(host, JSON.stringify((await call('/api/deployments', admin)).body))
    const identity = { id: host.id, planId: host.coordinated!.planId, preparationId: host.coordinated!.preparationId }
    const toComponents = host.components.map(item => ({ componentId: item.componentId, version: item.to.version, sha256: item.to.sha256 }))
    const ready = await call<HostDeploymentState>('/api/host/deployment', 'host-token', 'POST', { ...identity, status: 'ready', components: toComponents })
    check.equal(ready.status, 200)
    await control.close(); control = undefined
    const stored = await readControlSnapshot(dataFile)
    const owner = stored.deployments.find((item: StoredDeploymentExecution) => item.plan.id === host!.coordinated!.planId)
    const server = owner.hosts.find((item: { nodeId: string }) => item.nodeId === 'server')
    server.phase = 'rolled-back'; server.error = 'plugin auth-management-server dispose timed out after 5000ms'
    await writeFile(dataFile, JSON.stringify(stored))
    control = await createTeamsServer(options)
    {
      const cancelled = await call<HostDeploymentState>('/api/host/deployment', 'host-token', 'GET', undefined, true)
      check.equal(cancelled.body.coordinated!.action, 'cancel')
      cancellationOperationId = records.findLast(record => record.kind === 'event' && record.name === 'http.request.result' && record.attributes?.['url.path'] === '/api/host/deployment' && record.attributes?.['http.request.method'] === 'GET' && record.attributes?.['http.response.status_code'] === 200)?.operationId ?? ''
    }
    const overview = await call<{ components: Array<{ id: string; health: string; deployments: Array<{ parentPhase: string; parentError: string }> }> }>('/api/server-overview?view=current', admin)
    const controlHost = overview.body.components.find(item => item.id === 'control-host')!
    const businessHost = overview.body.components.find(item => item.id === 'business-host')!
    check.equal(controlHost.health, 'healthy', 'the Control request proves it is serving')
    check.equal(businessHost.health, 'pending', 'without a Service health probe Business remains unknown')
    for (const host of [controlHost, businessHost]) {
      check.equal(host.deployments.at(-1)!.parentPhase, 'rolled-back')
      check.match(host.deployments.at(-1)!.parentError, /dispose timed out/)
    }
    const fromComponents = host.components.map(item => ({ componentId: item.componentId, version: item.from.version, sha256: item.from.sha256 }))
    const result = await call<HostDeploymentState>('/api/host/deployment', 'host-token', 'POST', { ...identity, status: 'cancelled', components: fromComponents })
    check.equal(result.status, 200)
    check.equal(result.body.status, 'cancelled')
    check.equal((await call('/api/host/deployment', 'host-token', 'GET', undefined, true)).body, null)
    await control.close(); control = await createTeamsServer(options)
    check.equal((await call('/api/host/deployment', 'host-token', 'GET', undefined, true)).body, null)
    check.equal((await call<HostDeploymentState>('/api/host/deployment', 'host-token', 'POST', { ...identity, status: 'cancelled', components: fromComponents })).body.status, 'cancelled')
  } finally {
    await control?.close(); await archive.close()
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    await rm(root, { recursive: true, force: true })
  }
  })
})
