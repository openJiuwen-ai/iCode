// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ScmBudgetExceeded, ScmError, type ScmConnectionConfig, type ScmRequestBudget } from '@icode-teams/plugin-sdk/host/scm'
import { discoverAndJudgeMergedPullRequests, runAttributionFor, type AttributionDeps } from './attribution-run.js'

export const SCAN_INTERVAL_MS = 15 * 60 * 1000
export const SCAN_INTERVAL_JITTER_FRACTION = 0.2
export const SCAN_LEASE_TTL_MS = 5 * 60 * 1000
export const SCAN_LEASE_COMPONENT = 'code-attribution-server'
export const SCAN_REPOSITORIES_PER_TICK = 4
export const SCAN_TICK_BUDGET_MS = 25_000
export const SCAN_TICK_SCM_REQUESTS = 12
export const SCAN_BACKOFF_MS = 5 * 60 * 1000
export const SCAN_STALE_REJUDGE_LIMIT = 8
export const SCAN_PARKED_RECHECK_MS = 7 * 24 * 60 * 60 * 1000
export const SCAN_DEFAULT_WINDOW_DAYS = 90
export const SCAN_ACTOR_ID = 'code-attribution-server:scan'
export const SCAN_CLOSE_TIMEOUT_MS = 4_000

export function scheduleAttributionScanner(input: {
  controller: AbortController
  run(): Promise<void>
  dispose(): Promise<void>
  onError(error: unknown): void
  intervalMs?: number
  jitterFraction?: number
}): { close(): Promise<void> } {
  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const schedule = () => {
    if (stopping) return
    const interval = input.intervalMs ?? SCAN_INTERVAL_MS
    const jitter = Math.floor((Math.random() * 2 - 1) * interval * (input.jitterFraction ?? SCAN_INTERVAL_JITTER_FRACTION))
    timer = setTimeout(() => {
      running = Promise.resolve().then(input.run)
      void running.then(schedule, error => {
        input.onError(error)
        schedule()
      })
    }, interval + jitter)
    timer.unref()
  }
  schedule()
  return {
    close: () => closing ??= (async () => {
      stopping = true
      if (timer !== undefined) clearTimeout(timer)
      input.controller.abort(new Error('code-attribution scanner is stopping'))
      const cleanup = (async () => {
        try {
          await running
        } finally {
          await input.dispose()
        }
      })()
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([cleanup, new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('code-attribution scanner did not close within 4s')), SCAN_CLOSE_TIMEOUT_MS)
        })])
      } finally {
        if (deadline !== undefined) clearTimeout(deadline)
      }
    })(),
  }
}

const STICKY_ERROR_CODES: ReadonlySet<string> = new Set(['authentication_failed', 'scm_forbidden', 'pull_request_not_found'])

export interface ScanObservation {
  run<T>(name: string, attributes: Record<string, unknown>, body: (operation: ScanOperation) => T | Promise<T>): Promise<T>
}

export interface ScanOperation {
  event(name: string, values?: Record<string, unknown>): void
  result(values: Record<string, unknown>): void
}

export interface AttributionScanDeps extends AttributionDeps {
  observe: ScanObservation
}

export interface AttributionScanTickResult {
  outcome: 'ok' | 'not-holder' | 'scm-unconfigured' | 'error' | 'cancelled'
  examined: number
  computed: number
  discovered: number
  active: number
  quiet: number
  parked: number
  blocked: number
}

const emptyTick = (outcome: AttributionScanTickResult['outcome']): AttributionScanTickResult =>
  ({ outcome, examined: 0, computed: 0, discovered: 0, active: 0, quiet: 0, parked: 0, blocked: 0 })

