// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'

import { releaseComponents, planChangeSet, installationBaseline, confirmChangeSetExecution, verifyChangeSetTarget, nextChangeSetTarget, refreshChangeSetStatus, startRestoration, changeSetObservation, projectChangeSet, holdsChangeSetTargets } from '../../../../applications/deployment/src/delivery/change-set.js'
import type { ChangeSetTarget } from '../../../../applications/deployment/contracts/rollout-state.js'
import type { ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { NodeState } from '../../../../devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

const at = '2026-09-11T00:00:00.000Z'
const later = '2026-09-11T00:00:01.000Z'
const manifest = (componentId: string, role: 'client' | 'server', dependencies?: ReleaseManifest['dependencies']): ReleaseManifest => ({ componentId, version: '2.0.0', hostApi: role === 'client' ? '2' : 'server-v1', artifact: 'archive', sha256: 'a'.repeat(64), publisher: 'owner', businessScope: { id: 'scope', name: 'Scope', owner: 'Owner', role }, ...(dependencies ? { dependencies } : {}) })
const installed = (id: string, enabled = true): ComponentState => ({ id, version: '1.0.0', type: 'feature', health: enabled ? 'healthy' : 'offline', installation: { version: '1.0.0', digest: 'b'.repeat(64), enabled, operationId: 'previous' } })
const node = (id: string, components: ComponentState[] = []): NodeState => ({ id, userId: 'owner', hostname: id, platform: 'darwin', health: 'healthy', lastSeenAt: at, lifecycle: 'active', components })
const input = (releases: ReleaseManifest[], nodes: NodeState[] = [], server: ComponentState[] = []) => ({ id: 'change', request: { components: releases.map(({ componentId, version }) => ({ componentId, version })), ...(nodes.length ? { nodeIds: nodes.map(node => node.id) } : {}) }, nodes, server, createdBy: 'owner', at, catalogRevision: 'c'.repeat(64) })
const plan = (releases: ReleaseManifest[], nodes: NodeState[] = [], server: ComponentState[] = [], assertions: Assertions = checkpoint) => planChangeSet(input(releases, nodes, server), async componentId => { const release = releases.find(release => release.componentId === componentId); assertions.ok(release); return release })
const completed = (target: ChangeSetTarget, phase: 'upgrade' | 'restore' = 'upgrade'): ComponentOperationRecord => {
  const operation = target[phase]!.operation
  const installation = phase === 'upgrade' ? { version: operation.version, digest: operation.sha256, enabled: true, operationId: operation.id }
    : target.baseline && { ...target.baseline, operationId: operation.id }
  return { ...operation, status: 'completed', createdAt: at, updatedAt: at, installation, ...(installation ? { result: { id: target.componentId, type: 'feature', version: installation.version, health: installation.enabled ? 'healthy' : 'offline', installation } } : {}) }
}

caseTest('planning freezes actual component subsets, dependencies and distinct installed or absent baselines without mutating input', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const releases = [manifest('client', 'client', [{ componentId: 'service', range: ">=2.0.0 <3.0.0-0", host: 'service' }]), manifest('service', 'server'), manifest('extra', 'client')]
  const original = input(releases, [node('one', [installed('client', false)]), node('two')], [installed('service')])
  original.request.components = original.request.components.filter(component => component.componentId !== 'extra')
  const before = structuredClone(original)
  const change = await planChangeSet(original, async id => releases.find(release => release.componentId === id)!)
  checkpoint.deepEqual(change.components.map(component => component.release.componentId), ['service', 'client'])
  checkpoint.deepEqual(change.targets.map(target => [target.nodeId, target.componentId, target.baseline?.enabled ?? null]), [['server', 'service', true], ['one', 'client', false], ['two', 'client', null]])
  checkpoint.ok(change.targets.every(target => target.upgrade.status === 'planned'))
  checkpoint.equal(change.targets[1].baseline!.operationId, 'previous')
  checkpoint.deepEqual(original, before)
  checkpoint.equal('version' in change, false, 'business ownership adds no business version')
  releases[0].dependencies![0].range = '>=3.0.0 <4.0.0-0'
  checkpoint.equal(change.components[1].release.dependencies![0].range, '>=2.0.0 <3.0.0-0', 'frozen plans do not alias the live catalog')
  checkpoint.throws(() => installationBaseline({ ...installed('client'), installation: undefined }), /authoritative installation/)
  checkpoint.throws(() => installationBaseline({ ...installed('client'), version: '3.0.0' }), /version mismatch/)
})

