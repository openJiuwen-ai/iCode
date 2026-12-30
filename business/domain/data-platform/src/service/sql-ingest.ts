// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TransactionSql } from './analytics-sql.js'
import { asDate, asInt, asText, clock, table, sha256Of, type ReceiptOutcome, type SqlStoreContext, upsert } from '@icode-teams/internal-data-tools/sql'
import {
  sessionSourceDigest,
  supersedeUnreferencedObjects,
  upsertSessionManifest,
  type AgentConfigInput,
  type EventBatchInput,
  type SessionArchiveInput,
  type SessionIndexInput,
  type SessionRollbackInput,
  type SideQuestionInput,
  type WorkspaceStateInput,
} from './sql-core.js'

async function nextSessionObservation(tx: TransactionSql, tenant: string): Promise<string> {
  const sessions = table(tx, 'sessions')
  if (tx.dialect === 'postgres') {
    await tx`select pg_advisory_xact_lock(hashtext('data-platform.sessions'), hashtext(${tenant}))`
    const [row] = await tx<Array<{ stamp: string }>>`
      select to_char(greatest(clock_timestamp(), max(observed_at) + interval '1 microsecond')
        at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stamp from ${sessions} where tenant = ${tenant}`
    return row.stamp
  }
  if (tx.dialect === 'mysql') {
    const marker = await tx`select component from ${table(tx, 'schema_meta')} where component = 'data-platform-server' for update`
    if (!marker.length) throw new Error('Missing analytics schema marker')
    const [row] = await tx<Array<{ stamp: string }>>`
      select date_format(greatest(now(6), coalesce(max(observed_at) + interval 1 microsecond, now(6))),
        '%Y-%m-%d %H:%i:%s.%f') as stamp from ${sessions} where tenant = ${tenant}`
    return row.stamp
  }
  const [row] = await tx<Array<{ latest: string | null; stamp: string }>>`
    select max(observed_at) as latest, ${clock(tx)} as stamp from ${sessions} where tenant = ${tenant}`
  if (row.latest === null || row.stamp > row.latest) return row.stamp
  const micros = Number(row.latest.slice(23, 26)) + 1
  if (micros === 1000) return new Date(Date.parse(row.latest) + 1).toISOString().replace('Z', '000Z')
  return row.latest.slice(0, 23) + String(micros).padStart(3, '0') + 'Z'
}

class SessionOwnerConflict extends Error {}

function checkSessionOwner(owner: Record<string, unknown> | undefined, input: SessionIndexInput | EventBatchInput): void {
  if (owner && (owner.user_id !== input.userId ||
      (owner.snapshot_state !== 'unsupported' && owner.agent_tool !== (input.agentTool ?? 'icode')))) {
    throw new SessionOwnerConflict()
  }
}

async function sessionReceipt(
  ctx: SqlStoreContext, input: SessionIndexInput | EventBatchInput, channel: 'session' | 'event-batch',
  key: string, hash: string, commit: (tx: TransactionSql) => Promise<void>,
): Promise<ReceiptOutcome> {
  const digest = sessionSourceDigest(input.userId, input.agentTool, input.storageKey)
  return ctx.receipt(channel, key, hash, commit, async tx => {
    const source = await ctx.recordReceipt(tx, 'session-source', input.sessionId, digest, true)
    if (source === 'conflict') {
      if (!input.storageKey) throw new SessionOwnerConflict()
      const bound = await tx`
        update ${table(tx, 'ingest_receipts')} set sha256 = ${digest}
        where tenant = ${ctx.tenant} and channel = 'session-source' and idempotency_key = ${input.sessionId}
          and sha256 = ${sessionSourceDigest(input.userId, input.agentTool)}`
      if (bound.count !== 1) throw new SessionOwnerConflict()
    }
    if (source === 'new') {
      const [owner] = await tx`
        select user_id, agent_tool, snapshot_state from ${table(tx, 'sessions')}
        where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId}`
      checkSessionOwner(owner, input)
    }
  }).catch((error: unknown) => {
    if (error instanceof SessionOwnerConflict) return 'conflict' as const
    throw error
  })
}

