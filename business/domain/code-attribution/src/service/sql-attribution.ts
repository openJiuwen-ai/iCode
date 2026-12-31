// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Sql, TransactionSql } from './sql-client.js'
import { SCIMILARITY_ALGORITHM_VERSION } from './attribution.js'
import { asDate, asInt, asText, clock, table, sha256Of, type ReceiptOutcome, type SqlStoreContext } from '@icode-teams/internal-data-tools/sql'
import { assertLocalIdentityOwner } from './sql-ingest.js'

function updateColumns(sql: Sql | TransactionSql, keys: string, columns: string[], guardObservation = false) {
  if (sql.dialect === 'mysql') {
    const assignments = columns.map(column => guardObservation
      ? `${column} = if(${sql.table('commit_bindings')}.observed_at <= incoming.observed_at, incoming.${column}, ${sql.table('commit_bindings')}.${column})`
      : `${column} = incoming.${column}`)
    return sql.unsafe(`as incoming on duplicate key update ${assignments.join(', ')}`)
  }
  const assignments = columns.map(column => `${column} = excluded.${column}`)
  return sql.unsafe(`on conflict (${keys}) do update set ${assignments.join(', ')}${guardObservation ? ` where ${sql.table('commit_bindings')}.observed_at <= excluded.observed_at` : ''}`)
}

async function lockPull(tx: TransactionSql, tenant: string, key: string, number: number) {
  if (tx.dialect === 'mysql') {
    await tx`select number from ${table(tx, 'pull_requests')} where tenant = ${tenant} and repository_key = ${key} and number = ${number} for update`
  }
}

function participantMatch(sql: Sql | TransactionSql, userId: string) {
  if (sql.dialect === 'postgres') return sql`${userId} = any(p.participant_ids)`
  if (sql.dialect === 'mysql') return sql`json_contains(p.participant_ids, json_quote(${userId}))`
  return sql`(p.participant_ids is not null and exists (select 1 from json_each(p.participant_ids) where value = ${userId}))`
}

function pullRequestAuthorizedCondition(
  ctx: SqlStoreContext,
  userId: string,
  authorizedRepositoryKeys: string[],
  ownedSessionIds: string[],
) {
  const { sql } = ctx
  return sql`and (
    p.author_external_id = ${userId}
    or ${participantMatch(sql, userId)}
    ${authorizedRepositoryKeys.length > 0 ? sql`or c.repository_key in ${sql(authorizedRepositoryKeys)}` : sql``}
    or exists (
      select 1 from ${table(sql, 'attribution_runs')} ar
      where ar.tenant = c.tenant and ar.repository_key = c.repository_key and ar.number = c.number
        and ar.source = 'local_session' and ar.declared_by_user_id = ${userId}
    )
    ${ownedSessionIds.length > 0 ? sql`or exists (
      select 1 from ${table(sql, 'attribution_findings')} af
      where af.tenant = c.tenant and af.repository_key = c.repository_key and af.number = c.number
        and af.superseded_at is null and af.session_id in ${sql(ownedSessionIds)}
    )` : sql``}
  )`
}

export async function putRepository(
  ctx: SqlStoreContext,
  input: {
    localIdentity: string
    userId: string
    repositoryKey: string
    provider: string
    connectionId: string
    host: string
    apiPath: string
    resolution: string
    observedAt: string
  },
): Promise<ReceiptOutcome> {
  return await ctx.receipt(
    'repository',
    input.localIdentity,
    sha256Of(`${input.repositoryKey}:${input.resolution}`),
    async transaction => {
      await transaction`
        insert into ${table(transaction, 'repository_registry')} (tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, observed_at)
        values (${ctx.tenant}, ${input.localIdentity}, ${input.repositoryKey}, ${input.provider}, ${input.connectionId},
          ${input.host}, ${input.apiPath}, ${input.resolution}, ${input.userId}, ${asDate(input.observedAt) ?? new Date()})
        ${transaction.dialect === 'mysql'
          ? transaction`as incoming on duplicate key update repository_key = incoming.repository_key, provider = incoming.provider,
            connection_id = incoming.connection_id, host = incoming.host, api_path = incoming.api_path, resolution = incoming.resolution,
            user_id = incoming.user_id, last_seen_at = now(6), observed_at = incoming.observed_at`
          : transaction`on conflict (tenant, local_identity) do update set
            repository_key = excluded.repository_key, provider = excluded.provider, connection_id = excluded.connection_id,
            host = excluded.host, api_path = excluded.api_path, resolution = excluded.resolution, user_id = excluded.user_id,
            last_seen_at = ${clock(transaction)}, observed_at = excluded.observed_at`}`
    },
    async transaction => {
      await assertLocalIdentityOwner(transaction, ctx.tenant, input.localIdentity, input.userId)
    },
  )
}

export async function putCommit(
  ctx: SqlStoreContext,
  input: {
    repositoryIdentity: string
    userId: string
    commit: { sha: string; parentSha?: string; treeSha: string }
    author: { name: string; email: string; at: string }
    committer: { name: string; email: string; at: string }
    observation: { outcome: string; candidatesChecked: number; changedPaths: number; reason?: string }
    evidenceOrigin: 'live' | 'backfill'
    timeBasis: 'reflog' | 'committer'
    observedAt: string
  },
): Promise<ReceiptOutcome> {
  const key = `${input.repositoryIdentity}:${input.commit.sha}`
  const sha = sha256Of([
    input.commit.treeSha, input.observation.outcome, input.observedAt, input.evidenceOrigin, input.timeBasis,
    String(input.observation.candidatesChecked), String(input.observation.changedPaths), input.observation.reason ?? '',
  ].join(':'))
  return await ctx.sql.begin(async transaction => {
    await assertLocalIdentityOwner(transaction, ctx.tenant, input.repositoryIdentity, input.userId)
    const existing = await transaction<Array<{ sha256: string }>>`
      select sha256 from ${table(transaction, 'ingest_receipts')}
      where tenant = ${ctx.tenant} and channel = 'commit' and idempotency_key = ${key}`
    if (existing.length) {
      if (existing[0].sha256 === sha) return 'duplicate' as ReceiptOutcome
      await transaction`
        update ${table(transaction, 'ingest_receipts')} set sha256 = ${sha}
        where tenant = ${ctx.tenant} and channel = 'commit' and idempotency_key = ${key}`
    } else {
      await transaction`
        insert into ${table(transaction, 'ingest_receipts')} (tenant, channel, idempotency_key, sha256, state)
        values (${ctx.tenant}, 'commit', ${key}, ${sha}, 'stored')`
    }
    await transaction`
      insert into ${table(transaction, 'commit_bindings')} (tenant, repository_identity, commit_sha, parent_sha, tree_sha, user_id, observed_at,
        author_name, author_email, authored_at, committer_name, committer_email, committed_at,
        observation_outcome, candidates_checked, changed_paths, evidence_origin, time_basis)
      values (${ctx.tenant}, ${input.repositoryIdentity}, ${input.commit.sha}, ${input.commit.parentSha ?? null}, ${input.commit.treeSha},
        ${input.userId}, ${asDate(input.observedAt) ?? new Date()}, ${input.author.name}, ${input.author.email}, ${asDate(input.author.at)},
        ${input.committer.name}, ${input.committer.email}, ${asDate(input.committer.at)},
        ${input.observation.outcome}, ${input.observation.candidatesChecked}, ${input.observation.changedPaths},
        ${input.evidenceOrigin}, ${input.timeBasis})
      ${updateColumns(transaction, 'tenant, repository_identity, commit_sha', [
        'parent_sha', 'tree_sha', 'user_id', 'author_name', 'author_email', 'authored_at',
        'committer_name', 'committer_email', 'committed_at', 'observation_outcome', 'candidates_checked',
        'changed_paths', 'evidence_origin', 'time_basis', 'observed_at',
      ], true)}`
    return 'new' as ReceiptOutcome
  }) as ReceiptOutcome
}

