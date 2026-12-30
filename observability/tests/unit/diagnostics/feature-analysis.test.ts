// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { analyzeBusinessInstances, businessInstances, checkedFeatureCatalog, featureCatalog, featurePathId, summarizeFeatures, type FeaturePathContract, type ObservedFeaturePath } from '../../../diagnostics/src/feature-analysis.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { compareFeatureCatalogCoverage, featureCoverageGaps, generateFeatureCatalog, mergeFeatureCatalog, verifyFeatureCatalogSources } from '../../../../engineering/testing/feature-catalog.js'
import { generatedFeatureCatalog } from '../../../diagnostics/src/feature-catalog.generated.js'

const at = (offset: number) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + offset).toISOString()
const record = (operationId: string, trace: string, span: string, name: string, kind: 'span' | 'event', status: 'ok' | 'error', plan: string, offset: number, componentId = 'client-core'): TelemetryRecord => ({
  kind, operationId, traceId: trace.repeat(32), spanId: span.repeat(16), name, startedAt: at(offset), endedAt: at(offset + (kind === 'span' ? 9 : 0)), status,
  nodeId: 'node-1', componentId, version: componentId === 'client-core' ? '2.1.0' : '2.0.0', attributes: { 'update.plan_id': plan, ...(name.startsWith('operation.') ? { name: operationId === 'root' ? 'feature.root' : 'feature.child' } : {}) },
  ...(kind === 'event' ? { parentSpanId: span.repeat(16) } : {}), ...(status === 'error' ? { error: { type: 'Error', message: 'health failed' } } : {}),
})

const completedRecords = (plan = 'plan-1', offset = 0): TelemetryRecord[] => [
  record('root', '1', 'a', 'feature.root', 'span', 'ok', plan, offset),
  record('root', '1', 'a', 'operation.started', 'event', 'ok', plan, offset + 1),
  record('root', '1', 'a', 'root.accepted', 'event', 'ok', plan, offset + 2),
  record('root', '1', 'a', 'operation.completed', 'event', 'ok', plan, offset + 3),
  record('child', '2', 'b', 'feature.child', 'span', 'ok', plan, offset + 4, 'client-daemon'),
  record('child', '2', 'b', 'operation.started', 'event', 'ok', plan, offset + 5, 'client-daemon'),
  record('child', '2', 'b', 'child.ready', 'event', 'ok', plan, offset + 6, 'client-daemon'),
  record('child', '2', 'b', 'operation.completed', 'event', 'ok', plan, offset + 7, 'client-daemon'),
]

const path = (outcome: 'completed' | 'failed' | 'recovered' | 'pending', operations: FeaturePathContract['operations']): FeaturePathContract => {
  const normalized = { actor: 'admin' as const, trigger: 'interactive' as const, outcome, operations }
  return { id: featurePathId('component-upgrade', normalized), sources: [{ file: 'observability/tests/unit/diagnostics/feature-analysis.test.ts', scenario: outcome }], ...normalized }
}
const catalog = featureCatalog([{ id: 'component-upgrade', paths: [path('completed', [
  { name: 'feature.root', componentId: 'client-core', terminal: 'ok', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] },
  { name: 'feature.child', componentId: 'client-daemon', terminal: 'ok', checkpoints: [{ name: 'ready', event: 'child.ready' }] },
])]}])

caseTest('business identities join explicit cross-Trace operations without merging nearby businesses', { category: 'unit', reason: 'Deterministic identity connectivity is the counting boundary for feature analysis.' }, () => {
  const records = [...completedRecords('plan-1'), ...completedRecords('plan-2', 20).map(value => ({ ...value, operationId: `${value.operationId}-2` }))]
  const instances = businessInstances(records)
  assert.equal(instances.length, 2)
  assert.deepEqual(instances.map(instance => instance.identity), [{ kind: 'update.plan_id', id: 'plan-1' }, { kind: 'update.plan_id', id: 'plan-2' }])
  assert.equal(instances[0].records.length, 8)
})

