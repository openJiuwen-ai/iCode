// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import type { WorkspaceStateRow } from '../contract.js'
import { clock, table, type SqlStoreContext } from '@icode-teams/internal-data-tools/sql'
import { type BodyAnchor, type ObjectRegistryRow } from './sql-core.js'

export async function objectRegistryRows(ctx: SqlStoreContext, shas: string[]): Promise<Map<string, ObjectRegistryRow>> {
  const unique = [...new Set(shas)]
  if (!unique.length) return new Map()
  const rows = await ctx.sql<Array<{ sha256: string; size_bytes: string | number; etag: string | null; channel: string; first_user_id: string; state: string; upload_id: string | null; ticket_expires_at: Date | null; verified_at: Date | null }>>`
    select sha256, size_bytes, etag, channel, first_user_id, state, upload_id, ticket_expires_at, verified_at
    from ${table(ctx.sql, 'object_registry')} where tenant = ${ctx.tenant} and sha256 in ${ctx.sql(unique)}`
  return new Map(rows.map(row => [row.sha256, {
    sha256: row.sha256, sizeBytes: Number(row.size_bytes), etag: row.etag, channel: row.channel,
    firstUserId: row.first_user_id, state: row.state as ObjectRegistryRow['state'], uploadId: row.upload_id,
    ticketExpiresAt: row.ticket_expires_at, verifiedAt: row.verified_at,
  }]))
}

export async function upsertPendingObject(
  ctx: SqlStoreContext,
  input: { sha256: string; sizeBytes: number; channel: string; userId: string; uploadId: string; leaseUntil: Date },
): Promise<void> {
  const registry = table(ctx.sql, 'object_registry')
  await ctx.sql`
    insert into ${registry} (tenant, sha256, size_bytes, channel, first_user_id, state, upload_id, ticket_expires_at, created_at)
    values (${ctx.tenant}, ${input.sha256}, ${input.sizeBytes}, ${input.channel}, ${input.userId}, 'pending',
      ${input.uploadId}, ${input.leaseUntil}, ${clock(ctx.sql)})
    ${ctx.sql.dialect === 'mysql' ? ctx.sql`
      as incoming on duplicate key update
        upload_id = if(${registry}.state = 'verified', ${registry}.upload_id, incoming.upload_id),
        ticket_expires_at = if(${registry}.state = 'verified', ${registry}.ticket_expires_at, incoming.ticket_expires_at),
        size_bytes = if(${registry}.state = 'verified', ${registry}.size_bytes, incoming.size_bytes),
        channel = if(${registry}.state = 'verified', ${registry}.channel, incoming.channel),
        state = if(${registry}.state = 'verified', ${registry}.state, 'pending')` : ctx.sql`
      on conflict (tenant, sha256) do update set
        state = 'pending', upload_id = excluded.upload_id, ticket_expires_at = excluded.ticket_expires_at,
        size_bytes = excluded.size_bytes, channel = excluded.channel
        where ${registry}.state <> 'verified'`}`
}

export async function reissueObjectTicket(
  ctx: SqlStoreContext,
  input: { sha256: string; uploadId: string; leaseUntil: Date },
): Promise<void> {
  await ctx.sql`
    update ${table(ctx.sql, 'object_registry')} set upload_id = ${input.uploadId}, ticket_expires_at = ${input.leaseUntil}
    where tenant = ${ctx.tenant} and sha256 = ${input.sha256} and state = 'pending'`
}

