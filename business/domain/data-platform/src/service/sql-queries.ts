// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Sql } from './analytics-sql.js'
import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { table, type SqlStoreContext } from '@icode-teams/internal-data-tools/sql'

const intCast = (sql: Sql) => sql.dialect === 'postgres' ? sql`::int` : sql``

function instant(sql: Sql, value: string) {
  if (sql.dialect === 'postgres') return sql`${value}::text::timestamptz`
  const date = new Date(value)
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? ''
  const iso = date.toISOString().slice(0, 23) + fraction.padEnd(6, '0').slice(3, 6) + 'Z'
  return sql.dialect === 'mysql' ? sql`${iso.slice(0, -1).replace('T', ' ')}` : sql`${iso}`
}

function repositoryFilter(sql: Sql, identity: string | undefined) {
  if (identity === undefined) return sql``
  if (sql.dialect === 'postgres') return sql`and ${identity} = any(s.repository_identities)`
  if (sql.dialect === 'mysql') return sql`and json_contains(s.repository_identities, json_quote(${identity}))`
  return sql`and exists(select 1 from json_each(s.repository_identities) where value = ${identity})`
}

export async function scanSessionChanges(ctx: SqlStoreContext, cursor: string, limit: number, sessionId?: string): Promise<Array<Record<string, unknown>>> {
  const { sql } = ctx
  const timestamp = instant(sql, cursor)
  const key = sql.dialect === 'postgres' ? sql`s.external_session_id collate "C"` : sql`s.external_session_id`
  const after = sessionId === undefined
    ? sql`s.observed_at > ${timestamp}`
    : sql`(s.observed_at > ${timestamp} or (s.observed_at = ${timestamp} and ${key} > ${sessionId}))`
  const observed = sql.dialect === 'postgres' ? sql`to_char(s.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
    : sql.dialect === 'mysql' ? sql`date_format(s.observed_at, '%Y-%m-%dT%H:%i:%s.%fZ')` : sql`s.observed_at`
  const rows = await sql<Array<Record<string, unknown>>>`
    select s.tenant, s.external_session_id, s.format_version, s.user_id, s.team_id, s.team_path,
      s.title, s.model_id, s.created_at, s.updated_at, s.parent_external_session_id, s.snapshot_sha256,
      s.content_hash, s.repository_identities, s.snapshot_size, s.agent_tool, s.source_format,
      s.total_tokens,
      case when s.snapshot_ref is not null then 'session' else o.channel end as object_channel,
      ${observed} as observed_cursor
    from ${table(sql, 'sessions')} s left join ${table(sql, 'object_registry')} o
      on o.tenant = s.tenant and o.sha256 = s.snapshot_sha256 and o.state = 'verified'
    where s.tenant = ${ctx.tenant} and ${after}
    order by s.observed_at, ${key} limit ${limit}`
  return rows.map(({ observed_cursor, ...row }) => ({ ...row, observed_at: observed_cursor }))
}

export async function reportedSnapshot(ctx: SqlStoreContext, sha256: string): Promise<{ ownerId: string; snapshot: SharedSnapshotRef; sizeBytes: number; sourceFormat?: string } | undefined> {
  const rows = await ctx.sql<Array<{ ownerId: string; snapshot_ref: SharedSnapshotRef; sizeBytes: string | number; sourceFormat: string | null }>>`
    select user_id as "ownerId", snapshot_ref, snapshot_size as "sizeBytes", source_format as "sourceFormat"
    from ${table(ctx.sql, 'sessions')}
    where tenant = ${ctx.tenant} and snapshot_sha256 = ${sha256} and snapshot_ref is not null
    order by external_session_id ${ctx.sql.dialect === 'postgres' ? ctx.sql`collate "C"` : ctx.sql``} limit 1`
  const row = rows[0]
  if (!row) return undefined
  const sizeBytes = Number(row.sizeBytes)
  if (!row.ownerId || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) throw new Error('Invalid reported snapshot metadata')
  return { ownerId: row.ownerId, snapshot: row.snapshot_ref, sizeBytes, ...(row.sourceFormat ? { sourceFormat: row.sourceFormat } : {}) }
}

export async function snapshotSourceFormat(ctx: SqlStoreContext, sha256: string): Promise<string | undefined> {
  const rows = await ctx.sql<Array<{ sourceFormat: string | null }>>`
    select source_format as "sourceFormat"
    from ${table(ctx.sql, 'sessions')}
    where tenant = ${ctx.tenant} and snapshot_sha256 = ${sha256} and source_format is not null
    order by external_session_id ${ctx.sql.dialect === 'postgres' ? ctx.sql`collate "C"` : ctx.sql``} limit 1`
  return rows[0]?.sourceFormat ?? undefined
}

export async function listSessions(
  ctx: SqlStoreContext,
  input: { limit: number; userId?: string; offset: number; from?: string; to?: string },
): Promise<Array<Record<string, unknown>>> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select s.external_session_id, s.title, s.turn_count, s.message_count, s.total_tokens, s.content_hash,
           s.observed_at, s.created_at, s.updated_at, s.snapshot_state, s.body_state, s.body_checked_at,
           (select count(*) from ${table(ctx.sql, 'trajectory_events')} e where e.tenant = s.tenant and e.session_id = s.external_session_id) as event_count
    from ${table(ctx.sql, 'sessions')} s
    where s.tenant = ${ctx.tenant}
      ${input.userId === undefined ? ctx.sql`` : ctx.sql`and s.user_id = ${input.userId}`}
      ${input.from === undefined ? ctx.sql`` : ctx.sql`and s.observed_at >= ${instant(ctx.sql, input.from)}`}
      ${input.to === undefined ? ctx.sql`` : ctx.sql`and s.observed_at <= ${instant(ctx.sql, input.to)}`}
    order by s.observed_at desc
    limit ${input.limit} offset ${input.offset}`
  return rows
}

