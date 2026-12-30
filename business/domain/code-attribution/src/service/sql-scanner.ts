// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { DEFAULT_THRESHOLDS, solveFromCalibration, thresholdSetIdFor } from './attribution.js'
import { clock, table, type SqlStoreContext } from '@icode-teams/internal-data-tools/sql'

function uncoveredEvidenceCondition(ctx: SqlStoreContext) {
  const visible = ctx.sql.dialect === 'postgres'
    ? ctx.sql`not (ar.reasons @> '["not_merged"]'::jsonb)
          and ar.evidence_identities @> to_jsonb(e.repository_identity::text)
          and pg_visible_in_snapshot((e.xmin::text)::xid8, ar.evidence_snapshot::pg_snapshot)`
    : ctx.sql.dialect === 'mysql'
      ? ctx.sql`not json_contains(ar.reasons, json_quote('not_merged'))
          and json_contains(ar.evidence_identities, json_quote(e.repository_identity))
          and e.evidence_generation <= cast(ar.evidence_snapshot as unsigned)`
      : ctx.sql`not exists (select 1 from json_each(ar.reasons) where value = 'not_merged')
          and exists (select 1 from json_each(ar.evidence_identities) where value = e.repository_identity)
          and e.evidence_generation <= cast(ar.evidence_snapshot as integer)`
  return ctx.sql`and not exists (
    select 1 from ${table(ctx.sql, 'pull_request_commits')} pc
    join ${table(ctx.sql, 'pull_requests')} p on p.tenant = pc.tenant and p.repository_key = pc.repository_key and p.number = pc.number
    where pc.tenant = e.tenant and pc.repository_key = r.repository_key and pc.commit_sha = e.commit_sha
      and p.merged_at is not null
      and exists (select 1 from ${table(ctx.sql, 'attribution_runs')} ar
        where ar.tenant = pc.tenant and ar.repository_key = pc.repository_key and ar.number = pc.number
          and ar.source = 'commit'
          and ar.line_completeness = 'complete'
          and ar.evidence_snapshot is not null
          and ${visible})
  )`
}

export async function unresolvedEvidenceByRepository(
  ctx: SqlStoreContext,
  input: { repositoryKey?: string } = {},
): Promise<Array<{ repositoryKey: string; pendingCount: number; oldestPendingAt: Date | null; newestPendingAt: Date | null }>> {
  const rows = await ctx.sql<Array<{ repository_key: string; pending_count: number; oldest_pending_at: Date | null; newest_pending_at: Date | null }>>`
    select r.repository_key, count(*) as pending_count, min(e.observed_at) as oldest_pending_at, max(e.observed_at) as newest_pending_at
    from ${table(ctx.sql, 'adoption_evidence')} e
    join ${table(ctx.sql, 'repository_registry')} r on r.tenant = e.tenant and r.local_identity = e.repository_identity
    where e.tenant = ${ctx.tenant} and r.repository_key <> ''
      ${input.repositoryKey === undefined ? ctx.sql`` : ctx.sql`and r.repository_key = ${input.repositoryKey}`}
      ${uncoveredEvidenceCondition(ctx)}
    group by r.repository_key`
  return rows.map(row => ({
    repositoryKey: row.repository_key,
    pendingCount: Number(row.pending_count),
    oldestPendingAt: row.oldest_pending_at,
    newestPendingAt: row.newest_pending_at,
  }))
}