export async function runAttributionScanTick(
  deps: AttributionScanDeps,
  input: { componentId: string; version: string; leaseHolder: string },
): Promise<AttributionScanTickResult> {
  return await deps.observe.run('code-attribution.server.scan', {
    componentId: input.componentId,
    version: input.version,
    'business.scope': 'code-attribution',
    'component.role': 'server',
  }, async operation => {
    operation.event('scan.tick', {})
    let leaseHolder: string | null = null
    try {
      leaseHolder = await deps.store.acquireMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: input.leaseHolder, ttlMs: SCAN_LEASE_TTL_MS })
        ? input.leaseHolder
        : null
      if (leaseHolder === null) {
        operation.event('lease.denied', {})
        operation.result({ outcome: 'not-holder', examined: 0, computed: 0, active: 0, parked: 0 })
        return emptyTick('not-holder')
      }
      operation.event('lease.acquired', {})
      await deps.store.reconcileScanStates()
      if (deps.registry.size === 0) {
        operation.result({ outcome: 'scm-unconfigured', examined: 0, computed: 0, active: 0, parked: 0 })
        return emptyTick('scm-unconfigured')
      }
      const result = await scanDueRepositories(deps, operation)
      operation.result({ outcome: 'ok', examined: result.examined, computed: result.computed, active: result.active, parked: result.parked })
      return result
    } catch (error) {
      if (deps.signal?.aborted) {
        operation.result({ outcome: 'cancelled', examined: 0, computed: 0, active: 0, parked: 0 })
        return emptyTick('cancelled')
      }
      const reason = error instanceof Error ? error.message : String(error)
      deps.logger.error('code-attribution.scan.tick-failed', { reason })
      operation.result({ outcome: 'error', examined: 0, computed: 0, active: 0, parked: 0, reason })
      return emptyTick('error')
    } finally {
      if (leaseHolder !== null) {
        await deps.store.releaseMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: leaseHolder })
          .catch((leaseError: unknown) => {
            if (deps.signal?.aborted) throw leaseError
            deps.logger.warn('code-attribution.scan.lease-release-failed', { reason: leaseError instanceof Error ? leaseError.message : String(leaseError) })
          })
      }
    }
  })
}

