// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'

import { visibleNodes, type FleetNode } from '../../../../operations/devices/src/fleet/index.js'
import { rolloutTargets, visibleRollout, type DeliveryRollout } from '../../../../operations/applications/deployment/src/delivery/index.js'
import { coreOperations, reconcileUpdateOperations, recoveryOperations, type ManagedOperation } from '../../../../operations/applications/src/operations/index.js'
import { businessOperations, evidenceOperations, evidenceProblems } from '../../../../observability/diagnostics/src/observability/index.js'
import type { ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

const now = Date.parse('2026-09-05T12:00:00.000Z')
const nodes: FleetNode[] = [
  { id: 'online', userId: 'admin', accountUserId: 'u1', hostname: 'one', platform: 'linux', lastSeenAt: new Date(now - 1_000).toISOString(), health: 'healthy', lifecycle: 'active', credentialHash: 'secret', components: [{ id: 'feature', type: 'feature', version: '2.0.0', health: 'healthy' }] },
  { id: 'offline', userId: 'admin', accountUserId: 'u2', hostname: 'two', platform: 'linux', lastSeenAt: new Date(now - 60_000).toISOString(), health: 'healthy', lifecycle: 'active', credentialHash: 'secret', components: [] },
  { id: 'revoked', userId: 'admin', hostname: 'three', platform: 'linux', lastSeenAt: new Date(now).toISOString(), health: 'offline', lifecycle: 'revoked', credentialHash: 'secret', components: [] },
]

flowTest('Control fleet exposes device state without credentials', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.fleet.visible', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    projected: { event: 'control.fleet.projected', attributes: { visible: 2, offline: 1 } },
  } })
  await observed.checkpoint('projected', (checkpoint: Assertions) => observed.run(() => {
  const visible = visibleNodes(nodes, now, 35_000, telemetry.context.observe)
  checkpoint.deepEqual(visible.map(node => [node.id, node.health]), [['online', 'healthy'], ['offline', 'offline']])
  checkpoint.equal('credentialHash' in visible[0], false)
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('Control delivery owns target selection and rollout convergence', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const rollout: DeliveryRollout = { id: 'r1', componentId: 'feature', version: '2.0.0', nodeIds: ['online', 'offline', 'revoked'], status: 'active', createdAt: new Date(now).toISOString(), createdBy: 'admin' }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.delivery.rollout', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    convergence: { event: 'control.delivery.convergence', attributes: { rolloutId: 'r1', total: 2, applied: 1, offline: 1 } },
  } })
  await observed.checkpoint('convergence', (checkpoint: Assertions) => observed.run(() => {
  checkpoint.deepEqual(rolloutTargets(rollout, nodes).map(node => node.id), ['online', 'offline'])
  checkpoint.deepEqual(visibleRollout(rollout, nodes, now, 35_000, telemetry.context.observe).convergence, { total: 2, applied: 1, pending: 0, offline: 1, failed: 0 })
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('Control operations separates Core work from Daemon recovery and commits observed update outcomes', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const operations: ManagedOperation[] = [
    { id: 'normal', nodeId: 'online', kind: 'diagnose', createdAt: new Date(now).toISOString(), status: 'pending', createdBy: 'admin' },
    { id: 'repair', nodeId: 'online', kind: 'restart-core', createdAt: new Date(now).toISOString(), status: 'pending', createdBy: 'admin' },
    { id: 'update', nodeId: 'online', kind: 'update-component', componentId: 'feature', version: '2.0.0', createdAt: new Date(now).toISOString(), status: 'pending', createdBy: 'admin' },
  ]
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.operations.reconcile', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    reconciled: { event: 'control.operations.reconciled', attributes: { 'target.nodeId': 'online', changed: true } },
  } })
  await observed.checkpoint('reconciled', (checkpoint: Assertions) => observed.run(() => {
  checkpoint.deepEqual(coreOperations(operations, 'online').map(operation => operation.id), ['normal'])
  checkpoint.deepEqual(recoveryOperations(operations, 'online').map(operation => operation.id), ['repair'])
  checkpoint.equal(reconcileUpdateOperations(operations, nodes[0], new Date(now).toISOString(), telemetry.context.observe), true)
  checkpoint.equal(reconcileUpdateOperations(operations, nodes[0], new Date(now).toISOString()), false)
  checkpoint.equal(operations[2].status, 'succeeded')
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('Control observability derives recovery, problems, and business outcome from durable records', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const record = (name: string, status: TelemetryRecord['status'], second: number, attributes?: TelemetryRecord['attributes']): TelemetryRecord => ({
    kind: name === 'business.call' ? 'span' : 'event', operationId: 'op1', traceId: '0'.repeat(32), spanId: String(second).padStart(16, '0'), name,
    startedAt: `2026-09-05T12:00:0${second}.000Z`, endedAt: `2026-09-05T12:00:0${second}.500Z`, status,
    nodeId: 'online', componentId: 'feature', version: '2.0.0', attributes,
    ...(status === 'error' ? { error: { type: 'Error', message: 'failed' } } : {}),
  })
  const records = [
    record('business.call', 'ok', 1, { 'operation.id': 'op1', 'result.outcome': 'done' }),
    record('operation.failed', 'error', 2, { name: 'business.call' }),
    record('operation.completed', 'ok', 3, { name: 'business.call' }),
    { ...record('diagnostic.snapshot', 'error', 4), kind: 'snapshot' as const },
  ]
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.observability.derive', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    derived: { event: 'control.observability.derived', attributes: { records: 4, operations: 1 } },
  } })
  await observed.checkpoint('derived', (checkpoint: Assertions) => observed.run(() => {
  const evidence = evidenceOperations(records, telemetry.context.observe)
  checkpoint.equal(evidence[0].status, 'recovered')
  checkpoint.equal(evidenceProblems(evidence)[0].status, 'recovered')
  checkpoint.equal(businessOperations(records)[0].outcome?.outcome, 'done')
  }))
  await telemetry.context.fiber.dispose()
})

caseTest('delivery confirms only matching operation evidence and distinguishes rollback completion from uncertainty', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { confirmedDeployment } = await import('../../../../operations/applications/deployment/src/delivery/index.js')
  const operation = { id: 'rollback', componentId: 'server-plugin', action: 'rollback' as const, version: '1.0.0', sha256: 'a'.repeat(64) }
  const deployment = { id: operation.id, componentId: operation.componentId, toVersion: operation.version, operation, status: 'pending-confirmation' as const, createdAt: new Date(now).toISOString() }
  const record = { ...operation, status: 'completed' as const, createdAt: deployment.createdAt, updatedAt: deployment.createdAt, result: { id: operation.componentId, version: operation.version, health: 'healthy' as const, type: 'feature' as const } }
  checkpoint.equal(confirmedDeployment(deployment, record).status, 'rolled-back')
  for (const change of [{ id: 'other' }, { componentId: 'other' }, { version: '2.0.0' }, { sha256: 'b'.repeat(64) }, { action: 'upgrade' as const }]) {
    checkpoint.throws(() => confirmedDeployment(deployment, { ...record, ...change }), /does not match/)
  }
  checkpoint.throws(() => confirmedDeployment(deployment, { ...record, result: { ...record.result, version: '2.0.0' } }), /does not match/)
  checkpoint.equal(confirmedDeployment(deployment, { ...record, status: 'pending-confirmation', result: undefined }).status, 'pending-confirmation')
  checkpoint.equal(deployment.status, 'pending-confirmation', 'projection cannot mutate the Store before its owner commits')
})