export async function reconcileScanStates(ctx: SqlStoreContext): Promise<number> {
  const states = table(ctx.sql, 'attribution_scan_state')
  const unresolved = ctx.sql`
    select r.repository_key, count(*) as pending_count, min(e.observed_at) as oldest_pending_at
    from ${table(ctx.sql, 'adoption_evidence')} e
    join ${table(ctx.sql, 'repository_registry')} r on r.tenant = e.tenant and r.local_identity = e.repository_identity
    where e.tenant = ${ctx.tenant} and r.repository_key <> ''
      ${uncoveredEvidenceCondition(ctx)}
    group by r.repository_key`
  if (ctx.sql.dialect === 'mysql') {
    return ctx.sql.begin(async tx => {
      await tx`insert into ${table(tx, 'attribution_scan_state')} (tenant, repository_key, state)
        select ${ctx.tenant}, pending.repository_key, 'quiet' from (${unresolved}) pending
        on duplicate key update state = ${table(tx, 'attribution_scan_state')}.state`
      const changed = await tx`update ${table(tx, 'attribution_scan_state')} s
        join (${unresolved}) pending on pending.repository_key = s.repository_key
        set s.state = 'active', s.pending_count = pending.pending_count, s.oldest_pending_at = pending.oldest_pending_at,
            s.next_scan_at = now(6), s.parked_reason = null, s.updated_at = now(6)
        where s.tenant = ${ctx.tenant} and s.state <> 'active' and (s.state <> 'parked' or s.next_scan_at <= now(6))`
      return changed.count
    })
  }
  const rows = await ctx.sql<Array<{ repository_key: string }>>`
    with unresolved as (${unresolved})
    insert into ${states} (tenant, repository_key, state, pending_count, oldest_pending_at, next_scan_at, updated_at)
    select ${ctx.tenant}, unresolved.repository_key, 'active', unresolved.pending_count, unresolved.oldest_pending_at, ${clock(ctx.sql)}, ${clock(ctx.sql)}
    from unresolved where true
    on conflict (tenant, repository_key) do update set
      state = 'active', pending_count = excluded.pending_count, oldest_pending_at = excluded.oldest_pending_at,
      next_scan_at = ${clock(ctx.sql)}, parked_reason = null, updated_at = ${clock(ctx.sql)}
    where ${states}.state <> 'active'
      and (${states}.state <> 'parked' or ${states}.next_scan_at <= ${clock(ctx.sql)})
    returning repository_key`
  return rows.length
}

export async function evidenceStaleMergedPullRequests(
  ctx: SqlStoreContext,
  input: { repositoryKey: string; limit: number },
): Promise<number[]> {
  const rows = await ctx.sql<Array<{ number: number }>>`
    select distinct p.number
    from ${table(ctx.sql, 'pull_requests')} p
    join ${table(ctx.sql, 'pull_request_commits')} pc on pc.tenant = p.tenant and pc.repository_key = p.repository_key and pc.number = p.number
    join ${table(ctx.sql, 'adoption_evidence')} e on e.tenant = pc.tenant and e.commit_sha = pc.commit_sha
    join ${table(ctx.sql, 'repository_registry')} r on r.tenant = e.tenant and r.local_identity = e.repository_identity
    where p.tenant = ${ctx.tenant} and p.repository_key = ${input.repositoryKey}
      and r.repository_key = ${input.repositoryKey} and p.merged_at is not null
      ${uncoveredEvidenceCondition(ctx)}
    order by p.number
    limit ${input.limit}`
  return rows.map(row => Number(row.number))
}

export async function activateScanState(ctx: SqlStoreContext, repositoryKey: string): Promise<void> {
  const now = clock(ctx.sql)
  await ctx.sql`
    insert into ${table(ctx.sql, 'attribution_scan_state')} (tenant, repository_key, state, next_scan_at, updated_at)
    values (${ctx.tenant}, ${repositoryKey}, 'active', ${now}, ${now})
    ${ctx.sql.dialect === 'mysql' ? ctx.sql`on duplicate key update` : ctx.sql`on conflict (tenant, repository_key) do update set`}
      state = 'active', next_scan_at = ${now}, parked_reason = null, updated_at = ${now}`
}

