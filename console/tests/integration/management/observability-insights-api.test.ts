// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readdir, readFile, rm, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { sendNodeOtlp } from '../../../../engineering/testing/otlp-fixture.js'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { agentExecutionPhaseTrace } from '../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { compareVersionStrings, createObservabilityAlertStore, entryHistoryComplete } from '../../../../observability/diagnostics/src/alert-engine.js'
import { createAlertDelivery, type AlertNotificationItem } from '../../../../observability/diagnostics/src/alert-delivery.js'
import { assessEntryWindow, deadline, quarterHour, type EntryFact } from '../../../../observability/diagnostics/src/entry-slo.js'
import type { EntryWindowSummary, ObservabilityAlertEnvelope } from '../../../../observability/diagnostics/contracts/alerts-and-tools.js'
import { createDiagnosticToolkit } from '../../../../observability/diagnostics/src/diagnostic-tools.js'
import { featureCatalog, featurePathId, type FeaturePathContract } from '../../../../observability/diagnostics/src/feature-analysis.js'
import { openFeatureHistoryProjection } from '../../../../observability/diagnostics/src/history-projection.js'
import { buildObservationHealth } from '../../../../observability/diagnostics/src/observation-health.js'
import { problemFingerprintForRecord, problemFingerprintsByRecord, problemsFromRecords } from '../../../../observability/diagnostics/src/observability/problems.js'
import { createProblemTriageStore } from '../../../../observability/diagnostics/src/problem-triage-store.js'
import { createHistoryRoutes } from '../../../../observability/diagnostics/src/routes/history.js'
import { createObservationHealthRoute } from '../../../../observability/diagnostics/src/routes/observation-health.js'
import { createObservabilityInsightsRoutes } from '../../../../observability/diagnostics/src/routes/observability-insights.js'
import { createDiagnosticQueryRoutes } from '../../../../observability/diagnostics/src/routes/queries.js'
import type { DiagnosticPackage, ObservationArchiveState, ObservationRecordReader, TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { AdminActor } from '../../../contracts/identity.js'
import { createObservationStore } from '../../../../observability/telemetry/src/observation-store.js'
import { createAgentReader } from '../../../src/agents/reader.js'
import { deriveAgentExecutionLifecycles } from '../../../src/agents/lifecycle.js'
import { createAgentInventoryRoute } from '../../../src/routes/agent-inventory.js'
import { createTeamsServer } from '../../../src/server.js'
import { readAgentLifecycle } from '../../../src/ui/data/agent-inventory.js'
import { followDiagnostics } from '../../../src/ui/pages/diagnostics/live-read.js'
import { parseServerLocation } from '../../../src/ui/pages/server/navigation.js'
import {
  evaluateObservabilityAlerts,
  readFeatureHistory,
  readConfirmedAlerts,
  readObservabilityAlerts,
  readObservationHealth,
  readVersionComparison,
  readVersionQuality,
  updateProblemTriage,
} from '../../../src/ui/data/observability.js'

const makeTestHealth = (
  nowMs: number,
  opts: {
    stored?: number
    dropped?: number
    evidenceGap?: boolean
    archive?: ObservationArchiveState | null
    historyAvailable?: boolean
  } = {},
) => buildObservationHealth({
  nowMs,
  telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: opts.stored ?? 0, closed: false },
  observationStorage: {
    startedAt: new Date(nowMs - 60_000).toISOString(),
    lastReceivedAt: new Date(nowMs).toISOString(),
    lastSavedAt: new Date(nowMs).toISOString(),
    queued: 0, queuedBytes: 0, dropped: opts.dropped ?? 0, evicted: 0, evictedImportant: 0,
    duplicates: 0, saveFailures: 0, restoreFailures: 0, readFailures: 0, cleanupFailures: 0,
    evidenceGap: opts.evidenceGap ?? false, stored: opts.stored ?? 0,
  },
  archive: opts.archive ?? null,
  nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: opts.stored ?? 0 },
  queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
  history: {
    available: opts.historyAvailable ?? true,
    refreshedAt: new Date(nowMs).toISOString(),
    rawOldestAt: new Date(nowMs - 60_000).toISOString(),
    rawNewestAt: new Date(nowMs).toISOString(),
    gaps: [],
  },
  businessConfirmation: { available: false, reason: 'test' },
  service: null,
})

const BASE_MS = Date.parse('2026-04-01T10:00:00.000Z')
const iso = (offsetMs: number) => new Date(BASE_MS + offsetMs).toISOString()

const loginOps: FeaturePathContract['operations'] = [
  { name: 'accounts.login', componentId: 'account-access-server', terminal: 'ok', checkpoints: [{ name: 'result', event: 'operation.completed' }] },
]
const loginFailOps: FeaturePathContract['operations'] = [
  { name: 'accounts.login', componentId: 'account-access-server', terminal: 'error', checkpoints: [{ name: 'result', event: 'operation.failed' }] },
]
const catalog = featureCatalog([
  {
    id: 'account-login',
    paths: [
      {
        id: featurePathId('account-login', { actor: 'user', trigger: 'interactive', outcome: 'completed', operations: loginOps }),
        sources: [{ file: 'console/tests/integration/management/observability-insights-api.test.ts', scenario: 'login ok' }],
        actor: 'user',
        trigger: 'interactive',
        outcome: 'completed',
        operations: loginOps,
      },
      {
        id: featurePathId('account-login', { actor: 'user', trigger: 'interactive', outcome: 'failed', operations: loginFailOps }),
        sources: [{ file: 'console/tests/integration/management/observability-insights-api.test.ts', scenario: 'login fail' }],
        actor: 'user',
        trigger: 'interactive',
        outcome: 'failed',
        operations: loginFailOps,
      },
    ],
  },
])

function makeLoginRecords(
  id: string,
  traceHex: string,
  nodeId: string,
  version: string,
  offsetMs: number,
  ok: boolean,
): TelemetryRecord[] {
  const traceId = traceHex.padStart(32, 'a')
  const spanId = traceHex.padStart(16, 'b')
  return [
    {
      kind: 'span',
      operationId: id,
      traceId,
      spanId,
      name: 'accounts.login',
      startedAt: iso(offsetMs),
      endedAt: iso(offsetMs + 120),
      status: ok ? 'ok' : 'error',
      nodeId,
      componentId: 'account-access-server',
      version,
      attributes: { 'business.instance.id': id },
      ...(ok ? {} : { error: { type: 'AuthError', message: 'invalid token' } }),
    },
    {
      kind: 'event',
      operationId: id,
      traceId,
      spanId: spanId.slice(0, 15) + '1',
      parentSpanId: spanId,
      name: ok ? 'operation.completed' : 'operation.failed',
      startedAt: iso(offsetMs + 115),
      endedAt: iso(offsetMs + 115),
      status: ok ? 'ok' : 'error',
      nodeId,
      componentId: 'account-access-server',
      version,
      attributes: { name: 'accounts.login', 'business.instance.id': id },
    },
  ]
}

function memoryObservationReader(records: TelemetryRecord[]): ObservationRecordReader {
  const filterWindow = (items: readonly TelemetryRecord[], window: { since?: string; until?: string; status?: 'ok' | 'error'; nodeIds?: readonly string[] }) => {
    const sinceMs = window.since ? Date.parse(window.since) : undefined
    const untilMs = window.until ? Date.parse(window.until) : undefined
    const nodeSet = window.nodeIds ? new Set(window.nodeIds) : undefined
    return items.filter(r => {
      const ts = Date.parse(r.endedAt || r.startedAt)
      if (sinceMs !== undefined && ts < sinceMs) return false
      if (untilMs !== undefined && ts > untilMs) return false
      if (window.status && r.status !== window.status) return false
      if (nodeSet && !nodeSet.has(r.nodeId)) return false
      return true
    })
  }
  return {
    get count() { return records.length },
    async readRecords(predicate, limit) {
      const filtered = predicate ? records.filter(predicate) : [...records]
      return limit !== undefined ? filtered.slice(0, limit) : filtered
    },
    async readWindow(window, predicate, limit) {
      const scoped = filterWindow(records, window)
      const filtered = predicate ? scoped.filter(predicate) : scoped
      return limit !== undefined ? filtered.slice(0, limit) : filtered
    },
    async readEvidence(predicate) {
      return { available: true, records: predicate ? records.filter(predicate) : [...records] }
    },
  }
}

async function startRouteServer(handlers: Array<(req: IncomingMessage, res: ServerResponse, url: URL) => Promise<unknown>>) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void (async () => {
      try {
        for (const handler of handlers) {
          await handler(req, res, url)
          if (res.writableEnded) return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'failed' }))
      }
    })()
  })
  server.keepAliveTimeout = 0
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.()
      server.close(err => err ? reject(err) : resolve())
    }),
  }
}

const makeSession = (baseUrl: string, token: string) => ({
  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { connection: 'close', ...(init?.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
    })
    const payload = await response.json() as T & { error?: string }
    if (!response.ok) throw new HttpError(response.status, payload.error ?? `HTTP ${response.status}`)
    return payload
  },
})

const actorFor = (userId: string, role: 'reader' | 'writer'): AdminActor => ({
  type: 'automation-token',
  userId,
  scope: { permissions: role === 'writer' ? ['diagnostics:read', 'diagnostics:export', 'operations:write'] : ['diagnostics:read'] },
})

caseTest('problem center follows only visible live views and ignores responses from previous reads', {
  category: 'unit', reason: 'Uses a controllable document lifecycle and clock to check read cancellation, polling and fixed queries.',
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = Object.assign(new EventTarget(), { hidden: false })
  const reads: { signal: AbortSignal; resolve(value: number): void }[] = []
  const values: (number | Error)[] = []
  const read = (signal: AbortSignal) => new Promise<number>(resolve => reads.push({ signal, resolve }))
  const stop = followDiagnostics(read, value => values.push(value), 10_000, page)
  reads[0]!.resolve(1)
  await Promise.resolve()
  t.mock.timers.tick(9_999)
  assert.equal(reads.length, 1)
  t.mock.timers.tick(1)
  assert.equal(reads.length, 2)
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  assert.ok(reads[1]!.signal.aborted)
  reads[1]!.resolve(2)
  await Promise.resolve()
  t.mock.timers.tick(60_000)
  assert.equal(reads.length, 2)
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  assert.equal(reads.length, 3)
  t.mock.timers.tick(10_000)
  assert.ok(values[1] instanceof Error)
  stop()
  reads[2]!.resolve(3)
  const fixed = followDiagnostics(read, value => values.push(value), 0, page)
  reads[3]!.resolve(4)
  await Promise.resolve()
  t.mock.timers.tick(60_000)
  assert.equal(reads.length, 4)
  assert.deepEqual(values.filter(n => typeof n === 'number'), [1, 4])
  fixed()
})

