// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Pool } from 'pg'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { atomicJson } from '../../../../engineering/testing/performance-shared/io.js'
import { distribution, type DistributionSummary } from '../../../../engineering/testing/performance-shared/stats.js'
import {
  platformAcceptanceTestingBundle,
  type ImportContext,
  type PlatformAcceptanceSummary,
} from '../../../../engineering/testing/project-testing/adapters.js'
import { configureGroupAdministrators, testPgOptions, trackPoolShutdown } from '../../../../engineering/testing/service-pg.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import type {
  TaskKernelContext,
  TaskListPage,
  TaskOverviewSummary,
  TaskPriority,
  TaskView,
} from '../../../domain/team-collaboration/contracts/task-kernel.js'

interface PluginDatabasePressure {
  pools: number
  total: number
  idle: number
  waiting: number
  sessions: number
  inFlight: number
  maxConnectionsPerPool: number
  maxInFlightPerSession: number
  slowQueries: number
  queryErrors: number
  slotRejections: number
  maxQueryMs: number
  byPlugin?: Record<string, {
    slowQueries: number
    queryErrors: number
    slotRejections: number
    maxQueryMs: number
  }>
}

interface DiagnosticsLoggingPayload {
  pluginDatabase: PluginDatabasePressure
}

interface BusinessPgBaselineReport {
  schemaVersion: 1
  caseId: 'dfx-perf-06-business-pg-query-baseline'
  startedAt: string
  finishedAt: string
  totalElapsedMs: number
  seedElapsedMs: number
  dataset: {
    projectCount: number
    primaryProjectTasks: number
    secondaryProjectTasks: number
    totalTasks: number
    enrichedTasks: number
    progressEntries: number
    resultSubmissions: number
    materialReferences: number
    statusBreakdown: {
      inProgress: number
      notStarted: number
      completed: number
      cancelled: number
    }
  }
  scenarios: {
    taskListPaginatedFiltered: {
      samples: number
      latencyMs: DistributionSummary
      pagesWalked: number
      filteredMatches: number
    }
    projectOverviewBoard: {
      samples: number
      latencyMs: DistributionSummary
      reportedTotal: number
      facetsLabelsCount: number
      visibleProjectsCount: number
    }
    taskDetailContext: {
      samples: number
      latencyMs: DistributionSummary
      inspectedTasks: number
    }
    concurrentMixedReads: {
      concurrency: number
      rounds: number
      totalRequests: number
      errorCount: number
      latencyMs: DistributionSummary
    }
  }
  databaseGateway: {
    beforeReads: PluginDatabasePressure
    afterReads: PluginDatabasePressure
    readPhaseDelta: {
      slowQueries: number
      queryErrors: number
      slotRejections: number
    }
    slowQueryEvents: Array<{
      componentId?: string
      operation?: string
      durationMs?: number
      thresholdMs?: number
    }>
  }
}

const PRIMARY_PROJECT_TASKS = 1000
const SECONDARY_PROJECTS = 2
const SECONDARY_PROJECT_TASKS = 50
const ENRICHED_TASK_COUNT = 60
const DISCUSSION_COUNT = 0
const SEED_CONCURRENCY = 12
const CONCURRENT_READ_WORKERS = 8
const CONCURRENT_READ_ROUNDS = 10
const ANTI_AVALANCHE_P95_MS = 10_000
const MAX_READ_PHASE_SLOW_QUERIES = 5
const BENCHMARK_TODAY = '2026-12-22'
const PENDING_BASELINE_DELTA = '待定基线'

const round2 = (value: number): number => Number(value.toFixed(2))

function roundedDistribution(values: readonly number[]): DistributionSummary {
  const stats = distribution(values)
  return {
    count: stats.count,
    min: round2(stats.min),
    p50: round2(stats.p50),
    p95: round2(stats.p95),
    p99: round2(stats.p99),
    max: round2(stats.max),
    avg: round2(stats.avg),
  }
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0
  let failure: unknown
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (failure === undefined) {
        const index = cursor++
        if (index >= items.length) return
        try {
          await worker(items[index]!, index)
        } catch (error) {
          if (failure === undefined) failure = error
          return
        }
      }
    }),
  )
  if (failure !== undefined) throw failure
}

function deliveryDateForIndex(index: number): string | null {
  const bucket = index % 5
  if (bucket === 0) return '2026-12-10'
  if (bucket === 1) return '2026-12-24'
  if (bucket === 2) return '2027-01-15'
  if (bucket === 3) return '2026-12-22'
  return null
}

