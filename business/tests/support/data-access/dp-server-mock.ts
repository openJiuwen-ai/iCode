// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'


export const dataPlatformTrustedEntryPath = '/components/data-platform-server/call'

export interface DataPlatformServerMockOptions {
  token: string
  pgUrl: string
  schema: string
  objectsRoot(): string
}

export interface DataPlatformServerMock {
  server: Server
  url: string
  port: number
  ensureSchema(): Promise<void>
  close(): Promise<void>
}

const fail = (status: number, message: string): Error => Object.assign(new Error(message), { status })

const identifier = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`data-platform mock requires a plain SQL identifier: ${name}`)
  return `"${name}"`
}

const microIso = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const scanSql = (schema: string): string => `with scan_window as (
  select observed_at from ${schema}.sessions
  where tenant = $1 and ${microIso('observed_at')} > $2
  order by observed_at, external_session_id limit $3
)
select s.tenant, s.external_session_id, s.format_version, s.user_id, s.team_id, s.team_path,
       s.model_id, s.created_at, s.updated_at, s.parent_external_session_id, s.snapshot_sha256, s.content_hash,
       s.total_tokens,
       ${microIso('s.observed_at')} as observed_at,
       s.repository_identities, o.size as object_size, o.channel as object_channel
from ${schema}.sessions s left join ${schema}.objects o on o.tenant = s.tenant and o.sha256 = s.snapshot_sha256
where s.tenant = $1
  and ${microIso('s.observed_at')} > $2
  and ${microIso('s.observed_at')} <= (select max(${microIso('observed_at')}) from scan_window)
order by s.observed_at, s.external_session_id`

const schemaStatements = (schema: string): readonly string[] => [
  `create table if not exists ${schema}.objects (
     tenant text not null,
     sha256 text not null,
     channel text not null,
     size bigint not null,
     location text not null,
     integrity_state text not null default 'ok',
     created_at timestamptz not null default now(),
     deleted_at timestamptz,
     primary key (tenant, sha256)
   )`,
  `create table if not exists ${schema}.sessions (
     tenant text not null,
     external_session_id text not null,
     generation bigint not null default 0,
     format_version bigint,
     producer_version bigint,
     user_id text not null,
     team_id text not null,
     team_path text[] not null default '{}',
     team_resolution text,
     title text,
     model_provider text,
     model_id text,
     created_at text,
     updated_at text,
     primary_cwd_digest text,
     turn_count bigint not null default 0,
     message_count bigint not null default 0,
     total_tokens bigint not null default 0,
     parent_external_session_id text,
     snapshot_state text not null default 'ok',
     snapshot_sha256 text,
     content_hash text not null,
     observed_at timestamptz not null default now(),
     repository_identities text[] not null default '{}'
   )`,
]