export async function scanStatesDue(
  ctx: SqlStoreContext,
  limit: number,
): Promise<Array<{ repositoryKey: string; lastScanAt: Date | null; pendingCount: number; oldestPendingAt: Date | null; scanCursor: string; scanStartedAt: Date | null }>> {
  const rows = await ctx.sql<Array<{
    repository_key: string
    last_scan_at: Date | null
    pending_count: number
    oldest_pending_at: Date | null
    scan_cursor: string
    scan_started_at: Date | null
  }>>`
    select repository_key, last_scan_at, pending_count, oldest_pending_at, scan_cursor, scan_started_at
    from ${table(ctx.sql, 'attribution_scan_state')}
    where tenant = ${ctx.tenant} and state = 'active' and next_scan_at <= ${clock(ctx.sql)}
    order by next_scan_at asc limit ${limit}`
  return rows.map(row => ({
    repositoryKey: row.repository_key,
    lastScanAt: row.last_scan_at,
    pendingCount: Number(row.pending_count),
    oldestPendingAt: row.oldest_pending_at,
    scanCursor: row.scan_cursor,
    scanStartedAt: row.scan_started_at,
  }))
}

export async function updateScanState(
  ctx: SqlStoreContext,
  input: {
    repositoryKey: string
    state: 'active' | 'quiet' | 'parked' | 'blocked'
    pendingCount: number
    oldestPendingAt: Date | null
    lastScanAt: Date | null
    nextScanAt: Date
    parkedReason: string | null
    scanCursor: string | null
    scanStartedAt: Date | null
  },
): Promise<void> {
  await ctx.sql`
    update ${table(ctx.sql, 'attribution_scan_state')} set
      state = ${input.state}, pending_count = ${input.pendingCount}, oldest_pending_at = ${input.oldestPendingAt},
      last_scan_at = ${input.lastScanAt}, next_scan_at = ${input.nextScanAt},
      parked_reason = ${input.parkedReason},
      scan_cursor = coalesce(${input.scanCursor}, '1'), scan_started_at = ${input.scanStartedAt},
      updated_at = ${clock(ctx.sql)}
    where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey}`
}

export async function scanSkips(
  ctx: SqlStoreContext,
  input: { repositoryKey: string },
): Promise<Array<{ number: number; reason: string; attempts: number; seenUpdatedAt: Date | null; lastAttemptAt: Date }>> {
  const rows = await ctx.sql<Array<{ number: number; reason: string; attempts: number; seen_updated_at: Date | null; last_attempt_at: Date }>>`
    select number, reason, attempts, seen_updated_at, last_attempt_at from ${table(ctx.sql, 'attribution_scan_skips')}
    where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey}`
  return rows.map(row => ({
    number: Number(row.number),
    reason: row.reason,
    attempts: Number(row.attempts),
    seenUpdatedAt: row.seen_updated_at,
    lastAttemptAt: row.last_attempt_at,
  }))
}

export async function recordScanSkip(
  ctx: SqlStoreContext,
  input: { repositoryKey: string; number: number; reason: string; seenUpdatedAt: Date | null },
): Promise<{ attempts: number }> {
  const skips = table(ctx.sql, 'attribution_scan_skips')
  if (ctx.sql.dialect === 'mysql') {
    return ctx.sql.begin(async tx => {
      await tx`insert into ${table(tx, 'attribution_scan_skips')} (tenant, repository_key, number, reason, seen_updated_at)
        values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.reason}, ${input.seenUpdatedAt})
        as incoming on duplicate key update reason = incoming.reason,
          attempts = if(${table(tx, 'attribution_scan_skips')}.seen_updated_at <=> incoming.seen_updated_at, ${table(tx, 'attribution_scan_skips')}.attempts + 1, 1),
          seen_updated_at = incoming.seen_updated_at, last_attempt_at = now(6)`
      const [row] = await tx<Array<{ attempts: number }>>`select attempts from ${table(tx, 'attribution_scan_skips')}
        where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}`
      return { attempts: Number(row!.attempts) }
    })
  }
  const rows = await ctx.sql<Array<{ attempts: number }>>`
    insert into ${skips} (tenant, repository_key, number, reason, seen_updated_at)
    values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.reason}, ${input.seenUpdatedAt})
    on conflict (tenant, repository_key, number) do update set
      reason = excluded.reason,
      attempts = case when ${skips}.seen_updated_at is distinct from excluded.seen_updated_at
        then 1 else ${skips}.attempts + 1 end,
      seen_updated_at = excluded.seen_updated_at,
      last_attempt_at = ${clock(ctx.sql)}
    returning attempts`
  return { attempts: Number(rows[0]?.attempts ?? 1) }
}