caseTest('evidence recovery requires matching completion for every failed execution and affected node', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const failure: TelemetryRecord = { kind: 'event', operationId: 'repair', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), nodeId: 'one', componentId: 'core', version: '2.0.0', name: 'operation.failed', status: 'error', startedAt: '2026-09-05T12:00:00.000Z', endedAt: '2026-09-05T12:00:00.001Z', attributes: { name: 'core.restart' }, error: { type: 'Error', message: 'failed' } }
  const success: TelemetryRecord = { ...failure, name: 'operation.completed', status: 'ok', error: undefined, spanId: 'c'.repeat(16), endedAt: '2026-09-05T12:00:00.002Z' }
  const status = (records: TelemetryRecord[]) => evidenceProblems(evidenceOperations(records))[0].status
  checkpoint.equal(status([failure, success]), 'recovered')
  for (const change of [{ nodeId: 'two' }, { componentId: 'other' }, { operationId: 'other' }, { version: '3.0.0' }, { name: 'operation.started' }, { name: 'health-check.passed' }, { attributes: { name: 'unrelated.work' } }, { endedAt: failure.endedAt }]) {
    const records = [failure, { ...success, ...change }]
    checkpoint.equal(status(records), 'open', JSON.stringify(change))
    checkpoint.equal(evidenceOperations(records).find(item => item.records.includes(failure))?.status, 'failed')
  }
  const secondFailure = { ...failure, operationId: 'second', nodeId: 'two', endedAt: '2026-09-05T12:00:00.003Z' }
  checkpoint.equal(status([failure, success, secondFailure]), 'open', 'one recovered node cannot close another failure')
  checkpoint.equal(status([secondFailure, failure, success]), 'open', 'aggregation must not depend on input order')
  checkpoint.equal(status([failure, success, { ...secondFailure, operationId: failure.operationId }]), 'open', 'shared operation identity cannot hide a failed target')
  checkpoint.equal(status([failure, { ...success, traceId: 'd'.repeat(32) }]), 'recovered', 'durable operation identity can correlate distinct traces')
})

