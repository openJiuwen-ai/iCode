// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TransactionSql } from './sql-client.js'
import { asDate, asInt, asText, table, type ReceiptOutcome, type SqlStoreContext, upsert } from '@icode-teams/internal-data-tools/sql'
import { type AdoptionInput } from './sql-core.js'

export async function assertLocalIdentityOwner(
  transaction: TransactionSql,
  tenant: string,
  localIdentity: string,
  userId: string,
): Promise<void> {
  const existing = await transaction<Array<{ user_id: string }>>`
    select user_id from ${table(transaction, 'repository_registry')}
    where tenant = ${tenant} and local_identity = ${localIdentity}
    ${transaction.dialect === 'sqlite' ? transaction`` : transaction`for update`}`
  const owner = existing[0]?.user_id
  if (owner !== undefined && owner !== 'unknown' && owner !== userId) {
    throw Object.assign(new Error('repository_identity_owned_by_another_user'), { status: 403 })
  }
}

export async function putAdoption(
  ctx: SqlStoreContext,
  input: AdoptionInput,
): Promise<{ outcome: ReceiptOutcome; items: number; adoptedLines: number }> {
  const adoptedLines = input.items.reduce((sum, item) => sum + (asInt(item.adoptedLines) ?? 0), 0)
  const outcome = await ctx.receipt(
    'adoption',
    `${input.repositoryIdentity}:${input.commit.sha}:${input.digest}`,
    input.digest,
    async transaction => {
      let generation: number | string | undefined
      if (transaction.dialect !== 'postgres') {
        await transaction`
          insert into ${table(transaction, 'analytics_evidence_clock')} (tenant, generation) values (${ctx.tenant}, 1)
          ${transaction.dialect === 'mysql' ? transaction`on duplicate key update generation = generation + 1`
            : transaction`on conflict (tenant) do update set generation = generation + 1`}`
        const rows = await transaction<Array<{ generation: number | string }>>`
          select generation from ${table(transaction, 'analytics_evidence_clock')} where tenant = ${ctx.tenant}`
        generation = rows[0].generation
      }
      const bindings = table(transaction, 'commit_bindings')
      await transaction`
        insert into ${bindings} (tenant, repository_identity, commit_sha, parent_sha, tree_sha, user_id, observed_at)
        values (${ctx.tenant}, ${input.repositoryIdentity}, ${input.commit.sha}, ${input.commit.parentSha ?? null},
          ${input.commit.treeSha}, ${input.userId}, ${asDate(input.observedAt) ?? new Date()})
        ${transaction.dialect === 'mysql' ? transaction`
          as incoming on duplicate key update
            user_id = if(${bindings}.user_id = 'unknown', incoming.user_id, ${bindings}.user_id)` : transaction`
          on conflict (tenant, repository_identity, commit_sha) do update set
            user_id = case when ${bindings}.user_id = 'unknown' then excluded.user_id else ${bindings}.user_id end`}`
      if (transaction.dialect === 'postgres') {
        await transaction`select pg_advisory_xact_lock(hashtext(${ctx.tenant}), hashtext(${`${input.repositoryIdentity}:${input.commit.sha}`}))`
      }
      const evidence = table(transaction, 'adoption_evidence')
      const observedAt = asDate(input.observedAt) ?? new Date()
      for (const item of input.items) {
        const path = asText(item.path)
        const sessionId = asText(item.sessionId)
        if (!path || !sessionId) continue
        const adopted = asInt(item.adoptedLines) ?? 0
        const diffAdded = asInt(item.diffAddedLines)
        if (diffAdded !== null && adopted > diffAdded) {
          throw Object.assign(new Error(`采纳行数超过新增行数：${path}（${adopted} > ${diffAdded}）`), { status: 400 })
        }
        const ranges = Array.isArray(item.adoptedRanges) ? item.adoptedRanges : []
        let coveredLines = 0
        for (const range of ranges) {
          if (!Array.isArray(range) || range.length !== 2) throw Object.assign(new Error(`采纳区间格式非法：${path}`), { status: 400 })
          const [start, end] = range as [unknown, unknown]
          if (typeof start !== 'number' || typeof end !== 'number' || start < 1 || end < start) {
            throw Object.assign(new Error(`采纳区间越界：${path}`), { status: 400 })
          }
          coveredLines += end - start + 1
        }
        if (coveredLines > adopted) {
          throw Object.assign(new Error(`采纳区间行数超过声明的采纳行数：${path}`), { status: 400 })
        }
        const turnId = asText(item.turnId) ?? ''
        const newer = await transaction<Array<{ present: number }>>`
          select 1 as present from ${evidence}
          where tenant = ${ctx.tenant} and repository_identity = ${input.repositoryIdentity}
            and commit_sha = ${input.commit.sha} and path = ${path} and observed_at > ${observedAt}
          limit 1`
        if (newer.length) continue
        await transaction`
          delete from ${evidence}
          where tenant = ${ctx.tenant} and repository_identity = ${input.repositoryIdentity}
            and commit_sha = ${input.commit.sha} and path = ${path}
            and observed_at <= ${observedAt}
            and (session_id <> ${sessionId} or turn_id <> ${turnId})`
        await transaction`
          insert into ${evidence} (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id,
            operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash,
            staged_blob_sha, evidence_digest, user_id, observed_at${generation === undefined ? transaction`` : transaction`, evidence_generation`})
          values (${ctx.tenant}, ${input.repositoryIdentity}, ${input.commit.sha}, ${path}, ${sessionId}, ${turnId},
            ${asText(item.toolCallId)}, ${asText(item.operation)}, ${asText(item.match) ?? 'file_exact'},
            ${asText(item.evidenceQuality) ?? 'derived'}, ${adopted}, ${diffAdded}, ${transaction.json(ranges as never)},
            ${asText(item.contentHash)}, ${asText(item.stagedBlobSha)}, ${input.digest}, ${input.userId},
            ${observedAt}${generation === undefined ? transaction`` : transaction`, ${generation}`})
          ${transaction.dialect === 'mysql' ? transaction`
            as incoming on duplicate key update
              created_at = if(not (${evidence}.evidence_digest <=> incoming.evidence_digest), now(6), ${evidence}.created_at),
              evidence_generation = if(not (${evidence}.evidence_digest <=> incoming.evidence_digest), incoming.evidence_generation, ${evidence}.evidence_generation),
              match_kind = incoming.match_kind, evidence_quality = incoming.evidence_quality,
              adopted_lines = incoming.adopted_lines, diff_added_lines = incoming.diff_added_lines,
              adopted_ranges = incoming.adopted_ranges, content_hash = incoming.content_hash,
              staged_blob_sha = incoming.staged_blob_sha, evidence_digest = incoming.evidence_digest,
              user_id = incoming.user_id, observed_at = incoming.observed_at` : transaction`
          on conflict (tenant, repository_identity, commit_sha, path, session_id, turn_id) do update set
            match_kind = excluded.match_kind, evidence_quality = excluded.evidence_quality,
            adopted_lines = excluded.adopted_lines, diff_added_lines = excluded.diff_added_lines,
            adopted_ranges = excluded.adopted_ranges, content_hash = excluded.content_hash,
            staged_blob_sha = excluded.staged_blob_sha, evidence_digest = excluded.evidence_digest,
            user_id = excluded.user_id, observed_at = excluded.observed_at,
            created_at = case when ${evidence}.evidence_digest is distinct from excluded.evidence_digest
              then excluded.created_at else ${evidence}.created_at end
            ${transaction.dialect === 'sqlite' ? transaction`
              , evidence_generation = case when ${evidence}.evidence_digest is distinct from excluded.evidence_digest
                then excluded.evidence_generation else ${evidence}.evidence_generation end` : transaction``}
          where ${evidence}.observed_at <= excluded.observed_at`}`
      }
    },
    async transaction => {
      await assertLocalIdentityOwner(transaction, ctx.tenant, input.repositoryIdentity, input.userId)
    },
  )
  return { outcome, items: input.items.length, adoptedLines }
}

export async function registerQuarantinedUnit(ctx: SqlStoreContext, input: { channel: string; sha256: string }): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'ingest_receipts')} (tenant, channel, idempotency_key, sha256, state)
    values (${ctx.tenant}, ${input.channel}, ${input.sha256}, ${input.sha256}, 'unsupported')
    ${upsert(ctx.sql, 'tenant, channel, idempotency_key')}`
}