export async function clearScanSkip(ctx: SqlStoreContext, input: { repositoryKey: string; number: number }): Promise<void> {
  await ctx.sql`
    delete from ${table(ctx.sql, 'attribution_scan_skips')}
    where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}`
}

export async function scanStateCounts(ctx: SqlStoreContext): Promise<{ active: number; quiet: number; parked: number; blocked: number }> {
  const rows = await ctx.sql<Array<{ state: string; count: number }>>`
    select state, count(*) as count from ${table(ctx.sql, 'attribution_scan_state')}
    where tenant = ${ctx.tenant} group by state`
  const counts = { active: 0, quiet: 0, parked: 0, blocked: 0 }
  for (const row of rows) {
    if (row.state === 'active' || row.state === 'quiet' || row.state === 'parked' || row.state === 'blocked') {
      counts[row.state] = Number(row.count)
    }
  }
  return counts
}

export async function acquireMaintenanceLease(ctx: SqlStoreContext, input: { component: string; holder: string; ttlMs: number }): Promise<boolean> {
  const leases = table(ctx.sql, 'maintenance_lease')
  if (ctx.sql.dialect === 'mysql') {
    return ctx.sql.begin(async tx => {
      await tx`insert into ${table(tx, 'maintenance_lease')} (component) values (${input.component})
        on duplicate key update component = component`
      const updated = await tx`update ${table(tx, 'maintenance_lease')} set holder = ${input.holder}, acquired_at = now(6),
          expires_at = timestampadd(microsecond, ${input.ttlMs * 1000}, now(6))
        where component = ${input.component} and (holder is null or expires_at is null or expires_at < now(6))`
      return updated.count === 1
    })
  }
  const expires = ctx.sql.dialect === 'sqlite'
    ? ctx.sql`strftime('%Y-%m-%dT%H:%M:%f000Z', ${clock(ctx.sql)}, ${input.ttlMs / 1000 + ' seconds'})`
    : ctx.sql`${clock(ctx.sql)} + ${Math.round(input.ttlMs / 1000)} * interval '1 second'`
  const rows = await ctx.sql<Array<{ holder: string }>>`
    insert into ${leases} (component, holder, acquired_at, expires_at)
    values (${input.component}, ${input.holder}, ${clock(ctx.sql)}, ${expires})
    on conflict (component) do update set
      holder = ${input.holder}, acquired_at = ${clock(ctx.sql)}, expires_at = ${expires}
    where ${leases}.holder is null or ${leases}.expires_at is null or ${leases}.expires_at < ${clock(ctx.sql)}
    returning holder`
  return rows.length > 0
}

export async function releaseMaintenanceLease(ctx: SqlStoreContext, input: { component: string; holder: string }): Promise<void> {
  await ctx.connectionSql`
    update ${table(ctx.connectionSql, 'maintenance_lease')} set holder = null, acquired_at = null, expires_at = null
    where component = ${input.component} and holder = ${input.holder}`
}