export async function getSession(ctx: SqlStoreContext, sessionId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select * from ${table(ctx.sql, 'sessions')} where tenant = ${ctx.tenant} and external_session_id = ${sessionId}`
  return rows[0]
}

export async function verifySessions(
  ctx: SqlStoreContext,
  input: { userId: string; sessionIds: string[] },
): Promise<Array<Record<string, unknown>>> {
  if (!input.sessionIds.length) return []
  return await ctx.sql<Array<Record<string, unknown>>>`
    select external_session_id, content_hash, observed_at, turn_count, message_count, total_tokens,
           agent_tool, title, s.created_at, model_id, source_format, parent_external_session_id, r.sha256 as source_digest
    from ${table(ctx.sql, 'sessions')} s
    left join ${table(ctx.sql, 'ingest_receipts')} r
      on r.tenant = s.tenant and r.channel = 'session-source' and r.idempotency_key = s.external_session_id
    where s.tenant = ${ctx.tenant} and user_id = ${input.userId}
      and external_session_id in ${ctx.sql(input.sessionIds)}`
}

export async function listTurns(ctx: SqlStoreContext, sessionId: string, limit: number): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select turn_number, turn_id, started_at, ended_at, duration_ms, end_reason
    from ${table(ctx.sql, 'session_turns')} where tenant = ${ctx.tenant} and session_id = ${sessionId}
    order by turn_number limit ${limit}`
}

export async function listEvents(
  ctx: SqlStoreContext,
  input: { sessionId: string; limit: number; offset: number; eventType?: string; fromSequence?: number; toSequence?: number },
): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select sequence, event_id, event_type, turn_id, operation_id, actor_kind, actor_role, occurred_at, monotonic_ns,
           tool_name, tool_kind, duration_ms, outcome, output_tokens, input_tokens
    from ${table(ctx.sql, 'trajectory_events')}
    where tenant = ${ctx.tenant} and session_id = ${input.sessionId}
      ${input.eventType === undefined ? ctx.sql`` : ctx.sql`and event_type = ${input.eventType}`}
      ${input.fromSequence === undefined ? ctx.sql`` : ctx.sql`and sequence >= ${input.fromSequence}`}
      ${input.toSequence === undefined ? ctx.sql`` : ctx.sql`and sequence <= ${input.toSequence}`}
    order by sequence limit ${input.limit} offset ${input.offset}`
}

export async function listBatches(ctx: SqlStoreContext, sessionId: string, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select batch_id, generation, first_event_sequence, last_event_sequence, event_count, unparsed_count, gap_count,
           completeness_state, processing_state, payload_sha256, payload_size, observed_at
    from ${table(ctx.sql, 'event_batches')} where tenant = ${ctx.tenant} and session_id = ${sessionId}
    order by observed_at desc limit ${limit} offset ${offset}`
}

export async function getSessionOwnerForRead(ctx: SqlStoreContext, sessionId: string): Promise<{ userId: string; generation: number } | undefined> {
  const rows = await ctx.sql<Array<{ userId: string; generation: number }>>`
    select user_id as "userId", generation from ${table(ctx.sql, 'sessions')}
    where tenant = ${ctx.tenant} and external_session_id = ${sessionId}`
  return rows[0]
}