async function scanDueRepositories(deps: AttributionScanDeps, operation: ScanOperation): Promise<AttributionScanTickResult> {
  const startedAt = Date.now()
  const tickBudget: ScmRequestBudget = {
    requests: SCAN_TICK_SCM_REQUESTS,
    deadlineMs: startedAt + SCAN_TICK_BUDGET_MS,
    ...(deps.signal ? { signal: deps.signal } : {}),
  }
  const due = await deps.store.scanStatesDue(SCAN_REPOSITORIES_PER_TICK)
  let examined = 0
  let computed = 0
  let discovered = 0
  for (const row of due) {
    if (tickBudget.requests <= 0 || Date.now() - startedAt > SCAN_TICK_BUDGET_MS) {
      await deps.store.updateScanState({
        repositoryKey: row.repositoryKey,
        state: 'active',
        pendingCount: row.pendingCount,
        oldestPendingAt: row.oldestPendingAt,
        lastScanAt: row.lastScanAt,
        nextScanAt: new Date(Date.now() + SCAN_BACKOFF_MS),
        parkedReason: null,
        scanCursor: row.scanCursor,
        scanStartedAt: row.scanStartedAt,
      })
      continue
    }
    const registration = await deps.store.repositoryByKey(row.repositoryKey)
    const connection = registration === undefined ? undefined : deps.registry.byId(String(registration.connection_id))
    if (registration === undefined || connection === undefined) {
      await failRepository(
        deps,
        row,
        new ScmError('repository_unmapped', `仓库 ${row.repositoryKey} 的归属记录或连接不在当前部署配置里`),
        String(registration?.connection_id ?? 'unknown'),
      )
      continue
    }
    try {
      const scanAt = new Date()
      const sweepStartedAt = row.scanStartedAt ?? scanAt
      const summary = await scanRepository(deps, {
        repositoryKey: row.repositoryKey,
        connection,
        apiPath: String(registration.api_path),
        lastScanAt: row.lastScanAt,
        scanAt: sweepStartedAt,
        page: row.scanCursor,
        budget: tickBudget,
        wallDeadlineMs: startedAt + SCAN_TICK_BUDGET_MS,
      })
      examined += summary.examined
      computed += summary.computed
      discovered += summary.discovered
      if (summary.incomplete) {
        await deps.store.updateScanState({
          repositoryKey: row.repositoryKey,
          state: 'active',
          pendingCount: row.pendingCount,
          oldestPendingAt: row.oldestPendingAt,
          lastScanAt: row.lastScanAt,
          nextScanAt: new Date(Date.now() + SCAN_BACKOFF_MS),
          parkedReason: null,
          scanCursor: row.scanCursor,
          scanStartedAt: row.scanStartedAt,
        })
        operation.event('workitem.backlog', { skipped: summary.skipped })
        continue
      }
      if (summary.truncated) {
        await deps.store.updateScanState({
          repositoryKey: row.repositoryKey,
          state: 'active',
          pendingCount: row.pendingCount,
          oldestPendingAt: row.oldestPendingAt,
          lastScanAt: row.lastScanAt,
          nextScanAt: new Date(Date.now() + SCAN_BACKOFF_MS),
          parkedReason: null,
          scanCursor: summary.nextPage ?? row.scanCursor,
          scanStartedAt: sweepStartedAt,
        })
        operation.event('workitem.backlog', { truncated: true, cursor: summary.nextPage })
        continue
      }
      const pending = (await deps.store.unresolvedEvidenceByRepository({ repositoryKey: row.repositoryKey }))[0]
      const now = new Date()
      if (pending === undefined || pending.pendingCount === 0) {
        await deps.store.updateScanState({
          repositoryKey: row.repositoryKey,
          state: 'quiet',
          pendingCount: 0,
          oldestPendingAt: null,
          lastScanAt: sweepStartedAt,
          nextScanAt: now,
          parkedReason: null,
          scanCursor: null,
          scanStartedAt: null,
        })
        operation.event('workitem.quiet', {})
      } else if (pending.newestPendingAt !== null && pending.newestPendingAt.getTime() < now.getTime() - summary.windowMs) {
        await deps.store.updateScanState({
          repositoryKey: row.repositoryKey,
          state: 'parked',
          pendingCount: pending.pendingCount,
          oldestPendingAt: pending.oldestPendingAt,
          lastScanAt: sweepStartedAt,
          nextScanAt: new Date(now.getTime() + SCAN_PARKED_RECHECK_MS),
          parkedReason: 'horizon_exceeded',
          scanCursor: null,
          scanStartedAt: null,
        })
        operation.event('workitem.parked', { reason: 'horizon_exceeded' })
      } else {
        await deps.store.updateScanState({
          repositoryKey: row.repositoryKey,
          state: 'active',
          pendingCount: pending.pendingCount,
          oldestPendingAt: pending.oldestPendingAt,
          lastScanAt: sweepStartedAt,
          nextScanAt: new Date(now.getTime() + SCAN_BACKOFF_MS),
          parkedReason: null,
          scanCursor: null,
          scanStartedAt: null,
        })
      }
    } catch (error) {
      await failRepository(deps, row, error, String(registration.connection_id))
    }
  }
  const counts = await deps.store.scanStateCounts()
  return {
    outcome: 'ok',
    examined,
    computed,
    discovered,
    active: counts.active,
    quiet: counts.quiet,
    parked: counts.parked,
    blocked: counts.blocked,
  }
}