caseTest('separate features in one trace keep their own observations', {
  category: 'unit', reason: 'A shared trace is not a business identity for unrelated root operations.',
}, () => {
  const featureA = path('completed', [{ name: 'a.root', componentId: 'client-core', terminal: 'ok', checkpoints: [{ name: 'ready', event: 'a.ready' }] }])
  const featureB = path('completed', [{ name: 'b.root', componentId: 'client-core', terminal: 'ok', checkpoints: [{ name: 'ready', event: 'b.ready' }] }])
  const twoFeatures = featureCatalog([{ id: 'feature-a', paths: [featureA] }, { id: 'feature-b', paths: [featureB] }])
  const base = { traceId: 'a'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', status: 'ok' as const,
    startedAt: at(0), endedAt: at(9), attributes: {} }
  const records: TelemetryRecord[] = [
    { ...base, kind: 'span', spanId: 'a'.repeat(16), operationId: 'a-op', name: 'a.root' },
    { ...base, kind: 'event', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), operationId: 'a-op', name: 'a.ready', startedAt: at(1), endedAt: at(1) },
    { ...base, kind: 'span', spanId: 'b'.repeat(16), operationId: 'b-op', name: 'b.root' },
    { ...base, kind: 'event', spanId: 'b'.repeat(16), parentSpanId: 'b'.repeat(16), operationId: 'b-op', name: 'b.ready', startedAt: at(1), endedAt: at(1) },
  ]
  const analyses = analyzeBusinessInstances(records, twoFeatures)
  assert.equal(analyses.length, 2)
  assert.deepEqual(analyses.map(analysis => analysis.featureId).sort(), ['feature-a', 'feature-b'])
  const summaries = summarizeFeatures(analyses, twoFeatures.features)
  assert.deepEqual(summaries.map(summary => [summary.featureId, summary.observed, summary.outcomes.completed]).sort(), [['feature-a', 1, 1], ['feature-b', 1, 1]])
})

caseTest('trace linking joins nested child operations without merging unrelated roots', {
  category: 'unit', reason: 'Only parent-linked operations inherit a strong business identity from the same trace.',
}, () => {
  const base = { traceId: 'c'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', status: 'ok' as const,
    startedAt: at(0), endedAt: at(9), attributes: {} }
  const strong = { ...base, kind: 'span' as const, spanId: 'a'.repeat(16), operationId: 'strong-op', name: 'strong.root', attributes: { 'business.instance.id': 'biz-strong' } }
  const child = { ...base, kind: 'span' as const, spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), operationId: 'child-op', name: 'child.op' }
  const unrelated = { ...base, kind: 'span' as const, spanId: 'd'.repeat(16), operationId: 'other-op', name: 'other.root' }
  const linked = businessInstances([strong, child, unrelated])
  assert.equal(linked.length, 2)
  assert.deepEqual(linked.map(instance => instance.records.map(record => record.operationId).sort()).sort(),
    [['child-op', 'strong-op'], ['other-op']])
})

caseTest('catalog matching selects the latest terminal attempt across completed, failed and recovered paths', {
  category: 'unit', reason: 'Retries and later failures or recoveries must resolve to the latest matching attempt.',
}, () => {
  const ok = (event: string) => ({ name: 'feature.root', componentId: 'client-core', terminal: 'ok' as const, checkpoints: [{ name: event, event }] })
  const multi = featureCatalog([{ id: 'component-upgrade', paths: [
    path('completed', [ok('root.accepted')]),
    path('failed', [ok('root.rejected')]),
    path('recovered', [ok('root.recovered')]),
  ]}])
  const attempt = (trace: string, event: string, plan: string, offset: number) => {
    const stamp = trace.repeat(32), span = trace.repeat(16)
    return [
      { ...record('root', trace, trace, 'feature.root', 'span', 'ok', plan, offset), operationId: `op-${trace}-${offset}` },
      { ...record('root', trace, trace, 'operation.started', 'event', 'ok', plan, offset + 1), operationId: `op-${trace}-${offset}`, traceId: stamp, spanId: span, parentSpanId: span },
      { ...record('root', trace, trace, event, 'event', 'ok', plan, offset + 2), operationId: `op-${trace}-${offset}`, traceId: stamp, spanId: span, parentSpanId: span },
      { ...record('root', trace, trace, 'operation.completed', 'event', 'ok', plan, offset + 3), operationId: `op-${trace}-${offset}`, traceId: stamp, spanId: span, parentSpanId: span },
    ]
  }
  const plans = (entries: Array<[string, string, number]>) => entries.flatMap(([trace, event, offset], index) =>
    attempt(trace, event, `plan-${index}`, offset).map(item => ({ ...item, attributes: { ...item.attributes, 'execution.request.id': 'retry-request' } })))
  const recoveredThenFailed = analyzeBusinessInstances(plans([['1', 'root.recovered', 0], ['2', 'root.rejected', 20]]), multi)
  assert.equal(recoveredThenFailed.length, 1)
  assert.equal(recoveredThenFailed[0]!.status, 'failed')
  const completedFailedRecovered = analyzeBusinessInstances(plans([['1', 'root.accepted', 0], ['2', 'root.rejected', 20], ['3', 'root.recovered', 40]]), multi)
  assert.equal(completedFailedRecovered[0]!.status, 'recovered')
  assert.equal(completedFailedRecovered[0]!.firstFailure?.traceId, '2'.repeat(32))
})