export async function calibrationSamples(
  ctx: SqlStoreContext,
  input: { userId: string; repositoryKeys?: string[]; limit: number; offset: number },
): Promise<Array<Record<string, unknown>>> {
  if (input.repositoryKeys !== undefined && input.repositoryKeys.length === 0) return []
  const repoFilter = input.repositoryKeys !== undefined
    ? ctx.sql`and c.repository_key in ${ctx.sql(input.repositoryKeys)}`
    : ctx.sql`and c.repository_key in (select repository_key from ${table(ctx.sql, 'repository_registry')} where tenant = ${ctx.tenant} and user_id = ${input.userId})`
  const hasCommitFindings = ctx.sql`and exists (
    select 1 from ${table(ctx.sql, 'attribution_findings')} f2
    where f2.tenant = c.tenant and f2.repository_key = c.repository_key and f2.number = c.number
      and f2.superseded_at is null and f2.source = 'commit'
  )`
  if (ctx.sql.dialect !== 'postgres') {
    const claims = ctx.sql.dialect === 'mysql'
      ? ctx.sql`coalesce(json_arrayagg(json_object('sessionId', f.session_id, 'path', f.path, 'ranges', f.ranges)), json_array())`
      : ctx.sql`json_group_array(json_object('sessionId', f.session_id, 'path', f.path, 'ranges', json(f.ranges)))`
    return ctx.sql<Array<Record<string, unknown>>>`
      select c.repository_key, c.number, p.head_sha, p.changes_digest, c.verdict, c.coverage_state,
        (select ${claims} from ${table(ctx.sql, 'attribution_findings')} f
          where f.tenant = c.tenant and f.repository_key = c.repository_key and f.number = c.number
            and f.superseded_at is null and f.source = 'commit') as claims
      from ${table(ctx.sql, 'attribution_current')} c
      join ${table(ctx.sql, 'pull_requests')} p on p.tenant = c.tenant and p.repository_key = c.repository_key and p.number = c.number
      where c.tenant = ${ctx.tenant}
        ${repoFilter}
        ${hasCommitFindings}
      order by c.updated_at desc limit ${input.limit} offset ${input.offset}`
  }
  return await ctx.sql<Array<Record<string, unknown>>>`
    select c.repository_key, c.number, p.head_sha, p.changes_digest, c.verdict, c.coverage_state,
           coalesce(json_agg(json_build_object('sessionId', f.session_id, 'path', f.path, 'ranges', f.ranges))
                    filter (where f.session_id is not null), '[]'::json) as claims
    from ${table(ctx.sql, 'attribution_current')} c
    join ${table(ctx.sql, 'pull_requests')} p on p.tenant = c.tenant and p.repository_key = c.repository_key and p.number = c.number
    left join ${table(ctx.sql, 'attribution_findings')} f on f.tenant = c.tenant and f.repository_key = c.repository_key
      and f.number = c.number and f.superseded_at is null and f.source = 'commit'
    where c.tenant = ${ctx.tenant}
      ${repoFilter}
      ${hasCommitFindings}
    group by c.repository_key, c.number, p.head_sha, p.changes_digest, c.verdict, c.coverage_state, c.updated_at
    order by c.updated_at desc limit ${input.limit} offset ${input.offset}`
}

