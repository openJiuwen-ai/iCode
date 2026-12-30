// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedSnapshotRef, SessionSnapshotLocator } from '@icode-teams/internal-session-ui/session-sharing'
import { clock, sha256Of, table, type SqlStoreContext, type TransactionSql } from '@icode-teams/internal-data-tools/sql'
import type { SessionArchiveManifest } from '../contract.js'
import { SCHEMA_VERSION, assertPortableAnalyticsSchema } from './schema.js'

export interface ObjectRegistryRow {
  sha256: string
  sizeBytes: number
  etag: string | null
  channel: string
  firstUserId: string
  state: 'pending' | 'verified' | 'superseded' | 'aborted'
  uploadId: string | null
  ticketExpiresAt: Date | null
  verifiedAt: Date | null
}

export interface BodyAnchor {
  ref?: SharedSnapshotRef
  sha256: string
  sizeBytes: number
  etag: string | null
}

export interface ObjectAnchorInput {
  source?: SessionSnapshotLocator
  ref?: SharedSnapshotRef
  sha256: string
  size: number
  etag?: string | null
}

export interface SessionIndexInput {
  sessionId: string
  generation: number
  contentHash: string
  userId: string
  sequence: number
  meta: Record<string, unknown>
  turns: Array<Record<string, unknown>>
  snapshot: ObjectAnchorInput
  repositoryIdentities: string[]
  agentTool?: string
  storageKey?: string
  sourceFormat?: string
}

export interface EventBatchInput {
  userId: string
  agentTool?: string
  storageKey?: string
  sessionId: string
  generation: number
  batchId: string
  sequence: number
  firstSequence: number
  lastSequence: number
  eventCount: number
  unparsedCount: number
  gapCount: number
  completeness: string
  payloadSha256: string
  payloadSize: number
  payloadEtag?: string | null
  payloadSource?: SessionSnapshotLocator
  payloadRef?: SharedSnapshotRef
  events: Array<Record<string, unknown>>
}

export interface SessionArchiveInput {
  sessionId: string
  generation: number
  branchId: string
  turn: number
  snapshot: ObjectAnchorInput
  codeChange: ObjectAnchorInput & { fileCount: number }
  capturedAt: string
  userId: string
  manifest: SessionArchiveManifest
}

export interface SessionRollbackInput {
  rollbackId: string
  sessionId: string
  occurredAt: string
  fromTurn: number
  toTurn: number
  oldBranchId?: string
  newBranchId?: string
  supersededFromSequence?: number
  supersededToSequence?: number
  superseded: ObjectAnchorInput
  codeChange: ObjectAnchorInput & { fileCount: number }
  manifest: SessionArchiveManifest
}

export interface WorkspaceStateInput {
  sessionId: string
  repositoryIdentity: string
  userId: string
  headSha?: string
  headTreeSha?: string
  branch?: string
  detached: boolean
  remoteKind: string
  stagedEntries: number
  worktreeEntries: number
  untrackedEntries: number
  omittedCount: number
  complete: boolean
  sessionStartedAt?: string
  capturedAt?: string
  captureDurationMs?: number
  ignored?: { count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> }
  body: ObjectAnchorInput
}

export interface AgentConfigInput {
  sessionId: string
  contentHash: string
  agentConfig: ObjectAnchorInput
  workspaceKind: string
  capturedAt: string
}

export interface SideQuestionEntryInput {
  entryKey: string
  contentHash: string
  createdAt: string
  question: string
  answer: string
  threadId?: string
  turnNumber?: number
  isMidTurn?: boolean
  lastItemId?: string
  capturedAt: string
}

export interface SideQuestionInput {
  sessionId: string
  userId: string
  entries: SideQuestionEntryInput[]
}

