// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SqlStoreContext } from '@icode-teams/internal-data-tools/sql'
import {
  SCHEMA_COMPONENT,
  SCHEMA_MIGRATION_VERSION,
  SCHEMA_VERSION,
  assertPortableCodeAttributionSchema,
} from './schema.js'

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

export interface AdoptionInput {
  userId: string
  repositoryIdentity: string
  commit: { sha: string; parentSha?: string; treeSha: string }
  observedAt: string
  digest: string
  items: Array<Record<string, unknown>>
  totals: { matchedFiles: number; adoptedLines: number; unmatchedStagedFiles: number }
}

export async function probeStore(ctx: SqlStoreContext): Promise<{ ok: true; schemaVersion: number } | { ok: false; reason: string }> {
  try {
    if (ctx.sql.dialect !== 'postgres') {
      await assertPortableCodeAttributionSchema(ctx.sql)
      return { ok: true, schemaVersion: SCHEMA_VERSION }
    }
    const rows = await ctx.sql<Array<{
      version: number | null
      migrationReady: boolean
      adoptionUser: boolean
      commitUser: boolean
      findingsCurrent: boolean
      registryReady: boolean
    }>>`
      select
        (select schema_version from schema_meta where component = ${SCHEMA_COMPONENT}) as version,
        exists (select 1 from schema_migrations where component = ${SCHEMA_COMPONENT} and migration_version = ${SCHEMA_MIGRATION_VERSION}) as "migrationReady",
        (select count(*) from pg_attribute
          where attrelid = to_regclass('adoption_evidence') and attname = 'user_id' and not attisdropped) = 1 as "adoptionUser",
        (select count(*) from pg_attribute
          where attrelid = to_regclass('commit_bindings') and attname = 'user_id' and not attisdropped) = 1 as "commitUser",
        (to_regclass('attribution_findings_current') is not null) as "findingsCurrent",
        exists (select 1 from pg_constraint c where c.conrelid = to_regclass('object_registry') and c.contype = 'p'
          and (select array_agg(a.attname::text order by k.ord)
               from unnest(c.conkey) with ordinality as k(attnum, ord)
               join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) = array['tenant', 'sha256']) as "registryReady"`
    const row = rows[0]
    if (row?.version === null || row?.version === undefined) {
      return { ok: false, reason: `schema_meta 中没有 ${SCHEMA_COMPONENT} 记录：主库迁移未执行` }
    }
    if (row.version !== SCHEMA_VERSION) {
      return { ok: false, reason: `schema_version 不匹配：库中为 ${row.version}，插件期望 ${SCHEMA_VERSION}` }
    }
    if (!row.migrationReady) {
      return { ok: false, reason: `schema_migrations 中缺少迁移版本 ${SCHEMA_MIGRATION_VERSION}` }
    }
    if (!row.adoptionUser) return { ok: false, reason: 'adoption_evidence.user_id 缺失' }
    if (!row.commitUser) return { ok: false, reason: 'commit_bindings.user_id 缺失' }
    if (!row.findingsCurrent) return { ok: false, reason: 'attribution_findings_current 索引缺失' }
    if (!row.registryReady) return { ok: false, reason: 'object_registry 主键不匹配' }
    return { ok: true, schemaVersion: row.version }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