caseTest('catalog matching and aggregation count business instances instead of spans', { category: 'unit', reason: 'Agent summaries and feature counts share the same deterministic production analysis.' }, () => {
  const analyses = analyzeBusinessInstances([...completedRecords('plan-1'), ...completedRecords('plan-2', 20).map(value => ({ ...value, operationId: `${value.operationId}-2` }))], catalog)
  assert.equal(analyses.length, 2)
  assert.ok(analyses.every(analysis => analysis.featureId === 'component-upgrade' && analysis.status === 'completed' && analysis.reachedCheckpoints.length === 2))
  const summary = summarizeFeatures(analyses)[0]
  assert.equal(summary.observed, 2)
  assert.equal(summary.outcomes.completed, 2)
  assert.equal(summary.paths[0].observed, 2)
})

caseTest('catalog matching exposes an uncovered production path instead of guessing', { category: 'unit', reason: 'Unknown paths must remain explicit when verified checkpoints are absent.' }, () => {
  const records = completedRecords().filter(value => value.name !== 'child.ready')
  const analysis = analyzeBusinessInstances(records, catalog)[0]
  assert.equal(analysis.featureId, 'component-upgrade')
  assert.equal(analysis.status, 'unmatched')
  assert.equal(analysis.pathId, undefined)
  assert.deepEqual(analysis.unmatchedOperations, [{ name: 'feature.child', componentId: 'client-daemon' }])
  const [row] = summarizeFeatures([analysis])
  assert.equal(row.observed, 1)
  assert.deepEqual(row.unmatchedStages, [{ name: 'feature.child', componentId: 'client-daemon', observed: 1 }])
})

caseTest('catalog generation merges verified paths and rejects incomplete or conflicting audits', { category: 'harness', reason: 'Generated contracts must come only from successful Trace audits with unambiguous feature ownership.' }, () => {
  const observed: ObservedFeaturePath = { featureId: 'component-upgrade', actor: 'admin', trigger: 'interactive', outcome: 'completed', operations: catalog.features[0].paths[0].operations }
  const file = 'observability/tests/unit/diagnostics/feature-analysis.test.ts'
  const scenario = (name: string, featurePaths: ObservedFeaturePath[] = [observed]) => ({ name, file: '/linux/worktree/' + file, status: 'verified', category: 'business', audit: { assertionsComplete: true, lifecycle: 'verified', featurePaths } })
  const audit = { schema: 1, exitCode: 0, selected: [file], cases: [scenario('first'), scenario('second')] }
  const generated = generateFeatureCatalog([audit])
  assert.equal(generated.features.length, 1)
  assert.equal(generated.features[0].paths.length, 1)
  assert.deepEqual(generated.features[0].paths[0].sources, [{ file, scenario: 'first' }, { file, scenario: 'second' }])
  assert.ok(generated.features[0].paths[0].operations.every(operation => operation.checkpoints.every(point => point.attributes === undefined)), 'dynamic attributes are not catalogued')
  assert.throws(() => generateFeatureCatalog([{ ...audit, exitCode: 1 }]), /complete successful/)
  assert.throws(() => generateFeatureCatalog([{ ...audit, filtered: true }]), /complete successful/)
  assert.throws(() => generateFeatureCatalog([{ ...audit, selected: ['other.test.ts'] }]), /source/)
  const removed = 'business/tests/integration/removed-suite.test.ts'
  assert.throws(() => generateFeatureCatalog([{ ...audit, selected: [removed], cases: [{ ...scenario('deleted'), file: removed }] }]), /source/)
  assert.throws(() => generateFeatureCatalog([{ ...audit, cases: [scenario('conflict', [observed, { ...observed, featureId: 'other' }])] }]), /conflicting features/)
  assert.throws(() => generateFeatureCatalog([{ ...audit, cases: [scenario('conflict-root'), scenario('other', [{ ...observed, featureId: 'other' }])] }]), /multiple features/)
  const sensitive = { ...observed, operations: observed.operations.map((operation, index) => index
    ? operation
    : { ...operation, checkpoints: [{ ...operation.checkpoints[0]!, attributes: { 'request.body': 'payload' } }] }) }
  assert.throws(() => generateFeatureCatalog([{ ...audit, cases: [scenario('sensitive', [sensitive])] }]), /sensitive data/)
  const sensitiveKey = { ...observed, operations: observed.operations.map((operation, index) => index
    ? operation
    : { ...operation, checkpoints: [{ ...operation.checkpoints[0]!, name: 'password' }] }) }
  assert.throws(() => generateFeatureCatalog([{ ...audit, cases: [scenario('sensitive-key', [sensitiveKey])] }]), /sensitive data/)
})

