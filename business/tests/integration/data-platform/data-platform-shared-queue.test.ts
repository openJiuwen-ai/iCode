// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { LocalStore } from '../../../domain/data-platform/src/client/store.js'
import { ProjectSessionRecords } from '../../../domain/session-management/src/client/project-records.js'
import { SCHEMA_STATEMENTS } from '../../../domain/data-platform/src/service/schema.js'
import { DataStore } from '../../../domain/data-platform/src/service/sql.js'
import { callDataAccessPeer } from '../../../domain/data-platform/src/service/data-access.js'
import { callInternalSessionData } from '../../../domain/data-access/src/service/internal-session-data.js'
import { ObsObjectStore } from '../../../domain/data-platform/src/service/objects.js'
import { sourceReadStats } from '../../../domain/data-platform/src/client/shared-session/file-export.js'
import { SessionMaterializer } from '../../../domain/session-management/src/client/materialize.js'
import { SessionManagementService } from '../../../domain/session-management/src/service/service.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { SharedSessionQueue, drainRetryDelayMs, sessionInstanceId, type CaptureRequest, type StagedExporter } from '../../../domain/data-platform/src/client/shared-session/queue.js'
import { SharedSessionClient, inspectSnapshotViaAgentManagement, stagedAdapterExport, observeSharedSessionClient } from '../../../domain/data-platform/src/client/shared-session/client.js'
import { inspectIcodeSnapshot, readIcodeSnapshotMessages, verifyIcodeSnapshot } from '../../../domain/agent-adapter-icode/src/client/session-json.js'
import { SharedSessionService } from '../../../domain/data-platform/src/service/shared-session/service.js'
import { sharedSessionFixture } from '../../support/data-platform/shared-session-fixture.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
async function sessionManagementPgFixture() {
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
  const service = new SessionManagementService(database)
  await service.initialize()
  return {
    database,
    service,
    async close() {
      await pool.end()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
    },
  }
}

async function handleIcodeSnapshotCodec(command: Record<string, any>): Promise<unknown> {
  if (command.action === 'session.snapshot.inspect') return inspectIcodeSnapshot(command.filePath)
  if (command.action === 'session.snapshot.verify') return verifyIcodeSnapshot(command.filePath, command.expected)
  if (command.action === 'session.snapshot.read-messages') return readIcodeSnapshotMessages(command.filePath, command.offset, command.limit)
  return undefined
}
const partition = { subject: 'owner', serviceBindingId: `sha256:${'a'.repeat(64)}`, instanceId: 'instance' }
const nativeOwner = { adapterId: 'chrys', instanceId: '/private/native-installation/icode', environment: 'local' as const }
const request: CaptureRequest = { scope: { kind: 'personal-session', sessionSpaceId: 'space' }, bindingId: 'b', scopeRevision: 1, identity: { nativeOwner, instanceId: 'instance', nativeSessionId: 'native', workspaceId: 'workspace', adapterId: 'adapter' } }
function exporter(chunks: Buffer[], checkpointId = 'checkpoint'): StagedExporter {
  const size = chunks.reduce((n, b) => n + b.length, 0); const digest = createHash('sha256'); for (const b of chunks) digest.update(b)
  const result = { sha256: digest.digest('hex'), sizeBytes: size, descriptor: { mode: 'full-stream' as const, format: 'test', checkpoint: checkpointId, branchId: 'branch', selection: 'entire-session' as const, complete: true as const } }
  return { async open() { return { handle: 'handle' } }, async read(_handle, offset) { let at = 0; for (const bytes of chunks) { if (at === offset) return { bytes, done: at + bytes.length === size, ...(at + bytes.length === size ? { result } : {}) }; at += bytes.length }; throw new Error('invalid test cursor') }, async close() {} }
}

async function nativeFile(root: string, id = 'native', content = 'native transcript') {
  const source = join(root, 'icode'), directory = join(source, 'sessions', id)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const document = { meta: { schema_version: 1, session_id: id, kind: 'chat', primary_cwd: '/workspace' }, session_checkpoint_id: 'saved-checkpoint', state: { turn_counter: 1, messages: [{ contents: [{ type: 'text', text: content }] }], compressed_msgs: [] } }
  await writeFile(join(directory, 'session.json'), JSON.stringify(document), { mode: 0o600 })
  return { source, document }
}
caseTest('capture operation replays one durable receipt and fails closed after an uncertain native open', { category: 'unit', reason: 'The same operation must not create a second capture after a lost response, concurrent retry or interrupted native export.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-operation-')); t.after(() => rm(root, { recursive: true, force: true }))
  let queue = new SharedSessionQueue(root, partition); await queue.source(request.identity)
  const fingerprint = 'a'.repeat(64), op = { ...request, captureOperation: { id: 'capture-1', fingerprint } }
  await queue.reserveOperation('capture-1', fingerprint, request.scope)
  await checkpoint.rejects(queue.reserveOperation('capture-1', 'b'.repeat(64), request.scope), /conflict/)
  let opens = 0; const native = exporter([Buffer.from('first')], 'first')
  const wrapped: StagedExporter = { ...native, async open() { opens++; return native.open() } }
  const concurrent = await Promise.allSettled([queue.captureStep(op, wrapped), queue.captureStep(op, wrapped)])
  const completed = concurrent.filter((item): item is PromiseFulfilledResult<unknown> => item.status === 'fulfilled')
  checkpoint.ok(completed.length >= 1); const first = completed[0]!.value
  for (const result of completed) checkpoint.deepEqual(result.value, first)
  checkpoint.equal(opens, 1)
  queue = new SharedSessionQueue(root, partition)
  checkpoint.deepEqual(await queue.captureStep(op, wrapped), first); checkpoint.equal(opens, 1)
  checkpoint.equal((await queue.operation('capture-1'))?.state, 'completed')
  await queue.changed('native'); const pending = await queue.pendingCaptures()
  checkpoint.equal(pending.length, 1); checkpoint.equal(pending[0]?.captureOperation, undefined)
  await queue.captureStep(pending[0]!, exporter([Buffer.from('next')], 'next'))
  checkpoint.deepEqual(await queue.captureStep(op, wrapped), first); checkpoint.equal(opens, 1)
  const uncertain = { ...request, refresh: true, bindingId: 'uncertain', scope: { ...request.scope, linkId: 'uncertain' }, captureOperation: { id: 'capture-2', fingerprint } }
  await queue.reserveOperation('capture-2', fingerprint, uncertain.scope)
  let attempts = 0
  await checkpoint.rejects(queue.captureStep(uncertain, { ...native, async open() { attempts++; throw new Error('connection lost') } }), /connection lost/)
  checkpoint.equal((await queue.operation('capture-2'))?.state, 'opening')
  await checkpoint.rejects(queue.captureStep(uncertain, wrapped), /requires-reconciliation/)
  checkpoint.equal(attempts, 1); checkpoint.equal(opens, 1)
  await checkpoint.rejects(queue.abandonOpening('capture-2', request.scope), /not-found/)
  checkpoint.deepEqual(await queue.abandonOpening('capture-2', uncertain.scope), { state: 'aborted' })
  checkpoint.deepEqual(await queue.abandonOpening('capture-2', uncertain.scope), { state: 'aborted' })
  await checkpoint.rejects(queue.captureStep(uncertain, wrapped), /requires-reconciliation/)
  await checkpoint.rejects(queue.abandonOpening('capture-1', request.scope), /not-uncertain/)
  const stateFile = join(queue.directory, 'state.json'), corrupt = JSON.parse(await readFile(stateFile, 'utf8'))
  corrupt.operations['capture-1'].receipt = { outcome: 'captured' }
  await writeFile(stateFile, JSON.stringify(corrupt))
  await checkpoint.rejects(queue.operation('capture-1'), /invalid persisted session capture operations/)
})
caseTest('provisional capture cursors survive restart and commit source revision only with the complete digest', { category: 'unit', reason: 'Persistent queue atomicity, restart and bounded page-tree storage contract.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-queue-')); t.after(() => rm(root, { recursive: true, force: true }))
  let queue = new SharedSessionQueue(root, partition); const source = await queue.source(request.identity)
  const chunks = Array.from({ length: 260 }, (_, index) => Buffer.alloc(16384, index % 251))
  const input = exporter(chunks)
  await queue.captureStep(request, input, 2)
  const before = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(Object.values(before.sources).map((s: any) => s.sourceRevision)[0], 0)
  checkpoint.equal(before.jobs.length, 0); checkpoint.equal(Object.values(before.captures).map((s: any) => s.offset)[0], 32768)
  queue = new SharedSessionQueue(root, partition)
  checkpoint.equal((await queue.source(request.identity)).streamId, source.streamId)
  for (let i = 0; i < 17; i++) { const state = await queue.pendingCaptures(); if (!state.length) break; await queue.captureStep(request, input, 16) }
  const completed = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(completed.jobs.length, 1); checkpoint.equal(completed.jobs[0].sourceRevision, 1); checkpoint.equal(Object.keys(completed.captures).length, 0)
  const rootPage = JSON.parse(Buffer.from(await queue.readObject(completed.jobs[0].root)).toString())
  checkpoint.equal(rootPage.level, 0); checkpoint.equal(rootPage.children.length, 5)
  checkpoint.equal(rootPage.children.slice(0, 4).every((child: { sizeBytes: number }) => child.sizeBytes === 1024 * 1024), true)
  const restored = Buffer.concat(await Promise.all(rootPage.children.map((child: any) => queue.readObject(child))))
  checkpoint.deepEqual(restored, Buffer.concat(chunks))
  const changed = { ...request, identity: { ...request.identity, nativeSessionId: 'other' }, bindingId: 'other', scope: { ...request.scope, linkId: 'other' } }
  await queue.source(changed.identity); await queue.captureStep(changed, exporter([Buffer.from('other')], 'other'))
  const visited: string[] = []
  await queue.drain(async job => { visited.push(job.streamId); return false }, 16384)
  checkpoint.equal(new Set(visited).size, 2)
})
caseTest('native change notifications persist all bound subscriptions and reuse one immutable source revision', { category: 'unit', reason: 'Durable subscription fan-out and source revision allocation under repeated hook notifications.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-hooks-')); t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition); await queue.source(request.identity)
  const second = { ...request, bindingId: 'second', scope: { ...request.scope, linkId: 'second' } }
  await queue.captureStep(request, exporter([Buffer.from('initial')], 'initial'))
  await queue.captureStep(second, exporter([Buffer.from('initial')], 'initial'))
  await queue.changed('native')
  const pending = await queue.pendingCaptures(); checkpoint.equal(pending.length, 2)
  for (const target of pending) await queue.captureStep(target, exporter([Buffer.from('updated')], 'updated'))
  const saved = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.deepEqual(saved.jobs.map((job: any) => job.sourceRevision), [1, 1, 2, 2])
  checkpoint.equal((await queue.pendingCaptures()).length, 0)
})
caseTest('a finished turn is collected before other pending sessions and the marks stay bounded', { category: 'unit', reason: 'Hook notifications must reach the service within the same turn: the newest finished turn is captured first and the durable ordering state is bounded.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-turn-end-')); t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition), other = { ...request, bindingId: 'other', identity: { ...request.identity, nativeSessionId: 'other-native' } }
  await queue.source(request.identity); await queue.source(other.identity)
  await queue.captureStep(request, exporter([Buffer.from('initial')], 'initial'))
  await queue.captureStep(other, exporter([Buffer.from('initial')], 'initial'))
  await queue.changed('other-native'); await queue.changed('native')
  const pending = await queue.pendingCaptures()
  checkpoint.deepEqual(pending.map(target => target.identity.nativeSessionId), ['native', 'other-native'])
  for (let index = 0; index < 70; index++) await queue.changed(`session-${index}`)
  const saved = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(Object.keys(saved.turnEnd).length, 64)
  checkpoint.equal(saved.turnEnd['session-0'], undefined); checkpoint.ok(saved.turnEnd['session-69'] > 0)
})
caseTest('a leftover project-scope job never blocks the owner-space job of its stream', { category: 'unit', reason: 'Publishing only happens in the owner session space, so a durable job recorded for the removed project scope must not hold its stream ahead of the job that replaced it.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-legacy-scope-')); t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition); await queue.source(request.identity)
  await queue.captureStep(request, exporter([Buffer.from('initial')], 'initial'))
  const stateFile = join(queue.directory, 'state.json'), state = JSON.parse(await readFile(stateFile, 'utf8')), current = state.jobs[0]
  state.jobs = [{ ...current, id: 'legacy', bindingId: 'legacy-binding', scope: { kind: 'project-session', projectId: 'project' }, lastError: 'project session scope does not expose this action' }, current]
  await writeFile(stateFile, JSON.stringify(state))
  const visited: string[] = []
  const drained = await queue.drain(async job => { visited.push(job.id); return true })
  checkpoint.deepEqual(visited, [current.id]); checkpoint.equal(drained.completed, 1); checkpoint.equal(drained.remaining, 0)
  checkpoint.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).jobs, [])
})