export const createDataPlatformServerMock = async (options: DataPlatformServerMockOptions): Promise<DataPlatformServerMock> => {
  const schema = identifier(options.schema)
  const pool = new pg.Pool({ connectionString: options.pgUrl, max: 4 })
  const tickets = new Map<string, { location: string; expires: number }>()
  let origin: string
  pool.on('error', () => {})
  const query = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
    (await pool.query(sql, params as never[])).rows as Array<Record<string, unknown>>

  const ensureSchema = async (): Promise<void> => {
    await query(`create schema if not exists ${schema}`)
    for (const statement of schemaStatements(schema)) await query(statement)
  }

  const mapChange = (row: Record<string, unknown>): Record<string, unknown> => {
    const optional = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))
    const optionalInt = (value: unknown): number | undefined => {
      if (value === null || value === undefined) return undefined
      const parsed = Number(value)
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
    }
    const createdAt = optional(row.created_at)
    const updatedAt = optional(row.updated_at)
    const snapshotSha256 = optional(row.snapshot_sha256)
    const totalTokens = optionalInt(row.total_tokens)
    return {
      tenant: String(row.tenant),
      external_session_id: String(row.external_session_id),
      ...(optionalInt(row.format_version) === undefined ? {} : { format_version: optionalInt(row.format_version)! }),
      user_id: String(row.user_id),
      team_id: String(row.team_id),
      team_path: row.team_path as string[],
      ...(optional(row.model_id) === undefined ? {} : { model_id: optional(row.model_id)! }),
      ...(createdAt === undefined ? {} : { created_at: createdAt }),
      ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
      ...(optional(row.parent_external_session_id) === undefined ? {} : { parent_external_session_id: optional(row.parent_external_session_id)! }),
      ...(snapshotSha256 === undefined ? {} : { snapshot_sha256: snapshotSha256 }),
      content_hash: String(row.content_hash),
      observed_at: String(row.observed_at),
      repository_identities: row.repository_identities as string[],
      snapshot_bytes: row.object_size === null || row.object_size === undefined ? 0 : Number(row.object_size),
      snapshot_channel: optional(row.object_channel) ?? 'session',
      ...(totalTokens === undefined ? {} : { total_tokens: totalTokens }),
    }
  }

  const call = async (input: unknown): Promise<{ status: number; payload: unknown }> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'input must be an object')
    const action = (input as { action?: unknown }).action
    if (action === 'sessions.scan') {
      const cursor = (input as { cursor?: unknown }).cursor
      if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 64 || !Number.isFinite(Date.parse(cursor)))) throw fail(400, 'cursor must be an ISO-8601 timestamp')
      const limit = (input as { limit?: unknown }).limit
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200)) throw fail(400, 'limit must be an integer within 1..200')
      const since = cursor ?? '1970-01-01T00:00:00Z'
      const rows = await query(scanSql(schema), ['default', since, limit ?? 200])
      const changes = rows.map(mapChange)
      return { status: 200, payload: { changes, nextCursor: changes.length ? changes[changes.length - 1]!.observed_at : since } }
    }
    if (action === 'objects.locate') {
      const sha256 = (input as { sha256?: unknown }).sha256
      if (typeof sha256 !== 'string' || !sha256) throw fail(400, 'sha256 is required')
      const rows = await query(
        `select location, size from ${schema}.objects where tenant = $1 and sha256 = $2 and deleted_at is null`,
        ['default', sha256])
      const row = rows[0]
      if (row === undefined) return { status: 200, payload: { found: false } }
      const token = randomBytes(24).toString('hex'), expires = Date.now() + 60_000
      tickets.set(token, { location: String(row.location), expires })
      return { status: 200, payload: { found: true, sizeBytes: Number(row.size), ticket: {
        key: sha256, url: `${origin}/objects/${token}`, method: 'GET', headers: {},
        expiresAt: new Date(expires).toISOString(), successStatuses: [200],
      } } }
    }
    throw fail(404, `unknown action: ${String(action)}`)
  }

  const respond = (response: ServerResponse, status: number, payload: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  }

  const readBody = async (request: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString('utf8')
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      if (request.method === 'GET' && path === '/health') return respond(response, 200, { ok: true })
      if (request.method === 'GET' && path.startsWith('/objects/')) {
        const ticket = tickets.get(path.slice('/objects/'.length))
        if (!ticket || ticket.expires <= Date.now()) return respond(response, 404, { error: 'object ticket is missing or expired' })
        const root = resolve(options.objectsRoot()), file = resolve(root, ticket.location)
        if (file !== root && !file.startsWith(root + sep)) throw fail(500, 'object storage location is outside the objects root')
        let info
        try { info = await stat(file) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw fail(500, 'registered object is missing'); throw error }
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': info.size })
        await pipeline(createReadStream(file), response)
        return
      }
      if (request.method !== 'POST' || path !== dataPlatformTrustedEntryPath) {
        return respond(response, 404, { error: `not found: ${request.method ?? ''} ${path}` })
      }
      if (request.headers.authorization !== `Bearer ${options.token}`) {
        return respond(response, 401, { error: 'the trusted entry requires the service call token' })
      }
      let body: unknown
      try {
        body = JSON.parse(await readBody(request)) as unknown
      } catch {
        return respond(response, 400, { error: 'request body must be JSON' })
      }
      const input = (body as { input?: unknown } | null)?.input
      const result = await call(input)
      return respond(response, result.status, result.payload)
    } catch (error) {
      if (response.headersSent) { response.destroy(); return }
      const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500
      return respond(response, status, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) respond(response, 500, { error: 'data-platform mock handler crashed' })
      else response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  origin = `http://127.0.0.1:${port}`
  server.unref()
  let closed = false
  return {
    server,
    url: `http://127.0.0.1:${port}${dataPlatformTrustedEntryPath}`,
    port,
    ensureSchema,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await pool.end()
    },
  }
}