caseTest('catalog governance requires completed and failed paths and reports coverage shrink', {
  category: 'unit', reason: 'Coverage regressions must name removed features and paths instead of silently reducing observability.',
}, () => {
  const observed: ObservedFeaturePath = { featureId: 'component-upgrade', actor: 'admin', trigger: 'interactive', outcome: 'completed', operations: catalog.features[0].paths[0].operations }
  const file = 'observability/tests/unit/diagnostics/feature-analysis.test.ts'
  const scenario = (name: string, featurePaths: ObservedFeaturePath[] = [observed]) => ({ name, file, status: 'verified', category: 'business', audit: { assertionsComplete: true, lifecycle: 'verified', featurePaths } })
  const audit = { schema: 1, exitCode: 0, selected: [file], cases: [scenario('completed')] }
  const completedOnly = generateFeatureCatalog([audit])
  assert.deepEqual(featureCoverageGaps(completedOnly), [{ featureId: 'component-upgrade', missing: ['failed-or-recovered'] }])
  const failedPath: ObservedFeaturePath = { ...observed, outcome: 'failed' }
  const complete = generateFeatureCatalog([{ ...audit, cases: [scenario('completed'), scenario('failed', [failedPath])] }])
  assert.deepEqual(featureCoverageGaps(complete), [])
  assert.throws(() => generateFeatureCatalog([audit], complete), /coverage shrank: component-upgrade\/[a-f0-9]{16} \(failed\)/)
  const extra = featureCatalog([...complete.features, { id: 'other-feature', paths: [{ ...complete.features[0]!.paths[0]!, id: featurePathId('other-feature', { actor: 'admin', trigger: 'interactive', outcome: 'completed', operations: complete.features[0]!.paths[0]!.operations }), sources: [{ file, scenario: 'other' }] }] }])
  const change = compareFeatureCatalogCoverage(complete, extra)
  assert.deepEqual(change.addedFeatures, ['other-feature'])
  assert.deepEqual(change.removedFeatures, [])
  assert.deepEqual(compareFeatureCatalogCoverage(extra, complete).removedFeatures, ['other-feature'])
  assert.throws(() => generateFeatureCatalog([{ ...audit, cases: [scenario('completed')] }], extra), /coverage shrank: feature other-feature/)
})

caseTest('shipped catalog uses current production operations and covers business failures', { category: 'unit', reason: 'Retired tests and operations must not appear as verified coverage.' }, () => {
  const features = generatedFeatureCatalog.features
  assert.deepEqual(features.map(feature => feature.id), [
    'account-login',
    'agent-resource-install',
    'agent-resource-mcp',
    'agent-session-import',
    'agent-work-launch',
    'agent-work-session',
    'chrys-upgrade',
    'collab-icode-entry',
    'collaboration-task-create',
    'component-deploy',
    'component-deploy-prepare',
    'component-deploy-recover',
  ])
  for (const id of ['account-login', 'agent-resource-install', 'collaboration-task-create', 'component-deploy', 'agent-resource-mcp']) {
    assert.deepEqual(features.find(feature => feature.id === id)?.paths.map(path => path.outcome).sort(), ['completed', 'failed'])
  }
  const entry = features.find(feature => feature.id === 'collab-icode-entry')!
  assert.deepEqual(
    entry.paths.map(path => `${path.outcome}:${path.operations[0]!.checkpoints.map(point => point.event).join('+')}`).sort(),
    [
      'completed:collab.icode.opened',
      'failed:collab.icode.failed',
      'failed:operation.failed',
      'pending:collab.icode.unknown',
      'pending:collab.icode.waiting',
    ],
  )
  assert.equal(entry.paths.some(path => path.operations.some(operation => operation.checkpoints.some(point => point.event === 'operation.completed'))), false)
  const upgrades = features.find(feature => feature.id === 'chrys-upgrade')!.paths
  assert.ok(upgrades.every(path => path.operations[0].componentId === 'agent-adapter-icode'))
  assert.ok(upgrades.every(path => path.sources.every(source => source.file.endsWith('/icode-upgrade-feature.test.ts'))))
  assert.deepEqual(upgrades.map(path => path.outcome).sort(), ['completed', 'failed'])
  assert.deepEqual(featureCoverageGaps(generatedFeatureCatalog), [])
  assert.deepEqual(verifyFeatureCatalogSources(generatedFeatureCatalog), [])
  const missingSource = structuredClone(generatedFeatureCatalog)
  missingSource.features[0]!.paths[0]!.sources[0]!.scenario = 'deleted-scenario-name'
  missingSource.revision = featureCatalog(missingSource.features).revision
  assert.ok(verifyFeatureCatalogSources(missingSource).some(v => v.reason.includes('scenario name not found')))
  const tampered = structuredClone(generatedFeatureCatalog)
  tampered.features[0].paths[0].id = '0'.repeat(16)
  tampered.revision = featureCatalog(tampered.features).revision
  assert.throws(() => checkedFeatureCatalog(tampered), /path identity/)
  assert.equal(typeof mergeFeatureCatalog, 'function')
})

