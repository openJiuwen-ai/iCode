// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tableName } from '../../../../framework/shared/plugin-contracts/database.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { DomainSessionBridge, sessionTextStates } from '../../../domain/data-platform/src/client/domain-session-bridge.js'
import { SharedSessionQueue, sessionInstanceId } from '../../../domain/data-platform/src/client/shared-session/queue.js'
import { testGate } from '../../../../engineering/testing/async.js'
import { flowTest, caseTest, checkpoint, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { SharedSessionService } from '../../../domain/data-platform/src/service/shared-session/service.js'
import { observeSharedSession, SHARED_ARCHIVE_ACTIONS } from '../../../domain/data-platform/src/service/shared-session/observe.js'
import { SessionManagementService } from '../../../domain/session-management/src/service/service.js'
import { observeSessionManagement } from '../../../domain/session-management/src/service/observe.js'
import { sharedSessionFixture, sessionHash, sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { portableFixture } from '../../support/portable-database.js'
import { sqliteFixtureUrl } from '../../support/data-platform/sqlite-url.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { ProjectSessionReferences, SessionObjectRef, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import type { CreateDownloadAccess, CreateUploadAccess, PluginObjectStorage, UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
const scope = { kind: 'personal-session' as const, sessionSpaceId: 'space' }
const ctx = { scope, bindingId: 'binding', scopeRevision: 1 }
const projectScope = { kind: 'project-session' as const, projectId: 'project' }
const identity = { instanceId: 'device', nativeSessionId: 'native', workspaceId: 'workspace', adapterId: 'adapter' }
const descriptor = (checkpoint: string) => ({ mode: 'full-stream', format: 'test-raw/v1', checkpoint, branchId: checkpoint, selection: 'entire-session', complete: true })
const SM_TABLES = ['sm_receipts', 'sm_derivations', 'sm_session_nodes', 'sm_pending_task_links', 'sm_references', 'sm_snapshot_grants', 'sm_bindings', 'sm_session_index', 'sm_write_lock']
const ARCHIVE_ACTION_SET = new Set<string>(SHARED_ARCHIVE_ACTIONS)

async function sessionManagementDb(url?: string) {
  if (url) {
    const smUrl = url.startsWith('sqlite://') ? url.replace(/\.sqlite$/, '-sm.sqlite') : url
    return await portableFixture(smUrl, SM_TABLES)
  }
  const schema = `session_mgmt_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 4, options: `-c search_path=${schema}` })
  const database: PluginDatabase = {
    dialect: 'postgres',
    schema,
    async query<Row>(sql: string, params?: unknown[]) {
      const r = await pool.query(sql, params)
      return { rows: r.rows as Row[], rowCount: r.rowCount }
    },
    async transaction<T>(body: (tx: PluginDatabaseTransaction) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const r = await body({
          dialect: 'postgres',
          schema,
          async query<Row>(sql: string, params?: unknown[]) {
            const r = await client.query(sql, params)
            return { rows: r.rows as Row[], rowCount: r.rowCount }
          },
        })
        await client.query('COMMIT')
        return r
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
  return {
    database,
    schema,
    async close() {
      await pool.end()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
    },
  }
}

async function setup(url?: string) {
  const fixture = await sharedSessionFixture(url)
  const smFixture = await sessionManagementDb(url)
  const observed = observedTestContext('shared-session-test')
  const uploadAccessCalls: CreateUploadAccess[] = []
  const downloadAccessCalls: CreateDownloadAccess[] = []
  const fetchObjectCalls: string[] = []
  const projectionWarnings: Array<{ event: string; attrs: Record<string, string | number | boolean> }> = []
  const storage: PluginObjectStorage = {
    ...fixture.storage,
    async createUploadAccess(input, options) { uploadAccessCalls.push(input); return fixture.storage.createUploadAccess(input, options) },
    async createDownloadAccess(input, options) { downloadAccessCalls.push(input); return fixture.storage.createDownloadAccess(input, options) },
  }
  const fetchObject: typeof fetch = (input, init) => { fetchObjectCalls.push(String(input)); return fetch(input, init) }
  const service = new SharedSessionService(fixture.database, storage, fetchObject, (event, attrs) => projectionWarnings.push({ event, attrs }))
  await service.initialize()
  const sessionService = new SessionManagementService(smFixture.database)
  await sessionService.initialize()
  const members = new Set(['owner', 'member', 'another-member', 'maintainer', 'departed'])
  const accessOf = (subject: string, projectId: string) => ({ contractVersion: 1, subject, projectId, teamId: 'team', access: members.has(subject) ? 'member' : 'public', permissions: { read: true, contribute: members.has(subject), manage: subject === 'owner' || subject === 'maintainer' } })
  const routeTarget = (input: Record<string, unknown>): 'data-platform-server' | 'session-management-server' => {
    const action = String(input.action)
    if (action === 'shared-session.binding.get' || action === 'shared-session.operation.get') {
      const effectiveScope = (input.scope ?? ctx.scope) as { kind?: string }
      return effectiveScope.kind === 'project-session' ? 'session-management-server' : 'data-platform-server'
    }
    return ARCHIVE_ACTION_SET.has(action) ? 'data-platform-server' : 'session-management-server'
  }
  const call = (input: Record<string, unknown>, subject = 'owner', peer: string | undefined = 'team-collaboration-server') => {
    const action = String(input.action)
    const target = routeTarget(input)
    if (target === 'data-platform-server') {
      const payload = action === 'shared-session.content.resolve' || action === 'shared-session.content.upload.resolve' || 'grantId' in input || action.startsWith('archive.')
        ? input
        : { ...ctx, ...input }
      return observeSharedSession(observed.context.observe, 'test', action, () =>
        service.call(payload, { subject }, peer ? { componentId: peer } : undefined))
    }
    return observeSessionManagement(observed.context.observe, 'test', action, () =>
      sessionService.call({ ...ctx, ...input }, { subject }, async (component, raw) => {
        if (component === 'data-platform-server') {
          return service.call(raw, { subject }, { componentId: 'session-management-server' })
        }
        const req = raw as Record<string, unknown>
        return accessOf(subject, String(req.projectId))
      }, peer ? { componentId: peer } : undefined))
  }
  const check = <T>(
    flow: Flow,
    action: string,
    body: (a: Assertions) => Promise<T>,
    terminal: 'ok' | 'error' = 'ok',
    componentId: 'data-platform-server' | 'session-management-server' = ARCHIVE_ACTION_SET.has(action) ? 'data-platform-server' : 'session-management-server',
  ) => observedOperation(
    flow,
    () => observed.records,
    {
      name: componentId === 'data-platform-server' ? `data.server.${action}` : `session-management.server.${action}`,
      componentId,
      terminal,
    },
    body,
  )
  const source = async (streamId = 'stream', override: Record<string, unknown> = {}, subject = 'owner') => {
    await call({ action: 'shared-session.source.register', streamId, identity, operationId: `source:${streamId}`, ...override }, subject)
    await call({ action: 'shared-session.bind', streamId, selection: 'entire-session', expectedScopeRevision: 0, operationId: `bind:${streamId}`, ...override }, subject)
  }
  const content = (body: string) => {
    const bytes = Buffer.from(body); const chunk: SessionObjectRef = { kind: 'chunk', sha256: sessionHash(bytes), sizeBytes: bytes.length }
    const page = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: [chunk] }))
    return { chunk, bytes, page, root: { kind: 'page' as const, sha256: sessionHash(page), sizeBytes: page.length } }
  }
  const prepare = async (revision: number, body: string, override: Record<string, unknown> = {}, subject = 'owner') => {
    const c = content(body)
    const streamId = String(override.streamId ?? 'stream')
    const r = await call({ action: 'shared-session.snapshot.prepare', streamId: 'stream', sourceRevision: revision, root: c.root, descriptor: descriptor(String(revision)), operationId: `prepare:${streamId}:${revision}`, ...override }, subject) as { publicationId: string }
    return { ...c, publicationId: r.publicationId }
  }
  const upload = async (publicationId: string, object: SessionObjectRef, bytes: Uint8Array, override: Record<string, unknown> = {}, subject = 'owner') => {
    const prepared = await call({ action: 'shared-session.object.prepare', publicationId, object, ...override }, subject) as { state: string }
    if (prepared.state === 'upload') {
      const resolved = await call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, ...override, publicationId, object } }, subject, undefined) as { key: string; sizeBytes: number; contentType: string; condition: string }
      if (resolved.condition !== 'none') throw new Error(`expected condition=none, got ${resolved.condition}`)
      const ticket = await fixture.storage.createUploadAccess({ key: resolved.key, sizeBytes: bytes.length, contentType: resolved.contentType, expiresInSeconds: 60 })
      await fixture.upload(ticket, bytes)
    }
    return call({ action: 'shared-session.object.verify', publicationId, object, ...override }, subject)
  }
  const ready = async (publication: Awaited<ReturnType<typeof prepare>>, override: Record<string, unknown> = {}, subject = 'owner') => { await upload(publication.publicationId, publication.chunk, publication.bytes, override, subject); await upload(publication.publicationId, publication.root, publication.page, override, subject) }
  const claim = async (projectId: string, streamId: string, subject = 'owner') => {
    const claimed = await call({ action: 'project-session.claim', projectId, streamId }, subject) as { sessionId: string; streamId: string }
    return { sessionId: claimed.sessionId, context: { scope: { kind: 'project-session' as const, projectId }, bindingId: claimed.sessionId, scopeRevision: 1 } }
  }
  return { ...fixture, smDatabase: smFixture.database, storage, uploadAccessCalls, downloadAccessCalls, fetchObjectCalls, service, sessionService, call, check, source, content, prepare, ready, upload, claim, members, projectionWarnings, uploadBytes: fixture.upload, async close() { await observed.context.fiber.dispose(); await smFixture.close(); await fixture.close() } }
}
flowTest('verified snapshot indexes retain fixed history and older publication cannot roll back the ready head', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const one = await s.prepare(1, 'original conversation'); await s.ready(one)
  await s.check(flow, 'shared-session.snapshot.prepare', async (a: Assertions) => { const retry = await s.prepare(1, 'original conversation'); a.equal(retry.publicationId, one.publicationId); a.equal((await s.database.query('SELECT 1 FROM ss_publications')).rowCount, 1) })
  const first = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: one.publicationId, operationId: 'final:1' }) as { snapshotRef: SharedSnapshotRef }
  const two = await s.prepare(2, 'middle revision'); const three = await s.prepare(3, 'rewritten current conversation')
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => { const binding = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef; pendingPublication: { publicationId: string } }; a.equal(binding.latestReadySnapshotRef.snapshotId, first.snapshotRef.snapshotId); a.equal(binding.pendingPublication.publicationId, three.publicationId) })
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.finalize', publicationId: three.publicationId, operationId: 'final:3' }), /publication-pending/) }, 'error')
  await s.ready(three); await s.call({ action: 'shared-session.snapshot.finalize', publicationId: three.publicationId, operationId: 'final:3' })
  await s.ready(two); await s.call({ action: 'shared-session.snapshot.finalize', publicationId: two.publicationId, operationId: 'final:2' })
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => { const binding = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef }; a.equal(binding.latestReadySnapshotRef.sourceRevision, 3) })
  await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => { const r = await s.call({ action: 'shared-session.snapshot.get', snapshotId: first.snapshotRef.snapshotId }) as { snapshotRef: SharedSnapshotRef }; a.deepEqual(r.snapshotRef, first.snapshotRef) })
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => { const r = await s.call({ action: 'shared-session.content.resolve', reference: { ...ctx, snapshotId: first.snapshotRef.snapshotId, path: [one.root.sha256, one.chunk.sha256] } }) as { key: string; changeTag: string; sha256: string }; a.equal(r.sha256, one.chunk.sha256); a.equal(s.objects.get(r.key)?.bytes.toString(), 'original conversation'); a.notEqual(r.changeTag, r.sha256) })
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { const replay = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: one.publicationId, operationId: 'final:1' }); a.deepEqual(replay, first) })
  const four = await s.prepare(4, 'concurrent fourth'); const five = await s.prepare(5, 'concurrent fifth'); await s.ready(four); await s.ready(five)
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => {
    await Promise.all([s.call({ action: 'shared-session.snapshot.finalize', publicationId: five.publicationId, operationId: 'final:5' }), s.call({ action: 'shared-session.snapshot.finalize', publicationId: four.publicationId, operationId: 'final:4' })])
    const binding = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef }
    a.equal(binding.latestReadySnapshotRef.sourceRevision, 5)
    a.equal((await s.database.query('SELECT 1 FROM ss_snapshots')).rowCount, 5)
  })
})
flowTest('ordinary snapshot uploads reuse allocated identities and failed content cannot advance the published index', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const one = await s.prepare(1, 'first fixed report'); await s.ready(one)
  const first = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: one.publicationId, operationId: 'ordinary:final:1' }) as { snapshotRef: SharedSnapshotRef }
  const two = await s.prepare(2, 'second fixed report')
  let allocation = ''
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => {
    const chunkMd5 = createHash('md5').update(two.bytes).digest('base64')
    const input = { action: 'shared-session.object.prepare', publicationId: two.publicationId, object: two.chunk }
    const uploadsBefore = s.uploadAccessCalls.length
    const [left, right] = await Promise.all([s.call({ ...input, contentMd5Base64: chunkMd5 }), s.call({ ...input, direct: false })]) as Array<{ state: string; ticket?: UploadAccess }>
    a.equal(left!.state, 'upload'); a.ok(left!.ticket); a.equal(left!.ticket.condition, undefined)
    a.equal(s.uploadAccessCalls[uploadsBefore]?.contentMd5Base64, chunkMd5)
    a.equal(right!.state, 'upload'); a.equal(right!.ticket, undefined)
    const resolveInput = { action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: two.publicationId, object: two.chunk } }
    const [resolvedLeft, resolvedRight] = await Promise.all([s.call(resolveInput, 'owner', undefined), s.call(resolveInput, 'owner', undefined)]) as Array<{ kind: string; key: string; condition: string; sizeBytes: number; sha256: string }>
    allocation = resolvedLeft!.key
    a.equal(s.storage.limits.capabilities?.createOnlyUpload, false)
    a.equal(resolvedLeft!.kind, 'upload'); a.equal(resolvedLeft!.condition, 'none')
    a.equal(resolvedRight!.key, allocation)
    const previous = await s.call({ action: 'shared-session.content.resolve', reference: { ...ctx, snapshotId: first.snapshotRef.snapshotId, path: [one.root.sha256, one.chunk.sha256] } }) as { key: string }
    a.notEqual(allocation, previous.key)
  })
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    const resolved = await s.call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: two.publicationId, object: two.chunk } }, 'owner', undefined) as { key: string; contentType: string }
    a.equal(resolved.key, allocation)
    const shortChunk = Buffer.alloc(two.chunk.sizeBytes - 1, 'x')
    const ticket = await s.storage.createUploadAccess({ key: resolved.key, sizeBytes: shortChunk.length, contentType: resolved.contentType, expiresInSeconds: 60 })
    await s.uploadBytes(ticket, shortChunk)
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await a.rejects(s.call({ action: 'shared-session.object.verify', publicationId: two.publicationId, object: two.chunk }), /digest-mismatch/)
    a.equal(s.downloadAccessCalls.length, downloadsBefore)
    a.equal(s.fetchObjectCalls.length, fetchesBefore)
  }, 'error')
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.finalize', publicationId: two.publicationId, operationId: 'ordinary:final:2' }), /publication-pending/) }, 'error')
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => { const state = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef }; a.deepEqual(state.latestReadySnapshotRef, first.snapshotRef) })
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await s.upload(two.publicationId, two.chunk, two.bytes)
    a.equal(s.downloadAccessCalls.length, downloadsBefore, 'chunk verify must not call createDownloadAccess')
    a.equal(s.fetchObjectCalls.length, fetchesBefore, 'chunk verify must not re-read chunk via fetchObject')
  })
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    await s.call({ action: 'shared-session.object.prepare', publicationId: two.publicationId, object: two.root })
    const resolved = await s.call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: two.publicationId, object: two.root } }, 'owner', undefined) as { key: string; contentType: string }
    const badPage = Buffer.alloc(two.root.sizeBytes, 'x')
    const ticket = await s.storage.createUploadAccess({ key: resolved.key, sizeBytes: badPage.length, contentType: resolved.contentType, expiresInSeconds: 60 })
    await s.uploadBytes(ticket, badPage)
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await a.rejects(s.call({ action: 'shared-session.object.verify', publicationId: two.publicationId, object: two.root }), /digest-mismatch/)
    a.equal(s.downloadAccessCalls.length, downloadsBefore + 1, 'page verify must still call createDownloadAccess')
    a.equal(s.fetchObjectCalls.length, fetchesBefore + 1, 'page verify must still fetch manifest page')
  }, 'error')
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.finalize', publicationId: two.publicationId, operationId: 'ordinary:final:2' }), /publication-pending/) }, 'error')
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => { const state = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef }; a.deepEqual(state.latestReadySnapshotRef, first.snapshotRef) })
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await s.upload(two.publicationId, two.root, two.page)
    a.equal(s.downloadAccessCalls.length, downloadsBefore + 1, 'page verify must call createDownloadAccess')
    a.equal(s.fetchObjectCalls.length, fetchesBefore + 1, 'page verify must fetch manifest page')
  })
  await s.check(flow, 'shared-session.object.prepare', async (a: Assertions) => { const reused = await s.call({ action: 'shared-session.object.prepare', publicationId: two.publicationId, object: two.chunk }) as { state: string; ticket?: UploadAccess }; a.equal(reused.state, 'verified'); a.equal(reused.ticket, undefined) })
  const second = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: two.publicationId, operationId: 'ordinary:final:2' }) as { snapshotRef: SharedSnapshotRef }
  const absent: SessionObjectRef = { kind: 'chunk', sha256: sessionHash('absent child'), sizeBytes: 12 }
  const page = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: [absent] })), root: SessionObjectRef = { kind: 'page', sha256: sessionHash(page), sizeBytes: page.length }
  const pending = await s.call({ action: 'shared-session.snapshot.prepare', streamId: 'stream', sourceRevision: 3, root, descriptor: descriptor('3'), operationId: 'ordinary:prepare:3' }) as { publicationId: string }
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    await s.call({ action: 'shared-session.object.prepare', publicationId: pending.publicationId, object: root })
    const resolved = await s.call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: pending.publicationId, object: root } }, 'owner', undefined) as { key: string; contentType: string }
    await s.uploadBytes(await s.storage.createUploadAccess({ key: resolved.key, sizeBytes: page.length, contentType: resolved.contentType, expiresInSeconds: 60 }), page)
    await a.rejects(s.call({ action: 'shared-session.object.verify', publicationId: pending.publicationId, object: root }), /publication-pending/)
  }, 'error')
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.finalize', publicationId: pending.publicationId, operationId: 'ordinary:final:3' }), /publication-pending/) }, 'error')
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => { const state = await s.call({ action: 'shared-session.binding.get' }) as { latestReadySnapshotRef: SharedSnapshotRef }; a.deepEqual(state.latestReadySnapshotRef, second.snapshotRef) })
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => { const previous = await s.call({ action: 'shared-session.content.resolve', reference: { ...ctx, snapshotId: first.snapshotRef.snapshotId, path: [one.root.sha256, one.chunk.sha256] } }) as { key: string }; a.equal(s.objects.get(previous.key)?.bytes.toString(), 'first fixed report') })
  for (const override of [{ subject: 'other-owner' }, { scope: { kind: 'personal-session', sessionSpaceId: 'other-space' } }]) await s.check(flow, 'shared-session.object.prepare', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.object.prepare', publicationId: pending.publicationId, object: root, ...('scope' in override ? { scope: override.scope } : {}) }, 'subject' in override ? override.subject : 'owner'), /permission-denied/) }, 'error')
})
flowTest('shared content rejects forged callers, cross-source hashes, digest mismatches and stale scope writers', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const p = await s.prepare(1, 'private contents')
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    await s.call({ action: 'shared-session.object.prepare', publicationId: p.publicationId, object: p.chunk })
    const chunkResolved = await s.call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: p.publicationId, object: p.chunk } }, 'owner', undefined) as { key: string; contentType: string }
    const shortTicket = await s.storage.createUploadAccess({ key: chunkResolved.key, sizeBytes: p.chunk.sizeBytes - 1, contentType: chunkResolved.contentType, expiresInSeconds: 60 })
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await a.rejects((async () => { const response = await fetch(shortTicket.url, { method: 'PUT', headers: { ...shortTicket.headers }, body: Buffer.alloc(p.chunk.sizeBytes - 1, 'x') }); if (response.status !== 201) throw new Error('fixture upload failed'); return s.call({ action: 'shared-session.object.verify', publicationId: p.publicationId, object: p.chunk }) })(), /digest-mismatch/)
    a.equal(s.downloadAccessCalls.length, downloadsBefore)
    a.equal(s.fetchObjectCalls.length, fetchesBefore)
  }, 'error')
  await s.check(flow, 'shared-session.object.verify', async (a: Assertions) => {
    await s.call({ action: 'shared-session.object.prepare', publicationId: p.publicationId, object: p.root })
    const pageResolved = await s.call({ action: 'shared-session.content.upload.resolve', reference: { ...ctx, publicationId: p.publicationId, object: p.root } }, 'owner', undefined) as { key: string; contentType: string }
    const pageTicket = await s.storage.createUploadAccess({ key: pageResolved.key, sizeBytes: p.root.sizeBytes, contentType: pageResolved.contentType, expiresInSeconds: 60 })
    const downloadsBefore = s.downloadAccessCalls.length, fetchesBefore = s.fetchObjectCalls.length
    await a.rejects((async () => { const response = await fetch(pageTicket.url, { method: 'PUT', headers: { ...pageTicket.headers }, body: Buffer.alloc(p.root.sizeBytes, 'x') }); if (response.status !== 201) throw new Error('fixture upload failed'); return s.call({ action: 'shared-session.object.verify', publicationId: p.publicationId, object: p.root }) })(), /digest-mismatch/)
    a.equal(s.downloadAccessCalls.length, downloadsBefore + 1)
    a.equal(s.fetchObjectCalls.length, fetchesBefore + 1)
  }, 'error')
  const valid = await s.prepare(2, 'verified private content'); await s.ready(valid); await s.call({ action: 'shared-session.snapshot.finalize', publicationId: valid.publicationId, operationId: 'final:2' })
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.content.resolve', reference: { ...ctx, snapshotId: valid.publicationId, path: [valid.root.sha256, p.chunk.sha256] } }), /permission-denied/) }, 'error')
  await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.get', snapshotId: valid.publicationId }, 'outsider', 'fake-peer'), /permission-denied/) }, 'error')
  await s.check(flow, 'shared-session.snapshot.prepare', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.prepare', streamId: 'stream', sourceRevision: 2, root: p.root, descriptor: descriptor('2'), operationId: 'revision-conflict' }), /revision-conflict/) }, 'error')
  const pending = await s.prepare(3, 'stale scope'); await s.ready(pending)
  await s.call({ action: 'shared-session.bind', streamId: 'stream', selection: 'entire-session', expectedScopeRevision: 1, scopeRevision: 2, operationId: 'scope:2' })
  await s.check(flow, 'shared-session.snapshot.finalize', async (a: Assertions) => { await a.rejects(s.call({ action: 'shared-session.snapshot.finalize', publicationId: pending.publicationId, operationId: 'stale-final' }), /revision-conflict/) }, 'error')
  await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => { const r = await s.call({ action: 'shared-session.snapshot.get', snapshotId: valid.publicationId }) as { snapshotRef: SharedSnapshotRef }; a.equal(r.snapshotRef.sourceRevision, 2) })
})
flowTest('sessions reject receiver-only source representations', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close())
  await s.check(flow, 'shared-session.source.register', async (a: Assertions) => {
    await a.rejects(s.call({ action: 'shared-session.source.register', streamId: 'partial', identity: { ...identity, representation: { kind: 'receiver-report-v1', baselineSha256: 'a'.repeat(64), provenanceSha256: 'b'.repeat(64) } }, operationId: 'partial' }), /only public source identifiers/)
    a.equal((await s.database.query('SELECT 1 FROM ss_sources')).rowCount, 0)
  }, 'error')
})

caseTest('reinitialization preserves verified shared snapshot allocations', { category: 'harness', reason: 'Reopening existing shared-session tables must retain verified keys and their change tags.' }, async t => {
  const s = await setup()
  t.after(() => s.close())
  await s.source()
  const publication = await s.prepare(1, 'retained snapshot')
  await s.ready(publication)
  const before = (await s.database.query('SELECT object_key, verified, change_tag FROM ss_objects WHERE sha256=$1', [publication.chunk.sha256])).rows
  checkpoint.equal(before.length, 1)
  await s.service.initialize()
  checkpoint.deepEqual((await s.database.query('SELECT object_key, verified, change_tag FROM ss_objects WHERE sha256=$1', [publication.chunk.sha256])).rows, before)
})

caseTest('snapshots refuse missing conditional-download proof even when create-only uploads are supported', { category: 'unit', reason: 'Independent storage capability negotiation, separate from a user workflow.' }, async t => {
  const fixture = await sharedSessionFixture(); t.after(() => fixture.close())
  for (const capabilities of [undefined, { createOnlyUpload: false, matchChangeTagDownload: false }, { createOnlyUpload: true, matchChangeTagDownload: false }]) {
    const service = new SharedSessionService(fixture.database, { ...fixture.storage, limits: { ...fixture.storage.limits, capabilities } }); await service.initialize()
    for (const direct of [undefined, true, false]) await checkpoint.rejects(service.call({ ...ctx, action: 'shared-session.snapshot.prepare', direct }, { subject: 'owner' }, { componentId: 'team-collaboration-server' }, async () => ({ subject: 'owner', projectId: 'project', access: 'member', permissions: { read: true, manage: false } })), /unsupported-capability/)
  }
})
flowTest('lineage keeps one parent per derived native session while re-imports open independent branches', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const publish = async (context: Record<string, unknown>, streamId: string, revision: number, body: string, grantProjectId?: string) => {
    const c = s.content(body), name = `${streamId}:${revision}`
    const p = await s.call({ action: 'shared-session.snapshot.prepare', ...context, streamId, sourceRevision: revision, root: c.root, descriptor: descriptor(name), operationId: `lineage:prepare:${name}` }) as { publicationId: string }
    for (const [object, bytes] of [[c.chunk, c.bytes], [c.root, c.page]] as const) {
      await s.upload(p.publicationId, object, bytes, context)
    }
    const finalized = (await s.call({ action: 'shared-session.snapshot.finalize', ...context, publicationId: p.publicationId, operationId: `lineage:final:${name}` }) as { snapshotRef: SharedSnapshotRef }).snapshotRef
    if (grantProjectId) {
      await s.call({ action: 'project-session.snapshot.grant', streamId, snapshotId: finalized.snapshotId, explicitProjectId: grantProjectId })
    }
    return finalized
  }
  const parent = await publish({}, 'stream', 1, 'shared history')
  const { context: contribution } = await s.claim('project', 'stream')
  const installation = 'f3d1c2f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
  const childIdentity = (nativeSessionId: string) => ({ adapterId: 'agent-adapter-chrys', instanceId: installation, nativeSessionId })
  const childContext = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'child-space' }, bindingId: 'child-binding', scopeRevision: 1 }
  const derive = (nativeSessionId: string, requestId: string, parentSnapshotId = parent.snapshotId, context: Record<string, unknown> = contribution) => s.call({ action: 'shared-session.derivation.record', ...context, parentSnapshotId, child: childIdentity(nativeSessionId), requestId, operationId: `derive:${requestId}` }) as Promise<{ child: { nodeId: string; nativeSessionId: string }; parent: { snapshotId: string }; requestId: string; origin: string; recordedAt: string }>
  const children = async (snapshotId: string, context: Record<string, unknown> = contribution) => s.call({ action: 'shared-session.lineage.children.get', ...context, snapshotId }) as Promise<{ children: Array<{ nativeSessionId: string; origin: string }>; truncated: boolean }>
  const origin = (nativeSessionId: string, subject = 'owner') => s.call({ action: 'shared-session.lineage.origin.get', ...contribution, child: childIdentity(nativeSessionId) }, subject) as Promise<{ parent: { snapshotId: string } | null; origin?: string }>
  const first = await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const recorded = await derive('derived-one', 'import-one')
    a.equal(recorded.parent.snapshotId, parent.snapshotId); a.equal(recorded.origin, 'import'); a.equal(recorded.child.nativeSessionId, 'derived-one')
    return recorded
  })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => { a.deepEqual(await derive('derived-one', 'import-one'), first) })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const second = await derive('derived-two', 'import-two')
    a.equal(second.child.nativeSessionId, 'derived-two'); a.notEqual(second.child.nodeId, first.child.nodeId)
  })
  await s.check(flow, 'shared-session.lineage.children.get', async (a: Assertions) => {
    const listed = await children(parent.snapshotId)
    a.equal(listed.children.length, 2); a.equal(listed.truncated, false)
  })
  await s.check(flow, 'shared-session.lineage.origin.get', async (a: Assertions) => { a.equal((await origin('derived-one')).parent?.snapshotId, parent.snapshotId) })
  await s.check(flow, 'shared-session.lineage.origin.get', async (a: Assertions) => { a.equal((await origin('never-derived')).parent, null) })
  await s.check(flow, 'shared-session.lineage.origin.get', async (a: Assertions) => { a.equal((await origin('derived-one', 'another-member')).parent?.snapshotId, parent.snapshotId) })
  await s.check(flow, 'shared-session.lineage.origin.get', async (a: Assertions) => {
    const foreignProject = { scope: { kind: 'project-session' as const, projectId: 'other' }, bindingId: 'other-contribution', scopeRevision: 1 }
    a.equal((await s.call({ action: 'shared-session.lineage.origin.get', ...foreignProject, child: childIdentity('derived-one') }, 'another-member') as { parent: unknown }).parent, null)
  })
  await s.check(flow, 'shared-session.lineage.origin.get', async (a: Assertions) => {
    a.equal((await s.call({ action: 'shared-session.lineage.origin.get', scope: { kind: 'personal-session', sessionSpaceId: 'other-space' }, bindingId: 'other-binding', scopeRevision: 1, child: childIdentity('derived-one') }, 'another-member') as { parent: unknown }).parent, null)
  })
  await s.check(flow, 'shared-session.source.register', async (a: Assertions) => {
    const registered = await s.call({ action: 'shared-session.source.register', ...childContext, streamId: 'child-stream', identity: { ...childIdentity('derived-one'), workspaceId: 'child-workspace' }, continuedFrom: parent, operationId: 'child-source' }) as { outcome: string }
    a.equal(registered.outcome, 'registered')
  })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const registeredEdge = await s.call({ action: 'shared-session.derivation.record', ...childContext, origin: 'stream-register', parentSnapshotId: parent.snapshotId, child: childIdentity('derived-one'), operationId: 'child-source-edge' }) as { origin: string }
    a.equal(registeredEdge.origin, 'import')
  })
  await s.check(flow, 'shared-session.source.register', async (a: Assertions) => {
    await a.rejects(s.call({ action: 'shared-session.source.register', scope: { kind: 'personal-session', sessionSpaceId: 'other-space' }, bindingId: 'other-binding', scopeRevision: 1, streamId: 'foreign-stream', identity: { ...childIdentity('foreign'), workspaceId: 'child-workspace' }, continuedFrom: parent, operationId: 'foreign-source' }, 'member'), /continuation must reference an owned snapshot/)
  }, 'error')
  await s.check(flow, 'shared-session.lineage.children.get', async (a: Assertions) => {
    const listed = await children(parent.snapshotId)
    a.equal(listed.children.length, 2, 'registration converges on the claimed edge instead of adding a second one')
    a.equal(listed.children.find(child => child.nativeSessionId === 'derived-one')?.origin, 'import')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_derivations')).rowCount, 2)
  })
  await s.call({ action: 'shared-session.bind', ...childContext, streamId: 'child-stream', selection: 'entire-session', expectedScopeRevision: 0, operationId: 'child-bind' })
  await s.check(flow, 'shared-session.source.register', async (a: Assertions) => {
    const registered = await s.call({ action: 'shared-session.source.register', ...childContext, streamId: 'registered-first', identity: { ...childIdentity('derived-three'), workspaceId: 'child-workspace' }, continuedFrom: parent, operationId: 'registered-first-source' }) as { outcome: string }
    a.equal(registered.outcome, 'registered')
  })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const registeredEdge = await s.call({ action: 'shared-session.derivation.record', ...childContext, origin: 'stream-register', parentSnapshotId: parent.snapshotId, child: childIdentity('derived-three'), operationId: 'registered-first-edge' }) as { origin: string }
    a.equal(registeredEdge.origin, 'stream-register')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_derivations')).rowCount, 3)
  })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const claimed = await derive('derived-three', 'import-three')
    a.equal(claimed.origin, 'stream-register'); a.equal(claimed.requestId, 'import-three')
    const listed = await children(parent.snapshotId)
    a.equal(listed.children.filter(child => child.nativeSessionId === 'derived-three').length, 1, 'a late claim never opens a second edge')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_derivations')).rowCount, 3)
  })
  const childSnapshot = await publish(childContext, 'child-stream', 1, 'derived history')
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
    const grand = await derive('grand-one', 'import-grand', childSnapshot.snapshotId, childContext)
    a.equal(grand.parent.snapshotId, childSnapshot.snapshotId)
  })
  await s.check(flow, 'shared-session.lineage.children.get', async (a: Assertions) => {
    const branch = await children(childSnapshot.snapshotId, childContext)
    a.equal(branch.children.length, 1); a.equal(branch.children[0]!.nativeSessionId, 'grand-one')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_derivations')).rowCount, 4)
  })
  await s.check(flow, 'shared-session.lineage.children.get', async (a: Assertions) => {
    a.equal((await children(parent.snapshotId)).children.length, 3, 'a deeper branch never rewrites its ancestor')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_derivations')).rowCount, 4)
  })
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => { await a.rejects(derive('derived-two', 'import-two-other', parent.snapshotId, childContext), /fork must remain in the source session/) }, 'error')
  const second = await publish({}, 'stream', 2, 'rewritten history', 'project')
  await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => { await a.rejects(derive('derived-two', 'import-two-other', second.snapshotId), /revision-conflict/) }, 'error')
})

flowTest('owner-space publications enter a project only through a claim pointer and stay read-only there', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source('stream', { title: 'Investigate shared context' })
  const publication = await s.prepare(1, 'complete parent history'); await s.ready(publication)
  const first = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: publication.publicationId, operationId: 'project:final' }) as { snapshotRef: SharedSnapshotRef }
  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const listed = await s.call({ action: 'project-session.list', projectId: 'project' }, 'member') as { sessions: unknown[] }
    a.deepEqual(listed.sessions, [], 'an unclaimed publication never appears in a project')
  })
  await s.check(flow, 'project-session.get', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.get', projectId: 'project', sessionId: 'session-unclaimed' }, 'member'), /not-found/) }, 'error')
  await s.check(flow, 'project-session.claim', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.claim', projectId: 'project', streamId: 'stream' }, 'member'), /only the session owner can contribute it/) }, 'error')
  const claimed = await s.check(flow, 'project-session.claim', async (a: Assertions) => {
    const pointer = await s.call({ action: 'project-session.claim', projectId: 'project', streamId: 'stream' }) as { sessionId: string; scope: unknown; streamId: string; latestReadySnapshotRef: SharedSnapshotRef }
    a.deepEqual(pointer.scope, projectScope); a.equal(pointer.streamId, 'stream'); a.deepEqual(pointer.latestReadySnapshotRef, first.snapshotRef)
    a.match(pointer.sessionId, /^session-[a-f0-9]{32}$/, 'the service names a contribution after its project and stream')
    return pointer
  })
  const contributionId = claimed.sessionId, contribution = { scope: projectScope, bindingId: contributionId, scopeRevision: 1 }
  await s.check(flow, 'project-session.claim', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.claim', projectId: 'project', sessionId: 'contribution', streamId: 'stream' }), /contribution identity is derived from project and stream/) }, 'error')
  await s.check(flow, 'project-session.claim', async (a: Assertions) => {
    await a.rejects(s.call({ action: 'project-session.claim', projectId: 'other', streamId: 'stream' }), /contributed to another project/)
    const pointer = (await s.smDatabase.query('SELECT owner_id,stream_id FROM sm_bindings WHERE binding_id=$1', [contributionId])).rows[0]
    a.deepEqual({ owner: pointer.owner_id, stream: pointer.stream_id }, { owner: 'owner', stream: 'stream' }, 'a rejected claim leaves the pointer with its contributor')
  }, 'error')
  await s.check(flow, 'project-session.get', async (a: Assertions) => {
    const entry = await s.call({ action: 'project-session.get', projectId: 'project', sessionId: contributionId }, 'member') as { latestReadySnapshotRef: SharedSnapshotRef; ownerId: string; title: string; claimedAt?: string }
    a.deepEqual(entry.latestReadySnapshotRef, first.snapshotRef); a.equal(entry.ownerId, 'owner'); a.equal(entry.title, 'Investigate shared context'); a.equal(typeof entry.claimedAt, 'string')
  })
  await s.check(flow, 'shared-session.binding.get', async (a: Assertions) => {
    const pointer = await s.call({ action: 'shared-session.binding.get', ...contribution }, 'another-member') as { streamId: string; ownerId: string; latestReadySnapshotRef: SharedSnapshotRef; pendingPublication?: unknown }
    a.equal(pointer.streamId, 'stream'); a.equal(pointer.ownerId, 'owner'); a.deepEqual(pointer.latestReadySnapshotRef, first.snapshotRef)
    a.equal(pointer.pendingPublication, undefined, 'a pointer carries no publication of its own')
  }, 'ok', 'session-management-server')
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => {
    const rawProjectRef = { ...contribution, snapshotId: first.snapshotRef.snapshotId, path: [publication.root.sha256, publication.chunk.sha256] }
    await a.rejects(s.call({ action: 'shared-session.content.resolve', reference: rawProjectRef }, 'another-member'), /personal session scope required/)
  }, 'error')
  let transferGrantId = ''
  await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => {
    const authorized = await s.call({ action: 'shared-session.snapshot.get', ...contribution, snapshotId: first.snapshotRef.snapshotId }, 'another-member') as { snapshotRef: SharedSnapshotRef; contributorId: string; transferGrant: { grantId: string; expiresAt: string } }
    a.deepEqual(authorized.snapshotRef, first.snapshotRef)
    a.equal(authorized.contributorId, 'owner')
    a.ok(authorized.transferGrant.grantId)
    transferGrantId = authorized.transferGrant.grantId
  })
  await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => {
    const grantedRef = { grantId: transferGrantId, snapshotId: first.snapshotRef.snapshotId, path: [publication.root.sha256, publication.chunk.sha256] }
    const resolved = await s.call({ action: 'shared-session.content.resolve', reference: grantedRef }, 'another-member') as { key: string }
    a.equal(s.objects.get(resolved.key)?.bytes.toString(), 'complete parent history')
  })
  await s.check(flow, 'shared-session.manifest.page.get', async (a: Assertions) => {
    const pageResolved = await s.call({ action: 'shared-session.manifest.page.get', grantId: transferGrantId, snapshotId: first.snapshotRef.snapshotId, path: [publication.root.sha256] }, 'another-member') as { object: SessionObjectRef }
    a.equal(pageResolved.object.sha256, publication.root.sha256)
  })
  await s.check(flow, 'shared-session.snapshot.prepare', async (a: Assertions) => { await a.rejects(s.call({ ...contribution, action: 'shared-session.snapshot.prepare', streamId: 'stream', sourceRevision: 2, root: publication.root, descriptor: descriptor('2'), operationId: 'member-write' }, 'member'), /project session scope is not permitted/) }, 'error')
  await s.check(flow, 'shared-session.bind', async (a: Assertions) => { await a.rejects(s.call({ ...contribution, action: 'shared-session.bind', streamId: 'stream', selection: 'entire-session', expectedScopeRevision: 1, scopeRevision: 2, operationId: 'member-rebind' }, 'member'), /project session scope is not permitted/) }, 'error')
  await s.check(flow, 'shared-session.snapshot.status', async (a: Assertions) => { await a.rejects(s.call({ ...contribution, action: 'shared-session.snapshot.status', publicationId: publication.publicationId }, 'member'), /project session scope is not permitted/) }, 'error')
  await s.check(flow, 'project-session.get', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.get', projectId: 'project', sessionId: contributionId }, 'outsider'), /project membership required/) }, 'error')
  const newer = await s.prepare(2, 'parent keeps working independently'); await s.ready(newer)
  const newerFinal = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: newer.publicationId, operationId: 'parent:latest' }) as { snapshotRef: SharedSnapshotRef }
  await s.call({ action: 'project-session.snapshot.grant', streamId: 'stream', snapshotId: newerFinal.snapshotRef.snapshotId, explicitProjectId: 'project' })
  await s.check(flow, 'project-session.get', async (a: Assertions) => {
    const entry = await s.call({ action: 'project-session.get', projectId: 'project', sessionId: contributionId }, 'member') as { latestReadySnapshotRef: SharedSnapshotRef }
    a.equal(entry.latestReadySnapshotRef.sourceRevision, 2, 'the pointer follows the owner stream without republishing')
  })
  await s.check(flow, 'project-session.versions.list', async (a: Assertions) => {
    const page = await s.call({ action: 'project-session.versions.list', projectId: 'project', sessionId: contributionId }, 'member') as { versions: Array<{ snapshotRef: SharedSnapshotRef }> }
    a.deepEqual(page.versions.map(version => version.snapshotRef.sourceRevision), [2, 1])
  })
  const secondCtx = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'second-space' }, bindingId: 'second-binding', scopeRevision: 1 }
  await s.source('second', secondCtx, 'owner')
  const secondPublication = await s.prepare(1, 'second contributor session', { ...secondCtx, streamId: 'second' }); await s.ready(secondPublication, secondCtx)
  await s.call({ ...secondCtx, action: 'shared-session.snapshot.finalize', publicationId: secondPublication.publicationId, operationId: 'second:final' })
  await s.claim('project', 'second')
  const firstPage = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1 }, 'member') as { sessions: Array<{ sessionId: string }>; next: string }
  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const secondPage = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1, after: firstPage.next }, 'member') as { sessions: Array<{ sessionId: string }>; next?: string }
    a.equal(firstPage.sessions.length, 1); a.equal(secondPage.sessions.length, 1); a.notEqual(firstPage.sessions[0]!.sessionId, secondPage.sessions[0]!.sessionId); a.equal(secondPage.next, undefined)
  })
})

flowTest('revocation is leaf-only, reports the full reference tree and passes to the project business owner', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const publication = await s.prepare(1, 'shared history'); await s.ready(publication)
  const parent = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: publication.publicationId, operationId: 'revoke:parent' }) as { snapshotRef: SharedSnapshotRef }
  const { sessionId: contributionId, context: contribution } = await s.claim('project', 'stream')
  const memberContext = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'member-space' }, bindingId: 'member-binding', scopeRevision: 1 }
  await s.source('member-stream', { ...memberContext, identity: { ...identity, nativeSessionId: 'member-native' } }, 'member')
  const memberPublication = await s.prepare(1, 'forked history', { ...memberContext, streamId: 'member-stream' }, 'member'); await s.ready(memberPublication, memberContext, 'member')
  await s.call({ ...memberContext, action: 'shared-session.snapshot.finalize', publicationId: memberPublication.publicationId, operationId: 'member:final' }, 'member')
  const member = await s.claim('project', 'member-stream', 'member')
  await s.call({ action: 'shared-session.derivation.record', ...contribution, parentSnapshotId: parent.snapshotRef.snapshotId, child: { adapterId: identity.adapterId, instanceId: identity.instanceId, nativeSessionId: 'member-native' }, requestId: 'fork:member', operationId: 'fork:member:record' }, 'member')
  await s.check(flow, 'project-session.references.get', async (a: Assertions) => {
    const references = await s.call({ action: 'project-session.references.get', projectId: 'project', sessionId: contributionId }, 'another-member') as ProjectSessionReferences
    a.equal(references.revocable, false)
    a.equal(references.references.length, 1)
    a.deepEqual({ kind: references.references[0]!.kind, sessionId: references.references[0]!.sessionId, contributorId: references.references[0]!.contributorId }, { kind: 'derived', sessionId: member.sessionId, contributorId: 'member' })
  })
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: contributionId }, 'another-member'), /only the contributor or the project business owner/) }, 'error')
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    const result = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: contributionId }) as { revoked: boolean; references: ProjectSessionReferences }
    a.equal(result.revoked, false); a.equal(result.references.references.length, 1)
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_bindings WHERE binding_id=$1 AND revoked_at IS NOT NULL', [contributionId])).rowCount, 0, 'a referenced contribution is never detached')
  })
  const link = { action: 'project-session.reference.add', projectId: 'project', sessionId: member.sessionId, referenceId: `task-link:project:task:${member.sessionId}`, label: '任务 task', createdBy: 'owner' }
  await s.check(flow, 'project-session.reference.add', async (a: Assertions) => { await a.rejects(s.call(link, 'owner', 'data-platform-server'), /collaboration service/) }, 'error')
  await s.check(flow, 'project-session.reference.add', async (a: Assertions) => { a.deepEqual(await s.call(link), { referenceId: link.referenceId, outcome: 'registered' }) })
  await s.check(flow, 'project-session.reference.add', async (a: Assertions) => { a.deepEqual(await s.call(link), { referenceId: link.referenceId, outcome: 'existing' }) })
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    const result = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: member.sessionId }, 'member') as { revoked: boolean; references: ProjectSessionReferences }
    a.equal(result.revoked, false); a.deepEqual(result.references.references.map(reference => reference.kind), ['task-link'])
  })
  await s.check(flow, 'project-session.reference.remove', async (a: Assertions) => {
    a.deepEqual(await s.call({ action: 'project-session.reference.remove', projectId: 'project', referenceId: link.referenceId }), { referenceId: link.referenceId, outcome: 'removed' })
    const result = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: member.sessionId }, 'member') as { revoked: boolean }
    a.equal(result.revoked, true, 'the contributor may withdraw a leaf contribution')
  })
  await s.check(flow, 'project-session.get', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.get', projectId: 'project', sessionId: member.sessionId }, 'another-member'), /not-found/) }, 'error')
  await s.check(flow, 'project-session.references.get', async (a: Assertions) => {
    const references = await s.call({ action: 'project-session.references.get', projectId: 'project', sessionId: contributionId }, 'another-member') as ProjectSessionReferences
    a.deepEqual(references.references, []); a.equal(references.revocable, true)
  })
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    const result = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: contributionId }, 'maintainer') as { revoked: boolean }
    a.equal(result.revoked, true, 'the project business owner owns the last word on a leaf contribution')
    const listed = await s.call({ action: 'project-session.list', projectId: 'project' }, 'maintainer') as { sessions: unknown[] }
    a.deepEqual(listed.sessions, [])
  })
  const departedContext = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'departed-space' }, bindingId: 'departed-binding', scopeRevision: 1 }
  await s.source('departed-stream', departedContext, 'departed')
  const departedPublication = await s.prepare(1, 'departed history', { ...departedContext, streamId: 'departed-stream' }, 'departed'); await s.ready(departedPublication, departedContext, 'departed')
  await s.call({ ...departedContext, action: 'shared-session.snapshot.finalize', publicationId: departedPublication.publicationId, operationId: 'departed:final' }, 'departed')
  const departed = await s.claim('project', 'departed-stream', 'departed')
  s.members.delete('departed')
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => { await a.rejects(s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: departed.sessionId }, 'departed'), /project membership required/) }, 'error')
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => { a.equal((await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: departed.sessionId }, 'maintainer') as { revoked: boolean }).revoked, true) })
})

caseTest('session source identity survives restart and isolates account, service and device partitions', { category: 'unit', reason: 'A physical source keeps one stream identity across restarts, while distinct identity partitions must stay isolated.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'project-queue-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const partition = { subject: 'owner', serviceBindingId: `sha256:${'a'.repeat(64)}`, instanceId: 'device' }, native = { ...identity, nativeOwner: { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const } }
  const first = new SharedSessionQueue(directory, partition), source = await first.source(native)
  const reopened = new SharedSessionQueue(directory, partition); checkpoint.equal((await reopened.source(native)).streamId, source.streamId)
  for (const other of [{ ...partition, subject: 'other' }, { ...partition, serviceBindingId: `sha256:${'b'.repeat(64)}` }, { ...partition, instanceId: 'other-device' }]) checkpoint.notEqual((await new SharedSessionQueue(directory, other).source({ ...native, instanceId: other.instanceId })).streamId, source.streamId)
  const [idA, idB, concurrentSources] = await Promise.all([
    sessionInstanceId(directory),
    sessionInstanceId(directory),
    Promise.all(Array.from({ length: 6 }, (_, index) => first.source({ ...native, nativeSessionId: `concurrent-${index}` }))),
  ])
  checkpoint.equal(idA, idB)
  checkpoint.equal(new Set(concurrentSources.map(item => item.streamId)).size, 6)
  checkpoint.equal((await first.source(native)).streamId, source.streamId)
})

flowTest('snapshots accept the native size ceiling and reject oversized descriptors before publication', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const native = { format: 'icode-session-json', schemaVersion: 1, sessionId: identity.nativeSessionId, checkpoint: 'bounded', sha256: sessionHash(Buffer.from('bounded')), bytes: 512 * 1024 * 1024, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' }
  await s.check(flow, 'shared-session.snapshot.prepare', async (a: Assertions) => {
    const prepared = await s.prepare(1, 'bounded', { descriptor: { ...descriptor('bounded'), native, source: { cwd: '/workspace', deviceId: identity.instanceId } } })
    a.equal(typeof prepared.publicationId, 'string')
  })
  await s.check(flow, 'shared-session.snapshot.prepare', async (a: Assertions) => {
    await a.rejects(s.prepare(2, 'oversized', { descriptor: { ...descriptor('bounded'), source: { cwd: '/workspace', deviceId: identity.instanceId }, native: { ...native, bytes: native.bytes + 1 } } }), /native.bytes/)
  }, 'error')
})

caseTest('manifest-only prepare forwards optional contentMd5Base64 and chunk verify skips server re-read', { category: 'unit', reason: 'Verifies ContentTransfer manifest-only contract: object.prepare accepts optional contentMd5Base64 from input or object and rejects malformed/conflicting values, chunk object.verify validates stat without calling createDownloadAccess/fetchObject, and page object.verify keeps conditional download + SHA-256 verification.' }, async t => {
  const s = await setup(); t.after(() => s.close()); await s.source()
  const pub = await s.prepare(1, 'manifest-only payload')
  const chunkMd5 = createHash('md5').update(pub.bytes).digest('base64')
  const pageMd5 = createHash('md5').update(pub.page).digest('base64')

  const withoutMd5 = await s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: pub.chunk }) as { state: string; ticket: UploadAccess }
  checkpoint.equal(withoutMd5.state, 'upload')
  checkpoint.equal(s.uploadAccessCalls.at(-1)?.contentMd5Base64, undefined)

  await s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: pub.chunk, contentMd5Base64: chunkMd5 })
  checkpoint.equal(s.uploadAccessCalls.at(-1)?.contentMd5Base64, chunkMd5)

  await s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: { ...pub.root, contentMd5Base64: pageMd5 } })
  checkpoint.equal(s.uploadAccessCalls.at(-1)?.contentMd5Base64, pageMd5)

  await checkpoint.rejects(s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: pub.chunk, contentMd5Base64: 'not-base64-md5' }), /contentMd5Base64/)
  await checkpoint.rejects(s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: { ...pub.chunk, contentMd5Base64: pageMd5 }, contentMd5Base64: chunkMd5 }), /contentMd5Base64/)

  await s.uploadBytes(withoutMd5.ticket, pub.bytes)
  const downloadsBeforeChunk = s.downloadAccessCalls.length, fetchesBeforeChunk = s.fetchObjectCalls.length
  const verifiedChunk = await s.call({ action: 'shared-session.object.verify', publicationId: pub.publicationId, object: pub.chunk }) as { state: string }
  checkpoint.equal(verifiedChunk.state, 'verified')
  checkpoint.equal(s.downloadAccessCalls.length, downloadsBeforeChunk)
  checkpoint.equal(s.fetchObjectCalls.length, fetchesBeforeChunk)

  const preparedPage = await s.call({ action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: pub.root, contentMd5Base64: pageMd5 }) as { state: string; ticket: UploadAccess }
  await s.uploadBytes(preparedPage.ticket, pub.page)
  const downloadsBeforePage = s.downloadAccessCalls.length, fetchesBeforePage = s.fetchObjectCalls.length
  const verifiedPage = await s.call({ action: 'shared-session.object.verify', publicationId: pub.publicationId, object: pub.root }) as { state: string }
  checkpoint.equal(verifiedPage.state, 'verified')
  checkpoint.equal(s.downloadAccessCalls.length, downloadsBeforePage + 1)
  checkpoint.equal(s.fetchObjectCalls.length, fetchesBeforePage + 1)
})

flowTest('project-session.list orders by latest activity with composite cursor, enriches taskRefs and emits sync-shared peer events', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const s = await setup(); t.after(() => s.close())
  const ctxA = { scope, bindingId: 'binding-a', scopeRevision: 1 }
  const ctxB = { scope, bindingId: 'binding-b', scopeRevision: 1 }
  await s.source('stream-a', { ...ctxA, identity: { ...identity, nativeSessionId: 'native-a' }, title: '较早会话' })
  await s.source('stream-b', { ...ctxB, identity: { ...identity, nativeSessionId: 'native-b' }, title: '最新同步会话' })
  const pubA = await s.prepare(1, 'older snapshot', { ...ctxA, streamId: 'stream-a' }); await s.ready(pubA, ctxA)
  await s.call({ ...ctxA, action: 'shared-session.snapshot.finalize', publicationId: pubA.publicationId, operationId: 'order:final:a' })
  const claimA = await s.claim('project', 'stream-a')
  const claimB = await s.claim('project', 'stream-b')
  const pubB = await s.prepare(1, 'newer snapshot', { ...ctxB, streamId: 'stream-b' }); await s.ready(pubB, ctxB)
  const pubBFinal = await s.call({ ...ctxB, action: 'shared-session.snapshot.finalize', publicationId: pubB.publicationId, operationId: 'order:final:b' }) as { snapshotRef: SharedSnapshotRef }
  await s.call({ action: 'project-session.snapshot.grant', streamId: 'stream-b', snapshotId: pubBFinal.snapshotRef.snapshotId, explicitProjectId: 'project' })

  await s.check(flow, 'project-session.reference.add', async (a: Assertions) => {
    await s.call({
      action: 'project-session.reference.add',
      projectId: 'project',
      sessionId: claimB.sessionId,
      referenceId: 'task-link:structured-1',
      label: '任务 task-1 / 节点 node-1',
      taskId: 'task-1',
      nodeId: 'node-1',
      linkId: 'link-1',
      createdBy: 'owner',
    })
    const refs = await s.call({ action: 'project-session.references.get', projectId: 'project', sessionId: claimB.sessionId }) as ProjectSessionReferences
    a.equal(refs.references[0]?.taskId, 'task-1')
    a.equal(refs.references[0]?.nodeId, 'node-1')
    a.equal(refs.references[0]?.linkId, 'link-1')
  })

  await s.check(flow, 'project-session.query', async (a: Assertions) => {
    const result = await s.call({
      action: 'project-session.query', projectId: 'project', taskLinkState: 'linked', sourceKind: 'shared-snapshot',
      taskId: 'task-1', nodeId: 'node-1', query: '任务 TASK-1 / 节点', includeTotal: true, includeFacets: true, limit: 1,
    }) as { sessions: Array<{ sessionId: string }>; totalCount: number; facets: { total: number; sharedSnapshotCount: number } }
    a.deepEqual(result.sessions.map(item => item.sessionId), [claimB.sessionId])
    a.equal(result.totalCount, 1)
    a.equal(result.facets.total, 2)
    a.equal(result.facets.sharedSnapshotCount, 2)
  })

  let page1Next: string | undefined
  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const page1 = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1 }) as { sessions: Array<{ sessionId: string; taskRefs?: Array<{ taskId?: string; nodeId?: string }> }>; next?: string }
    a.equal(page1.sessions.length, 1)
    a.equal(page1.sessions[0]?.sessionId, claimB.sessionId, 'most recently synced session appears first')
    a.equal(page1.sessions[0]?.taskRefs?.[0]?.taskId, 'task-1')
    a.equal(page1.sessions[0]?.taskRefs?.[0]?.nodeId, 'node-1')
    a.ok(page1.next?.startsWith('p:'), 'returns composite pagination cursor')
    page1Next = page1.next
  })

  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const page2 = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1, after: page1Next }) as { sessions: Array<{ sessionId: string }>; next?: string }
    a.equal(page2.sessions.length, 1)
    a.equal(page2.sessions[0]?.sessionId, claimA.sessionId)
    a.equal(page2.next, undefined)
  })

  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    const revoked = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: claimA.sessionId }) as { revoked: boolean }
    a.equal(revoked.revoked, true)
    const listed = await s.call({ action: 'project-session.query', projectId: 'project', visibilityMode: 'all' }) as { sessions: Array<{ sessionId: string; snapshotState: string }> }
    a.equal(listed.sessions.some(item => item.sessionId === claimA.sessionId), false, 'revoked session disappears from project-session.query')
    a.equal(listed.sessions.some(item => item.sessionId === claimB.sessionId && item.snapshotState === 'synced'), true)
  })

  await s.check(flow, 'project-session.claim', async (a: Assertions) => {
    const longBoundaryTitle = `${'A'.repeat(255)} B tail`
    await s.database.query('UPDATE ss_sources SET title=$2 WHERE stream_id=$1', ['stream-a', longBoundaryTitle])
    await s.claim('project', 'stream-a')
    const listed = await s.call({ action: 'project-session.query', projectId: 'project', visibilityMode: 'all' }) as { sessions: Array<{ sessionId: string; title: string; latestRevision?: number; latestReadySnapshotRef?: { sourceRevision?: number; snapshotId?: string } }> }
    const reclaimed = listed.sessions.find(item => item.sessionId === claimA.sessionId)
    a.ok(reclaimed, 're-claimed session reappears in project-session.query')
    a.equal(reclaimed?.latestReadySnapshotRef?.sourceRevision, reclaimed?.latestRevision, 'snapshot-backed query rows expose latestReadySnapshotRef')
    a.ok(typeof reclaimed?.latestReadySnapshotRef?.snapshotId === 'string' && reclaimed.latestReadySnapshotRef.snapshotId.length > 0)
  })

  await s.smDatabase.query(`UPDATE sm_snapshot_grants SET created_at = '2026-12-08T10:00:00.123900Z'::timestamptz WHERE stream_id = 'stream-b'`)
  await s.smDatabase.query(`UPDATE sm_snapshot_grants SET created_at = '2026-12-08T10:00:00.123100Z'::timestamptz WHERE stream_id = 'stream-a'`)
  let microNext: string | undefined
  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const p1 = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1 }) as { sessions: Array<{ sessionId: string }>; next?: string }
    a.equal(p1.sessions[0]?.sessionId, claimB.sessionId)
    a.ok(p1.next)
    microNext = p1.next
  })
  await s.check(flow, 'project-session.list', async (a: Assertions) => {
    const p2 = await s.call({ action: 'project-session.list', projectId: 'project', limit: 1, after: microNext }) as { sessions: Array<{ sessionId: string }>; next?: string }
    a.equal(p2.sessions.length, 1, 'same-millisecond row with smaller microseconds must not be skipped')
    a.equal(p2.sessions[0]?.sessionId, claimA.sessionId)
  })

  const childIdentity = { ...identity, nativeSessionId: 'native-child-lineage' }
  const childCtx = { scope, bindingId: 'binding-child', scopeRevision: 1 }
  const latestB = (await s.database.query<{ snapshot: SharedSnapshotRef }>('SELECT snapshot FROM ss_snapshots WHERE stream_id=$1 ORDER BY source_revision DESC LIMIT 1', ['stream-b'])).rows[0]!.snapshot
  await s.call({
    ...claimB.context,
    action: 'shared-session.derivation.record',
    operationId: 'derive-child-1',
    requestId: 'req-derive-child-1',
    parentSnapshotId: latestB.snapshotId,
    child: { adapterId: childIdentity.adapterId, instanceId: childIdentity.instanceId, nativeSessionId: childIdentity.nativeSessionId },
  })
  await s.source('stream-child', { ...childCtx, identity: childIdentity, title: '派生子会话' })
  let claimChildSessionId = ''
  await s.check(flow, 'project-session.claim', async (a: Assertions) => {
    const claimChild = await s.claim('project', 'stream-child')
    claimChildSessionId = claimChild.sessionId
    const q = await s.call({ action: 'project-session.query', projectId: 'project', visibilityMode: 'all' }) as { sessions: Array<{ sessionId: string; lineage?: { childCount?: number } }> }
    a.equal(q.sessions.find(item => item.sessionId === claimB.sessionId)?.lineage?.childCount, 1, 'parent childCount increments to 1 on child claim')
  })
  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: claimChildSessionId })
    const q = await s.call({ action: 'project-session.query', projectId: 'project', visibilityMode: 'all' }) as { sessions: Array<{ sessionId: string; lineage?: { childCount?: number } }> }
    a.equal(q.sessions.find(item => item.sessionId === claimB.sessionId)?.lineage?.childCount ?? 0, 0, 'parent childCount decrements back to 0 on child revoke')
  })

  await s.check(flow, 'project-session.revoke', async (a: Assertions) => {
    const rev = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: claimA.sessionId }) as { revoked: boolean; revokedAt: string }
    a.equal(rev.revoked, true)
    a.equal(typeof rev.revokedAt, 'string')
  })
  const ctxD = { scope, bindingId: 'binding-d', scopeRevision: 1 }
  await s.source('stream-d', { ...ctxD, identity: { ...identity, nativeSessionId: 'native-d' }, title: '重提与撤销状态对齐会话' })
  const claimD1 = await s.claim('project', 'stream-d')
  const revokedD = await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: claimD1.sessionId }) as { revoked: boolean; revokedAt: string }
  await s.check(flow, 'project-session.claim', async (a: Assertions) => {
    const reclaimed = await s.claim('project', 'stream-d')
    const listed = await s.call({ action: 'project-session.get', projectId: 'project', sessionId: reclaimed.sessionId }, 'member') as { claimedAt?: string }
    a.ok(Date.parse(String(listed.claimedAt)) > Date.parse(revokedD.revokedAt), 're-claim claimedAt must strictly advance past prior revokedAt')
  })
})

flowTest('bridge retries a committed archive after project index rollback before advancing its cursor', { category: 'business' }, async (flow, t) => {
  const s = await setup()
  t.after(() => s.close())
  const dataDir = await mkdtemp(join(tmpdir(), 'bridge-index-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const principal = { contractVersion: 1 as const, subject: 'owner', serviceBindingId: 'sha256:' + sessionHash('http://127.0.0.1:45832/') }
  const sessionId = 'rollback'
  const state = async () => (await sessionTextStates(dataDir, principal))[sessionId]!
  const requests: Record<string, unknown>[] = []
  const report = (size: number) => new DomainSessionBridge({
    dataDir, consent: () => true, logger: { info() {}, warn() {}, error() {} },
  }).bridgeExtractedSessions({
    identity: principal,
    call: async (_, raw) => {
      const { input } = raw as { input: Record<string, unknown> }
      if (input.action === 'shared-session.index.upsert') requests.push(input)
      return s.call(input)
    },
    sessions: [{
      sessionId, boundProjectId: 'project', tool: 'synthetic', cwd: dataDir, title: 'Session ' + size,
      watermark: String(size), contentHash: String(size), turns: [],
      readText: async cursor => ({
        sessionId, replace: !cursor, cursor: String(size), touchedFiles: ['shared.ts'],
        turns: Array.from({ length: size }, (_, i) => ({
          turnId: 'turn-' + i, turnNumber: i, role: i % 2 ? 'assistant' as const : 'user' as const,
          content: 'Visible message ' + i, createdAt: '2026-01-01T00:00:00Z', touchedFiles: ['turn-' + i + '.ts'],
        })).slice(Number(cursor ?? 0)),
      }),
    }],
  })
  const query = async () => (await s.call({
    action: 'project-session.query', projectId: 'project', visibilityMode: 'all',
  }, 'member') as { sessions: Record<string, unknown>[] }).sessions
  const grants = async () => (await s.smDatabase.query('SELECT binding_id FROM sm_snapshot_grants WHERE capture_key=$1', [sessionHash('4')])).rows
  await report(2)
  const initial = await state()
  const [original] = await query()
  await s.smDatabase.query(`ALTER TABLE sm_snapshot_grants ADD CONSTRAINT fail_append CHECK (capture_key <> '${sessionHash('4')}')`)
  await s.check(flow, 'shared-session.index.upsert', async (a: Assertions) => {
    const failed = await report(4)
    a.equal(failed.failed, 1)
    a.match(failed.failures[0]!.reason, /fail_append/)
    const pending = await state()
    a.equal(pending.outcome, 'retryable')
    a.equal(pending.version, initial.version)
    a.equal(pending.cursor, '2')
    a.equal(pending.hashes?.length, 2)
    a.deepEqual(await query(), [original])
    a.deepEqual(await grants(), [])
  }, 'error')
  const head = async () => (await s.database.query<{ version: string; revision: string; synced_ms: string }>('SELECT * FROM ss_text_heads')).rows[0]!
  const committed = await head()
  const uploads = s.uploadAccessCalls.length
  await s.check(flow, 'shared-session.index.upsert', async (a: Assertions) => {
    const failed = await report(4)
    a.equal(failed.failed, 1)
    a.match(failed.failures[0]!.reason, /fail_append/)
    a.equal((await state()).outcome, 'retryable')
    a.equal((await state()).cursor, '2')
    a.deepEqual(await head(), committed)
    a.deepEqual(await query(), [original])
    a.deepEqual(await grants(), [])
  }, 'error')
  await s.smDatabase.query('ALTER TABLE sm_snapshot_grants DROP CONSTRAINT fail_append')
  await s.check(flow, 'shared-session.index.upsert', async (a: Assertions) => {
    a.equal(Number(committed.revision), 2)
    a.notEqual(committed.version, initial.version)
    const result = await report(4)
    a.equal(result.bridged, 1, JSON.stringify(result.failures))
    a.deepEqual(requests.at(-1), requests.at(-2))
    a.deepEqual(requests.at(-1), requests.at(-3))
    const saved = await state()
    a.equal(saved.outcome, 'bridged')
    a.equal(saved.version, committed.version)
    a.equal(saved.cursor, '4')
    a.equal(saved.hashes?.length, 4)
    const rows = await query()
    a.equal(rows.length, 1)
    const entry = rows[0]!
    a.equal(entry.sessionId, original!.sessionId)
    a.equal(entry.textVersion, saved.version)
    a.equal(entry.textSyncedAt, new Date(Number(committed.synced_ms)).toISOString())
    a.equal(entry.title, 'Session 4')
    a.equal(entry.turnCount, 4)
    a.equal(entry.latestPreview, 'Visible message 3')
    a.equal(entry.meaningful, true)
    a.deepEqual(entry.touchedFiles, ['shared.ts', 'turn-2.ts', 'turn-3.ts'])
    a.deepEqual(await grants(), [{ binding_id: entry.sessionId }])
    a.deepEqual(await head(), committed)
    a.equal(s.uploadAccessCalls.length, uploads)
    a.equal((await report(4)).skipped, 1)
  })
})

flowTest('only the final batch restores a rolled back project binding and its pending task once', { category: 'business' }, async (flow, t) => {
  const s = await setup()
  t.after(() => s.close())
  await s.source()
  await s.call({
    action: 'project-session.pending-task-link.register', projectId: 'project', adapterId: identity.adapterId,
    nativeSessionId: identity.nativeSessionId, taskId: 'task', linkId: 'link', taskMeta: { primaryDomain: 'billing' },
  })
  const action = 'shared-session.index.upsert'
  const input = {
    action, streamId: 'stream', tool: 'synthetic', title: 'Archived', cwd: '/work', repoIdentity: 'repo',
    indexedRevision: 7, touchedFiles: ['one.ts'], projectAttribution: { projectId: 'project' }, captureKey: sessionHash('capture'),
  }
  const message = { turnId: 'a', turnNumber: 1, role: 'user' as const, content: 'Prompt', createdAt: '2026-01-01T00:00:00Z' }
  const first = { ...input, text: { ...sessionText([message]), final: false } }
  const last = { ...input, text: { ...first.text, offset: 1, final: true, messages: [
    { ...message, turnId: 'b', role: 'assistant', content: 'Password=hidden-value', touchedFiles: ['two.ts'] },
  ] } }
  await s.call(first)
  await s.smDatabase.query("ALTER TABLE sm_references ADD CONSTRAINT fail_link CHECK (task_id <> 'task')")
  await s.check(flow, action, async (a: Assertions) => {
    await a.rejects(s.call(last), /fail_link/)
  }, 'error')
  await s.smDatabase.query('ALTER TABLE sm_references DROP CONSTRAINT fail_link')
  const uploads = s.uploadAccessCalls.length
  await s.check(flow, action, async (a: Assertions) => {
    await a.rejects(s.call(last, 'member'), /permission-denied/)
  }, 'error')
  await s.check(flow, action, async (a: Assertions) => {
    await a.rejects(s.call({ ...last, projectAttribution: { projectId: 'other' } }), /revision-conflict/)
  }, 'error')
  await s.check(flow, action, async (a: Assertions) => {
    const replay = await s.call(first) as { replay: boolean }
    a.equal(replay.replay, true)
    for (const table of ['sm_session_index', 'sm_bindings', 'sm_references', 'sm_snapshot_grants']) {
      a.equal((await s.smDatabase.query('SELECT 1 FROM ' + table)).rowCount, 0)
    }
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_pending_task_links')).rowCount, 1)
  })
  const versions = async () => (await s.smDatabase.query(`SELECT i.xmin, b.xmin AS binding, g.xmin AS grant_tx, r.xmin AS link
    FROM sm_session_index i JOIN sm_bindings b USING(stream_id) JOIN sm_snapshot_grants g USING(stream_id,binding_id)
    JOIN sm_references r ON r.session_id=b.binding_id`)).rows
  await s.check(flow, action, async (a: Assertions) => {
    const receipt = await s.call({ ...last, title: 'Wrong', tool: 'wrong', cwd: '/wrong', repoIdentity: 'wrong', indexedRevision: 99, touchedFiles: ['wrong'] }) as Record<string, unknown>
    a.equal(receipt.published, true)
    a.equal(receipt.replay, true)
    a.equal(receipt.reconciledTasks, 1)
    a.equal(receipt.redactedTurns, 1)
    const fields = 'indexed_revision,tool,title,cwd,repo_identity,touched_files,turn_count,latest_preview,meaningful'
    const archive = await s.database.query(`SELECT ${fields},h.version AS text_version,h.revision AS text_revision,h.synced_ms
      FROM ss_text_index JOIN ss_text_heads h USING(stream_id)`)
    const index = await s.smDatabase.query(`SELECT ${fields},text_version,text_revision,synced_ms FROM sm_session_index`)
    a.deepEqual(index.rows, archive.rows)
    a.equal(index.rows[0]!.latest_preview, 'Password=[REDACTED]')
    a.equal((await s.smDatabase.query('SELECT 1 FROM sm_pending_task_links')).rowCount, 0)
    const item = await s.call({ action: 'project-session.get', projectId: 'project', sessionId: receipt.projectSessionId }) as { domainKey: string; taskRefs: unknown[] }
    a.equal(item.domainKey, 'billing')
    a.equal(item.taskRefs.length, 1)
  })
  await s.call({ ...input, title: 'Renamed' })
  const before = await versions()
  await s.check(flow, action, async (a: Assertions) => {
    const duplicate = await s.call({ ...last, captureKey: sessionHash('different') }) as Record<string, unknown>
    a.equal(duplicate.replay, true)
    a.equal(duplicate.reconciledTasks, undefined)
    a.equal(before.length, 1)
    a.deepEqual(await versions(), before)
    a.equal(s.uploadAccessCalls.length, uploads)
  })
})

for (const dialect of ['postgres', 'sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  flowTest(`${dialect} delayed archive replay rechecks membership, revision and revocation under concurrent updates`, { category: 'business' }, async (flow, t) => {
    const dir = await mkdtemp(join(tmpdir(), 'delayed-replay-'))
    const s = await setup(dialect === 'sqlite' ? sqliteFixtureUrl(join(dir, 'store.sqlite')) : dialect === 'mysql' ? process.env.ICODE_TEST_MYSQL_URL! : undefined)
    t.after(async () => { await s.close(); await rm(dir, { recursive: true, force: true }) })
    await s.source()
    const action = 'shared-session.index.upsert'
    const base = { action, streamId: 'stream', projectAttribution: { projectId: 'project', explicit: true } }
    const append = (version: string, baseVersion: string | null, offset: number) => ({
      ...base, captureKey: sessionHash(version), text: { ...sessionText([{
        turnId: version, turnNumber: offset, role: 'user', content: 'Message ' + version, createdAt: '2026-01-01T00:00:00Z',
      }], baseVersion, version), offset },
    })
    const { projectSessionId: sessionId } = await s.call(append('first', null, 0)) as { projectSessionId: string }
    const next = append('second', 'first', 1)
    const transaction = s.smDatabase.transaction
    const rollback: PluginDatabase['transaction'] = (body, options) => transaction(async tx => {
      await body(tx)
      throw new Error('rollback before commit')
    }, options)
    s.smDatabase.transaction = rollback
    await s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call(next), /rollback before commit/)
    }, 'error')
    s.smDatabase.transaction = transaction
    await s.source('other', { bindingId: 'other-binding', identity: { ...identity, instanceId: 'other-device' } })
    await s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call({ ...next, streamId: 'other' }), /different update/)
    }, 'error')
    const delayReplay = (label: string) => {
      const gate = testGate(t, label)
      const call = s.service.call.bind(s.service)
      s.service.call = async (...args) => {
        const result = await call(...args)
        if ((result as { replay?: boolean }).replay) {
          s.service.call = call
          await gate.enter()
        }
        return result
      }
      return gate
    }
    const denied = delayReplay('membership changed after replay')
    const lostAccess = s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call(next), /permission-denied/)
    }, 'error')
    await denied.entered
    s.members.delete('owner')
    denied.release()
    await lostAccess
    s.members.add('owner')
    const advanced = delayReplay('archive advances while project transaction fails again')
    const superseded = s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call(next), /revision-conflict/)
    }, 'error')
    await advanced.entered
    const third = append('third', 'second', 2)
    s.smDatabase.transaction = rollback
    await s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call(third), /rollback before commit/)
    }, 'error')
    s.smDatabase.transaction = transaction
    advanced.release()
    await superseded
    const stale = delayReplay('newer publication after replay')
    const late = s.check(flow, action, async (a: Assertions) => {
      await a.rejects(s.call(third), /revision-conflict/)
    }, 'error')
    await stale.entered
    const newest = append('fourth', 'third', 3)
    await s.call(newest)
    stale.release()
    await late
    await s.check(flow, 'project-session.get', async (a: Assertions) => {
      const item = await s.call({ action: 'project-session.get', projectId: 'project', sessionId }) as Record<string, unknown>
      a.equal(item.textVersion, 'fourth')
      a.equal(item.turnCount, 4)
      a.equal(item.latestPreview, 'Message fourth')
      a.equal((await s.smDatabase.query(`SELECT 1 FROM ${tableName(s.smDatabase, 'sm_snapshot_grants')}`)).rowCount, 2)
    })
    const revoked = delayReplay('revocation after replay')
    const retry = s.check(flow, action, async (a: Assertions) => {
      const receipt = await s.call(newest) as { excluded?: boolean }
      a.equal(receipt.excluded, true)
    })
    await revoked.entered
    await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId })
    revoked.release()
    await retry
    await s.check(flow, 'project-session.query', async (a: Assertions) => {
      const page = await s.call({ action: 'project-session.query', projectId: 'project', visibilityMode: 'all' }) as { sessions: unknown[] }
      a.deepEqual(page.sessions, [])
      a.equal((await s.smDatabase.query(`SELECT 1 FROM ${tableName(s.smDatabase, 'sm_snapshot_grants')}`)).rowCount, 0)
    })
  })
}

for (const dialect of ['postgres', 'sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  flowTest(`${dialect} project reads require a confirmed capture for each snapshot`, { category: 'business', timeout: 60000 }, async (flow, t) => {
    const dir = await mkdtemp(join(tmpdir(), 'snapshot-grant-'))
    const s = await setup(dialect === 'sqlite' ? sqliteFixtureUrl(join(dir, 'store.sqlite')) : dialect === 'mysql' ? process.env.ICODE_TEST_MYSQL_URL! : undefined)
    t.after(async () => { await s.close(); await rm(dir, { recursive: true, force: true }) })
    await s.source()
    const index = (revision: number, projectId?: string) => s.call({
      action: 'shared-session.index.upsert', streamId: 'stream', title: 'title-' + revision, captureKey: String(revision).repeat(64),
      ...(projectId ? { projectAttribution: { projectId } } : {}),
    }) as Promise<{ projectSessionId: string }>
    const publish = async (revision: number) => {
      const p = await s.prepare(revision, 'native-' + revision)
      await s.ready(p)
      const receipt = await s.call({ action: 'shared-session.snapshot.finalize', operationId: 'finish-' + revision,
        publicationId: p.publicationId }) as { snapshotRef: SharedSnapshotRef }
      await s.call({ action: 'project-session.snapshot.grant', streamId: 'stream',
        snapshotId: receipt.snapshotRef.snapshotId, captureKey: String(revision).repeat(64) })
      return { ...receipt.snapshotRef, path: [p.root.sha256, p.chunk.sha256] }
    }
    const first = await publish(1)
    const { projectSessionId: sessionId } = await index(1, 'project')
    const pointer = { scope: projectScope, bindingId: sessionId, scopeRevision: 1 }
    for (const target of ['other', undefined]) {
      await s.check(flow, 'shared-session.index.upsert', async (a: Assertions) => {
        await a.rejects(index(2, target), /revision-conflict/)
      }, 'error')
    }
    const second = await publish(2)
    await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => {
      const personal = await s.call({ action: 'shared-session.snapshot.get', snapshotId: second.snapshotId }) as { snapshotRef: SharedSnapshotRef }
      a.equal(personal.snapshotRef.snapshotId, second.snapshotId)
    })
    for (const action of ['project-session.get', 'shared-session.binding.get']) {
      await s.check(flow, action, async (a: Assertions) => {
        const item = await s.call({ action, ...pointer, projectId: 'project', sessionId }, 'member') as { latestReadySnapshotRef: SharedSnapshotRef }
        a.equal(item.latestReadySnapshotRef.snapshotId, first.snapshotId)
      }, 'ok', 'session-management-server')
    }
    await s.check(flow, 'project-session.query', async (a: Assertions) => {
      const page = await s.call({
        action: 'project-session.query', projectId: 'project', sourceKind: 'shared-snapshot', includeTotal: true,
      }, 'member') as { sessions: Array<{ latestReadySnapshotRef: SharedSnapshotRef }>; totalCount: number }
      a.equal(page.totalCount, 1)
      a.deepEqual(page.sessions.map(item => item.latestReadySnapshotRef.snapshotId), [first.snapshotId])
    })
    await index(3, 'project')
    const third = await publish(3)
    const sameRoot = await s.prepare(4, 'native-3')
    await s.ready(sameRoot)
    const privateVersion = await s.call({ action: 'shared-session.snapshot.finalize', operationId: 'private-4',
      publicationId: sameRoot.publicationId }) as { snapshotRef: SharedSnapshotRef }
    await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => {
      a.deepEqual(privateVersion.snapshotRef.root, third.root)
      await a.rejects(s.call({ action: 'shared-session.snapshot.get', ...pointer, snapshotId: privateVersion.snapshotRef.snapshotId }, 'member'), /not-found/)
    }, 'error')
    await s.check(flow, 'project-session.versions.list', async (a: Assertions) => {
      const page = await s.call({ action: 'project-session.versions.list', projectId: 'project', sessionId }, 'member') as { versions: { snapshotRef: SharedSnapshotRef }[] }
      a.deepEqual(page.versions.map(v => v.snapshotRef.sourceRevision), [3, 1])
    })
    await s.check(flow, 'shared-session.snapshot.get', async (a: Assertions) => {
      await a.rejects(s.call({ action: 'shared-session.snapshot.get', ...pointer, snapshotId: second.snapshotId }, 'member'), /not-found/)
    }, 'error')
    await s.check(flow, 'shared-session.content.resolve', async (a: Assertions) => {
      await a.rejects(s.call({ action: 'shared-session.content.resolve', reference: { ...pointer, snapshotId: second.snapshotId, path: second.path } }, 'member'), /personal session scope required/)
    }, 'error')
    await s.check(flow, 'shared-session.derivation.record', async (a: Assertions) => {
      await a.rejects(s.call({ action: 'shared-session.derivation.record', ...pointer, parentSnapshotId: second.snapshotId,
        operationId: 'blocked-derivation', requestId: 'child', child: { adapterId: identity.adapterId, instanceId: identity.instanceId, nativeSessionId: 'child-blocked' } }, 'member'), /not-found/)
    }, 'error')
  })

  flowTest(`${dialect} shared-session publication, claim and revoke`, { category: 'business', timeout: 60000 }, async (flow, t) => {
    const dir = await mkdtemp(join(tmpdir(), 'session-backend-'))
    const s = await setup(dialect === 'sqlite' ? sqliteFixtureUrl(join(dir, 'store.sqlite')) : dialect === 'mysql' ? process.env.ICODE_TEST_MYSQL_URL! : undefined)
    t.after(async () => { await s.close(); await rm(dir, { recursive: true, force: true }) })
    await s.source()
    const publication = await s.prepare(1, 'shared')
    await s.ready(publication)
    const finalized = await s.call({ action: 'shared-session.snapshot.finalize', publicationId: publication.publicationId, operationId: 'final:1' }) as { snapshotRef: SharedSnapshotRef }
    const claimed = await s.claim('project', 'stream')
    const list = async () => (await s.call({ action: 'project-session.list', projectId: 'project' }, 'member') as { sessions: Array<{ sessionId: string }> }).sessions
    await s.check(flow, 'project-session.list', async (assert: Assertions) => {
      assert.deepEqual((await list()).map(item => item.sessionId), [claimed.sessionId])
      assert.equal((await s.service.checkStoredSnapshot(finalized.snapshotRef)).state, 'consistent')
    })
    await s.check(flow, 'project-session.query', async (assert: Assertions) => {
      const page = await s.call({
        action: 'project-session.query', projectId: 'project', sourceKind: 'shared-snapshot', sortBy: 'turnCount',
        query: 'NATIVE', includeFacets: true, includeTotal: true,
      }, 'member') as { sessions: Array<{ sessionId: string }>; totalCount: number; facets: { sharedSnapshotCount: number } }
      assert.deepEqual(page.sessions.map(item => item.sessionId), [claimed.sessionId])
      assert.equal(page.totalCount, 1)
      assert.equal(page.facets.sharedSnapshotCount, 1)
    })
    await s.check(flow, 'project-session.domain.stats', async (assert: Assertions) => {
      const result = await s.call({ action: 'project-session.domain.stats', projectId: 'project' }, 'member') as { totalByDomain: unknown }
      assert.deepEqual(result.totalByDomain, {})
    })
    const upsert = (input: Record<string, unknown>) => s.call({ action: 'shared-session.index.upsert', streamId: 'stream', projectAttribution: { projectId: 'project' }, ...input })
    const read = { action: 'project-session.text.read', projectId: 'project', sessionId: claimed.sessionId }
    const initial = sessionText([
      { turnId: 'a', turnNumber: 1, role: 'user', content: 'Verify the visible prompt', createdAt: '2026-01-01T00:00:00Z' },
      { turnId: 'b', turnNumber: 1, role: 'assistant', content: 'Verify the visible response', createdAt: '2026-01-01T00:00:00Z' },
    ])
    await upsert({ text: initial })
    const first = await s.call({ ...read, lastTurns: 1 }) as { version: string; nextCursor: string }
    await s.check(flow, 'project-session.text.read', async (a: Assertions) => {
      const older = await s.call({ ...read, cursor: first.nextCursor }) as { turns: Array<{ turnId: string }> }
      a.deepEqual(older.turns.map(t => t.turnId), ['a'])
    })
    const messages = initial.messages
    await upsert({ text: sessionText(messages, first.version, 'visible') })
    await s.check(flow, 'project-session.query', async (a: Assertions) => {
      const page = await s.call({ action: 'project-session.query', projectId: 'project' }, 'member') as { sessions: Array<{ textVersion: string }> }
      a.deepEqual(page.sessions.map(item => item.textVersion), ['visible'])
    })
    const state = async () => {
      const counts = []
      for (const name of ['ss_sources', 'ss_bindings', 'ss_receipts', 'ss_snapshots']) {
        counts.push((await s.database.query(`SELECT COUNT(*) AS n FROM ${tableName(s.database, name)}`)).rows[0]!.n)
      }
      for (const name of ['sm_bindings', 'sm_references', 'sm_derivations', 'sm_receipts', 'sm_snapshot_grants']) {
        counts.push((await s.smDatabase.query(`SELECT COUNT(*) AS n FROM ${tableName(s.smDatabase, name)}`)).rows[0]!.n)
      }
      return [...counts, s.uploadAccessCalls.length]
    }
    const before = await state()
    const downloads = s.downloadAccessCalls.length
    await s.check(flow, 'project-session.text.read', async (a: Assertions) => {
      const page = await s.call({ ...read, view: 'qa' }, 'member') as { version: string; turns: Array<{ content: string }> }
      a.equal(page.version, 'visible')
      a.deepEqual(page.turns.map(t => t.content), messages.map(t => t.content))
      const entry = await s.call({ action: 'project-session.get', projectId: 'project', sessionId: claimed.sessionId }) as { latestReadySnapshotRef: SharedSnapshotRef }
      a.equal(entry.latestReadySnapshotRef.snapshotId, finalized.snapshotRef.snapshotId)
    })
    await s.check(flow, read.action, async (a: Assertions) => {
      const history = await s.call(read, 'member') as { session: { hasNativeSnapshot: boolean; latestReadySnapshotRef?: unknown } }
      a.equal(history.session.hasNativeSnapshot, true)
      a.equal(history.session.latestReadySnapshotRef, undefined)
      a.equal(JSON.stringify(history).includes(finalized.snapshotRef.root.sha256), false)
      a.deepEqual(await state(), before)
      a.equal(s.downloadAccessCalls.length - downloads, 2)
      a.ok(s.downloadAccessCalls.slice(downloads).every(ticket => ticket.key.startsWith('session-text/v1/')))
    })
    const probe = { action: 'shared-session.snapshot.get', snapshotId: finalized.snapshotRef.snapshotId }
    for (const [request, subject, reason] of [
      [probe, 'member', /permission-denied/],
      [{ ...probe, ...claimed.context, scopeRevision: 2 }, 'member', /revision-conflict/],
      [{ ...probe, ...claimed.context, snapshotId: 'visible' }, 'member', /not-found/],
      [{ ...probe, ...claimed.context }, 'outsider', /permission-denied/],
    ] as const) {
      await s.check(flow, probe.action, async (a: Assertions) => {
        await a.rejects(s.call(request, subject), reason)
      }, 'error')
    }
    await s.check(flow, probe.action, async (a: Assertions) => {
      const snap = await s.call({ ...probe, ...claimed.context }, 'member') as { snapshotRef: SharedSnapshotRef }
      a.deepEqual(snap.snapshotRef, finalized.snapshotRef)
    })
    await s.call({ action: 'project-session.revoke', projectId: 'project', sessionId: claimed.sessionId })
    await s.check(flow, probe.action, async (a: Assertions) => {
      await a.rejects(s.call({ ...probe, ...claimed.context }, 'member'), /not-found/)
    }, 'error')
    await s.check(flow, read.action, async (a: Assertions) => {
      await a.rejects(s.call(read, 'member'), /not-found/)
    }, 'error')
    await s.check(flow, probe.action, async (a: Assertions) => {
      const owner = await s.call(probe) as { snapshotRef: SharedSnapshotRef }
      a.deepEqual(owner.snapshotRef, finalized.snapshotRef)
    })
    await s.check(flow, 'project-session.list', async (assert: Assertions) => {
      assert.deepEqual(await list(), [])
    })
  })
}