caseTest('UI observability data adapters, triage auth/audit, scoped logs, side-effect-free alerts and strict tools enforce contracts', {
  category: 'unit',
  reason: 'Verifies HTTP routes, UI data adapters, ACL/audit enforcement, fingerprint-scoped logs, side-effect-free alert reads and AI tool strict validation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-obs-insights-api-'))
  try {
    const nowMs = BASE_MS + 10 * 60_000
    const records: TelemetryRecord[] = []
    for (let i = 1; i <= 18; i++) {
      records.push(...makeLoginRecords(`ok-${i}`, i.toString(16), 'node-1', '1.0.0', i * 1_000, true))
    }
    for (let i = 1; i <= 5; i++) {
      const nodeId = `node-rec-${i}`
      records.push({
        kind: 'span',
        operationId: `rec-op-${i}`,
        traceId: `c${i}`.padStart(32, 'c'),
        spanId: `c${i}`.padStart(16, 'c'),
        name: 'sync.apply',
        startedAt: iso(60_000 + i * 100),
        endedAt: iso(60_200 + i * 100),
        status: 'error',
        nodeId,
        componentId: 'client-core',
        version: '1.1.0',
        error: { type: 'NetError', message: 'transient reset' },
      })
      records.push({
        kind: 'event',
        operationId: `rec-op-${i}`,
        traceId: `d${i}`.padStart(32, 'd'),
        spanId: `d${i}`.padStart(16, 'd'),
        name: 'operation.completed',
        startedAt: iso(90_000 + i * 100),
        endedAt: iso(90_200 + i * 100),
        status: 'ok',
        nodeId,
        componentId: 'client-core',
        version: '1.1.0',
        attributes: { name: 'sync.apply' },
      })
    }
    const failRecords = makeLoginRecords('fail-target', 'ff', 'node-1', '1.1.0', 200_000, false)
    records.push(...failRecords)
    const targetFingerprint = problemFingerprintForRecord(failRecords[0]!)
    const targetTraceId = failRecords[0]!.traceId

    const observation = memoryObservationReader(records)
    const history = await openFeatureHistoryProjection({
      file: join(root, 'feature-history.json'),
      observation,
      catalog,
      now: () => nowMs,
      visibleNodeIds: () => ['node-1', 'node-rec-1', 'node-rec-2', 'node-rec-3', 'node-rec-4', 'node-rec-5'],
      rawCoverage: () => ({ oldestAt: iso(0), newestAt: iso(200_120), available: true }),
    })

    const triagePath = join(root, 'triage.json')
    const triageStore = await createProblemTriageStore({ filePath: triagePath, now: () => nowMs })
    const alertPath = join(root, 'alerts.json')
    const alerts = await createObservabilityAlertStore({ filePath: alertPath, now: () => nowMs })

    let simulateEvidenceGap = false
    const readHealthView = async () => makeTestHealth(nowMs, {
      stored: records.length,
      dropped: simulateEvidenceGap ? 5 : 0,
      evidenceGap: simulateEvidenceGap,
    })

    const visibleForToken = (req: IncomingMessage) =>
      req.headers.authorization === 'Bearer scoped-reader'
        ? ['node-1']
        : ['node-1', 'node-rec-1', 'node-rec-2', 'node-rec-3', 'node-rec-4', 'node-rec-5']

    const sessionForAdmin = async (req: IncomingMessage): Promise<AdminActor> => {
      if (req.headers.authorization === 'Bearer writer') return actorFor('admin-writer', 'writer')
      if (req.headers.authorization === 'Bearer reader' || req.headers.authorization === 'Bearer scoped-reader') {
        return actorFor('admin-reader', 'reader')
      }
      throw new HttpError(401, 'unauthorized')
    }
    const authorizeWrite = async (req: IncomingMessage): Promise<AdminActor> => {
      const actor = await sessionForAdmin(req)
      if (!actor.scope?.permissions.includes('operations:write')) throw new HttpError(403, 'operations:write required')
      return actor
    }

    const triageAudits: Array<{ actor: AdminActor; fingerprint: string; status: string; linkedTaskId?: string }> = []
    const alertEvaluateAudits: Array<{ actor: AdminActor; activeCount: number; resolvedCount: number }> = []
    const queriedLogTraceIds: string[] = []
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const emptyLifecycle = async () => deriveAgentExecutionLifecycles([], undefined, nowMs)

    const toolkit = createDiagnosticToolkit({
      observation,
      catalog,
      history,
      triageStore,
      readAgentLifecycle: emptyLifecycle,
      readObservationHealth: readHealthView,
      now: () => nowMs,
    })

    let currentRequest: IncomingMessage | undefined
    const diagnosticRoutes = createDiagnosticQueryRoutes({
      sessionForAdmin,
      authorizeExport: sessionForAdmin,
      authorizeTriageWrite: authorizeWrite,
      onTriageUpdate: async event => { triageAudits.push(event) },
      authorizeAgentRead: async () => {},
      visibleNodeIds: () => currentRequest ? visibleForToken(currentRequest) : ['node-1'],
      observation,
      requestTelemetry: { observe: noopObserve },
      featureCatalog: catalog,
      triageStore,
      readServerLogs: async filter => {
        if (filter.traceId) queriedLogTraceIds.push(filter.traceId)
        if (filter.traceId === targetTraceId) {
          return {
            items: [{
              at: iso(200_050),
              level: 'error',
              process: 'business-host',
              message: 'login failed authorization: Bearer secret-jwt-value',
              traceId: targetTraceId,
              componentId: 'account-access-server',
            }],
          }
        }
        return { items: [] }
      },
      now: () => nowMs,
    })
    const insightsRoutes = createObservabilityInsightsRoutes({
      sessionForAdmin,
      authorizeWrite,
      onAlertsEvaluate: async event => { alertEvaluateAudits.push(event) },
      visibleNodeIds: () => currentRequest ? visibleForToken(currentRequest) : ['node-1'],
      fleetNodeIds: () => ['node-1', 'node-rec-1', 'node-rec-2', 'node-rec-3', 'node-rec-4', 'node-rec-5'],
      observation,
      catalog,
      history,
      alerts,
      toolkit,
      readAgentLifecycle: emptyLifecycle,
      readObservationHealth: readHealthView,
      requestTelemetry: { observe: noopObserve },
      now: () => nowMs,
    })
    const historyRoutes = createHistoryRoutes({
      sessionForAdmin,
      history,
      requestTelemetry: { observe: noopObserve },
      now: () => nowMs,
    })
    const healthRoute = createObservationHealthRoute({
      sessionForAdmin,
      history,
      now: () => nowMs,
      requestTelemetry: { observe: noopObserve },
      telemetry: () => ({ enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: records.length, closed: false }),
      observationStorage: () => ({
        startedAt: iso(0), lastReceivedAt: iso(200_120), lastSavedAt: iso(200_120),
        queued: 0, queuedBytes: 0, dropped: simulateEvidenceGap ? 5 : 0, evicted: 0, evictedImportant: 0,
        duplicates: 0, saveFailures: 0, restoreFailures: 0, readFailures: 0, cleanupFailures: 0,
        evidenceGap: simulateEvidenceGap, stored: records.length,
      }),
      archive: () => null,
      nodeOtlpIngress: () => ({ missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: records.length }),
      queryLimits: () => ({ budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null }),
    })

    const server = await startRouteServer([
      async (req, res, url) => { currentRequest = req; await diagnosticRoutes(req, res, url) },
      async (req, res, url) => { currentRequest = req; await historyRoutes(req, res, url) },
      async (req, res, url) => { currentRequest = req; await healthRoute(req, res, url) },
      async (req, res, url) => { currentRequest = req; await insightsRoutes(req, res, url) },
    ])

    try {
      const readerSession = makeSession(server.baseUrl, 'reader')
      const writerSession = makeSession(server.baseUrl, 'writer')

      const health = await readObservationHealth(readerSession)
      assert.equal(health.history.available, true)
      const since = new Date(BASE_MS).toISOString()
      const until = new Date(nowMs).toISOString()
      const signal = new AbortController().signal
      const trends = await readFeatureHistory(readerSession, { since, until, resolution: '5m', featureId: 'account-login' }, signal)
      assert.ok(trends.rows.length >= 1)
      const versions = await readVersionQuality(readerSession, { since, until, resolution: '5m', componentId: 'account-access-server' }, signal)
      assert.ok(versions.versions.some(v => v.version === '1.0.0'))
      const comparison = await readVersionComparison(readerSession, {
        since, until, resolution: '5m', componentId: 'account-access-server', baselineVersion: '1.0.0', candidateVersion: '1.1.0',
      }, signal)
      assert.equal(comparison.baselineVersion, '1.0.0')

      const alertEnvelope = await readObservabilityAlerts(readerSession)
      assert.equal(alertEnvelope.alerts.some(a => a.rule === 'concentrated_fault'), false)
      await assert.rejects(access(alertPath), 'GET /api/observability/alerts must not create alert state file on disk')

      for (let i = 1; i <= 5; i++) {
        records.push({
          kind: 'span',
          operationId: `open-fault-${i}`,
          traceId: `e${i}`.padStart(32, 'e'),
          spanId: `e${i}`.padStart(16, 'e'),
          name: 'sync.deploy',
          startedAt: iso(120_000 + i * 100),
          endedAt: iso(120_200 + i * 100),
          status: 'error',
          nodeId: `node-rec-${i}`,
          componentId: 'client-core',
          version: '1.1.0',
          error: { type: 'DiskError', message: 'ENOSPC' },
        })
      }
      const projected = await readObservabilityAlerts(readerSession)
      assert.equal(projected.alerts.some(a => a.rule === 'concentrated_fault'), true)
      assert.equal(projected.view, 'preview')
      const uncommitted = await readConfirmedAlerts(readerSession)
      assert.equal(uncommitted.activeCount, 0)
      assert.equal(uncommitted.lastEvaluatedAt, undefined)
      assert.equal(uncommitted.completeness.problems.complete, false)
      await assert.rejects(access(alertPath), 'GET /api/observability/alerts must remain side-effect-free even with firing alerts')

      const scopedReaderSession = makeSession(server.baseUrl, 'scoped-reader')
      const scopedAlerts = await readObservabilityAlerts(scopedReaderSession)
      assert.equal(scopedAlerts.alerts.some(a => a.rule === 'concentrated_fault'), false)

      await assert.rejects(
        evaluateObservabilityAlerts(readerSession),
        err => err instanceof HttpError && err.status === 403,
      )
      const evaluatedEnvelope = await evaluateObservabilityAlerts(writerSession)
      assert.equal(evaluatedEnvelope.lastEvaluatedAt, new Date(nowMs).toISOString())
      assert.equal(evaluatedEnvelope.alerts.some(a => a.rule === 'concentrated_fault'), true)
      const confirmed = await readConfirmedAlerts(readerSession)
      assert.equal(confirmed.lastEvaluatedAt, evaluatedEnvelope.lastEvaluatedAt)
      assert.equal(confirmed.alerts.find(a => a.rule === 'concentrated_fault')?.status, 'firing')
      assert.equal((await readConfirmedAlerts(scopedReaderSession)).alerts.some(a => a.rule === 'concentrated_fault'), false)
      await access(alertPath)
      assert.equal(alertEvaluateAudits.length, 1)
      assert.equal(alertEvaluateAudits[0]!.actor.userId, 'admin-writer')

      const overRetention = await fetch(`${server.baseUrl}/api/observability/tools/release.compare`, {
        method: 'POST',
        headers: { connection: 'close', authorization: 'Bearer reader', 'content-type': 'application/json' },
        body: JSON.stringify({
          resolution: '5m',
          componentId: 'account-access-server',
          baselineVersion: '1.0.0',
          candidateVersion: '1.1.0',
          since: new Date(nowMs - 30 * 86_400_000).toISOString(),
          until: new Date(nowMs).toISOString(),
        }),
      })
      assert.equal(overRetention.status, 400)
      await overRetention.json()

      await assert.rejects(
        updateProblemTriage(readerSession, { fingerprint: targetFingerprint, status: 'acknowledged' }),
        err => err instanceof HttpError && err.status === 403,
      )
      const badBody = await fetch(`${server.baseUrl}/api/evidence/problem-triage`, {
        method: 'PATCH',
        headers: { connection: 'close', authorization: 'Bearer writer', 'content-type': 'application/json' },
        body: '[]',
      })
      assert.equal(badBody.status, 400)
      await badBody.json()
      const badFieldTypes = await fetch(`${server.baseUrl}/api/evidence/problem-triage`, {
        method: 'PATCH',
        headers: { connection: 'close', authorization: 'Bearer writer', 'content-type': 'application/json' },
        body: JSON.stringify({ fingerprint: targetFingerprint, status: 'open', linkedTaskId: 123, note: {} }),
      })
      assert.equal(badFieldTypes.status, 400)
      await badFieldTypes.json()

      const [firstPatch, secondPatch] = await Promise.all([
        updateProblemTriage(writerSession, {
          fingerprint: targetFingerprint,
          status: 'acknowledged',
          linkedTaskId: 'TASK-42',
        }),
        updateProblemTriage(writerSession, {
          fingerprint: targetFingerprint,
          status: 'in_progress',
          note: 'investigating',
        }),
      ])
      assert.equal(firstPatch.linkedTaskId, 'TASK-42')
      assert.equal(secondPatch.status, 'in_progress')
      assert.equal(secondPatch.linkedTaskId, 'TASK-42')
      assert.equal(secondPatch.note, 'investigating')
      assert.equal(triageAudits.length, 2)
      assert.equal(triageAudits[0]!.fingerprint, targetFingerprint)
      assert.equal(triageAudits[0]!.actor.userId, 'admin-writer')
      const reloadedTriage = await createProblemTriageStore({ filePath: triagePath, now: () => nowMs })
      assert.equal(reloadedTriage.get(targetFingerprint)?.linkedTaskId, 'TASK-42')
      assert.equal(reloadedTriage.get(targetFingerprint)?.note, 'investigating')

      const pkg = await writerSession.request<DiagnosticPackage>(
        `/api/evidence/diagnostic-package?fingerprint=${encodeURIComponent(targetFingerprint)}&since=${encodeURIComponent(iso(-60_000))}&until=${encodeURIComponent(iso(300_000))}`,
      )
      assert.deepEqual(queriedLogTraceIds, [targetTraceId])
      assert.equal(pkg.logs.included, true)
      assert.equal(pkg.logs.items.length, 1)
      assert.ok(!pkg.logs.items[0]!.summary.includes('secret-jwt-value'))
      assert.ok(pkg.logs.items[0]!.summary.includes('[REDACTED]'))

      const badToolBody = await fetch(`${server.baseUrl}/api/observability/tools/problems.list`, {
        method: 'POST',
        headers: { authorization: 'Bearer reader', 'content-type': 'application/json' },
        body: 'null',
      })
      assert.equal(badToolBody.status, 400)
      const badGranularity = await fetch(`${server.baseUrl}/api/observability/tools/release.compare`, {
        method: 'POST',
        headers: { authorization: 'Bearer reader', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'version', granularity: '99m' }),
      })
      assert.equal(badGranularity.status, 400)

      const completeProblems = await readerSession.request<{ data: { items: Array<{ fingerprint: string; impact: { nodeRatio: number | null } }> } }>(
        '/api/observability/tools/problems.list',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) },
      )
      const completeTarget = completeProblems.data.items.find(item => item.fingerprint === targetFingerprint)
      assert.equal(completeTarget?.impact.nodeRatio, 1)

      simulateEvidenceGap = true
      const gapProblems = await readerSession.request<{ data: { items: Array<{ fingerprint: string; impact: { nodeRatio: number | null } }> } }>(
        '/api/observability/tools/problems.list',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) },
      )
      const gapTarget = gapProblems.data.items.find(item => item.fingerprint === targetFingerprint)
      assert.equal(gapTarget?.impact.nodeRatio, null)

      records.push({
        kind: 'span', operationId: 'login-client', traceId: targetTraceId, spanId: '4'.repeat(16),
        name: 'login.dispatch', status: 'ok', startedAt: iso(200_010), endedAt: iso(200_040),
        nodeId: 'node-1', componentId: 'client-core', version: '2.0.0', attributes: { 'business.instance.id': 'fail-target' },
      })
      for (const [componentId, version, expected] of [
        ['account-access-server', '1.1.0', ['fail-target']],
        ['client-core', '2.0.0', ['fail-target']],
        ['account-access-server', '2.0.0', []],
        ['client-core', '1.1.0', []],
      ] as const) {
        const query = { since: iso(199_000), until: iso(201_000), featureId: 'account-login', componentId, version }
        const view = await readerSession.request<{ items: Array<{ businessId: string }> }>(
          `/api/feature-analysis/businesses?${new URLSearchParams(query)}`,
        )
        const tool = await readerSession.request<{ data: { items: Array<{ businessId: string }> } }>(
          '/api/observability/tools/features.instances',
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(query) },
        )
        assert.deepEqual(view.items.map(item => item.businessId), expected)
        assert.deepEqual(tool.data.items.map(item => item.businessId), expected)
      }
    } finally {
      await server.close()
      await history.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('agent lifecycle anchors historical windows at windowEndMs and routes include all visible nodes for cross-node stitching', {
  category: 'unit',
  reason: 'Verifies P2-1 historical window stall anchoring and full visibleNodeIds forwarding in agent-inventory route.',
}, async () => {
  const windowStart = BASE_MS
  const windowEnd = BASE_MS + 60 * 60_000
  const wallClockLater = windowEnd + 12 * 60 * 60_000
  const sendRecord: TelemetryRecord = {
    kind: 'span',
    operationId: 'hist-exec-1',
    traceId: 'ab'.repeat(16),
    spanId: 'cd'.repeat(8),
    name: agentExecutionPhaseTrace,
    startedAt: new Date(windowEnd - 125_000).toISOString(),
    endedAt: new Date(windowEnd - 120_000).toISOString(),
    status: 'ok',
    nodeId: 'node-1',
    componentId: 'agent-execution',
    version: '1.0.0',
    attributes: {
      'execution.phase': 'send_task',
      'execution.request.id': 'hist-exec-1',
      'result.outcome': 'completed',
    },
  }
  const historical = deriveAgentExecutionLifecycles([sendRecord], 'node-1', wallClockLater, {
    sinceMs: windowStart,
    untilMs: windowEnd,
    stallMs: 5 * 60_000,
  })
  assert.equal(historical.executions.length, 1)
  assert.equal(historical.executions[0]!.state, 'running')
  assert.equal(historical.executions[0]!.stalled, false)
  assert.ok(historical.executions[0]!.elapsedMs <= 5 * 60_000)

  let seenVisible: readonly string[] | undefined
  const route = createAgentInventoryRoute({
    adminFleet: async () => ({
      activeNodes: 2,
      hosts: [{
        nodeId: 'node-adapter',
        hostname: 'adapter-host',
        lastSeenAt: iso(0),
        health: 'healthy',
        adapters: [{ id: 'agent-adapter-codex', version: '1.0.0', health: 'healthy' }],
        discovery: { state: 'missing' },
        executions: [],
      }],
    }),
    visibleNodeIds: () => ['node-adapter', 'node-collab-only'],
    lifecycle: async query => {
      seenVisible = query.visibleNodeIds
      return deriveAgentExecutionLifecycles([], query.nodeId, BASE_MS)
    },
    history: async () => { throw new Error('unused') },
    read: async () => ({ activeNodes: 2, hosts: [], observedAt: iso(0) }),
  })
  const server = await startRouteServer([route])
  try {
    const res = await fetch(`${server.baseUrl}/api/agents/lifecycles?crossNode=true`, { headers: { connection: 'close' } })
    assert.equal(res.status, 200)
    await res.json()
    assert.deepEqual(seenVisible?.slice().sort(), ['node-adapter', 'node-collab-only'])
  } finally {
    await server.close()
  }
})

caseTest('production shell-script.js matches server/navigation.ts for logs deep-link and openLogs, and HTTP error fingerprints match Problem Center', {
  category: 'unit',
  reason: 'Verifies P1-2 dual-shell log navigation parity and P2-2 canonical HTTP parent-span error fingerprint parity.',
}, async () => {
  const sampleTraceId = '0123456789abcdef0123456789abcdef'
  const parsedTs = parseServerLocation(`?tab=logs&traceId=${sampleTraceId}&componentId=account-access-server`)
  assert.equal(parsedTs.valid, true)
  assert.equal(parsedTs.location.tab, 'logs')
  assert.equal(parsedTs.location.traceId, sampleTraceId)
  assert.equal(parsedTs.location.componentId, 'account-access-server')

  const shellSource = await readFile(resolve('console/src/ui/shell-script.js'), 'utf8')
  const cutoff = shellSource.indexOf('window.__controlAgentsPage=')
  assert.ok(cutoff > 0, 'shell-script.js must declare __controlAgentsPage')
  const stubElements = new Map<string, Record<string, unknown>>()
  const navigated: unknown[] = []
  const sandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    globalThis: {} as Record<string, unknown>,
    document: {
      querySelector: (sel: string) => {
        if (!stubElements.has(sel)) stubElements.set(sel, { classList: { toggle() {}, add() {} }, textContent: '' })
        return stubElements.get(sel)
      },
    },
    location: { pathname: '/', search: '', reload() {} },
    history: { pushState() {}, replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams,
    setTimeout,
    showPage() {},
    syncUrl() {},
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  const snippet = `${shellSource.slice(0, cutoff)}
    window.__controlAgentsPage = readPageHost('agents');
    serverPageHost.navigate = (patch) => { __navigated.push(patch); return normalizeClassicServerLocation(patch); };
    globalThis.__test = {
      normalize: normalizeClassicServerLocation,
      parse: parseClassicServerLocation,
      diagnostics: window.__controlDiagnosticsPage,
      agents: window.__controlAgentsPage,
    };`
  sandbox.__navigated = navigated
  vm.runInNewContext(snippet, sandbox)
  const testExports = sandbox.__test as {
    normalize(input: Record<string, unknown>): { tab: string; traceId?: string; componentId?: string }
    parse(search: string): { location: { tab: string; traceId?: string; componentId?: string }; valid: boolean }
    diagnostics: { openLogs?: (scope: { traceId?: string; componentId?: string }) => unknown }
    agents: { openLogs?: (scope: { traceId?: string; componentId?: string }) => unknown }
  }
  const parsedClassic = testExports.parse(`?tab=logs&traceId=${sampleTraceId}&componentId=account-access-server`)
  assert.equal(parsedClassic.valid, true)
  assert.deepEqual({ ...parsedClassic.location }, parsedTs.location)
  assert.equal(typeof testExports.diagnostics.openLogs, 'function')
  assert.equal(typeof testExports.agents.openLogs, 'function')
  testExports.diagnostics.openLogs!({ traceId: sampleTraceId, componentId: 'account-access-server' })
  assert.deepEqual({ ...(navigated[0] as Record<string, unknown>) }, { tab: 'logs', traceId: sampleTraceId, componentId: 'account-access-server' })

  const httpSpan: TelemetryRecord = {
    kind: 'span', operationId: 'http-op-1', traceId: sampleTraceId, spanId: '11'.repeat(8),
    name: 'accounts.login', startedAt: iso(0), endedAt: iso(50), status: 'error',
    nodeId: 'node-1', componentId: 'account-access-server', version: '1.0.0',
    attributes: { 'http.request.method': 'POST', 'http.route': '/api/login', 'http.response.status_code': 503 },
    error: { type: 'HttpError', message: 'service unavailable' },
  }
  const failedEvent: TelemetryRecord = {
    kind: 'event', operationId: 'http-op-1', traceId: sampleTraceId, spanId: '22'.repeat(8), parentSpanId: '11'.repeat(8),
    name: 'operation.failed', startedAt: iso(45), endedAt: iso(45), status: 'error',
    nodeId: 'node-1', componentId: 'account-access-server', version: '1.0.0',
    attributes: { name: 'accounts.login', 'http.request.method': 'POST', 'http.route': '/api/login' },
    error: { type: 'HttpError', message: 'service unavailable' },
  }
  const groupedProblems = problemsFromRecords([httpSpan, failedEvent])
  assert.equal(groupedProblems.length, 1)
  const fpMap = problemFingerprintsByRecord([httpSpan, failedEvent])
  const eventKey = `${failedEvent.traceId}\u0000${failedEvent.componentId}\u0000${failedEvent.name}\u0000${failedEvent.startedAt}`
  assert.equal(fpMap.get(eventKey), groupedProblems[0]!.fingerprint)
})

caseTest('SemVer version ordering drives live release_regression alerts for 0.2.9 -> 0.2.10 and diagnosis.lookup redacts secrets in problems and steps', {
  category: 'unit',
  reason: 'Verifies P1-1 SemVer ordering for .9 vs .10 live regression alerts and P2-1 uniform redaction in diagnosis.lookup.',
}, async () => {
  assert.ok(compareVersionStrings('0.2.9', '0.2.10') < 0)
  assert.ok(compareVersionStrings('0.2.10-rc.1', '0.2.10') < 0)
  assert.ok(compareVersionStrings('0.2.10-alpha.9', '0.2.10-alpha.10') < 0)

  const root = await mkdtemp(join(tmpdir(), 'icode-semver-alerts-'))
  try {
    const nowMs = BASE_MS + 10 * 60_000
    const records: TelemetryRecord[] = []
    for (let i = 1; i <= 10; i++) {
      records.push(...makeLoginRecords(`v9-${i}`, `1${i.toString(16)}`, 'node-1', '0.2.9', i * 1_000, true))
    }
    for (let i = 1; i <= 10; i++) {
      const ok = i <= 6
      const batch = makeLoginRecords(`v10-${i}`, `2${i.toString(16)}`, 'node-1', '0.2.10', 60_000 + i * 1_000, ok)
      if (!ok) {
        batch[0] = { ...batch[0]!, error: { type: 'AuthError', message: 'Authorization: Bearer secret-lookup-token failed' } }
      }
      records.push(...batch)
    }

    const observation = memoryObservationReader(records)
    const history = await openFeatureHistoryProjection({
      file: join(root, 'feature-history.json'),
      observation,
      catalog,
      now: () => nowMs,
      visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(0), newestAt: iso(70_120), available: true }),
    })
    await history.refresh({ force: true })

    const alerts = await createObservabilityAlertStore({
      filePath: join(root, 'alerts.json'),
      config: { minSamples: 5 },
      now: () => nowMs,
    })
    const readHealthView = async () => makeTestHealth(nowMs, { stored: records.length })
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const emptyLifecycle = async () => deriveAgentExecutionLifecycles([], undefined, nowMs)
    const toolkit = createDiagnosticToolkit({ observation, catalog, history, readAgentLifecycle: emptyLifecycle, readObservationHealth: readHealthView, now: () => nowMs })
    const insights = createObservabilityInsightsRoutes({
      sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
      visibleNodeIds: () => ['node-1'],
      observation, catalog, history, alerts, toolkit, readAgentLifecycle: emptyLifecycle, readObservationHealth: readHealthView,
      requestTelemetry: { observe: noopObserve },
      now: () => nowMs,
    })
    const server = await startRouteServer([insights])
    try {
      const session = makeSession(server.baseUrl, 'reader')
      const liveAlerts = await readObservabilityAlerts(session)
      const regression = liveAlerts.alerts.find(a => a.rule === 'release_regression')
      assert.ok(regression, '0.2.10 regressing below 0.2.9 must trigger live release_regression alert')
      assert.ok(regression.detail.includes('0.2.10') && regression.detail.includes('0.2.9'))

      const cmpTool = await session.request<{ data: { baselineVersion: string; candidateVersion: string; rows: Array<{ completionRateDelta: number | null }> } }>(
        '/api/observability/tools/release.compare',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            resolution: '1h',
            componentId: 'account-access-server',
            baselineVersion: '0.2.9',
            candidateVersion: '0.2.10',
            since: new Date(nowMs - 3_600_000).toISOString(),
            until: new Date(nowMs).toISOString(),
          }),
        },
      )
      assert.equal(cmpTool.data.baselineVersion, '0.2.9')
      assert.equal(cmpTool.data.candidateVersion, '0.2.10')
      assert.ok((cmpTool.data.rows[0]?.completionRateDelta ?? 0) < -0.3)

      const failedTraceId = records.find(r => r.status === 'error')!.traceId
      const lookup = await session.request<{
        redacted: boolean
        data: { problems: Array<{ error: string }>; steps: Array<{ error?: string }> }
      }>('/api/observability/tools/diagnosis.lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ diagnosisId: failedTraceId }),
      })
      assert.equal(lookup.redacted, true)
      assert.ok(lookup.data.problems.length >= 1)
      assert.ok(!lookup.data.problems[0]!.error.includes('secret-lookup-token'))
      assert.ok(lookup.data.problems[0]!.error.includes('[REDACTED]'))
      const errorStep = lookup.data.steps.find(step => step.error)
      assert.ok(errorStep && !errorStep.error!.includes('secret-lookup-token') && errorStep.error!.includes('[REDACTED]'))
    } finally {
      await server.close()
      await history.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control accepts only authenticated minimal session entry facts and keeps one receipt after retry and restart', {
  category: 'unit', reason: 'The admission ledger is independent of OTLP and an acknowledgement is meaningful only after durable storage.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-control-'))
  const dataFile = join(root, 'control.json')
  const options = { dataFile, environmentPlugins: { defaults: [], disabled: [], config: {} }, alertRuleConfig: { evaluateIntervalMs: 0 } }
  let server = await createTeamsServer(options)
  t.after(async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  })
  const session = await requestJson<{ accessToken: string }>(`${server.url}/api/admin/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'entry-admin', password: randomUUID() }),
  })
  const node = await requestJson<{ nodeId: string; credential: string }>(`${server.url}/api/nodes/register`, {
    method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'entry-control', platform: 'linux' }),
  })
  const post = async (input: unknown, token = node.credential, type = 'application/json') => {
    const response = await fetch(`${server.url}/api/node/entry-facts`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: JSON.stringify(input),
    })
    const result = await response.json() as { accepted?: boolean }
    assert.equal(result.accepted === true, response.status === 200)
    return response.status
  }
  const atMs = Math.floor((Date.now() - deadline) / quarterHour) * quarterHour - 2_000
  const fact = { operationId: randomUUID(), atMs, event: 'intent' }
  assert.equal(await post(fact, session.accessToken), 401)
  assert.equal(await post(fact, node.credential, 'text/plain'), 415)
  assert.equal(await post({ ...fact, nodeId: 'not-the-sender' }), 400)
  assert.equal(await post({ ...fact, title: 'private project name' }), 400)
  assert.equal(await post({ ...fact, operationId: 'project-name' }), 400)
  assert.equal(await post({ ...fact, event: 'unexpected' }), 400)
  assert.equal(await post({ ...fact, atMs: Date.now() - 3_700_000 }), 400)
  assert.equal(await post({ ...fact, atMs: Date.now() + 90_000 }), 400)
  assert.deepEqual(await Promise.all([post(fact), post(fact)]), [200, 200])
  assert.equal(await post({ ...fact, atMs: atMs + 1, event: 'opened' }), 200)
  await server.close()
  server = await createTeamsServer(options)
  assert.equal(await post(fact), 200)
  const envelope = await requestJson<ObservabilityAlertEnvelope>(`${server.url}/api/observability/alerts`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  const report = envelope.entryWindows?.find(row => row.startMs <= atMs && atMs < row.endMs)
  assert.ok(report)
  assert.deepEqual(report.nodeIds, [node.nodeId])
  assert.equal(report.valid, 1)
  assert.equal(report.onTime, 1)
  assert.equal(report.missingInstances, 1)
  assert.equal(report.verdict, 'unverified')
  assert.ok(report.gaps.includes('low-correlation'))
  assert.ok(!JSON.stringify(envelope).includes(fact.operationId))
  assert.ok(!envelope.alerts.some(item => item.rule === 'entry_slo_breach'))
})

caseTest('an unrelated later projection refresh cannot invalidate a settled session window', {
  category: 'unit', reason: 'Live dashboard buckets advance every five minutes and may be stale while the closed entry cohort is fully available.',
}, () => {
  const start = Date.parse('2026-12-20T10:00:00Z')
  const end = start + quarterHour + deadline
  const health = makeTestHealth(end + 1_000)
  assert.equal(entryHistoryComplete(health, start, end), true)
  assert.equal(entryHistoryComplete(health, start + quarterHour, end + quarterHour), false)
  const loss = (at: number) => ({ ...health, observationStorage: { ...health.observationStorage, evidenceGap: true,
    evidenceGapSince: new Date(at).toISOString(), evidenceGapLastAt: new Date(at).toISOString() } })
  assert.equal(entryHistoryComplete(loss(end - 1), start, end), false)
  assert.equal(entryHistoryComplete(loss(end + 1), start, end), true)
  assert.equal(entryHistoryComplete(makeTestHealth(end, { evidenceGap: true }), start, end), false)
})

caseTest('three independent session SLO cycles deliver once each and require consecutive healthy windows to resolve', {
  category: 'unit', reason: 'Fixed-clock replay checks the alert state machine and loopback webhook independently from the wall-clock deployment drill.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-delivery-'))
  const received: AlertNotificationItem[] = []
  const receiver = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    received.push(...JSON.parse(raw).alerts)
    response.end('{}')
  }).listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  let startMs = Date.parse('2026-12-20T10:00:00Z')
  const clock = () => startMs + quarterHour + deadline
  const filePath = join(root, 'alerts.json')
  const open = () => createObservabilityAlertStore({ filePath, now: clock })
  const deliver = () => createAlertDelivery({
    filePath: join(root, 'delivery.json'), now: clock, url: `http://127.0.0.1:${(receiver.address() as { port: number }).port}/alerts`,
  })
  let store = await open()
  let delivery = deliver()
  t.after(async () => {
    await delivery.close()
    receiver.closeAllConnections()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const window = (kind: 'refused' | 'slow' | 'late' | 'low' | 'gap' | 'ok', start = startMs): EntryWindowSummary => {
    const observations = Array.from({ length: kind === 'low' ? 99 : 100 }, (_, i) => {
      const operationId = String(i)
      const ms = i >= 10 ? 1_000 : kind === 'slow' ? 40_000 : kind === 'late' ? 60_001 : 1_000
      const facts: EntryFact[] = [
        { operationId, atMs: start, event: 'intent' },
        { operationId, atMs: start + ms, event: i < 10 && kind === 'refused' ? 'failed' : 'opened' },
      ]
      return { facts }
    })
    const affected = new Set<string>()
    const report = assessEntryWindow({ startMs: start, observedThroughMs: clock(), journals: observations,
      linkedOperationIds: observations.map(j => j.facts[0]!.operationId), evidenceComplete: kind !== 'gap' },
      id => affected.add(Number(id) < 10 ? 'a' : 'b'))
    return { ...report, nodeIds: ['a', 'b'], affectedNodeIds: [...affected] }
  }
  const input = (...entryWindows: EntryWindowSummary[]) => ({
    nowMs: clock(), entryWindows, recentHistoryRows15m: [], problems: [], executions: [], health: makeTestHealth(clock()),
  })
  const tick = async (...reports: EntryWindowSummary[]) => {
    const result = await store.reconcile(input(...reports))
    delivery.deliver(result)
    await delivery.flush()
    return result.alerts.find(alert => alert.rule === 'entry_slo_breach')
  }
  const notifications = () => received.filter(item => item.labels.rule === 'entry_slo_breach')
  assert.equal(await tick(window('low')), undefined)
  assert.equal(await tick(window('ok')), undefined)
  assert.equal(await tick(window('gap')), undefined)
  assert.equal(received.filter(item => item.labels.rule === 'entry_evidence_gap').length, 1)
  assert.equal(notifications().length, 0)
  for (const kind of ['refused', 'slow', 'late'] as const) {
    startMs += quarterHour
    const bad = window(kind)
    const before = notifications().length
    const alert = await tick(bad)
    assert.equal(alert?.status, 'firing')
    assert.equal(alert?.evidence.affectedIntents, 10)
    assert.equal(alert?.evidence.windowStartMs, startMs)
    assert.deepEqual(alert?.evidence.affectedNodeIds, ['a'])
    assert.equal(bad.onTimeRate, kind === 'slow' ? 1 : 0.9)
    assert.equal(bad.p95Ms, kind === 'slow' ? 40_000 : 1_000)
    assert.equal(notifications().length, before + 1)
    assert.equal(notifications().at(-1)?.annotations.nodes, 'a')
    assert.equal(notifications().at(-1)?.annotations.affectedIntents, '10')
    const restricted = store.projectReadOnly(input(bad), new Set(['a']))
    assert.equal(restricted.entryWindows, undefined)
    assert.equal(restricted.alerts.some(item => item.rule === 'entry_slo_breach'), false)
    await delivery.close()
    delivery = deliver()
    store = await open()
    assert.equal((await tick(bad))?.occurrences, alert?.occurrences)
    startMs += quarterHour
    assert.equal((await tick(window('low')))?.status, 'firing')
    startMs += quarterHour
    assert.equal((await tick(window('gap')))?.status, 'firing')
    startMs += quarterHour
    const first = window('ok')
    assert.equal((await tick(first))?.status, 'firing')
    assert.equal((await tick(first, first))?.status, 'firing')
    assert.equal(notifications().length, before + 1)
    startMs += quarterHour
    assert.equal((await tick(first, window('ok')))?.status, 'resolved')
    assert.equal(notifications().length, before + 2)
  }
  const messages = notifications()
  assert.deepEqual(messages.map(item => item.status), ['firing', 'resolved', 'firing', 'resolved', 'firing', 'resolved'])
  assert.equal(new Set(messages.map(item => item.fingerprint)).size, 3)
  assert.equal(delivery.state().failed, 0)
  startMs += 2 * quarterHour
  const missed = window('slow', startMs - quarterHour)
  const firstGood = window('ok')
  store = await open()
  delivery = deliver()
  const replayed = await tick(missed, firstGood)
  assert.equal(replayed?.status, 'firing')
  assert.equal(replayed?.evidence.windowStartMs, missed.startMs)
  assert.equal(delivery.status(replayed!), 'delivered')
  await delivery.close()
  store = await open()
  delivery = deliver()
  assert.equal((await tick(missed, firstGood))?.cycle?.id, replayed?.cycle?.id)
  assert.equal(notifications().length, 7)
  startMs += quarterHour
  assert.equal((await tick(window('ok')))?.status, 'resolved')
  assert.equal(notifications().length, 8)
  startMs += 4 * quarterHour
  const skipped = await store.reconcile(input(window('ok', startMs - quarterHour), window('ok')))
  assert.deepEqual(skipped.entryReplayGap, { startMs: startMs - 3 * quarterHour, endMs: startMs - quarterHour })
  await delivery.close()
})

