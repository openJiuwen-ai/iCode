// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { Pool } from 'pg'
import type { ProjectSessionTextUpdate } from '@icode-teams/internal-session-ui/session-sharing'
import { portableFixture } from '../portable-database.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { PluginObjectStorage, UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'

export function sessionText(messages: ProjectSessionTextUpdate['messages'], baseVersion: string | null = null, version: string = randomUUID()): ProjectSessionTextUpdate {
  return { version, baseVersion, offset: 0, final: true, messages }
}

async function pgFixture() {
  const schema = `shared_session_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 }); await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 4, options: `-c search_path=${schema}` })
  const database: PluginDatabase = { dialect: 'postgres', schema,
    async query<Row>(sql: string, params?: unknown[]) { const r = await pool.query(sql, params); return { rows: r.rows as Row[], rowCount: r.rowCount } },
    async transaction<T>(body: (tx: PluginDatabaseTransaction) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      try { await client.query('BEGIN'); const r = await body({ dialect: 'postgres', schema, async query<Row>(sql: string, params?: unknown[]) { const r = await client.query(sql, params); return { rows: r.rows as Row[], rowCount: r.rowCount } } }); await client.query('COMMIT'); return r }
      catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
  }
  return { database, schema, async close() { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() } }
}

export async function sharedSessionFixture(url?: string) {
  const fixture = url ? await portableFixture(url, ['ss_transfer_grants','ss_snapshot_grants','ss_text_blocks','ss_text_versions','ss_text_heads','ss_text_index','ss_pending_task_links','ss_receipts','ss_derivations','ss_session_nodes','ss_snapshots','ss_object_refs','ss_objects','ss_publications','ss_bindings','ss_versions','ss_sources','ss_references','ss_project_index_outbox','ss_project_index_backfill','ss_write_lock']) : await pgFixture()
  const { database, schema } = fixture
  const objects = new Map<string, { bytes: Buffer; tag: string }>()
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(request.url!.slice(1)); const current = objects.get(key)
    if (request.method === 'PUT') {
      const parts: Buffer[] = []; let size = 0
      for await (const chunk of request) { size += chunk.length; if (size > 1024 * 1024) { response.writeHead(413).end(); return }; parts.push(chunk) }
      objects.set(key, { bytes: Buffer.concat(parts), tag: randomUUID() }); response.writeHead(201).end(); return
    }
    if (!current) { response.writeHead(404).end(); return }
    if (request.headers['if-match'] !== current.tag) { response.writeHead(412).end(); return }
    response.writeHead(200, { 'content-length': current.bytes.length }); response.end(current.bytes)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const storage: PluginObjectStorage = {
    limits: { capabilities: { createOnlyUpload: false, matchChangeTagDownload: true }, permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 },
    async createUploadAccess(input) { if (input.condition) throw new Error('fixture does not support conditional uploads'); return { key: input.key, url: `${origin}/${encodeURIComponent(input.key)}`, headers: {}, method: 'PUT', body: { kind: 'raw' }, successStatuses: [201], expiresAt: new Date(Date.now() + 60000).toISOString() } },
    async createDownloadAccess(input) { return { key: input.key, url: `${origin}/${encodeURIComponent(input.key)}`, headers: { 'if-match': input.condition?.changeTag ?? '' }, condition: input.condition, method: 'GET', successStatuses: [200], expiresAt: new Date(Date.now() + 60000).toISOString() } },
    async stat({ key }) { const o = objects.get(key); return o ? { found: true, sizeBytes: o.bytes.length, changeTag: o.tag } : { found: false } },
    async delete() { throw new Error('test provider does not permit deletion') },
  }
  return { database, storage, objects, schema, async upload(ticket: UploadAccess, bytes: Uint8Array) { const response = await fetch(ticket.url, { method: 'PUT', headers: { ...ticket.headers }, body: bytes as Uint8Array<ArrayBuffer> }); if (response.status !== 201) throw new Error(`test upload failed: ${response.status}`) }, async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await fixture.close() } }
}
export const sessionHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