export async function putSession(ctx: SqlStoreContext, input: SessionIndexInput): Promise<ReceiptOutcome> {
  const meta = input.meta
  const sha = input.snapshot.sha256
  return sessionReceipt(ctx, input, 'session', `${input.sessionId}:${input.generation}:${input.contentHash}`, input.contentHash, async transaction => {
    const turns = [...input.turns].sort((a, b) => (asInt(a.turnNumber) ?? 0) - (asInt(b.turnNumber) ?? 0))
    for (const turn of turns) {
      const turnNumber = asInt(turn.turnNumber)
      if (turnNumber === null) continue
      await transaction`
        insert into ${table(transaction, 'session_turns')} (tenant, session_id, generation, turn_number, turn_id, started_at, ended_at, duration_ms, end_reason, observed_at)
        values (${ctx.tenant}, ${input.sessionId}, ${input.generation}, ${turnNumber}, ${asText(turn.turnId)},
          ${asDate(turn.startedAt)}, ${asDate(turn.endedAt)}, ${asInt(turn.durationMs)}, ${asText(turn.endReason)}, ${clock(transaction)})
        ${upsert(transaction, 'tenant, session_id, generation, turn_number', [
          'turn_id', 'started_at', 'ended_at', 'duration_ms', 'end_reason', 'observed_at',
        ])}`
    }
    const observedAt = await nextSessionObservation(transaction, ctx.tenant)
    const previous = await transaction<Array<{ snapshot_sha256: string | null; user_id: string; agent_tool: string; snapshot_state: string }>>`
      select snapshot_sha256, user_id, agent_tool, snapshot_state from ${table(transaction, 'sessions')}
      where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId}`
    checkSessionOwner(previous[0], input)
    await transaction`
      insert into ${table(transaction, 'sessions')} (tenant, external_session_id, generation, format_version, schema_version, producer_version,
        user_id, title, agent_profile, model_provider, model_id, created_at, updated_at, primary_cwd_digest,
        turn_count, message_count, total_tokens, parent_external_session_id, snapshot_state, snapshot_sha256,
        snapshot_size, snapshot_etag, snapshot_ref, content_hash, observed_at, repository_identities,
        agent_tool, source_format)
      values (${ctx.tenant}, ${input.sessionId}, ${input.generation}, ${asInt(meta.schemaVersion) ?? 1}, ${asInt(meta.schemaVersion) ?? 1},
        ${asText(meta.appVersion)}, ${input.userId}, ${asText(meta.title)}, ${asText(meta.agentProfile)}, ${asText(meta.modelProvider)},
        ${asText(meta.modelId)}, ${asDate(meta.createdAt)}, ${asDate(meta.updatedAt)}, ${asText(meta.primaryCwdDigest)},
        ${asInt(meta.turnCount) ?? 0}, ${asInt(meta.messageCount) ?? 0}, ${asInt(meta.totalTokens) ?? 0},
        ${asText(meta.parentSessionId)}, 'ok', ${sha}, ${input.snapshot.size}, ${input.snapshot.etag ?? null}, ${input.snapshot.ref ? transaction.json(JSON.parse(JSON.stringify(input.snapshot.ref))) : null},
        ${input.contentHash}, ${observedAt}, ${transaction.array(input.repositoryIdentities)},
        ${input.agentTool ?? 'icode'}, ${input.sourceFormat ?? null})
      ${upsert(transaction, 'tenant, external_session_id', [
          'generation', 'format_version', 'schema_version', 'producer_version', 'title', 'agent_profile',
          'model_provider', 'model_id', 'created_at', 'updated_at', 'primary_cwd_digest', 'parent_external_session_id',
          'turn_count', 'message_count', 'total_tokens', 'snapshot_sha256', 'snapshot_size', 'snapshot_etag',
          'snapshot_ref', 'snapshot_state', 'content_hash', 'observed_at', 'repository_identities',
          'agent_tool', 'source_format',
        ])}`
    const superseded = previous[0]?.snapshot_sha256
    if (superseded !== null && superseded !== undefined && superseded !== sha) {
      await supersedeUnreferencedObjects(transaction, ctx.tenant, [superseded])
    }
  })
}