caseTest('planning rejects missing selected dependencies, conflicting versions, cycles and invalid component roles', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const client = manifest('client', 'client', [{ componentId: 'service', range: ">=2.0.0 <3.0.0-0", host: 'service' }])
  const service = manifest('service', 'server')
  const selected = input([client, service], [node('one')])
  selected.request.components = [{ componentId: 'client', version: '2.0.0' }]
  const load = async (id: string) => id === 'client' ? client : service
  await checkpoint.rejects(planChangeSet(selected, load), /select required dependency/)
  const baseline = installed('service'); baseline.version = '2.0.0'; baseline.installation!.version = '2.0.0'
  const subset = await planChangeSet({ ...selected, server: [baseline] }, load)
  checkpoint.deepEqual(subset.components.map(component => component.release.componentId), ['client'])
  await checkpoint.rejects(plan([manifest('client', 'client', [{ componentId: 'peer', range: '>=2.0.0 <3.0.0-0' }]), manifest('peer', 'client', [{ componentId: 'client', range: '>=2.0.0 <3.0.0-0' }])], [node('one')]), /cycle|circular/)
  await checkpoint.rejects(plan([client, { ...service, dependencies: [{ componentId: 'client', range: '>=2.0.0 <3.0.0-0' }] }], [node('one')]), /invalid planned dependency/)
  await checkpoint.rejects(planChangeSet(input([client, { ...service, version: '3.0.0' }], [node('one')]), async (id, version) => ({ ...await load(id), version })), /invalid planned dependency service/)
  await checkpoint.rejects(plan([{ ...client, dependencies: [], hostApi: 'platform-v1' }], [node('one')]), /platform upgrades/)
  checkpoint.deepEqual(releaseComponents([service, { ...client, businessScope: { id: 'other', name: 'Renamed', owner: 'new', role: 'client' } }]).map(item => item.componentId), ['client', 'service'])
  const historicalRole = await plan([{ ...service, businessScope: { id: 'old', name: 'Old', owner: 'old', role: 'client' } }])
  checkpoint.equal(historicalRole.components[0].role, 'server', 'hostApi remains the authoritative component role')
  await checkpoint.rejects(plan([client, service]), /require target nodes/)
  await checkpoint.rejects(plan([service], [node('one')]), /server-only/)
})

flowTest('dispatch allows parallel nodes only after dependency receipts and fresh installation verification', { category: 'business' }, async flow => {
  const { setupTelemetry } = await import('../../../../../observability/telemetry/src/telemetry.js')
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'change-set-dispatch', emit: record => { records.push(record) } })
  await observedOperation(flow, () => records, { name: 'control.change-set.confirm', componentId: 'service', terminal: 'ok',
    event: 'control.change-set.confirmed', attributes: { phase: 'upgrade', status: 'completed' } }, async (assert: Assertions) => {
  const change = await plan([manifest('client', 'client', [{ componentId: 'service', range: ">=2.0.0 <3.0.0-0", host: 'service' }]), manifest('service', 'server')], [node('one'), node('two')], [], assert)
  const server = change.targets[0]
  assert.equal(nextChangeSetTarget(change, 'one'), undefined)
  assert.throws(() => confirmChangeSetExecution(change, server, 'upgrade', completed(server), at), /dispatched/)
  server.upgrade.status = 'pending-confirmation'
  assert.throws(() => confirmChangeSetExecution(change, server, 'upgrade', { ...completed(server), id: 'unrelated' }, at), /does not match/)
  confirmChangeSetExecution(change, server, 'upgrade', completed(server), at, telemetry.observe)
  assert.equal(nextChangeSetTarget(change, 'one'), undefined, 'a receipt alone is not a health check')
  verifyChangeSetTarget(change, server, server.upgrade.record!.result, at)
  for (const nodeId of ['one', 'two']) {
    const client = nextChangeSetTarget(change, nodeId)!
    assert.equal(client.nodeId, nodeId)
    client.upgrade.status = 'pending-confirmation'
    confirmChangeSetExecution(change, client, 'upgrade', completed(client), at)
    verifyChangeSetTarget(change, client, client.upgrade.record!.result, at)
    assert.equal(client.upgrade.verification, undefined, 'the pre-result heartbeat cannot confirm a client commit')
    verifyChangeSetTarget(change, client, client.upgrade.record!.result, later)
  }
  refreshChangeSetStatus(change, later)
  assert.equal(change.status, 'observing')
  assert.equal(change.validationGate.startedAt, later)
  assert.equal(change.validationGate.operations, 0, 'installation success does not invent a business verdict')
  assert.throws(() => confirmChangeSetExecution(change, server, 'upgrade', { ...completed(server), status: 'failed', installation: undefined, result: undefined, error: 'late change' }, later), /terminal operation result/)
  await telemetry.shutdown()
  })
})

