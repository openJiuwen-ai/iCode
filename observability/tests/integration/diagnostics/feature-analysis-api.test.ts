// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { featureCatalog, featurePathId, type FeatureAnalysisSummary, type FeaturePathContract } from '../../../diagnostics/src/feature-analysis.js'
import type { FeatureBusinessEnvelope } from '../../../diagnostics/contracts/feature-analysis.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { sendNodeOtlp } from '../../../../engineering/testing/otlp-fixture.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'

const at = (offset: number) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + offset).toISOString()
const record = (operationId: string, trace: string, span: string, name: string, kind: 'span' | 'event', plan: string, offset: number, componentId = 'client-core'): TelemetryRecord => ({
  kind, operationId, traceId: trace.repeat(32), spanId: span.repeat(16), name, startedAt: at(offset), endedAt: at(offset + (kind === 'span' ? 9 : 0)), status: 'ok',
  nodeId: 'node-1', componentId, version: componentId === 'client-core' ? '2.1.0' : '2.0.0', attributes: { 'update.plan_id': plan, ...(name.startsWith('operation.') ? { name: operationId === 'root' ? 'feature.root' : 'feature.child' } : {}) },
  ...(kind === 'event' ? { parentSpanId: span.repeat(16) } : {}),
})
const records = (): TelemetryRecord[] => [
  record('root', '1', 'a', 'feature.root', 'span', 'plan-1', 0), record('root', '1', 'a', 'operation.started', 'event', 'plan-1', 1),
  record('root', '1', 'a', 'root.accepted', 'event', 'plan-1', 2), record('root', '1', 'a', 'operation.completed', 'event', 'plan-1', 3),
  record('child', '2', 'b', 'feature.child', 'span', 'plan-1', 4, 'client-daemon'), record('child', '2', 'b', 'operation.started', 'event', 'plan-1', 5, 'client-daemon'),
  record('child', '2', 'b', 'child.ready', 'event', 'plan-1', 6, 'client-daemon'), record('child', '2', 'b', 'operation.completed', 'event', 'plan-1', 7, 'client-daemon'),
]
const operations: FeaturePathContract['operations'] = [
  { name: 'feature.root', componentId: 'client-core', terminal: 'ok', checkpoints: [{ name: 'accepted', event: 'root.accepted' }] },
  { name: 'feature.child', componentId: 'client-daemon', terminal: 'ok', checkpoints: [{ name: 'ready', event: 'child.ready' }] },
]
const normalized = { actor: 'admin' as const, trigger: 'interactive' as const, outcome: 'completed' as const, operations }
const catalog = featureCatalog([{ id: 'component-upgrade', paths: [{ id: featurePathId('component-upgrade', normalized), sources: [{ file: 'observability/tests/integration/diagnostics/feature-analysis-api.test.ts', scenario: 'Control exposes feature analysis' }], ...normalized }] }])

flowTest('Control exposes business-instance evidence and directional feature summaries from admitted Trace records', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-feature-analysis-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), featureCatalog: catalog })
  const http = controlFlow(flow, () => app)
  try {
    await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'feature-owner', password: 'correct-horse-password' }) }, { status: 201 }, async (check: Assertions, response) => {
      const session = await response.json() as Session
      const node = await requestJson<{ nodeId: string; credential: string }>(`${app.url}/api/nodes/register`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'feature-node', platform: 'linux' }) })
      const second = records().map(value => ({
        ...value,
        operationId: value.operationId + '-2',
        traceId: (value.traceId[0] === '1' ? '3' : '4').repeat(32),
        attributes: { ...value.attributes, 'update.plan_id': 'plan-2' },
      }))
      await sendNodeOtlp(app.url, node.credential, [...records(), ...second].map(value => ({ ...value, nodeId: node.nodeId })))
      const auth = { authorization: `Bearer ${session.accessToken}` }
      const businesses = await requestJson<FeatureBusinessEnvelope>(`${app.url}/api/feature-analysis/businesses?businessId=plan-1`, { headers: auth })
      check.equal(businesses.total, 1)
      check.equal(businesses.items.length, 1)
      check.equal(businesses.limit, 50)
      check.equal(businesses.offset, 0)
      check.equal(businesses.truncated, false)
      check.equal(businesses.scope.businessId, 'plan-1')
      check.equal(businesses.completeness.status, 'retained-records-only')
      check.equal(businesses.items[0].featureId, 'component-upgrade')
      check.equal(businesses.items[0].status, 'completed')
      check.equal(businesses.items[0].components.length, 2)
      check.equal(businesses.items[0].traceIds.length, 2)
      check.ok(businesses.items[0].firstFailure === undefined)
      check.ok(businesses.items[0].lastSuccess?.traceId)
      check.deepEqual(businesses.items[0].reachedCheckpoints.map(point => point.name), ['accepted', 'ready'])
      const page = await requestJson<FeatureBusinessEnvelope>(`${app.url}/api/feature-analysis/businesses?featureId=component-upgrade&status=completed&limit=1&offset=0`, { headers: auth })
      check.equal(page.total, 2)
      check.equal(page.items.length, 1)
      check.equal(page.truncated, true)
      check.equal(page.scope.featureId, 'component-upgrade')
      const next = await requestJson<FeatureBusinessEnvelope>(`${app.url}/api/feature-analysis/businesses?featureId=component-upgrade&status=completed&limit=1&offset=1`, { headers: auth })
      check.equal(next.total, 2)
      check.equal(next.items.length, 1)
      check.equal(next.truncated, false)
      check.notEqual(next.items[0].businessId, page.items[0].businessId)
      const scoped = await requestJson<FeatureBusinessEnvelope>(`${app.url}/api/feature-analysis/businesses?featureId=component-upgrade&nodeId=${node.nodeId}&componentId=client-daemon&version=2.0.0`, { headers: auth })
      check.equal(scoped.total, 2)
      const missingVersion = await requestJson<FeatureBusinessEnvelope>(`${app.url}/api/feature-analysis/businesses?featureId=component-upgrade&componentId=client-daemon&version=9.9.9`, { headers: auth })
      check.equal(missingVersion.total, 0)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses?nodeId=not-visible`, { headers: auth })).status, 403)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses?status=unknown`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses?failureStageComponentId=client-core`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses?limit=101`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses?featureId=a&featureId=b`, { headers: auth })).status, 400)
      check.equal((await fetch(`${app.url}/api/feature-analysis/businesses`)).status, 401)
      const summaries = await requestJson<FeatureAnalysisSummary[]>(`${app.url}/api/feature-analysis/features`, { headers: auth })
      check.equal(summaries[0].observed, 2)
      check.equal(summaries[0].outcomes.completed, 2)
      check.equal(summaries[0].confirmed, 2)
      check.equal(summaries[0].confirmationRate, 1)
      check.equal(summaries[0].completionRate, 1)
      const window = new URLSearchParams({ since: at(0), until: at(6) })
      const partial = await requestJson<FeatureAnalysisSummary[]>(app.url + '/api/feature-analysis/features?' + window, { headers: auth })
      check.equal(partial[0].confirmationRate, 0)
      check.equal(partial[0].confirmed, 0)
      check.equal(partial[0].completionRate, null)
      check.equal(partial[0].outcomes.pending, 2)
      check.equal(partial[0].outcomes.unmatched, 0)
      check.equal((await fetch(`${app.url}/api/feature-analysis/features`)).status, 401)
    })
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})