caseTest('evidence without matching terminal records stays pending even when every received stage succeeded', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const started: TelemetryRecord = { kind: 'event', operationId: 'work', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), nodeId: 'one', componentId: 'core', version: '2.0.0', name: 'operation.started', status: 'ok', startedAt: '2026-09-05T12:00:00.000Z', endedAt: '2026-09-05T12:00:00.000Z', attributes: { name: 'work.run' } }
  const completed = { ...started, name: 'operation.completed', endedAt: '2026-09-05T12:00:01.000Z' }
  const status = (records: TelemetryRecord[]) => evidenceOperations(records)[0].status
  for (const records of [[started], [{ ...started, name: 'work.stage' }], [{ ...started, kind: 'snapshot' as const }], [started, { ...completed, attributes: { name: 'different.call' } }], [started, { ...completed, nodeId: 'two' }], [completed, { ...started, startedAt: '2026-09-05T12:00:02.000Z' }]]) {
    checkpoint.equal(status(records), 'pending-confirmation')
    checkpoint.equal(businessOperations(records)[0].status, 'pending-confirmation')
  }
  checkpoint.equal(status([started, completed]), 'completed')
  checkpoint.equal(status([{ ...completed, kind: 'span', name: 'http.request', operationId: undefined }]), 'completed', 'a finished ordinary Trace span is terminal evidence for that request')
  checkpoint.equal(status([completed]), 'completed', 'explicit completion can survive loss of a start event')
  checkpoint.equal(status([{ ...completed, name: 'update.completed' }]), 'completed')
  checkpoint.equal(status([started, { ...completed, status: 'error' }]), 'failed')
})

