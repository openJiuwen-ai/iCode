// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { deploymentDetail, deploymentOverview, deploymentWarningDevices } from '../../../../applications/deployment/src/delivery/deployment-query.js'
import type { Store } from '../../../../../console/src/types.js'
import { updateRuntimeConfig } from '../../../../applications/src/admin/runtime-config.js'
import type { StoredConfigDesired } from '../../../../applications/contracts/config-state.js'

caseTest('runtime config command updates revision before server application and preserves save failures', {
  category: 'unit', reason: 'Protects the owner command commit order without adding a second transaction or masking a failed save.',
}, async () => {
  const state = { current: { configDesired: [{ scope: 'server', componentId: 'service', revision: 1, values: { intervalMs: 100 }, updatedAt: new Date(0).toISOString(), updatedBy: 'admin' }] as StoredConfigDesired[] } }
  const order: string[] = []
  const capabilities = {
    state,
    applyServerConfig: async (desired: StoredConfigDesired) => {
      order.push('apply'); checkpoint.equal(state.current.configDesired[0], desired)
      return { componentId: desired.componentId, desiredRevision: desired.revision, appliedRevision: desired.revision }
    },
    save: async () => { order.push('save'); throw new Error('save failed') },
  }
  await checkpoint.rejects(updateRuntimeConfig(capabilities, 'server', 'service', { intervalMs: 200 }, 'admin'), /save failed/)
  checkpoint.deepEqual(order, ['apply', 'save'])
  checkpoint.equal(state.current.configDesired[0].revision, 2)
})


const id = (index: number) => index.toString(16).padStart(64, '0')
const release = { componentId: 'desktop-core', version: '2.0.0', hostApi: '5', artifact: 'artifact.json', sha256: id(100), publisher: 'test', dependencies: [] }

function history(count = 1000) {
  const hosts = [
    { nodeId: 'server', role: 'server' as const, requiresConfirmation: false, components: [{ release: { ...release, componentId: 'business-host', hostApi: 'server-v1' }, baseline: null, enabled: true, change: true }] },
    ...Array.from({ length: count }, (_, index) => ({ nodeId: `client-${index}`, role: 'client' as const, requiresConfirmation: false,
      components: Array.from({ length: 8 }, (_, component) => ({ release: { ...release, componentId: `client-component-${component}` }, baseline: null, enabled: true, change: true })) })),
  ]
  const execution: StoredDeploymentExecution = { requestId: id(1), serverOperations: [], plan: { schemaVersion: 1, id: id(2),
    catalogRevision: id(3), createdBy: 'admin', createdAt: '2026-01-01T00:00:00Z', prepareDeadline: '2026-01-02T00:00:00Z', hosts },
  hosts: hosts.map((host, index) => ({ nodeId: host.nodeId, preparationId: id(index + 20),
    phase: index === 0 || index <= 980 ? 'completed' : index <= 995 ? 'preparing' : 'failed',
    updatedAt: '2026-01-01T01:00:00Z', ...(index > 995 ? { error: 'digest mismatch' } : {}) })) }
  const preview: StoredDeploymentPreview & { compatibilityWarnings: unknown[] } = { id: id(1), createdBy: 'admin', createdAt: '2026-01-01T00:00:00Z',
    catalogRevision: id(3), releaseSnapshotId: id(4), selection: { nodeIds: [], targets: [] }, hostTargets: [], desiredTargets: [],
    predecessorIds: [], predecessorHosts: [], authorizedAt: '2026-01-01T00:00:00Z', childPlanId: id(2),
    compatibilityWarnings: [{ nodeId: 'client-999', componentId: 'desktop-core', affectedFeature: 'chat', dependencyId: 'business-api',
      requiredRange: '^2.0.0', actualVersion: '1.0.0', reason: 'incompatible' }] }
  const store = { deployments: [execution], deploymentPreviews: [preview], nodes: Array.from({ length: count }, (_, index) => ({
    id: `client-${index}`, hostname: `device-${index}`, health: index > 980 ? 'offline' : 'healthy',
  })) } as unknown as Pick<Store, 'deployments' | 'deploymentPreviews' | 'nodes'>
  return { store, execution, preview }
}