const legacyTechnicalOnlySuccessPaths = [
  'account-login/completed/accounts.login:operation.completed',
  'agent-resource-mcp/completed/agent.resources.mcp.mutate:operation.completed',
  'agent-session-import/completed/agent.session.import.execute:operation.completed',
  'agent-work-session/completed/agent.work.session.mutate:operation.completed',
  'chrys-upgrade/completed/chrys.runtime.upgrade:operation.completed',
  'collaboration-task-create/completed/collab.task.task.create:operation.completed',
]

caseTest('shipped catalog success paths declare business result checkpoints instead of technical terminals', {
  category: 'unit',
  reason: 'A success path whose only checkpoint is operation.completed reports any normal return as the user result; the remaining legacy paths are frozen so new or edited paths must declare a business outcome checkpoint.',
}, () => {
  const technical = new Set(['operation.completed', 'operation.failed'])
  const signature = (featureId: string, featurePath: FeaturePathContract) =>
    `${featureId}/${featurePath.outcome}/${featurePath.operations[0]!.name}:${featurePath.operations.flatMap(operation => operation.checkpoints.map(point => point.event)).join('+')}`
  const technicalOnlySuccess = generatedFeatureCatalog.features.flatMap(feature => feature.paths
    .filter(featurePath => featurePath.operations.every(operation => operation.terminal === 'ok'))
    .filter(featurePath => featurePath.operations.every(operation => operation.checkpoints.length > 0 && operation.checkpoints.every(point => technical.has(point.event))))
    .map(featurePath => signature(feature.id, featurePath))).sort()
  assert.deepEqual(technicalOnlySuccess, legacyTechnicalOnlySuccessPaths)
  assert.equal(technicalOnlySuccess.some(value => value.startsWith('collab-icode-entry/')), false)
  const pendingCatalog = featureCatalog([{
    id: 'component-upgrade',
    paths: [
      ...catalog.features[0]!.paths,
      path('pending', [{ name: 'feature.root', componentId: 'client-core', terminal: 'ok', checkpoints: [{ name: 'waiting', event: 'root.waiting' }] }]),
    ],
  }])
  assert.equal(checkedFeatureCatalog(pendingCatalog).features[0]!.paths.some(featurePath => featurePath.outcome === 'pending'), true)
})

caseTest('launch statistics count starts only and distinguish thrown errors, refusals and unresolved receipts', {
  category: 'unit', reason: 'Preparation and polling cannot change the completion denominator or observation count.',
}, () => {
  const records: TelemetryRecord[] = []
  function attempt(id: string, operation: string, terminal: 'ok' | 'error', event: string) {
    const span = record(id, id, id, operation, 'span', terminal, id, 0, 'agent-execution')
    const point = record(id, id, id, event, 'event', terminal, id, 1, 'agent-execution')
    records.push(span, point)
  }
  attempt('1', 'agent.work.launch', 'ok', 'agent.work.receipt')
  attempt('2', 'agent.work.start', 'ok', 'agent.work.confirmed')
  attempt('3', 'agent.work.start', 'error', 'operation.failed')
  attempt('4', 'agent.work.start', 'ok', 'agent.work.rejected')
  attempt('5', 'agent.work.start', 'ok', 'agent.work.receipt')
  const rows = summarizeFeatures(analyzeBusinessInstances(records, generatedFeatureCatalog))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].featureId, 'agent-work-launch')
  assert.equal(rows[0].observed, 4)
  assert.deepEqual(rows[0].outcomes, { completed: 1, failed: 2, recovered: 0, unmatched: 1, pending: 0 })
  assert.equal(rows[0].completionRate, 1 / 3)
})

