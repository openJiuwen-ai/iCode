// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { observeEntryJob } from '../../../domain/team-collaboration/src/client/entry-observation.js'
import { analyzeBusinessInstances, summarizeFeatures } from '../../../../observability/diagnostics/src/feature-analysis.js'
import { generatedFeatureCatalog } from '../../../../observability/diagnostics/src/feature-catalog.generated.js'
import { openEntryLedger, reconcileEntries } from '../../../../observability/diagnostics/src/entry-ledger.js'
import { deadline, quarterHour } from '../../../../observability/diagnostics/src/entry-slo.js'
import type { FeatureOutcome } from '../../../../observability/diagnostics/contracts/feature-summary.js'
import type { ICodeEntryCommand, ICodeEntryResult } from '../../../domain/team-collaboration/contracts/icode-entry.js'

const entryCommand = (operationId: string): ICodeEntryCommand => ({
  action: 'icode.entry.open',
  operationId,
  mode: 'new',
  scope: { projectId: 'project-demo', taskId: 'task-1', nodeId: 'node-1' },
})

const businessResultSamples: Array<{
  name: string
  result: ICodeEntryResult
  event: string
  outcome: 'completed' | 'failed' | 'pending'
  status: FeatureOutcome
}> = [
  { name: 'opened', result: { status: 'opened', requestId: randomUUID(), message: 'opened' }, event: 'collab.icode.opened', outcome: 'completed', status: 'completed' },
  { name: 'not-achieved', result: { status: 'attention', disposition: 'failed', reason: 'preview-changed', message: 'not opened' }, event: 'collab.icode.failed', outcome: 'failed', status: 'failed' },
  { name: 'ended', result: { status: 'attention', reason: 'request-ended', message: 'request closed' }, event: 'collab.icode.failed', outcome: 'failed', status: 'failed' },
  { name: 'manual-handoff', result: { status: 'attention', reason: 'request-ended', manualRequired: true, message: 'manual' }, event: 'collab.icode.waiting', outcome: 'pending', status: 'pending' },
  { name: 'retry-open', result: { status: 'attention', recovery: 'retry-open', disposition: 'failed', message: 'not admitted' }, event: 'collab.icode.failed', outcome: 'failed', status: 'failed' },
  { name: 'unconfirmed-attention', result: { status: 'attention', message: 'unconfirmed' }, event: 'collab.icode.unknown', outcome: 'pending', status: 'pending' },
  { name: 'waiting-user', result: { status: 'attention', disposition: 'waiting_user', message: 'waiting' }, event: 'collab.icode.waiting', outcome: 'pending', status: 'pending' },
  { name: 'setup', result: { status: 'setup', message: 'setup' }, event: 'collab.icode.waiting', outcome: 'pending', status: 'pending' },
  { name: 'pending-status', result: { status: 'pending', message: 'pending' }, event: 'collab.icode.waiting', outcome: 'pending', status: 'pending' },
  { name: 'unknown-disposition', result: { status: 'attention', disposition: 'unknown', message: 'unknown' }, event: 'collab.icode.unknown', outcome: 'pending', status: 'pending' },
  { name: 'verify-recovery', result: { status: 'attention', recovery: 'verify', message: 'verify' }, event: 'collab.icode.unknown', outcome: 'pending', status: 'pending' },
]