flowTest('failed upgrades recover in reverse dependency order and retain unknown or failed recovery evidence', { category: 'business' }, async flow => {
  const { setupTelemetry } = await import('../../../../../observability/telemetry/src/telemetry.js')
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'change-set-recovery', emit: record => { records.push(record) } })
  await observedOperation(flow, () => records, { name: 'control.change-set.confirm', componentId: 'client', terminal: 'ok',
    event: 'control.change-set.confirmed', attributes: { phase: 'upgrade', status: 'failed' } }, async (assert: Assertions) => {
  const change = await plan([manifest('client', 'client', [{ componentId: 'service', range: ">=2.0.0 <3.0.0-0", host: 'service' }]), manifest('service', 'server'), manifest('untouched', 'client')], [node('one')], [], assert)
  const server = change.targets.find(target => target.role === 'server')!
  const client = change.targets.find(target => target.componentId === 'client')!
  server.upgrade.status = client.upgrade.status = 'pending-confirmation'
  confirmChangeSetExecution(change, server, 'upgrade', completed(server), at)
  verifyChangeSetTarget(change, server, server.upgrade.record!.result, at)
  confirmChangeSetExecution(change, client, 'upgrade', { ...client.upgrade.operation, status: 'failed', createdAt: at, updatedAt: at, error: 'worker initialization failed' }, at, telemetry.observe)
  assert.equal(change.phase, 'restore')
  assert.equal(change.targets.find(target => target.componentId === 'untouched')!.restore, undefined)
  assert.equal(nextChangeSetTarget(change), client, 'restore the dependent before its service')
  const snapshot = structuredClone(change)
  startRestoration(change, later, 'repeat failure')
  assert.deepEqual(change, snapshot, 'repeated failure preserves original recovery identities')
  client.restore!.status = 'pending-confirmation'
  confirmChangeSetExecution(change, client, 'restore', { ...client.restore!.operation, status: 'failed', createdAt: at, updatedAt: at, error: 'resource cleanup failed' }, later)
  refreshChangeSetStatus(change, later)
  assert.equal(change.status, 'rollback-failed')
  assert.equal(nextChangeSetTarget(change), undefined, 'a failed dependent prevents destructive dependency recovery')
  assert.equal(server.restore!.status, 'planned')
  assert.equal(client.upgrade.error, 'worker initialization failed')
  const unknown = await plan([manifest('service', 'server')], [], [], assert)
  unknown.targets[0].upgrade.status = 'pending-confirmation'
  startRestoration(unknown, at)
  refreshChangeSetStatus(unknown, later)
  assert.equal(unknown.status, 'pending-confirmation')
  assert.equal(nextChangeSetTarget(unknown), undefined)
  assert.ok(holdsChangeSetTargets(unknown), 'an uncertain execution never relinquishes target ownership')
  await telemetry.shutdown()
  })
})

caseTest('business Trace respects node, release, version and operation boundaries and never requests automatic restoration', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const change = await plan([manifest('client', 'client')], ['one', 'two', 'missing'].map(id => node(id)))
  for (const target of change.targets) { target.upgrade.status = 'pending-confirmation'; confirmChangeSetExecution(change, target, 'upgrade', completed(target), at); verifyChangeSetTarget(change, target, target.upgrade.record!.result, later) }
  refreshChangeSetStatus(change, later)
  const record = (nodeId: string, operationId: string, status: 'ok' | 'error' = 'ok', version = '2.0.0', releaseId = change.releaseId): TelemetryRecord => ({ nodeId, operationId, status, traceId: 'shared', spanId: nodeId + operationId, name: 'business.call', componentId: 'client', version, startedAt: later, endedAt: later, attributes: { 'release.id': releaseId, 'result.outcome': 'done' } })
  const records = [record('one', 'one'), record('two', 'two'), record('server', 'two', 'error'), record('server', 'unrelated', 'error'), record('outside', 'one', 'error'), record('one', 'old', 'error', '1.0.0'), record('server', 'one', 'error', '2.0.0', 'scope@1.0.0'), { ...record('server', 'one', 'error'), traceId: 'different' }]
  const before = structuredClone({ change, records })
  for (const evidence of [records, [...records].reverse()]) {
    const view = projectChangeSet(change, evidence)
    checkpoint.deepEqual(changeSetObservation(change, evidence), { status: view.status, error: view.error, traceGate: view.traceGate, validationGate: view.validationGate })
    view.targets[0].upgrade.operation.version = '99.0.0'
    checkpoint.notEqual(change.targets[0].upgrade.operation.version, '99.0.0', 'public views remain detached from durable targets')
    checkpoint.deepEqual(view.traceGate, { required: 3, passed: 1, failed: 1 })
    checkpoint.equal(view.status, 'paused')
  }
  const componentTagged = records.map(record => record.attributes?.['release.id'] === change.releaseId ? { ...record, attributes: { ...record.attributes, 'release.id': 'client@' + record.version } } : record)
  checkpoint.deepEqual(projectChangeSet(change, componentTagged).traceGate, { required: 3, passed: 1, failed: 1 })
  checkpoint.deepEqual({ change, records }, before)
  checkpoint.equal(change.phase, 'upgrade')
  checkpoint.ok(change.targets.every(target => target.restore === undefined))
  change.status = 'completed'
  change.validationGate = { ...change.validationGate, operations: 1, passed: 1, acceptedAt: later }
  change.traceGate.passed = 2
  const accepted = projectChangeSet(change, records)
  checkpoint.equal(accepted.status, 'completed')
  checkpoint.equal(accepted.validationGate.passed, 1)
  checkpoint.equal(accepted.traceGate.failed, 0)
  checkpoint.equal('createdBy' in accepted, false)
  checkpoint.equal('creationRequest' in accepted, false)
})

