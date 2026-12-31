// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { within } from '../../../../framework/shared/deadline/deadline.js'
import { agentExecutionPhaseTrace } from '../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { agentRuntimeEvent } from '../../../../framework/shared/plugin-contracts/agent-runtime.js'
import { deriveAgentExecutionLifecycles } from '../../../../console/src/agents/lifecycle.js'
import type { ObservationRecordReader, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { checkedAlertRuleConfig, createObservabilityAlertStore, evaluateAlertCandidates, parseAlertRuleConfigEnv } from '../../../diagnostics/src/alert-engine.js'
import { createDiagnosticToolkit } from '../../../diagnostics/src/diagnostic-tools.js'
import { featureCatalog, featurePathId } from '../../../diagnostics/src/feature-analysis.js'
import { openFeatureHistoryProjection } from '../../../diagnostics/src/history-projection.js'
import { buildObservationHealth, summarizeBusinessConfirmation } from '../../../diagnostics/src/observation-health.js'
import { diagnosticPackage, problemsFromRecords } from '../../../diagnostics/src/observability/problems.js'
import { createProblemTriageStore } from '../../../diagnostics/src/problem-triage-store.js'
import { checkedAlertWebhookToken, checkedAlertWebhookUrl, createAlertDelivery, type AlertNotificationItem, type AlertNotificationPayload } from '../../../diagnostics/src/alert-delivery.js'
import type { ObservabilityAlert, ObservabilityAlertEnvelope } from '../../../diagnostics/contracts/alerts-and-tools.js'

const baseTime = Date.parse('2026-12-18T00:00:00.000Z')
const iso = (offsetMs: number) => new Date(baseTime + offsetMs).toISOString()

const testCatalog = (() => {
  const okContract = {
    actor: 'user' as const,
    trigger: 'interactive' as const,
    outcome: 'completed' as const,
    operations: [{ name: 'agent.work.start', componentId: 'agent-execution', terminal: 'ok' as const, checkpoints: [{ name: 'result', event: 'agent.work.confirmed' }] }],
  }
  const failContract = {
    actor: 'user' as const,
    trigger: 'interactive' as const,
    outcome: 'failed' as const,
    operations: [{ name: 'agent.work.start', componentId: 'agent-execution', terminal: 'error' as const, checkpoints: [{ name: 'result', event: 'operation.failed' }] }],
  }
  return featureCatalog([{
    id: 'agent-work-launch',
    paths: [
      { id: featurePathId('agent-work-launch', okContract), sources: [{ file: 'observability/tests/unit/diagnostics/observability-systemic.test.ts', scenario: 'ok' }], ...okContract },
      { id: featurePathId('agent-work-launch', failContract), sources: [{ file: 'observability/tests/unit/diagnostics/observability-systemic.test.ts', scenario: 'fail' }], ...failContract },
    ],
  }])
})()

function makeLaunchRecords(opts: { id: string; version: string; nodeId?: string; status: 'ok' | 'error' | 'pending'; offsetMs: number; durationMs?: number }): TelemetryRecord[] {
  const traceId = opts.id.replace(/[^a-f0-9]/gi, '').padEnd(32, 'a').slice(0, 32)
  const spanId = opts.id.replace(/[^a-f0-9]/gi, '').padEnd(16, 'b').slice(0, 16)
  const duration = opts.durationMs ?? 500
  const nodeId = opts.nodeId ?? 'node-1'
  const base = {
    traceId,
    spanId,
    nodeId,
    componentId: 'agent-execution',
    version: opts.version,
    operationId: `op-${opts.id}`,
    attributes: { 'business.instance.id': `biz-${opts.id}`, name: 'agent.work.start' },
  }
  if (opts.status === 'pending') {
    return [{ ...base, kind: 'event', parentSpanId: spanId, name: 'operation.started', status: 'ok', startedAt: iso(opts.offsetMs), endedAt: iso(opts.offsetMs) }]
  }
  const status = opts.status === 'ok' ? 'ok' : 'error'
  return [
    { ...base, kind: 'span', name: 'agent.work.start', status, startedAt: iso(opts.offsetMs), endedAt: iso(opts.offsetMs + duration), ...(status === 'error' ? { error: { type: 'Error', message: 'launch refused' } } : {}) },
    { ...base, kind: 'event', parentSpanId: spanId, name: 'operation.started', status: 'ok', startedAt: iso(opts.offsetMs + 1), endedAt: iso(opts.offsetMs + 1) },
    { ...base, kind: 'event', parentSpanId: spanId, name: status === 'ok' ? 'agent.work.confirmed' : 'operation.failed', status, startedAt: iso(opts.offsetMs + duration), endedAt: iso(opts.offsetMs + duration), ...(status === 'error' ? { error: { type: 'Error', message: 'launch refused' } } : {}) },
  ]
}

caseTest('problem triage store persists manual workflow orthogonally and diagnostic package redacts inline logs', {
  category: 'unit',
  reason: 'Manual triage state must persist across restarts without mutating automated recovery lifecycle, and diagnostic package logs must redact credentials.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-triage-test-'))
  const filePath = join(root, 'triage.json')
  try {
    const store = await createProblemTriageStore({ filePath, now: () => baseTime + 5_000 })
    const failedRecs = makeLaunchRecords({ id: 'deadbeef', version: '1.1.0', status: 'error', offsetMs: 1_000 })
    const [problem] = problemsFromRecords(failedRecs, { catalog: testCatalog })
    assert.ok(problem)

    const saved = await store.update({
      fingerprint: problem.fingerprint,
      status: 'in_progress',
      linkedTaskId: 'TASK-42',
      note: 'investigating launcher refusal',
    }, 'admin-1')
    assert.equal(saved.status, 'in_progress')
    assert.equal(saved.linkedTaskId, 'TASK-42')
    await store.close()

    const reloaded = await createProblemTriageStore({ filePath })
    const fetched = reloaded.get(problem.fingerprint)
    assert.equal(fetched?.status, 'in_progress')
    assert.equal(fetched?.linkedTaskId, 'TASK-42')

    const pkg = diagnosticPackage(failedRecs, problem.fingerprint, {
      scope: { fleet: true, since: iso(0), until: iso(60_000) },
      generatedAt: iso(60_000),
      completeness: { status: 'retained-records-only', reason: 'test' },
      triage: fetched,
      logEntries: [{
        at: iso(1_500), level: 'error', process: 'service', componentId: 'agent-execution',
        traceId: failedRecs[0]!.traceId, message: 'failed with Bearer super-secret-jwt and password=topsecret',
      }],
    })
    assert.ok(pkg)
    assert.equal(pkg.problem.triage?.status, 'in_progress')
    assert.equal(pkg.logs.included, true)
    if (pkg.logs.included) {
      assert.equal(pkg.logs.items.length, 1)
      assert.doesNotMatch(pkg.logs.items[0]!.summary, /super-secret-jwt|topsecret/)
      assert.match(pkg.logs.items[0]!.summary, /\[REDACTED\]/)
    }

    await writeFile(filePath, 'not-json', 'utf8')
    await assert.rejects(createProblemTriageStore({ filePath }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('agent lifecycle stitches cross-node executions, supports >30m windows, distinguishes interactive vs collaboration modes, and initializes CPU/token progress from any frame', {
  category: 'unit',
  reason: 'Remote Agent executions span multiple nodes and >30m windows; real observeChild emits spawn frame without resources first, so CPU/token baselines must initialize on later frames without false stalls or false progress.',
}, () => {
  const reqId = 'req-cross-node-1'
  const phaseRec = (nodeId: string, phase: string, offsetMs: number, mode: 'collaboration' | 'interactive', extra: Record<string, string | number | boolean> = {}): TelemetryRecord => ({
    kind: 'span',
    traceId: '1'.repeat(32),
    spanId: `${phase.length}${offsetMs}`.padEnd(16, '0').slice(0, 16),
    nodeId,
    componentId: nodeId === 'server' ? 'team-collaboration-server' : 'agent-execution',
    version: '1.0.0',
    name: agentExecutionPhaseTrace,
    status: 'ok',
    startedAt: iso(offsetMs),
    endedAt: iso(offsetMs + 100),
    attributes: { 'execution.phase': phase, 'execution.request.id': reqId, 'execution.mode': mode, ...extra },
  })
  const runtimeRec = (
    nodeId: string,
    requestId: string,
    runHex: string,
    seq: number,
    offsetMs: number,
    turn: 'running' | 'completed' | 'unobserved',
    cpuMs?: number,
    totalTokens?: number,
  ): TelemetryRecord => ({
    kind: 'event',
    traceId: '2'.repeat(32),
    spanId: `a${seq}${offsetMs}`.padEnd(16, '0').slice(0, 16),
    nodeId,
    componentId: 'agent-adapter-codex',
    version: '1.0.0',
    name: agentRuntimeEvent,
    status: 'ok',
    startedAt: iso(offsetMs),
    endedAt: iso(offsetMs),
    attributes: {
      'execution.request.id': requestId,
      'runtime.schema': 1,
      snapshot: JSON.stringify({
        runId: runHex.repeat(32).slice(0, 32),
        sequence: seq,
        instanceKey: 'c'.repeat(64),
        process: turn === 'completed' ? 'exited' : 'spawned',
        turn,
        elapsedMs: Math.max(0, offsetMs),
        ...(turn === 'completed'
          ? { requested: true, exitCode: 0 }
          : cpuMs !== undefined
            ? { resources: { state: 'sampled', rssBytes: 120 * 1024 * 1024, cpuMs } }
            : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      }),
    },
  })

  const crossNodeRecords: TelemetryRecord[] = [
    phaseRec('node-win-1', 'request', 0, 'collaboration'),
    phaseRec('node-win-1', 'session_open', 2_000, 'collaboration'),
    phaseRec('node-win-1', 'send_task', 4_000, 'collaboration'),
    runtimeRec('node-linux-2', reqId, '1', 1, 10_000, 'running', 500, 100),
    runtimeRec('node-linux-2', reqId, '1', 2, 40 * 60_000, 'completed', 5_000, 2_000),
    phaseRec('server', 'confirm_business', 45 * 60_000, 'collaboration'),
  ]
  const crossReport = deriveAgentExecutionLifecycles(crossNodeRecords, undefined, baseTime + 50 * 60_000, {
    sinceMs: baseTime, untilMs: baseTime + 50 * 60_000,
  })
  assert.equal(crossReport.total, 1)
  assert.equal(crossReport.executions[0]!.state, 'completed')
  assert.equal(crossReport.executions[0]!.mode, 'collaboration')
  assert.deepEqual(crossReport.executions[0]!.nodeIds, ['node-linux-2', 'node-win-1', 'server'])

  const interactiveRecords: TelemetryRecord[] = [
    { ...phaseRec('node-win-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-interactive', 'execution.mode': 'interactive' } },
    runtimeRec('node-win-1', 'req-interactive', '2', 1, 1_000, 'running', 200, 50),
    runtimeRec('node-win-1', 'req-interactive', '2', 2, 5_000, 'completed', 900, 300),
  ]
  const interactiveReport = deriveAgentExecutionLifecycles(interactiveRecords, 'node-win-1', baseTime + 10_000)
  assert.equal(interactiveReport.executions[0]!.state, 'completed')
  assert.equal(interactiveReport.executions[0]!.mode, 'interactive')

  const spawnThenCpuRecords: TelemetryRecord[] = [
    { ...phaseRec('node-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-observe-child', 'execution.mode': 'interactive' } },
    runtimeRec('node-1', 'req-observe-child', '5', 1, 0, 'unobserved'),
    runtimeRec('node-1', 'req-observe-child', '5', 2, 2 * 60_000, 'unobserved', 1_000),
    runtimeRec('node-1', 'req-observe-child', '5', 3, 4 * 60_000, 'unobserved', 3_000),
    runtimeRec('node-1', 'req-observe-child', '5', 4, 5 * 60_000 + 30_000, 'unobserved', 5_000),
  ]
  const observeChildReport = deriveAgentExecutionLifecycles(spawnThenCpuRecords, 'node-1', baseTime + 6 * 60_000, { stallMs: 5 * 60_000 })
  assert.equal(observeChildReport.executions[0]!.state, 'running')

  const steadyCpuRecords: TelemetryRecord[] = [
    { ...phaseRec('node-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-steady-cpu', 'execution.mode': 'interactive' } },
    runtimeRec('node-1', 'req-steady-cpu', '6', 1, 0, 'unobserved'),
    runtimeRec('node-1', 'req-steady-cpu', '6', 2, 1 * 60_000, 'unobserved', 100),
    runtimeRec('node-1', 'req-steady-cpu', '6', 3, 2 * 60_000, 'unobserved', 200),
    runtimeRec('node-1', 'req-steady-cpu', '6', 4, 3 * 60_000, 'unobserved', 300),
    runtimeRec('node-1', 'req-steady-cpu', '6', 5, 4 * 60_000, 'unobserved', 400),
  ]
  const steadyCpuReport = deriveAgentExecutionLifecycles(steadyCpuRecords, 'node-1', baseTime + 6 * 60_000, { stallMs: 5 * 60_000 })
  assert.equal(steadyCpuReport.executions[0]!.state, 'running')

  const frozenAfterSpawn: TelemetryRecord[] = [
    { ...phaseRec('node-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-frozen-spawn', 'execution.mode': 'interactive' } },
    runtimeRec('node-1', 'req-frozen-spawn', '7', 1, 0, 'unobserved'),
    runtimeRec('node-1', 'req-frozen-spawn', '7', 2, 20_000, 'unobserved', 100),
    runtimeRec('node-1', 'req-frozen-spawn', '7', 3, 5 * 60_000 + 30_000, 'unobserved', 140),
  ]
  const frozenSpawnReport = deriveAgentExecutionLifecycles(frozenAfterSpawn, 'node-1', baseTime + 6 * 60_000, { stallMs: 5 * 60_000 })
  assert.equal(frozenSpawnReport.executions[0]!.state, 'suspected_stalled')

  const zeroTokenRecords: TelemetryRecord[] = [
    { ...phaseRec('node-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-zero-tok', 'execution.mode': 'interactive' } },
    runtimeRec('node-1', 'req-zero-tok', '8', 1, 0, 'unobserved'),
    runtimeRec('node-1', 'req-zero-tok', '8', 2, 4 * 60_000, 'unobserved', undefined, 0),
  ]
  assert.equal(
    deriveAgentExecutionLifecycles(zeroTokenRecords, 'node-1', baseTime + 6 * 60_000, { stallMs: 5 * 60_000 }).executions[0]!.state,
    'suspected_stalled',
  )
  const positiveTokenRecords: TelemetryRecord[] = [
    { ...phaseRec('node-1', 'request', 0, 'interactive'), attributes: { 'execution.phase': 'request', 'execution.request.id': 'req-pos-tok', 'execution.mode': 'interactive' } },
    runtimeRec('node-1', 'req-pos-tok', '9', 1, 0, 'unobserved'),
    runtimeRec('node-1', 'req-pos-tok', '9', 2, 4 * 60_000, 'unobserved', undefined, 500),
  ]
  assert.equal(
    deriveAgentExecutionLifecycles(positiveTokenRecords, 'node-1', baseTime + 6 * 60_000, { stallMs: 5 * 60_000 }).executions[0]!.state,
    'running',
  )
})

caseTest('alert engine evaluates rules on projected history with completeness-safe convergence, and AI toolkit enforces ACLs and 5-part diagnosis', {
  category: 'unit',
  reason: 'Alerting must consume main projected history & observation health, respect domain completeness without false resolution, and AI tools must enforce ACLs, redaction, and 5-part diagnosis.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-alerts-ai-test-'))
  try {
    const nowMs = baseTime + 5 * 60_000
    const records: TelemetryRecord[] = []
    for (let i = 0; i < 60; i++) {
      records.push(...makeLaunchRecords({
        id: `a0${i.toString(16)}`, version: '1.2.0', nodeId: `node-${(i % 5) + 1}`,
        status: i < 50 ? 'ok' : 'error', offsetMs: i * 1_000, durationMs: 400,
      }))
    }
    const reader: ObservationRecordReader = {
      count: records.length,
      async readRecords(predicate, limit) {
        const out = predicate ? records.filter(predicate) : records
        return limit ? out.slice(0, limit) : out
      },
      async readWindow(window, predicate, limit) {
        const sinceMs = window.since ? Date.parse(window.since) : undefined
        const untilMs = window.until ? Date.parse(window.until) : undefined
        const out = records.filter(r => {
          const t = Date.parse(r.startedAt)
          if (sinceMs !== undefined && t < sinceMs) return false
          if (untilMs !== undefined && t >= untilMs) return false
          return predicate ? predicate(r) : true
        })
        return limit ? out.slice(0, limit) : out
      },
      async readEvidence(predicate) {
        return { available: true, records: predicate ? records.filter(predicate) : records }
      },
    }
    const history = await openFeatureHistoryProjection({
      file: join(root, 'feature-history.json'),
      observation: reader,
      catalog: testCatalog,
      now: () => nowMs,
      visibleNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
      rawCoverage: () => ({ oldestAt: iso(0), newestAt: iso(60_000), available: true }),
    })
    const alertStore = await createObservabilityAlertStore({
      filePath: join(root, 'alerts.json'),
      config: { consecutiveWindows: 1 },
      now: () => nowMs,
    })
    try {
      const historyResult = await history.query({ resolution: '5m', sinceMs: baseTime, untilMs: nowMs, nowMs })
      const makeHealth = (dropped: number, evidenceGap: boolean, gaps = history.health().gaps, observedMs = nowMs) => buildObservationHealth({
        nowMs: observedMs,
        telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 60, closed: false },
        observationStorage: {
          startedAt: iso(0), lastReceivedAt: iso(60_000), lastSavedAt: iso(60_000),
          queued: 0, queuedBytes: 0, dropped, evicted: 0, evictedImportant: 0,
          duplicates: 0, saveFailures: 0, restoreFailures: 0, readFailures: 0, cleanupFailures: 0,
          evidenceGap, stored: records.length,
        },
        archive: null,
        nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 60 },
        queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
        history: { ...history.health(), refreshedAt: new Date(observedMs).toISOString(), gaps },
        businessConfirmation: summarizeBusinessConfirmation(historyResult),
        service: null,
      })

      const degradedHealth = makeHealth(5, true)
      const problems = problemsFromRecords(records, { catalog: testCatalog }).map(p => ({
        ...p, stage: 'agent.work.start', category: 'exception' as const, cause: 'Error',
        outcomes: { failed: 10, recovered: 0, unconfirmed: 0 },
        sample: { nodeId: 'node-1', traceId: p.latestTraceId, outcome: 'failed' as const, totalSteps: 1, steps: [] },
      }))
      const candidates = evaluateAlertCandidates({
        nowMs, recentHistoryRows15m: historyResult.rows, problems, executions: [], health: degradedHealth,
        config: { consecutiveWindows: 1 },
      })
      assert.equal(candidates.some(c => c.rule === 'feature_completion_drop'), false, 'an unbounded storage gap blocks business conclusions')
      assert.ok(candidates.some(c => c.rule === 'concentrated_fault'))
      assert.ok(candidates.some(c => c.rule === 'telemetry_loss'))

      const storageLoss = (archivedImportant: number) => {
        const health = makeHealth(0, false)
        health.observationStorage = { ...health.observationStorage, evicted: 4, evictedImportant: 4, archivedImportant }
        return evaluateAlertCandidates({
          nowMs, recentHistoryRows15m: historyResult.rows, problems, executions: [], health,
          config: { consecutiveWindows: 1 },
        }).some(c => c.rule === 'telemetry_loss')
      }
      assert.equal(storageLoss(4), false)
      assert.equal(storageLoss(3), true)

      const priorGap = alertStore.projectReadOnly({
        nowMs, recentHistoryRows15m: historyResult.rows, problems: [], executions: [],
        health: makeHealth(0, false, [{ resolution: '5m', start: iso(-15 * 60_000), end: iso(-10 * 60_000), reason: 'read-budget' }]),
      })
      assert.equal(priorGap.completeness.history.complete, true)
      assert.equal(priorGap.completeness.release.complete, false)
      assert.equal(priorGap.alerts[0]?.rule, 'feature_completion_drop')

      const firing = await alertStore.reconcile({
        nowMs, recentHistoryRows15m: historyResult.rows, problems, executions: [], health: makeHealth(5, false),
      })
      assert.ok(firing.activeCount >= 3)
      assert.ok(firing.alerts.some(a => a.rule === 'feature_completion_drop' && a.status === 'firing'))
      assert.equal(firing.completeness.history.complete, true)

      const before = firing.alerts.find(a => a.rule === 'concentrated_fault')!
      const moved = problems.map(item => ({ ...item, nodeIds: [...item.nodeIds.slice(1), 'new-node'], latestTraceId: 'b'.repeat(32) }))
      const withinCooldown = await alertStore.reconcile({
        nowMs: nowMs + 60_000, recentHistoryRows15m: historyResult.rows, problems: moved, executions: [], health: makeHealth(7, true),
      })
      assert.equal(withinCooldown.alerts.find(a => a.rule === 'telemetry_loss')?.occurrences, 1)

      const after = withinCooldown.alerts.find(a => a.dedupKey === before.dedupKey)!
      assert.deepEqual(after.cycle, before.cycle)
      assert.equal(after.occurrences, before.occurrences)
      assert.equal(after.evidence.traceId, 'b'.repeat(32))
      assert.ok(after.evidence.nodeIds?.includes('new-node'))
      assert.equal(after.evidence.nodeIds?.includes(before.evidence.nodeIds![0]!), false)
      const storageOnly = async (first?: number, last?: number) => {
        const health = makeHealth(7, true)
        if (first !== undefined) health.observationStorage.evidenceGapSince = new Date(nowMs + first).toISOString()
        if (last !== undefined) health.observationStorage.evidenceGapLastAt = new Date(nowMs + last).toISOString()
        return alertStore.reconcile({ nowMs: nowMs + 90_000, recentHistoryRows15m: [], problems: [], executions: [], health })
      }
      for (const result of [await storageOnly(), await storageOnly(0, 60_000), await storageOnly(60_000, 0)]) {
        assert.deepEqual(result.completeness.problems.reasons, ['observation-storage-gap'])
        assert.equal(result.alerts.find(a => a.dedupKey === before.dedupKey)?.status, 'firing')
      }

      const gappedHealth = makeHealth(0, false, [{ resolution: '5m', start: iso(0), end: iso(300_000), reason: 'read-budget' }])
      const heldByGap = await alertStore.reconcile({
        nowMs: nowMs + 120_000, recentHistoryRows15m: [], problems: [], executions: [], health: gappedHealth,
        completeness: { problems: { complete: false, reasons: ['problems-error-scan-limit'] } },
      })
      assert.equal(heldByGap.completeness.history.complete, false)
      assert.equal(heldByGap.completeness.problems.complete, false)
      assert.ok(heldByGap.alerts.some(a => a.rule === 'feature_completion_drop' && a.status === 'firing'))
      assert.ok(heldByGap.alerts.some(a => a.rule === 'concentrated_fault' && a.status === 'firing'))
      assert.ok(heldByGap.alerts.some(a => a.rule === 'telemetry_loss' && a.status === 'resolved'))

      const outside = await storageOnly(-900_000, -800_000)
      assert.equal(outside.completeness.problems.complete, true)
      assert.equal(outside.alerts.find(a => a.dedupKey === before.dedupKey)?.status, 'resolved')

      const afterSilence = nowMs + 20 * 60_000
      const idle = await alertStore.reconcile({
        nowMs: afterSilence, recentHistoryRows15m: [], problems: [], executions: [], health: makeHealth(0, false, [], afterSilence),
      })
      assert.equal(idle.activeCount, 1)
      assert.equal(idle.completeness.history.complete, true)
      assert.ok(idle.alerts.some(a => a.rule === 'feature_completion_drop' && a.status === 'firing'))
      const recoveredAt = afterSilence + 5 * 60_000
      const recovered = await alertStore.reconcile({
        nowMs: recoveredAt, problems: [], executions: [], health: makeHealth(0, false, [], recoveredAt),
        recentHistoryRows15m: historyResult.rows.map(row => ({
          ...row, start: new Date(afterSilence).toISOString(), end: new Date(recoveredAt).toISOString(),
          outcomes: { ...row.outcomes, completed: row.confirmed, failed: 0 }, completionRate: 1,
        })),
      })
      assert.equal(recovered.activeCount, 0)
      assert.ok(recovered.resolvedCount >= 3)
      assert.equal(recovered.completeness.history.complete, true)

      const cleanHealth = makeHealth(0, false, [])
      const toolkit = createDiagnosticToolkit({
        observation: reader,
        catalog: testCatalog,
        history,
        readAgentLifecycle: async () => deriveAgentExecutionLifecycles([], undefined, nowMs),
        readObservationHealth: async () => cleanHealth,
        now: () => nowMs,
      })
      assert.equal(toolkit.descriptors.length, 9)

      await assert.rejects(
        toolkit.invoke('problems.list', { nodeId: 'secret-node', since: iso(0), until: iso(120_000) }, { actorId: 'admin-1', visibleNodeIds: ['node-1'] }),
        /not visible/,
      )

      const summaryRes = await toolkit.invoke('features.summary', { since: iso(0), until: iso(120_000) }, { actorId: 'admin-1', visibleNodeIds: ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'] })
      assert.equal(summaryRes.readOnly, true)
      assert.equal(summaryRes.redacted, true)
      assert.ok(summaryRes.diagnosis.confirmedFacts.length > 0)
      assert.ok(Array.isArray(summaryRes.diagnosis.possibleCauses))
      assert.ok(Array.isArray(summaryRes.diagnosis.supportingEvidence))
      assert.ok(Array.isArray(summaryRes.diagnosis.missingEvidence))
      assert.ok(Array.isArray(summaryRes.diagnosis.suggestedSteps))

      const healthRes = await toolkit.invoke('observation.health', {}, { actorId: 'admin-1', visibleNodeIds: ['node-1'] })
      assert.equal(healthRes.tool, 'observation.health')
      assert.ok(healthRes.diagnosis.confirmedFacts.length > 0)
    } finally {
      await history.close()
      await alertStore.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('alert engine enforces runtime config validation, multi-window sustained rules, and immediate resolved recurrence re-open', {
  category: 'unit',
  reason: 'Verifies P0-2 startup-validated runtime alert config and P0-3 consecutive-window sustained rules + cooldown resolved-reopen fix.',
}, async () => {
  const parsed = parseAlertRuleConfigEnv({
    ICODE_ALERT_FEATURE_COMPLETION_THRESHOLD: '0.92',
    ICODE_ALERT_MIN_SAMPLES: '20',
    ICODE_ALERT_RELEASE_REGRESSION_DROP: '0.08',
    ICODE_ALERT_CONCENTRATED_FAULT_NODES: '3',
    ICODE_ALERT_CONCENTRATED_FAULT_WINDOW_MINUTES: '15',
    ICODE_ALERT_CONFIRMATION_THRESHOLD: '0.9',
    ICODE_ALERT_RESOURCE_RSS_BYTES: String(1024 * 1024 * 1024),
    ICODE_ALERT_COOLDOWN_MS: '300000',
    ICODE_ALERT_CONSECUTIVE_WINDOWS: '4',
    ICODE_ALERT_EVALUATE_INTERVAL_MS: '30000',
  })
  assert.equal(parsed.featureCompletionThreshold, 0.92)
  assert.equal(parsed.minSamples, 20)
  assert.equal(parsed.consecutiveWindows, 4)
  assert.equal(parsed.evaluateIntervalMs, 30_000)
  assert.equal(checkedAlertRuleConfig({ evaluateIntervalMs: 0 }).evaluateIntervalMs, 0)

  assert.throws(() => parseAlertRuleConfigEnv({ ICODE_ALERT_MIN_SAMPLES: 'not-a-number' }), /ICODE_ALERT_MIN_SAMPLES/)
  assert.throws(() => parseAlertRuleConfigEnv({ ICODE_ALERT_CONFIRMATION_THRESHOLD: '1.5' }), /confirmationThreshold/)
  assert.throws(() => parseAlertRuleConfigEnv({ ICODE_ALERT_CONSECUTIVE_WINDOWS: '0' }), /consecutiveWindows/)
  assert.throws(() => parseAlertRuleConfigEnv({ ICODE_ALERT_EVALUATE_INTERVAL_MS: '500' }), /evaluateIntervalMs/)
  assert.throws(() => checkedAlertRuleConfig({ minSamples: 0 }), /minSamples/)

  const root = await mkdtemp(join(tmpdir(), 'obs-alerts-sustained-'))
  try {
    const alertPath = join(root, 'alerts.json')
    let clockMs = baseTime + 30 * 60_000
    const store = await createObservabilityAlertStore({
      filePath: alertPath,
      now: () => clockMs,
    })

    const mkHealth = (opts: { dropped?: number; saveFailures?: number; gaps?: Array<{ resolution: '5m'; start: string; end: string; reason: 'read-budget' }> } = {}) => buildObservationHealth({
      nowMs: clockMs,
      telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 100, closed: false },
      observationStorage: {
        startedAt: iso(0), lastReceivedAt: new Date(clockMs).toISOString(), lastSavedAt: new Date(clockMs).toISOString(),
        queued: 0, queuedBytes: 0, dropped: opts.dropped ?? 0, evicted: 0, evictedImportant: 0,
        duplicates: 0, saveFailures: opts.saveFailures ?? 0, restoreFailures: 0, readFailures: 0, cleanupFailures: 0,
        evidenceGap: false, stored: 100,
      },
      archive: null,
      nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 100 },
      queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
      history: { available: true, refreshedAt: new Date(clockMs).toISOString(), rawOldestAt: iso(0), rawNewestAt: new Date(clockMs).toISOString(), gaps: opts.gaps ?? [] },
      businessConfirmation: { available: false, reason: 'test' },
      service: null,
    })

    const lowConfirmRow = {
      start: new Date(clockMs - 5 * 60_000).toISOString(),
      end: new Date(clockMs).toISOString(),
      featureId: 'agent-work-launch',
      componentId: 'agent-execution',
      version: '1.0.0',
      observed: 100,
      confirmed: 60,
      outcomes: { completed: 60, failed: 0, recovered: 0, pending: 40, unmatched: 0 },
      confirmationRate: 0.6,
      completionRate: 1,
      durationMs: null,
      evidence: 'retained' as const,
    }
    const okConfirmRow = {
      ...lowConfirmRow,
      start: iso(40 * 60_000),
      end: iso(45 * 60_000),
      confirmed: 100,
      outcomes: { completed: 100, failed: 0, recovered: 0, pending: 0, unmatched: 0 },
      confirmationRate: 1,
    }

    const mkExec = (executionId: string, samples: number[]) => ({
      executionId,
      nodeIds: ['node-1'],
      componentIds: ['agent-execution'],
      identities: { operationIds: [executionId], requestIds: [executionId], operationKeys: [], runIds: [] },
      state: 'running' as const,
      startedAt: new Date(clockMs - 60_000).toISOString(),
      elapsedMs: 60_000,
      phases: [],
      stalled: false,
      evidence: {
        traceIds: [],
        resourcePeak: { rssBytes: Math.max(...samples), cpuMs: 500 },
        resourceSamples: samples.map((rssBytes, idx) => ({
          at: new Date(clockMs - (samples.length - idx) * 10_000).toISOString(),
          rssBytes,
          cpuMs: (idx + 1) * 100,
        })),
        missingEvidence: [],
      },
    })

    const HIGH_RSS = 3 * 1024 * 1024 * 1024
    const LOW_RSS = 200 * 1024 * 1024

    try {
      const w1 = await store.reconcile({
        nowMs: clockMs,
        recentHistoryRows15m: [lowConfirmRow],
        problems: [],
        executions: [mkExec('exec-transient', [HIGH_RSS, LOW_RSS])],
        health: mkHealth({ dropped: 1 }),
      })
      assert.equal(w1.activeCount, 0, 'single window breach must not fire consecutive-window sustained rules')
      assert.equal(w1.lastEvaluatedAt, new Date(clockMs).toISOString())

      clockMs += 5 * 60_000
      const w2 = await store.reconcile({
        nowMs: clockMs,
        recentHistoryRows15m: [lowConfirmRow],
        problems: [],
        executions: [mkExec('exec-transient', [HIGH_RSS, LOW_RSS])],
        health: mkHealth({ dropped: 2 }),
      })
      assert.equal(w2.activeCount, 0, 'two consecutive windows must still stay below default consecutiveWindows=3')

      clockMs += 5 * 60_000
      const w3 = await store.reconcile({
        nowMs: clockMs,
        recentHistoryRows15m: [lowConfirmRow],
        problems: [],
        executions: [
          mkExec('exec-transient', [HIGH_RSS, LOW_RSS]),
          mkExec('exec-sustained', [HIGH_RSS, HIGH_RSS + 1024, HIGH_RSS + 2048]),
        ],
        health: mkHealth({ dropped: 3, saveFailures: 1 }),
      })
      assert.equal(w3.alerts.some(a => a.rule === 'telemetry_loss' && a.status === 'firing' && a.severity === 'critical'), true)
      assert.equal(w3.alerts.some(a => a.rule === 'incomplete_evidence' && a.status === 'firing'), true)
      assert.equal(w3.alerts.some(a => a.rule === 'resource_anomaly' && a.evidence.executionId === 'exec-sustained' && a.status === 'firing'), true)
      assert.equal(w3.alerts.some(a => a.evidence.executionId === 'exec-transient'), false)

      const sameTsProjection = store.projectReadOnly({
        nowMs: clockMs,
        recentHistoryRows15m: [lowConfirmRow],
        problems: [],
        executions: [mkExec('exec-sustained', [HIGH_RSS, HIGH_RSS + 1024, HIGH_RSS + 2048])],
        health: mkHealth({ dropped: 3, saveFailures: 1 }),
      })
      assert.equal(sameTsProjection.alerts.find(a => a.rule === 'telemetry_loss')?.severity, 'critical')

      clockMs += 5 * 60_000
      const w4 = await store.reconcile({
        nowMs: clockMs,
        recentHistoryRows15m: [okConfirmRow],
        problems: [],
        executions: [mkExec('exec-sustained', [HIGH_RSS, HIGH_RSS + 1024, HIGH_RSS + 2048, LOW_RSS])],
        health: mkHealth({ dropped: 3, saveFailures: 1 }),
      })
      assert.equal(w4.activeCount, 0)
      assert.equal(w4.resolvedCount, 3)
      const resolvedResource = w4.alerts.find(a => a.rule === 'resource_anomaly')!
      assert.equal(resolvedResource.status, 'resolved')
      assert.equal(resolvedResource.occurrences, 1)
      assert.ok(Date.parse(resolvedResource.cooldownUntil) > clockMs, 'must still be inside original cooldown window')

      clockMs += 60_000
      const reopened = await store.reconcile({
        nowMs: clockMs,
        recentHistoryRows15m: [okConfirmRow],
        problems: [],
        executions: [mkExec('exec-sustained', [HIGH_RSS, HIGH_RSS + 1024, HIGH_RSS + 2048])],
        health: mkHealth({ dropped: 3, saveFailures: 1 }),
      })
      const reopenedAlert = reopened.alerts.find(a => a.rule === 'resource_anomaly')!
      assert.equal(reopenedAlert.status, 'firing', 'resolved alert must reopen immediately even during cooldownUntil')
      assert.equal(reopenedAlert.resolvedAt, undefined)
      assert.equal(reopenedAlert.occurrences, 2)

      await store.close()
      const reloaded = await createObservabilityAlertStore({ filePath: alertPath, now: () => clockMs })
      try {
        for (let step = 1; step <= 3; step++) {
          clockMs += 60_000
          const res = await reloaded.reconcile({
            nowMs: clockMs,
            recentHistoryRows15m: [okConfirmRow],
            problems: [],
            executions: [],
            health: mkHealth({ dropped: step }),
          })
          const loss = res.alerts.find(a => a.rule === 'telemetry_loss')!
          assert.equal(loss.status, step < 3 ? 'resolved' : 'firing')
          if (step === 3) assert.equal(loss.occurrences, 2)
        }
      } finally {
        await reloaded.close()
      }

      await writeFile(alertPath, JSON.stringify({ schemaVersion: 1, lastEvaluatedAt: 'not-a-date', alerts: [] }), 'utf8')
      await assert.rejects(
        createObservabilityAlertStore({ filePath: alertPath, now: () => clockMs }),
        /corrupted observability alert lastEvaluatedAt/,
      )
      await writeFile(alertPath, JSON.stringify({ schemaVersion: 1, lastEvaluatedAt: iso(60_000), lastHistoryWindowEndMs: baseTime + 1, alerts: [] }), 'utf8')
      await assert.rejects(createObservabilityAlertStore({ filePath: alertPath }), /corrupted observability alert lastHistoryWindowEndMs/)
    } finally {
      await store.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('problem triage and alert stores preserve capacity-eviction candidates intact when atomicWrite fails', {
  category: 'unit',
  reason: 'Verifies stage-before-commit persistence: when a 5001st triage entry or 501st alert triggers capacity eviction and atomicWrite fails, evicted records remain intact in memory and across subsequent writes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-evict-rollback-'))
  try {
    const triagePath = join(root, 'triage.json')
    const fpFor = (idx: number) => idx.toString(16).padStart(64, '0')
    const initialItems = Array.from({ length: 5_000 }, (_, idx) => ({
      fingerprint: fpFor(idx),
      status: 'acknowledged' as const,
      linkedTaskId: `TASK-${idx}`,
      updatedBy: 'seed-admin',
      updatedAt: new Date(baseTime + idx * 1_000).toISOString(),
    }))
    await writeFile(triagePath, JSON.stringify({ schemaVersion: 1, items: initialItems }), 'utf8')

    let clockMs = baseTime + 6_000_000
    const triage = await createProblemTriageStore({ filePath: triagePath, now: () => clockMs })
    try {
      assert.equal(triage.list().length, 5_000)
      const oldestFp = fpFor(0)
      const newestFp = fpFor(4_999)
      const overflowFp = fpFor(5_000)
      assert.equal(triage.get(oldestFp)?.linkedTaskId, 'TASK-0')

      await unlink(triagePath)
      await mkdir(triagePath)

      await assert.rejects(
        triage.update({ fingerprint: overflowFp, status: 'in_progress', linkedTaskId: 'TASK-5000' }, 'admin-1'),
      )

      assert.equal(triage.list().length, 5_000)
      assert.equal(triage.get(oldestFp)?.linkedTaskId, 'TASK-0')
      assert.equal(triage.get(overflowFp), undefined)

      await rmdir(triagePath)
      clockMs += 1_000
      await triage.update({ fingerprint: newestFp, status: 'resolved', note: 'survived-write-failure' }, 'admin-1')
    } finally {
      await triage.close()
    }

    const reloadedTriage = await createProblemTriageStore({ filePath: triagePath, now: () => clockMs })
    try {
      assert.equal(reloadedTriage.list().length, 5_000)
      assert.equal(reloadedTriage.get(fpFor(0))?.linkedTaskId, 'TASK-0')
      assert.equal(reloadedTriage.get(fpFor(4_999))?.note, 'survived-write-failure')
    } finally {
      await reloadedTriage.close()
    }

    const alertPath = join(root, 'alerts.json')
    const seededAlerts = Array.from({ length: 500 }, (_, idx) => ({
      id: idx.toString(16).padStart(16, '0'),
      dedupKey: `agent_stalled:exec-${idx}`,
      rule: 'agent_stalled' as const,
      severity: 'warning' as const,
      status: 'resolved' as const,
      title: `Agent 执行疑似停滞：exec-${idx}`,
      detail: 'seeded',
      firstTriggeredAt: new Date(baseTime + idx * 1_000).toISOString(),
      lastTriggeredAt: new Date(baseTime + idx * 1_000).toISOString(),
      resolvedAt: new Date(baseTime + idx * 1_000 + 500).toISOString(),
      occurrences: 1,
      cooldownUntil: new Date(baseTime + idx * 1_000 + 60_000).toISOString(),
      evidence: { executionId: `exec-${idx}`, nodeIds: ['node-1'] },
    }))
    await writeFile(alertPath, JSON.stringify({ schemaVersion: 1, alerts: seededAlerts }), 'utf8')

    const alerts = await createObservabilityAlertStore({ filePath: alertPath, now: () => clockMs })
    const cleanHealth = buildObservationHealth({
      nowMs: clockMs,
      telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 1, closed: false },
      observationStorage: {
        startedAt: iso(0), lastReceivedAt: new Date(clockMs).toISOString(), lastSavedAt: new Date(clockMs).toISOString(),
        queued: 0, queuedBytes: 0, dropped: 0, evicted: 0, evictedImportant: 0,
        duplicates: 0, saveFailures: 0, restoreFailures: 0, readFailures: 0, cleanupFailures: 0,
        evidenceGap: false, stored: 1,
      },
      archive: null,
      nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 1 },
      queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
      history: { available: true, refreshedAt: new Date(clockMs).toISOString(), rawOldestAt: iso(0), rawNewestAt: new Date(clockMs).toISOString(), gaps: [] },
      businessConfirmation: { available: false, reason: 'test' },
      service: null,
    })
    const overflowStalledExec = {
      executionId: 'exec-overflow-500',
      nodeIds: ['node-1'],
      componentIds: ['agent-execution'],
      identities: { operationIds: ['exec-overflow-500'], requestIds: ['exec-overflow-500'], operationKeys: [], runIds: [] },
      state: 'suspected_stalled' as const,
      currentPhase: 'send_task' as const,
      startedAt: new Date(clockMs - 10 * 60_000).toISOString(),
      elapsedMs: 10 * 60_000,
      stalledMs: 6 * 60_000,
      phases: [],
      stalled: true,
      evidence: { traceIds: [], missingEvidence: [] },
    }
    try {
      await unlink(alertPath)
      await mkdir(alertPath)
      await assert.rejects(
        alerts.reconcile({
          nowMs: clockMs,
          recentHistoryRows15m: [],
          problems: [],
          executions: [overflowStalledExec],
          health: cleanHealth,
        }),
      )
      const afterFailedWrite = alerts.projectReadOnly({
        nowMs: clockMs,
        recentHistoryRows15m: [],
        problems: [],
        executions: [],
        health: cleanHealth,
      })
      assert.equal(afterFailedWrite.alerts.length, 500)
      assert.equal(afterFailedWrite.alerts.some(a => a.dedupKey === 'agent_stalled:exec-0'), true)
      assert.equal(afterFailedWrite.alerts.some(a => a.dedupKey === 'agent_stalled:exec-overflow-500'), false)
    } finally {
      await alerts.close()
    }
    await rmdir(alertPath)
    const held: ObservabilityAlert = {
      ...seededAlerts[0]!, dedupKey: 'feature_completion_drop:agent-work-launch', rule: 'feature_completion_drop',
      status: 'firing', resolvedAt: undefined, evidence: { featureId: 'agent-work-launch' },
    }
    await writeFile(alertPath, JSON.stringify({ schemaVersion: 1, alerts: [held, ...seededAlerts.slice(1)] }), 'utf8')
    const limited = await createObservabilityAlertStore({ filePath: alertPath, now: () => clockMs })
    try {
      const featureRow = (count: number) => ({
        start: iso(95 * 60_000), end: iso(100 * 60_000), featureId: 'agent-work-launch', componentId: 'agent-execution', version: '1.0.0',
        observed: count, confirmed: count, outcomes: { completed: count, failed: 0, pending: 0, recovered: 0, unmatched: 0 },
        completionRate: 1, confirmationRate: 1, durationMs: null, evidence: 'retained' as const,
      })
      const result = await limited.reconcile({
        nowMs: clockMs, problems: [], executions: [overflowStalledExec], health: cleanHealth,
        recentHistoryRows15m: [featureRow(49)],
      })
      assert.equal(result.alerts.length, 500)
      assert.equal(result.activeCount, 2)
      assert.equal(result.alerts.find(item => item.dedupKey === held.dedupKey)?.status, 'firing')
      assert.equal(result.alerts.some(item => item.dedupKey === 'agent_stalled:exec-1'), false)
      assert.equal(result.alerts.some(item => item.dedupKey === 'agent_stalled:exec-overflow-500'), true)
      const recovered = await limited.reconcile({
        nowMs: clockMs + 1_000, problems: [], health: cleanHealth, recentHistoryRows15m: [featureRow(50)],
        executions: [overflowStalledExec, { ...overflowStalledExec, executionId: 'exec-overflow-501' }],
      })
      assert.equal(recovered.alerts.length, 500)
      assert.equal(recovered.alerts.find(item => item.dedupKey === held.dedupKey)?.status, 'resolved')
      assert.equal(recovered.alerts.some(item => item.dedupKey === 'agent_stalled:exec-2'), false)
    } finally {
      await limited.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('alert delivery posts Alertmanager-compatible notifications once per incident cycle across restarts', {
  category: 'unit', reason: 'Control alerts need an outbound delivery path with explicit lifecycle deduplication, retries and persisted notification state.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'alert-delivery-'))
  const filePath = join(root, 'control.json.alert-delivery.json')
  const received: Array<{ authorization?: string; body: any }> = []
  let failures = 0
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    if (failures > 0) {
      failures--
      response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"busy"}')
      return
    }
    received.push({ authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/alerts`
  const eventually = async (check: () => boolean, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('condition timed out')
  }
  const alert = (status: 'firing' | 'resolved', occurrences: number, lastTriggeredAt = iso(0), resolvedAt?: string): ObservabilityAlert => ({
    id: '0123456789abcdef', dedupKey: 'feature_completion_drop:feature-x', rule: 'feature_completion_drop', severity: 'warning',
    status, title: '功能完成率下降：feature-x', detail: '近 15 分钟完成率 80.0%', firstTriggeredAt: iso(0), lastTriggeredAt,
    ...(resolvedAt ? { resolvedAt } : {}), occurrences, cooldownUntil: iso(900_000), evidence: { featureId: 'feature-x' },
  })
  const envelope = (alerts: ObservabilityAlert[], observedAt: string): ObservabilityAlertEnvelope => ({
    observedAt,
    activeCount: alerts.filter(item => item.status === 'firing').length,
    resolvedCount: alerts.filter(item => item.status === 'resolved').length,
    completeness: { history: { complete: true, reasons: [] }, release: { complete: true, reasons: [] }, problems: { complete: true, reasons: [] }, executions: { complete: true, reasons: [] } },
    config: checkedAlertRuleConfig(),
    alerts,
  })
  let delivery: ReturnType<typeof createAlertDelivery> | undefined
  try {
    assert.equal(checkedAlertWebhookUrl(undefined), undefined)
    assert.throws(() => createAlertDelivery({ filePath, url: 'ftp://alerts.example.com/hook' }), /must use https/)
    assert.throws(() => createAlertDelivery({ filePath, url: 'http://alerts.example.com/hook' }), /must use https/)
    assert.throws(() => createAlertDelivery({ filePath, url: 'https://user:secret@alerts.example.com/hook' }), /invalid alert webhook url/)
    assert.equal(checkedAlertWebhookToken(undefined), undefined)
    assert.throws(() => createAlertDelivery({ filePath, url, token: 'bad token' }), /invalid alert webhook token/)
    assert.throws(() => createAlertDelivery({ filePath, token: 'alert-token' }), /alert webhook token requires alert webhook url/)

    delivery = createAlertDelivery({ filePath, url, token: 'alert-token', now: () => baseTime })
    assert.equal(delivery.enabled, true)
    delivery.deliver(envelope([alert('firing', 1)], iso(0)))
    await eventually(() => received.length === 1 && delivery!.state().delivered === 1)
    const first = received[0]!
    assert.equal(first.authorization, 'Bearer alert-token')
    assert.equal(first.body.version, '4')
    assert.equal(first.body.status, 'firing')
    assert.equal(first.body.receiver, 'icode-teams-control')
    assert.equal(first.body.alerts.length, 1)
    const firing = first.body.alerts[0]
    assert.equal(firing.status, 'firing')
    assert.deepEqual(firing.labels, { alertname: 'feature_completion_drop', feature: 'feature-x', rule: 'feature_completion_drop', severity: 'warning' })
    assert.equal(firing.annotations.summary, '功能完成率下降：feature-x')
    assert.equal(firing.startsAt, iso(0))
    assert.equal(firing.endsAt, '0001-01-01T00:00:00Z')
    assert.match(firing.fingerprint, /^[a-f0-9]{16}$/)
    assert.equal(delivery.state().delivered, 1)
    assert.equal(delivery.status(alert('firing', 1)), 'delivered')

    delivery.deliver(envelope([alert('firing', 2, iso(900_000))], iso(900_000)))
    await delivery.flush()
    assert.equal(received.length, 1, 'continuous firing updates occurrences without starting a new notification cycle')

    delivery.deliver(envelope([alert('resolved', 2, iso(900_000), iso(1_000_000))], iso(1_000_000)))
    await eventually(() => received.length === 2)
    const resolved = received[1]!.body
    assert.equal(resolved.status, 'resolved')
    assert.equal(resolved.alerts[0].status, 'resolved')
    assert.equal(resolved.alerts[0].fingerprint, firing.fingerprint)
    assert.equal(resolved.alerts[0].endsAt, iso(1_000_000))
    assert.equal(resolved.alerts[0].startsAt, iso(0))

    delivery.deliver(envelope([alert('resolved', 2, iso(900_000), iso(1_000_000))], iso(1_100_000)))
    await delivery.flush()
    assert.equal(received.length, 2, 'resolved notifications are not repeated')

    delivery.deliver(envelope([alert('firing', 3, iso(1_200_000))], iso(1_200_000)))
    await eventually(() => received.length === 3)
    const refired = received[2]!.body.alerts[0]
    assert.equal(refired.status, 'firing')
    assert.notEqual(refired.fingerprint, firing.fingerprint)
    assert.equal(refired.startsAt, iso(1_200_000))
    await delivery.close()

    delivery = createAlertDelivery({ filePath, url, token: 'alert-token', now: () => baseTime })
    delivery.deliver(envelope([alert('firing', 4, iso(1_300_000))], iso(1_300_000)))
    await delivery.flush()
    assert.equal(received.length, 3, 'persisted delivery state suppresses duplicate firing notifications after restart')

    delivery.deliver(envelope([
      { ...alert('firing', 1), dedupKey: 'concentrated_fault:fingerprint-a', rule: 'concentrated_fault', title: '集中故障', detail: '影响 5 个节点', evidence: { fingerprint: 'fingerprint-a', nodeIds: ['node-1', 'node-2'] } },
    ], iso(1_400_000)))
    failures = 1
    await eventually(() => received.length === 4)
    assert.equal(received[3]!.body.alerts[0].labels.alertname, 'concentrated_fault')
    assert.equal(received[3]!.body.alerts[0].annotations.problemFingerprint, 'fingerprint-a')
    assert.equal(received[3]!.body.alerts[0].annotations.nodes, 'node-1,node-2')

    delivery.deliver(envelope([
      { ...alert('firing', 1), dedupKey: 'concentrated_fault:fingerprint-b', rule: 'concentrated_fault', title: '集中故障', detail: '影响 6 个节点', evidence: { fingerprint: 'fingerprint-b' } },
    ], iso(1_500_000)))
    failures = 3
    await eventually(() => delivery!.state().failed > 0)
    assert.match(delivery.state().lastError ?? '', /alert webhook responded 503/)
    assert.equal(delivery.status({ ...alert('firing', 1), dedupKey: 'concentrated_fault:fingerprint-b' }), 'failed')
    await delivery.close()

    await writeFile(filePath, '{corrupt')
    delivery = createAlertDelivery({ filePath, url, token: 'alert-token', now: () => baseTime })
    delivery.deliver(envelope([alert('firing', 5, iso(1_600_000))], iso(1_600_000)))
    await eventually(() => delivery!.state().lastError === 'alert delivery state is unreadable')
    assert.equal(await readFile(filePath, 'utf8'), '{corrupt', 'unreadable delivery state is never overwritten')
  } finally {
    await delivery?.close()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failed resolution survives restart without suppressing the next incident or acknowledging the wrong cycle', {
  category: 'unit',
  reason: 'An exhausted webhook retry must preserve the original recovery while the same alert key can recur and be delivered independently.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-cycle-delivery-'))
  const filePath = join(root, 'alerts.json')
  const deliveryFile = join(root, 'delivery.json')
  const received: AlertNotificationItem[] = []
  let failedResolutions = 0
  let rejectResolutions = true
  const openDelivery = () => createAlertDelivery({
    filePath: deliveryFile,
    url: 'http://127.0.0.1:9/alerts',
    request: async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as AlertNotificationPayload
      if (rejectResolutions && payload.status === 'resolved') {
        failedResolutions++
        return new Response(null, { status: 503 })
      }
      received.push(...payload.alerts)
      return new Response(null, { status: 200 })
    },
  })
  let store = await createObservabilityAlertStore({ filePath })
  let delivery = openDelivery()
  const tick = async (minute: number, completed: number) => {
    const offset = minute * 60_000
    const nowMs = baseTime + offset
    const health = buildObservationHealth({
      nowMs,
      telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 100, closed: false },
      observationStorage: {
        startedAt: iso(0), lastReceivedAt: iso(offset), lastSavedAt: iso(offset), queued: 0, queuedBytes: 0,
        dropped: 0, evicted: 0, evictedImportant: 0, duplicates: 0, saveFailures: 0, restoreFailures: 0,
        readFailures: 0, cleanupFailures: 0, evidenceGap: false, stored: 100,
      },
      nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 100 },
      queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
      history: { available: true, refreshedAt: iso(offset), rawOldestAt: iso(0), rawNewestAt: iso(offset), gaps: [] },
      businessConfirmation: { available: false, reason: 'test' },
    })
    const envelope = await store.reconcile({
      nowMs, health, problems: [], executions: [],
      recentHistoryRows15m: [{
        start: iso(offset - 300_000), end: iso(offset), featureId: 'launch', componentId: 'client', version: '1.0.0',
        observed: 100, confirmed: 100, completionRate: completed / 100, confirmationRate: 1,
        outcomes: { completed, failed: 100 - completed, pending: 0, unmatched: 0, recovered: 0 },
        durationMs: null, evidence: 'retained',
      }],
    })
    delivery.deliver(envelope)
    await within(delivery.flush(), 5_000, 'webhook retry batch')
    return envelope.alerts[0]!
  }
  try {
    const first = await tick(15, 80)
    assert.ok(first.cycle)
    assert.deepEqual((await tick(30, 80)).cycle, first.cycle)
    assert.equal(received.length, 1)
    assert.equal((await tick(45, 100)).status, 'resolved')
    assert.equal(failedResolutions, 3)
    assert.equal(delivery.state().failed, 1)
    await delivery.close()
    await store.close()
    store = await createObservabilityAlertStore({ filePath })
    delivery = openDelivery()
    const second = await tick(60, 80)
    assert.ok(second.cycle)
    assert.notEqual(second.cycle.id, first.cycle.id)
    assert.equal(received.length, 2)
    assert.equal(received[1]!.status, 'firing')
    assert.equal(received[1]!.fingerprint, second.cycle.id)
    assert.equal(received[1]!.startsAt, iso(3_600_000))
    assert.equal(failedResolutions, 6)
    await delivery.close()
    await store.close()
    store = await createObservabilityAlertStore({ filePath })
    delivery = openDelivery()
    rejectResolutions = false
    assert.deepEqual((await tick(75, 80)).cycle, second.cycle)
    assert.equal(received[2]!.endsAt, iso(45 * 60_000))
    await tick(90, 80)
    await tick(105, 100)
    await tick(120, 100)
    assert.deepEqual(received.map(item => [item.status, item.fingerprint]), [
      ['firing', first.cycle.id], ['firing', second.cycle.id],
      ['resolved', first.cycle.id], ['resolved', second.cycle.id],
    ])
    await store.close()
    await writeFile(filePath, JSON.stringify({ schemaVersion: 1, alerts: [{ ...first, cycle: { ...first.cycle, id: 'broken' } }] }))
    await assert.rejects(createObservabilityAlertStore({ filePath }), /corrupted observability alert cycle/)
  } finally {
    await delivery.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('pending resolution capacity is observable and invalid persisted notifications cannot be sent', {
  category: 'unit', reason: 'A receiver outage must not grow the retry queue without limit or cause unreadable state to be overwritten.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-resolution-limit-'))
  const filePath = join(root, 'delivery.json')
  const fingerprint = (i: number) => i.toString(16).padStart(16, '0')
  const rule = 'feature_completion_drop'
  const pendingResolutions = Array.from({ length: 500 }, (_, i) => ({
    status: 'resolved', fingerprint: fingerprint(i), startsAt: iso(0), endsAt: iso(1_000), generatorURL: '',
    labels: { alertname: rule, severity: 'warning', rule }, annotations: { summary: 'drop', detail: 'older incident' },
  }))
  const key = `${rule}:launch`
  const active = { status: 'firing', cycle: 1, fingerprint: fingerprint(500), startsAt: iso(2_000), notifiedAt: iso(2_000) }
  const state = { schemaVersion: 1, delivered: { [key]: active }, pendingResolutions }
  const envelope: ObservabilityAlertEnvelope = {
    observedAt: iso(3_000), activeCount: 0, resolvedCount: 1, config: checkedAlertRuleConfig(),
    completeness: { history: { complete: true, reasons: [] }, release: { complete: true, reasons: [] }, problems: { complete: true, reasons: [] }, executions: { complete: true, reasons: [] } },
    alerts: [{
      id: 'alert', dedupKey: key, rule, severity: 'warning', status: 'resolved', title: 'drop', detail: 'newest incident',
      firstTriggeredAt: iso(2_000), lastTriggeredAt: iso(2_000), resolvedAt: iso(3_000),
      occurrences: 1, cooldownUntil: iso(902_000), evidence: { featureId: 'launch' },
    }],
  }
  const sent: AlertNotificationPayload[] = []
  const open = () => createAlertDelivery({
    filePath, url: 'http://127.0.0.1:9/alerts',
    request: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as AlertNotificationPayload)
      return new Response(null, { status: 400 })
    },
  })
  let delivery = open()
  try {
    await writeFile(filePath, JSON.stringify(state))
    delivery.deliver(envelope)
    await delivery.flush()
    assert.equal(delivery.state().dropped, 1)
    assert.equal(sent[0]!.truncatedAlerts, 1)
    assert.equal(sent[0]!.alerts.length, 500)
    assert.equal(sent[0]!.alerts[0]!.fingerprint, fingerprint(1))
    assert.equal(sent[0]!.alerts.at(-1)!.fingerprint, fingerprint(500))
    assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')).pendingResolutions, sent[0]!.alerts)
    await delivery.close()
    const damaged = JSON.stringify({ ...state, pendingResolutions: [{ ...pendingResolutions[0], status: 'firing' }] })
    await writeFile(filePath, damaged)
    delivery = open()
    delivery.deliver(envelope)
    await delivery.flush()
    assert.equal(delivery.state().lastError, 'alert delivery state is unreadable')
    assert.equal(sent.length, 1)
    assert.equal(await readFile(filePath, 'utf8'), damaged)
  } finally {
    await delivery.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('alert delivery closing behind a blocked webhook saves queued recoveries without another request', {
  category: 'unit', reason: 'A normal shutdown must preserve the recovery of a delivered cycle before a restart can reopen the same alert key.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-delivery-shutdown-'))
  const filePath = join(root, 'delivery.json')
  const received: AlertNotificationItem[] = []
  let unblock!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => { unblock = resolve })
  const inFlight = new Promise<void>(resolve => { started = resolve })
  const open = () => createAlertDelivery({
    filePath, url: 'http://127.0.0.1:9/alerts',
    request: async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as AlertNotificationPayload
      received.push(...payload.alerts)
      if (received.length === 2) {
        started()
        await blocked
      }
      return new Response(null, { status: 200 })
    },
  })
  const incident = (featureId: string, cycle: number): ObservabilityAlert => ({
    id: featureId, dedupKey: `feature_completion_drop:${featureId}`, rule: 'feature_completion_drop', severity: 'warning',
    status: 'firing', title: 'drop', detail: featureId, firstTriggeredAt: iso(0), lastTriggeredAt: iso(cycle),
    cycle: { id: cycle.toString(16).padStart(16, '0'), startedAt: iso(cycle) },
    occurrences: 1, cooldownUntil: iso(900_000), evidence: { featureId },
  })
  const recovered = (alert: ObservabilityAlert): ObservabilityAlert => ({ ...alert, status: 'resolved', resolvedAt: iso(100) })
  const envelope = (...alerts: ObservabilityAlert[]): ObservabilityAlertEnvelope => ({
    observedAt: iso(200), activeCount: alerts.filter(alert => alert.status === 'firing').length,
    resolvedCount: alerts.filter(alert => alert.status === 'resolved').length, config: checkedAlertRuleConfig(),
    completeness: { history: { complete: true, reasons: [] }, release: { complete: true, reasons: [] }, problems: { complete: true, reasons: [] }, executions: { complete: true, reasons: [] } },
    alerts,
  })
  const first = incident('launch', 1)
  const second = incident('blocked', 2)
  const recurrence = incident('launch', 300)
  let delivery = open()
  try {
    delivery.deliver(envelope(first))
    await delivery.flush()
    delivery.deliver(envelope(first, second))
    await within(inFlight, 5_000, 'in-flight notification')
    delivery.deliver(envelope(recovered(first), second))
    delivery.deliver(envelope(recovered(first), recovered(second), recovered(incident('unsent', 3))))
    const closing = delivery.close()
    unblock()
    await within(Promise.all([closing, delivery.flush(), delivery.close()]), 5_000, 'closing delivery')
    assert.equal(received.length, 2)
    assert.equal(delivery.state().dropped, 0)
    const saved = JSON.parse(await readFile(filePath, 'utf8')) as { pendingResolutions: AlertNotificationItem[] }
    assert.deepEqual(saved.pendingResolutions.map(item => item.fingerprint), [first.cycle!.id, second.cycle!.id])
    delivery = open()
    delivery.deliver(envelope(recurrence, recovered(second)))
    delivery.deliver(envelope(recurrence, recovered(second)))
    await delivery.flush()
    assert.deepEqual(received.map(item => [item.status, item.fingerprint]), [
      ['firing', first.cycle!.id], ['firing', second.cycle!.id], ['firing', recurrence.cycle!.id],
      ['resolved', first.cycle!.id], ['resolved', second.cycle!.id],
    ])
  } finally {
    unblock()
    await delivery.close()
    await rm(root, { recursive: true, force: true })
  }
})