export async function listAdoptions(
  ctx: SqlStoreContext,
  input: { userId: string; limit: number; offset: number; repositoryIdentity?: string; commitSha?: string; sessionId?: string },
): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select repository_identity, commit_sha, path, session_id, turn_id, operation, match_kind, evidence_quality,
           adopted_lines, diff_added_lines, adopted_ranges, observed_at
    from ${table(ctx.sql, 'adoption_evidence')}
    where tenant = ${ctx.tenant}
      and user_id = ${input.userId}
      ${input.repositoryIdentity === undefined ? ctx.sql`` : ctx.sql`and repository_identity = ${input.repositoryIdentity}`}
      ${input.commitSha === undefined ? ctx.sql`` : ctx.sql`and commit_sha = ${input.commitSha}`}
      ${input.sessionId === undefined ? ctx.sql`` : ctx.sql`and session_id = ${input.sessionId}`}
    order by observed_at desc limit ${input.limit} offset ${input.offset}`
}

export async function callerLocalIdentities(ctx: SqlStoreContext, repositoryKey: string, userId: string): Promise<string[]> {
  const rows = await ctx.sql<Array<{ local_identity: string }>>`
    select local_identity from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and user_id = ${userId}
    order by last_seen_at desc limit 16`
  return rows.map(row => row.local_identity)
}

export async function allCallerRepositoryRegistrations(
  ctx: SqlStoreContext,
  userId: string,
): Promise<Array<{ repositoryKey: string; localIdentity: string }>> {
  const rows = await ctx.sql<Array<{ repository_key: string; local_identity: string }>>`
    select repository_key, local_identity from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and user_id = ${userId} and repository_key <> ''
    order by last_seen_at desc limit 256`
  return rows.map(row => ({ repositoryKey: row.repository_key, localIdentity: row.local_identity }))
}

export async function userEvidenceRepositoryKeys(ctx: SqlStoreContext, userId: string): Promise<string[]> {
  const rows = await ctx.sql<Array<{ repository_key: string }>>`
    select distinct r.repository_key
    from ${table(ctx.sql, 'repository_registry')} r
    where r.tenant = ${ctx.tenant} and r.repository_key <> ''
      and (
        exists (
          select 1 from ${table(ctx.sql, 'adoption_evidence')} e
          where e.tenant = r.tenant and e.repository_identity = r.local_identity and e.user_id = ${userId}
        )
        or exists (
          select 1 from ${table(ctx.sql, 'commit_bindings')} cb
          where cb.tenant = r.tenant and cb.repository_identity = r.local_identity and cb.user_id = ${userId}
        )
      )`
  return rows.map(row => row.repository_key)
}

export async function hasUserAdoptionForCommits(
  ctx: SqlStoreContext,
  repositoryIdentities: string[],
  commitShas: string[],
  userId: string,
): Promise<boolean> {
  if (!repositoryIdentities.length || !commitShas.length) return false
  const rows = await ctx.sql<Array<{ present: number }>>`
    select 1 as present from ${table(ctx.sql, 'adoption_evidence')}
    where tenant = ${ctx.tenant}
      and repository_identity in ${ctx.sql(repositoryIdentities)}
      and commit_sha in ${ctx.sql(commitShas)}
      and user_id = ${userId}
    limit 1`
  return rows.length > 0
}

export async function hasUserCommitBindingForCommits(
  ctx: SqlStoreContext,
  repositoryIdentities: string[],
  commitShas: string[],
  userId: string,
): Promise<boolean> {
  if (!repositoryIdentities.length || !commitShas.length) return false
  const rows = await ctx.sql<Array<{ present: number }>>`
    select 1 as present from ${table(ctx.sql, 'commit_bindings')}
    where tenant = ${ctx.tenant}
      and repository_identity in ${ctx.sql(repositoryIdentities)}
      and commit_sha in ${ctx.sql(commitShas)}
      and user_id = ${userId}
    limit 1`
  return rows.length > 0
}

export async function hasUserLocalSessionRun(
  ctx: SqlStoreContext,
  repositoryKey: string,
  number: number,
  userId: string,
): Promise<boolean> {
  const rows = await ctx.sql<Array<{ present: number }>>`
    select 1 as present from ${table(ctx.sql, 'attribution_runs')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}
      and source = 'local_session' and declared_by_user_id = ${userId}
    limit 1`
  return rows.length > 0
}

export async function hasActiveCommitFinding(
  ctx: SqlStoreContext,
  repositoryKey: string,
  number: number,
): Promise<boolean> {
  const rows = await ctx.sql<Array<{ present: number }>>`
    select 1 as present from ${table(ctx.sql, 'attribution_findings')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}
      and superseded_at is null and source = 'commit'
    limit 1`
  return rows.length > 0
}

export async function activeFindingSessionIds(
  ctx: SqlStoreContext,
  repositoryKey: string,
  number: number,
): Promise<string[]> {
  const rows = await ctx.sql<Array<{ session_id: string }>>`
    select distinct session_id from ${table(ctx.sql, 'attribution_findings')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}
      and superseded_at is null`
  return rows.map(row => row.session_id)
}

export async function activeFindingSessionIdsInScope(
  ctx: SqlStoreContext,
  filters: { repositoryKey?: string; verdict?: string; source?: string; from?: string; to?: string },
): Promise<string[]> {
  const rows = await ctx.sql<Array<{ session_id: string }>>`
    select distinct f.session_id
    from ${table(ctx.sql, 'attribution_findings')} f
    join ${table(ctx.sql, 'attribution_current')} c
      on c.tenant = f.tenant and c.repository_key = f.repository_key and c.number = f.number
    where f.tenant = ${ctx.tenant} and f.superseded_at is null
      ${filters.repositoryKey === undefined ? ctx.sql`` : ctx.sql`and c.repository_key = ${filters.repositoryKey}`}
      ${filters.verdict === undefined ? ctx.sql`` : ctx.sql`and c.verdict = ${filters.verdict}`}
      ${filters.source === undefined ? ctx.sql`` : ctx.sql`and c.source_of_truth = ${filters.source}`}
      ${filters.from === undefined ? ctx.sql`` : ctx.sql`and c.updated_at >= ${new Date(filters.from)}`}
      ${filters.to === undefined ? ctx.sql`` : ctx.sql`and c.updated_at <= ${new Date(filters.to)}`}
    limit 5000`
  return rows.map(row => row.session_id)
}

export async function adoptionUserIdsBySessions(
  ctx: SqlStoreContext,
  sessionIds: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(sessionIds)].filter(Boolean)
  if (!unique.length) return new Map()
  const rows = await ctx.sql<Array<{ session_id: string; user_id: string }>>`
    select session_id, user_id from ${table(ctx.sql, 'adoption_evidence')}
    where tenant = ${ctx.tenant} and session_id in ${ctx.sql(unique)} and user_id <> 'unknown'
    order by observed_at desc`
  const bySession = new Map<string, string>()
  for (const row of rows) {
    if (!bySession.has(row.session_id)) bySession.set(row.session_id, row.user_id)
  }
  return bySession
}

export async function repositoryLocalIdentities(ctx: SqlStoreContext, repositoryKey: string): Promise<string[]> {
  const rows = await ctx.sql<Array<{ local_identity: string }>>`
    select local_identity from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey}`
  return rows.map(row => row.local_identity)
}

export async function updateFileHeadBlob(ctx: SqlStoreContext, repositoryKey: string, number: number, path: string, headBlobSha: string): Promise<void> {
  await ctx.sql`
    update ${table(ctx.sql, 'pull_request_files')} set head_blob_sha = ${headBlobSha}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number} and path = ${path}`
}

export async function repositoryByKey(ctx: SqlStoreContext, repositoryKey: string): Promise<Record<string, unknown> | undefined> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select repository_key, provider, connection_id, host, api_path from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} limit 1`
  return rows[0]
}