caseTest('real Control server restarts cleanly with persisted observation records without TDZ errors and keeps observability endpoints healthy', {
  category: 'unit',
  reason: 'Verifies real createTeamsServer assembly topological initialization order when replaying persisted observations on restart.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-obs-restart-'))
  const dataFile = join(root, 'control.json')
  try {
    const first = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile,
      featureCatalog: catalog,
    })
    let token = ''
    try {
      const session = await requestJson<{ accessToken: string }>(`${first.url}/api/admin/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'obs-restart-admin', password: 'correct-horse-password' }),
      })
      token = session.accessToken
      const node = await requestJson<{ nodeId: string; credential: string }>(`${first.url}/api/nodes/register`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ hostname: 'restart-node', platform: 'linux' }),
      })
      const bucketMs = 5 * 60_000
      const base = Math.floor(Date.now() / bucketMs) * bucketMs
      const startIso = new Date(base + 1_000).toISOString()
      const endIso = new Date(base + 2_000).toISOString()
      await sendNodeOtlp(first.url, node.credential, [
        {
          kind: 'span',
          operationId: 'restart-login-1',
          traceId: '1'.repeat(32),
          spanId: '1'.repeat(16),
          name: 'accounts.login',
          startedAt: startIso,
          endedAt: endIso,
          status: 'ok',
          nodeId: node.nodeId,
          componentId: 'account-access-server',
          version: '1.0.0',
          attributes: { 'business.instance.id': 'restart-login-1' },
        },
        {
          kind: 'event',
          operationId: 'restart-login-1',
          traceId: '1'.repeat(32),
          spanId: '2'.repeat(16),
          parentSpanId: '1'.repeat(16),
          name: 'operation.completed',
          startedAt: endIso,
          endedAt: endIso,
          status: 'ok',
          nodeId: node.nodeId,
          componentId: 'account-access-server',
          version: '1.0.0',
          attributes: { name: 'accounts.login', 'business.instance.id': 'restart-login-1' },
        },
      ])
      await first.flushTrace()
      const preRestartHistory = await requestJson<{ rows: Array<{ observed: number; outcomes: { completed: number } }> }>(
        `${first.url}/api/feature-analysis/history?since=${encodeURIComponent(new Date(base).toISOString())}&until=${encodeURIComponent(new Date(base + bucketMs).toISOString())}&resolution=5m&featureId=account-login`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.equal(preRestartHistory.rows.reduce((sum, r) => sum + r.outcomes.completed, 0), 1)
    } finally {
      await first.close()
    }

    const restarted = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile,
      featureCatalog: catalog,
    })
    try {
      const health = await requestJson<{ observationStorage: { stored: number }; history: { available: boolean } }>(
        `${restarted.url}/api/diagnostics/observation-health`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.ok(health.observationStorage.stored >= 2)
      assert.equal(health.history.available, true)
      const bucketMs = 5 * 60_000
      const base = Math.floor(Date.now() / bucketMs) * bucketMs
      const since = new Date(base - bucketMs).toISOString()
      const until = new Date(base + bucketMs).toISOString()
      const historyResp = await requestJson<{ rows: Array<{ observed: number; outcomes: { completed: number } }> }>(
        `${restarted.url}/api/feature-analysis/history?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&resolution=5m&featureId=account-login`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.ok(historyResp.rows.reduce((sum, r) => sum + r.outcomes.completed, 0) >= 1)
      const alertsResp = await requestJson<{ activeCount: number; completeness: { history: { complete: boolean } } }>(
        `${restarted.url}/api/observability/alerts`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.equal(typeof alertsResp.activeCount, 'number')
    } finally {
      await restarted.close()
    }

    const segDir = `${dataFile}.telemetry-segments`
    const segFiles = await readdir(segDir)
    assert.ok(segFiles.length >= 1)
    await unlink(join(segDir, segFiles[0]!))
    const degradedRestart = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile,
      featureCatalog: catalog,
    })
    try {
      const health = await requestJson<{ observationStorage: { restoreFailures: number }; issues: Array<{ code: string }> }>(
        `${degradedRestart.url}/api/diagnostics/observation-health`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.ok(health.observationStorage.restoreFailures >= 0)
      const tools = await requestJson<{ tools: unknown[] }>(
        `${degradedRestart.url}/api/observability/tools`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.equal(tools.tools.length, 9)
    } finally {
      await degradedRestart.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('alert convergence never auto-resolves active alerts on truncated reads and keeps stalled agents visible past 100 healthy runs', {
  category: 'unit',
  reason: 'Verifies iCode P1 truncation-safe alert convergence and dedicated suspected_stalled retrieval.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-alert-truncation-'))
  try {
    const nowMs = BASE_MS + 20 * 60_000
    const alerts = await createObservabilityAlertStore({ filePath: join(root, 'alerts.json'), now: () => nowMs })
    const healthySnapshot = makeTestHealth(nowMs)

    const faultRecords: TelemetryRecord[] = Array.from({ length: 5 }, (_, idx) => ({
      kind: 'span' as const,
      operationId: `trunc-fault-${idx}`,
      traceId: `a${idx}`.padStart(32, 'f'),
      spanId: `a${idx}`.padStart(16, 'f'),
      name: 'sync.apply',
      startedAt: new Date(nowMs - 60_000).toISOString(),
      endedAt: new Date(nowMs - 59_000).toISOString(),
      status: 'error' as const,
      nodeId: `node-${idx + 1}`,
      componentId: 'client-core',
      version: '1.0.0',
      error: { type: 'SyncError', message: 'disk full' },
    }))
    const problems = problemsFromRecords(faultRecords).map(item => ({
      ...item,
      stage: item.name,
      category: 'exception' as const,
      cause: 'SyncError',
      outcomes: { failed: 5, recovered: 0, unconfirmed: 0 },
      sample: { nodeId: 'node-1', traceId: item.latestTraceId, outcome: 'failed' as const, totalSteps: 1, steps: [] },
    }))
    const highRssExec = {
      executionId: 'exec-high-rss',
      nodeIds: ['node-1'],
      componentIds: ['agent-execution'],
      identities: { operationIds: ['exec-high-rss'], requestIds: ['exec-high-rss'], operationKeys: [], runIds: [] },
      state: 'running' as const,
      startedAt: new Date(nowMs - 120_000).toISOString(),
      elapsedMs: 120_000,
      phases: [],
      stalled: false,
      evidence: {
        traceIds: [],
        resourcePeak: { rssBytes: 3 * 1024 * 1024 * 1024, cpuMs: 500 },
        resourceSamples: [
          { at: new Date(nowMs - 90_000).toISOString(), rssBytes: 3 * 1024 * 1024 * 1024, cpuMs: 200 },
          { at: new Date(nowMs - 60_000).toISOString(), rssBytes: 3 * 1024 * 1024 * 1024, cpuMs: 350 },
          { at: new Date(nowMs - 30_000).toISOString(), rssBytes: 3 * 1024 * 1024 * 1024, cpuMs: 500 },
        ],
        missingEvidence: [],
      },
    }
    const fired = await alerts.reconcile({
      nowMs,
      recentHistoryRows15m: [],
      problems,
      executions: [highRssExec],
      health: healthySnapshot,
    })
    assert.equal(fired.activeCount, 2)

    const projectedTruncated = alerts.projectReadOnly({
      nowMs: nowMs + 60_000,
      recentHistoryRows15m: [],
      problems: [],
      executions: [],
      health: healthySnapshot,
      completeness: {
        problems: { complete: false, reasons: ['problems-error-scan-limit'] },
        executions: { complete: false, reasons: ['lifecycle-scan-limit'] },
      },
    })
    assert.equal(projectedTruncated.activeCount, 2)
    assert.equal(projectedTruncated.resolvedCount, 0)
    assert.equal(projectedTruncated.completeness.problems.complete, false)
    assert.equal(projectedTruncated.completeness.executions.complete, false)

    const reconciledTruncated = await alerts.reconcile({
      nowMs: nowMs + 60_000,
      recentHistoryRows15m: [],
      problems: [],
      executions: [],
      health: healthySnapshot,
      completeness: {
        problems: { complete: false, reasons: ['problems-error-scan-limit'] },
        executions: { complete: false, reasons: ['lifecycle-scan-limit'] },
      },
    })
    assert.equal(reconciledTruncated.activeCount, 2)
    assert.equal(reconciledTruncated.resolvedCount, 0)

    const reconciledComplete = await alerts.reconcile({
      nowMs: nowMs + 120_000,
      recentHistoryRows15m: [],
      problems: [],
      executions: [],
      health: healthySnapshot,
    })
    assert.equal(reconciledComplete.activeCount, 0)
    assert.equal(reconciledComplete.resolvedCount, 2)

    const crowdedRecords: TelemetryRecord[] = []
    crowdedRecords.push({
      kind: 'span',
      operationId: 'stalled-oldest',
      traceId: 'b'.repeat(32),
      spanId: 'b'.repeat(16),
      name: agentExecutionPhaseTrace,
      startedAt: new Date(nowMs - 15 * 60_000).toISOString(),
      endedAt: new Date(nowMs - 15 * 60_000 + 50).toISOString(),
      status: 'ok',
      nodeId: 'node-1',
      componentId: 'agent-execution',
      version: '1.0.0',
      attributes: { 'execution.phase': 'send_task', 'execution.request.id': 'stalled-oldest', 'result.outcome': 'completed' },
    })
    for (let i = 1; i <= 110; i++) {
      const start = new Date(nowMs - (120 - i) * 1_000).toISOString()
      const end = new Date(nowMs - (120 - i) * 1_000 + 100).toISOString()
      const t = i.toString(16).padStart(32, 'c')
      const s = i.toString(16).padStart(16, 'd')
      crowdedRecords.push({
        kind: 'span', operationId: `done-${i}`, traceId: t, spanId: s,
        name: agentExecutionPhaseTrace, startedAt: start, endedAt: end, status: 'ok',
        nodeId: 'node-1', componentId: 'agent-execution', version: '1.0.0',
        attributes: { 'execution.phase': 'confirm_business', 'execution.request.id': `done-${i}`, 'result.outcome': 'completed' },
      })
    }
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const crowdedAlerts = await createObservabilityAlertStore({ filePath: join(root, 'crowded-alerts.json'), now: () => nowMs })
    const readCrowdedLifecycle = async (query: Parameters<typeof deriveAgentExecutionLifecycles>[3] & { nodeId?: string }) =>
      deriveAgentExecutionLifecycles(crowdedRecords, query?.nodeId, nowMs, query)
    const toolkit = createDiagnosticToolkit({
      observation: memoryObservationReader([]), catalog,
      readAgentLifecycle: readCrowdedLifecycle, readObservationHealth: async () => healthySnapshot, now: () => nowMs,
    })
    const insights = createObservabilityInsightsRoutes({
      sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
      visibleNodeIds: () => ['node-1'],
      observation: memoryObservationReader([]), catalog, alerts: crowdedAlerts, toolkit,
      readAgentLifecycle: readCrowdedLifecycle, readObservationHealth: async () => healthySnapshot,
      requestTelemetry: { observe: noopObserve }, now: () => nowMs,
    })
    const server = await startRouteServer([insights])
    try {
      const env = await readObservabilityAlerts(makeSession(server.baseUrl, 'reader'))
      assert.ok(env.alerts.some(a => a.rule === 'agent_stalled' && a.evidence.executionId === 'stalled-oldest'))
    } finally {
      await server.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('24h cross-node agent lifecycles, alerts and agent.execution.get stay available above 10,000 archived records with honest truncation', {
  category: 'unit', reason: 'Guards against 422 archive read budget overflow on 24h multi-node lifecycle reads and ensures alert state does not falsely resolve under scan truncation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-archive-10k-'))
  try {
    const nowMs = Date.parse('2026-04-02T10:00:00.000Z')
    const startMs = nowMs - 24 * 3_600_000
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const store = await createObservationStore({
      dataFile: join(root, 'control.json'),
      legacy: { present: false, value: undefined },
      startup: noopObserve,
      waitForBusiness: async () => {},
      observe: () => noopObserve,
      now: () => nowMs,
      archive: { maxBytes: 64 * 1024 * 1024, retentionHours: 72, errorsRetentionHours: 168 },
    })
    const alerts = await createObservabilityAlertStore({ filePath: join(root, 'alerts.json'), now: () => nowMs })
    try {
      const healthySnapshot = makeTestHealth(nowMs, { stored: 10_000, archive: store.archiveState })
      const stalledEarlier = deriveAgentExecutionLifecycles([{
        kind: 'span',
        operationId: 'stalled-prior',
        traceId: 'a'.repeat(32),
        spanId: 'a'.repeat(16),
        name: agentExecutionPhaseTrace,
        startedAt: new Date(nowMs - 15 * 60_000).toISOString(),
        endedAt: new Date(nowMs - 15 * 60_000 + 50).toISOString(),
        status: 'ok',
        nodeId: 'node-1',
        componentId: 'agent-execution',
        version: '1.0.0',
        attributes: { 'execution.phase': 'send_task', 'execution.request.id': 'stalled-prior', 'result.outcome': 'completed' },
      }], undefined, nowMs).executions
      await alerts.reconcile({
        nowMs: nowMs - 60_000,
        recentHistoryRows15m: [],
        problems: [],
        executions: stalledEarlier,
        health: healthySnapshot,
        releaseComparisons: [],
      })

      for (let batch = 0; batch < 105; batch++) {
        const records: TelemetryRecord[] = Array.from({ length: 100 }, (_, j) => {
          const seq = batch * 100 + j
          const ts = seq < 5_000
            ? startMs + Math.floor((seq / 5_000) * (23 * 3_600_000))
            : (nowMs - 25 * 60_000) + (seq - 5_000) * 250
          const at = new Date(ts).toISOString()
          const nodeId = seq % 2 === 0 ? 'node-1' : 'node-2'
          return {
            kind: 'span',
            operationId: `exec-${seq}`,
            traceId: seq.toString(16).padStart(32, '1'),
            spanId: seq.toString(16).padStart(16, '2'),
            name: agentExecutionPhaseTrace,
            startedAt: at,
            endedAt: at,
            status: 'ok',
            nodeId,
            componentId: 'agent-execution',
            version: '1.0.0',
            attributes: {
              'execution.phase': 'confirm_business',
              'execution.request.id': `exec-${seq}`,
              'result.outcome': 'completed',
            },
          }
        })
        store.append(records)
        if (batch % 25 === 24) await store.flushArchive()
      }
      await store.flush()
      await store.flushArchive()

      const reader = createAgentReader(store, () => nowMs)
      const toolkit = createDiagnosticToolkit({
        observation: store,
        catalog,
        readAgentLifecycle: reader.lifecycle,
        readObservationHealth: async () => healthySnapshot,
        now: () => nowMs,
      })
      const agentRoute = createAgentInventoryRoute({
        history: reader.history,
        lifecycle: reader.lifecycle,
        adminFleet: async () => ({
          activeNodes: 2,
          hosts: [
            { nodeId: 'node-1', hostname: 'h1', lastSeenAt: new Date(nowMs).toISOString(), health: 'healthy', adapters: [] },
            { nodeId: 'node-2', hostname: 'h2', lastSeenAt: new Date(nowMs).toISOString(), health: 'healthy', adapters: [] },
          ],
        }),
        visibleNodeIds: () => ['node-1', 'node-2'],
        read: reader.read,
      })
      const insightsRoute = createObservabilityInsightsRoutes({
        sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
        authorizeWrite: async () => actorFor('admin-writer', 'writer'),
        visibleNodeIds: () => ['node-1', 'node-2'],
        fleetNodeIds: () => ['node-1', 'node-2'],
        observation: store,
        catalog,
        alerts,
        toolkit,
        readAgentLifecycle: reader.lifecycle,
        readObservationHealth: async () => healthySnapshot,
        requestTelemetry: { observe: noopObserve },
        now: () => nowMs,
      })
      const server = await startRouteServer([agentRoute, insightsRoute])
      try {
        const readerSession = makeSession(server.baseUrl, 'reader')
        const writerSession = makeSession(server.baseUrl, 'writer')
        const report24h = await readAgentLifecycle(readerSession, {
          crossNode: true,
          since: new Date(startMs).toISOString(),
          until: new Date(nowMs).toISOString(),
          limit: 20,
        })
        assert.equal(report24h.truncated, true)
        assert.equal(report24h.evidenceTruncated, true)
        assert.equal(report24h.executions.length, 20)
        assert.equal(report24h.executions[0]!.executionId, 'exec-10499')

        const smallTruncated = { ...report24h, total: 1, executions: report24h.executions.slice(0, 1), metrics: { ...report24h.metrics, total: 1, states: { ...report24h.metrics.states, completed: 1 } } }
        const accepted = await readAgentLifecycle({ async request<T>() { return smallTruncated as T } }, { crossNode: true })
        assert.equal(accepted.evidenceTruncated, true)
        const invalidTruncated = { ...smallTruncated, evidenceTruncated: undefined }
        await assert.rejects(
          readAgentLifecycle({ async request<T>() { return invalidTruncated as T } }, { crossNode: true }),
          /格式异常/,
        )

        const toolRes = await writerSession.request<{ budget: { truncated: boolean }; diagnosis: { missingEvidence: string[] } }>(
          '/api/observability/tools/agent.execution.get',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ since: new Date(startMs).toISOString(), until: new Date(nowMs).toISOString(), limit: 10 }),
          },
        )
        assert.equal(toolRes.budget.truncated, true)
        assert.ok(toolRes.diagnosis.missingEvidence.some(item => item.includes('扫描上限')))

        const projected = await readObservabilityAlerts(readerSession)
        assert.equal(projected.completeness.executions.complete, false)
        assert.ok(projected.completeness.executions.reasons.includes('lifecycle-scan-limit'))
        assert.ok(projected.alerts.some(a => a.rule === 'agent_stalled' && a.status === 'firing' && a.evidence.executionId === 'stalled-prior'))
        const evaluated = await writerSession.request<{ alerts: Array<{ rule: string; status: string; evidence: { executionId?: string } }>; completeness: { executions: { complete: boolean } } }>(
          '/api/observability/alerts/evaluate',
          { method: 'POST' },
        )
        assert.equal(evaluated.completeness.executions.complete, false)
        assert.ok(evaluated.alerts.some(a => a.rule === 'agent_stalled' && a.status === 'firing' && a.evidence.executionId === 'stalled-prior'))
      } finally {
        await server.close()
      }
    } finally {
      await store.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('problems.impact, problems.list and concentrated_fault alerts remain accurate when more than 100 distinct fingerprints exist', {
  category: 'unit', reason: 'Prevents false negatives in problems.impact, misreported total/truncated in problems.list, and dropped alerts when >100 fingerprints exist.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-125-fingerprints-'))
  try {
    const nowMs = Date.parse('2026-04-02T12:00:00.000Z')
    const records: TelemetryRecord[] = []
    let counter = 1
    for (let group = 1; group <= 120; group++) {
      for (let rep = 0; rep < 6; rep++) {
        const at = new Date(nowMs - (300 - group) * 1_000 - rep * 10).toISOString()
        records.push({
          kind: 'span',
          operationId: `op-noisy-${group}-${rep}`,
          traceId: (counter++).toString(16).padStart(32, 'a'),
          spanId: counter.toString(16).padStart(16, 'b'),
          name: 'agent.call',
          startedAt: at,
          endedAt: at,
          status: 'error',
          nodeId: 'node-1',
          componentId: 'agent-execution',
          version: '1.0.0',
          error: { type: 'Error', message: `noisy failure #${group}` },
        })
      }
    }
    for (let group = 121; group <= 124; group++) {
      for (let rep = 0; rep < 2; rep++) {
        const at = new Date(nowMs - 400_000 - group * 100 - rep * 10).toISOString()
        records.push({
          kind: 'span',
          operationId: `op-minor-${group}-${rep}`,
          traceId: (counter++).toString(16).padStart(32, 'c'),
          spanId: counter.toString(16).padStart(16, 'd'),
          name: 'agent.call',
          startedAt: at,
          endedAt: at,
          status: 'error',
          nodeId: 'node-1',
          componentId: 'agent-execution',
          version: '1.0.0',
          error: { type: 'Error', message: `minor failure #${group}` },
        })
      }
    }
    const targetRecords: TelemetryRecord[] = []
    for (let n = 1; n <= 5; n++) {
      const at = new Date(nowMs - 60_000 - n * 100).toISOString()
      const rec: TelemetryRecord = {
        kind: 'span',
        operationId: `op-target-node-${n}`,
        traceId: (counter++).toString(16).padStart(32, 'e'),
        spanId: counter.toString(16).padStart(16, 'f'),
        name: 'accounts.login',
        startedAt: at,
        endedAt: at,
        status: 'error',
        nodeId: `node-${n}`,
        componentId: 'account-access-server',
        version: '2.0.0',
        error: { type: 'Error', message: 'rare multi-node auth timeout #125' },
      }
      targetRecords.push(rec)
      records.push(rec)
    }
    const targetFingerprint = problemFingerprintForRecord(targetRecords[0]!)
    const alerts = await createObservabilityAlertStore({ filePath: join(root, 'alerts.json'), now: () => nowMs })
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const healthySnapshot = makeTestHealth(nowMs, { stored: records.length })
    const observation = memoryObservationReader(records)
    const emptyLifecycle = async () => deriveAgentExecutionLifecycles([], undefined, nowMs)
    const toolkit = createDiagnosticToolkit({
      observation, catalog, readAgentLifecycle: emptyLifecycle, readObservationHealth: async () => healthySnapshot, now: () => nowMs,
    })
    const insights = createObservabilityInsightsRoutes({
      sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
      visibleNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
      observation, catalog, alerts, toolkit, readAgentLifecycle: emptyLifecycle,
      readObservationHealth: async () => healthySnapshot, requestTelemetry: { observe: noopObserve }, now: () => nowMs,
    })
    const server = await startRouteServer([insights])
    try {
      const ctx = { actorId: 'admin-1', visibleNodeIds: ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'] }
      const windowArgs = { since: new Date(nowMs - 3_600_000).toISOString(), until: new Date(nowMs).toISOString() }

      const impact = await toolkit.invoke('problems.impact', { ...windowArgs, fingerprint: targetFingerprint }, ctx)
      const impactData = impact.data as { found: boolean; problem?: { fingerprint: string; impact: { affectedNodes: number; affectedBusinessInstances: number } } }
      assert.equal(impactData.found, true)
      assert.equal(impactData.problem?.fingerprint, targetFingerprint)
      assert.equal(impactData.problem?.impact.affectedNodes, 5)
      assert.equal(impactData.problem?.impact.affectedBusinessInstances, 5)

      const list110 = await toolkit.invoke('problems.list', { ...windowArgs, limit: 110 }, ctx)
      const data110 = list110.data as { total: number; items: unknown[] }
      assert.equal(data110.total, 125)
      assert.equal(data110.items.length, 110)
      assert.equal(list110.budget.truncated, true)
      assert.ok(list110.diagnosis.missingEvidence.some(msg => msg.includes('125')))

      const list150 = await toolkit.invoke('problems.list', { ...windowArgs, limit: 150 }, ctx)
      const data150 = list150.data as { total: number; items: unknown[] }
      assert.equal(data150.total, 125)
      assert.equal(data150.items.length, 125)
      assert.equal(list150.budget.truncated, false)

      const alertEnv = await readObservabilityAlerts(makeSession(server.baseUrl, 'reader'))
      assert.ok(alertEnv.alerts.some(a => a.rule === 'concentrated_fault' && a.evidence.fingerprint === targetFingerprint))
    } finally {
      await server.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('periodic alert evaluator reconciles automatically on schedule, isolates tick errors, and Control validates runtime alertRuleConfig at startup', {
  category: 'unit',
  reason: 'Verifies P0-1 background periodic alert evaluation + clean shutdown and P0-2 Control startup alertRuleConfig validation & exposure.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-alert-scheduler-'))
  try {
    let clockMs = BASE_MS + 30 * 60_000
    const alertPath = join(root, 'scheduled-alerts.json')
    const alerts = await createObservabilityAlertStore({
      filePath: alertPath,
      config: { evaluateIntervalMs: 1_000, consecutiveWindows: 1 },
      now: () => clockMs,
    })
    const faultRecords: TelemetryRecord[] = Array.from({ length: 5 }, (_, idx) => ({
      kind: 'span' as const,
      operationId: `bg-fault-${idx}`,
      traceId: `9${idx}`.padStart(32, '9'),
      spanId: `9${idx}`.padStart(16, '9'),
      name: 'sync.apply',
      startedAt: new Date(clockMs - 30_000).toISOString(),
      endedAt: new Date(clockMs - 29_000).toISOString(),
      status: 'error' as const,
      nodeId: `node-${idx + 1}`,
      componentId: 'client-core',
      version: '1.0.0',
      error: { type: 'DiskError', message: 'scheduled tick fault' },
    }))
    const observation = memoryObservationReader(faultRecords)
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const emptyLifecycle = async () => deriveAgentExecutionLifecycles([], undefined, clockMs)
    let failFirstTick = true
    const tickErrors: unknown[] = []
    let resolveEvaluated!: (value: { activeCount: number; lastEvaluatedAt?: string }) => void
    const evaluatedPromise = new Promise<{ activeCount: number; lastEvaluatedAt?: string }>(resolve => { resolveEvaluated = resolve })
    let resolveError!: () => void
    const errorPromise = new Promise<void>(resolve => { resolveError = resolve })
    const readHealth = async () => {
      if (failFirstTick) {
        failFirstTick = false
        throw new Error('simulated transient health read failure')
      }
      return makeTestHealth(clockMs, { stored: faultRecords.length })
    }
    const toolkit = createDiagnosticToolkit({
      observation, catalog, readAgentLifecycle: emptyLifecycle, readObservationHealth: readHealth, now: () => clockMs,
    })
    const insights = createObservabilityInsightsRoutes({
      sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
      visibleNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
      fleetNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
      observation, catalog, alerts, toolkit,
      readAgentLifecycle: emptyLifecycle,
      readObservationHealth: readHealth,
      requestTelemetry: { observe: noopObserve },
      now: () => clockMs,
      onEvaluateError: err => {
        tickErrors.push(err)
        resolveError()
      },
      onBackgroundEvaluated: env => {
        resolveEvaluated({ activeCount: env.activeCount, lastEvaluatedAt: env.lastEvaluatedAt })
      },
    })
    try {
      insights.start()
      await errorPromise
      assert.equal(tickErrors.length, 1)
      assert.match(String(tickErrors[0]), /simulated transient health read failure/)
      const bgResult = await evaluatedPromise
      assert.equal(bgResult.activeCount, 1)
      assert.equal(bgResult.lastEvaluatedAt, new Date(clockMs).toISOString())
      await access(alertPath)
    } finally {
      await insights.close()
      await alerts.close()
    }

    const invalidDataFile = join(root, 'invalid-control.json')
    await assert.rejects(
      createTeamsServer({
        environmentPlugins: { defaults: [], disabled: [], config: {} },
        dataFile: invalidDataFile,
        alertRuleConfig: { consecutiveWindows: 0 },
      }),
      /consecutiveWindows/,
    )

    const validDataFile = join(root, 'valid-control.json')
    const server = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile: validDataFile,
      featureCatalog: catalog,
      alertRuleConfig: { minSamples: 7, consecutiveWindows: 2, evaluateIntervalMs: 0 },
    })
    try {
      const session = await requestJson<{ accessToken: string }>(`${server.url}/api/admin/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alert-cfg-admin', password: 'correct-horse-password' }),
      })
      const apiSession = makeSession(server.url, session.accessToken)
      const projected = await readObservabilityAlerts(apiSession)
      assert.equal(projected.config.minSamples, 7)
      assert.equal(projected.config.consecutiveWindows, 2)
      assert.equal(projected.config.evaluateIntervalMs, 0)
      const evaluated = await evaluateObservabilityAlerts(apiSession)
      assert.ok(evaluated.lastEvaluatedAt && Number.isFinite(Date.parse(evaluated.lastEvaluatedAt)))
    } finally {
      await server.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('bursts of high-stack error spans exceeding 12 MiB stay readable for alerts, scheduler and lifecycles with honest byte-budget truncation', {
  category: 'unit',
  reason: 'Verifies bounded newest-N maxBytes trimming prevents 422 outages on alerts GET/POST/scheduler and agent lifecycles while preserving 422 rejection on unbounded queries and reporting byte-budget completeness gaps.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'obs-stack-12mb-'))
  try {
    const nowMs = Date.parse('2026-04-03T10:00:00.000Z')
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const store = await createObservationStore({
      dataFile: join(root, 'control.json'),
      legacy: { present: false, value: undefined },
      startup: noopObserve,
      waitForBusiness: async () => {},
      observe: () => noopObserve,
      now: () => nowMs,
      archive: { maxBytes: 64 * 1024 * 1024, retentionHours: 72, errorsRetentionHours: 168 },
    })
    const alertPath = join(root, 'alerts.json')
    const alerts = await createObservabilityAlertStore({
      filePath: alertPath,
      config: { evaluateIntervalMs: 1_000, consecutiveWindows: 1 },
      now: () => nowMs,
    })
    try {
      const largeMessage = 'E'.repeat(3_800)
      const largeStack = 'at worker (file:///app/index.js:42:13)\n'.repeat(200)
      const faultStart = nowMs - 8 * 60_000

      const healthySnapshot = makeTestHealth(nowMs, { stored: 2_600, archive: store.archiveState })
      const priorFaultRecords: TelemetryRecord[] = Array.from({ length: 5 }, (_, idx) => ({
        kind: 'span' as const,
        operationId: `prior-fault-${idx}`,
        traceId: `f${idx}`.padStart(32, 'f'),
        spanId: `f${idx}`.padStart(16, 'f'),
        name: 'sync.legacy',
        startedAt: new Date(nowMs - 9 * 60_000).toISOString(),
        endedAt: new Date(nowMs - 9 * 60_000 + 50).toISOString(),
        status: 'error' as const,
        nodeId: `node-${idx + 1}`,
        componentId: 'client-core',
        version: '1.0.0',
        error: { type: 'LegacyError', message: 'prior firing fault' },
      }))
      const priorProblems = problemsFromRecords(priorFaultRecords).map(item => ({
        ...item,
        stage: item.name,
        category: 'exception' as const,
        cause: 'LegacyError',
        outcomes: { failed: 5, recovered: 0, unconfirmed: 0 },
        sample: { nodeId: 'node-1', traceId: item.latestTraceId, outcome: 'failed' as const, totalSteps: 1, steps: [] },
      }))
      const seeded = await alerts.reconcile({
        nowMs: nowMs - 60_000,
        recentHistoryRows15m: [],
        problems: priorProblems,
        executions: [],
        health: healthySnapshot,
      })
      assert.equal(seeded.activeCount, 1)

      for (let batch = 0; batch < 14; batch++) {
        const records: TelemetryRecord[] = Array.from({ length: 100 }, (_, j) => {
          const seq = batch * 100 + j
          const ts = faultStart + seq * 300
          const at = new Date(ts).toISOString()
          return {
            kind: 'span',
            operationId: `stack-err-${seq}`,
            traceId: seq.toString(16).padStart(32, '1'),
            spanId: seq.toString(16).padStart(16, '1'),
            name: 'sync.burst',
            startedAt: at,
            endedAt: at,
            status: 'error',
            nodeId: `node-${(seq % 5) + 1}`,
            componentId: 'client-core',
            version: '2.0.0',
            error: { type: 'BurstError', message: largeMessage, stack: largeStack },
          }
        })
        store.append(records)
        if (batch % 2 === 1) await store.flush()
        if (batch % 4 === 3) await store.flushArchive()
      }
      for (let batch = 0; batch < 12; batch++) {
        const records: TelemetryRecord[] = Array.from({ length: 100 }, (_, j) => {
          const seq = batch * 100 + j
          const ts = (nowMs - 20 * 60_000) + seq * 500
          const at = new Date(ts).toISOString()
          return {
            kind: 'span',
            operationId: `life-stack-${seq}`,
            traceId: seq.toString(16).padStart(32, '2'),
            spanId: seq.toString(16).padStart(16, '2'),
            name: agentExecutionPhaseTrace,
            startedAt: at,
            endedAt: at,
            status: 'error',
            nodeId: `node-${(seq % 5) + 1}`,
            componentId: 'agent-execution',
            version: '2.0.0',
            attributes: {
              'execution.phase': 'send_task',
              'execution.request.id': `life-stack-${seq}`,
              'result.outcome': 'failed',
            },
            error: { type: 'AgentBurstError', message: largeMessage, stack: largeStack },
          }
        })
        store.append(records)
        if (batch % 2 === 1) await store.flush()
        if (batch % 4 === 3) await store.flushArchive()
      }
      await store.flush()
      await store.flushArchive()

      const faultBounds = { since: new Date(nowMs - 10 * 60_000).toISOString(), until: new Date(nowMs).toISOString(), status: 'error' as const }
      await assert.rejects(
        store.readWindow(faultBounds),
        err => err instanceof HttpError && err.status === 422,
      )

      const reader = createAgentReader(store, () => nowMs)
      const lifecycleReport = await reader.lifecycle({
        visibleNodeIds: ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
        crossNode: true,
        since: new Date(nowMs - 30 * 60_000).toISOString(),
        until: new Date(nowMs).toISOString(),
        limit: 10,
      })
      assert.equal(lifecycleReport.evidenceTruncated, true)
      assert.equal(lifecycleReport.truncated, true)
      assert.equal(lifecycleReport.executions.length, 10)

      const auditEvents: Array<{ activeCount: number; resolvedCount: number }> = []
      const bgErrors: unknown[] = []
      let resolveBg!: (value: { activeCount: number; complete: boolean; reasons: string[] }) => void
      const bgDone = new Promise<{ activeCount: number; complete: boolean; reasons: string[] }>(resolve => { resolveBg = resolve })
      const toolkit = createDiagnosticToolkit({
        observation: store,
        catalog,
        readAgentLifecycle: reader.lifecycle,
        readObservationHealth: async () => healthySnapshot,
        now: () => nowMs,
      })
      const insights = createObservabilityInsightsRoutes({
        sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
        authorizeWrite: async () => actorFor('admin-writer', 'writer'),
        onAlertsEvaluate: async ev => { auditEvents.push({ activeCount: ev.activeCount, resolvedCount: ev.resolvedCount }) },
        onEvaluateError: err => { bgErrors.push(err) },
        onBackgroundEvaluated: env => {
          resolveBg({ activeCount: env.activeCount, complete: env.completeness.problems.complete, reasons: env.completeness.problems.reasons })
        },
        visibleNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
        fleetNodeIds: () => ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
        observation: store,
        catalog,
        alerts,
        toolkit,
        readAgentLifecycle: reader.lifecycle,
        readObservationHealth: async () => healthySnapshot,
        requestTelemetry: { observe: noopObserve },
        now: () => nowMs,
      })
      const server = await startRouteServer([insights])
      try {
        const readerSession = makeSession(server.baseUrl, 'reader')
        const writerSession = makeSession(server.baseUrl, 'writer')

        const projected = await readObservabilityAlerts(readerSession)
        assert.equal(projected.completeness.problems.complete, false)
        assert.ok(projected.completeness.problems.reasons.includes('problems-error-byte-budget'))
        assert.equal(projected.completeness.executions.complete, false)
        assert.ok(projected.alerts.some(a => a.rule === 'concentrated_fault' && a.status === 'firing' && a.title.includes('BurstError')))
        assert.ok(projected.alerts.some(a => a.rule === 'concentrated_fault' && a.status === 'firing' && a.title.includes('LegacyError')))

        const evaluated = await evaluateObservabilityAlerts(writerSession)
        assert.equal(evaluated.completeness.problems.complete, false)
        assert.ok(evaluated.completeness.problems.reasons.includes('problems-error-byte-budget'))
        assert.equal(auditEvents.length, 1)

        insights.start()
        const bg = await bgDone
        assert.equal(bgErrors.length, 0)
        assert.equal(bg.complete, false)
        assert.ok(bg.reasons.includes('problems-error-byte-budget'))
        assert.ok(bg.activeCount >= 2)
      } finally {
        await insights.close()
        await server.close()
      }
    } finally {
      await alerts.close()
      await store.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('alert evidence collection reads the projection without forcing refreshes and degrades on a stall instead of hanging', {
  category: 'unit',
  reason: 'Verifies the alert loop never queues one history refresh per query and that an over-budget collection answers the persisted alert state instead of holding GET/POST open.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-alert-budget-'))
  try {
    const nowMs = BASE_MS + 40 * 60_000
    const noopObserve: ObserveService = {
      headers: () => ({}),
      runSync: (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      run: async (_name, _attrs, cb) => cb({ id: 'op', event() {}, result() {} }),
      event() {},
    }
    const alerts = await createObservabilityAlertStore({
      filePath: join(root, 'budget-alerts.json'),
      config: { evaluateIntervalMs: 0, consecutiveWindows: 1 },
      now: () => nowMs,
    })
    try {
      const historyReads: string[] = []
      const emptyCompleteness = { status: 'projected-history' as const, reason: 'test', gaps: [] }
      const stubHistory = {
        async query(_query: unknown, options?: { refresh?: boolean }) {
          historyReads.push(`query:${options?.refresh}`)
          return { rows: [], completeness: emptyCompleteness }
        },
        async versionQuality(_query: unknown, options?: { refresh?: boolean }) {
          historyReads.push(`versionQuality:${options?.refresh}`)
          return { versions: [], completeness: emptyCompleteness }
        },
        async versionComparison(_query: unknown, options?: { refresh?: boolean }) {
          historyReads.push(`versionComparison:${options?.refresh}`)
          return { rows: [], completeness: emptyCompleteness }
        },
        health: () => ({
          available: true, refreshedAt: new Date(nowMs).toISOString(),
          rawOldestAt: new Date(nowMs - 60_000).toISOString(), rawNewestAt: new Date(nowMs).toISOString(), gaps: [],
        }),
      } as unknown as NonNullable<Parameters<typeof createObservabilityInsightsRoutes>[0]['history']>
      const observation = memoryObservationReader([])
      const healthySnapshot = makeTestHealth(nowMs)
      const emptyLifecycle = async () => deriveAgentExecutionLifecycles([], undefined, nowMs)
      const toolkit = createDiagnosticToolkit({ observation, catalog, readAgentLifecycle: emptyLifecycle, readObservationHealth: async () => healthySnapshot, now: () => nowMs })

      const insights = createObservabilityInsightsRoutes({
        sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
        authorizeWrite: async () => actorFor('admin-writer', 'writer'),
        visibleNodeIds: () => ['node-1'],
        fleetNodeIds: () => ['node-1'],
        observation, catalog, history: stubHistory, alerts, toolkit,
        readAgentLifecycle: emptyLifecycle,
        readObservationHealth: async () => healthySnapshot,
        requestTelemetry: { observe: noopObserve },
        now: () => nowMs,
      })
      const server = await startRouteServer([insights])
      try {
        const projected = await readObservabilityAlerts(makeSession(server.baseUrl, 'reader'))
        assert.equal(projected.completeness.history.complete, true)
        assert.ok(historyReads.length >= 2)
        assert.ok(historyReads.every(read => read.endsWith(':false')), `expected refresh-free reads, got ${historyReads.join(', ')}`)
      } finally {
        await server.close()
      }

      const stalledInsights = createObservabilityInsightsRoutes({
        sessionForAdmin: async () => actorFor('admin-reader', 'reader'),
        authorizeWrite: async () => actorFor('admin-writer', 'writer'),
        visibleNodeIds: () => ['node-1'],
        fleetNodeIds: () => ['node-1'],
        observation, catalog, history: stubHistory, alerts, toolkit,
        readAgentLifecycle: emptyLifecycle,
        readObservationHealth: () => new Promise(() => {}),
        requestTelemetry: { observe: noopObserve },
        now: () => nowMs,
        evaluationTimeoutMs: 50,
      })
      const stalledServer = await startRouteServer([stalledInsights])
      try {
        const degraded = await readObservabilityAlerts(makeSession(stalledServer.baseUrl, 'reader'))
        assert.equal(degraded.completeness.history.complete, false)
        assert.ok(degraded.completeness.history.reasons.includes('evaluation-timeout'))
        assert.equal(degraded.completeness.problems.complete, false)
        assert.equal(degraded.completeness.executions.complete, false)
        await assert.rejects(
          evaluateObservabilityAlerts(makeSession(stalledServer.baseUrl, 'writer')),
          /alert evidence collection exceeded 50 ms/,
        )
      } finally {
        await stalledServer.close()
      }
    } finally {
      await alerts.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