export async function putAgentConfig(ctx: SqlStoreContext, input: AgentConfigInput): Promise<ReceiptOutcome> {
  return await ctx.receipt('agent-config', `agent-config:${input.sessionId}:${input.contentHash}`, input.contentHash, async transaction => {
    const capturedAt = new Date(input.capturedAt)
    if (Number.isNaN(capturedAt.getTime())) throw new Error('agent-config capturedAt must be an ISO-8601 timestamp')
    await transaction`
      insert into ${table(transaction, 'agent_config_observations')}
        (tenant, external_session_id, content_sha256, body_size_bytes, workspace_kind, captured_at)
      values (${ctx.tenant}, ${input.sessionId}, ${input.agentConfig.sha256}, ${input.agentConfig.size},
        ${input.workspaceKind}, ${capturedAt})
      ${upsert(transaction, 'tenant, external_session_id, content_sha256')}`
  })
}

export async function agentConfigObservations(
  ctx: SqlStoreContext,
  sessionId: string,
): Promise<Array<{ sha256: string; sizeBytes: number; workspaceKind: string; capturedAt: string }>> {
  const rows = await ctx.sql<Array<{ content_sha256: string; body_size_bytes: string | number; workspace_kind: string; captured_at: Date | string }>>`
    select content_sha256, body_size_bytes, workspace_kind, captured_at from ${table(ctx.sql, 'agent_config_observations')}
    where tenant = ${ctx.tenant} and external_session_id = ${sessionId}
    order by captured_at asc, content_sha256 asc`
  return rows.map(row => ({
    sha256: row.content_sha256,
    sizeBytes: Number(row.body_size_bytes),
    workspaceKind: row.workspace_kind,
    capturedAt: new Date(row.captured_at).toISOString(),
  }))
}

export async function putSideQuestions(ctx: SqlStoreContext, input: SideQuestionInput): Promise<ReceiptOutcome> {
  const batchDigest = sha256Of(JSON.stringify(input.entries.map(entry => [entry.entryKey, entry.contentHash, entry.capturedAt])))
  return await ctx.receipt('side-question', `side-question:${input.sessionId}:${batchDigest}`, batchDigest, async transaction => {
    const questions = table(transaction, 'side_questions')
    for (const entry of input.entries) {
      const createdAt = new Date(entry.createdAt)
      const capturedAt = new Date(entry.capturedAt)
      if (Number.isNaN(createdAt.getTime()) || Number.isNaN(capturedAt.getTime())) {
        throw new Error('side-question timestamps must be ISO-8601')
      }
      await transaction`
        insert into ${questions}
          (tenant, external_session_id, entry_key, created_at, question, answer, thread_id,
           turn_number, is_mid_turn, last_item_id, content_sha256, captured_at, user_id)
        values (${ctx.tenant}, ${input.sessionId}, ${entry.entryKey}, ${createdAt}, ${entry.question}, ${entry.answer},
          ${entry.threadId ?? null}, ${entry.turnNumber ?? null}, ${entry.isMidTurn ?? null}, ${entry.lastItemId ?? null},
          ${entry.contentHash}, ${capturedAt}, ${input.userId})
        ${transaction.dialect === 'mysql' ? transaction`
          as incoming on duplicate key update
            created_at = if(${questions}.captured_at <= incoming.captured_at, incoming.created_at, ${questions}.created_at),
            question = if(${questions}.captured_at <= incoming.captured_at, incoming.question, ${questions}.question),
            answer = if(${questions}.captured_at <= incoming.captured_at, incoming.answer, ${questions}.answer),
            thread_id = if(${questions}.captured_at <= incoming.captured_at, incoming.thread_id, ${questions}.thread_id),
            turn_number = if(${questions}.captured_at <= incoming.captured_at, incoming.turn_number, ${questions}.turn_number),
            is_mid_turn = if(${questions}.captured_at <= incoming.captured_at, incoming.is_mid_turn, ${questions}.is_mid_turn),
            last_item_id = if(${questions}.captured_at <= incoming.captured_at, incoming.last_item_id, ${questions}.last_item_id),
            content_sha256 = if(${questions}.captured_at <= incoming.captured_at, incoming.content_sha256, ${questions}.content_sha256),
            received_at = if(${questions}.captured_at <= incoming.captured_at, now(6), ${questions}.received_at),
            user_id = if(${questions}.captured_at <= incoming.captured_at, incoming.user_id, ${questions}.user_id),
            captured_at = greatest(${questions}.captured_at, incoming.captured_at)` : transaction`
        on conflict (tenant, external_session_id, entry_key) do update set
          created_at = excluded.created_at, question = excluded.question, answer = excluded.answer,
          thread_id = excluded.thread_id, turn_number = excluded.turn_number, is_mid_turn = excluded.is_mid_turn,
          last_item_id = excluded.last_item_id, content_sha256 = excluded.content_sha256,
          captured_at = excluded.captured_at, received_at = excluded.received_at, user_id = excluded.user_id
        where ${questions}.captured_at <= excluded.captured_at`}`
    }
  })
}