caseTest('a binding added during capture survives restart and reuses the first complete source', { category: 'unit', reason: 'A concurrent report or share binding must remain pending durably and publish from the existing source bytes without opening another native export.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-active-binding-')); t.after(() => rm(root, { recursive: true, force: true }))
  let queue = new SharedSessionQueue(root, partition); await queue.source(request.identity)
  let opens = 0; const input = exporter([Buffer.from('first-page'), Buffer.from('second-page')])
  const source: StagedExporter = { ...input, async open() { opens++; return input.open() } }
  const second = { ...request, bindingId: 'concurrent', scope: { ...request.scope, linkId: 'concurrent' } }
  await queue.captureStep(request, source, 1)
  await queue.captureStep(second, source, 1)
  queue = new SharedSessionQueue(root, partition)
  await queue.captureStep(request, source, 1)
  const pending = await queue.pendingCaptures()
  checkpoint.equal(pending.length, 1); checkpoint.equal(pending[0]!.bindingId, second.bindingId)
  await queue.captureStep(pending[0]!, source)
  const saved = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(opens, 1); checkpoint.deepEqual(saved.jobs.map((job: any) => job.sourceRevision), [1, 1])
})
caseTest('every collected session keeps its own durable stream past the former source quota', { category: 'unit', reason: 'The source ledger is durable identity, not a queue slot: a session that never fits would stay uncollected forever, and evicting a stream would strand every pointer that names it.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-ledger-')); t.after(() => rm(root, { recursive: true, force: true }))
  let queue = new SharedSessionQueue(root, partition)
  const targets = Array.from({ length: 70 }, (_, index) => ({ ...request, bindingId: `binding-${index}`, identity: { ...request.identity, nativeSessionId: `native-${index}` } }))
  const streams: string[] = []
  for (const target of targets) streams.push((await queue.source(target.identity)).streamId)
  checkpoint.equal(new Set(streams).size, 70)
  queue = new SharedSessionQueue(root, partition)
  checkpoint.equal((await queue.source(targets[69]!.identity)).streamId, streams[69])
  const receipt = await queue.captureStep(targets[69]!, exporter([Buffer.from('last')], 'last')) as { outcome: string; streamId: string; sourceRevision: number }
  checkpoint.equal(receipt.outcome, 'captured'); checkpoint.equal(receipt.streamId, streams[69]); checkpoint.equal(receipt.sourceRevision, 1)
  const saved = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(Object.keys(saved.sources).length, 70); checkpoint.equal(saved.jobs.length, 1)
})
caseTest('a source whose cached snapshot was evicted keeps its stream and advances one revision', { category: 'unit', reason: 'The snapshot cache is an optimisation: eviction must not open a second stream for a session that already has pointers, and the next capture must publish a higher revision on the same stream.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-snapshot-cache-')); t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition)
  const targets = Array.from({ length: 10 }, (_, index) => ({ ...request, bindingId: `binding-${index}`, identity: { ...request.identity, nativeSessionId: `native-${index}` } }))
  const streams: string[] = []
  for (const target of targets) { streams.push((await queue.source(target.identity)).streamId); await queue.captureStep(target, exporter([Buffer.from(target.identity.nativeSessionId)], target.identity.nativeSessionId)) }
  const file = join(queue.directory, 'state.json'), saved = JSON.parse(await readFile(file, 'utf8'))
  const keyOf = (nativeSessionId: string) => Object.keys(saved.sources).find(key => saved.sources[key].identity.nativeSessionId === nativeSessionId)!
  checkpoint.equal(Object.values(saved.sources).filter((source: any) => source.snapshot).length, 8)
  checkpoint.equal(saved.sources[keyOf('native-0')].snapshot, undefined); checkpoint.ok(saved.sources[keyOf('native-9')].snapshot)
  checkpoint.equal(saved.sources[keyOf('native-0')].streamId, streams[0])
  const receipt = await queue.captureStep(targets[0]!, exporter([Buffer.from('native-0-restated')], 'restated')) as { streamId: string; sourceRevision: number }
  checkpoint.equal(receipt.streamId, streams[0]); checkpoint.equal(receipt.sourceRevision, 2)
  const snapshot = await queue.snapshot(targets[0]!.identity)
  checkpoint.equal(snapshot?.streamId, streams[0]); checkpoint.equal(snapshot?.sourceRevision, 2)
  checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).sources[keyOf('native-0')].sourceRevision, 2)
})
caseTest('queue byte capacity keeps provisional cursor and abort reclaims only uncommitted local content', { category: 'unit', reason: 'Logical/disk quota and local reference ownership contract.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-capacity-')); t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition, { entries: 2, logicalBytes: 1000, diskBytes: 10 * 1024 * 1024 }); await queue.source(request.identity)
  await checkpoint.rejects(queue.captureStep(request, exporter([Buffer.alloc(600, 'a'), Buffer.alloc(600, 'b')]), 2), /capacity-exceeded/)
  const state = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  checkpoint.equal(Object.values(state.sources).map((s: any) => s.sourceRevision)[0], 0)
  checkpoint.equal(Object.values(state.captures).map((s: any) => s.offset)[0], 600); checkpoint.equal(state.jobs.length, 0)
  const discarded = await queue.abortCapture(request.identity, async () => { throw new Error('source-checkpoint-unavailable') }) as { cleanupError: string }
  checkpoint.match(discarded.cleanupError, /source-checkpoint-unavailable/)
  checkpoint.equal((await queue.status() as { diskBytes: number }).diskBytes, 0)
})
flowTest('client drains the owner session space through transient upload failures without reuploading ready content', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const cleanups: Array<() => Promise<unknown> | unknown> = []
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'shared client cleanup failed')
  })
  const root = await mkdtemp(join(tmpdir(), 'shared-client-')); cleanups.push(() => rm(root, { recursive: true, force: true }))
  const fixture = await sharedSessionFixture(); cleanups.push(() => fixture.close())
  const service = new SharedSessionService(fixture.database, fixture.storage); await service.initialize()
  const uploadFailures = [503, 412]
  const client = new SharedSessionClient(root, () => true, async (url, init) => {
    const status = uploadFailures.shift()
    if (status) throw new Error(`direct upload failed (${status})`)
    return fetch(url, init)
  })
  const native = await nativeFile(root)
  const bytes = Buffer.from(JSON.stringify(native.document)); const digest = createHash('sha256').update(bytes).digest('hex')
  let uploads = 0, verifications = 0; const cloudRegistrations: unknown[] = []; const exportOwners: unknown[] = []; const prepareMd5s: Array<string | undefined> = []
  const account = { contractVersion: 1, subject: partition.subject, serviceBindingId: partition.serviceBindingId }
  const call = async (plugin: string, value: unknown): Promise<unknown> => {
    const c = value as any
    if (plugin === 'account-access' && c.action === 'request-identity') return account
    if (plugin === 'account-access') {
      if (c.action !== 'invoke-bound' || c.expectedIdentity.subject !== account.subject || c.expectedIdentity.serviceBindingId !== account.serviceBindingId) throw new Error('account-request-identity-changed')
      if (c.input.action === 'shared-session.object.prepare') { uploads++; prepareMd5s.push(c.input.contentMd5Base64) }
      if (c.input.action === 'shared-session.object.verify') verifications++
      if (c.input.action === 'shared-session.source.register') cloudRegistrations.push(c.input.identity)
      return service.call(c.input, { subject: account.subject }, undefined, async () => ({ subject: account.subject, projectId: 'p', access: 'member' }))
    }
    if (plugin === 'agent-management' && String(c.action).startsWith('session.snapshot.')) return handleIcodeSnapshotCodec(c)
    if (c.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    if (c.action === 'session.export.open') { exportOwners.push(c.expectedOwner); return { handle: 'export' } }
    if (c.action === 'session.export.close') return { closed: true }
    return { offset: 0, nextOffset: bytes.length, data: bytes.toString('base64'), done: true, metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId: 'native', checkpoint: digest, sha256: digest, bytes: bytes.length, completeness: 'saved-native-state', history: 'current-saved-branch' } }
  }
  const carrier = observedTestContext('shared-client-test'); cleanups.push(() => carrier.context.fiber.dispose())
  const invoke = (value: Record<string, unknown>) => observeSharedSessionClient(carrier.context.observe, 'test', String(value.action), () => client.call(value, call))
  const check = <T>(action: string, body: (a: Assertions) => Promise<T>) => observedOperation(flow, () => carrier.records, { name: `data.client.${action}`, componentId: 'data-platform', terminal: 'ok' }, body)
  await check('shared-session.capture', async (a: Assertions) => { const command = { ...request, nativeOwner, action: 'shared-session.capture', operationId: 'fixed-capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session' }; await a.rejects(client.call({ ...command, expectedInstanceId: 'different-device' }, call), /session-instance-identity-changed/); a.equal(cloudRegistrations.length, 0); const captured = await invoke(command) as { outcome: string }; a.equal(captured.outcome, 'captured'); a.deepEqual(await client.call(command, call), captured); await a.rejects(client.call({ ...command, sessionId: 'other-native' }, call), /capture-operation-conflict/); a.deepEqual(exportOwners, []); a.equal(cloudRegistrations.length, 0) })
  for (const status of [503, 412]) await check('shared-session.drain', async (a: Assertions) => {
    const failed = await invoke({ action: 'shared-session.drain' }) as { remaining: number }
    const pending = await client.call({ action: 'shared-session.queue.status' }, call) as { jobs: Array<{ lastError: string }> }
    a.equal(failed.remaining, 1); a.match(pending.jobs[0]!.lastError, new RegExp(`direct upload failed \\(${status}\\)`))
    a.equal(verifications, 0); a.equal((await fixture.database.query('SELECT 1 FROM ss_snapshots')).rowCount, 0)
    a.equal((await fixture.database.query('SELECT 1 FROM ss_publications')).rowCount, 1)
  })
  await check('shared-session.drain', async (a: Assertions) => { const first = await invoke({ action: 'shared-session.drain' }) as { remaining: number }; a.equal(first.remaining, 0); a.ok(cloudRegistrations.length > 0); a.equal(JSON.stringify(cloudRegistrations).includes(nativeOwner.instanceId), false); a.equal(Object.hasOwn(cloudRegistrations[0] as object, 'nativeOwner'), false); a.ok(prepareMd5s.length > 0 && prepareMd5s.every(md5 => typeof md5 === 'string' && /^[A-Za-z0-9+/]{21}[AQgw]==$/.test(md5))) })
  const count = uploads
  await check('shared-session.drain', async (a: Assertions) => { a.equal((await invoke({ action: 'shared-session.drain' }) as { remaining: number }).remaining, 0); a.equal(uploads, count) })

})
caseTest('revoking consent during capability discovery blocks native session reads', {
  category: 'unit', reason: 'Collection must still be authorized when the native file or export handle is opened.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-consent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native', 'veil7-local-session')
  let enabled = true
  const client = new SharedSessionClient(root, () => enabled)
  const before = sourceReadStats()
  const call = async (_component: string, input: unknown) => {
    const { action } = input as { action: string }
    if (action === 'request-identity') return { contractVersion: 1, subject: partition.subject, serviceBindingId: partition.serviceBindingId }
    if (action === 'session.export.capabilities') {
      enabled = false
      return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    }
    throw new Error('unexpected call after consent revocation')
  }
  await checkpoint.rejects(client.call({
    ...request, nativeOwner, action: 'shared-session.capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session',
  }, call), /collection-consent-revoked/)
  checkpoint.equal(enabled, false)
  checkpoint.deepEqual(sourceReadStats(), before)

  enabled = true
  let reads = 0
  const port = stagedAdapterExport(async (_component, input) => {
    const { action } = input as { action: string }
    if (action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'] }
    if (action === 'session.export.open') return { handle: 'synthetic' }
    if (action === 'session.export.read') {
      reads++
      enabled = false
      return { offset: 0, nextOffset: 1, data: 'YQ==', done: false }
    }
    throw new Error('unexpected adapter call')
  }, 'native', nativeOwner, undefined, () => enabled)
  const { handle } = await port.open()
  await checkpoint.rejects(port.read(handle, 0), /collection-consent-revoked/)
  await checkpoint.rejects(port.read(handle, 0), /collection-consent-revoked/)
  checkpoint.equal(reads, 1)
})