for (const role of ['client', 'server'] as const) for (const outcome of ['healthy', 'critical', 'replaced'] as const) flowTest(`${role} restoration verifies installations before group readiness and preserves ${outcome} final evidence`, { category: 'business' }, async flow => {
  const { setupTelemetry } = await import('../../../../../observability/telemetry/src/telemetry.js')
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: `change-set-${role}-${outcome}`, emit: record => { records.push(record) } })
  await observedOperation(flow, () => records, { name: 'control.change-set.verify', componentId: 'dependent', terminal: 'ok',
    event: 'control.change-set.verified', attributes: { phase: 'restore', status: outcome === 'healthy' ? 'verified' : 'failed' } }, async (assert: Assertions) => {
  const releases = [manifest('dependent', role, [{ componentId: 'dependency', range: ">=2.0.0 <3.0.0-0" }]), manifest('dependency', role)]
  const baseline = [installed('dependent'), installed('dependency')]
  let change = await plan(releases, role === 'client' ? [node('one', baseline)] : [], role === 'server' ? baseline : [], assert)
  for (const target of change.targets) {
    target.upgrade.status = 'pending-confirmation'
    confirmChangeSetExecution(change, target, 'upgrade', completed(target), at)
  }
  startRestoration(change, later, 'third component failed')
  const dependent = nextChangeSetTarget(change)!
  assert.equal(dependent.componentId, 'dependent')
  dependent.restore!.status = 'pending-confirmation'
  confirmChangeSetExecution(change, dependent, 'restore', completed(dependent, 'restore'), at)
  verifyChangeSetTarget(change, dependent, { ...dependent.restore!.record!.result!, health: 'critical', lastError: 'requires dependency@1.0.0' }, later)
  assert.equal(dependent.restore!.installationVerification!.status, 'verified')
  assert.equal(dependent.restore!.verification, undefined, 'a transient dependency mismatch must not commit a failed readiness verdict')
  refreshChangeSetStatus(change, later)
  assert.equal(change.status, 'rolling-back')
  change = JSON.parse(JSON.stringify(change))
  const dependency = nextChangeSetTarget(change)!
  assert.equal(dependency.componentId, 'dependency', 'durable installation evidence permits the next recovery after restart')
  dependency.restore!.status = 'pending-confirmation'
  confirmChangeSetExecution(change, dependency, 'restore', completed(dependency, 'restore'), at)
  verifyChangeSetTarget(change, dependency, dependency.restore!.record!.result, later)
  const final = nextChangeSetTarget(change)!
  assert.equal(final.componentId, 'dependent')
  const actual = structuredClone(final.restore!.record!.result!)
  if (outcome === 'critical') { actual.health = 'critical'; actual.lastError = 'dependency remains unavailable' }
  if (outcome === 'replaced') actual.installation!.operationId = 'unrelated-release'
  verifyChangeSetTarget(change, final, actual, later, telemetry.observe)
  refreshChangeSetStatus(change, later)
  assert.equal(change.status, outcome === 'healthy' ? 'rolled-back' : 'rollback-failed')
  assert.equal(final.restore!.verification!.status, outcome === 'healthy' ? 'verified' : 'failed')
  assert.equal(nextChangeSetTarget(change), undefined)
  await telemetry.shutdown()
  })
})