caseTest('identical recovery checkpoints require failure evidence before classifying recovery', {
  category: 'unit', reason: 'Completed and recovered paths may share every checkpoint.',
}, () => {
  const feature = catalog.features[0]
  const both = featureCatalog([{ ...feature, paths: [...feature.paths, path('recovered', feature.paths[0].operations)] }])
  const records = completedRecords()
  assert.equal(analyzeBusinessInstances(records, both)[0].status, 'completed')
  records.push(record('step', '3', 'c', 'step.failed', 'event', 'error', 'plan-1', 3))
  assert.equal(analyzeBusinessInstances(records, both)[0].status, 'recovered')
})

caseTest('feature rates exclude unknown outcomes, keep rollback separate and survive a full window of one operation', {
  category: 'unit', reason: 'Control must not overstate completion or overflow its stack on a long correlated Trace.',
}, () => {
  const records = completedRecords()
  const long = Array.from({ length: 10_000 }, () => records[0])
  assert.equal(businessInstances(long).length, 1)
  const [completed] = analyzeBusinessInstances(records, catalog)
  const rows = summarizeFeatures([completed, ...(['failed', 'pending', 'unmatched', 'recovered'] as const).map(status => ({ ...completed, status }))])
  assert.equal(rows[0].observed, 5)
  assert.equal(rows[0].confirmed, 3)
  assert.equal(rows[0].confirmationRate, 3 / 5)
  assert.equal(rows[0].completionRate, 1 / 3)
  assert.equal(summarizeFeatures([{ ...completed, status: 'pending' }])[0].completionRate, null)
  assert.equal(summarizeFeatures([{ ...completed, status: 'pending' }])[0].confirmationRate, 0)
  assert.equal(summarizeFeatures([], catalog.features)[0].completionRate, null)
  assert.equal(summarizeFeatures([], catalog.features)[0].confirmationRate, null)
})

caseTest('feature confirmation rate keeps ten successes and ninety unknown outcomes distinct from completion', {
  category: 'unit', reason: 'A 100% completion rate over 10% confirmed results must not look like complete evidence.',
}, () => {
  const [completed] = analyzeBusinessInstances(completedRecords(), catalog)
  const analyses = [
    ...Array.from({ length: 10 }, () => completed),
    ...Array.from({ length: 90 }, () => ({ ...completed, status: 'unmatched' as const, pathId: undefined })),
  ]
  const [row] = summarizeFeatures(analyses)
  assert.equal(row.observed, 100)
  assert.equal(row.confirmed, 10)
  assert.equal(row.confirmationRate, 0.1)
  assert.equal(row.completionRate, 1)
  assert.equal(row.outcomes.unmatched, 90)
})

caseTest('a failed attempt followed by a successful retry keeps the first failure and reports the final outcome once', {
  category: 'unit', reason: 'Retry evidence must stay one business instance while distinguishing first failure from final result.',
}, () => {
  const operation = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] }
  const retryCatalog = featureCatalog([{ id: 'component-upgrade', paths: [
    path('completed', [{ ...operation, terminal: 'ok' }]),
    path('failed', [{ ...operation, terminal: 'error' }]),
  ]}])
  const failedAttempt = [
    record('root', '1', 'a', 'feature.root', 'span', 'error', 'plan-retry', 0),
    record('root', '1', 'a', 'operation.started', 'event', 'ok', 'plan-retry', 1),
    record('root', '1', 'a', 'root.accepted', 'event', 'ok', 'plan-retry', 2),
    record('root', '1', 'a', 'operation.failed', 'event', 'error', 'plan-retry', 3),
  ]
  const retry = completedRecords('plan-retry', 20).filter(value => value.componentId === 'client-core')
  const failed = analyzeBusinessInstances(failedAttempt, retryCatalog)
  assert.equal(failed.length, 1)
  assert.equal(failed[0]!.status, 'failed')
  assert.equal(failed[0]!.firstFailure?.componentId, 'client-core')
  const retried = analyzeBusinessInstances([...failedAttempt, ...retry], retryCatalog)
  assert.equal(retried.length, 1)
  assert.equal(retried[0]!.status, 'completed')
  assert.equal(retried[0]!.firstFailure?.componentId, 'client-core')
  assert.equal(retried[0]!.lastSuccess?.endedAt, at(29))
  const rows = summarizeFeatures(retried)
  assert.equal(rows[0]!.observed, 1)
  assert.equal(rows[0]!.outcomes.completed, 1)
  assert.equal(rows[0]!.outcomes.recovered, 0)
})