caseTest('recovery recognizes explicit rollback targets and a different Core that passed readiness', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const failure: TelemetryRecord = { kind: 'event', operationId: 'update', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), nodeId: 'one', componentId: 'core', version: '3.0.0', name: 'operation.failed', status: 'error', startedAt: '2026-09-05T12:00:00.000Z', endedAt: '2026-09-05T12:00:00.001Z', attributes: { name: 'plugin.release' } }
  const recovered: TelemetryRecord = { ...failure, name: 'update.rolled-back', version: '1.0.0', status: 'ok', endedAt: '2026-09-05T12:00:01.000Z', attributes: { failedVersion: '3.0.0', rollbackOperationId: 'rollback-command' } }
  const status = (failed: TelemetryRecord, success: TelemetryRecord) => evidenceOperations([failed, success]).find(item => item.records.includes(failed))!.status
  checkpoint.equal(status(failure, recovered), 'recovered')
  const mismatches: Partial<TelemetryRecord>[] = [{ attributes: {} }, { attributes: { failedVersion: '2.0.0', rollbackOperationId: 'rollback-command' } }, { operationId: 'different' }, { nodeId: 'different' }]
  for (const change of mismatches) checkpoint.equal(status(failure, { ...recovered, ...change }), 'failed')
  const exited = { ...failure, name: 'process.exited', attributes: { childPid: 123 } }
  const ready = { ...recovered, name: 'process.ready', version: '3.0.0', attributes: { childPid: 456 } }
  checkpoint.equal(status(exited, ready), 'recovered')
  checkpoint.equal(status(exited, { ...ready, attributes: { childPid: 123 } }), 'failed')
  checkpoint.equal(status(exited, { ...ready, name: 'process.started' }), 'failed')
})


caseTest('release details correlate target business verdicts and Service calls without borrowing unrelated evidence', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const { releaseEvidence } = await import('../../../../observability/diagnostics/src/observability/index.js')
  const at = new Date(now).toISOString()
  const feature = { releaseId: 'change-set:release', scopeId: 'sample', createdAt: at, components: [{ release: { componentId: 'client' } }, { release: { componentId: 'server' } }], targets: [{ nodeId: 'target', componentId: 'client', upgrade: { operation: { version: '2.0.0' } } }, { nodeId: 'server', componentId: 'server', upgrade: { operation: { version: '2.1.0' } } }] } as import('../../../../observability/diagnostics/contracts/release-evidence.js').ReleaseEvidenceQuery
  const anchor: TelemetryRecord = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), operationId: 'business-call', nodeId: 'target', componentId: 'client', version: '2.0.0', name: 'business.call', startedAt: at, endedAt: at, status: 'ok', attributes: { 'release.id': 'sample@2.0.0' } }
  const verdict = { ...anchor, name: 'validation.evaluated', attributes: { verdict: 'pass' } }
  const server = { ...anchor, nodeId: 'server', componentId: 'server', version: '2.1.0' }
  const excluded = [
    { ...anchor, operationId: 'old', startedAt: '2000-01-01T00:00:00.000Z' },
    { ...anchor, operationId: 'wrong-version', attributes: { 'release.id': 'sample@1.0.0' } },
    { ...anchor, nodeId: 'unselected' },
    { ...server, operationId: 'other-call' },
    { ...server, traceId: 'c'.repeat(32) },
    { ...verdict, operationId: 'unbound-verdict' },
  ]
  const deployment = { ...server, operationId: 'deployment', traceId: 'd'.repeat(32) }
  checkpoint.deepEqual(releaseEvidence(feature, new Set(['deployment']), [...excluded, anchor, verdict, server, deployment]), [anchor, verdict, server, deployment])
  checkpoint.deepEqual(releaseEvidence(feature, new Set(), [verdict, server]), [], 'without a target release anchor, a verdict or server trace cannot invent a business association')
})