caseTest('entry reconciliation links concurrent task intents, folds retries and isolates node and project scope', {
  category: 'unit', reason: 'The independent receipts and the actual job spans must agree after a ledger restart without merging distinct clicks or replaying the same delivery.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-jobs-'))
  const observed = observedTestContext('team-collaboration')
  t.after(async () => {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const file = join(root, 'control')
  const atMs = Date.now()
  const end = (Math.floor(atMs / quarterHour) + 1) * quarterHour
  const ledger = await openEntryLedger(file, Date.now)
  const ids = Array.from({ length: 20 }, () => randomUUID())
  const run = async (operationId: string, i: number) => {
    const command = entryCommand(operationId)
    const execute = (retry: boolean) => observeEntryJob(observed.context.observe, '1.0.0', command, async () =>
      retry ? { status: 'attention', disposition: 'failed', message: 'refused' } : { status: 'opened', message: 'opened' })
    if (i < 5) await execute(true)
    await execute(false)
  }
  for (let i = 0; i < ids.length; i += 2) await Promise.all([run(ids[i]!, i), run(ids[i + 1]!, i + 1)])
  await observeEntryJob(observed.context.observe, '1.0.0', { ...entryCommand(randomUUID()), scope: { projectId: 'project-demo' } },
    async () => ({ status: 'opened', message: 'project' }))
  const jobs = observed.records.filter(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.attributes?.['entry.scope'] === 'task')
  assert.equal(jobs.length, 25)
  assert.ok(jobs.every(job => job.traceId && job.componentId === 'team-collaboration' && job.version === '1.0.0'))
  const node = jobs[0]!.nodeId
  const analyses = analyzeBusinessInstances(observed.records, generatedFeatureCatalog).filter(a =>
    a.featureId === 'collab-icode-entry' && jobs.some(job => a.traceIds.includes(job.traceId)))
  assert.equal(analyses.length, 20)
  assert.equal(analyses.filter(a => a.firstFailure && a.status === 'completed').length, 5)
  const nodes = new Set([node])
  const read = (source: typeof ledger, truncated = false) => reconcileEntries(source, {
    async readWindow(window, predicate) {
      if (truncated) window.onTruncated?.('byte-budget')
      return observed.records.filter(r => !predicate || predicate(r))
    },
  }, nodes, end + deadline, () => true).then(rows => rows[1]!)
  assert.equal((await read(ledger)).extraInstances, 20)
  await Promise.all(ids.map(async (operationId, i) => {
    const fact = { operationId, atMs, event: 'intent' }
    await Promise.all([ledger.append(node, fact), ledger.append(node, fact)])
    if (i < 5) await ledger.append(node, { ...fact, atMs: atMs + 1, event: 'retry' })
    await ledger.append(node, { ...fact, atMs: atMs + 2, event: 'opened' })
  }))
  await ledger.append('other-client', { operationId: ids[0], atMs, event: 'intent' })
  await ledger.close()
  const restored = await openEntryLedger(file, Date.now)
  assert.equal(restored.read(atMs, end + deadline, nodes).journals.flatMap(j => j.facts).length, 45)
  const report = await read(restored)
  assert.equal(report.valid, 20)
  assert.equal(report.associated, 20)
  assert.equal(report.firstAttemptOpened, 15)
  assert.equal(report.duplicateInstances + report.extraInstances + report.missingInstances, 0)
  assert.deepEqual(report.gaps, ['too-few-intents'])
  assert.ok((await read(restored, true)).gaps.includes('incomplete-evidence'))
  nodes.add('other-client')
  assert.equal((await read(restored)).missingInstances, 1)
  await restored.close()
})

caseTest('collaboration iCode entry job emits one normalized business result event per non-throwing outcome', {
  category: 'unit',
  reason: 'The job must declare the user-visible result on its own operation so feature analysis can separate opened, unconfirmed, waiting and unknown outcomes instead of treating every normal return as completion.',
}, async () => {
  const observed = observedTestContext('team-collaboration')
  try {
    for (const [index, sample] of businessResultSamples.entries()) {
      const command = entryCommand(`business-result-${index}`)
      const returned = await observeEntryJob(observed.context.observe, '1.0.0', command, async () => sample.result)
      assert.deepEqual(returned, sample.result)
      const own = observed.records.filter(record => record.operationId === command.operationId)
      const span = own.find(record => record.kind === 'span' && record.name === 'collab.icode.job')
      assert.ok(span, `job span missing for ${sample.name}`)
      assert.equal(span.status, 'ok')
      const events = own.filter(record => record.kind === 'event' && record.name.startsWith('collab.icode.') && record.name !== 'collab.icode.attention')
      assert.equal(events.length, 1, `expected one business result event for ${sample.name}`)
      assert.equal(events[0]!.name, sample.event)
      assert.equal(events[0]!.componentId, 'team-collaboration')
      assert.equal(events[0]!.version, '1.0.0')
      assert.equal(events[0]!.operationId, command.operationId)
      assert.equal(events[0]!.parentSpanId, span.spanId)
      assert.equal(events[0]!.status, 'ok')
      assert.equal(events[0]!.attributes?.outcome, sample.outcome)
    }
    const thrownCommand = entryCommand('business-result-throw')
    await assert.rejects(
      observeEntryJob(observed.context.observe, '1.0.0', thrownCommand, async () => { throw new Error('native terminal launch refused') }),
      /native terminal launch refused/,
    )
    const thrown = observed.records.filter(record => record.operationId === thrownCommand.operationId)
    assert.equal(thrown.some(record => record.kind === 'event' && record.name.startsWith('collab.icode.') && record.name !== 'collab.icode.attention'), false)
    assert.equal(thrown.find(record => record.kind === 'span' && record.name === 'collab.icode.job')?.status, 'error')
  } finally {
    await observed.context.fiber.dispose()
  }
})