export async function accumulateCalibration(
  ctx: SqlStoreContext,
  input: {
    calibrationId: string
    algorithmVersion: number
    contributor: string
    grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
    samples: { mrs: number; sessions: number; blocks: number; positives: number; negatives: number }
  },
): Promise<{ accumulated: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>; state: string; contributors: number }> {
  return await ctx.sql.begin(async transaction => {
    if (transaction.dialect === 'mysql') {
      await transaction`insert into ${table(transaction, 'similarity_calibration')} (tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state)
        values (${ctx.tenant}, ${input.calibrationId}, ${input.algorithmVersion}, '[]', '{}', '[]', 'collecting')
        on duplicate key update state = state`
    }
    const rows = await transaction<Array<{
      threshold_grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
      samples: Record<string, number>
      contributors: string[]
      state: string
    }>>`
      select threshold_grid, samples, contributors, state from ${table(transaction, 'similarity_calibration')}
      where tenant = ${ctx.tenant} and calibration_id = ${input.calibrationId} ${transaction.dialect === 'sqlite' ? transaction`` : transaction`for update`}`
    const existing = rows[0]
    const contributors = new Set(existing?.contributors ?? [])
    const alreadyCounted = contributors.has(input.contributor)
    contributors.add(input.contributor)
    const merged = new Map<number, { coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>()
    for (const entry of existing?.threshold_grid ?? []) merged.set(entry.coverageAccept, { ...entry })
    if (!alreadyCounted) {
      for (const entry of input.grid) {
        const current = merged.get(entry.coverageAccept) ?? { coverageAccept: entry.coverageAccept, tp: 0, fp: 0, fn: 0, tn: 0 }
        current.tp += entry.tp
        current.fp += entry.fp
        current.fn += entry.fn
        current.tn += entry.tn
        merged.set(entry.coverageAccept, current)
      }
    }
    const grid = [...merged.values()].sort((left, right) => left.coverageAccept - right.coverageAccept)
    const samples = { ...(existing?.samples ?? {}) } as Record<string, number>
    if (!alreadyCounted) {
      for (const [key, value] of Object.entries(input.samples)) samples[key] = (samples[key] ?? 0) + value
    }
    const positives = samples.positives ?? 0
    const negatives = samples.negatives ?? 0
    const solution = positives >= 200 && negatives >= 2_000 ? solveFromCalibration(grid) : undefined
    const state = solution ? 'calibrated' : positives >= 200 && negatives >= 2_000 ? 'no_solution' : 'collecting'
    const thresholdSetId = solution
      ? thresholdSetIdFor(input.algorithmVersion, input.calibrationId, { ...DEFAULT_THRESHOLDS, coverageAccept: solution.coverageAccept })
      : null
    if (transaction.dialect === 'mysql') {
      await transaction`update ${table(transaction, 'similarity_calibration')} set threshold_grid = ${transaction.json(grid as never)},
        samples = ${transaction.json(samples as never)}, contributors = ${transaction.json([...contributors] as never)},
        state = ${state}, threshold_set_id = ${thresholdSetId}, updated_at = now(6)
        where tenant = ${ctx.tenant} and calibration_id = ${input.calibrationId}`
    } else {
      await transaction`
        insert into ${table(transaction, 'similarity_calibration')} (tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at)
        values (${ctx.tenant}, ${input.calibrationId}, ${input.algorithmVersion}, ${transaction.json(grid as never)},
          ${transaction.json(samples as never)}, ${transaction.json([...contributors] as never)}, ${state}, ${thresholdSetId}, ${clock(transaction)})
        on conflict (tenant, calibration_id) do update set threshold_grid = excluded.threshold_grid, samples = excluded.samples,
          contributors = excluded.contributors, state = excluded.state, threshold_set_id = excluded.threshold_set_id, updated_at = excluded.updated_at`
    }
    return { accumulated: grid, state, contributors: contributors.size }
  }) as { accumulated: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>; state: string; contributors: number }
}

export async function calibration(
  ctx: SqlStoreContext,
  calibrationId: string,
): Promise<{
  state: string
  thresholdSetId: string | null
  grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
  samples: Record<string, number>
  contributors: string[]
} | undefined> {
  const rows = await ctx.sql<Array<{
    state: string
    threshold_set_id: string | null
    threshold_grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
    samples: Record<string, number>
    contributors: string[]
  }>>`
    select state, threshold_set_id, threshold_grid, samples, contributors from ${table(ctx.sql, 'similarity_calibration')}
    where tenant = ${ctx.tenant} and calibration_id = ${calibrationId}`
  const row = rows[0]
  return row === undefined
    ? undefined
    : {
      state: row.state,
      thresholdSetId: row.threshold_set_id,
      grid: row.threshold_grid ?? [],
      samples: row.samples ?? {},
      contributors: row.contributors ?? [],
    }
}