flowTest('delivery freezes rollback archive identity and rejects invalid deployment plans before execution', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const { prepareServerDeployment, DeliveryPlanningError } = await import('../../../../operations/applications/deployment/src/delivery/index.js')
  const current = { id: 'server', type: 'feature' as const, version: '2.0.0', health: 'healthy' as const, previousVersion: '1.0.0', previousSha256: 'a'.repeat(64) }
  const input = { operationId: 'rollback', componentId: 'server', action: 'rollback' as const }
  const noCatalog = async (): Promise<never> => { throw new Error('rollback must use the Service archive') }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.delivery.prepare', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    prepared: { event: 'control.delivery.prepared', attributes: { 'target.componentId': 'server', action: 'rollback', version: '1.0.0' } },
  } })
  await observed.checkpoint('prepared', async (checkpoint: Assertions) => observed.run(async () => {
  const prepared = await prepareServerDeployment(input, current, noCatalog, telemetry.context.observe)
  current.previousVersion = '0.9.0'
  current.previousSha256 = 'b'.repeat(64)
  checkpoint.equal(prepared.deployment.operation?.version, '1.0.0')
  checkpoint.equal(prepared.deployment.operation?.sha256, 'a'.repeat(64))
  checkpoint.equal(prepared.manifest, undefined)
  await checkpoint.rejects(prepareServerDeployment({ ...input, version: '1.0.0' }, current, noCatalog), (error: unknown) => error instanceof DeliveryPlanningError && error.reason === 'conflict')
  await checkpoint.rejects(prepareServerDeployment(input, { ...current, previousSha256: undefined }, noCatalog), (error: unknown) => error instanceof DeliveryPlanningError && error.reason === 'invalid-artifact')
  await checkpoint.rejects(prepareServerDeployment({ ...input, action: 'upgrade', version: '3.0.0' }, current, async () => ({ manifest: { componentId: 'server', version: '3.0.0', hostApi: 'server-v1', artifact: 'artifact.json', publisher: 'test', sha256: 'c'.repeat(64) }, artifact: async () => Buffer.from('corrupt') })), /sha256 mismatch/)
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('delivery waits for the durable intent and reports an unknown Service result without repeating execution', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const { prepareServerDeployment, startServerDeployment } = await import('../../../../operations/applications/deployment/src/delivery/index.js')
  const prepared = await prepareServerDeployment({ operationId: 'rollback', componentId: 'server', action: 'rollback' }, { id: 'server', type: 'feature', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', previousSha256: 'a'.repeat(64) }, async () => { throw new Error('unexpected catalog read') })
  let executions = 0
  let confirmations = 0
  let durable = false
  const disconnected = new Error('connection lost after execution')
  const capabilities = {
    commit: async () => { throw new Error('disk full') },
    execute: async () => { executions++; throw disconnected },
    confirm: async (deployment: typeof prepared.deployment, record?: unknown, error?: unknown) => {
      confirmations++
      return deployment
    },
  }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.delivery.start', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    started: { event: 'control.delivery.started', attributes: { 'target.componentId': 'server', status: 'pending-confirmation' } },
  } })
  await observed.checkpoint('started', async (checkpoint: Assertions) => observed.run(async () => {
  await checkpoint.rejects(startServerDeployment(capabilities), /disk full/)
  checkpoint.equal(executions, 0)
  checkpoint.equal(confirmations, 0)
  let release!: () => void
  const committed = new Promise<void>(resolve => { release = resolve })
  const running = startServerDeployment({ ...capabilities, commit: async () => { await committed; durable = true; return prepared } }, telemetry.context.observe)
  await new Promise(resolve => setImmediate(resolve))
  checkpoint.equal(executions, 0)
  release()
  checkpoint.equal((await running).status, 'pending-confirmation')
  checkpoint.equal(durable, true)
  checkpoint.equal(executions, 1)
  checkpoint.equal(confirmations, 1)
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('delivery recovery queries frozen operation evidence and never treats a version match as confirmation', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const { prepareServerDeployment, recoverServerDeployment, confirmedDeployment } = await import('../../../../operations/applications/deployment/src/delivery/index.js')
  const { deployment } = await prepareServerDeployment({ operationId: 'frozen-rollback', componentId: 'server', action: 'rollback' }, { id: 'server', type: 'feature', version: '2.0.0', health: 'healthy', previousVersion: '1.0.0', previousSha256: 'a'.repeat(64) }, async () => { throw new Error('unexpected catalog read') })
  const intent = deployment.operation!
  const record = { ...intent, status: 'completed' as const, createdAt: deployment.createdAt, updatedAt: deployment.createdAt, result: { id: 'server', type: 'feature' as const, version: '1.0.0', health: 'healthy' as const } }
  let queries = 0
  let confirmations = 0
  const capabilities = {
    query: async (id: string) => { if (id !== intent.id) throw new Error('unexpected operation identity'); queries++; return record },
    confirm: async (pending: typeof deployment, evidence?: ComponentOperationRecord) => { confirmations++; return confirmedDeployment(pending, evidence!) },
  }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.delivery.recover', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    recovered: { event: 'control.delivery.recovered', attributes: { 'target.componentId': 'server', status: 'rolled-back' } },
  } })
  await observed.checkpoint('recovered', async (checkpoint: Assertions) => observed.run(async () => {
  const result = await recoverServerDeployment(deployment, capabilities, telemetry.context.observe)
  checkpoint.equal(result.status, 'rolled-back')
  checkpoint.equal(queries, 1)
  checkpoint.equal(confirmations, 1)
  checkpoint.equal(deployment.status, 'pending-confirmation')
  checkpoint.equal(await recoverServerDeployment(result, capabilities), result)
  checkpoint.equal(queries, 1, 'terminal records need no recovery query')
  await checkpoint.rejects(recoverServerDeployment(deployment, { ...capabilities, query: async () => ({ ...record, id: 'unrelated-operation' }) }), /does not match/)
  checkpoint.equal(confirmations, 2, 'failed evidence confirmation must not become a second confirmation with no evidence')
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('delivery recovery preserves uncertainty when the operation query is unavailable', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('teams-server')
  const { recoverServerDeployment } = await import('../../../../operations/applications/deployment/src/delivery/index.js')
  const deployment = { id: 'unknown', componentId: 'server', toVersion: '1.0.0', createdAt: new Date(now).toISOString(), status: 'pending-confirmation' as const }
  const failure = new Error('Service operation evidence unavailable')
  let queries = 0
  let confirmations = 0
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'control.delivery.recover', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    uncertain: { event: 'control.delivery.recovered', attributes: { 'target.componentId': 'server', status: 'pending-confirmation' } },
  } })
  await observed.checkpoint('uncertain', async (checkpoint: Assertions) => observed.run(async () => {
  const result = await recoverServerDeployment(deployment, {
    query: async () => { queries++; throw failure },
    confirm: async (pending, record, error) => {
      confirmations++
      if (record !== undefined || error !== failure) throw new Error('unexpected recovery evidence')
      return { ...pending, error: failure.message }
    },
  }, telemetry.context.observe)
  checkpoint.equal(result.status, 'pending-confirmation')
  checkpoint.equal(result.error, failure.message)
  checkpoint.equal(queries, 1)
  checkpoint.equal(confirmations, 1)
  }))
  await telemetry.context.fiber.dispose()
})

caseTest('Control business action selection does not depend on asynchronous host span completion order', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const span = (name: string, attributes: TelemetryRecord['attributes'], second: number): TelemetryRecord => ({
    kind: 'span', operationId: 'provider-call', traceId: 'a'.repeat(32), spanId: String(second).padStart(16, '0'),
    name, status: 'ok', nodeId: 'client', componentId: 'agent-management', version: '1.0.0',
    startedAt: '2026-09-07T00:00:00.000Z', endedAt: `2026-09-07T00:00:0${second}.000Z`,
    attributes: { 'operation.id': 'provider-call', ...attributes },
  })
  for (const hostEndsFirst of [true, false]) {
    const host = span('plugin.call', {}, hostEndsFirst ? 1 : 3)
    const business = span('agent.provider.disable', { 'business.scope': 'agent-management', 'component.role': 'client', 'result.outcome': 'disabled', 'result.stateScope': 'process' }, 2)
    const service = span('service.detail', { 'business.scope': 'agent-management', 'component.role': 'server', 'result.outcome': 'queried' }, 1)
    for (const records of [[host, business, service], [service, business, host]]) {
      checkpoint.equal(businessOperations(records)[0].action, 'agent.provider.disable')
      checkpoint.deepEqual(businessOperations(records)[0].outcome, { outcome: 'disabled', stateScope: 'process' })
    }
    checkpoint.equal(businessOperations([host])[0].action, 'plugin.call', 'unlabelled evidence is not renamed into a claimed business result')
  }
})