export async function adoptionClaims(ctx: SqlStoreContext, repositoryIdentities: string[], commitShas: string[]): Promise<Array<Record<string, unknown>>> {
  if (!repositoryIdentities.length || !commitShas.length) return []
  return await ctx.sql<Array<Record<string, unknown>>>`
    select repository_identity, commit_sha, path, session_id, turn_id, operation, match_kind, evidence_quality,
           adopted_lines, diff_added_lines, adopted_ranges, staged_blob_sha, user_id
    from ${table(ctx.sql, 'adoption_evidence')}
    where tenant = ${ctx.tenant}
      and repository_identity in ${ctx.sql(repositoryIdentities)}
      and commit_sha in ${ctx.sql(commitShas)}`
}

export async function commitObservations(ctx: SqlStoreContext, repositoryIdentities: string[], commitShas: string[]): Promise<Array<Record<string, unknown>>> {
  if (!repositoryIdentities.length || !commitShas.length) return []
  return await ctx.sql<Array<Record<string, unknown>>>`
    select commit_sha, observation_outcome from ${table(ctx.sql, 'commit_bindings')}
    where tenant = ${ctx.tenant}
      and repository_identity in ${ctx.sql(repositoryIdentities)}
      and commit_sha in ${ctx.sql(commitShas)}`
}

export async function currentEvidenceSnapshot(ctx: SqlStoreContext): Promise<{ at: Date; snapshot: string }> {
  if (ctx.sql.dialect !== 'postgres') {
    const [row] = await ctx.sql<Array<{ snapshot_at: Date; generation: number | string }>>`
      select ${clock(ctx.sql)} as snapshot_at, coalesce((select generation from ${table(ctx.sql, 'analytics_evidence_clock')}
        where tenant = ${ctx.tenant}), 0) as generation`
    return { at: new Date(row!.snapshot_at), snapshot: String(row!.generation) }
  }
  const rows = await ctx.sql<Array<{ at: Date; snapshot: string }>>`select ${clock(ctx.sql)} as at, pg_current_snapshot()::text as snapshot`
  const row = rows[0]!
  return { at: row.at, snapshot: row.snapshot }
}

export async function upsertPullRequest(
  ctx: SqlStoreContext,
  input: {
    repositoryKey: string
    pull: Record<string, unknown>
    changesDigest: string | null
    diffCompleteness: string
    diffState: string
    diffObjectRef: string | null
    diffSha256: string | null
    diffSize: number | null
    fetchState: string
    fetchError: string | null
  },
): Promise<void> {
  const pull = input.pull
  await ctx.sql`
    insert into ${table(ctx.sql, 'pull_requests')} (tenant, repository_key, number, kind, external_id, title, state, author_external_id,
      participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at,
      closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest,
      diff_completeness, diff_state, diff_object_ref, diff_sha256, diff_size, fetched_at, fetch_state, fetch_error)
    values (${ctx.tenant}, ${input.repositoryKey}, ${input.pull.number as number}, ${asText(pull.kind) ?? 'pull_request'},
      ${asText(pull.externalId)}, ${asText(pull.title)}, ${asText(pull.state)}, ${asText(pull.authorExternalId)},
      ${ctx.sql.array(Array.isArray(pull.participantIds) ? pull.participantIds as string[] : [])},
      ${asText(pull.baseRef)}, ${asText(pull.baseSha)}, ${asText(pull.headRef)}, ${asText(pull.headSha)},
      ${asText(pull.mergeCommitSha)}, ${asDate(pull.createdAt)}, ${asDate(pull.updatedAt)}, ${asDate(pull.mergedAt)},
      ${asDate(pull.closedAt)}, ${asText(pull.webUrl)}, ${asInt(pull.changedFiles)}, ${asInt(pull.additions)},
      ${asInt(pull.deletions)}, ${asInt(pull.binaryFiles)}, ${asInt(pull.excludedFiles)}, ${input.changesDigest},
      ${input.diffCompleteness}, ${input.diffState}, ${input.diffObjectRef}, ${input.diffSha256}, ${input.diffSize},
      ${clock(ctx.sql)}, ${input.fetchState}, ${input.fetchError})
    ${updateColumns(ctx.sql, 'tenant, repository_key, number', [
      'kind', 'external_id', 'title', 'state', 'author_external_id',
      'participant_ids', 'base_ref', 'base_sha', 'head_ref', 'head_sha',
      'merge_commit_sha', 'created_at', 'updated_at', 'merged_at', 'closed_at',
      'web_url', 'changed_files', 'additions', 'deletions', 'binary_files',
      'excluded_files', 'changes_digest', 'diff_completeness', 'diff_state', 'diff_object_ref',
      'diff_sha256', 'diff_size', 'fetched_at', 'fetch_state', 'fetch_error',
    ])}`
}