caseTest('an ok-terminal rejected path after a confirmed attempt is reported as failed', {
  category: 'unit', reason: 'A failed path can use an ok root span with a rejection checkpoint.',
}, () => {
  const confirmed = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] }
  const rejected = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'rejected', event: 'root.rejected' }] }
  const rejectedCatalog = featureCatalog([{ id: 'component-upgrade', paths: [
    path('completed', [{ ...confirmed, terminal: 'ok' }]),
    path('failed', [{ ...rejected, terminal: 'ok' }]),
  ]}])
  const attempt = (trace: string, span: string, event: string, plan: string, offset: number) => [
    record('root', trace, span, 'feature.root', 'span', 'ok', plan, offset),
    record('root', trace, span, 'operation.started', 'event', 'ok', plan, offset + 1),
    record('root', trace, span, event, 'event', 'ok', plan, offset + 2),
    record('root', trace, span, 'operation.completed', 'event', 'ok', plan, offset + 3),
  ]
  const results = analyzeBusinessInstances([
    ...attempt('1', 'a', 'root.accepted', 'plan-rejected', 0),
    ...attempt('2', 'b', 'root.rejected', 'plan-rejected', 20),
  ], rejectedCatalog)
  assert.equal(results.length, 1)
  assert.equal(results[0]!.status, 'failed')
  assert.equal(results[0]!.firstFailure?.componentId, 'client-core')
  assert.equal(results[0]!.firstFailure?.traceId, '2'.repeat(32))
  const retried = analyzeBusinessInstances([
    ...attempt('1', 'a', 'root.rejected', 'plan-retry-failed', 0),
    ...attempt('2', 'b', 'root.accepted', 'plan-retry-failed', 20),
  ], rejectedCatalog)
  assert.equal(retried.length, 1)
  assert.equal(retried[0]!.status, 'completed')
  assert.equal(retried[0]!.firstFailure?.traceId, '1'.repeat(32))
  const failedConfirmedFailed = analyzeBusinessInstances([
    ...attempt('1', 'a', 'root.rejected', 'plan-alternating-a', 0),
    ...attempt('2', 'b', 'root.accepted', 'plan-alternating-a', 20),
    ...attempt('3', 'c', 'root.rejected', 'plan-alternating-a', 40),
  ], rejectedCatalog)
  assert.equal(failedConfirmedFailed[0]!.status, 'failed')
  assert.equal(failedConfirmedFailed[0]!.firstFailure?.traceId, '1'.repeat(32))
  const confirmedFailedConfirmed = analyzeBusinessInstances([
    ...attempt('1', 'a', 'root.accepted', 'plan-alternating-b', 0),
    ...attempt('2', 'b', 'root.rejected', 'plan-alternating-b', 20),
    ...attempt('3', 'c', 'root.accepted', 'plan-alternating-b', 40),
  ], rejectedCatalog)
  assert.equal(confirmedFailedConfirmed[0]!.status, 'completed')
  assert.equal(confirmedFailedConfirmed[0]!.firstFailure?.traceId, '2'.repeat(32))
})

caseTest('same-millisecond retry attempts resolve to the latest recorded attempt', {
  category: 'unit', reason: 'Attempt ordering must not depend on outcome bias or catalog path order when two attempts start in the same millisecond.',
}, () => {
  const accepted = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] }
  const rejected = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'rejected', event: 'root.rejected' }] }
  const retryCatalog = featureCatalog([{ id: 'component-upgrade', paths: [
    path('completed', [{ ...accepted, terminal: 'ok' }]),
    path('failed', [{ ...rejected, terminal: 'ok' }]),
  ]}])
  const attempt = (trace: string, span: string, event: string) => [
    record('root', trace, span, 'feature.root', 'span', 'ok', 'plan-same-ms', 0),
    record('root', trace, span, 'operation.started', 'event', 'ok', 'plan-same-ms', 0),
    record('root', trace, span, event, 'event', 'ok', 'plan-same-ms', 0),
    record('root', trace, span, 'operation.completed', 'event', 'ok', 'plan-same-ms', 0),
  ]
  const rejectedThenAccepted = analyzeBusinessInstances([...attempt('1', 'a', 'root.rejected'), ...attempt('2', 'b', 'root.accepted')], retryCatalog)
  assert.equal(rejectedThenAccepted.length, 1)
  assert.equal(rejectedThenAccepted[0]!.status, 'completed')
  assert.equal(rejectedThenAccepted[0]!.firstFailure?.traceId, '1'.repeat(32))
  const acceptedThenRejected = analyzeBusinessInstances([...attempt('1', 'a', 'root.accepted'), ...attempt('2', 'b', 'root.rejected')], retryCatalog)
  assert.equal(acceptedThenRejected.length, 1)
  assert.equal(acceptedThenRejected[0]!.status, 'failed')
  assert.equal(acceptedThenRejected[0]!.firstFailure?.traceId, '2'.repeat(32))
})