caseTest('client fences account identity at the actual invocation after a concurrent account switch', { category: 'unit', reason: 'Consumer must send the expected identity to the credential-owning provider; a read-before-call check is insufficient.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-account-')); t.after(() => rm(root, { recursive: true, force: true }))
  const client = new SharedSessionClient(root, () => true); let bound = false
  const native = await nativeFile(root)
  const original = { contractVersion: 1, subject: 'owner', serviceBindingId: partition.serviceBindingId }
  const call = async (plugin: string, input: unknown) => {
    const c = input as any
    if (c.action === 'request-identity') return original
    if (plugin === 'agent-management' && String(c.action).startsWith('session.snapshot.')) return handleIcodeSnapshotCodec(c)
    if (c.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    if (plugin !== 'account-access' || c.action !== 'invoke-bound') throw new Error('unbound invocation')
    bound = c.expectedIdentity.subject === 'owner'
    throw new Error('account-request-identity-changed')
  }
  await client.call({ ...request, nativeOwner, action: 'shared-session.capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session' }, call)
  await client.call({ action: 'shared-session.drain' }, call)
  checkpoint.equal(bound, true)
  const status = await client.call({ action: 'shared-session.queue.status' }, call) as { jobs: Array<{ lastError: string }> }
  checkpoint.match(status.jobs[0]!.lastError, /account-request-identity-changed/)
})

caseTest('a reporting subscription drained after after_turn keeps its projection for the next report', {
  category: 'unit',
  reason: 'A turn-end notification can let shared-session.drain capture a reporting subscription before the session task retries. The drain must preserve the report projection so the subsequent cache hit remains usable.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-report-drain-')); t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native', 'first turn')
  const account = { contractVersion: 1, subject: partition.subject, serviceBindingId: partition.serviceBindingId }
  const call = async (plugin: string, input: unknown): Promise<unknown> => {
    const command = input as Record<string, any>
    if (plugin === 'account-access' && command.action === 'request-identity') return account
    if (plugin === 'account-access' && command.action === 'invoke-bound') {
      if (command.input.action === 'shared-session.snapshot.prepare') return { publicationId: 'publication' }
      if (command.input.action === 'shared-session.snapshot.status') return {
        state: 'ready',
        snapshotRef: { snapshotId: 'snapshot', streamId: 'stream', sourceRevision: 1, root: { sha256: 'a'.repeat(64), sizeBytes: 1, kind: 'chunk' }, descriptor: { mode: 'full-stream', format: 'icode-session-json/v1', checkpoint: 'checkpoint', branchId: 'checkpoint', selection: 'entire-session', complete: true },
        },
      }
      return {}
    }
    throw new Error(`Unexpected peer ${plugin}:${String(command.action)}`)
  }
  const client = new SharedSessionClient(root, () => true)
  const first = await client.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }, call)
  if (!('sourceSnapshot' in first)) throw new Error('first capture did not complete')
  await first.release()
  await writeFile(join(native.source, 'sessions', 'native', 'session.json'), JSON.stringify({
    ...native.document,
    session_checkpoint_id: 'second-checkpoint',
    state: { ...native.document.state, turn_counter: 2, messages: [{ contents: [{ type: 'text', text: 'second turn' }] }] },
  }), { mode: 0o600 })
  await client.changed('native')
  const drained = await client.call({ action: 'shared-session.drain' }, call) as { captures: Array<{ outcome: string }>; remaining: number }
  checkpoint.equal(drained.captures[0]?.outcome, 'captured')
  for (let attempt = 0; drained.remaining > 0 && attempt < 3; attempt++) {
    const next = await client.call({ action: 'shared-session.drain' }, call) as { remaining: number }
    drained.remaining = next.remaining
  }
  checkpoint.equal(drained.remaining, 0)
  const queue = new SharedSessionQueue(root, { ...partition, instanceId: await sessionInstanceId(root) })
  const file = join(queue.directory, 'state.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  const [source] = Object.values(state.sources) as Array<{ snapshot: { projection?: { session_checkpoint_id: string } } }>
  checkpoint.equal(source?.snapshot.projection?.session_checkpoint_id, 'second-checkpoint', 'drain itself persisted the new projection')
  const second = await client.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }, call)
  if (!('sourceSnapshot' in second)) throw new Error('second capture did not complete')
  checkpoint.equal(second.parsed.session_checkpoint_id, 'second-checkpoint')
  checkpoint.equal(second.sourceSnapshot.source.sourceRevision, first.sourceSnapshot.source.sourceRevision + 1)
  await second.release()

  delete source!.snapshot.projection
  await writeFile(file, JSON.stringify(state))
  const restarted = new SharedSessionClient(root, () => true)
  const recovered = await restarted.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }, call)
  if (!('sourceSnapshot' in recovered)) throw new Error('cached capture did not recover')
  checkpoint.deepEqual(recovered.sourceSnapshot, second.sourceSnapshot)
  checkpoint.deepEqual(recovered.parsed, second.parsed)
  await recovered.release()
})

caseTest('500 MiB native exports aggregate into at most 512 exact immutable blocks across restart', { category: 'unit', reason: 'Real bounded disk capture of a large deterministic stream checks directory cardinality, byte digest, restart tail and memory without a full transcript buffer.', timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-large-')); t.after(() => rm(root, { recursive: true, force: true }))
  const sizeBytes = 500 * 1024 * 1024 + 282, pageBytes = 256 * 1024, expected = createHash('sha256')
  let last = 0, sha256 = '', pages = 0
  const source: StagedExporter = {
    async open() { return { handle: 'large-snapshot' } },
    async read(_handle, offset) {
      if (offset !== last) throw new Error('unexpected exporter cursor')
      const bytes = Buffer.alloc(Math.min(pageBytes, sizeBytes - offset), Math.floor(offset / pageBytes) % 251)
      bytes.writeUInt32LE(offset, 0); expected.update(bytes); last += bytes.length; pages++
      const done = last === sizeBytes
      if (done) sha256 = expected.digest('hex')
      return { bytes, done, ...(done ? { result: { sha256, sizeBytes, descriptor: { mode: 'full-stream' as const, format: 'test', checkpoint: 'large-checkpoint', branchId: 'current', selection: 'entire-session' as const, complete: true as const } } } : {}) }
    }, async close() {},
  }
  const start = performance.now(); let queue = new SharedSessionQueue(root, partition)
  await queue.source(request.identity); await queue.captureStep(request, source, 3)
  const provisional = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8'))
  const stage = Object.values(provisional.captures)[0] as { offset: number; chunks: unknown[]; tail: { sizeBytes: number } }
  checkpoint.equal(stage.offset, 3 * pageBytes); checkpoint.equal(stage.chunks.length, 0); checkpoint.equal(stage.tail.sizeBytes, 3 * pageBytes)
  queue = new SharedSessionQueue(root, partition)
  while (last < sizeBytes) await queue.captureStep(request, source, 16)
  const state = JSON.parse(await readFile(join(queue.directory, 'state.json'), 'utf8')), job = state.jobs[0]
  const total = createHash('sha256'); let count = 0, bytes = 0
  const visit = async (ref: any): Promise<void> => {
    const object = await queue.readObject(ref)
    checkpoint.ok(object.length <= 1024 * 1024)
    if (ref.kind === 'chunk') { count++; bytes += object.length; total.update(object); return }
    const page = JSON.parse(Buffer.from(object).toString()); checkpoint.ok(page.children.length <= 256)
    for (const child of page.children) await visit(child)
  }
  await visit(job.root)
  checkpoint.equal(count, 501); checkpoint.ok(count <= 512); checkpoint.equal(bytes, sizeBytes); checkpoint.equal(total.digest('hex'), sha256)
  checkpoint.equal(job.sourceRevision, 1); checkpoint.equal(Object.keys(state.captures).length, 0)
  const status = await queue.status() as { diskBytes: number }; checkpoint.ok(status.diskBytes < sizeBytes + 256 * 1024)
  console.log(JSON.stringify({ measurement: '500MiB-durable-session-capture', bytes, pages, blocks: count, elapsedMs: Math.round(performance.now() - start), maxRssKiB: process.resourceUsage().maxRSS }))
})

caseTest('native installation owner remains local, forks the source stream and fences exporter selection', { category: 'unit', reason: 'Same native UUID in different installations must not share a cursor or accidentally read the newly selected installation.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-owner-')); t.after(() => rm(root, { recursive: true, force: true }))
  let queue = new SharedSessionQueue(root, partition)
  const first = await queue.source(request.identity)
  const otherOwner = { ...nativeOwner, instanceId: '/private/another-installation/icode' }
  const second = await queue.source({ ...request.identity, nativeOwner: otherOwner })
  checkpoint.notEqual(first.streamId, second.streamId)
  queue = new SharedSessionQueue(root, partition)
  const status = await queue.status() as { sources: Record<string, { identity: { nativeOwner: unknown } }> }
  checkpoint.deepEqual(Object.values(status.sources).map(source => source.identity.nativeOwner), [nativeOwner, otherOwner])
  const opened: unknown[] = []
  const exportPort = stagedAdapterExport(async (_plugin, input) => {
    const command = input as { action: string; expectedOwner?: unknown }
    if (command.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'] }
    opened.push(command.expectedOwner)
    if (JSON.stringify(command.expectedOwner) !== JSON.stringify(otherOwner)) throw new Error('source-owner-changed')
    return { handle: 'other-installation' }
  }, 'native', nativeOwner)
  await checkpoint.rejects(exportPort.open(), /source-owner-changed/); checkpoint.deepEqual(opened, [nativeOwner])
  const client = new SharedSessionClient(root, () => true)
  await checkpoint.rejects(client.call({ ...request, action: 'shared-session.capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session' }, async (_plugin, input) => {
    if ((input as { action: string }).action !== 'request-identity') throw new Error('missing owner must not reach a provider')
    return { contractVersion: 1, subject: partition.subject, serviceBindingId: partition.serviceBindingId }
  }), /source-owner-unavailable/)
})