export async function replacePullRequestCommits(
  ctx: SqlStoreContext,
  repositoryKey: string,
  number: number,
  commits: Array<{ sha: string; authoredAt: string | null; committedAt: string | null; authorExternalId: string | null; isMerge: boolean }>,
): Promise<void> {
  await ctx.sql.begin(async transaction => {
    await transaction`delete from ${table(transaction, 'pull_request_commits')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}`
    let ordinal = 0
    for (const commit of commits) {
      await transaction`
        insert into ${table(transaction, 'pull_request_commits')} (tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge)
        values (${ctx.tenant}, ${repositoryKey}, ${number}, ${ordinal}, ${commit.sha}, ${asDate(commit.authoredAt)}, ${asDate(commit.committedAt)}, ${commit.authorExternalId}, ${commit.isMerge})
        ${updateColumns(transaction, 'tenant, repository_key, number, ordinal', [
          'commit_sha', 'authored_at', 'committed_at', 'author_external_id', 'is_merge',
        ])}`
      ordinal += 1
    }
  })
}

export async function replacePullRequestFiles(
  ctx: SqlStoreContext,
  repositoryKey: string,
  number: number,
  files: Array<{
    path: string
    oldPath: string | null
    changeKind: string
    additions: number
    deletions: number
    headBlobSha: string | null
    addedRanges: Array<[number, number]>
    binary: boolean
    tooLarge: boolean
    collapsed: boolean
    diffAvailable: boolean
  }>,
): Promise<void> {
  await ctx.sql.begin(async transaction => {
    await transaction`delete from ${table(transaction, 'pull_request_files')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}`
    let ordinal = 0
    for (const file of files) {
      await transaction`
        insert into ${table(transaction, 'pull_request_files')} (tenant, repository_key, number, path, ordinal, old_path, change_kind, additions,
          deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available)
        values (${ctx.tenant}, ${repositoryKey}, ${number}, ${file.path}, ${ordinal}, ${file.oldPath}, ${file.changeKind},
          ${file.additions}, ${file.deletions}, ${file.headBlobSha}, ${transaction.json(file.addedRanges as never)},
          ${file.binary}, ${file.tooLarge}, ${file.collapsed}, ${file.diffAvailable})
        ${updateColumns(transaction, 'tenant, repository_key, number, path', [
          'ordinal', 'old_path', 'change_kind', 'additions', 'deletions',
          'head_blob_sha', 'added_ranges', 'is_binary', 'too_large', 'collapsed',
          'diff_available',
        ])}`
      ordinal += 1
    }
  })
}

export async function getPullRequest(ctx: SqlStoreContext, repositoryKey: string, number: number): Promise<Record<string, unknown> | undefined> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select * from ${table(ctx.sql, 'pull_requests')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}`
  return rows[0]
}

export async function listPullRequestCommits(ctx: SqlStoreContext, repositoryKey: string, number: number): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge
    from ${table(ctx.sql, 'pull_request_commits')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}
    order by ordinal`
}