export async function probeStore(ctx: SqlStoreContext): Promise<{ ok: true; schemaVersion: number } | { ok: false; reason: string }> {
  try {
    if (ctx.sql.dialect !== 'postgres') {
      await assertPortableAnalyticsSchema(ctx.sql)
      return { ok: true, schemaVersion: SCHEMA_VERSION }
    }
    const rows = await ctx.sql<Array<{ version: number | null; eventReferenceReady: boolean | null; snapshotReferenceReady: boolean | null; snapshotCompatibilityReady: boolean; agentEnvironmentReady: boolean; workspaceIgnoredReady: boolean; sideQuestionReady: boolean; registryReady: boolean }>>`
      select (select schema_version from schema_meta where component = 'data-platform-server') as version,
        (select atttypid = 'jsonb'::regtype and not attnotnull
         from pg_attribute where attrelid = to_regclass('sessions')
           and attname = 'snapshot_ref' and not attisdropped) as "snapshotReferenceReady",
        (select atttypid = 'jsonb'::regtype and not attnotnull
         from pg_attribute where attrelid = to_regclass('event_batches')
           and attname = 'payload_ref' and not attisdropped) as "eventReferenceReady",
        exists (select 1 from pg_trigger
          where tgrelid = to_regclass('sessions') and tgname = 'data_platform_snapshot_reference_compatibility'
            and not tgisinternal and tgtype = 19 and tgenabled in ('O', 'A')
            and tgfoid = to_regprocedure('data_platform_clear_stale_snapshot_reference()')) as "snapshotCompatibilityReady",
        (to_regclass('agent_config_observations') is not null) as "agentEnvironmentReady",
        (select count(*) from pg_attribute
          where attrelid = to_regclass('workspace_states') and attname = 'ignored_captured' and not attisdropped) = 1
          as "workspaceIgnoredReady",
        (select count(*) from pg_attribute
          where attrelid = to_regclass('side_questions') and attname = 'entry_key' and not attisdropped) = 1
          as "sideQuestionReady",
        exists (select 1 from pg_constraint c where c.conrelid = to_regclass('object_registry') and c.contype = 'p'
            and (select array_agg(a.attname::text order by k.ord)
                 from unnest(c.conkey) with ordinality as k(attnum, ord)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) = array['tenant', 'sha256']) as "registryReady"`
    const version = rows[0]?.version
    if (version === null || version === undefined) return { ok: false, reason: 'schema_meta 中没有 data-platform-server 记录：主库迁移未执行' }
    if (version !== SCHEMA_VERSION) return { ok: false, reason: `schema_version 不匹配：库中为 ${version}，插件期望 ${SCHEMA_VERSION}` }
    if (rows[0]?.snapshotReferenceReady !== true) return { ok: false, reason: 'sessions.snapshot_ref 必须为可空 jsonb：主库迁移未执行或字段结构不匹配' }
    if (rows[0]?.eventReferenceReady !== true) return { ok: false, reason: 'event_batches.payload_ref 必须为可空 jsonb' }
    if (rows[0]?.snapshotCompatibilityReady !== true) return { ok: false, reason: 'sessions 快照引用兼容触发器缺失或未启用：主库迁移未执行或结构不匹配' }
    if (rows[0]?.agentEnvironmentReady !== true) return { ok: false, reason: 'agent_config_observations 缺失：主库迁移 11 未执行' }
    if (rows[0]?.workspaceIgnoredReady !== true) return { ok: false, reason: 'workspace_states.ignored_captured 缺失：主库迁移 12 未执行' }
    if (rows[0]?.sideQuestionReady !== true) return { ok: false, reason: 'side_questions 缺失：主库迁移 16 未执行' }
    if (!rows[0]?.registryReady) return { ok: false, reason: 'object_registry 主键不匹配：主库迁移 14 未执行' }
    return { ok: true, schemaVersion: version }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export function sessionSourceDigest(userId: string, agentTool?: string, storageKey?: string): string {
  return sha256Of(JSON.stringify([userId, agentTool ?? 'icode', storageKey ?? null]))
}

export async function supersedeUnreferencedObjects(transaction: TransactionSql, tenant: string, candidates: string[]): Promise<number> {
  const shas = [...new Set(candidates)].filter(sha => sha)
  if (!shas.length) return 0
  const rows = await transaction`
    update ${table(transaction, 'object_registry')} as r set state = 'superseded'
    where r.tenant = ${tenant} and r.state = 'verified' and r.sha256 in ${transaction(shas)}
      and not exists (
        select 1 from ${table(transaction, 'sessions')} s where s.tenant = r.tenant
          and (s.snapshot_sha256 = r.sha256 or s.code_change_sha256 = r.sha256))
      and not exists (
        select 1 from ${table(transaction, 'agent_config_observations')} o where o.tenant = r.tenant and o.content_sha256 = r.sha256)
      and not exists (
        select 1 from ${table(transaction, 'event_batches')} b where b.tenant = r.tenant and b.payload_sha256 = r.sha256)
      and not exists (
        select 1 from ${table(transaction, 'session_rollbacks')} rb where rb.tenant = r.tenant
          and (rb.superseded_sha256 = r.sha256 or rb.code_change_sha256 = r.sha256))
      and not exists (
        select 1 from ${table(transaction, 'workspace_states')} ws where ws.tenant = r.tenant and ws.body_sha256 = r.sha256)
    `
  return rows.count
}

export async function upsertSessionManifest(transaction: TransactionSql, tenant: string, sessionId: string, manifest: SessionArchiveManifest): Promise<void> {
  await transaction`
    insert into ${table(transaction, 'session_manifests')} (tenant, session_id, manifest, updated_at)
    values (${tenant}, ${sessionId}, ${transaction.json(manifest as never)}, ${clock(transaction)})
    ${transaction.dialect === 'mysql'
      ? transaction`as incoming on duplicate key update manifest = incoming.manifest, updated_at = incoming.updated_at`
      : transaction`on conflict (tenant, session_id) do update set manifest = excluded.manifest, updated_at = excluded.updated_at`}`
}