caseTest('thousand-device upgrade query keeps server outcome separate and bounds every detail page', { category: 'unit', reason: 'Task overview and filtered device queries must not serialize the frozen thousand-device component plan.' }, () => {
  const { store, execution } = history()
  const overview = deploymentOverview(store, { page: 1, query: '', outcome: '' })
  checkpoint.equal(overview.activeCount, 1)
  checkpoint.equal(overview.active[0]!.outcome, 'running')
  checkpoint.deepEqual(overview.active[0]!.targets, { total: 1001, completed: 981, pendingConfirmation: 0, running: 15, failed: 5, rolledBack: 0, cancelled: 0, notStarted: 0 })
  checkpoint.equal(overview.active[0]!.server?.phase, 'completed')
  checkpoint.equal(overview.active[0]!.clients.total, 1000)
  checkpoint.equal(overview.active[0]!.clients.counts['completed'], 980)
  checkpoint.equal(overview.active[0]!.clients.counts['preparing'], 15)
  checkpoint.equal(overview.active[0]!.clients.counts['failed'], 5)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(overview)) < 4000)
  const detail = deploymentDetail(store, execution.plan.id, { page: 1, status: 'attention', query: '' })
  checkpoint.equal(detail.devices?.total, 20)
  checkpoint.equal(detail.devices?.items.length, 20)
  checkpoint.equal(detail.devices?.items[1]?.offline, true)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(detail)) < 7000)
  const search = deploymentDetail(store, execution.plan.id, { page: 1, status: '', query: 'device-998' })
  checkpoint.equal(search.devices?.total, 1)
  checkpoint.equal(search.devices?.items[0]?.nodeId, 'client-998')
  const device = deploymentDetail(store, execution.plan.id, { page: 1, status: '', query: '', nodeId: 'client-998' })
  checkpoint.equal(device.device?.components.length, 8)
  checkpoint.equal(device.device?.error, 'digest mismatch')
  execution.hosts[999]!.phase = 'switching'
  checkpoint.equal(deploymentDetail(store, execution.plan.id, { page: 1, status: 'switching', query: '' }).devices?.items[0]?.phase, 'switching')
  checkpoint.equal(detail.warnings?.[0]?.count, 1)
  checkpoint.equal(deploymentWarningDevices(store, execution.plan.id, detail.warnings![0]!.key, 1).items[0]?.name, 'device-999')
})

caseTest('manual preparation remains a visible active task until switch authorization', { category: 'unit', reason: 'The paged task query must give the console the same durable switch state as Control.' }, () => {
  const { store, execution } = history(2)
  execution.switchPolicy = 'manual'
  execution.hosts[0]!.phase = 'ready'
  execution.hosts[1]!.phase = 'ready'
  execution.hosts[2]!.phase = 'preparing'
  const before = deploymentDetail(store, execution.plan.id, { page: 1, status: 'attention', query: '' })
  if (before.summary.kind !== 'execution') throw Error('frozen execution was returned as queued')
  checkpoint.equal(before.summary.outcome, 'preparing')
  checkpoint.equal(before.summary.switchPolicy, 'manual')
  checkpoint.equal(before.summary.switchAuthorizedAt, undefined)
  checkpoint.equal(before.summary.clients.counts.ready, 1)
  execution.switchAuthorizedAt = '2026-01-01T02:00:00Z'
  const after = deploymentOverview(store, { page: 1, query: '', outcome: '' }).active[0]!
  if (after.kind !== 'execution') throw Error('frozen execution was returned as queued')
  checkpoint.equal(after.switchAuthorizedAt, execution.switchAuthorizedAt)
  checkpoint.equal(after.outcome, 'running')
  checkpoint.deepEqual(before.summary.targets, { total: 3, completed: 0, pendingConfirmation: 2, running: 1, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 })
})

caseTest('history filtering and withdrawal/recovery outcomes preserve mixed results and active tasks', { category: 'unit', reason: 'Recovery, withdrawal, and incomplete client outcomes must be explicit without hiding a second active task.' }, () => {
  const { store, execution, preview } = history(2)
  execution.hosts[1]!.phase = 'rolled-back'
  execution.hosts[2]!.phase = 'completed'
  checkpoint.equal(deploymentOverview(store, { page: 1, query: '', outcome: '' }).recent?.outcome, 'recovered')
  execution.hosts[1]!.phase = 'failed'
  checkpoint.equal(deploymentOverview(store, { page: 1, query: '', outcome: '' }).recent?.outcome, 'partial', 'one generic client failure does not erase successful server and client targets')
  execution.hosts[1]!.error = 'candidate failed; restore failed: baseline rejected'
  checkpoint.equal(deploymentOverview(store, { page: 1, query: '', outcome: '' }).recent?.outcome, 'recovery-failed')
  execution.hosts[0]!.phase = 'failed'
  execution.hosts[0]!.error = 'server preparation rejected'
  execution.hosts[1]!.error = 'client preparation rejected'
  checkpoint.equal(deploymentOverview(store, { page: 1, query: '', outcome: '' }).recent?.outcome, 'failed')
  execution.withdrawnAt = '2026-01-03T00:00:00Z'
  checkpoint.equal(deploymentOverview(store, { page: 1, query: '', outcome: 'withdrawn' }).history.total, 1)
  execution.hosts[1]!.phase = 'switching'
  const withdrawnInFlight = deploymentOverview(store, { page: 1, query: '', outcome: '' })
  checkpoint.equal(withdrawnInFlight.activeCount, 1)
  checkpoint.equal(withdrawnInFlight.active[0]?.outcome, 'withdrawn')
  execution.hosts[1]!.phase = 'failed'
  preview.childPlanId = undefined
  preview.desiredTargets = [{ nodeId: 'client-0', targets: [{ componentId: 'desktop-core', version: '2.0.0' }] }]
  const overview = deploymentOverview(store, { page: 1, query: 'business-host', outcome: '' })
  checkpoint.equal(overview.activeCount, 1)
  checkpoint.equal(overview.history.total, 1)
  checkpoint.equal(overview.active[0]?.kind, 'queued')
  checkpoint.deepEqual(overview.active[0]?.targets, { total: 1, completed: 0, pendingConfirmation: 0, running: 0, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 1 })
  const queued = deploymentDetail(store, preview.id, { page: 1, status: 'attention', query: 'device-0' })
  checkpoint.equal(queued.devices?.total, 1)
  const target = deploymentDetail(store, preview.id, { page: 1, status: '', query: '', nodeId: 'client-0' })
  checkpoint.deepEqual(target.device?.components, [{ componentId: 'desktop-core', from: '当前版本未确认', to: '2.0.0' }])
  checkpoint.throws(() => deploymentDetail(store, id(999), { page: 1, status: '', query: '' }), /deployment not found/)
})