export async function listPullRequestFiles(ctx: SqlStoreContext, repositoryKey: string, number: number): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available
    from ${table(ctx.sql, 'pull_request_files')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}
    order by ordinal`
}

export async function writeCommitJudgement(
  ctx: SqlStoreContext,
  input: {
    repositoryKey: string
    number: number
    revision: string
    userId: string
    evidenceReadAt: Date
    evidenceSnapshot: string
    evidenceIdentities: string[]
    decision: {
      verdict: string
      totalAddedLines: number
      attributedAddedLines: number
      attributedFiles: number
      totalFiles: number
      binaryFiles: number
      excludedFiles: number
      lineCompleteness: string
      coverageState: string
      actorState: string
      reasons: string[]
      sessions: Array<{ sessionId: string; lines: number; files: number; source: string }>
      scmRequests: number
    }
    findings: Array<{
      sessionId: string
      path: string
      turnId: string | null
      commitSha: string | null
      evidenceLevel: string
      evidenceQuality: string
      alignment: string
      operation: string | null
      ranges: Array<[number, number]>
      lineCount: number
    }>
  },
): Promise<{ outcome: ReceiptOutcome; superseded: number }> {
  return await ctx.sql.begin(async transaction => {
    await lockPull(transaction, ctx.tenant, input.repositoryKey, input.number)
    const existing = await transaction<Array<{ revision: string }>>`
      select revision from ${table(transaction, 'attribution_runs')}
      where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number} and revision = ${input.revision}`
    if (existing.length) {
      await transaction`
        update ${table(transaction, 'attribution_runs')} set evidence_read_at = case when evidence_read_at is null or evidence_read_at < ${input.evidenceReadAt}
          then ${input.evidenceReadAt} else evidence_read_at end,
          evidence_snapshot = ${input.evidenceSnapshot},
          evidence_identities = ${transaction.json(input.evidenceIdentities as never)}
        where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
          and revision = ${input.revision}`
      return { outcome: 'duplicate' as ReceiptOutcome, superseded: 0 }
    }

    await transaction`
      insert into ${table(transaction, 'attribution_runs')} (tenant, repository_key, number, revision, source, declared_by_user_id, verdict,
        total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files,
        line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, scm_requests, computed_at,
        evidence_read_at, evidence_snapshot, evidence_identities)
      values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.revision}, 'commit', ${input.userId},
        ${input.decision.verdict}, ${input.decision.totalAddedLines}, ${input.decision.attributedAddedLines},
        ${input.decision.attributedFiles}, ${input.decision.totalFiles}, ${input.decision.binaryFiles}, ${input.decision.excludedFiles},
        ${input.decision.lineCompleteness}, ${input.decision.coverageState}, ${input.decision.actorState},
        ${transaction.json(input.decision.sessions as never)}, ${transaction.json(input.decision.reasons as never)},
        ${SCIMILARITY_ALGORITHM_VERSION}, ${input.decision.scmRequests}, ${clock(transaction)}, ${input.evidenceReadAt},
        ${input.evidenceSnapshot}, ${transaction.json(input.evidenceIdentities as never)})
      ${transaction.dialect === 'mysql' ? transaction`` : transaction`on conflict (tenant, repository_key, number, revision) do nothing`}`

    const supersededRows = await transaction`
      update ${table(transaction, 'attribution_findings')} set superseded_at = ${clock(transaction)}, superseded_by = ${input.revision}, superseded_reason = 'commit_available'
      where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
        and superseded_at is null and source = 'local_session'`
    for (const finding of input.findings) {
      const previous = await transaction<Array<{ revision: string }>>`
        select revision from ${table(transaction, 'attribution_findings')}
        where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
          and session_id = ${finding.sessionId} and path = ${finding.path} and superseded_at is null`
      if (previous.length) {
        await transaction`
          update ${table(transaction, 'attribution_findings')} set superseded_at = ${clock(transaction)}, superseded_by = ${input.revision}, superseded_reason = 'newer_same_source'
          where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
            and session_id = ${finding.sessionId} and path = ${finding.path} and superseded_at is null`
      }
      await transaction`
        insert into ${table(transaction, 'attribution_findings')} (tenant, repository_key, number, revision, session_id, path, source, turn_id,
          commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, observed_at)
        values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.revision}, ${finding.sessionId}, ${finding.path},
          'commit', ${finding.turnId}, ${finding.commitSha}, ${finding.evidenceLevel}, ${finding.evidenceQuality},
          ${finding.alignment}, ${finding.operation}, ${transaction.json(finding.ranges as never)}, ${finding.lineCount}, ${clock(transaction)})
        ${transaction.dialect === 'mysql' ? transaction`on duplicate key update revision = ${table(transaction, 'attribution_findings')}.revision`
          : transaction`on conflict (tenant, repository_key, number, revision, session_id, path) do nothing`}`
    }
    await refreshProjection(transaction, ctx.tenant, input.repositoryKey, input.number, 'commit', input.userId, supersededRows.count)
    return { outcome: 'new' as ReceiptOutcome, superseded: supersededRows.count }
  }) as { outcome: ReceiptOutcome; superseded: number }
}

export async function writeLocalAssociations(
  ctx: SqlStoreContext,
  input: {
    repositoryKey: string
    number: number
    revision: string
    userId: string
    headSha: string
    changesDigest: string
    thresholdSetId: string
    summary: { sessions: number; paths: number; lines: number; bands: Record<string, number>; coverageHistogram: number[] }
    findings: Array<{
      sessionId: string
      path: string
      turnId: string | null
      operation: string | null
      ranges: Array<[number, number]>
      lineCount: number
      evidenceLevel: string
      evidenceQuality: string
      coverage: number
      scope: string
    }>
    verdict: string
    totalAddedLines: number
  },
): Promise<{ outcome: ReceiptOutcome; superseded: number } | { conflict: 'commit_judgment_exists' }> {
  return await ctx.sql.begin(async transaction => {
    await lockPull(transaction, ctx.tenant, input.repositoryKey, input.number)
    const commitClaims = await transaction<Array<{ session_id: string }>>`
      select session_id from ${table(transaction, 'attribution_findings')}
      where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
        and superseded_at is null and source = 'commit' limit 1`
    if (commitClaims.length) return { conflict: 'commit_judgment_exists' as const }

    const existing = await transaction<Array<{ revision: string }>>`
      select revision from ${table(transaction, 'attribution_runs')} where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey}
        and number = ${input.number} and revision = ${input.revision}`
    if (existing.length) return { outcome: 'duplicate' as ReceiptOutcome, superseded: 0 }

    const sessions = [...new Set(input.findings.map(finding => finding.sessionId))].map(sessionId => ({
      sessionId,
      lines: input.findings.filter(finding => finding.sessionId === sessionId).reduce((sum, finding) => sum + finding.lineCount, 0),
      files: input.findings.filter(finding => finding.sessionId === sessionId).length,
      source: 'local_session',
    }))
    await transaction`
      insert into ${table(transaction, 'attribution_runs')} (tenant, repository_key, number, revision, source, declared_by_user_id, verdict,
        total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files,
        line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, computed_at)
      values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.revision}, 'local_session', ${input.userId},
        ${input.verdict}, ${input.totalAddedLines}, ${input.summary.lines}, ${input.summary.paths}, ${input.summary.paths},
        0, 0, 'complete', 'none', 'unresolved', ${transaction.json(sessions as never)},
        ${transaction.json([] as never)}, ${SCIMILARITY_ALGORITHM_VERSION}, ${input.thresholdSetId}, ${clock(transaction)})
      ${transaction.dialect === 'mysql' ? transaction`` : transaction`on conflict (tenant, repository_key, number, revision) do nothing`}`

    let superseded = 0
    for (const finding of input.findings) {
      const previous = await transaction<Array<{ revision: string }>>`
        select revision from ${table(transaction, 'attribution_findings')}
        where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
          and session_id = ${finding.sessionId} and path = ${finding.path} and superseded_at is null`
      if (previous.length) {
        await transaction`
          update ${table(transaction, 'attribution_findings')} set superseded_at = ${clock(transaction)}, superseded_by = ${input.revision}, superseded_reason = 'newer_same_source'
          where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey} and number = ${input.number}
            and session_id = ${finding.sessionId} and path = ${finding.path} and superseded_at is null`
        superseded += 1
      }
      await transaction`
        insert into ${table(transaction, 'attribution_findings')} (tenant, repository_key, number, revision, session_id, path, source, turn_id,
          commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at)
        values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.revision}, ${finding.sessionId}, ${finding.path},
          'local_session', ${finding.turnId}, null, ${finding.evidenceLevel}, ${finding.evidenceQuality}, 'local_block',
          ${finding.operation}, ${transaction.json(finding.ranges as never)}, ${finding.lineCount},
          ${transaction.json({ coverage: finding.coverage, scope: finding.scope, thresholdSetId: input.thresholdSetId } as never)}, ${clock(transaction)})
        ${transaction.dialect === 'mysql' ? transaction`on duplicate key update revision = ${table(transaction, 'attribution_findings')}.revision`
          : transaction`on conflict (tenant, repository_key, number, revision, session_id, path) do nothing`}`
    }
    await refreshProjection(transaction, ctx.tenant, input.repositoryKey, input.number, 'local_session', input.userId, 0)
    return { outcome: 'new' as ReceiptOutcome, superseded }
  }) as { outcome: ReceiptOutcome; superseded: number } | { conflict: 'commit_judgment_exists' }
}

export async function currentFindings(ctx: SqlStoreContext, repositoryKey: string, number: number, includeSuperseded = false): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select f.session_id, f.path, f.source, f.turn_id, f.commit_sha, f.evidence_level, f.evidence_quality, f.alignment,
           f.operation, f.ranges, f.line_count, f.local_similarity, f.observed_at, f.superseded_at, f.superseded_reason,
           ar.declared_by_user_id
    from ${table(ctx.sql, 'attribution_findings')} f
    left join ${table(ctx.sql, 'attribution_runs')} ar
      on ar.tenant = f.tenant and ar.repository_key = f.repository_key and ar.number = f.number and ar.revision = f.revision
    where f.tenant = ${ctx.tenant} and f.repository_key = ${repositoryKey} and f.number = ${number}
      ${includeSuperseded ? ctx.sql`` : ctx.sql`and f.superseded_at is null`}
    order by f.path, f.session_id`
}