caseTest('one complete project source backs reporting and materializes offline with fresh authorization', { category: 'unit', reason: 'Exercises the source/immutable-storage contract over real files, durable queue, PG and HTTP; domain task membership is represented by the exact peer boundary.', timeout: 120000 }, async t => {
  const cleanups: Array<() => Promise<unknown> | unknown> = []
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'unified source cleanup failed')
  })
  const root = await mkdtemp(join(tmpdir(), 'unified-source-')); cleanups.push(() => rm(root, { recursive: true, force: true }))
  const fixture = await sharedSessionFixture(); cleanups.push(() => fixture.close())
  const sm = await sessionManagementPgFixture(); cleanups.push(() => sm.close())
  const native = await nativeFile(root, 'native', 'long history '.repeat(100000)), service = new SharedSessionService(fixture.database, fixture.storage); await service.initialize()
  let reportEnabled = true
  const request = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'space' }, bindingId: 'b', scopeRevision: 1 }
  const access = async () => ({ contractVersion: 1, subject: 'owner', projectId: 'p', teamId: 't', access: 'member', permissions: { read: true, contribute: true, manage: true } })
  const smCallPlugin = async (componentId: string, rawInput: unknown) => {
    if (componentId === 'data-platform-server') return service.call(rawInput, { subject: 'owner' }, { componentId: 'session-management-server' })
    if (componentId === 'project-management-server') return access()
    throw new Error(`Unexpected session-management server peer ${componentId}`)
  }
  const client = new SharedSessionClient(root, () => reportEnabled)
  const account = { contractVersion: 1 as const, subject: 'owner', serviceBindingId: partition.serviceBindingId }
  let revoked = false, downloads = 0, uploadedBytes = 0
  const call = async (plugin: string, raw: unknown): Promise<unknown> => {
    const c = raw as any
    if (c.action === 'request-identity') return account
    if (plugin === 'agent-management' && String(c.action).startsWith('session.snapshot.')) return handleIcodeSnapshotCodec(c)
    if (c.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    if (plugin !== 'account-access') throw new Error('Undeclared test peer')
    if (c.action === 'invoke-bound') {
      if (revoked) throw new Error('permission-denied: revoked task membership')
      const target = c.input.request ?? c.input
      if (c.componentId === 'session-management-server') {
        return sm.service.call(target, { subject: account.subject }, smCallPlugin)
      }
      return service.call(target, { subject: account.subject }, c.componentId === 'team-collaboration-server' ? { componentId: 'team-collaboration-server' } : undefined, access)
    }
    if (c.action === 'content.release') { await rm(join(root, c.downloadId), { force: true }); return { released: true } }
    if (c.action === 'content.transfer.download') {
      if (revoked) throw new Error('permission-denied: revoked content authority')
      const downloadId = 'download-' + (++downloads), path = join(root, downloadId)
      const result = await service.call({ action: 'shared-session.content.resolve', reference: { ...c.reference } }, { subject: account.subject }, { componentId: 'team-collaboration-server' }, access) as any
      const stored = fixture.objects.get(result.key)!
      await writeFile(path, stored.bytes, { mode: 0o600 }); return { downloadId, path }
    }
    throw new Error('Unknown test account action')
  }
  const before = sourceReadStats()
  let captured = await client.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }, call)
  while ('pending' in captured) captured = await client.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }, call)
  if (!('sourceSnapshot' in captured)) throw new Error('Complete source snapshot was not captured')
  const afterReport = sourceReadStats(); checkpoint.equal(afterReport.scans - before.scans, 1)
  checkpoint.equal(afterReport.bytesRead - before.bytesRead, Buffer.byteLength(JSON.stringify(native.document)))
  for (const bindingId of ['b']) await client.call({ ...request, scope: request.scope, bindingId, action: 'shared-session.capture', sessionId: 'native', workspaceId: bindingId, selection: 'entire-session', nativeOwner }, call)
  checkpoint.deepEqual(sourceReadStats(), afterReport)
  for (let i = 0; i < 20; i++) { const r = await client.call({ action: 'shared-session.drain' }, call) as { remaining: number }; if (!r.remaining) break }
  for (const o of fixture.objects.values()) uploadedBytes += o.bytes.length
  checkpoint.ok(uploadedBytes < Buffer.byteLength(JSON.stringify(native.document)) + 2048)
  const binding = await service.call({ ...request, action: 'shared-session.binding.get' }, { subject: account.subject }, { componentId: 'team-collaboration-server' }, access) as any
  const fixed = binding.latestReadySnapshotRef
  const reportFixed = await service.reportSnapshot(captured.sourceSnapshot.source, account.subject)
  checkpoint.equal(fixed.sourceRevision, 1); checkpoint.ok(fixed.descriptor.native)
  checkpoint.notEqual(fixed.snapshotId, reportFixed.snapshotId)
  checkpoint.equal(fixed.streamId, reportFixed.streamId)
  checkpoint.equal(fixed.sourceRevision, reportFixed.sourceRevision)
  checkpoint.deepEqual(fixed.root, reportFixed.root)
  const claimed = await sm.service.call({ action: 'project-session.claim', projectId: 'p', streamId: fixed.streamId }, { subject: account.subject }, smCallPlugin) as { sessionId: string }
  await sm.service.call({ action: 'project-session.snapshot.grant', streamId: fixed.streamId, snapshotId: fixed.snapshotId, explicitProjectId: 'p' }, { subject: account.subject }, smCallPlugin)
  await sm.service.call({ action: 'project-session.snapshot.grant', streamId: reportFixed.streamId, snapshotId: reportFixed.snapshotId, explicitProjectId: 'p' }, { subject: account.subject }, smCallPlugin)
  const contribution = { scope: { kind: 'project-session' as const, projectId: 'p' }, bindingId: claimed.sessionId, scopeRevision: 1 }
  const projectRead = (snapshotId: string) => sm.service.call({ ...contribution, action: 'shared-session.snapshot.get', snapshotId }, { subject: account.subject }, smCallPlugin) as Promise<{ snapshotRef: typeof reportFixed }>
  for (const ref of [reportFixed, fixed]) checkpoint.deepEqual((await projectRead(ref.snapshotId)).snapshotRef, ref)
  await rm(native.source, { recursive: true })
  const materializer = new SessionMaterializer(root), input = { action: 'shared-session.materialize' as const, requestId: 'import-local-copy', snapshotRef: fixed, context: contribution }
  let materialized = await materializer.prepare(input, call)
  while (materialized.state === 'preparing') materialized = await materializer.prepare(input, call)
  checkpoint.deepEqual(JSON.parse(await readFile(materialized.snapshot.path, 'utf8')), native.document)
  const count = downloads
  checkpoint.equal((await materializer.prepare(input, call)).state, 'ready'); checkpoint.equal(downloads, count)
  const reusedByAnotherRequest = await materializer.prepare({ ...input, requestId: 'same-content-another-request' }, call)
  checkpoint.equal(reusedByAnotherRequest.state, 'ready'); checkpoint.equal(downloads, count)
  revoked = true
  await checkpoint.rejects(materializer.prepare(input, call), /permission-denied/)
  revoked = false
  for (const statement of SCHEMA_STATEMENTS) await fixture.database.query(statement)
  const store = new DataStore({ database: fixture.database, tenant: 'privacy-test', logger: { info() {}, warn() {}, error() {} } }); cleanups.push(() => store.close())
  await store.putSession({ sessionId: 'native', generation: 0, sequence: 1, userId: 'owner', contentHash: captured.index.contentHash, meta: captured.index.meta as unknown as Record<string, unknown>, turns: [], repositoryIdentities: [], snapshot: { sha256: captured.sourceSnapshot.sha256, size: captured.sourceSnapshot.size, ref: reportFixed } })
  reportEnabled = false
  await nativeFile(root, 'native', 'task-private-after-report-revocation')
  await client.changed('native')
  await checkpoint.rejects(client.call({ ...request, nativeOwner, action: 'shared-session.capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session' }, call), /collection-consent-disabled/)
  reportEnabled = true
  const beforePrivate = sourceReadStats()
  await client.call({ ...request, nativeOwner, action: 'shared-session.capture', sessionId: 'native', workspaceId: 'workspace', selection: 'entire-session' }, call)
  for (let i = 0; i < 12; i++) { const r = await client.call({ action: 'shared-session.drain' }, call) as { remaining: number }; if (!r.remaining) break }
  const afterPrivate = sourceReadStats()
  checkpoint.equal(afterPrivate.scans - beforePrivate.scans, 1)
  reportEnabled = false
  const deniedReport = await client.captureReport({ sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0, consent: () => reportEnabled }, call)
  checkpoint.ok('revoked' in deniedReport); checkpoint.deepEqual(sourceReadStats(), afterPrivate)
  const newer = await service.call({ ...request, action: 'shared-session.binding.get' }, { subject: 'owner' }, { componentId: 'team-collaboration-server' }, access) as any
  checkpoint.equal(newer.latestReadySnapshotRef.sourceRevision, 2)
  await checkpoint.rejects(projectRead(newer.latestReadySnapshotRef.snapshotId), /not-found/)
  checkpoint.deepEqual((await projectRead(fixed.snapshotId)).snapshotRef, fixed)
  const row = await store.getSession('native')
  checkpoint.equal((row!.snapshot_ref as any).sourceRevision, 1)
  const obsObjects = new ObsObjectStore({ tenant: 'privacy-test', storage: fixture.storage, logger: { info() {}, warn() {}, error() {} } })
  const feedDeps = (readSnapshot?: (snapshot: any, owner: string, path?: string[], checkBudget?: () => void) => Promise<unknown>): Parameters<typeof callInternalSessionData>[0] => ({
    source: { callInternalFeed: async payload => callDataAccessPeer(store, obsObjects, payload, undefined, readSnapshot) },
    internalCallers: new Set(['report-consumer']),
    caller: { componentId: 'report-consumer' },
    principal: { subject: 'owner' },
    callPlugin: undefined,
  })
  const reportDeps = feedDeps((snapshot, owner, path, checkBudget) => service.reportContent(snapshot, owner, path, checkBudget))
  const internal = await callInternalSessionData(reportDeps, { action: 'internal.session-data.content', schema: 'internal-session-content/1.0', items: [{ sessionId: 'native', sha256: captured.sourceSnapshot.sha256, generation: 0 }] }) as any
  checkpoint.equal(internal.items[0].status, 'snapshot'); checkpoint.equal(internal.items[0].content.snapshotRef.sourceRevision, 1)
  const listed = await callInternalSessionData(feedDeps(), { action: 'internal.session-data.index', schema: 'internal-session-index/1.0' }) as any
  checkpoint.equal(listed.items[0].content.available, true); checkpoint.equal(JSON.stringify(listed).includes('/workspace'), false, 'Index metadata must not expose the native source directory'); checkpoint.equal('snapshotRef' in listed.items[0].content, false)
  const budget = Object.assign(new Error('Report snapshot read budget exceeded'), { code: 'REPORT_SNAPSHOT_BUDGET' })
  await checkpoint.rejects(service.reportContent(reportFixed, 'owner', undefined, () => { throw budget }), error => error === budget)
  const budgetResponse = await callInternalSessionData(feedDeps(async () => { throw budget }), { action: 'internal.session-data.content', schema: 'internal-session-content/1.0', items: [{ sessionId: 'native', sha256: captured.sourceSnapshot.sha256 }] }) as any
  checkpoint.equal(budgetResponse.items[0].status, 'unavailable'); checkpoint.equal(budgetResponse.items[0].reason, 'budget_exceeded')
  await checkpoint.rejects(callInternalSessionData(feedDeps(async () => { throw new Error('snapshot-backend-failed') }), { action: 'internal.session-data.content', schema: 'internal-session-content/1.0', items: [{ sessionId: 'native', sha256: captured.sourceSnapshot.sha256 }] }), /snapshot-backend-failed/)
  await checkpoint.rejects(service.reportContent(reportFixed, 'owner', [newer.latestReadySnapshotRef.root.sha256]), /permission-denied/)
  checkpoint.equal((await service.checkStoredSnapshot(reportFixed)).state, 'consistent')
  const lost = (await fixture.database.query<{ object_key: string }>("SELECT o.object_key FROM ss_objects o JOIN ss_object_refs r ON r.stream_id=o.stream_id AND r.child_sha=o.sha256 WHERE o.stream_id=$1 AND r.parent_sha=$2 AND o.kind='chunk' LIMIT 1", [reportFixed.streamId, reportFixed.root.sha256])).rows[0]!
  checkpoint.ok(fixture.objects.delete(lost.object_key))
  checkpoint.equal((await service.checkStoredSnapshot(reportFixed)).state, 'missing', 'A verified registry must not mask lost storage bytes')
  console.log(JSON.stringify({ measurement: 'report-disabled-task-only-version', nativeScansAfterDisable: afterPrivate.scans - beforePrivate.scans, reportVersion: (row!.snapshot_ref as any).sourceRevision, taskVersion: newer.latestReadySnapshotRef.sourceRevision, deniedReportReadBytes: sourceReadStats().bytesRead - afterPrivate.bytesRead }))
  console.log(JSON.stringify({ measurement: 'real-native-report-task-reuse', reads: afterReport.scans - before.scans, nativeBytes: afterReport.bytesRead - before.bytesRead, uploadedBytes, downloads, maxRssKiB: process.resourceUsage().maxRSS }))
})

caseTest('a local project assignment stays bound to one project and inherited history needs no separate report grant', { category: 'unit', reason: 'The local record refuses to silently move an assigned session to another project; full local bytes are readable independently of a legacy import marker or parent grant.' }, async t => {
  const { captureSession } = await import('@icode-teams/internal-data-tools/icode-session')
  const { readLatestTurnMutationPaths } = await import('../../../domain/data-platform/src/client/session.js')
  const root = await mkdtemp(join(tmpdir(), 'project-import-history-')); t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native'), file = join(native.source, 'sessions', 'native', 'session.json')
  await writeFile(join(native.source, 'sessions', 'native', 'teams-import.json'), '{', { mode: 0o600 })
  const input = { sessionsRoot: join(native.source, 'sessions'), sessionId: 'native', generation: 0 }
  const captured = await captureSession(input)
  if (!('bytes' in captured)) throw new Error('Expected complete independent session')
  checkpoint.deepEqual(JSON.parse(captured.bytes.toString('utf8')), native.document)
  checkpoint.deepEqual(await readLatestTurnMutationPaths(input.sessionsRoot, 'native'), [])
  const records = new ProjectSessionRecords(root, { contractVersion: 1, subject: 'owner', serviceBindingId: partition.serviceBindingId }), key = createHash('sha256').update(file).digest('hex')
  const context = { scope: { kind: 'project-session', projectId: 'one' }, bindingId: 'one-session', scopeRevision: 1 }
  checkpoint.deepEqual(await records.reserve('assignment', key, context), context)
  checkpoint.deepEqual(await records.reserve('assignment', key, context), context)
  await checkpoint.rejects(records.reserve('assignment', key, { ...context, scope: { kind: 'project-session', projectId: 'two' } }), /project-session-operation-conflict/)
})

