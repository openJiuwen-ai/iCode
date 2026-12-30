// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readdir, mkdir, readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { caseTest } from '../../../testing/flow-test.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { createPublicationRoutes } from '../../../release/src/routes/publication.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { agentExecutionPhaseTrace } from '../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { agentRuntimeEvent, type AgentRun } from '../../../../framework/shared/plugin-contracts/agent-runtime.js'
import type { DiagnosticPackage, ProblemReport } from '../../../../observability/telemetry/contracts/evidence.js'
import type { FeatureAnalysisSummary } from '../../../../observability/diagnostics/contracts/feature-summary.js'
import type { FeatureBusinessEnvelope } from '../../../../observability/diagnostics/contracts/feature-analysis.js'
import type { AgentExecutionLifecycleReport } from '../../../../console/contracts/agent-inventory.js'
import { jsonCall } from '../../../testing/platform-performance/probes.js'
import { measure, timed, distribution, resources } from '../../../testing/platform-performance/metrics.js'

caseTest('P03 thirty concurrent real publication streams resume without consuming the Store lock', {
  category: 'harness', reason: 'Production publication route and file streams use a controlled verified-artifact port; real Control heartbeats run in the same process. Registry acquisition is outside this transport measurement.', timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'performance-distribution-')), file = join(root, 'artifact')
  const bytes = Buffer.alloc(16 * 1024 * 1024, 0x51), digest = createHash('sha256').update(bytes).digest('hex')
  await writeFile(file, bytes)
  const control = await createTeamsServer({ dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), environmentPlugins: { defaults: [], disabled: [], config: {} } })
  const telemetry = setupTelemetry({ serviceName: 'performance-artifact' })
  const route = createPublicationRoutes({ deploymentEnvironment: 'test', npmRegistry: { registry: 'http://127.0.0.1:1', cache: join(root, 'registry'), observe: telemetry.observe },
    withStore: async () => { throw new Error('artifact transfer must not enter the Control Store lock') }, sessionForAdmin: () => { throw new Error('public artifact needs no admin') }, catalogCommitted() {},
    artifacts: { async npmDownload(requested) { assert.equal(requested, digest); return { file, url: '/unused', digest } } } })
  const failures: unknown[] = []
  const server = createServer((request, response) => { void route(request, response, new URL(request.url!, 'http://127.0.0.1')).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE' && (error as NodeJS.ErrnoException).code !== 'ECONNRESET') failures.push(error)
    response.destroy(error)
  }) })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/client-artifacts/sha256/${digest}`
    const session = await jsonCall(control.url, '/api/admin/bootstrap', { username: 'probe', password: 'performance-password' }, '')
    const node = await jsonCall(control.url, '/api/nodes/register', { hostname: 'performance-probe', platform: 'linux' }, session.accessToken)
    await measure('P03-distribution', async () => {
      const heartbeat: number[] = [], transfers: number[] = []; let active = 30, heartbeatsDuringTransfers = 0
      const load = Promise.allSettled(Array.from({ length: 30 }, (_, index) => timed(transfers, async () => {
        try {
          const response = await fetch(url, { headers: { connection: 'close' } }); assert.equal(response.status, 200)
          const reader = response.body!.getReader(), hash = createHash('sha256'); let received = 0
          if (index % 2 === 0) {
            const first = await reader.read(); assert.ok(first.value?.length); hash.update(first.value); received += first.value.length
            await reader.cancel(); reader.releaseLock()
            const resumed = await fetch(url, { headers: { range: `bytes=${received}-`, 'if-range': `"${digest}"`, connection: 'close' } })
            assert.equal(resumed.status, 206)
            for await (const chunk of resumed.body!) { hash.update(chunk); received += chunk.length }
          } else {
            for (;;) { const next = await reader.read(); if (next.done) break; hash.update(next.value); received += next.value.length; await new Promise(resolve => setTimeout(resolve, 1)) }
            reader.releaseLock()
          }
          assert.equal(received, bytes.length); assert.equal(hash.digest('hex'), digest)
        } finally { active-- }
      })))
      while (active) {
        await timed(heartbeat, async () => {
          await jsonCall(control.url, '/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'performance-probe', platform: 'linux', components: [] }, node.credential)
        }); heartbeatsDuringTransfers++
      }
      const outcomes = await load; const errors = outcomes.filter(result => result.status === 'rejected'); assert.deepEqual(errors, []); assert.ok(heartbeatsDuringTransfers > 0); assert.deepEqual(failures, [])
      server.closeAllConnections()
      await new Promise(resolve => setImmediate(resolve))
      const descriptors = await Promise.all((await readdir('/proc/self/fd')).map(async descriptor => {
        try { return await readlink(`/proc/self/fd/${descriptor}`) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
      }))
      assert.equal(descriptors.filter(target => target === file).length, 0, 'artifact file descriptors must close after completed and cancelled transfers')
      return { openArtifactDescriptors: 0, clients: 30, bytesPerClient: bytes.length, resumed: 15, latencyMs: distribution(transfers), heartbeatMs: distribution(heartbeat), heartbeatsDuringTransfers }
    })
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await control.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('P04 real OTLP ingestion rotates segments and queries the full retained window with visible disk failure', {
  category: 'harness', reason: 'Production telemetry exporter, Control OTLP ingress, retention and query routes are exercised; no Trace records are fabricated.', timeout: 180_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'performance-otlp-')), file = join(root, 'control.json')
  const control = await createTeamsServer({ dataFile: file, releaseDir: join(root, 'releases'), businessToken: 'performance-otlp', environmentPlugins: { defaults: [], disabled: [], config: {} } })
  const producer = setupTelemetry({ serviceName: 'platform-mechanism-probe', nodeId: 'server', otlp: {
    tracesUrl: control.url + '/api/internal/business/otlp/v1/traces', logsUrl: control.url + '/api/internal/business/otlp/v1/logs', headers: { authorization: 'Bearer performance-otlp' },
  } })
  try {
    const session = await jsonCall(control.url, '/api/admin/bootstrap', { username: 'probe', password: 'performance-password' }, '')
    await measure('P04-otlp', async () => {
      for (let batch = 0; batch < 110; batch++) {
        for (let index = 0; index < 100; index++) producer.observe.event('performance.mechanism.sample', { sequence: batch * 100 + index })
        const flush = await producer.flush(); assert.equal(flush.failed, false); assert.equal(flush.completed, true)
      }
      const health = await (await fetch(control.url + '/health')).json()
      assert.equal(health.observationStorage.stored, 10_000)
      const segments = (await readdir(file + '.telemetry-segments')).filter(name => name.endsWith('.json')).length; assert.ok(segments > 1)
      const values: number[] = []
      for (let index = 0; index < 20; index++) await timed(values, async () => {
        const response = await fetch(control.url + '/api/telemetry/query?limit=100', { headers: { authorization: `Bearer ${session.accessToken}` } })
        assert.equal(response.status, 200); const value = await response.json(); assert.equal(value.records.length, 100); assert.equal(value.truncated, true)
      })
      await mkdir(file + '.telemetry-index.json.tmp')
      producer.observe.event('performance.mechanism.disk-failure', { sample: 1 }); await producer.flush()
      const failureDeadline = Date.now() + 15_000
      let after = await (await fetch(control.url + '/health')).json()
      while (after.observationStorage.saveFailures === 0 && Date.now() < failureDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
        after = await (await fetch(control.url + '/health')).json()
      }
      assert.equal(after.ok, true); assert.ok(after.observationStorage.saveFailures > 0); assert.equal(after.observationStorage.evidenceGap, true)
      return { submitted: 11_001, retained: 10_000, segments, queryMs: distribution(values), diskFailureVisible: true }
    })
  } finally { await producer.shutdown(); await control.close(); await rm(root, { recursive: true, force: true }) }
})

async function waitForStoredObservations(url: string, minimumStored: number, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const health = await (await fetch(`${url}/health`)).json() as {
      observationStorage: { stored: number; queued: number; evicted: number }
      observationArchive?: { enabled: boolean; totalRecords?: number; chunkCount?: number }
    }
    if (health.observationStorage.queued === 0 && (health.observationStorage.stored >= minimumStored || health.observationStorage.evicted > 0)) {
      return health
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return await (await fetch(`${url}/health`)).json() as {
    observationStorage: { stored: number; queued: number; evicted: number }
    observationArchive?: { enabled: boolean; totalRecords?: number; chunkCount?: number }
  }
}

caseTest('P04b full-window diagnostic analytics, problem impact, package export and budget boundary under concurrent heartbeats', {
  category: 'harness',
  reason: 'Measures real Control diagnostic read amplification (problem-report fullWindowContext, feature-analysis summaries/businesses, diagnostic-package dual-stream export) and concurrent heartbeat impact across budget boundaries using real OTLP ingestion.',
  timeout: 240_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'performance-diagnostics-'))
  const control = await createTeamsServer({
    dataFile: join(root, 'control.json'),
    releaseDir: join(root, 'releases'),
    environmentPlugins: { defaults: [], disabled: [], config: {} },
  })
  const producers: Array<ReturnType<typeof setupTelemetry>> = []
  try {
    const session = await jsonCall(control.url, '/api/admin/bootstrap', { username: 'probe', password: 'performance-password' }, '')
    const authHeaders = { authorization: `Bearer ${session.accessToken}` }
    const nodeCount = 10
    const nodes: Array<{ nodeId: string; hostname: string; credential: string }> = []
    for (let index = 0; index < nodeCount; index++) {
      const hostname = `diag-probe-${index}`
      const node = await jsonCall(control.url, '/api/nodes/register', { hostname, platform: 'linux' }, session.accessToken)
      nodes.push({ nodeId: node.nodeId, hostname, credential: node.credential })
      await jsonCall(control.url, '/api/node/heartbeat', { nodeId: node.nodeId, hostname, platform: 'linux', components: [] }, node.credential)
      producers.push(setupTelemetry({
        serviceName: 'account-access-server',
        version: '1.0.0',
        nodeId: node.nodeId,
        otlp: {
          tracesUrl: `${control.url}/api/node/otlp/v1/traces`,
          logsUrl: `${control.url}/api/node/otlp/v1/logs`,
          headers: { authorization: `Bearer ${node.credential}` },
        },
      }))
    }
    const windowStart = new Date(Date.now() - 5_000).toISOString()
    const expectedFailureMessage = 'credential verification rejected'
    const runExpectedFailure = async (producer: ReturnType<typeof setupTelemetry>, businessId: string) => {
      try {
        await producer.observe.run('accounts.login', {
          componentId: 'account-access-server', version: '1.0.0', 'business.instance.id': businessId,
        }, async () => { throw new Error(expectedFailureMessage) })
        assert.fail('expected accounts.login failure')
      } catch (error) {
        if (!(error instanceof Error) || error.message !== expectedFailureMessage) throw error
      }
    }
    const successCount = 2_500
    const failureCount = 120
    const recoveredCount = 40
    for (let index = 0; index < successCount; index++) {
      const producer = producers[index % nodeCount]!
      await producer.observe.run('accounts.login', {
        componentId: 'account-access-server', version: '1.0.0', 'business.instance.id': `login-ok-${index}`,
      }, async operation => { operation.result({ outcome: 'completed' }) })
      if ((index + 1) % 250 === 0) {
        const flushed = await Promise.all(producers.map(producer => producer.flush()))
        assert.ok(flushed.every(item => !item.failed && item.completed))
      }
    }
    for (let index = 0; index < failureCount; index++) {
      const producer = producers[index % 6]!
      await runExpectedFailure(producer, `login-fail-${index}`)
    }
    for (let index = 0; index < recoveredCount; index++) {
      const producer = producers[index % 4]!
      const businessId = `login-rec-${index}`
      await runExpectedFailure(producer, businessId)
      await producer.observe.run('accounts.login', {
        componentId: 'account-access-server', version: '1.0.0', 'business.instance.id': businessId,
      }, async operation => { operation.result({ outcome: 'completed' }) })
    }
    const flushedSeed = await Promise.all(producers.map(producer => producer.flush()))
    assert.ok(flushedSeed.every(item => !item.failed && item.completed))
    const expectedSeedRecords = (successCount + failureCount + recoveredCount * 2) * 3
    const seededHealth = await waitForStoredObservations(control.url, expectedSeedRecords)
    assert.ok(seededHealth.observationStorage.stored >= expectedSeedRecords, `expected at least ${expectedSeedRecords} stored records, got ${seededHealth.observationStorage.stored}`)
    const windowEnd = new Date(Date.now() + 60_000).toISOString()
    const windowQuery = `since=${encodeURIComponent(windowStart)}&until=${encodeURIComponent(windowEnd)}`

    await measure('P04b-diagnostics', async () => {
      const heartbeatMs: number[] = []
      const problemReportMs: number[] = []
      const featureSummaryMs: number[] = []
      const featureBusinessesMs: number[] = []
      const diagnosticPackageMs: number[] = []
      let stopHeartbeats = false
      const heartbeatLoop = (async () => {
        let round = 0
        while (!stopHeartbeats) {
          const node = nodes[round % nodeCount]!
          round++
          await timed(heartbeatMs, async () => {
            await jsonCall(control.url, '/api/node/heartbeat', {
              nodeId: node.nodeId, hostname: node.hostname, platform: 'linux', components: [],
            }, node.credential)
          })
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      })()

      let fingerprint = ''
      try {
        for (let iteration = 0; iteration < 8; iteration++) {
          await timed(problemReportMs, async () => {
            const response = await fetch(`${control.url}/api/evidence/problem-report?${windowQuery}`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const report = await response.json() as ProblemReport
            assert.ok(report.items.length >= 1)
            const loginProblem = report.items.find(item => item.stage === 'accounts.login')
            assert.ok(loginProblem, 'expected accounts.login aggregated problem')
            assert.ok(loginProblem.impact.features.some(feature => feature.featureId === 'account-login'))
            assert.notEqual(loginProblem.impact.nodeRatio, null)
            fingerprint = loginProblem.fingerprint
          })
        }
        for (let iteration = 0; iteration < 8; iteration++) {
          await timed(featureSummaryMs, async () => {
            const response = await fetch(`${control.url}/api/feature-analysis/features?${windowQuery}`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const summaries = await response.json() as FeatureAnalysisSummary[]
            const login = summaries.find(row => row.featureId === 'account-login')
            assert.ok(login && login.observed >= successCount + failureCount + recoveredCount)
            assert.notEqual(login.confirmationRate, null)
            assert.notEqual(login.completionRate, null)
          })
        }
        for (let iteration = 0; iteration < 8; iteration++) {
          await timed(featureBusinessesMs, async () => {
            const response = await fetch(`${control.url}/api/feature-analysis/businesses?featureId=account-login&${windowQuery}&limit=10&offset=0`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const envelope = await response.json() as FeatureBusinessEnvelope
            assert.equal(envelope.items.length, 10)
            assert.equal(envelope.truncated, true)
            assert.ok(envelope.total >= successCount + failureCount + recoveredCount)
          })
        }
        assert.ok(fingerprint.length === 64)
        for (let iteration = 0; iteration < 5; iteration++) {
          await timed(diagnosticPackageMs, async () => {
            const response = await fetch(`${control.url}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${windowQuery}`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const pkg = await response.json() as DiagnosticPackage
            assert.equal(pkg.schemaVersion, 1)
            assert.equal(pkg.problem.error, '[REDACTED]')
            assert.ok(pkg.businessInstances.length > 0)
            assert.ok(pkg.timeline.length > 0)
          })
        }
      } finally {
        stopHeartbeats = true
        await heartbeatLoop
      }

      for (let index = 0; index < 800; index++) {
        const producer = producers[index % nodeCount]!
        await producer.observe.run('accounts.login', {
          componentId: 'account-access-server', version: '1.0.0', 'business.instance.id': `login-overflow-${index}`,
        }, async operation => { operation.result({ outcome: 'completed' }) })
        if ((index + 1) % 200 === 0) {
          const flushed = await Promise.all(producers.map(producer => producer.flush()))
          assert.ok(flushed.every(item => !item.failed && item.completed))
        }
      }
      await waitForStoredObservations(control.url, 10_000)
      const overWindowEnd = new Date(Date.now() + 60_000).toISOString()
      const overWindowQuery = `since=${encodeURIComponent(windowStart)}&until=${encodeURIComponent(overWindowEnd)}`
      const overBudgetProblemReportMs: number[] = []
      const overBudgetPackageMs: number[] = []
      let overBudgetNodeRatio: number | null = null
      let overBudgetPackageStatus = 0
      await timed(overBudgetProblemReportMs, async () => {
        const response = await fetch(`${control.url}/api/evidence/problem-report?${overWindowQuery}`, { headers: authHeaders })
        assert.equal(response.status, 200)
        const report = await response.json() as ProblemReport
        const loginProblem = report.items.find(item => item.stage === 'accounts.login')
        assert.ok(loginProblem)
        overBudgetNodeRatio = loginProblem.impact.nodeRatio
      })
      await timed(overBudgetPackageMs, async () => {
        const response = await fetch(`${control.url}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${overWindowQuery}`, { headers: authHeaders })
        overBudgetPackageStatus = response.status
        assert.ok(response.status === 422 || response.status === 200, `unexpected over-budget diagnostic-package status: ${response.status}`)
      })
      const postHealth = await (await fetch(`${control.url}/health`)).json() as {
        observationStorage: { stored: number; evicted: number }
      }
      assert.ok(heartbeatMs.length > 0, 'concurrent heartbeats must execute during diagnostic queries')
      return {
        seededRecords: seededHealth.observationStorage.stored,
        postOverflowStored: postHealth.observationStorage.stored,
        postOverflowEvicted: postHealth.observationStorage.evicted,
        heartbeatsDuringQueries: heartbeatMs.length,
        heartbeatMs: distribution(heartbeatMs),
        problemReportMs: distribution(problemReportMs),
        featureSummaryMs: distribution(featureSummaryMs),
        featureBusinessesMs: distribution(featureBusinessesMs),
        diagnosticPackageMs: distribution(diagnosticPackageMs),
        overBudgetProblemReportMs: distribution(overBudgetProblemReportMs),
        overBudgetNodeRatio,
        overBudgetPackageMs: distribution(overBudgetPackageMs),
        overBudgetPackageStatus,
      }
    })
  } finally {
    await Promise.all(producers.map(producer => producer.shutdown()))
    await control.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P04c multi-node agent execution lifecycles under noise and concurrent heartbeats', {
  category: 'harness',
  reason: 'Measures GET /api/agents/lifecycles aggregation cost across one busy node (>20 executions, truncated=true) plus 9 noisy nodes under concurrent heartbeats using real OTLP ingestion.',
  timeout: 180_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'performance-lifecycles-'))
  const control = await createTeamsServer({
    dataFile: join(root, 'control.json'),
    releaseDir: join(root, 'releases'),
    environmentPlugins: { defaults: [], disabled: [], config: {} },
  })
  const producers: Array<ReturnType<typeof setupTelemetry>> = []
  try {
    const session = await jsonCall(control.url, '/api/admin/bootstrap', { username: 'probe', password: 'performance-password' }, '')
    const authHeaders = { authorization: `Bearer ${session.accessToken}` }
    const nodeCount = 10
    const agentComponents = [
      { id: 'agent-management', type: 'feature', version: '1.0.0', health: 'healthy', enabled: true },
      { id: 'agent-adapter-icode', type: 'feature', version: '1.0.0', health: 'healthy', enabled: true },
    ]
    const nodes: Array<{ nodeId: string; hostname: string; credential: string }> = []
    for (let index = 0; index < nodeCount; index++) {
      const hostname = index === 0 ? 'lifecycle-target' : `lifecycle-noise-${index}`
      const node = await jsonCall(control.url, '/api/nodes/register', { hostname, platform: 'linux' }, session.accessToken)
      nodes.push({ nodeId: node.nodeId, hostname, credential: node.credential })
      await jsonCall(control.url, '/api/node/heartbeat', {
        nodeId: node.nodeId, hostname, platform: 'linux', components: agentComponents,
      }, node.credential)
      producers.push(setupTelemetry({
        serviceName: 'agent-execution',
        version: '1.0.0',
        nodeId: node.nodeId,
        otlp: {
          tracesUrl: `${control.url}/api/node/otlp/v1/traces`,
          logsUrl: `${control.url}/api/node/otlp/v1/logs`,
          headers: { authorization: `Bearer ${node.credential}` },
        },
      }))
    }
    const emitExecution = async (producer: ReturnType<typeof setupTelemetry>, executionId: string, variant: 'completed' | 'failed' | 'waiting' | 'recovered') => {
      const base = {
        componentId: 'agent-execution',
        version: '1.0.0',
        'execution.request.id': executionId,
        'execution.id': executionId,
        'execution.operationKey': `opk-${executionId}`,
        'execution.adapter.component.id': 'agent-adapter-icode',
      }
      for (const phase of ['request', 'authorize', 'prepare_workspace', 'session_open', 'send_task'] as const) {
        await producer.observe.run(agentExecutionPhaseTrace, { ...base, 'execution.phase': phase }, async operation => {
          operation.result({ outcome: variant === 'waiting' && phase === 'session_open' ? 'waiting' : 'completed' })
        })
        if (variant === 'waiting' && phase === 'session_open') return
      }
      const run: AgentRun = {
        runId: `run-${executionId}`,
        sequence: 1,
        instanceKey: 'chrys:local:default',
        process: 'exited',
        turn: variant === 'failed' ? 'failed' : 'completed',
        exitCode: variant === 'failed' ? 1 : 0,
        elapsedMs: 1_250,
        requested: false,
        entry: {
          operationKey: `opk-${executionId}`,
          taskKey: `task-${executionId}`,
          stepKey: `step-${executionId}`,
          status: variant === 'failed' ? 'failed' : 'opened',
        },
        resources: { state: 'sampled', rssBytes: 128 * 1024 * 1024, cpuMs: 420 },
        totalTokens: 1_200,
      }
      producer.observe.event(agentRuntimeEvent, {
        componentId: 'agent-adapter-icode',
        version: '1.0.0',
        'runtime.schema': 1,
        'operation.id': executionId,
        snapshot: JSON.stringify(run),
      })
      if (variant === 'failed') {
        await producer.observe.run(agentExecutionPhaseTrace, { ...base, 'execution.phase': 'submit_result' }, async operation => {
          operation.result({ outcome: 'failed', errorCategory: 'submit' })
        })
        return
      }
      if (variant === 'recovered') {
        await producer.observe.run(agentExecutionPhaseTrace, { ...base, 'execution.phase': 'submit_result', 'execution.retry.count': 1 }, async operation => {
          operation.result({ outcome: 'failed', errorCategory: 'submit' })
        })
      }
      await producer.observe.run(agentExecutionPhaseTrace, { ...base, 'execution.phase': 'submit_result' }, async operation => {
        operation.result({ outcome: 'completed' })
      })
      await producer.observe.run(agentExecutionPhaseTrace, { ...base, 'execution.phase': 'confirm_business' }, async operation => {
        operation.result({ outcome: 'completed' })
      })
    }

    const targetExecutions = 30
    const variants = ['completed', 'completed', 'failed', 'waiting', 'recovered'] as const
    for (let index = 0; index < targetExecutions; index++) {
      await emitExecution(producers[0]!, `target-exec-${index}`, variants[index % variants.length]!)
    }
    const noisePerNode = 25
    for (let nodeIndex = 1; nodeIndex < nodeCount; nodeIndex++) {
      for (let execIndex = 0; execIndex < noisePerNode; execIndex++) {
        await emitExecution(producers[nodeIndex]!, `noise-${nodeIndex}-exec-${execIndex}`, 'completed')
      }
      const flushed = await producers[nodeIndex]!.flush()
      assert.equal(flushed.failed, false)
      assert.equal(flushed.completed, true)
    }
    const flushedTarget = await producers[0]!.flush()
    assert.equal(flushedTarget.failed, false)
    assert.equal(flushedTarget.completed, true)
    const seededHealth = await waitForStoredObservations(control.url, 4_000)

    const targetNode = nodes[0]!
    await measure('P04c-lifecycles', async () => {
      const heartbeatMs: number[] = []
      const lifecycleMs: number[] = []
      const componentLifecycleMs: number[] = []
      let stopHeartbeats = false
      const heartbeatLoop = (async () => {
        let round = 0
        while (!stopHeartbeats) {
          const node = nodes[round % nodeCount]!
          round++
          await timed(heartbeatMs, async () => {
            await jsonCall(control.url, '/api/node/heartbeat', {
              nodeId: node.nodeId, hostname: node.hostname, platform: 'linux', components: agentComponents,
            }, node.credential)
          })
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      })()

      try {
        for (let iteration = 0; iteration < 20; iteration++) {
          await timed(lifecycleMs, async () => {
            const response = await fetch(`${control.url}/api/agents/lifecycles?nodeId=${encodeURIComponent(targetNode.nodeId)}`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const report = await response.json() as AgentExecutionLifecycleReport
            assert.equal(report.nodeId, targetNode.nodeId)
            assert.equal(report.truncated, true)
            assert.equal(report.executions.length, 20)
            assert.equal(report.metrics.total, targetExecutions)
            assert.ok(report.metrics.failures > 0)
            assert.ok(report.metrics.recoveries > 0)
            assert.ok(report.metrics.waitingUser > 0)
          })
        }
        for (let iteration = 0; iteration < 10; iteration++) {
          await timed(componentLifecycleMs, async () => {
            const response = await fetch(`${control.url}/api/agents/lifecycles?nodeId=${encodeURIComponent(targetNode.nodeId)}&componentId=agent-adapter-icode`, { headers: authHeaders })
            assert.equal(response.status, 200)
            const report = await response.json() as AgentExecutionLifecycleReport
            assert.equal(report.componentId, 'agent-adapter-icode')
            assert.equal(report.truncated, true)
            assert.equal(report.executions.length, 20)
            assert.equal(report.metrics.total, targetExecutions)
          })
        }
      } finally {
        stopHeartbeats = true
        await heartbeatLoop
      }

      assert.ok(heartbeatMs.length > 0, 'concurrent heartbeats must execute during lifecycle queries')
      return {
        seededRecords: seededHealth.observationStorage.stored,
        targetExecutions,
        noiseNodes: nodeCount - 1,
        noiseExecutions: (nodeCount - 1) * noisePerNode,
        heartbeatsDuringQueries: heartbeatMs.length,
        heartbeatMs: distribution(heartbeatMs),
        lifecycleMs: distribution(lifecycleMs),
        componentLifecycleMs: distribution(componentLifecycleMs),
      }
    })
  } finally {
    await Promise.all(producers.map(producer => producer.shutdown()))
    await control.close()
    await rm(root, { recursive: true, force: true })
  }
})