export async function listInternalSessions(
  ctx: SqlStoreContext,
  input: {
    userIds: string[]
    timeField: 'observedAt' | 'createdAt'
    from?: string
    to?: string
    cursorAt?: string
    cursorId?: string
    filters: { agentProfile?: string; modelProvider?: string; modelId?: string; parentSessionId?: string; captureState?: 'ok' | 'failed'; bodyState?: string; repositoryIdentity?: string }
    limit: number
  },
): Promise<Array<Record<string, unknown>>> {
  const order = input.timeField === 'createdAt' ? ctx.sql`coalesce(s.created_at, s.observed_at)` : ctx.sql`s.observed_at`
  if (!input.userIds.length) return []
  const { sql } = ctx
  const sortAt = sql.dialect === 'postgres' ? sql`to_char((${order}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
    : sql.dialect === 'mysql' ? sql`date_format(${order}, '%Y-%m-%dT%H:%i:%s.%fZ')` : order
  const cursor = input.cursorAt === undefined || input.cursorId === undefined ? ctx.sql`` : ctx.sql`
    and (${order} < ${instant(ctx.sql, input.cursorAt)} or (${order} = ${instant(ctx.sql, input.cursorAt)} and s.external_session_id < ${input.cursorId}))`
  return await ctx.sql<Array<Record<string, unknown>>>`
    select s.external_session_id, s.user_id, s.generation, s.title, s.agent_profile, s.model_provider, s.model_id,
           s.created_at, s.updated_at, s.observed_at, s.parent_external_session_id,
           s.turn_count, s.message_count, s.total_tokens, s.schema_version, s.producer_version,
           s.snapshot_state, s.snapshot_sha256, s.snapshot_size, s.snapshot_ref, s.content_hash,
           s.body_state, s.body_checked_at, s.archived_at, s.repository_identities,
           ${sortAt} as sort_at,
           (select count(*) from ${table(ctx.sql, 'trajectory_events')} e where e.tenant = s.tenant and e.session_id = s.external_session_id)${intCast(ctx.sql)} as event_count
    from ${table(ctx.sql, 'sessions')} s
    where s.tenant = ${ctx.tenant}
      and s.user_id in ${ctx.sql(input.userIds)}
      ${input.from === undefined ? ctx.sql`` : ctx.sql`and ${order} >= ${instant(ctx.sql, input.from)}`}
      ${input.to === undefined ? ctx.sql`` : ctx.sql`and ${order} < ${instant(ctx.sql, input.to)}`}
      ${cursor}
      ${input.filters.agentProfile === undefined ? ctx.sql`` : ctx.sql`and s.agent_profile = ${input.filters.agentProfile}`}
      ${input.filters.modelProvider === undefined ? ctx.sql`` : ctx.sql`and s.model_provider = ${input.filters.modelProvider}`}
      ${input.filters.modelId === undefined ? ctx.sql`` : ctx.sql`and s.model_id = ${input.filters.modelId}`}
      ${input.filters.parentSessionId === undefined ? ctx.sql`` : ctx.sql`and s.parent_external_session_id = ${input.filters.parentSessionId}`}
      ${input.filters.captureState === undefined ? ctx.sql`` : ctx.sql`and s.snapshot_state = ${input.filters.captureState === 'ok' ? 'ok' : 'unsupported'}`}
      ${input.filters.bodyState === undefined ? ctx.sql`` : ctx.sql`and s.body_state = ${input.filters.bodyState}`}
      ${repositoryFilter(ctx.sql, input.filters.repositoryIdentity)}
    order by ${order} desc, s.external_session_id desc
    limit ${input.limit}`
}

export async function listEventGenerations(
  ctx: SqlStoreContext,
  sessionId: string,
): Promise<Array<{ generation: number; eventCount: number; firstSequence: number | null; lastSequence: number | null; batchCount: number; windowCount: number }>> {
  const events = await ctx.sql<Array<{ generation: number; event_count: number; first_sequence: string | number | null; last_sequence: string | number | null }>>`
    select generation, count(*)${intCast(ctx.sql)} as event_count, min(sequence) as first_sequence, max(sequence) as last_sequence
    from ${table(ctx.sql, 'trajectory_events')} where tenant = ${ctx.tenant} and session_id = ${sessionId}
    group by generation`
  const batches = await ctx.sql<Array<{ generation: number; batch_count: number; window_count: number }>>`
    select generation, count(*)${intCast(ctx.sql)} as batch_count, count(distinct payload_sha256)${intCast(ctx.sql)} as window_count
    from ${table(ctx.sql, 'event_batches')} where tenant = ${ctx.tenant} and session_id = ${sessionId}
    group by generation`
  const byGeneration = new Map(batches.map(row => [row.generation, row]))
  const generations = new Set([...events.map(row => row.generation), ...batches.map(row => row.generation)])
  return [...generations].sort((left, right) => right - left).map(generation => {
    const event = events.find(row => row.generation === generation)
    const batch = byGeneration.get(generation)
    return {
      generation,
      eventCount: Number(event?.event_count ?? 0),
      firstSequence: event?.first_sequence === null || event?.first_sequence === undefined ? null : Number(event.first_sequence),
      lastSequence: event?.last_sequence === null || event?.last_sequence === undefined ? null : Number(event.last_sequence),
      batchCount: Number(batch?.batch_count ?? 0),
      windowCount: Number(batch?.window_count ?? 0),
    }
  })
}

export async function listEventBatchesForStream(ctx: SqlStoreContext, sessionId: string, generation: number): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select batch_id, generation, first_event_sequence, last_event_sequence, event_count, unparsed_count, gap_count,
           completeness_state, processing_state, payload_sha256, payload_size, observed_at
    from ${table(ctx.sql, 'event_batches')} where tenant = ${ctx.tenant} and session_id = ${sessionId} and generation = ${generation}
    order by first_event_sequence, batch_id`
}