caseTest('execution request identity keeps retry attempts in one business instance', {
  category: 'unit', reason: 'A shared execution request identity joins attempts whose operation and Trace IDs differ.',
}, () => {
  const operation = { name: 'feature.root', componentId: 'client-core', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] }
  const retryCatalog = featureCatalog([{ id: 'component-upgrade', paths: [
    path('completed', [{ ...operation, terminal: 'ok' }]),
    path('failed', [{ ...operation, terminal: 'error' }]),
  ]}])
  const failedAttempt = [
    record('root', '1', 'a', 'feature.root', 'span', 'error', 'plan-a', 0),
    record('root', '1', 'a', 'operation.started', 'event', 'ok', 'plan-a', 1),
    record('root', '1', 'a', 'root.accepted', 'event', 'ok', 'plan-a', 2),
    record('root', '1', 'a', 'operation.failed', 'event', 'error', 'plan-a', 3),
  ].map(item => ({ ...item, attributes: { ...item.attributes, 'execution.request.id': 'shared-request', 'update.plan_id': 'plan-failed' } }))
  const retry = completedRecords('plan-completed', 20).filter(value => value.componentId === 'client-core')
    .map(item => ({ ...item, operationId: `retry-${item.operationId}`, attributes: { ...item.attributes, 'execution.request.id': 'shared-request', 'update.plan_id': 'plan-completed' } }))
  const analyses = analyzeBusinessInstances([...failedAttempt, ...retry], retryCatalog)
  assert.equal(analyses.length, 1)
  assert.equal(analyses[0]!.status, 'completed')
  assert.equal(analyses[0]!.firstFailure?.componentId, 'client-core')
})

caseTest('feature confirmation rate counts observations whose root span was lost', {
  category: 'unit', reason: 'Missing root span telemetry must stay in the observed denominator instead of looking fully confirmed.',
}, () => {
  const traceOf = (index: number) => index.toString(16).padStart(32, '0')
  const completed = Array.from({ length: 10 }, (_, index) => completedRecords(`plan-ok-${index}`, index * 20)
    .map(record => ({ ...record, operationId: `${record.operationId}-${index}`, traceId: traceOf(index + 1) })))
  const unknown = Array.from({ length: 90 }, (_, index) => {
    const plan = `plan-unknown-${index}`, trace = traceOf(index + 11), operationId = `root-unknown-${index}`
    return [
      { ...record(operationId, trace, 'a', 'operation.started', 'event', 'ok', plan, 1000 + index * 20), traceId: trace, attributes: { 'update.plan_id': plan, name: 'feature.root' } },
      { ...record(operationId, trace, 'a', 'operation.completed', 'event', 'ok', plan, 1001 + index * 20), traceId: trace, attributes: { 'update.plan_id': plan, name: 'feature.root' } },
    ]
  }).flat()
  const analyses = analyzeBusinessInstances([...completed.flat(), ...unknown], catalog)
  assert.equal(analyses.length, 100)
  const [row] = summarizeFeatures(analyses)
  assert.equal(row.observed, 100)
  assert.equal(row.confirmed, 10)
  assert.equal(row.confirmationRate, 0.1)
  assert.equal(row.completionRate, 1)
  assert.equal(row.outcomes.unmatched, 90)
})

caseTest('missing terminal telemetry stays unconfirmed instead of being counted as success', {
  category: 'unit', reason: 'Evidence loss must not turn an observed business instance into a completed one.',
}, () => {
  const records = completedRecords().filter(value => !['operation.completed', 'child.ready'].includes(value.name))
  const analysis = analyzeBusinessInstances(records, catalog)[0]
  assert.equal(analysis.status, 'pending')
  const [row] = summarizeFeatures([analysis], catalog.features)
  assert.equal(row.observed, 1)
  assert.equal(row.outcomes.completed, 0)
  assert.equal(row.outcomes.pending, 1)
  assert.equal(row.outcomes.unmatched, 0)
  assert.equal(row.confirmationRate, 0)
  assert.equal(row.completionRate, null)
})

caseTest('a sibling span cannot donate a checkpoint to complete a different attempt', {
  category: 'unit', reason: 'A shared operation ID is not proof that a particular invocation reached a checkpoint.',
}, () => {
  const records = completedRecords()
  const checkpoint = records.find(record => record.name === 'child.ready')!
  checkpoint.parentSpanId = 'd'.repeat(16)
  const [analysis] = analyzeBusinessInstances(records, catalog)
  assert.equal(analysis.status, 'unmatched')
  assert.equal(analysis.reachedCheckpoints.length, 0)
})