async function failRepository(
  deps: AttributionScanDeps,
  row: { repositoryKey: string; lastScanAt: Date | null; pendingCount: number; oldestPendingAt: Date | null; scanCursor: string; scanStartedAt: Date | null },
  error: unknown,
  connectionId: string,
): Promise<void> {
  const now = new Date()
  if (error instanceof ScmBudgetExceeded) {
    await deps.store.updateScanState({
      repositoryKey: row.repositoryKey,
      state: 'active',
      pendingCount: row.pendingCount,
      oldestPendingAt: row.oldestPendingAt,
      lastScanAt: row.lastScanAt,
      nextScanAt: new Date(now.getTime() + SCAN_BACKOFF_MS),
      parkedReason: null,
      scanCursor: row.scanCursor,
      scanStartedAt: row.scanStartedAt,
    })
    return
  }
  const reason = error instanceof ScmError ? error.code : 'scm_unavailable'
  const sticky = error instanceof ScmError && STICKY_ERROR_CODES.has(error.code)
  if (sticky) {
    await deps.store.updateScanState({
      repositoryKey: row.repositoryKey,
      state: 'blocked',
      pendingCount: row.pendingCount,
      oldestPendingAt: row.oldestPendingAt,
      lastScanAt: row.lastScanAt,
      nextScanAt: now,
      parkedReason: reason,
      scanCursor: row.scanCursor,
      scanStartedAt: row.scanStartedAt,
    })
  } else {
    await deps.store.updateScanState({
      repositoryKey: row.repositoryKey,
      state: 'active',
      pendingCount: row.pendingCount,
      oldestPendingAt: row.oldestPendingAt,
      lastScanAt: row.lastScanAt,
      nextScanAt: new Date(now.getTime() + SCAN_BACKOFF_MS),
      parkedReason: null,
      scanCursor: row.scanCursor,
      scanStartedAt: row.scanStartedAt,
    })
  }
  await deps.store.recordScmFetch({
    connectionId,
    repositoryKey: row.repositoryKey,
    durationMs: 0,
    requests: 0,
    outcome: 'failed',
    errorCode: reason,
    callerId: SCAN_ACTOR_ID,
    resource: 'scan',
  }).catch((journalError: unknown) => deps.logger.warn('code-attribution.scan.journal-failed', { reason: journalError instanceof Error ? journalError.message : String(journalError) }))
  deps.logger.warn('code-attribution.scan.repository-failed', { repositoryKey: row.repositoryKey, reason, sticky })
}

async function scanRepository(
  deps: AttributionScanDeps,
  input: {
    repositoryKey: string
    connection: ScmConnectionConfig
    apiPath: string
    lastScanAt: Date | null
    scanAt: Date
    page: string
    budget: ScmRequestBudget
    wallDeadlineMs: number
  },
): Promise<{
  examined: number
  computed: number
  discovered: number
  windowMs: number
  incomplete: boolean
  truncated: boolean
  nextPage: string | null
  skipped: Array<{ number: number; reason: string }>
}> {
  const windowDays = input.connection.syncWindowDays > 0 ? input.connection.syncWindowDays : SCAN_DEFAULT_WINDOW_DAYS
  const windowMs = windowDays * 86_400_000
  const now = input.scanAt.getTime()
  const updatedAfter = input.lastScanAt !== null && input.lastScanAt.getTime() > now - windowMs ? input.lastScanAt : new Date(now - windowMs)
  const outcome = await discoverAndJudgeMergedPullRequests(deps, {
    repositoryKey: input.repositoryKey,
    connection: input.connection,
    apiPath: input.apiPath,
    updatedAfter,
    userId: SCAN_ACTOR_ID,
    budget: input.budget,
    wallDeadlineMs: input.wallDeadlineMs,
    page: input.page,
  })
  let examined = outcome.examined
  let computed = outcome.computed
  const discovered = outcome.discovered
  const stale = await deps.store.evidenceStaleMergedPullRequests({ repositoryKey: input.repositoryKey, limit: SCAN_STALE_REJUDGE_LIMIT })
  for (const number of stale) {
    if (input.budget.requests <= 0 || Date.now() > input.wallDeadlineMs) break
    const result = await runAttributionFor(deps, { repositoryKey: input.repositoryKey, number, userId: SCAN_ACTOR_ID, refresh: false })
    input.budget.requests -= result.requests
    examined += 1
    if (result.outcome === 'stored') computed += 1
    if (result.fetchReason === null) await deps.store.clearScanSkip({ repositoryKey: input.repositoryKey, number })
  }
  return {
    examined,
    computed,
    discovered,
    windowMs,
    incomplete: outcome.skipped.length > 0,
    skipped: outcome.skipped,
    truncated: outcome.truncated,
    nextPage: outcome.nextPage,
  }
}