caseTest('entry transport errors remain visible while their business result awaits confirmation', {
  category: 'trace-contract',
  reason: 'A lost reply can follow a successful submission. Preserve the thrown error and technical phase while counting only confirmed results.',
}, async () => {
  const observed = observedTestContext('team-collaboration')
  try {
    for (const code of ['ETIMEDOUT', 'ECONNRESET', 'result-unknown']) {
      const command = entryCommand(randomUUID())
      const error = Object.assign(new Error('reply unavailable'), { code })
      await assert.rejects(observeEntryJob(observed.context.observe, '1.0.0', command, async () => { throw error }), cause => cause === error)
      const own = () => observed.records.filter(record => record.operationId === command.operationId)
      const phase = own().find(record => record.kind === 'span' && record.name === 'agent.execution.phase')!
      assert.equal(phase.status, 'error')
      assert.equal(phase.attributes?.['result.outcome'], 'unknown')
      const unknown = own().filter(record => record.name === 'collab.icode.unknown')
      assert.equal(unknown.length, 1)
      assert.equal(unknown[0]!.attributes?.outcome, 'pending')
      assert.equal(own().some(record => record.name === 'collab.icode.failed'), false)
      const analyze = () => analyzeBusinessInstances(own(), generatedFeatureCatalog).filter(instance => instance.featureId === 'collab-icode-entry')
      const summary = () => summarizeFeatures(analyze(), generatedFeatureCatalog.features).find(row => row.featureId === 'collab-icode-entry')!
      const pending = summary()
      assert.equal(pending.observed, 1)
      assert.equal(pending.outcomes.pending, 1)
      assert.equal(pending.confirmed, 0)
      assert.equal(pending.completionRate, null)
      await observeEntryJob(observed.context.observe, '1.0.0', { ...command, action: 'icode.entry.check' }, async () => ({ status: 'opened', message: 'opened' }))
      const confirmed = summary()
      assert.equal(confirmed.observed, 1)
      assert.equal(confirmed.outcomes.completed, 1)
      assert.equal(confirmed.confirmed, 1)
      assert.equal(analyze()[0]!.firstFailure?.traceId, phase.traceId)
    }
  } finally {
    await observed.context.fiber.dispose()
  }
})

caseTest('collaboration iCode entry analysis classifies user results without reporting non-opened outcomes as completed', {
  category: 'unit',
  reason: 'Waiting, unknown and normal-return failure must stay out of completed counts so completion and confirmation rates match the user-visible outcome.',
}, async () => {
  const observed = observedTestContext('team-collaboration')
  try {
    const jobTrace = (operationId: string, status: 'ok' | 'error') => {
      const spans = observed.records.filter(record => record.kind === 'span' && record.name === 'collab.icode.job' && record.operationId === operationId && record.status === status)
      assert.ok(spans.length, `missing ${status} job span for ${operationId}`)
      return spans.at(-1)!.traceId
    }
    const expected = new Map<string, FeatureOutcome>()
    for (const [index, sample] of businessResultSamples.entries()) {
      const command = entryCommand(`classify-${index}`)
      await observeEntryJob(observed.context.observe, '1.0.0', command, async () => sample.result)
      expected.set(jobTrace(command.operationId, 'ok'), sample.status)
    }
    const thrownCommand = entryCommand('classify-throw')
    await assert.rejects(
      observeEntryJob(observed.context.observe, '1.0.0', thrownCommand, async () => { throw new Error('native terminal launch refused') }),
      /native terminal launch refused/,
    )
    expected.set(jobTrace(thrownCommand.operationId, 'error'), 'failed')
    const retryCommand = entryCommand('classify-retry')
    await observeEntryJob(observed.context.observe, '1.0.0', retryCommand, async () => ({ status: 'attention', disposition: 'failed', message: 'not opened' }))
    const firstAttemptTrace = jobTrace(retryCommand.operationId, 'ok')
    await observeEntryJob(observed.context.observe, '1.0.0', retryCommand, async () => ({ status: 'opened', message: 'opened' }))
    const retryTrace = jobTrace(retryCommand.operationId, 'ok')
    expected.set(retryTrace, 'completed')

    const analyses = analyzeBusinessInstances(observed.records, generatedFeatureCatalog).filter(item => item.featureId === 'collab-icode-entry')
    assert.equal(analyses.length, expected.size)
    for (const [traceId, status] of expected) {
      const matched = analyses.filter(analysis => analysis.traceIds.includes(traceId))
      assert.equal(matched.length, 1, `expected one analysis for trace ${traceId}`)
      assert.equal(matched[0]!.status, status, `unexpected outcome for trace ${traceId}`)
    }
    const retry = analyses.filter(analysis => analysis.traceIds.includes(retryTrace))
    assert.equal(retry.length, 1)
    assert.ok(retry[0]!.traceIds.includes(firstAttemptTrace), 'retry attempts stay in one business instance')
    assert.equal(retry[0]!.status, 'completed')
    assert.ok(retry[0]!.firstFailure, 'the failed first attempt stays visible on the completed retry')
    const completedTraces = analyses.filter(item => item.status === 'completed').flatMap(item => item.traceIds.filter(traceId => expected.get(traceId) === 'completed'))
    assert.deepEqual(completedTraces.sort(), [...expected].filter(([, status]) => status === 'completed').map(([traceId]) => traceId).sort())
    const counts: Record<FeatureOutcome, number> = { completed: 0, failed: 0, recovered: 0, pending: 0, unmatched: 0 }
    for (const status of expected.values()) counts[status]++
    assert.ok(counts.pending > 0)
    const summary = summarizeFeatures(analyses, generatedFeatureCatalog.features).find(row => row.featureId === 'collab-icode-entry')!
    assert.equal(summary.observed, expected.size)
    assert.deepEqual(summary.outcomes, counts)
    assert.equal(summary.confirmed, counts.completed + counts.failed + counts.recovered)
    assert.equal(summary.completionRate, counts.completed / summary.confirmed)
  } finally {
    await observed.context.fiber.dispose()
  }
})