export async function currentProjection(ctx: SqlStoreContext, repositoryKey: string, number: number): Promise<Record<string, unknown> | undefined> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select * from ${table(ctx.sql, 'attribution_current')} where tenant = ${ctx.tenant} and repository_key = ${repositoryKey} and number = ${number}`
  return rows[0]
}

export async function listAttributionCurrent(
  ctx: SqlStoreContext,
  input: {
    userId: string
    authorizedRepositoryKeys: string[]
    ownedSessionIds: string[]
    limit: number
    offset: number
    repositoryKey?: string
    verdict?: string
    source?: string
    from?: string
    to?: string
  },
): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select c.repository_key, c.number, c.verdict, c.attributed_added_lines, c.total_added_lines, c.by_source, c.sessions,
           c.line_completeness, c.coverage_state, c.actor_state, c.reasons, c.source_of_truth, c.superseded_reason, c.updated_at,
           p.title, p.state, p.web_url, p.head_ref, p.base_ref, p.head_sha, p.updated_at as pr_updated_at,
           p.changed_files, p.excluded_files
    from ${table(ctx.sql, 'attribution_current')} c
    left join ${table(ctx.sql, 'pull_requests')} p on p.tenant = c.tenant and p.repository_key = c.repository_key and p.number = c.number
    where c.tenant = ${ctx.tenant}
      ${pullRequestAuthorizedCondition(ctx, input.userId, input.authorizedRepositoryKeys, input.ownedSessionIds)}
      ${input.repositoryKey === undefined ? ctx.sql`` : ctx.sql`and c.repository_key = ${input.repositoryKey}`}
      ${input.verdict === undefined ? ctx.sql`` : ctx.sql`and c.verdict = ${input.verdict}`}
      ${input.source === undefined ? ctx.sql`` : ctx.sql`and c.source_of_truth = ${input.source}`}
      ${input.from === undefined ? ctx.sql`` : ctx.sql`and c.updated_at >= ${new Date(input.from)}`}
      ${input.to === undefined ? ctx.sql`` : ctx.sql`and c.updated_at <= ${new Date(input.to)}`}
    order by c.updated_at desc limit ${input.limit} offset ${input.offset}`
}

export async function sweepCandidates(
  ctx: SqlStoreContext,
  input: { userId: string; repositoryKeys?: string[]; windowDays: number; limit: number },
): Promise<Array<{ repositoryKey: string; number: number }>> {
  if (input.repositoryKeys !== undefined && input.repositoryKeys.length === 0) return []
  const rows = await ctx.sql<Array<{ repository_key: string; number: number }>>`
    select p.repository_key, p.number
    from ${table(ctx.sql, 'pull_requests')} p
    where p.tenant = ${ctx.tenant}
      and p.updated_at >= ${ctx.sql.dialect === 'mysql'
        ? ctx.sql`date_sub(now(6), interval ${input.windowDays} day)`
        : ctx.sql.dialect === 'sqlite'
          ? ctx.sql`strftime('%Y-%m-%dT%H:%M:%f000Z', ${clock(ctx.sql)}, ${'-' + input.windowDays + ' days'})`
          : ctx.sql`${clock(ctx.sql)} - (${input.windowDays} * interval '1 day')`}
      and p.repository_key in (
        select repository_key from ${table(ctx.sql, 'repository_registry')}
        where tenant = ${ctx.tenant} and user_id = ${input.userId}
          ${input.repositoryKeys === undefined ? ctx.sql`` : ctx.sql`and repository_key in ${ctx.sql(input.repositoryKeys)}`}
      )
    order by p.updated_at desc limit ${input.limit}`
  return rows.map(row => ({ repositoryKey: row.repository_key, number: Number(row.number) }))
}

export async function callerRepositoryKeys(
  ctx: SqlStoreContext,
  input: { userId: string; repositoryKeys?: string[]; limit: number },
): Promise<Array<{ repositoryKey: string; connectionId: string; apiPath: string }>> {
  if (input.repositoryKeys !== undefined && input.repositoryKeys.length === 0) return []
  const rows = await ctx.sql<Array<{ repository_key: string; connection_id: string; api_path: string }>>`
    select repository_key, connection_id, api_path from (
    select repository_key, connection_id, api_path,
      row_number() over (partition by repository_key order by local_identity) as position_in_repository
    from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and user_id = ${input.userId} and repository_key <> ''
      ${input.repositoryKeys === undefined ? ctx.sql`` : ctx.sql`and repository_key in ${ctx.sql(input.repositoryKeys)}`}
    ) candidates where position_in_repository = 1
    order by repository_key
    limit ${input.limit}`
  return rows.map(row => ({ repositoryKey: row.repository_key, connectionId: row.connection_id, apiPath: row.api_path }))
}

export async function repositoryKeyOfIdentity(ctx: SqlStoreContext, repositoryIdentity: string): Promise<string | undefined> {
  const rows = await ctx.sql<Array<{ repository_key: string }>>`
    select repository_key from ${table(ctx.sql, 'repository_registry')}
    where tenant = ${ctx.tenant} and local_identity = ${repositoryIdentity} limit 1`
  const key = rows[0]?.repository_key
  return key ? key : undefined
}