export async function listInternalEventRows(
  ctx: SqlStoreContext,
  input: {
    sessionId: string
    generation: number
    eventTypes?: string[]
    fromSequence?: number
    toSequence?: number
    batchId?: string
    cursorSequence?: number
    limit: number
  },
): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select sequence, event_id, event_type, turn_id, operation_id, actor_kind, actor_role, occurred_at, monotonic_ns,
           tool_name, tool_kind, duration_ms, outcome, output_tokens, input_tokens, batch_id
    from ${table(ctx.sql, 'trajectory_events')}
    where tenant = ${ctx.tenant} and session_id = ${input.sessionId} and generation = ${input.generation}
      ${input.eventTypes === undefined ? ctx.sql`` : input.eventTypes.length ? ctx.sql`and event_type in ${ctx.sql(input.eventTypes)}` : ctx.sql`and 1=0`}
      ${input.fromSequence === undefined ? ctx.sql`` : ctx.sql`and sequence >= ${input.fromSequence}`}
      ${input.toSequence === undefined ? ctx.sql`` : ctx.sql`and sequence <= ${input.toSequence}`}
      ${input.batchId === undefined ? ctx.sql`` : ctx.sql`and batch_id = ${input.batchId}`}
      ${input.cursorSequence === undefined ? ctx.sql`` : ctx.sql`and sequence > ${input.cursorSequence}`}
    order by sequence limit ${input.limit}`
}

export async function getEventBatchForRead(ctx: SqlStoreContext, batchId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    select batch_id, session_id, generation, first_event_sequence, last_event_sequence, event_count,
           completeness_state, processing_state, payload_sha256, payload_size, payload_ref, observed_at
    from ${table(ctx.sql, 'event_batches')} where tenant = ${ctx.tenant} and batch_id = ${batchId}`
  return rows[0]
}

export async function stats(ctx: SqlStoreContext, input: { from: string; to: string; userId?: string }): Promise<Array<Record<string, unknown>>> {
  const { sql } = ctx
  const day = (column: 'observed_at' | 'e.occurred_at' | 'b.observed_at') => {
    const value = sql.unsafe(column)
    if (sql.dialect === 'sqlite') return sql`substr(${value}, 1, 10)`
    return sql.dialect === 'postgres' ? sql`date_trunc('day', ${value})` : sql`date(${value})`
  }
  const bucket = sql.dialect === 'postgres' ? sql`to_char(se.day, 'YYYY-MM-DD')`
    : sql.dialect === 'mysql' ? sql`date_format(se.day, '%Y-%m-%d')` : sql`se.day`
  const rows = await ctx.sql<Array<Record<string, unknown>>>`
    with win as (
      select external_session_id, turn_count, ${day('observed_at')} as day
      from ${table(ctx.sql, 'sessions')}
      where tenant = ${ctx.tenant} and observed_at >= ${instant(ctx.sql, input.from)} and observed_at <= ${instant(ctx.sql, input.to)}
        ${input.userId === undefined ? ctx.sql`` : ctx.sql`and user_id = ${input.userId}`}
    ),
    se as (select day, count(*)${intCast(ctx.sql)} as sessions, coalesce(sum(turn_count), 0)${intCast(ctx.sql)} as turns from win group by day),
    ev as (
      select ${day('e.occurred_at')} as day, count(*)${intCast(ctx.sql)} as events
      from ${table(ctx.sql, 'trajectory_events')} e join win on win.external_session_id = e.session_id
      where e.tenant = ${ctx.tenant} and e.occurred_at is not null group by 1
    ),
    ba as (
      select ${day('b.observed_at')} as day, coalesce(sum(b.gap_count), 0)${intCast(ctx.sql)} as gaps, coalesce(sum(b.unparsed_count), 0)${intCast(ctx.sql)} as unparsed
      from ${table(ctx.sql, 'event_batches')} b join win on win.external_session_id = b.session_id
      where b.tenant = ${ctx.tenant} group by 1
    )
    select ${bucket} as bucket, se.sessions, se.turns,
           coalesce(ev.events, 0) as events, coalesce(ba.gaps, 0) as gaps, coalesce(ba.unparsed, 0) as unparsed
    from se
    left join ev on ev.day = se.day
    left join ba on ba.day = se.day
    order by se.day desc
    limit 60`
  return rows.map(row => ({
    bucket: row.bucket, sessions: Number(row.sessions), turns: Number(row.turns), events: Number(row.events),
    gaps: Number(row.gaps), unparsed: Number(row.unparsed),
  }))
}