export async function sideQuestions(ctx: SqlStoreContext, sessionId: string): Promise<Array<Record<string, unknown>>> {
  return await ctx.sql<Array<Record<string, unknown>>>`
    select entry_key, created_at, question, answer, thread_id, turn_number, is_mid_turn, last_item_id,
      content_sha256, captured_at, user_id
    from ${table(ctx.sql, 'side_questions')}
    where tenant = ${ctx.tenant} and external_session_id = ${sessionId}
    order by created_at asc, entry_key asc`
}

export async function putEventBatch(ctx: SqlStoreContext, input: EventBatchInput): Promise<ReceiptOutcome> {
  return sessionReceipt(ctx, input, 'event-batch', `${input.sessionId}:${input.generation}:${input.firstSequence}-${input.lastSequence}:${input.payloadSha256}`,
    input.payloadSha256, async transaction => {
      const previous = await transaction<Array<{ payload_sha256: string | null }>>`
        select payload_sha256 from ${table(transaction, 'event_batches')} where tenant = ${ctx.tenant} and batch_id = ${input.batchId}`
      await transaction`
        insert into ${table(transaction, 'event_batches')} (tenant, session_id, batch_id, generation, client_sequence, first_event_sequence,
          last_event_sequence, event_count, unparsed_count, gap_count, completeness_state, processing_state,
          payload_sha256, payload_size, payload_etag, payload_ref, observed_at)
        values (${ctx.tenant}, ${input.sessionId}, ${input.batchId}, ${input.generation}, ${input.sequence},
          ${input.firstSequence}, ${input.lastSequence}, ${input.eventCount}, ${input.unparsedCount}, ${input.gapCount},
          ${input.completeness}, 'processed', ${input.payloadSha256}, ${input.payloadSize}, ${input.payloadEtag ?? null}, ${input.payloadRef ? transaction.json(JSON.parse(JSON.stringify(input.payloadRef))) : null}, ${clock(transaction)})
        ${upsert(transaction, 'tenant, batch_id', [
          'event_count', 'unparsed_count', 'gap_count', 'completeness_state', 'processing_state',
          'payload_sha256', 'payload_size', 'payload_etag', 'payload_ref', 'observed_at',
        ])}`
      for (const event of input.events) {
        const sequence = asInt(event.sequence)
        const eventType = asText(event.eventType)
        if (sequence === null || !eventType) continue
        await transaction`
          insert into ${table(transaction, 'trajectory_events')} (tenant, session_id, generation, sequence, batch_id, event_id, event_type, turn_id,
            operation_id, actor_kind, actor_role, occurred_at, monotonic_ns, tool_name, tool_kind, duration_ms, outcome,
            output_tokens, input_tokens)
          values (${ctx.tenant}, ${input.sessionId}, ${input.generation}, ${sequence}, ${input.batchId},
            ${asText(event.eventId)}, ${eventType}, ${asText(event.turnId)}, ${asText(event.operationId)},
            ${asText(event.actorKind)}, ${asText(event.actorRole)}, ${asDate(event.occurredAt)}, ${asInt(event.monotonicNs)},
            ${asText(event.toolName)}, ${asText(event.toolKind)}, ${asInt(event.durationMs)}, ${asText(event.outcome)},
            ${asInt(event.outputTokens)}, ${asInt(event.inputTokens)})
          ${upsert(transaction, 'tenant, session_id, generation, sequence')}`
      }
      const superseded = previous[0]?.payload_sha256
      if (superseded !== null && superseded !== undefined && superseded !== input.payloadSha256) {
        await supersedeUnreferencedObjects(transaction, ctx.tenant, [superseded])
      }
    })
}