export async function recordNotMergedRun(
  ctx: SqlStoreContext,
  input: { repositoryKey: string; number: number; revision: string; userId: string; reasons: string[]; requests: number },
): Promise<{ outcome: ReceiptOutcome }> {
  return await ctx.sql.begin(async transaction => {
    await lockPull(transaction, ctx.tenant, input.repositoryKey, input.number)
    const existing = await transaction<Array<{ revision: string }>>`
      select revision from ${table(transaction, 'attribution_runs')} where tenant = ${ctx.tenant} and repository_key = ${input.repositoryKey}
        and number = ${input.number} and revision = ${input.revision}`
    if (existing.length) return { outcome: 'duplicate' as ReceiptOutcome }
    await transaction`
      insert into ${table(transaction, 'attribution_runs')} (tenant, repository_key, number, revision, source, declared_by_user_id, verdict,
        total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files,
        line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, scm_requests, computed_at)
      values (${ctx.tenant}, ${input.repositoryKey}, ${input.number}, ${input.revision}, 'commit', ${input.userId},
        'undetermined', 0, 0, 0, 0, 0, 0, 'unknown', 'none', 'unresolved',
        ${transaction.json([] as never)}, ${transaction.json(input.reasons as never)},
        ${SCIMILARITY_ALGORITHM_VERSION}, ${input.requests}, ${clock(transaction)})
      ${transaction.dialect === 'mysql' ? transaction`` : transaction`on conflict (tenant, repository_key, number, revision) do nothing`}`
    return { outcome: 'new' as ReceiptOutcome }
  }) as { outcome: ReceiptOutcome }
}