export async function snapshot(ctx: SqlStoreContext): Promise<Record<string, unknown>> {
  const rows = await ctx.sql<Array<{ sessions: number; events: number; batches: number; archives: number; rollbacks: number; objectsVerified: number; objectsPending: number }>>`
    select (select count(*) from ${table(ctx.sql, 'sessions')} where tenant = ${ctx.tenant})${intCast(ctx.sql)} as sessions,
           (select count(*) from ${table(ctx.sql, 'trajectory_events')} where tenant = ${ctx.tenant})${intCast(ctx.sql)} as events,
           (select count(*) from ${table(ctx.sql, 'event_batches')} where tenant = ${ctx.tenant})${intCast(ctx.sql)} as batches,
           (select count(*) from ${table(ctx.sql, 'sessions')} where tenant = ${ctx.tenant} and archived_at is not null)${intCast(ctx.sql)} as archives,
           (select count(*) from ${table(ctx.sql, 'session_rollbacks')} where tenant = ${ctx.tenant})${intCast(ctx.sql)} as rollbacks,
           (select count(*) from ${table(ctx.sql, 'object_registry')} where tenant = ${ctx.tenant} and state = 'verified')${intCast(ctx.sql)} as "objectsVerified",
           (select count(*) from ${table(ctx.sql, 'object_registry')} where tenant = ${ctx.tenant} and state = 'pending')${intCast(ctx.sql)} as "objectsPending"`
  const row = rows[0]
  return {
    tenant: ctx.tenant,
    ...(row === undefined ? {} : {
      sessions: row.sessions, events: row.events, batches: row.batches,
      archives: row.archives, rollbacks: row.rollbacks, objectsVerified: row.objectsVerified, objectsPending: row.objectsPending,
    }),
  }
}

export async function lookupSessionsMetadata(
  ctx: SqlStoreContext,
  input: { sessionIds: string[]; userId?: string },
): Promise<Array<{ sessionId: string; userId: string; title?: string; repositoryIdentities: string[] }>> {
  if (!input.sessionIds.length) return []
  const rows = await ctx.sql<Array<{ external_session_id: string; user_id: string; title: string | null; repository_identities: string[] | null }>>`
    select external_session_id, user_id, title, repository_identities
    from ${table(ctx.sql, 'sessions')}
    where tenant = ${ctx.tenant}
      and external_session_id in ${ctx.sql(input.sessionIds)}
      ${input.userId === undefined ? ctx.sql`` : ctx.sql`and user_id = ${input.userId}`}`
  return rows.map(row => ({
    sessionId: String(row.external_session_id),
    userId: String(row.user_id),
    ...(row.title === null || row.title === undefined ? {} : { title: String(row.title) }),
    repositoryIdentities: Array.isArray(row.repository_identities) ? row.repository_identities.map(String) : [],
  }))
}

export async function matchedUserRepositoryIdentities(
  ctx: SqlStoreContext,
  input: { userId: string; repositoryIdentities: string[] },
): Promise<string[]> {
  if (!input.repositoryIdentities.length) return []
  const matched: string[] = []
  for (const identity of input.repositoryIdentities) {
    const rows = await ctx.sql<Array<{ external_session_id: string }>>`
      select external_session_id from ${table(ctx.sql, 'sessions')} s
      where s.tenant = ${ctx.tenant} and s.user_id = ${input.userId} ${repositoryFilter(ctx.sql, identity)}
      limit 1`
    if (rows.length > 0) matched.push(identity)
  }
  return matched
}