caseTest('project session assignment and reading use one complete source without task or recipient sharing calls', { category: 'unit', reason: 'Exercises production client, queue, service and materializer over real files and PostgreSQL; membership is a controlled public project port, with no native execution claimed.', timeout: 30000 }, async t => {
  const { ProjectSessionClient } = await import('../../../domain/session-management/src/client/project-client.js')
  const fixture = await sharedSessionFixture(); t.after(() => fixture.close())
  const sm = await sessionManagementPgFixture(); t.after(() => sm.close())
  const root = await mkdtemp(join(tmpdir(), 'project-client-contract-')); t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native', 'Shared original history 🙂')
  await writeFile(join(native.source, 'sessions', 'native', 'session.json'), JSON.stringify({ ...native.document, state: { ...native.document.state, messages: [...native.document.state.messages,
    { role: 'assistant', contents: [
      { type: 'text_reasoning', text: 'Original reasoning content.' },
      { type: 'function_call', name: 'read_fixed_context', arguments: '{"operation":"bind"}' },
      { type: 'text', text: 'Original business answer.' },
    ] },
  ] } }), { mode: 0o600 })
  const service = new SharedSessionService(fixture.database, fixture.storage); await service.initialize()
  const account = { contractVersion: 1 as const, subject: 'author', serviceBindingId: 'sha256:' + createHash('sha256').update('http://service/').digest('hex') }
  let enabled = false, member = true, calls = 0, registrations = 0, nativeReceipt: any, nativeLoads = 0
  const access = async () => ({ contractVersion: 1, subject: account.subject, projectId: 'p', teamId: 't', access: member ? 'member' : 'public', permissions: { read: true, contribute: member, manage: false } })
  const smCallPlugin = async (componentId: string, rawInput: unknown) => {
    if (componentId === 'data-platform-server') return service.call(rawInput, { subject: account.subject }, { componentId: 'session-management-server' })
    if (componentId === 'project-management-server') return access()
    throw new Error(`Unexpected session-management server peer ${componentId}`)
  }
  const dataDir = join(root, 'data')
  const shared = new SharedSessionClient(dataDir, () => enabled)
  const materializer = new SessionMaterializer(dataDir)
  const client = new ProjectSessionClient({ dataDir, businessUrl: 'http://service/' }, materializer, () => true)
  const peer = async (component: string, value: unknown): Promise<unknown> => {
    const command = value as Record<string, any>
    if (component === 'data-platform') {
      if (command.action === 'collection.context.get') return { consentEnabled: enabled, repositories: [] }
      return shared.call(command, peer)
    }
    if (component === 'agent-management' && command.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    if (component === 'project-management' && command.action === 'binding.resolve') return { valid: true, root }
    if (component === 'agent-management') {
      if (command.action === 'session.import.capabilities') return { contractVersion: 1, supported: true, format: 'icode-session-json' }
      if (String(command.action).startsWith('session.snapshot.')) return handleIcodeSnapshotCodec(command)
      if (command.action === 'session.import.prepare') return nativeReceipt ??= { contractVersion: 1, requestId: command.requestId, authority: { ...command.expectedAuthority, deviceId: 'receiver' }, owner: command.owner, source: command.plan.source, snapshot: command.plan.snapshot.metadata, mapping: command.plan.mapping, configuration: command.plan.configuration, native: { sessionId: 'fork-child', cwd: root }, stage: 'prepared', updatedAt: new Date().toISOString() }
      if (command.action === 'session.import.get') return nativeReceipt
      if (command.action === 'session.import.load') { nativeLoads++; await nativeFile(root, 'fork-child', 'Shared original history 🙂'); nativeReceipt.stage = 'loaded'; nativeReceipt.loadedEvidence = { cwd: root, historySha256: 'a'.repeat(64) }; return nativeReceipt }
    }
    if (component !== 'account-access') throw new Error('Project sharing must not call a task peer')
    if (command.action === 'request-identity') return account
    if (command.action === 'invoke-bound') {
      if (command.componentId === 'session-management-server') {
        return sm.service.call(command.input, { subject: account.subject }, smCallPlugin)
      }
      if (command.componentId !== 'data-platform-server') throw new Error(`Unexpected server component ${String(command.componentId)}`)
      if (command.input.action === 'shared-session.source.register') registrations++
      return service.call(command.input, { subject: account.subject }, undefined, access)
    }
    if (command.action === 'content.transfer.download') {
      const resolved = await service.call({ action: 'shared-session.content.resolve', reference: command.reference }, { subject: account.subject }, undefined, access) as { key: string }
      const bytes = fixture.objects.get(resolved.key)!.bytes, downloadId = 'read-' + ++calls, path = join(root, downloadId)
      await writeFile(path, bytes, { mode: 0o600 }); return { downloadId, path }
    }
    if (command.action === 'content.release') { await rm(join(root, command.downloadId)); return { released: true } }
    throw new Error('Unexpected project peer command')
  }
  const input = { action: 'project-session.assign', projectId: 'p', sessionId: 'native', nativeOwner }
  const assigned = await client.call(input, peer) as { bindingId: string }
  checkpoint.deepEqual(await client.call(input, peer), assigned)
  checkpoint.deepEqual((await shared.call({ action: 'shared-session.queue.status' }, peer) as { jobs: unknown[] }).jobs, [])
  enabled = true; await client.call(input, peer)
  for (let n = 0; n < 8; n++) if (!(await shared.call({ action: 'shared-session.drain' }, peer) as { remaining: number }).remaining) break
  const entry = await client.call({ action: 'project-session.get', projectId: 'p', sessionId: assigned.bindingId }, peer) as { latestReadySnapshotRef: { snapshotId: string } }
  checkpoint.ok(entry.latestReadySnapshotRef)
  const read = { action: 'project-session.read', projectId: 'p', sessionId: assigned.bindingId, snapshotId: entry.latestReadySnapshotRef.snapshotId }
  let result = await client.call(read, peer) as { state: string; messages: Array<{ content: string; parts: Array<{ type: string; text: string; name?: string }> }> }
  for (let n = 0; result.state === 'preparing' && n < 8; n++) result = await client.call(read, peer) as typeof result
  checkpoint.equal(result.state, 'ready'); checkpoint.equal(result.messages[0]!.content, 'Shared original history 🙂')
  checkpoint.deepEqual(result.messages[1]!.parts, [
    { type: 'text_reasoning', text: 'Original reasoning content.' },
    { type: 'function_call', name: 'read_fixed_context', text: 'read_fixed_context({"operation":"bind"})' },
    { type: 'text', text: 'Original business answer.' },
  ])
  checkpoint.equal(result.messages[1]!.content, 'Original reasoning content.\nread_fixed_context({"operation":"bind"})\nOriginal business answer.', 'typed presentation retains the complete original readable content')
  const fork = { action: 'project-session.fork.prepare', projectId: 'p', sessionId: assigned.bindingId, snapshotId: entry.latestReadySnapshotRef.snapshotId, requestId: 'independent-child', owner: nativeOwner, directory: { bindingId: 'work', expectedRevision: 1 }, configuration: { role: 'Code', model: 'fixture' } }
  let prepared = await client.call(fork, peer) as any
  for (let n = 0; prepared.stage === 'materializing' && n < 8; n++) prepared = await client.call(fork, peer)
  checkpoint.equal(prepared.stage, 'prepared')
  const loaded = await client.call({ action: 'project-session.fork.load', projectId: 'p', requestId: fork.requestId }, peer) as any
  checkpoint.equal(loaded.historyLoaded, true); checkpoint.notEqual(loaded.projectSessionId, assigned.bindingId); checkpoint.equal(nativeLoads, 1)
  const registered = registrations
  const replay = await client.call({ action: 'project-session.fork.get', projectId: 'p', requestId: fork.requestId }, peer) as any
  checkpoint.equal(replay.projectSessionId, loaded.projectSessionId); checkpoint.equal(registrations, registered)
  checkpoint.equal((await client.call({ action: 'project-session.fork.load', projectId: 'p', requestId: fork.requestId }, peer) as any).projectSessionId, loaded.projectSessionId); checkpoint.equal(nativeLoads, 1)
  await checkpoint.rejects(client.call({ ...fork, configuration: { role: 'Other', model: 'fixture' } }, peer), /project-session-operation-conflict/)
  member = false
  await checkpoint.rejects(client.call(read, peer), /project membership required/)
})

caseTest('project-session.assign fast path enqueues directly without captureReport or redundant request-identity IPCs', {
  category: 'unit',
  reason: 'Verifies D4 and D8: assign with consent enqueues via data-platform shared-session.capture without invoking captureReport/extractSessionIndex, fails closed on identity mismatch, and drains completely to ready snapshot.',
  timeout: 30000,
}, async t => {
  const { ProjectSessionClient } = await import('../../../domain/session-management/src/client/project-client.js')
  const fixture = await sharedSessionFixture(); t.after(() => fixture.close())
  const sm = await sessionManagementPgFixture(); t.after(() => sm.close())
  const root = await mkdtemp(join(tmpdir(), 'project-assign-fast-')); t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native-fast', 'Fast assign payload')
  const service = new SharedSessionService(fixture.database, fixture.storage); await service.initialize()
  const account = { contractVersion: 1 as const, subject: 'author-fast', serviceBindingId: 'sha256:' + createHash('sha256').update('http://service/').digest('hex') }
  let activeSubject = account.subject
  const access = async () => ({ contractVersion: 1, subject: activeSubject, projectId: 'p-fast', teamId: 't', access: 'member' as const, permissions: { read: true, contribute: true, manage: false } })
  const smCallPlugin = async (componentId: string, rawInput: unknown) => {
    if (componentId === 'data-platform-server') return service.call(rawInput, { subject: activeSubject }, { componentId: 'session-management-server' })
    if (componentId === 'project-management-server') return access()
    throw new Error(`Unexpected session-management server peer ${componentId}`)
  }
  const dataDir = join(root, 'data')
  const scheduled: string[][] = []
  const shared = new SharedSessionClient(dataDir, () => true, undefined, () => true, async (identity, session, file, project) => {
    scheduled.push([identity.subject, session, basename(file), project])
  })
  let captureReportCalls = 0
  shared.captureReport = async () => { captureReportCalls++; throw new Error('project-session.assign must not invoke synchronous captureReport') }
  const client = new ProjectSessionClient({ dataDir, businessUrl: 'http://service/' }, new SessionMaterializer(dataDir), () => true)
  const peer = async (component: string, value: unknown): Promise<unknown> => {
    const command = value as Record<string, any>
    if (component === 'data-platform') {
      if (command.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
      return shared.call(command, peer)
    }
    if (component === 'agent-management' && command.action === 'session.export.capabilities') {
      return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    }
    if (component === 'agent-management' && String(command.action).startsWith('session.snapshot.')) {
      return handleIcodeSnapshotCodec(command)
    }
    if (component !== 'account-access') throw new Error(`Unexpected peer ${component}`)
    if (command.action === 'request-identity') {
      return { ...account, subject: activeSubject }
    }
    if (command.action === 'invoke-bound') {
      if (command.expectedIdentity?.subject !== activeSubject || command.expectedIdentity?.serviceBindingId !== account.serviceBindingId) {
        throw new Error('account-request-identity-changed')
      }
      if (command.componentId === 'session-management-server') {
        return sm.service.call(command.input, { subject: activeSubject }, smCallPlugin)
      }
      return service.call(command.input, { subject: activeSubject }, undefined, access)
    }
    throw new Error(`Unexpected account-access action ${String(command.action)}`)
  }

  const assigned = await client.call({ action: 'project-session.assign', projectId: 'p-fast', sessionId: 'native-fast', nativeOwner, expectedIdentity: account }, peer) as { bindingId: string }
  checkpoint.deepEqual(scheduled, [[account.subject, 'native-fast', 'session.json', 'p-fast']])
  checkpoint.equal(captureReportCalls, 0, 'assign must enqueue directly via shared-session.capture instead of calling captureReport')

  const entry = await client.call({ action: 'project-session.get', projectId: 'p-fast', sessionId: assigned.bindingId, expectedIdentity: account }, peer) as { latestReadySnapshotRef?: { snapshotId: string; sourceRevision: number } }
  checkpoint.equal(entry.latestReadySnapshotRef?.sourceRevision, 1)

  const reAssigned = await client.call({ action: 'project-session.assign', projectId: 'p-fast', sessionId: 'native-fast', nativeOwner, expectedIdentity: account }, peer) as { bindingId: string }
  checkpoint.equal(reAssigned.bindingId, assigned.bindingId)
  const afterReassign = await shared.call({ action: 'shared-session.queue.status' }, peer) as { jobs: unknown[] }
  checkpoint.equal(afterReassign.jobs.length, 0)

  activeSubject = 'switched-user'
  await checkpoint.rejects(
    client.call({ action: 'project-session.assign', projectId: 'p-fast', sessionId: 'native-fast', nativeOwner, expectedIdentity: account }, peer),
    /account-request-identity-changed/,
  )
})

caseTest('sessionInstanceId and ProjectSessionRecords stay stable under concurrent in-process mutex access', {
  category: 'unit',
  reason: 'Verifies Route A in-process keyed mutexes serialize concurrent instance creation and project record reservations without creating OS lock files.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'route-a-instance-')); t.after(() => rm(root, { recursive: true, force: true }))
  const concurrent = await Promise.all(Array.from({ length: 12 }, () => sessionInstanceId(root)))
  const expectedId = concurrent[0]!
  checkpoint.match(expectedId, /^[a-f0-9-]{36}$/)
  for (const id of concurrent) checkpoint.equal(id, expectedId)
  checkpoint.equal(await readFile(join(root, 'shared-session', 'instance'), 'utf8'), expectedId)
  checkpoint.equal(await sessionInstanceId(root), expectedId)
  await checkpoint.rejects(readFile(join(root, 'shared-session', 'instance.lock'), 'utf8'), /ENOENT/)

  const preExistingDir = await mkdtemp(join(tmpdir(), 'route-a-preexisting-')); t.after(() => rm(preExistingDir, { recursive: true, force: true }))
  const presetUuid = '11111111-2222-4333-8444-555555555555'
  await mkdir(join(preExistingDir, 'shared-session'), { recursive: true, mode: 0o700 })
  await writeFile(join(preExistingDir, 'shared-session', 'instance'), presetUuid, { mode: 0o600 })
  checkpoint.equal(await sessionInstanceId(preExistingDir), presetUuid)

  const corruptDir = await mkdtemp(join(tmpdir(), 'route-a-corrupt-')); t.after(() => rm(corruptDir, { recursive: true, force: true }))
  await mkdir(join(corruptDir, 'shared-session'), { recursive: true, mode: 0o700 })
  await writeFile(join(corruptDir, 'shared-session', 'instance'), 'not-a-uuid', { mode: 0o600 })
  await checkpoint.rejects(sessionInstanceId(corruptDir), /invalid session instance identity/)

  const records = new ProjectSessionRecords(root, { contractVersion: 1, subject: 'owner', serviceBindingId: partition.serviceBindingId })
  const value = { scope: { kind: 'project-session', projectId: 'p-concurrent' }, bindingId: 'b-concurrent', scopeRevision: 1 }
  const reserved = await Promise.all(Array.from({ length: 8 }, () => records.reserve('assignment', 'same-key', value)))
  for (const entry of reserved) checkpoint.deepEqual(entry, value)
  await checkpoint.rejects(records.reserve('assignment', 'same-key', { ...value, bindingId: 'conflict' }), /project-session-operation-conflict/)
})

caseTest('schema-1 reporting preserves native descriptor when state includes unknown optional runtime fields', {
  category: 'unit',
  reason: 'Verifies inspectIcodeSnapshot and SharedSessionQueue.captureStep remain forward-compatible with new optional runtime state fields (such as compaction_boundary_pending) under schema_version 1 without downgrading to session-json/report-v1, while still rejecting broken core structures or external content URIs.',
}, async t => {
  const { localSourceFile, stagedFileExport } = await import('../../../domain/data-platform/src/client/shared-session/file-export.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shared-unknown-state-'))); t.after(() => rm(root, { recursive: true, force: true }))
  const sessionDir = join(root, 'icode', 'sessions', 's1')
  await mkdir(sessionDir, { recursive: true, mode: 0o700 })
  const sessionFile = join(sessionDir, 'session.json')
  const doc = {
    meta: { schema_version: 1, app_version: '0.37.0', session_id: 's1', kind: 'chat', primary_cwd: '/workspace', working_dirs: ['/workspace'] },
    session_checkpoint_id: 'cp-compacted',
    state: {
      turn_counter: 2,
      messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'Compacted session' }] }],
      compressed_msgs: [],
      compaction_boundary_pending: true,
      compaction_boundary_suspended: false,
      future_optional_runtime_field: { phase: 'compact', flags: [1, 2] },
    },
  }
  await writeFile(sessionFile, JSON.stringify(doc), { mode: 0o600 })
  const localFile = await localSourceFile(sessionFile)
  const queue = new SharedSessionQueue(join(root, 'data'), partition)
  await queue.source(request.identity)
  const receipt = await queue.captureStep(
    { ...request, reporting: true, localFile },
    stagedFileExport(localFile, () => true),
    16,
    inspectSnapshotViaAgentManagement(async (component, input) => {
      if (component === 'agent-management') return handleIcodeSnapshotCodec(input as Record<string, any>)
      throw new Error(`Unexpected peer ${component}`)
    }, { tempDir: queue.directory }),
  ) as { outcome: string }
  checkpoint.equal(receipt.outcome, 'captured')
  const snapshot = await queue.snapshot(request.identity)
  checkpoint.ok(snapshot?.descriptor.native, 'Unknown optional state fields must not downgrade schema-1 snapshot to report-v1')
  checkpoint.equal(snapshot?.descriptor.native?.format, 'icode-session-json')
  checkpoint.equal(snapshot?.descriptor.native?.schemaVersion, 1)
  checkpoint.equal(snapshot?.descriptor.native?.checkpoint, 'cp-compacted')

  const externalFile = join(sessionDir, 'external.json')
  await writeFile(externalFile, JSON.stringify({
    ...doc,
    state: { ...doc.state, messages: [{ type: 'message', role: 'user', contents: [{ type: 'data', uri: 'file:///secret' }] }] },
  }), { mode: 0o600 })
  const externalInspected = await inspectIcodeSnapshot(externalFile)
  checkpoint.equal(externalInspected.compatible, false)
  checkpoint.match(externalInspected.reason ?? '', /external content/)

  const missingFile = join(sessionDir, 'missing.json')
  await writeFile(missingFile, JSON.stringify({
    meta: doc.meta,
    session_checkpoint_id: 'cp-missing',
    state: { turn_counter: 1, compressed_msgs: [] },
  }), { mode: 0o600 })
  const missingInspected = await inspectIcodeSnapshot(missingFile)
  checkpoint.equal(missingInspected.compatible, false)
  checkpoint.match(missingInspected.reason ?? '', /containers missing/)
})