caseTest('compatibility problems and affected device lists have separate bounded pages from execution status', { category: 'unit', reason: 'A thousand distinct preflight warnings cannot bypass pagination or double count execution phases.' }, () => {
  const { store, preview, execution } = history()
  preview.compatibilityWarnings = Array.from({ length: 1000 }, (_, index) => ({ nodeId: `client-${index}`,
    componentId: 'desktop-core', affectedFeature: 'chat', dependencyId: 'business-api', requiredRange: '^2.0.0',
    reason: `incompatible-${index}` }))
  const first = deploymentDetail(store, execution.plan.id, { page: 1, status: 'attention', query: '' })
  const second = deploymentDetail(store, execution.plan.id, { page: 1, status: 'attention', query: '', warningPage: 2 })
  checkpoint.equal(first.warningTotal, 1000)
  checkpoint.equal(first.warnings?.length, 20)
  checkpoint.equal(second.warnings?.length, 20)
  checkpoint.notEqual(first.warnings?.[0]?.problem, second.warnings?.[0]?.problem)
  checkpoint.equal(first.devices?.total, 20)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(first)) < 10000)
  preview.compatibilityWarnings = Array.from({ length: 1000 }, (_, index) => ({ nodeId: `client-${index}`,
    componentId: 'desktop-core', affectedFeature: 'chat', dependencyId: 'business-api', requiredRange: '^2.0.0', reason: 'same issue' }))
  const grouped = deploymentDetail(store, execution.plan.id, { page: 1, status: '', query: '' })
  checkpoint.equal(grouped.warningTotal, 1)
  checkpoint.equal(grouped.warnings?.[0]?.count, 1000)
  const devices = deploymentWarningDevices(store, execution.plan.id, grouped.warnings![0]!.key, 2)
  checkpoint.equal(devices.total, 1000)
  checkpoint.equal(devices.items.length, 20)
})

caseTest('multiple active tasks remain reachable through a bounded current-task page', { category: 'unit', reason: 'The current-task panel must not hide concurrent tasks or serialize an unbounded task list.' }, () => {
  const { store, execution } = history(1)
  execution.hosts[1]!.phase = 'preparing'
  store.deployments = Array.from({ length: 45 }, (_, index) => ({ ...execution, plan: { ...execution.plan, id: id(index + 100), createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() } }))
  const first = deploymentOverview(store, { page: 1, activePage: 1, query: '', outcome: '' })
  const last = deploymentOverview(store, { page: 1, activePage: 3, query: '', outcome: '' })
  checkpoint.equal(first.activeCount, 45)
  checkpoint.equal(first.active.length, 20)
  checkpoint.equal(last.active.length, 5)
  checkpoint.notEqual(first.active[0]?.id, last.active[0]?.id)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(first)) < 20000)
  store.deployments = store.deployments!.slice(0, 2)
  const clamped = deploymentOverview(store, { page: 1, activePage: 3, query: '', outcome: '' })
  checkpoint.equal(clamped.activePage, 1)
  checkpoint.equal(clamped.active.length, 2)
})

caseTest('two completed and two offline clients never turn a successful server into three of five', { category: 'unit', reason: 'The reported mixed-result case separates the server result from the four client targets.' }, () => {
  const { store, execution } = history(4)
  execution.hosts[3]!.phase = 'preparing'
  execution.hosts[4]!.phase = 'preparing'
  store.nodes[2]!.health = 'offline'
  store.nodes[3]!.health = 'offline'
  const summary = deploymentOverview(store, { page: 1, query: '', outcome: '' }).active[0]!
  checkpoint.equal(summary.server?.phase, 'completed')
  checkpoint.equal(summary.clients.total, 4)
  checkpoint.equal(summary.clients.counts['completed'], 2)
  checkpoint.equal(summary.clients.counts['preparing'], 2)
  checkpoint.equal(summary.outcome, 'running')
  checkpoint.deepEqual(summary.targets, { total: 5, completed: 3, pendingConfirmation: 0, running: 2, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 })
  checkpoint.equal(deploymentDetail(store, execution.plan.id, { page: 1, status: 'attention', query: '' }).devices?.items.every(item => item.offline), true)
})