function priorityForIndex(index: number): TaskPriority | null {
  const priorities: ReadonlyArray<TaskPriority | null> = ['p0', 'p1', 'p2', 'p3', null]
  return priorities[index % priorities.length]!
}

function labelsForIndex(index: number): string[] {
  const pool = ['backend', 'frontend', 'perf', 'security', 'release', 'storage']
  return [pool[index % pool.length]!, pool[(index + 2) % pool.length]!]
}

function buildBusinessPgDfxSummary(report: BusinessPgBaselineReport): PlatformAcceptanceSummary {
  const slowCount = report.databaseGateway.readPhaseDelta.slowQueries
  const errorCount = report.scenarios.concurrentMixedReads.errorCount + report.databaseGateway.readPhaseDelta.queryErrors
  const failed = errorCount > 0 || slowCount > MAX_READ_PHASE_SLOW_QUERIES
  const violations: Array<{ label: string; detail?: string }> = []
  if (errorCount > 0) {
    violations.push({
      label: `Concurrent read / PG gateway errors (${errorCount})`,
      detail: `concurrentErrors=${report.scenarios.concurrentMixedReads.errorCount}, gatewayErrors=${report.databaseGateway.readPhaseDelta.queryErrors}`,
    })
  }
  if (slowCount > MAX_READ_PHASE_SLOW_QUERIES) {
    violations.push({
      label: `Slow query count exceeded guardrail (${slowCount} > ${MAX_READ_PHASE_SLOW_QUERIES})`,
      detail: `maxQueryMs=${report.databaseGateway.afterReads.maxQueryMs}`,
    })
  }
  return {
    schema: 1,
    runId: `business-pg-baseline-${Date.parse(report.finishedAt)}`,
    jobId: 'business-pg-baseline',
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    cases: [{
      id: 'dfx-perf-06-business-pg-query-baseline',
      title: '真实业务层大数据量 PostgreSQL 查询性能基线',
      status: failed ? 'FAIL' : 'PASS',
      durationMs: Math.round(report.totalElapsedMs),
      dfxMetrics: [
        {
          key: 'taskListPaginatedP95Ms',
          label: '项目任务列表分页与筛选 P95',
          budget: PENDING_BASELINE_DELTA,
          actual: `${report.scenarios.taskListPaginatedFiltered.latencyMs.p95} ms`,
          delta: PENDING_BASELINE_DELTA,
          status: 'warn',
        },
        {
          key: 'projectOverviewP95Ms',
          label: '项目看板与概览汇总 P95',
          budget: PENDING_BASELINE_DELTA,
          actual: `${report.scenarios.projectOverviewBoard.latencyMs.p95} ms`,
          delta: PENDING_BASELINE_DELTA,
          status: 'warn',
        },
        {
          key: 'taskDetailContextP95Ms',
          label: '协作任务详情与上下文读取 P95',
          budget: PENDING_BASELINE_DELTA,
          actual: `${report.scenarios.taskDetailContext.latencyMs.p95} ms`,
          delta: PENDING_BASELINE_DELTA,
          status: 'warn',
        },
        {
          key: 'concurrentReadP95Ms',
          label: '8 并发混合读取 P95',
          budget: PENDING_BASELINE_DELTA,
          actual: `${report.scenarios.concurrentMixedReads.latencyMs.p95} ms`,
          delta: PENDING_BASELINE_DELTA,
          status: 'warn',
        },
        {
          key: 'concurrentReadErrorCount',
          label: '并发读取与数据库错误数',
          budget: '= 0 次',
          actual: `${errorCount} 次`,
          status: errorCount === 0 ? 'passed' : 'failed',
        },
        {
          key: 'readPhaseSlowQueryCount',
          label: '读压测阶段慢查询计数',
          budget: `≤ ${MAX_READ_PHASE_SLOW_QUERIES} 次`,
          actual: `${slowCount} 次`,
          status: slowCount <= MAX_READ_PHASE_SLOW_QUERIES ? 'passed' : 'failed',
        },
      ],
      ...(violations.length ? { violations } : {}),
    }],
  }
}