caseTest('project-session.fork.prepare failure persists terminal failed state so fork.get never stalls in materializing', {
  category: 'unit',
  reason: 'Verifies that when fork.prepare fails during materialize or session.import.prepare after reserving the fork record, subsequent fork.get calls return stage=failed with diagnostic across restarts, fork.load/open reject explicitly instead of returning materializing, and a successful retry clears the failure.',
  timeout: 30000,
}, async t => {
  const { ProjectSessionClient } = await import('../../../domain/session-management/src/client/project-client.js')
  const fixture = await sharedSessionFixture(); t.after(() => fixture.close())
  const sm = await sessionManagementPgFixture(); t.after(() => sm.close())
  const root = await mkdtemp(join(tmpdir(), 'project-fork-fail-')); t.after(() => rm(root, { recursive: true, force: true }))
  const native = await nativeFile(root, 'native-fork-fail', 'Fork failure test history')
  const service = new SharedSessionService(fixture.database, fixture.storage); await service.initialize()
  const account = { contractVersion: 1 as const, subject: 'author-fork', serviceBindingId: 'sha256:' + createHash('sha256').update('http://service/').digest('hex') }
  const access = async () => ({ contractVersion: 1, subject: account.subject, projectId: 'p-fork', teamId: 't', access: 'member' as const, permissions: { read: true, contribute: true, manage: false } })
  const smCallPlugin = async (componentId: string, rawInput: unknown) => {
    if (componentId === 'data-platform-server') return service.call(rawInput, { subject: account.subject }, { componentId: 'session-management-server' })
    if (componentId === 'project-management-server') return access()
    throw new Error(`Unexpected session-management server peer ${componentId}`)
  }
  const dataDir = join(root, 'data')
  const shared = new SharedSessionClient(dataDir, () => true)
  const materializer = new SessionMaterializer(dataDir)
  const client = new ProjectSessionClient({ dataDir, businessUrl: 'http://service/' }, materializer, () => true)
  let importPrepareError: Error | undefined
  let nativeReceipt: any
  let downloadCalls = 0
  const peer = async (component: string, value: unknown): Promise<unknown> => {
    const command = value as Record<string, any>
    if (component === 'data-platform') {
      if (command.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
      return shared.call(command, peer)
    }
    if (component === 'agent-management' && command.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner, sessionsRoot: join(native.source, 'sessions') } }
    if (component === 'project-management' && command.action === 'binding.resolve') return { valid: true, root }
    if (component === 'agent-management') {
      if (command.action === 'session.import.capabilities') return { contractVersion: 1, supported: true, format: 'icode-session-json' }
      if (String(command.action).startsWith('session.snapshot.')) return handleIcodeSnapshotCodec(command)
      if (command.action === 'session.import.prepare') {
        if (importPrepareError) throw importPrepareError
        return nativeReceipt ??= {
          contractVersion: 1,
          requestId: command.requestId,
          authority: { ...command.expectedAuthority, deviceId: 'receiver' },
          owner: command.owner,
          source: command.plan.source,
          snapshot: command.plan.snapshot.metadata,
          mapping: command.plan.mapping,
          configuration: command.plan.configuration,
          native: { sessionId: 'fork-child-ok', cwd: root },
          stage: 'prepared',
          updatedAt: new Date().toISOString(),
        }
      }
      if (command.action === 'session.import.get') return nativeReceipt
    }
    if (component !== 'account-access') throw new Error(`Unexpected peer ${component}`)
    if (command.action === 'request-identity') return account
    if (command.action === 'invoke-bound') {
      if (command.componentId === 'session-management-server') {
        return sm.service.call(command.input, { subject: account.subject }, smCallPlugin)
      }
      return service.call(command.input, { subject: account.subject }, undefined, access)
    }
    if (command.action === 'content.transfer.download') {
      const resolved = await service.call({ action: 'shared-session.content.resolve', reference: command.reference }, { subject: account.subject }, undefined, access) as { key: string }
      const bytes = fixture.objects.get(resolved.key)!.bytes, downloadId = 'dl-' + ++downloadCalls, path = join(root, downloadId)
      await writeFile(path, bytes, { mode: 0o600 }); return { downloadId, path }
    }
    if (command.action === 'content.release') { await rm(join(root, command.downloadId), { force: true }); return { released: true } }
    throw new Error(`Unexpected account-access action ${String(command.action)}`)
  }

  const assigned = await client.call({ action: 'project-session.assign', projectId: 'p-fork', sessionId: 'native-fork-fail', nativeOwner }, peer) as { bindingId: string }
  for (let n = 0; n < 8; n++) if (!(await shared.call({ action: 'shared-session.drain' }, peer) as { remaining: number }).remaining) break
  const entry = await client.call({ action: 'project-session.get', projectId: 'p-fork', sessionId: assigned.bindingId }, peer) as { latestReadySnapshotRef: { snapshotId: string } }
  const snapshotId = entry.latestReadySnapshotRef.snapshotId

  const originalPrepare = materializer.prepare.bind(materializer)
  let failMaterialize = true
  materializer.prepare = async (value, call) => {
    if (failMaterialize) {
      throw new Error('unsupported-format: report-only snapshot cannot be materialized')
    }
    return originalPrepare(value, call)
  }
  const matFork = { action: 'project-session.fork.prepare', projectId: 'p-fork', sessionId: assigned.bindingId, snapshotId, requestId: 'fork-materialize-fail', owner: nativeOwner, directory: { bindingId: 'work', expectedRevision: 1 }, configuration: { role: 'Code', model: 'fixture' } }
  await checkpoint.rejects(client.call(matFork, peer), /unsupported-format/)

  const getSame = await client.call({ action: 'project-session.fork.get', projectId: 'p-fork', requestId: matFork.requestId }, peer) as { stage: string; diagnostic?: string }
  checkpoint.equal(getSame.stage, 'failed')
  checkpoint.match(getSame.diagnostic ?? '', /unsupported-format/)
  const freshClient = new ProjectSessionClient({ dataDir, businessUrl: 'http://service/' }, materializer, () => true)
  const getFresh = await freshClient.call({ action: 'project-session.fork.get', projectId: 'p-fork', requestId: matFork.requestId }, peer) as { stage: string; diagnostic?: string }
  checkpoint.equal(getFresh.stage, 'failed')
  checkpoint.match(getFresh.diagnostic ?? '', /unsupported-format/)
  await checkpoint.rejects(freshClient.call({ action: 'project-session.fork.load', projectId: 'p-fork', requestId: matFork.requestId }, peer), /unsupported-format/)
  await checkpoint.rejects(freshClient.call({ action: 'project-session.fork.open', projectId: 'p-fork', requestId: matFork.requestId }, peer), /unsupported-format/)

  failMaterialize = false
  importPrepareError = new Error('unsupported-capability: selected iCode below minimum baseline')
  const importFork = { ...matFork, requestId: 'fork-import-fail' }
  await checkpoint.rejects(async () => {
    let step = await client.call(importFork, peer) as { stage: string }
    for (let n = 0; step.stage === 'materializing' && n < 8; n++) step = await client.call(importFork, peer) as { stage: string }
  }, /unsupported-capability/)
  const getImportFail = await freshClient.call({ action: 'project-session.fork.get', projectId: 'p-fork', requestId: importFork.requestId }, peer) as { stage: string; diagnostic?: string }
  checkpoint.equal(getImportFail.stage, 'failed')
  checkpoint.match(getImportFail.diagnostic ?? '', /unsupported-capability/)

  importPrepareError = undefined
  let retried = await client.call(importFork, peer) as { stage: string }
  for (let n = 0; retried.stage === 'materializing' && n < 8; n++) retried = await client.call(importFork, peer) as { stage: string }
  checkpoint.equal(retried.stage, 'prepared')
  const getAfterRetry = await freshClient.call({ action: 'project-session.fork.get', projectId: 'p-fork', requestId: importFork.requestId }, peer) as { stage: string }
  checkpoint.equal(getAfterRetry.stage, 'prepared')
})

