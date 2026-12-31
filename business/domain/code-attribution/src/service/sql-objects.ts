// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clock, table, type SqlStoreContext } from '@icode-teams/internal-data-tools/sql'
import { type ObjectRegistryRow } from './sql-core.js'

export async function objectRegistryRows(ctx: SqlStoreContext, shas: string[]): Promise<Map<string, ObjectRegistryRow>> {
  const unique = [...new Set(shas)]
  if (!unique.length) return new Map()
  const rows = await ctx.sql<Array<{
    sha256: string
    size_bytes: string | number
    etag: string | null
    channel: string
    first_user_id: string
    state: string
    upload_id: string | null
    ticket_expires_at: Date | null
    verified_at: Date | null
  }>>`
    select sha256, size_bytes, etag, channel, first_user_id, state, upload_id, ticket_expires_at, verified_at
    from ${table(ctx.sql, 'object_registry')}
    where tenant = ${ctx.tenant} and sha256 in ${ctx.sql(unique)}`
  return new Map(rows.map(row => [row.sha256, {
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    etag: row.etag,
    channel: row.channel,
    firstUserId: row.first_user_id,
    state: row.state as ObjectRegistryRow['state'],
    uploadId: row.upload_id,
    ticketExpiresAt: row.ticket_expires_at,
    verifiedAt: row.verified_at,
  }]))
}

export async function upsertVerifiedObject(
  ctx: SqlStoreContext,
  input: { sha256: string; sizeBytes: number; channel: string; userId: string; etag: string; bodyBase64?: string },
): Promise<void> {
  await ctx.sql`
    insert into ${table(ctx.sql, 'object_registry')} (tenant, sha256, size_bytes, etag, channel, first_user_id, state, body_base64, verified_at, created_at)
    values (${ctx.tenant}, ${input.sha256}, ${input.sizeBytes}, ${input.etag}, ${input.channel}, ${input.userId},
      'verified', ${input.bodyBase64 ?? null}, ${clock(ctx.sql)}, ${clock(ctx.sql)})
    ${ctx.sql.dialect === 'mysql' ? ctx.sql`
      as incoming on duplicate key update
        state = 'verified', etag = incoming.etag, body_base64 = coalesce(incoming.body_base64, ${table(ctx.sql, 'object_registry')}.body_base64), verified_at = incoming.verified_at, size_bytes = incoming.size_bytes` : ctx.sql`
      on conflict (tenant, sha256) do update set
        state = 'verified', etag = excluded.etag, body_base64 = coalesce(excluded.body_base64, ${table(ctx.sql, 'object_registry')}.body_base64), verified_at = excluded.verified_at, size_bytes = excluded.size_bytes`}`
}

export async function readVerifiedObjectBody(ctx: SqlStoreContext, sha256: string): Promise<{ sizeBytes: number; bodyBase64: string } | undefined> {
  const rows = await ctx.sql<Array<{ size_bytes: string | number; body_base64: string | null }>>`
    select size_bytes, body_base64 from ${table(ctx.sql, 'object_registry')}
    where tenant = ${ctx.tenant} and sha256 = ${sha256} and state = 'verified' and body_base64 is not null`
  const row = rows[0]
  if (!row || row.body_base64 === null) return undefined
  return { sizeBytes: Number(row.size_bytes), bodyBase64: row.body_base64 }
}

export async function expirePendingObjects(ctx: SqlStoreContext): Promise<number> {
  const rows = await ctx.sql`
    update ${table(ctx.sql, 'object_registry')} set state = 'aborted'
    where tenant = ${ctx.tenant} and state = 'pending'
      and (ticket_expires_at is null or ticket_expires_at < ${clock(ctx.sql)})`
  return rows.count
}

export async function chargeContentQuota(
  ctx: SqlStoreContext,
  input: { userId: string; bytes: number; limit: number },
): Promise<{ allowed: boolean; served: number }> {
  return await ctx.sql.begin(async transaction => {
    const day = transaction.dialect === 'postgres'
      ? transaction`date_trunc('day', ${clock(transaction)})`
      : transaction.dialect === 'mysql'
        ? transaction`utc_date()`
        : transaction`date('now') || 'T00:00:00.000000Z'`
    const [window] = await transaction<Array<{ quota_day: Date | string }>>`select ${day} as quota_day`
    await transaction`
      insert into ${table(transaction, 'content_quota')} (tenant, user_id, window_start, bytes_served, denials)
      values (${ctx.tenant}, ${input.userId}, ${window.quota_day}, 0, 0)
      ${transaction.dialect === 'mysql' ? transaction`on duplicate key update tenant = tenant`
        : transaction`on conflict (tenant, user_id, window_start) do nothing`}`
    const target = transaction`tenant = ${ctx.tenant} and user_id = ${input.userId} and window_start = ${window.quota_day}`
    const [row] = await transaction<Array<{ bytes_served: string | number }>>`
      select bytes_served from ${table(transaction, 'content_quota')} where ${target}
      ${transaction.dialect === 'sqlite' ? transaction`` : transaction`for update`}`
    const served = Number(row.bytes_served)
    if (served + input.bytes > input.limit) {
      await transaction`update ${table(transaction, 'content_quota')} set denials = denials + 1 where ${target}`
      return { allowed: false, served }
    }
    await transaction`update ${table(transaction, 'content_quota')} set bytes_served = bytes_served + ${input.bytes} where ${target}`
    return { allowed: true, served: served + input.bytes }
  }) as { allowed: boolean; served: number }
}