export async function putSessionArchive(ctx: SqlStoreContext, input: SessionArchiveInput): Promise<ReceiptOutcome> {
  return await ctx.receipt('session-archive', `archive:${input.sessionId}:${input.generation}:${input.codeChange.sha256}`, input.codeChange.sha256, async transaction => {
    const observedAt = await nextSessionObservation(transaction, ctx.tenant)
    const previous = await transaction<Array<{ code_change_sha256: string | null }>>`
      select code_change_sha256 from ${table(transaction, 'sessions')} where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId}`
    await transaction`
      insert into ${table(transaction, 'sessions')} (tenant, external_session_id, user_id, content_hash, snapshot_sha256, snapshot_size, snapshot_etag, snapshot_ref, observed_at)
      values (${ctx.tenant}, ${input.sessionId}, ${input.userId}, ${input.snapshot.sha256}, ${input.snapshot.sha256},
        ${input.snapshot.size}, ${input.snapshot.etag ?? null}, ${input.snapshot.ref ? transaction.json(JSON.parse(JSON.stringify(input.snapshot.ref))) : null}, ${observedAt})
      ${upsert(transaction, 'tenant, external_session_id')}`
    await transaction`
      update ${table(transaction, 'sessions')} set code_change_sha256 = ${input.codeChange.sha256}, code_change_size = ${input.codeChange.size},
        code_change_etag = ${input.codeChange.etag ?? null}, archived_at = ${asDate(input.capturedAt) ?? new Date()}
      where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId}`
    await upsertSessionManifest(transaction, ctx.tenant, input.sessionId, input.manifest)
    const superseded = previous[0]?.code_change_sha256
    if (superseded !== null && superseded !== undefined && superseded !== input.codeChange.sha256) {
      await supersedeUnreferencedObjects(transaction, ctx.tenant, [superseded])
    }
  })
}

export async function putSessionRollback(ctx: SqlStoreContext, input: SessionRollbackInput): Promise<ReceiptOutcome> {
  return await ctx.receipt('session-rollback', input.rollbackId, input.codeChange.sha256, async transaction => {
    await transaction`
      insert into ${table(transaction, 'session_rollbacks')} (tenant, rollback_id, session_id, occurred_at, from_turn, to_turn,
        old_branch_id, new_branch_id, superseded_from_sequence, superseded_to_sequence, superseded_sha256,
        superseded_size, superseded_etag, code_change_sha256, code_change_size, code_change_etag)
      values (${ctx.tenant}, ${input.rollbackId}, ${input.sessionId}, ${asDate(input.occurredAt) ?? new Date()},
        ${input.fromTurn}, ${input.toTurn}, ${input.oldBranchId ?? null}, ${input.newBranchId ?? null},
        ${input.supersededFromSequence ?? null}, ${input.supersededToSequence ?? null},
        ${input.superseded.sha256}, ${input.superseded.size}, ${input.superseded.etag ?? null},
        ${input.codeChange.sha256}, ${input.codeChange.size}, ${input.codeChange.etag ?? null})
      ${upsert(transaction, 'tenant, rollback_id')}`
    await upsertSessionManifest(transaction, ctx.tenant, input.sessionId, input.manifest)
  })
}