caseTest('third-party snapshot format (opencode-session-v1) flows through inspect -> materialize/verify -> readMessages with zero data-platform changes', {
  category: 'unit',
  reason: 'Contract test verifying that injecting a mock adapter claiming opencode-session-v1 via agent-management lets SharedSessionQueue, SessionMaterializer, and ProjectSessionClient complete inspect, materialize/verify, and readMessages without format-specific code in data-platform, while unclaimed formats fail closed with unsupported-format.',
  timeout: 30000,
}, async t => {
  const { ProjectSessionClient } = await import('../../../domain/session-management/src/client/project-client.js')
  const { localSourceFile, stagedFileExport } = await import('../../../domain/data-platform/src/client/shared-session/file-export.js')
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION ??= '0.0.0-test'
  const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'third-party-codec-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'third-party codec cleanup failed')
  })

  const thirdPartyDir = join(root, 'opencode', 'sessions', 'oc-1')
  await mkdir(thirdPartyDir, { recursive: true, mode: 0o700 })
  const sessionFile = join(thirdPartyDir, 'session.oc')
  const thirdPartyDoc = {
    magic: 'opencode-session-v1',
    version: 1,
    id: 'oc-session-1',
    checkpoint: 'oc-cp-001',
    directory: '/third-party/workspace',
    subject: 'OpenCode third-party title',
    turns: 2,
    entries: [
      { speaker: 'user', body: 'Hello from OpenCode' },
      { speaker: 'assistant', body: 'Decoded strictly inside mock opencode adapter' },
    ],
  }
  const rawBytes = Buffer.from(JSON.stringify(thirdPartyDoc), 'utf8')
  await writeFile(sessionFile, rawBytes, { mode: 0o600 })

  const carrier = observedTestContext('third-party-codec-test'); cleanups.push(() => carrier.context.fiber.dispose())
  let agentManagementApi: { call(input: unknown, callPlugin?: any, caller?: any): Promise<unknown> } | undefined
  const mgmtDataDir = join(root, 'agent-management', 'data')
  await mkdir(mgmtDataDir, { recursive: true, mode: 0o700 })
  const mockAdapterCall = async (component: string, input: unknown): Promise<unknown> => {
    const req = input as Record<string, any>
    const cmd = (req.command ?? req) as Record<string, any>
    if (cmd.action === 'adapter.describe') {
      if (component === 'agent-adapter-opencode') {
        return {
          id: 'opencode',
          toolType: 'opencode',
          name: 'OpenCode Mock',
          uiBundleId: 'agent-adapter-opencode',
          snapshotFormats: ['opencode-session-v1'],
          actions: ['session.snapshot.inspect', 'session.snapshot.verify', 'session.snapshot.read-messages'],
        }
      }
      return { id: component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    }
    if (component !== 'agent-adapter-opencode') throw new Error(`Unexpected adapter ${component}`)
    if (cmd.action === 'session.snapshot.inspect') {
      const parsed = JSON.parse(await readFile(cmd.filePath, 'utf8')) as typeof thirdPartyDoc
      if (parsed.magic !== 'opencode-session-v1') return { format: 'opencode-session-v1', schemaVersion: 0, sessionId: '', checkpoint: '', cwd: '', compatible: false, reason: 'bad magic' }
      return {
        format: 'opencode-session-v1',
        schemaVersion: parsed.version,
        sessionId: parsed.id,
        checkpoint: parsed.checkpoint,
        cwd: parsed.directory,
        title: parsed.subject,
        turnCounter: parsed.turns,
        compatible: true,
      }
    }
    if (cmd.action === 'session.snapshot.verify') {
      const bytes = await readFile(cmd.filePath)
      const actualSha = createHash('sha256').update(bytes).digest('hex')
      const parsed = JSON.parse(bytes.toString('utf8')) as typeof thirdPartyDoc
      if (bytes.length !== cmd.expected.bytes || actualSha !== cmd.expected.sha256 || parsed.id !== cmd.expected.sessionId || parsed.directory !== cmd.expected.cwd) {
        throw new Error('digest-mismatch: opencode snapshot verification failed')
      }
      return { ok: true }
    }
    if (cmd.action === 'session.snapshot.read-messages') {
      const parsed = JSON.parse(await readFile(cmd.filePath, 'utf8')) as typeof thirdPartyDoc
      const messages = parsed.entries.slice(cmd.offset, cmd.offset + cmd.limit).map(item => ({ role: item.speaker, content: item.body, compressed: false }))
      const next = cmd.offset + messages.length
      return { messages, total: parsed.entries.length, ...(next < parsed.entries.length ? { next } : {}) }
    }
    throw new Error(`Unexpected mock opencode action ${String(cmd.action)}`)
  }
  const origProvide = carrier.context.provide.bind(carrier.context)
  ;(carrier.context as any).provide = (name: string, service: any) => {
    if (name === 'agent-management') agentManagementApi = service
    return origProvide(name, service)
  }
  await agentManagement(carrier.context, {
    dataDir: mgmtDataDir,
    lifecycle: 'installation-validation',
    extensions: testAgentExtensions(['agent-adapter-opencode']),
    components: { getSnapshot: () => ({ revision: 1, ready: true, components: [] }), subscribe: () => () => {} },
    dependencies: { call: mockAdapterCall },
  } as any)
  checkpoint.ok(agentManagementApi)

  await checkpoint.rejects(
    agentManagementApi!.call({ action: 'session.snapshot.verify', format: 'unknown-agent-v9', filePath: sessionFile, expected: { sha256: 'a'.repeat(64), bytes: rawBytes.length, sessionId: 'x', schemaVersion: 1, checkpoint: 'cp', cwd: '/w' } }, mockAdapterCall, { componentId: 'data-platform' }),
    /unsupported-format/,
  )
  await checkpoint.rejects(
    agentManagementApi!.call({ action: 'session.snapshot.read-messages', format: 'unknown-agent-v9', filePath: sessionFile, offset: 0, limit: 10 }, mockAdapterCall, { componentId: 'data-platform' }),
    /unsupported-format/,
  )

  const dataDir = join(root, 'data')
  const queue = new SharedSessionQueue(dataDir, partition)
  const localFile = await localSourceFile(sessionFile)
  const opencodeOwner = { adapterId: 'opencode', instanceId: 'opencode-cli-1', environment: 'local' as const }
  const ocIdentity = { instanceId: partition.instanceId, nativeSessionId: 'oc-session-1', workspaceId: 'ws-oc', adapterId: 'agent-adapter-opencode', nativeOwner: opencodeOwner }
  await queue.source(ocIdentity)
  const callMgmt = (component: string, input: unknown) => {
    if (component === 'agent-management') return agentManagementApi!.call(input, mockAdapterCall, { componentId: 'data-platform' })
    throw new Error(`Unexpected component ${component}`)
  }
  const captured = await queue.captureStep(
    { scope: { kind: 'personal-session', sessionSpaceId: 'oc-space' }, bindingId: 'oc-binding', scopeRevision: 1, identity: ocIdentity, localFile },
    stagedFileExport(localFile, () => true),
    16,
    inspectSnapshotViaAgentManagement(callMgmt, { tempDir: queue.directory }),
  ) as { outcome: string }
  checkpoint.equal(captured.outcome, 'captured')
  const snapped = await queue.snapshot(ocIdentity)
  checkpoint.equal(snapped?.descriptor.native?.format, 'opencode-session-v1')
  checkpoint.equal(snapped?.descriptor.native?.checkpoint, 'oc-cp-001')
  checkpoint.equal(snapped?.descriptor.source?.cwd, '/third-party/workspace')

  const account = { contractVersion: 1 as const, subject: partition.subject, serviceBindingId: partition.serviceBindingId }
  const projectContext = { scope: { kind: 'project-session' as const, projectId: 'proj-oc' }, bindingId: 'ps-oc-1', scopeRevision: 1 }
  const fixedSnapshotRef = {
    provider: 'data-platform-server' as const,
    snapshotId: 'snap-oc-1',
    bindingId: 'ps-oc-1',
    scopeRevision: 1,
    streamId: snapped!.streamId,
    sourceRevision: 1,
    root: snapped!.root,
    descriptor: snapped!.descriptor,
  }
  const objectBySha = new Map<string, Uint8Array>()
  for (const obj of snapped!.objects) objectBySha.set(obj.sha256, await queue.readObject(obj))
  const rootPageObj = JSON.parse(Buffer.from(objectBySha.get(snapped!.root.sha256)!).toString('utf8'))
  let dlCount = 0
  const peer = async (component: string, input: unknown): Promise<unknown> => {
    const cmd = input as Record<string, any>
    if (component === 'agent-management') return agentManagementApi!.call(cmd, mockAdapterCall, { componentId: 'data-platform' })
    if (component !== 'account-access') throw new Error(`Unexpected peer ${component}`)
    if (cmd.action === 'request-identity') return account
    if (cmd.action === 'invoke-bound') {
      const inner = cmd.input as Record<string, any>
      if (cmd.componentId === 'session-management-server' && inner.action === 'project-session.get') return { ...projectContext, sessionId: 'ps-oc-1', streamId: snapped!.streamId, ownerId: account.subject, selection: 'entire-session', identity: ocIdentity, title: 'OpenCode third-party title', latestReadySnapshotRef: fixedSnapshotRef }
      if (cmd.componentId === 'session-management-server' && inner.action === 'shared-session.snapshot.get') return { snapshotRef: fixedSnapshotRef, contributorId: account.subject, transferGrant: { grantId: 'grant-oc-1', expiresAt: new Date(Date.now() + 60_000).toISOString() } }
      if (cmd.componentId === 'data-platform-server' && inner.action === 'shared-session.manifest.page.get') {
        checkpoint.equal(inner.grantId, 'grant-oc-1')
        return { object: snapped!.root, page: rootPageObj }
      }
    }
    if (cmd.action === 'content.transfer.download') {
      checkpoint.equal(cmd.componentId, 'data-platform-server')
      checkpoint.equal(cmd.reference?.grantId, 'grant-oc-1')
      const sha = cmd.sha256 as string
      const bytes = objectBySha.get(sha)!
      const downloadId = `oc-dl-${++dlCount}`
      const path = join(root, downloadId)
      await writeFile(path, bytes, { mode: 0o600 })
      return { downloadId, path }
    }
    if (cmd.action === 'content.release') { await rm(join(root, cmd.downloadId), { force: true }); return { released: true } }
    throw new Error(`Unexpected account-access command ${String(cmd.action)}`)
  }

  const projectClient = new ProjectSessionClient({ dataDir, businessUrl: 'http://service/' }, new SessionMaterializer(dataDir), () => true)
  let readResult = await projectClient.call({ action: 'project-session.read', projectId: 'proj-oc', sessionId: 'ps-oc-1', snapshotId: 'snap-oc-1', offset: 0, limit: 10 }, peer) as { state: string; messages?: Array<{ role: string; content: string; compressed: boolean }>; total?: number }
  for (let i = 0; readResult.state === 'preparing' && i < 8; i++) {
    readResult = await projectClient.call({ action: 'project-session.read', projectId: 'proj-oc', sessionId: 'ps-oc-1', snapshotId: 'snap-oc-1', offset: 0, limit: 10 }, peer) as typeof readResult
  }
  checkpoint.equal(readResult.state, 'ready')
  checkpoint.equal(readResult.total, 2)
  checkpoint.deepEqual(readResult.messages, [
    { role: 'user', content: 'Hello from OpenCode', compressed: false },
    { role: 'assistant', content: 'Decoded strictly inside mock opencode adapter', compressed: false },
  ])
})

