// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { featureCatalog, featurePathId, type FeaturePathContract } from '../../../diagnostics/src/feature-analysis.js'
import type { FeatureHistoryResult, FeatureVersionQualityResult, VersionQualityComparisonResult } from '../../../diagnostics/contracts/history.js'
import type { ObservationHealthView } from '../../../diagnostics/contracts/observation-health.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { sendNodeOtlp } from '../../../../engineering/testing/otlp-fixture.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'

const normalized = (outcome: 'completed' | 'failed', terminal: 'ok' | 'error', event: string) => ({
  actor: 'admin' as const, trigger: 'interactive' as const, outcome,
  operations: [{ name: 'feature.root', componentId: 'client-core', terminal, checkpoints: [{ name: event, event }] }],
})
const paths: FeaturePathContract[] = [
  { ...normalized('completed', 'ok', 'root.accepted'), id: featurePathId('feature-x', normalized('completed', 'ok', 'root.accepted')),
    sources: [{ file: 'observability/tests/integration/diagnostics/history-api.test.ts', scenario: 'completed' }] },
  { ...normalized('failed', 'error', 'root.failed'), id: featurePathId('feature-x', normalized('failed', 'error', 'root.failed')),
    sources: [{ file: 'observability/tests/integration/diagnostics/history-api.test.ts', scenario: 'failed' }] },
]
const catalog = featureCatalog([{ id: 'feature-x', paths }])
const bucketMs = 5 * 60 * 1000

const recordsFor = (base: number, plan: string, outcome: 'completed' | 'failed', trace: string, span: string, version: string, offsetMs = 1_000): TelemetryRecord[] => {
  const baseFields = {
    operationId: plan, traceId: trace.repeat(32), spanId: span.repeat(16), nodeId: 'placeholder',
    componentId: 'client-core', version, attributes: { 'update.plan_id': plan },
  }
  const startedAt = new Date(base + offsetMs).toISOString(), endedAt = new Date(base + offsetMs + 1_000).toISOString()
  return [
    { ...baseFields, kind: 'span', name: 'feature.root', status: outcome === 'failed' ? 'error' : 'ok', startedAt, endedAt },
    { ...baseFields, kind: 'event', parentSpanId: span.repeat(16), name: outcome === 'failed' ? 'root.failed' : 'root.accepted',
      status: outcome === 'failed' ? 'error' : 'ok', startedAt: new Date(base + offsetMs + 10).toISOString(), endedAt: new Date(base + offsetMs + 10).toISOString() },
  ]
}

flowTest('Control projects feature history, compares versions and reports unified observation health', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-history-api-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), featureCatalog: catalog })
  const http = controlFlow(flow, () => app)
  try {
    const base = Math.floor(Date.now() / bucketMs) * bucketMs
    const window = `since=${encodeURIComponent(new Date(base).toISOString())}&until=${encodeURIComponent(new Date(base + bucketMs).toISOString())}`
    await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'history-owner', password: 'correct-horse-password' }) }, { status: 201 }, async (check: Assertions, response) => {
      const session = await response.json() as Session
      const node = await requestJson<{ nodeId: string; credential: string }>(`${app.url}/api/nodes/register`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'history-node', platform: 'linux' }) })
      const auth = { authorization: `Bearer ${session.accessToken}` }
      const completed = recordsFor(base, 'plan-completed', 'completed', '1', 'a', '1.0.0').map(record => ({ ...record, nodeId: node.nodeId }))
      const failed = recordsFor(base, 'plan-failed', 'failed', '2', 'b', '1.0.0', 2_000).map(record => ({ ...record, nodeId: node.nodeId }))
      await sendNodeOtlp(app.url, node.credential, [...completed, ...failed])
      const history = await requestJson<FeatureHistoryResult>(`${app.url}/api/feature-analysis/history?${window}&resolution=5m`, { headers: auth })
      check.equal(history.rows.length, 1)
      check.equal(history.rows[0]?.featureId, 'feature-x')
      check.equal(history.rows[0]?.componentId, 'client-core')
      check.equal(history.rows[0]?.version, '1.0.0')
      check.equal(history.rows[0]?.observed, 2)
      check.equal(history.rows[0]?.outcomes.completed, 1)
      check.equal(history.rows[0]?.outcomes.failed, 1)
      check.equal(history.rows[0]?.completionRate, 0.5)
      check.equal(history.rows[0]?.confirmationRate, 1)
      check.equal(history.completeness.status, 'projected-history')
      check.equal(history.evidence.rawNewestAt !== null, true)
      await sendNodeOtlp(app.url, node.credential, [...completed, ...failed])
      const replayed = await requestJson<FeatureHistoryResult>(`${app.url}/api/feature-analysis/history?${window}&resolution=5m`, { headers: auth })
      check.equal(replayed.rows[0]?.observed, 2)
      const late = recordsFor(base, 'plan-late', 'completed', '3', 'c', '1.1.0', 3_000).map(record => ({ ...record, nodeId: node.nodeId }))
      await sendNodeOtlp(app.url, node.credential, late)
      const lateHistory = await requestJson<FeatureHistoryResult>(`${app.url}/api/feature-analysis/history?${window}&resolution=5m`, { headers: auth })
      check.equal(lateHistory.rows.length, 2)
      check.equal(lateHistory.rows.reduce((sum, row) => sum + row.observed, 0), 3)
      const quality = await requestJson<FeatureVersionQualityResult>(`${app.url}/api/diagnostics/version-quality?${window}&resolution=5m&componentId=client-core`, { headers: auth })
      check.equal(quality.versions.length, 2)
      const comparison = await requestJson<VersionQualityComparisonResult>(`${app.url}/api/diagnostics/version-comparison?${window}&resolution=5m&baselineVersion=1.0.0&candidateVersion=1.1.0`, { headers: auth })
      check.equal(comparison.baselineVersion, '1.0.0')
      check.equal(comparison.candidateVersion, '1.1.0')
      check.equal(comparison.rows.length, 1)
      check.equal(comparison.rows[0]?.comparable, false)
      check.ok(comparison.rows[0]?.warnings.includes('candidate-sample-insufficient'))
      check.equal(comparison.rows[0]?.completionRateDelta, 0.5)
      const health = await requestJson<ObservationHealthView>(`${app.url}/api/diagnostics/observation-health`, { headers: auth })
      check.equal(health.history.available, true)
      check.ok(health.observationStorage.stored >= 6)
      check.equal(health.nodeOtlpIngress.accepted >= 3, true)
      check.ok(health.latestEvidenceAt !== null)
      check.equal(health.businessConfirmation.available, true)
      if (health.businessConfirmation.available) check.equal(health.businessConfirmation.observed, 3)
      check.ok(Array.isArray(health.issues))
      check.equal((await fetch(`${app.url}/api/feature-analysis/history?${window}`)).status, 401)
      check.equal((await fetch(`${app.url}/api/diagnostics/version-quality?${window}`)).status, 401)
      check.equal((await fetch(`${app.url}/api/diagnostics/observation-health`)).status, 401)
      check.equal((await fetch(`${app.url}/api/feature-analysis/history?since=2026-01-01T00:00:00Z&until=2026-01-01T00:05:00Z`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/feature-analysis/history?${window}&featureId=a&featureId=b`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/diagnostics/version-comparison?${window}&baselineVersion=1.0.0&candidateVersion=1.0.0`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/diagnostics/observation-health?extra=1`, { headers: auth })).status, 400)
    })
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})