caseTest('business-layer PostgreSQL query baseline over 1000+ real tasks and collaboration records', {
  category: 'harness',
  reason: 'Measures real BusinessHost + business plugin read latency distributions (P50/P95/P99) and PluginDatabaseGateway slow-query/error pressure over 1000+ seeded tasks strictly through public host business endpoints.',
  timeout: 240_000,
}, async () => {
  const startedAt = new Date().toISOString()
  const totalStart = performance.now()
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'business-pg-baseline-'))
  const databaseName = `biz_perf_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const closeAdmin = trackPoolShutdown(admin)
  const records: TelemetryRecord[] = []
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let createdDb = false

  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`)
    createdDb = true
    const pgUrl = new URL(testPgOptions().url)
    pgUrl.pathname = `/${databaseName}`
    const keys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    app = await createBusinessHost({
      dataDir: root,
      token: 'management',
      callToken: 'service',
      publicKey: keys.publicKey,
      authorizerComponentId: 'account-access-server',
      pg: { url: pgUrl.href, maxConnections: 8 },
      recordTelemetry: record => records.push(record),
      objectStorage: {
        schemaVersion: 1,
        stores: {
          local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'biz-perf-test/' },
        },
        bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 64 * 1024 * 1024, maxAccessTtlSeconds: 300 },
          'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        },
      },
    })

    const call = async <T = any>(componentId: string, input: unknown, token?: string) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      }
      traceHeaders(headers)
      const response = await fetch(`${app!.url}/business/${componentId}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input }),
      })
      return { status: response.status, body: (await response.json()) as T }
    }

    const ok = async <T = any>(componentId: string, input: unknown, token?: string): Promise<T> => {
      const response = await call<T>(componentId, input, token)
      assert.equal(response.status, 200, `${componentId} failed: ${JSON.stringify(response.body)}`)
      return response.body
    }

    const readDbPressure = async (): Promise<PluginDatabasePressure> => {
      const response = await fetch(`${app!.url}/diagnostics/logging`, {
        headers: { authorization: 'Bearer management' },
      })
      assert.equal(response.status, 200, `GET /diagnostics/logging failed: ${response.status}`)
      const body = (await response.json()) as DiagnosticsLoggingPayload
      assert.ok(body.pluginDatabase && typeof body.pluginDatabase.slowQueries === 'number')
      return body.pluginDatabase
    }

    const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>, version: string) => {
      const file = join(root, `${componentId}.json`)
      await pack(version, file)
      const bytes = await readFile(file)
      const artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown; hostApi: string }
      const release = {
        componentId,
        version,
        dependencies: artifact.dependencies,
        hostApi: artifact.hostApi,
        publisher: 'test',
        type: 'feature',
        artifact: 'artifact.json',
        sha256: sha256(bytes),
        signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)),
      }
      const response = await fetch(`${app!.url}/components/apply`, {
        method: 'POST',
        headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
        body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
      })
      assert.equal(response.status, 200, await response.text())
    }

    const packs = [
      ['account-access-server', packAccountService, '4.0.15'],
      ['team-groups-server', packTeamGroupsService, '2.0.4'],
      ['project-management-server', packProjectManagementService, '1.0.7'],
      ['data-platform-server', packDataPlatformServer, '1.0.0'],
      ['team-collaboration-server', packTeamCollaborationService, '1.0.0'],
      ['collaboration-workflow-server', packCollaborationWorkflowService, '1.0.26'],
    ] as const
    for (const [componentId, pack, version] of packs) {
      await install(componentId, pack, version)
    }

    const register = (username: string) =>
      ok<{ userId: string; accessToken: string }>('account-access-server', {
        action: 'register',
        username,
        password: `${username}-password`,
      })
    const owner = await register('perf-owner')
    const alice = await register('perf-alice')
    const bob = await register('perf-bob')
    const carol = await register('perf-carol')
    const members = [owner, alice, bob, carol]
    await configureGroupAdministrators(app.url, 'management', [owner.userId])

    const team = await ok<{ id: string }>('team-groups-server', { action: 'create', name: 'Perf Benchmark Team' }, owner.accessToken)
    for (const member of [alice, bob, carol]) {
      await ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
    }

    const primaryProjectId = randomUUID()
    const secondaryProjectIds = Array.from({ length: SECONDARY_PROJECTS }, () => randomUUID())
    const allProjects = [
      { id: primaryProjectId, name: 'Primary Perf Project' },
      ...secondaryProjectIds.map((id, idx) => ({ id, name: `Secondary Perf Project ${idx + 1}` })),
    ]
    for (const project of allProjects) {
      await ok(
        'project-management-server',
        {
          action: 'project.create',
          projectId: project.id,
          teamId: team.id,
          operationId: `create-project-${project.id}`,
          definition: {
            name: project.name,
            description: 'Synthetic large-dataset PG performance benchmark project',
            businessOwnerId: owner.userId,
            visibility: 'team',
            repository: {
              repositoryId: 'primary',
              remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
              identity: 'github.com/Example-Org/Sample-Project',
            },
            resources: [],
          },
        },
        owner.accessToken,
      )
    }

    const taskOk = <T = any>(action: string, scope: object, token: string, fields: object = {}) =>
      ok<T>('team-collaboration-server', { contractVersion: 1, action, scope, ...fields }, token)

    const seedStart = performance.now()

    const primaryTaskIds: string[] = Array.from({ length: PRIMARY_PROJECT_TASKS }, () => randomUUID())
    const typeKeys = ['default', 'feature', 'bug'] as const

    await runPool(primaryTaskIds, SEED_CONCURRENCY, async (taskId, idx) => {
      const actor = members[idx % members.length]!
      const typeKey = typeKeys[idx % typeKeys.length]!
      await taskOk(
        'task.create',
        { projectId: primaryProjectId, taskId },
        actor.accessToken,
        {
          operationId: `seed-primary-${idx}`,
          input: {
            title: `Perf task #${String(idx).padStart(4, '0')} ${idx % 10 === 0 ? 'hotspot-query' : 'standard-work'}`,
            goal: `Deliver benchmark item ${idx} for module-${idx % 12}`,
            scope: `Primary dataset partition ${idx % 8}`,
            completionCriteria: `Verified output for item ${idx}`,
            typeKey,
            ownerId: actor.userId,
            priority: priorityForIndex(idx),
            deliveryDate: deliveryDateForIndex(idx),
            labels: labelsForIndex(idx),
          },
        },
      )
    })

    const secondarySpecs = secondaryProjectIds.flatMap((projectId, projectIdx) =>
      Array.from({ length: SECONDARY_PROJECT_TASKS }, (_, idx) => ({
        projectId,
        taskId: randomUUID(),
        opId: `seed-secondary-${projectIdx}-${idx}`,
        idx,
      })),
    )
    await runPool(secondarySpecs, SEED_CONCURRENCY, async spec => {
      const actor = members[spec.idx % members.length]!
      await taskOk(
        'task.create',
        { projectId: spec.projectId, taskId: spec.taskId },
        actor.accessToken,
        {
          operationId: spec.opId,
          input: {
            title: `Secondary task #${spec.idx}`,
            goal: `Cross-project isolation item ${spec.idx}`,
            completionCriteria: 'Completed',
            typeKey: 'default',
            ownerId: actor.userId,
            priority: priorityForIndex(spec.idx),
            deliveryDate: deliveryDateForIndex(spec.idx),
            labels: labelsForIndex(spec.idx),
          },
        },
      )
    })

    const enrichedTaskIds = primaryTaskIds.slice(0, ENRICHED_TASK_COUNT)
    let progressEntries = 0
    let resultSubmissions = 0
    let materialReferences = 0
    let expectedInProgress = 0
    let expectedCompleted = 0
    let expectedCancelled = 0

    await runPool(enrichedTaskIds, 8, async (taskId, idx) => {
      const scope = { projectId: primaryProjectId, taskId }
      const actor = members[idx % members.length]!
      const view = await taskOk<TaskView>('task.view.get', scope, actor.accessToken)
      const dependencyTargets = new Set(
        view.flow.edges.filter(edge => edge.kind === 'dependency').map(edge => edge.to),
      )
      const firstNode = view.nodes.find(node => !dependencyTargets.has(node.nodeId)) ?? view.nodes[0]!
      const nodeScope = { ...scope, nodeId: firstNode.nodeId }

      await taskOk('progress.append', nodeScope, actor.accessToken, {
        operationId: `seed-prog-a-${idx}`,
        input: {
          entryId: `prog-a-${idx}`,
          roundId: firstNode.round.roundId,
          text: `Initial analysis progress for task ${idx}`,
          requirementRevision: view.task.requirementRevision,
          flowRevision: view.task.flowRevision,
        },
      })
      await taskOk('progress.append', nodeScope, owner.accessToken, {
        operationId: `seed-prog-b-${idx}`,
        input: {
          entryId: `prog-b-${idx}`,
          roundId: firstNode.round.roundId,
          text: `Follow-up collaboration note for task ${idx}`,
          requirementRevision: view.task.requirementRevision,
          flowRevision: view.task.flowRevision,
        },
      })
      progressEntries += 2

      await taskOk('task.material.reference', scope, owner.accessToken, {
        operationId: `seed-mat-${idx}`,
        input: {
          materialId: `mat-${idx}`,
          version: 1,
          kind: 'url',
          name: `Design Spec ${idx}`,
          url: `https://example.org/specs/${idx}`,
        },
      })
      await taskOk('task.material.publish', scope, owner.accessToken, {
        operationId: `seed-mat-pub-${idx}`,
        input: {
          materialId: `mat-${idx}`,
          version: 1,
        },
      })
      materialReferences += 1

      if (idx % 3 === 0) {
        await taskOk('node.start', nodeScope, actor.accessToken, {
          operationId: `seed-start-${idx}`,
          expected: {
            taskRevision: view.task.revision,
            nodeRevision: firstNode.revision,
            roundId: firstNode.round.roundId,
          },
          input: {},
        })
        await taskOk('result.submit', nodeScope, actor.accessToken, {
          operationId: `seed-result-${idx}`,
          input: {
            resultId: `res-${idx}`,
            roundId: firstNode.round.roundId,
            text: `Submitted delivery artifact summary for task ${idx}`,
            requirementRevision: view.task.requirementRevision,
            flowRevision: view.task.flowRevision,
          },
        })
        resultSubmissions += 1
        if (view.nodes.length === 1 && idx % 6 === 0) {
          const startedView = await taskOk<TaskView>('task.view.get', scope, actor.accessToken)
          const activeNode = startedView.nodes[0]!
          await taskOk('node.complete', nodeScope, actor.accessToken, {
            operationId: `seed-complete-${idx}`,
            expected: {
              taskRevision: startedView.task.revision,
              nodeRevision: activeNode.revision,
              roundId: activeNode.round.roundId,
            },
            input: {
              resultRefs: [{ resultId: `res-${idx}`, version: 1 }],
              reason: 'Completed during benchmark seed',
              taskGoalAchieved: true,
            },
          })
          expectedCompleted += 1
        } else {
          expectedInProgress += 1
        }
      } else if (idx % 3 === 1) {
        await taskOk('task.cancel', scope, owner.accessToken, {
          operationId: `seed-cancel-${idx}`,
          expected: { taskRevision: view.task.revision },
          input: { reason: 'Cancelled for status diversity in benchmark seed' },
        })
        expectedCancelled += 1
      } else {
        await taskOk('node.start', nodeScope, actor.accessToken, {
          operationId: `seed-start-only-${idx}`,
          expected: {
            taskRevision: view.task.revision,
            nodeRevision: firstNode.revision,
            roundId: firstNode.round.roundId,
          },
          input: {},
        })
        expectedInProgress += 1
      }
    })

    const expectedNotStarted = PRIMARY_PROJECT_TASKS - expectedInProgress - expectedCompleted - expectedCancelled
    const seedElapsedMs = round2(performance.now() - seedStart)

    const pressureBeforeReads = await readDbPressure()
    const recordStartIndex = records.length

    const listLatencies: number[] = []
    let pagesWalked = 0
    let filteredMatches = 0
    for (let round = 0; round < 5; round++) {
      let cursor: string | undefined
      const seenIds = new Set<string>()
      for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
        const t0 = performance.now()
        const page = await taskOk<TaskListPage>('task.list', { projectId: primaryProjectId }, alice.accessToken, {
          input: {
            limit: 25,
            sortBy: round % 2 === 0 ? 'priority' : 'updatedAt',
            sortDir: 'desc',
            ...(cursor ? { cursor } : {}),
            ...(pageIndex === 0 ? { includeFacets: true } : {}),
          },
        })
        listLatencies.push(performance.now() - t0)
        assert.equal(page.tasks.length, 25)
        assert.equal(page.hasMore, true)
        assert.ok(page.nextCursor)
        for (const item of page.tasks) {
          assert.equal(seenIds.has(item.taskId), false, `duplicate taskId ${item.taskId} across pages`)
          seenIds.add(item.taskId)
        }
        cursor = page.nextCursor
        pagesWalked += 1
      }

      const filteredInputs = [
        { limit: 25, statuses: ['in-progress'], priorities: ['p0', 'p1'], sortBy: 'priority' as const },
        { limit: 25, labels: ['perf'], labelMatch: 'any' as const, sortBy: 'deliveryDate' as const },
        { limit: 25, query: 'hotspot-query', sortBy: 'updatedAt' as const },
        { limit: 25, deliveryDateState: 'overdue' as const, today: BENCHMARK_TODAY, sortBy: 'deliveryDate' as const },
      ]
      for (const filterInput of filteredInputs) {
        const t0 = performance.now()
        const page = await taskOk<TaskListPage>('task.list', { projectId: primaryProjectId }, bob.accessToken, {
          input: filterInput,
        })
        listLatencies.push(performance.now() - t0)
        assert.ok(page.tasks.length > 0, `expected non-empty filtered page for ${JSON.stringify(filterInput)}`)
        if (filterInput.labels) {
          for (const item of page.tasks) {
            assert.ok(item.labels?.includes('perf'))
          }
        }
        if (filterInput.statuses) {
          for (const item of page.tasks) {
            assert.equal(item.status, 'in-progress')
          }
        }
        filteredMatches += page.tasks.length
      }
    }

    const overviewLatencies: number[] = []
    let lastOverview: TaskOverviewSummary | undefined
    let facetsLabelsCount = 0
    let visibleProjectsCount = 0
    for (let round = 0; round < 20; round++) {
      const t0 = performance.now()
      const overview = await taskOk<TaskOverviewSummary>('task.overview.summary', { projectId: primaryProjectId }, alice.accessToken, {
        input: { today: BENCHMARK_TODAY },
      })
      overviewLatencies.push(performance.now() - t0)
      assert.equal(overview.total, PRIMARY_PROJECT_TASKS)
      assert.equal(
        overview.byStatus.inProgress + overview.byStatus.notStarted + overview.byStatus.completed + overview.byStatus.cancelled,
        PRIMARY_PROJECT_TASKS,
      )
      assert.equal(overview.byStatus.inProgress, expectedInProgress)
      assert.equal(overview.byStatus.completed, expectedCompleted)
      assert.equal(overview.byStatus.cancelled, expectedCancelled)
      assert.equal(overview.byStatus.notStarted, expectedNotStarted)
      assert.ok(overview.risks.overdue > 0)
      assert.ok(overview.risks.dueThisWeek > 0)
      lastOverview = overview

      if (round < 10) {
        const t1 = performance.now()
        const [facets, projectList] = await Promise.all([
          taskOk<{ labels: string[] }>('task.facets.summary', { projectId: primaryProjectId }, bob.accessToken),
          ok<{ projects: Array<{ project: { projectId: string } }> }>('project-management-server', { action: 'project.list' }, alice.accessToken),
        ])
        overviewLatencies.push(performance.now() - t1)
        assert.ok(facets.labels.includes('perf'))
        assert.equal(projectList.projects.length, 1 + SECONDARY_PROJECTS)
        facetsLabelsCount = facets.labels.length
        visibleProjectsCount = projectList.projects.length
      }
    }

    const detailLatencies: number[] = []
    for (let index = 0; index < 30; index++) {
      const targetTaskId = enrichedTaskIds[index % enrichedTaskIds.length]!
      const scope = { projectId: primaryProjectId, taskId: targetTaskId }
      const t0 = performance.now()
      const [view, context, progressPage, decisionsPage] = await Promise.all([
        taskOk<TaskView>('task.view.get', scope, alice.accessToken),
        taskOk<TaskKernelContext>('task.context.get', scope, bob.accessToken),
        taskOk<{ content: unknown[] }>('content.list', scope, alice.accessToken, { input: { kind: 'progress', limit: 10 } }),
        taskOk<{ items: unknown[] }>('task.decisions.list', scope, bob.accessToken, { input: { limit: 10 } }),
      ])
      detailLatencies.push(performance.now() - t0)
      assert.equal(view.task.taskId, targetTaskId)
      assert.equal(context.task.taskId, targetTaskId)
      assert.ok(context.work.recentProgress.length >= 2)
      assert.ok(context.work.materials.length >= 1)
      assert.ok(progressPage.content.length >= 2)
      assert.ok(Array.isArray(decisionsPage.items))
    }

    const concurrentLatencies: number[] = []
    let concurrentErrorCount = 0
    for (let round = 0; round < CONCURRENT_READ_ROUNDS; round++) {
      await Promise.all(
        Array.from({ length: CONCURRENT_READ_WORKERS }, async (_, workerIdx) => {
          const caller = members[(round + workerIdx) % members.length]!
          const targetTaskId = enrichedTaskIds[(round * CONCURRENT_READ_WORKERS + workerIdx) % enrichedTaskIds.length]!
          const mode = (round + workerIdx) % 4
          const t0 = performance.now()
          try {
            if (mode === 0) {
              const res = await call<TaskListPage>('team-collaboration-server', {
                contractVersion: 1,
                action: 'task.list',
                scope: { projectId: primaryProjectId },
                input: { limit: 25, labels: ['perf'], sortBy: 'priority' },
              }, caller.accessToken)
              if (res.status !== 200 || !Array.isArray(res.body?.tasks) || res.body.tasks.length === 0) {
                concurrentErrorCount += 1
              }
            } else if (mode === 1) {
              const res = await call<TaskOverviewSummary>('team-collaboration-server', {
                contractVersion: 1,
                action: 'task.overview.summary',
                scope: { projectId: primaryProjectId },
                input: { today: BENCHMARK_TODAY },
              }, caller.accessToken)
              if (res.status !== 200 || res.body?.total !== PRIMARY_PROJECT_TASKS) {
                concurrentErrorCount += 1
              }
            } else if (mode === 2) {
              const res = await call<TaskKernelContext>('team-collaboration-server', {
                contractVersion: 1,
                action: 'task.context.get',
                scope: { projectId: primaryProjectId, taskId: targetTaskId },
              }, caller.accessToken)
              if (res.status !== 200 || res.body?.task?.taskId !== targetTaskId || res.body.work.recentProgress.length < 2) {
                concurrentErrorCount += 1
              }
            } else {
              const res = await call<{ projects: unknown[] }>('project-management-server', {
                action: 'project.list',
              }, caller.accessToken)
              if (res.status !== 200 || !Array.isArray(res.body?.projects) || res.body.projects.length !== 1 + SECONDARY_PROJECTS) {
                concurrentErrorCount += 1
              }
            }
          } catch {
            concurrentErrorCount += 1
          } finally {
            concurrentLatencies.push(performance.now() - t0)
          }
        }),
      )
    }

    const pressureAfterReads = await readDbPressure()
    const readPhaseRecords = records.slice(recordStartIndex)
    const slowQueryEvents: Array<{
      componentId?: string
      operation?: string
      durationMs?: number
      thresholdMs?: number
    }> = []
    for (const record of readPhaseRecords) {
      if (record.name === 'db.query.slow') {
        slowQueryEvents.push({
          componentId: typeof record.attributes?.componentId === 'string' ? record.attributes.componentId : undefined,
          operation: typeof record.attributes?.['db.operation.name'] === 'string' ? record.attributes['db.operation.name'] : undefined,
          durationMs: typeof record.attributes?.durationMs === 'number' ? record.attributes.durationMs : undefined,
          thresholdMs: typeof record.attributes?.thresholdMs === 'number' ? record.attributes.thresholdMs : undefined,
        })
      }
      for (const ev of record.events ?? []) {
        if (ev.name !== 'db.query.slow') continue
        slowQueryEvents.push({
          componentId: typeof ev.attributes?.componentId === 'string' ? ev.attributes.componentId : undefined,
          operation: typeof ev.attributes?.['db.operation.name'] === 'string' ? ev.attributes['db.operation.name'] : undefined,
          durationMs: typeof ev.attributes?.durationMs === 'number' ? ev.attributes.durationMs : undefined,
          thresholdMs: typeof ev.attributes?.thresholdMs === 'number' ? ev.attributes.thresholdMs : undefined,
        })
      }
    }

    const readPhaseDelta = {
      slowQueries: Math.max(0, pressureAfterReads.slowQueries - pressureBeforeReads.slowQueries),
      queryErrors: Math.max(0, pressureAfterReads.queryErrors - pressureBeforeReads.queryErrors),
      slotRejections: Math.max(0, pressureAfterReads.slotRejections - pressureBeforeReads.slotRejections),
    }

    const finishedAt = new Date().toISOString()
    const totalElapsedMs = round2(performance.now() - totalStart)

    const report: BusinessPgBaselineReport = {
      schemaVersion: 1,
      caseId: 'dfx-perf-06-business-pg-query-baseline',
      startedAt,
      finishedAt,
      totalElapsedMs,
      seedElapsedMs,
      dataset: {
        projectCount: 1 + SECONDARY_PROJECTS,
        primaryProjectTasks: PRIMARY_PROJECT_TASKS,
        secondaryProjectTasks: SECONDARY_PROJECTS * SECONDARY_PROJECT_TASKS,
        totalTasks: PRIMARY_PROJECT_TASKS + SECONDARY_PROJECTS * SECONDARY_PROJECT_TASKS,
        enrichedTasks: ENRICHED_TASK_COUNT,
        progressEntries,
        resultSubmissions,
        materialReferences,
        statusBreakdown: {
          inProgress: expectedInProgress,
          notStarted: expectedNotStarted,
          completed: expectedCompleted,
          cancelled: expectedCancelled,
        },
      },
      scenarios: {
        taskListPaginatedFiltered: {
          samples: listLatencies.length,
          latencyMs: roundedDistribution(listLatencies),
          pagesWalked,
          filteredMatches,
        },
        projectOverviewBoard: {
          samples: overviewLatencies.length,
          latencyMs: roundedDistribution(overviewLatencies),
          reportedTotal: lastOverview?.total ?? 0,
          facetsLabelsCount,
          visibleProjectsCount,
        },
        taskDetailContext: {
          samples: detailLatencies.length,
          latencyMs: roundedDistribution(detailLatencies),
          inspectedTasks: 30,
        },
        concurrentMixedReads: {
          concurrency: CONCURRENT_READ_WORKERS,
          rounds: CONCURRENT_READ_ROUNDS,
          totalRequests: CONCURRENT_READ_WORKERS * CONCURRENT_READ_ROUNDS,
          errorCount: concurrentErrorCount,
          latencyMs: roundedDistribution(concurrentLatencies),
        },
      },
      databaseGateway: {
        beforeReads: pressureBeforeReads,
        afterReads: pressureAfterReads,
        readPhaseDelta,
        slowQueryEvents,
      },
    }

    const dfxSummary = buildBusinessPgDfxSummary(report)
    const context: ImportContext = {
      sourceId: 'repository',
      profile: 'dfx',
      target: {
        kind: 'source',
        identity: 'source:local-business-pg-baseline',
        label: 'business-pg-baseline',
        repository: 'https://github.com/Example-Org/Sample-Project',
        revision: process.env.ICODE_TEST_SOURCE_SHA?.trim() || '0'.repeat(40),
      },
      environment: {
        name: 'Isolated PostgreSQL BusinessHost benchmark',
        dimensions: { platform: 'linux', tasks: String(report.dataset.totalTasks) },
      },
      reportUrl: 'https://github.com/Example-Org/Sample-Project',
    }
    const validatedBundle = platformAcceptanceTestingBundle(undefined, dfxSummary, context)
    assert.equal(validatedBundle.runs.length, 1)
    assert.equal(validatedBundle.runs[0]!.profile, 'dfx')

    const evidenceDir = process.env.ICODE_TEST_EVIDENCE_DIR?.trim()
    if (evidenceDir) {
      await atomicJson(join(evidenceDir, 'business-pg-baseline.json'), report)
      await atomicJson(join(evidenceDir, 'dfx-summary.json'), dfxSummary)
    }

    assert.equal(concurrentErrorCount, 0, '8-way concurrent mixed reads must have zero errors')
    assert.equal(readPhaseDelta.queryErrors, 0, 'PluginDatabaseGateway must record zero query errors during read benchmark')
    assert.equal(readPhaseDelta.slotRejections, 0, 'PluginDatabaseGateway must record zero slot rejections under 8-way reads')
    assert.ok(
      readPhaseDelta.slowQueries <= MAX_READ_PHASE_SLOW_QUERIES,
      `PluginDatabaseGateway slowQueries during read benchmark (${readPhaseDelta.slowQueries}) exceeded guardrail (${MAX_READ_PHASE_SLOW_QUERIES})`,
    )
    assert.ok(report.scenarios.taskListPaginatedFiltered.latencyMs.p95 <= ANTI_AVALANCHE_P95_MS)
    assert.ok(report.scenarios.projectOverviewBoard.latencyMs.p95 <= ANTI_AVALANCHE_P95_MS)
    assert.ok(report.scenarios.taskDetailContext.latencyMs.p95 <= ANTI_AVALANCHE_P95_MS)
    assert.ok(report.scenarios.concurrentMixedReads.latencyMs.p95 <= ANTI_AVALANCHE_P95_MS)
  } finally {
    if (app) await app.close()
    if (createdDb) {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
    }
    await closeAdmin()
    await rm(root, { recursive: true, force: true })
  }
})