caseTest('shared-session queue and client detect idle state without creating files or running drain telemetry', {
  category: 'unit', reason: 'The 15-second background drain loop must skip IPC and telemetry when no shared-session capture, subscription, or upload job is pending.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-shared-idle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const partition = { subject: 'acct-idle', serviceBindingId: `sha256:${'a'.repeat(64)}`, instanceId: 'inst-idle' }
  const queue = new SharedSessionQueue(dataDir, partition)
  let consent = false
  const client = new SharedSessionClient(dataDir, () => consent)

  checkpoint.equal(await queue.hasPendingWork(false), false)
  checkpoint.equal(await client.hasAnyPendingWork(), false)
  await checkpoint.rejects(readdir(join(dataDir, 'shared-session')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')

  const identity = { instanceId: 'inst-idle', adapterId: 'icode' as const, nativeSessionId: 'sess-idle-1', workspaceId: 'ws-idle', nativeOwner: { environment: 'local' as const, adapterId: 'icode' as const, instanceId: 'inst-idle', cwd: root } }
  await queue.source(identity)
  const payload = Buffer.from('{"type":"turn"}\n', 'utf8')
  const sha = createHash('sha256').update(payload).digest('hex')
  await queue.captureStep(
    { scope: { kind: 'personal-session', sessionSpaceId: 'space-idle' }, bindingId: 'bind-idle', scopeRevision: 1, reporting: true, identity },
    {
      open: async () => ({ handle: 'h1' }),
      read: async () => ({
        bytes: payload,
        done: true,
        result: {
          descriptor: { mode: 'full-stream', format: 'icode-session/v1', checkpoint: 'cp-1', branchId: 'cp-1', selection: 'entire-session', complete: true },
          sha256: sha,
          sizeBytes: payload.length,
        },
      }),
      close: async () => {},
    },
    16,
  )
  checkpoint.equal(await queue.hasPendingWork(false), false)
  checkpoint.equal(await client.hasAnyPendingWork(), false)
  consent = true
  checkpoint.equal(await queue.hasPendingWork(true), true)
  checkpoint.equal(await client.hasAnyPendingWork(), true)
  await queue.drain(async () => true)
  consent = false
  checkpoint.equal(await queue.hasPendingWork(true), false, 'drained queue with clean subscription returns idle')
  checkpoint.equal(await client.hasAnyPendingWork(), false)
  await queue.changed('sess-idle-1')
  checkpoint.equal(await queue.hasPendingWork(false), false, 'reporting subscription stays idle without consent')
  checkpoint.equal(await client.hasAnyPendingWork(), false)
  consent = true
  checkpoint.equal(await queue.hasPendingWork(true), true, 'reporting subscription becomes pending once consent is enabled')
  checkpoint.equal(await client.hasAnyPendingWork(), true)
})

caseTest('report references wait for their own snapshot revision without spending upload attempts', {
  category: 'unit',
  reason: 'Checks persisted queue ordering across backoff and restart, including independent records for the same session.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-report-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const queue = new SharedSessionQueue(root, partition)
  const { streamId } = await queue.source(request.identity)
  await queue.captureStep({ ...request, reporting: true }, exporter([Buffer.from('pending')]))
  await queue.drain(async () => { throw new Error('503 unavailable') }, undefined, { respectBackoff: true })
  const client = new SharedSessionClient(root, () => true)
  const store = new LocalStore({ dataDir: root, logger: { info() {}, warn() {}, error() {} }, clientVersion: '1.0.0' })
  await store.initialize()
  const source = { streamId, sourceRevision: 1 }
  const base = { sessionId: request.identity.nativeSessionId, createdAt: new Date().toISOString() }
  const snapshot = { source }
  const { accepted } = await store.enqueue([
    { ...base, kind: 'session', idempotencyKey: 'session', payload: JSON.stringify({ snapshot }) },
    { ...base, kind: 'event_batch', idempotencyKey: 'events', payload: JSON.stringify({ payloadSource: source }) },
    { ...base, kind: 'session-archive', idempotencyKey: 'archive', payload: JSON.stringify({ snapshot }) },
    { ...base, kind: 'event_batch', idempotencyKey: 'ready', payload: JSON.stringify({ payloadSource: { streamId, sourceRevision: 2 } }) },
  ])
  checkpoint.equal(await client.hasAnyPendingWork(), false)
  const ready = await store.claim(4, 'session', () => client.pendingReports())
  checkpoint.deepEqual(ready.map(row => row.idempotencyKey), ['ready'])
  checkpoint.deepEqual(accepted.slice(0, 3).map(row => row.attempts), [0, 0, 0])
  await queue.drain(async () => true)
  const released = await store.claim(4, 'session', () => client.pendingReports())
  checkpoint.deepEqual(released.map(row => row.idempotencyKey).sort(), ['archive', 'events', 'session'])
  checkpoint.deepEqual(released.map(row => row.attempts), [1, 1, 1])
})

caseTest('scheduled drain applies per-job backoff on failures without starving healthy streams or blocking explicit retries', {
  category: 'unit',
  reason: 'A persistent 409 conflict or transient failure must back off in scheduled drains instead of hammering the service every second, while healthy streams and explicit drains keep progressing.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-backoff-')); t.after(() => rm(root, { recursive: true, force: true }))
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (409): revision-conflict: source stream identity is immutable'), 1), 60_000)
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (409): revision-conflict'), 2), 300_000)
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (409): revision-conflict'), 4), 1_800_000)
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (409): revision-conflict'), 9), 1_800_000)
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (503): unavailable'), 1), 5_000)
  checkpoint.equal(drainRetryDelayMs(new Error('business request failed (503): unavailable'), 2), 10_000)
  checkpoint.equal(drainRetryDelayMs(new Error('fetch failed'), 10), 300_000)

  const queue = new SharedSessionQueue(root, partition)
  const stuck = { ...request, bindingId: 'binding-stuck', identity: { ...request.identity, nativeSessionId: 'stuck-session' } }
  const healthy = { ...request, bindingId: 'binding-healthy', identity: { ...request.identity, nativeSessionId: 'healthy-session' } }
  const stuckSource = await queue.source(stuck.identity)
  await queue.captureStep(stuck, exporter([Buffer.from('stuck')], 'stuck-cp'))

  let now = 1_700_000_000_000
  const visits: string[] = []
  const first = await queue.drain(async job => {
    visits.push(job.streamId)
    throw new Error('business request failed (409): revision-conflict: source stream identity is immutable')
  }, undefined, { respectBackoff: true, now })
  checkpoint.deepEqual(visits, [stuckSource.streamId])
  checkpoint.equal(first.completed, 0)
  checkpoint.equal(first.remaining, 1)
  checkpoint.equal(first.readyRemaining, 0)
  checkpoint.equal(first.nextAttemptAt, now + 60_000)

  const statusAfterFirst = await queue.status() as { jobs: Array<{ attempts?: number; nextAttemptAt?: number; lastError?: string }> }
  checkpoint.equal(statusAfterFirst.jobs[0]?.attempts, 1)
  checkpoint.equal(statusAfterFirst.jobs[0]?.nextAttemptAt, now + 60_000)
  checkpoint.equal(await queue.hasPendingWork(true, now + 15_000), false, 'backed-off job stays idle until nextAttemptAt')
  checkpoint.equal(await queue.hasPendingWork(true, now + 60_000), true, 'backed-off job becomes pending at nextAttemptAt')

  const skippedVisits: string[] = []
  const skipped = await queue.drain(async job => { skippedVisits.push(job.streamId); return true }, undefined, { respectBackoff: true, now: now + 15_000 })
  checkpoint.equal(skippedVisits.length, 0)
  checkpoint.equal(skipped.remaining, 1)
  checkpoint.equal(skipped.readyRemaining, 0)

  const healthySource = await queue.source(healthy.identity)
  await queue.captureStep(healthy, exporter([Buffer.from('healthy')], 'healthy-cp'))
  const healthyVisits: string[] = []
  const drainedHealthy = await queue.drain(async job => { healthyVisits.push(job.streamId); return true }, undefined, { respectBackoff: true, now: now + 16_000 })
  checkpoint.deepEqual(healthyVisits, [healthySource.streamId])
  checkpoint.equal(drainedHealthy.completed, 1)
  checkpoint.equal(drainedHealthy.remaining, 1)
  checkpoint.equal(drainedHealthy.readyRemaining, 0)

  const recoveredVisits: string[] = []
  const recovered = await queue.drain(async job => { recoveredVisits.push(job.streamId); return true }, undefined, { now: now + 20_000 })
  checkpoint.deepEqual(recoveredVisits, [stuckSource.streamId])
  checkpoint.equal(recovered.completed, 1)
  checkpoint.equal(recovered.remaining, 0)
  checkpoint.equal(recovered.readyRemaining, 0)
})

caseTest('inspectIcodeSnapshot falls back to first non-empty user text message when meta titles are missing or blank', {
  category: 'unit',
  reason: 'Verifies streaming SessionJson captures the first non-empty user text message regardless of key order, compressed_msgs history, or long text overflow without overriding explicit meta titles.',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-inspect-title-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const liveFallbackFile = join(root, 'live-fallback.json')
  await writeFile(liveFallbackFile, JSON.stringify({
    meta: { schema_version: 1, session_id: 's-live', kind: 'chat', primary_cwd: '/workspace', title: '   ' },
    session_checkpoint_id: 'cp-live',
    state: {
      turn_counter: 1,
      compressed_msgs: [],
      messages: [
        { type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'Assistant first' }] },
        { type: 'message', contents: [{ text: '  Reversed\nkey   order prompt  ', type: 'text' }], role: 'user' },
      ],
    },
  }))
  checkpoint.equal((await inspectIcodeSnapshot(liveFallbackFile)).title, 'Reversed key order prompt')

  const compressedFallbackFile = join(root, 'compressed-fallback.json')
  await writeFile(compressedFallbackFile, JSON.stringify({
    meta: { schema_version: 1, session_id: 's-comp', kind: 'chat', primary_cwd: '/workspace' },
    session_checkpoint_id: 'cp-comp',
    state: {
      turn_counter: 2,
      messages: [
        { type: 'message', role: 'user', contents: [{ type: 'text', text: 'Later live prompt' }] },
      ],
      compressed_msgs: [
        {
          messages: [
            { type: 'message', role: 'user', contents: [{ type: 'text', text: 'Earliest compressed prompt' }] },
          ],
        },
      ],
    },
  }))
  checkpoint.equal((await inspectIcodeSnapshot(compressedFallbackFile)).title, 'Earliest compressed prompt')

  const longText = 'Long prompt prefix ' + 'a'.repeat(20_000)
  const overflowFile = join(root, 'overflow.json')
  await writeFile(overflowFile, JSON.stringify({
    meta: { schema_version: 1, session_id: 's-over', kind: 'chat', primary_cwd: '/workspace' },
    session_checkpoint_id: 'cp-over',
    state: {
      turn_counter: 1,
      compressed_msgs: [],
      messages: [
        { type: 'message', role: 'user', contents: [{ type: 'text', text: longText }] },
      ],
    },
  }))
  checkpoint.equal((await inspectIcodeSnapshot(overflowFile)).title, longText.slice(0, 256))

  const explicitFile = join(root, 'explicit.json')
  await writeFile(explicitFile, JSON.stringify({
    meta: { schema_version: 1, session_id: 's-exp', kind: 'chat', primary_cwd: '/workspace', custom_title: 'Explicit custom', title: 'Meta title' },
    session_checkpoint_id: 'cp-exp',
    state: {
      turn_counter: 1,
      compressed_msgs: [],
      messages: [
        { type: 'message', role: 'user', contents: [{ type: 'text', text: 'User prompt' }] },
      ],
    },
  }))
  checkpoint.equal((await inspectIcodeSnapshot(explicitFile)).title, 'Explicit custom')
})