export async function recordScmFetch(
  ctx: SqlStoreContext,
  input: {
    connectionId: string
    repositoryKey?: string
    number?: number
    durationMs: number
    requests: number
    outcome: string
    errorCode?: string
    httpStatus?: number
    callerId?: string
    resource?: string
  },
): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'scm_fetch_journal')} (tenant, connection_id, repository_key, number, duration_ms, requests, outcome, error_code, http_status, caller_id, resource)
    values (${ctx.tenant}, ${input.connectionId}, ${input.repositoryKey ?? null}, ${input.number ?? null}, ${input.durationMs},
      ${input.requests}, ${input.outcome}, ${input.errorCode ?? null}, ${input.httpStatus ?? null}, ${input.callerId ?? null}, ${input.resource ?? null})`
}

export async function statsAttribution(
  ctx: SqlStoreContext,
  input: {
    from: string
    to: string
    userId: string
    authorizedRepositoryKeys: string[]
    ownedSessionIds: string[]
  },
): Promise<Array<Record<string, unknown>>> {
  const auth = pullRequestAuthorizedCondition(ctx, input.userId, input.authorizedRepositoryKeys, input.ownedSessionIds)
  if (ctx.sql.dialect !== 'postgres') {
    const rows = await ctx.sql<Array<Record<string, unknown>>>`
      select ${ctx.sql.dialect === 'mysql' ? ctx.sql`date_format(c.updated_at, '%Y-%m-%d')` : ctx.sql`substr(c.updated_at, 1, 10)`} as bucket,
        count(*) as mrs, sum(c.verdict = 'caused') as caused,
        sum(c.verdict = 'partially_caused') as partially_caused,
        sum(c.verdict = 'not_caused') as not_caused, sum(c.verdict = 'undetermined') as undetermined,
        sum(c.attributed_added_lines) as attributed_lines, sum(c.total_added_lines) as total_lines,
        coalesce(sum(json_extract(c.by_source, '$.commit')), 0) as commit_lines,
        coalesce(sum(json_extract(c.by_source, '$.local_session')), 0) as local_lines,
        sum(c.source_of_truth = 'local_session') as local_mrs,
        sum(case when c.superseded_reason = 'commit_available' then 1 else 0 end) as superseded_by_commit
      from ${table(ctx.sql, 'attribution_current')} c
      left join ${table(ctx.sql, 'pull_requests')} p on p.tenant = c.tenant and p.repository_key = c.repository_key and p.number = c.number
      where c.tenant = ${ctx.tenant} and c.updated_at >= ${new Date(input.from)} and c.updated_at <= ${new Date(input.to)}
        ${auth}
      group by 1 order by 1 desc limit 60`
    return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key === 'bucket' ? value : Number(value)])))
  }
  return await ctx.sql<Array<Record<string, unknown>>>`
    select to_char(date_trunc('day', c.updated_at), 'YYYY-MM-DD') as bucket,
           count(*)::int as mrs,
           count(*) filter (where c.verdict = 'caused')::int as caused,
           count(*) filter (where c.verdict = 'partially_caused')::int as partially_caused,
           count(*) filter (where c.verdict = 'not_caused')::int as not_caused,
           count(*) filter (where c.verdict = 'undetermined')::int as undetermined,
           coalesce(sum(c.attributed_added_lines), 0)::int as attributed_lines,
           coalesce(sum(c.total_added_lines), 0)::int as total_lines,
           coalesce(sum((c.by_source ->> 'commit')::int), 0)::int as commit_lines,
           coalesce(sum((c.by_source ->> 'local_session')::int), 0)::int as local_lines,
           count(*) filter (where c.source_of_truth = 'local_session')::int as local_mrs,
           count(*) filter (where c.superseded_reason = 'commit_available')::int as superseded_by_commit
    from ${table(ctx.sql, 'attribution_current')} c
    left join ${table(ctx.sql, 'pull_requests')} p on p.tenant = c.tenant and p.repository_key = c.repository_key and p.number = c.number
    where c.tenant = ${ctx.tenant} and c.updated_at >= ${new Date(input.from)} and c.updated_at <= ${new Date(input.to)}
      ${auth}
    group by 1 order by 1 desc limit 60`
}

export async function scmStatus(ctx: SqlStoreContext): Promise<{ pulls: number; runs: number; lastFetchAt: string | null; lastError: string | null }> {
  const rows = await ctx.sql<Array<{ pulls: number; runs: number; last_fetch_at: Date | null; last_error: string | null }>>`
    select (select count(*) from ${table(ctx.sql, 'pull_requests')} where tenant = ${ctx.tenant}) as pulls,
           (select count(*) from ${table(ctx.sql, 'attribution_runs')} where tenant = ${ctx.tenant}) as runs,
           (select max(requested_at) from ${table(ctx.sql, 'scm_fetch_journal')} where tenant = ${ctx.tenant}) as last_fetch_at,
           (select error_code from ${table(ctx.sql, 'scm_fetch_journal')} where tenant = ${ctx.tenant} and error_code is not null order by requested_at desc limit 1) as last_error`
  const row = rows[0]
  return {
    pulls: Number(row?.pulls ?? 0),
    runs: Number(row?.runs ?? 0),
    lastFetchAt: row?.last_fetch_at ? new Date(row.last_fetch_at).toISOString() : null,
    lastError: row?.last_error ?? null,
  }
}

export async function snapshot(ctx: SqlStoreContext): Promise<Record<string, unknown>> {
  const intCast = ctx.sql.dialect === 'postgres' ? ctx.sql`::int` : ctx.sql``
  const rows = await ctx.sql<Array<{
    adoptions: number
    commits: number
    repositories: number
    pulls: number
    runs: number
    objectsVerified: number
    objectsPending: number
  }>>`
    select (select count(*) from ${table(ctx.sql, 'adoption_evidence')} where tenant = ${ctx.tenant})${intCast} as adoptions,
           (select count(*) from ${table(ctx.sql, 'commit_bindings')} where tenant = ${ctx.tenant})${intCast} as commits,
           (select count(*) from ${table(ctx.sql, 'repository_registry')} where tenant = ${ctx.tenant})${intCast} as repositories,
           (select count(*) from ${table(ctx.sql, 'pull_requests')} where tenant = ${ctx.tenant})${intCast} as pulls,
           (select count(*) from ${table(ctx.sql, 'attribution_runs')} where tenant = ${ctx.tenant})${intCast} as runs,
           (select count(*) from ${table(ctx.sql, 'object_registry')} where tenant = ${ctx.tenant} and state = 'verified')${intCast} as "objectsVerified",
           (select count(*) from ${table(ctx.sql, 'object_registry')} where tenant = ${ctx.tenant} and state = 'pending')${intCast} as "objectsPending"`
  const row = rows[0]
  return {
    tenant: ctx.tenant,
    ...(row === undefined ? {} : {
      adoptions: Number(row.adoptions),
      commits: Number(row.commits),
      repositories: Number(row.repositories),
      pulls: Number(row.pulls),
      runs: Number(row.runs),
      objectsVerified: Number(row.objectsVerified),
      objectsPending: Number(row.objectsPending),
    }),
  }
}

async function refreshProjection(
  transaction: TransactionSql,
  tenant: string,
  repositoryKey: string,
  number: number,
  trigger: 'commit' | 'local_session',
  userId: string,
  supersededLocal: number,
): Promise<void> {
  const findings = await transaction<Array<{ session_id: string; path: string; source: string; ranges: Array<[number, number]>; line_count: number }>>`
    select session_id, path, source, ranges, line_count from ${table(transaction, 'attribution_findings')}
    where tenant = ${tenant} and repository_key = ${repositoryKey} and number = ${number} and superseded_at is null`
  const files = await transaction<Array<{ additions: number; is_binary: boolean }>>`
    select additions, is_binary from ${table(transaction, 'pull_request_files')}
    where tenant = ${tenant} and repository_key = ${repositoryKey} and number = ${number}`
  const latestCommitRun = await transaction<Array<{ coverage_state: string; line_completeness: string; actor_state: string; reasons: string[] }>>`
    select coverage_state, line_completeness, actor_state, reasons from ${table(transaction, 'attribution_runs')}
    where tenant = ${tenant} and repository_key = ${repositoryKey} and number = ${number} and source = 'commit'
    order by computed_at desc limit 1`

  const perFile = new Map<string, Array<[number, number]>>()
  const bySource: Record<string, number> = { commit: 0, local_session: 0 }
  const sessions = new Map<string, { sessionId: string; lines: number; files: number; sources: Set<string> }>()
  for (const finding of findings) {
    const ranges = Array.isArray(finding.ranges) ? finding.ranges : []
    const own = normalizeRangeList(ranges)
    const size = own.reduce((sum, [start, end]) => sum + (end - start + 1), 0)
    if (size === 0) continue
    bySource[finding.source] = (bySource[finding.source] ?? 0) + size
    perFile.set(finding.path, normalizeRangeList([...(perFile.get(finding.path) ?? []), ...own]))
    const entry = sessions.get(finding.session_id) ?? { sessionId: finding.session_id, lines: 0, files: 0, sources: new Set<string>() }
    entry.lines += size
    entry.files += 1
    entry.sources.add(finding.source)
    sessions.set(finding.session_id, entry)
  }
  const attributed = [...perFile.values()].reduce((sum, ranges) => sum + ranges.reduce((inner, [start, end]) => inner + (end - start + 1), 0), 0)
  const total = files.filter(file => !file.is_binary).reduce((sum, file) => sum + Number(file.additions), 0)
  const coverageState = latestCommitRun[0]?.coverage_state ?? 'none'
  const lineCompleteness = latestCommitRun[0]?.line_completeness ?? (files.length ? 'complete' : 'unknown')
  const reasons = new Set<string>(latestCommitRun[0]?.reasons ?? [])

  let verdict: string
  if (attributed > 0 && attributed >= total && total > 0 && lineCompleteness === 'complete') verdict = 'caused'
  else if (attributed > 0) verdict = 'partially_caused'
  else if (coverageState === 'complete' && lineCompleteness === 'complete') verdict = 'not_caused'
  else verdict = 'undetermined'
  if (lineCompleteness !== 'complete' && verdict !== 'not_caused') {
    verdict = verdict === 'caused' ? 'partially_caused' : verdict
    reasons.add('scm_diff_unavailable')
  }
  if (verdict === 'undetermined' && reasons.size === 0) reasons.add('coordinates_unavailable')

  const sources = new Set([...sessions.values()].flatMap(entry => [...entry.sources]))
  const sourceOfTruth = sources.size > 1 ? 'mixed' : sources.size === 1 ? [...sources][0]! : trigger
  const supersededReason = trigger === 'commit' && supersededLocal > 0 ? 'commit_available' : null

  await transaction`
    insert into ${table(transaction, 'attribution_current')} (tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines,
      by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by)
    values (${tenant}, ${repositoryKey}, ${number}, ${verdict}, ${attributed}, ${total},
      ${transaction.json(bySource as never)},
      ${transaction.json([...sessions.values()].map(entry => ({ sessionId: entry.sessionId, lines: entry.lines, files: entry.files, sources: [...entry.sources] })) as never)},
      ${lineCompleteness}, ${coverageState}, ${latestCommitRun[0]?.actor_state ?? 'unresolved'},
      ${transaction.json([...reasons] as never)}, ${sourceOfTruth}, ${supersededReason}, ${clock(transaction)}, ${userId})
    ${updateColumns(transaction, 'tenant, repository_key, number', [
      'verdict', 'attributed_added_lines', 'total_added_lines', 'by_source', 'sessions',
      'line_completeness', 'coverage_state', 'actor_state', 'reasons', 'source_of_truth',
      'superseded_reason', 'updated_at', 'updated_by',
    ])}`
}

function normalizeRangeList(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges
    .filter(range => Array.isArray(range) && range.length === 2 && range[0] <= range[1])
    .map(range => [range[0], range[1]] as [number, number])
    .sort((left, right) => left[0] - right[0])
  const merged: Array<[number, number]> = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}