export async function upsertVerifiedObject(
  ctx: SqlStoreContext,
  input: { sha256: string; sizeBytes: number; channel: string; userId: string; etag: string },
): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'object_registry')} (tenant, sha256, size_bytes, etag, channel, first_user_id, state, verified_at, created_at)
    values (${ctx.tenant}, ${input.sha256}, ${input.sizeBytes}, ${input.etag}, ${input.channel}, ${input.userId},
      'verified', ${clock(ctx.sql)}, ${clock(ctx.sql)})
    ${ctx.sql.dialect === 'mysql' ? ctx.sql`
      as incoming on duplicate key update
        state = 'verified', etag = incoming.etag, verified_at = incoming.verified_at, size_bytes = incoming.size_bytes` : ctx.sql`
      on conflict (tenant, sha256) do update set
        state = 'verified', etag = excluded.etag, verified_at = excluded.verified_at, size_bytes = excluded.size_bytes`}`
}

export async function abortObjects(ctx: SqlStoreContext, uploadIds: string[]): Promise<Set<string>> {
  if (!uploadIds.length) return new Set()
  if (ctx.sql.dialect === 'mysql') {
    return await ctx.sql.begin(async tx => {
      const hits = await tx<Array<{ sha256: string; upload_id: string }>>`
        select sha256, upload_id from ${table(tx, 'object_registry')}
        where tenant = ${ctx.tenant} and state = 'pending' and upload_id in ${tx(uploadIds)} for update`
      if (hits.length) await tx`
        update ${table(tx, 'object_registry')} set state = 'aborted'
        where tenant = ${ctx.tenant} and sha256 in ${tx(hits.map(row => row.sha256))}`
      return new Set(hits.map(row => row.upload_id))
    })
  }
  const rows = await ctx.sql<Array<{ upload_id: string }>>`
    update ${table(ctx.sql, 'object_registry')} set state = 'aborted'
    where tenant = ${ctx.tenant} and state = 'pending' and upload_id in ${ctx.sql(uploadIds)}
    returning upload_id`
  return new Set(rows.map(row => row.upload_id))
}

export async function expirePendingObjects(ctx: SqlStoreContext): Promise<number> {
  const rows = await ctx.sql`
    update ${table(ctx.sql, 'object_registry')} set state = 'aborted'
    where tenant = ${ctx.tenant} and state = 'pending'
      and (ticket_expires_at is null or ticket_expires_at < ${clock(ctx.sql)})`
  return rows.count
}

export async function countPendingObjects(ctx: SqlStoreContext, userId: string): Promise<number> {
  const rows = await ctx.sql<Array<{ count: number }>>`
    select count(*) as count from ${table(ctx.sql, 'object_registry')}
    where tenant = ${ctx.tenant} and first_user_id = ${userId} and state = 'pending'`
  return Number(rows[0]?.count ?? 0)
}

export async function sessionManifest(ctx: SqlStoreContext, sessionId: string): Promise<unknown | undefined> {
  const rows = await ctx.sql<Array<{ manifest: unknown }>>`
    select manifest from ${table(ctx.sql, 'session_manifests')} where tenant = ${ctx.tenant} and session_id = ${sessionId}`
  return rows[0]?.manifest
}

export async function sessionBodyReferences(ctx: SqlStoreContext, sessionId: string): Promise<{
  snapshot: BodyAnchor | null
  codeChange: BodyAnchor | null
  eventPayloads: BodyAnchor[]
  rollbacks: Array<{ superseded: BodyAnchor; codeChange: BodyAnchor }>
}> {
  const sessionRows = await ctx.sql<Array<{ snapshot_sha256: string | null; snapshot_size: string | number | null; snapshot_etag: string | null; snapshot_ref: SharedSnapshotRef | null; code_change_sha256: string | null; code_change_size: string | number | null; code_change_etag: string | null }>>`
    select snapshot_sha256, snapshot_size, snapshot_etag, snapshot_ref, code_change_sha256, code_change_size, code_change_etag
    from ${table(ctx.sql, 'sessions')} where tenant = ${ctx.tenant} and external_session_id = ${sessionId}`
  const session = sessionRows[0]
  const batches = await ctx.sql<Array<{ payload_sha256: string | null; payload_size: string | number | null; payload_etag: string | null; payload_ref: SharedSnapshotRef | null }>>`
    select payload_sha256, payload_size, payload_etag, payload_ref from ${table(ctx.sql, 'event_batches')}
    where tenant = ${ctx.tenant} and session_id = ${sessionId} and payload_sha256 is not null
    order by observed_at desc`
  const rollbacks = await ctx.sql<Array<{ superseded_sha256: string; superseded_size: string | number | null; superseded_etag: string | null; code_change_sha256: string; code_change_size: string | number | null; code_change_etag: string | null }>>`
    select superseded_sha256, superseded_size, superseded_etag, code_change_sha256, code_change_size, code_change_etag
    from ${table(ctx.sql, 'session_rollbacks')} where tenant = ${ctx.tenant} and session_id = ${sessionId}
    order by occurred_at asc`
  const anchor = (sha256: string | null, size: string | number | null, etag: string | null): BodyAnchor | null =>
    sha256 === null ? null : { sha256, sizeBytes: size === null ? 0 : Number(size), etag }
  const snapshot = session ? anchor(session.snapshot_sha256, session.snapshot_size, session.snapshot_etag) : null
  return {
    snapshot: snapshot ? { ...snapshot, ...(session!.snapshot_ref ? { ref: session!.snapshot_ref } : {}) } : null,
    codeChange: session ? anchor(session.code_change_sha256, session.code_change_size, session.code_change_etag) : null,
    eventPayloads: batches.map(row => {
      const body = anchor(row.payload_sha256, row.payload_size, row.payload_etag)
      if (!body) throw new Error('Event payload anchor is missing')
      if (!row.payload_ref) return body
      const { content, native } = row.payload_ref.descriptor
      if ((content?.sha256 ?? native?.sha256) !== body.sha256 || (content?.sizeBytes ?? native?.bytes) !== body.sizeBytes) throw new Error('Invalid event payload reference')
      return { ...body, ref: row.payload_ref }
    }),
    rollbacks: rollbacks.map(row => ({
      superseded: anchor(row.superseded_sha256, row.superseded_size, row.superseded_etag)!,
      codeChange: anchor(row.code_change_sha256, row.code_change_size, row.code_change_etag)!,
    })),
  }
}

export async function markSessionBodyState(ctx: SqlStoreContext, input: { sessionId: string; bodyState: string }): Promise<void> {
  await ctx.sql`
    update ${table(ctx.sql, 'sessions')} set body_state = ${input.bodyState}, body_checked_at = ${clock(ctx.sql)}
    where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId}`
}

export async function recentSessionIds(ctx: SqlStoreContext, limit: number): Promise<string[]> {
  const rows = await ctx.sql<Array<{ external_session_id: string }>>`
    select external_session_id from ${table(ctx.sql, 'sessions')} where tenant = ${ctx.tenant}
    order by observed_at desc limit ${limit}`
  return rows.map(row => row.external_session_id)
}

export async function listWorkspaceStates(ctx: SqlStoreContext, sessionId: string, userId?: string): Promise<WorkspaceStateRow[]> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select ws.repository_identity, ws.head_sha, ws.head_tree_sha, ws.branch, ws.detached, ws.remote_kind,
      ws.staged_entries, ws.worktree_entries, ws.untracked_entries, ws.omitted_count, ws.complete,
      ws.session_started_at, ws.captured_at, ws.capture_duration_ms,
      ws.ignored_count, ws.ignored_truncated, ws.ignored_entries, ws.ignored_captured,
      ws.body_sha256, ws.body_size_bytes, ws.body_etag, r.state as body_registry_state
    from ${table(ctx.sql, 'workspace_states')} ws
    left join ${table(ctx.sql, 'object_registry')} r on r.tenant = ws.tenant and r.sha256 = ws.body_sha256
    where ws.tenant = ${ctx.tenant} and ws.external_session_id = ${sessionId}
      ${userId === undefined ? ctx.sql`` : ctx.sql`and ws.user_id = ${userId}`}
    order by ws.captured_at asc`
  return rows.map(row => ({
    sessionId,
    repositoryIdentity: String(row.repository_identity),
    ...(row.head_sha === null || row.head_sha === undefined ? {} : { headSha: String(row.head_sha) }),
    ...(row.head_tree_sha === null || row.head_tree_sha === undefined ? {} : { headTreeSha: String(row.head_tree_sha) }),
    ...(row.branch === null || row.branch === undefined ? {} : { branch: String(row.branch) }),
    detached: row.detached === true,
    remoteKind: String(row.remote_kind),
    stagedEntries: Number(row.staged_entries),
    worktreeEntries: Number(row.worktree_entries),
    untrackedEntries: Number(row.untracked_entries),
    omittedCount: Number(row.omitted_count),
    complete: row.complete === true,
    ...(row.session_started_at === null || row.session_started_at === undefined ? {} : { sessionStartedAt: new Date(row.session_started_at as string).toISOString() }),
    ...(row.captured_at === null || row.captured_at === undefined ? {} : { capturedAt: new Date(row.captured_at as string).toISOString() }),
    ...(row.capture_duration_ms === null || row.capture_duration_ms === undefined ? {} : { captureDurationMs: Number(row.capture_duration_ms) }),
    ...(row.ignored_captured === true
      ? { ignored: { count: Number(row.ignored_count), truncated: row.ignored_truncated === true, entries: (Array.isArray(row.ignored_entries) ? row.ignored_entries : []) as Array<{ path: string; kind: 'dir' | 'file' }> } }
      : {}),
    body: {
      sha256: String(row.body_sha256),
      sizeBytes: Number(row.body_size_bytes),
      etag: row.body_etag === null || row.body_etag === undefined ? null : String(row.body_etag),
      state: row.body_registry_state === null || row.body_registry_state === undefined ? 'unregistered' : String(row.body_registry_state),
    },
  }))
}

export async function workspaceStateAnchors(ctx: SqlStoreContext, sessionId: string): Promise<Array<{ repositoryIdentity: string; anchor: BodyAnchor }>> {
  const rows = await ctx.sql<Array<{ repository_identity: string; body_sha256: string; body_size_bytes: string | number; body_etag: string | null }>>`
    select repository_identity, body_sha256, body_size_bytes, body_etag
    from ${table(ctx.sql, 'workspace_states')} where tenant = ${ctx.tenant} and external_session_id = ${sessionId}
    order by captured_at asc`
  return rows.map(row => ({
    repositoryIdentity: row.repository_identity,
    anchor: { sha256: row.body_sha256, sizeBytes: Number(row.body_size_bytes), etag: row.body_etag },
  }))
}