export async function registerQuarantinedUnit(ctx: SqlStoreContext, input: { channel: string; sha256: string }): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'ingest_receipts')} (tenant, channel, idempotency_key, sha256, state)
    values (${ctx.tenant}, ${input.channel}, ${input.sha256}, ${input.sha256}, 'unsupported')
    ${upsert(ctx.sql, 'tenant, channel, idempotency_key')}`
}

export async function markSessionUnsupported(
  ctx: SqlStoreContext,
  input: { sessionId: string; generation: number; contentHash: string; userId: string },
): Promise<void> {
  await ctx.sql.begin(async tx => {
    const observedAt = await nextSessionObservation(tx, ctx.tenant)
    await tx`
      insert into ${table(tx, 'sessions')} (tenant, external_session_id, generation, user_id, content_hash, snapshot_state, observed_at)
      values (${ctx.tenant}, ${input.sessionId}, ${input.generation}, ${input.userId}, ${input.contentHash}, 'unsupported', ${observedAt})
      ${upsert(tx, 'tenant, external_session_id')}`
  })
}

export async function markBatchUnsupported(
  ctx: SqlStoreContext,
  input: { sessionId: string; batchId: string; generation: number; clientSequence: number; firstSequence: number; lastSequence: number; eventCount: number; unparsedCount: number; gapCount: number },
): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'event_batches')} (tenant, session_id, batch_id, generation, client_sequence, first_event_sequence,
      last_event_sequence, event_count, unparsed_count, gap_count, completeness_state, processing_state)
    values (${ctx.tenant}, ${input.sessionId}, ${input.batchId}, ${input.generation}, ${input.clientSequence},
      ${input.firstSequence}, ${input.lastSequence}, ${input.eventCount}, ${input.unparsedCount}, ${input.gapCount},
      'unknown', 'unsupported')
    ${upsert(ctx.sql, 'tenant, batch_id')}`
}

export async function putWorkspaceState(ctx: SqlStoreContext, input: WorkspaceStateInput): Promise<ReceiptOutcome> {
  return await ctx.receipt('workspace-state', `${input.sessionId}:${input.repositoryIdentity}:${input.body.sha256}`, input.body.sha256, async transaction => {
    const previous = await transaction<Array<{ body_sha256: string | null }>>`
      select body_sha256 from ${table(transaction, 'workspace_states')}
      where tenant = ${ctx.tenant} and external_session_id = ${input.sessionId} and repository_identity = ${input.repositoryIdentity}`
    await transaction`
      insert into ${table(transaction, 'workspace_states')} (tenant, external_session_id, repository_identity, head_sha, head_tree_sha, branch, detached,
        remote_kind, staged_entries, worktree_entries, untracked_entries, omitted_count, complete, session_started_at,
        captured_at, capture_duration_ms, ignored_count, ignored_truncated, ignored_entries, ignored_captured,
        body_sha256, body_size_bytes, body_etag, user_id)
      values (${ctx.tenant}, ${input.sessionId}, ${input.repositoryIdentity}, ${input.headSha ?? null}, ${input.headTreeSha ?? null},
        ${input.branch ?? null}, ${input.detached}, ${input.remoteKind}, ${input.stagedEntries}, ${input.worktreeEntries},
        ${input.untrackedEntries}, ${input.omittedCount}, ${input.complete}, ${asDate(input.sessionStartedAt)},
        ${asDate(input.capturedAt) ?? new Date()}, ${input.captureDurationMs ?? null},
        ${input.ignored?.count ?? 0}, ${input.ignored?.truncated ?? false},
        ${transaction.json((input.ignored?.entries ?? []) as never)}, ${input.ignored !== undefined},
        ${input.body.sha256}, ${input.body.size},
        ${input.body.etag ?? null}, ${input.userId})
      ${upsert(transaction, 'tenant, external_session_id, repository_identity', [
          'head_sha', 'head_tree_sha', 'branch', 'detached', 'remote_kind', 'staged_entries', 'worktree_entries',
          'untracked_entries', 'omitted_count', 'complete', 'session_started_at', 'captured_at',
          'capture_duration_ms', 'body_sha256', 'body_size_bytes', 'body_etag',
        ])}`
    const superseded = previous[0]?.body_sha256
    if (superseded !== null && superseded !== undefined && superseded !== input.body.sha256) {
      await supersedeUnreferencedObjects(transaction, ctx.tenant, [superseded])
    }
  })
}
