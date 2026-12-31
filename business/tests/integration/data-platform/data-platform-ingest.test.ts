// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { analyticsPg } from '../../../../engineering/testing/analytics-pg.js'
import { portableFixture } from '../../support/portable-database.js'
import { sqliteFixtureUrl } from '../../support/data-platform/sqlite-url.js'
import { analyticsDatabases, provisionAnalyticsStore } from '../../support/data-platform/analytics-fixture.js'
import { SESSION_ARCHIVE_SCHEMA, sideQuestionCanonicalFields } from '../../../../business/domain/data-platform/src/contract.js'
import { captureStorageKey } from '../../../domain/data-platform/src/client/multi-agent-capture.js'
import { sessionsRootStorageKey } from '../../../domain/data-platform/src/client/session-source.js'
import { checkedSessionPut, checkedEventBatchPut, checkedSessionVerify, checkedSideQuestionPut, inspectUnitSchema, unsupportedUnitState, UNIT_SCHEMA, type UnitKind } from '../../../../business/domain/data-platform/src/service/ingest.js'
import { callDataAccessPeer } from '../../../../business/domain/data-platform/src/service/data-access.js'
import { inspectUnitSchema as inspectAttributionUnitSchema, UNIT_SCHEMA as ATTRIBUTION_UNIT_SCHEMA, type UnitKind as AttributionUnitKind } from '../../../../business/domain/code-attribution/src/service/ingest.js'
import { codeAttributionTables } from '../../../../business/domain/code-attribution/src/service/schema.js'
import { initializeCodeAttributionSchema } from '../../../../business/domain/code-attribution/src/service/schema-init.js'
import { attributionSql } from '../../../../business/domain/code-attribution/src/service/sql-client.js'
import { CodeAttributionStore } from '../../../../business/domain/code-attribution/src/service/sql.js'


async function provisionAttributionStore(dialect: 'sqlite' | 'mysql' | 'postgres', tenant: string) {
  const root = await mkdtemp(join(tmpdir(), 'attribution-store-'))
  const schema = 'attrtest_' + randomUUID().replaceAll('-', '')
  const admin = dialect === 'postgres' ? new Pool({ connectionString: testPgOptions().url, max: 1 }) : undefined
  const url = dialect === 'sqlite' ? new URL(sqliteFixtureUrl(join(root, 'attribution.sqlite')))
    : new URL((dialect === 'mysql' ? process.env.ICODE_TEST_ANALYTICS_MYSQL_URL : testPgOptions().url)!)
  if (admin) {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    url.searchParams.set('options', '-c search_path=' + schema)
  }
  const fixture = dialect === 'postgres' ? analyticsPg(url.href)
    : await portableFixture(url.href, Object.keys(codeAttributionTables(dialect === 'mysql')).reverse())
  async function dispose() {
    await fixture.close()
    if (admin) {
      try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`) } finally { await admin.end() }
    }
    await rm(root, { recursive: true, force: true })
  }
  try {
    await initializeCodeAttributionSchema(attributionSql({ database: fixture.database }))
    const store = new CodeAttributionStore({ database: fixture.database, tenant, logger: { info() {}, warn() {}, error() {} } })
    return { store, async close() { try { await store.close() } finally { await dispose() } } }
  } catch (error) {
    await dispose()
    throw error
  }
}

const UNITS: Array<[UnitKind, string]> = [
  ['session', 'session/1.0'],
  ['eventBatch', 'event-batch/1.0'],
  ['sessionArchive', 'session-archive/1.0'],
  ['sessionRollback', 'session-rollback/1.0'],
  ['workspaceState', 'workspace-state/1.0'],
  ['agentConfig', 'agent-config/2.0'],
  ['sideQuestion', 'side-question/1.0'],
]

const ATTRIBUTION_UNITS: Array<[AttributionUnitKind, string]> = [
  ['adoption', 'adoption-evidence/1.0'],
  ['repository', 'repository/1.0'],
  ['commit', 'commit/2.0'],
]

caseTest('unit schema whitelist pins exactly one version per reporting unit', {
  category: 'unit',
  reason: 'Isolated static contract check of the ingest whitelist; no runtime business flow is exercised.',
}, () => {
  checkpoint.deepEqual(Object.keys(UNIT_SCHEMA).sort(), UNITS.map(([kind]) => kind).sort())
  for (const [kind, schema] of UNITS) {
    checkpoint.equal(UNIT_SCHEMA[kind], schema)
    const inspected = inspectUnitSchema(schema, kind)
    checkpoint.equal(inspected.supported, true, `${kind} 的白名单版本必须被接受`)
    checkpoint.equal(inspected.schema, schema)
  }
  checkpoint.deepEqual(Object.keys(ATTRIBUTION_UNIT_SCHEMA).sort(), ATTRIBUTION_UNITS.map(([kind]) => kind).sort())
  for (const [kind, schema] of ATTRIBUTION_UNITS) {
    checkpoint.equal(ATTRIBUTION_UNIT_SCHEMA[kind], schema)
    const inspected = inspectAttributionUnitSchema(schema, kind)
    checkpoint.equal(inspected.supported, true, `${kind} 的白名单版本必须被接受`)
    checkpoint.equal(inspected.schema, schema)
  }
})

caseTest('an undeclared unit schema is quarantined instead of being parsed as v1', {
  category: 'unit',
  reason: 'Isolated static contract check of the ingest whitelist; no runtime business flow is exercised.',
}, () => {
  for (const value of ['session/9.9', 'session/1.1', 'event-batch/2.0', 'future/2.0']) {
    const inspected = inspectUnitSchema(value, 'session')
    checkpoint.equal(inspected.supported, false, `${value} 不得按 v1 规则解析`)
    checkpoint.equal(inspected.schema, value, '隔离登记必须保留原样声明')
  }
  checkpoint.equal(inspectUnitSchema('Session/1.0', 'session').supported, false)
  checkpoint.equal(inspectUnitSchema(' session/1.0', 'session').supported, false)
})

caseTest('a missing or non-string unit schema fails explicitly with 400', {
  category: 'unit',
  reason: 'Isolated static contract check of the ingest whitelist; no runtime business flow is exercised.',
}, () => {
  for (const value of [undefined, null, '', 1, {}, []]) {
    checkpoint.throws(() => inspectUnitSchema(value, 'session'), /must declare schema/)
  }
})

caseTest('a quarantined unit only reads the fields needed to register its state', {
  category: 'unit',
  reason: 'Isolated static contract check of the ingest whitelist; no runtime business flow is exercised.',
}, () => {
  const contentHash = 'a'.repeat(64)
  checkpoint.deepEqual(
    unsupportedUnitState('session', { sessionId: 's-1', generation: 2, contentHash, snapshot: { sha256: 'b'.repeat(64), size: 9 }, meta: { title: 'x' } }),
    { kind: 'session', sessionId: 's-1', generation: 2, contentHash },
    '会话隔离行只登记身份列，单元其余字段不进登记结果',
  )
  checkpoint.equal(unsupportedUnitState('session', { sessionId: 's-1', contentHash })?.kind, 'session')
  checkpoint.deepEqual(
    unsupportedUnitState('eventBatch', { sessionId: 's-1', batchId: 'b-1', sequence: 3, firstSequence: 4, lastSequence: 6, eventCount: 3, unparsedCount: 1 }),
    { kind: 'eventBatch', sessionId: 's-1', batchId: 'b-1', generation: 0, clientSequence: 3, firstSequence: 4, lastSequence: 6, eventCount: 3, unparsedCount: 1, gapCount: 0 },
  )
  for (const kind of ['sessionArchive', 'sessionRollback', 'workspaceState', 'agentConfig', 'sideQuestion'] as UnitKind[]) {
    checkpoint.equal(unsupportedUnitState(kind, {}), undefined, `${kind} 没有状态列，不得造登记行`)
  }
})

caseTest('a quarantined unit without its minimal envelope fails explicitly with 400', {
  category: 'unit',
  reason: 'Isolated static contract check of the ingest whitelist; no runtime business flow is exercised.',
}, () => {
  for (const input of [{}, { sessionId: 's-1' }, { sessionId: 's-1', contentHash: 'not-a-digest' }]) {
    checkpoint.throws(() => unsupportedUnitState('session', input), /sessionId|contentHash/)
  }
  checkpoint.throws(() => unsupportedUnitState('eventBatch', { sessionId: 's-1', batchId: 'b-1' }), /firstSequence/)
  checkpoint.throws(
    () => unsupportedUnitState('eventBatch', { sessionId: 's-1', batchId: 'b-1', firstSequence: 5, lastSequence: 4, eventCount: 1, unparsedCount: 0 }),
    /lastSequence/,
  )
})

const sideQuestionDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

function sideQuestionItem(overrides: Record<string, unknown> = {}, hashOverrides?: Record<string, unknown>): Record<string, unknown> {
  const createdAt = '2026-12-07T09:00:00+08:00'
  const question = '为什么这里要拆分?'
  const answer = '因为正文与 side question 没有同步规律。'
  const fields = { createdAt, question, answer, ...overrides }
  return {
    entryKey: sideQuestionDigest(`${createdAt}\u0000${question}`),
    contentHash: sideQuestionDigest(sideQuestionCanonicalFields(fields as Parameters<typeof sideQuestionCanonicalFields>[0])),
    ...fields,
    capturedAt: '2026-12-07T09:01:00.000Z',
    ...hashOverrides,
  }
}

caseTest('side_question.put accepts legacy entries without thread_id and recomputes identity/content hashes', {
  category: 'unit',
  reason: 'Static contract check of side-question ingest validation; the database upsert path is covered by deployment integration.',
}, () => {
  const legacy = checkedSideQuestionPut({ sessionId: 'session-1', items: [sideQuestionItem()] }, 'user-1')
  checkpoint.equal(legacy.entries.length, 1)
  checkpoint.equal(legacy.entries[0]!.threadId, undefined, '旧文件没有 thread_id 是合法形态')
  checkpoint.equal(legacy.entries[0]!.capturedAt, '2026-12-07T09:01:00.000Z')
  checkpoint.equal(legacy.entries[0]!.createdAt, '2026-12-07T09:00:00+08:00')

  const threaded = checkedSideQuestionPut({
    sessionId: 'session-1',
    items: [sideQuestionItem({ threadId: 'a'.repeat(32), turnNumber: 3, isMidTurn: false, lastItemId: 'b'.repeat(32) })],
  }, 'user-1')
  checkpoint.equal(threaded.entries[0]!.threadId, 'a'.repeat(32))
  checkpoint.equal(threaded.entries[0]!.turnNumber, 3)
  checkpoint.equal(threaded.entries[0]!.isMidTurn, false)
  checkpoint.equal(threaded.entries[0]!.lastItemId, 'b'.repeat(32))

  const baseKey = sideQuestionItem().entryKey as string
  const duplicate = checkedSideQuestionPut({
    sessionId: 'session-1',
    items: [sideQuestionItem(), sideQuestionItem({}, { entryKey: `${baseKey}#1` })],
  }, 'user-1')
  checkpoint.equal(duplicate.entries.length, 2)
  checkpoint.equal(duplicate.entries[1]!.entryKey, `${baseKey}#1`)
})

caseTest('side_question.put rejects tampered identity, content hash and malformed incremental fields', {
  category: 'unit',
  reason: 'Static contract check that the server does not trust client entry identity or content digests.',
}, () => {
  const valid = sideQuestionItem()
  const call = (items: Array<Record<string, unknown>>) => () => checkedSideQuestionPut({ sessionId: 'session-1', items }, 'user-1')
  checkpoint.throws(call([{ ...valid, contentHash: 'c'.repeat(64) }]), /contentHash does not match/)
  checkpoint.throws(call([{ ...valid, entryKey: 'd'.repeat(64) }]), /entryKey must be/)
  checkpoint.throws(call([{ ...valid, createdAt: '2026-12-07T09:00:00' }]), /timezone/)
  checkpoint.throws(call([{ ...valid, capturedAt: '2026-12-07T09:01:00' }]), /capturedAt must be/)
  checkpoint.throws(call([{ ...valid, threadId: 'not-a-thread' }]), /threadId/)
  checkpoint.throws(call([sideQuestionItem({ turnNumber: 1 })]), /turnNumber and isMidTurn together/)
  checkpoint.throws(call([sideQuestionItem({ lastItemId: 'x'.repeat(32) })]), /turnNumber and isMidTurn together/)
  checkpoint.throws(call([sideQuestionItem({ turnNumber: 1_000_001, isMidTurn: false })]), /turnNumber/)
  checkpoint.throws(call([sideQuestionItem({ answer: 'bad\u0000answer' })]), /NUL/)
  checkpoint.throws(call([{ ...valid, question: '' }]), /question/)
  checkpoint.throws(call([valid, valid]), /duplicated in this batch/)
})

for (const dialect of ['postgres', ...analyticsDatabases] as const) {
  caseTest(`${dialect} session ownership follows the Codex storage root across installations and protects turns and events`, {
    category: 'unit', reason: 'Exercises transactional source ownership and content receipts against an isolated analytics database.',
  }, async () => {
    const { store, close } = await provisionAnalyticsStore(dialect, randomUUID())
    try {
      const userId = 'owner', sessionId: string = randomUUID(), agentTool = 'codex'
      const source = (instanceId: string, sessionsRoot: string) => captureStorageKey({
        owner: { adapterId: 'codex', instanceId, environment: 'local' }, sessionsRoot,
        adapterName: 'Codex', canonicalToolId: agentTool, snapshotFormats: [], supportsExport: true, supportsImport: true, sessionIdFormat: 'uuid',
      })
      const cli = source('cli', '/one/sessions'), app = source('app', '/one/sessions'), copy = source('other', '/two/sessions')
      checkpoint.equal(cli, app)
      checkpoint.equal(cli, sessionsRootStorageKey(agentTool, '/one/sessions'))
      checkpoint.notEqual(cli, sessionsRootStorageKey('synthetic', '/one/sessions'))
      checkpoint.notEqual(cli, copy)
      const report = (storageKey: string, digit: string, id = sessionId) => checkedSessionPut({
        sessionId: id, agentTool, storageKey, contentHash: digit.repeat(64), snapshot: { sha256: digit.repeat(64), size: 20 },
        turns: [{ turnNumber: 1, turnId: digit }], meta: { title: digit, schemaVersion: 1, createdAt: '2026-01-01T00:00:00Z' },
      }, userId)
      const batch = (storageKey: string, digit: string, id = sessionId) => checkedEventBatchPut({
        sessionId: id, agentTool, storageKey, batchId: id + ':0:1-1', firstSequence: 1, lastSequence: 1, eventCount: 1,
        completeness: 'complete', payloadSha256: digit.repeat(64), payloadSize: 20, events: [{ sequence: 1, eventType: 'tool', eventId: digit }],
      }, userId)
      checkpoint.throws(() => report('bad', 'a'), /storageKey/)
      checkpoint.throws(() => checkedSessionVerify({ items: [{ sessionId, agentTool, storageKey: 'bad' }] }), /storageKey/)
      checkpoint.equal(await store.putSession(report(cli, 'a')), 'new')
      checkpoint.equal(await store.putSession(report(app, 'a')), 'duplicate')
      checkpoint.equal(await store.putSession(report(app, 'b')), 'new')
      checkpoint.equal(await store.putEventBatch(batch(app, 'b')), 'new')
      checkpoint.equal(await store.putSession(report(copy, 'b')), 'conflict')
      const unscoped = report(cli, 'c')
      delete unscoped.storageKey
      checkpoint.equal(await store.putSession(unscoped), 'conflict')
      const previous = { ...unscoped, sessionId: 'unbound' }
      checkpoint.equal(await store.putSession(previous), 'new')
      checkpoint.equal(await store.putSession({ ...previous, userId: 'other', storageKey: copy }), 'conflict')
      checkpoint.equal(await store.putSession({ ...previous, agentTool: 'pi', storageKey: copy }), 'conflict')
      checkpoint.equal(await store.putSession({ ...previous, storageKey: cli }), 'duplicate')
      checkpoint.equal(await store.putSession(previous), 'conflict')
      checkpoint.equal(await store.putSession(report(copy, 'd', 'unbound')), 'conflict')
      checkpoint.equal(await store.putSession(report(app, 'd', 'unbound')), 'new')
      checkpoint.equal(await store.putSession(report(copy, 'c')), 'conflict')
      checkpoint.equal(await store.putEventBatch(batch(copy, 'b')), 'conflict')
      checkpoint.equal(await store.putEventBatch(batch(copy, 'c')), 'conflict')
      const row = await store.getSession(sessionId)
      checkpoint.equal(row?.title, 'b')
      checkpoint.equal(row?.snapshot_sha256, 'b'.repeat(64))
      checkpoint.equal(row?.content_hash, 'b'.repeat(64))
      checkpoint.equal((await store.listTurns(sessionId, 10))[0].turn_id, 'b')
      checkpoint.equal((await store.listBatches(sessionId, 10, 0))[0].payload_sha256, 'b'.repeat(64))
      checkpoint.equal(await store.putSession(report(cli, 'c')), 'new', 'conflicts cannot consume the content receipt')
      checkpoint.equal(await store.putEventBatch(batch(copy, 'a', 'events-first')), 'new')
      checkpoint.equal(await store.putSession(report(cli, 'a', 'events-first')), 'conflict')
      checkpoint.equal(await store.putSession(report(copy, 'a', 'events-first')), 'new')
      const race = await Promise.all([store.putSession(report(cli, 'a', 'race')), store.putSession(report(copy, 'b', 'race'))])
      checkpoint.deepEqual([...race].sort(), ['conflict', 'new'])
      checkpoint.equal((await store.listTurns('race', 1))[0].turn_id, race[0] === 'new' ? 'a' : 'b')
    } finally { await close() }
  })

  caseTest(`${dialect} analytics ingest, cursor ordering, evidence and concurrent content quota`, {
    category: 'unit', reason: 'Exercise the real analytics migration and SQL storage contract in a dedicated test tenant.',
    timeout: 60_000,
  }, async () => {
    const tenant = randomUUID()
    const { store, close } = await provisionAnalyticsStore(dialect, tenant)
    const attributionFixture = await provisionAttributionStore(dialect, tenant)
    const attributionStore = attributionFixture.store
    try {
      const health = await store.probe()
      checkpoint.equal(health.ok, true, JSON.stringify(health))
      const attrHealth = await attributionStore.probe()
      checkpoint.equal(attrHealth.ok, true, JSON.stringify(attrHealth))
      const userId = 'user', sessionId = 'session-a', repositoryIdentity = 'org/repo'
      const from = '2025-01-01T00:00:00Z', to = '2100-01-01T00:00:00Z'
      const createdAt = '2026-01-01T10:12:13.123Z'
      const snapshot = { sha256: 'a'.repeat(64), size: 100, etag: 'v1' }
      const pending = { sha256: snapshot.sha256, sizeBytes: snapshot.size, channel: 'session', userId, uploadId: randomUUID(), leaseUntil: new Date(to) }
      await store.upsertPendingObject(pending)
      await store.upsertVerifiedObject({ ...pending, etag: snapshot.etag })
      await store.upsertPendingObject({ ...pending, sizeBytes: 22 })
      const verified = (await store.objectRegistryRows([snapshot.sha256])).get(snapshot.sha256)!
      checkpoint.equal(verified.state, 'verified')
      checkpoint.equal(verified.sizeBytes, snapshot.size)
      checkpoint.ok(verified.verifiedAt instanceof Date)
      const second = { ...pending, sha256: 'b'.repeat(64), uploadId: randomUUID() }
      await store.upsertPendingObject(second)
      checkpoint.deepEqual([...(await store.abortObjects([second.uploadId, pending.uploadId]))], [second.uploadId])
      await store.upsertPendingObject({ ...second, leaseUntil: new Date(from) })
      checkpoint.equal(await store.expirePendingObjects(), 1)
      const session = { sessionId, generation: 1, sequence: 1, contentHash: snapshot.sha256, userId,
        meta: { createdAt, title: 'first', turnCount: 1 }, turns: [{ turnNumber: 1, turnId: 't1' }], snapshot, repositoryIdentities: [repositoryIdentity] }
      await store.markSessionUnsupported(session)
      checkpoint.equal(await store.putSession(session), 'new')
      checkpoint.equal(await store.putSession(session), 'duplicate')
      const conflicting = { ...session, contentHash: 'd'.repeat(64), turns: [{ turnNumber: 2, turnId: 'foreign' }] }
      checkpoint.equal(await store.putSession({ ...session, agentTool: 'codex' }), 'conflict')
      checkpoint.equal(await store.putSession({ ...conflicting, agentTool: 'codex' }), 'conflict')
      checkpoint.equal(await store.putSession({ ...conflicting, userId: 'other' }), 'conflict')
      const [unchanged] = await store.verifySessions({ userId, sessionIds: [sessionId] })
      checkpoint.equal(unchanged.agent_tool, 'icode')
      checkpoint.equal(unchanged.content_hash, session.contentHash)
      checkpoint.equal(await store.putSession({ ...session, sessionId: 'session-b' }), 'new')
      checkpoint.equal((await store.listTurns(sessionId, 10)).length, 1)
      checkpoint.equal((await store.verifySessions({ userId: 'other', sessionIds: [sessionId] })).length, 0)
      const filter = { userIds: [userId], filters: { repositoryIdentity }, timeField: 'createdAt' as const, from, to, limit: 1 }
      const [first] = await store.listInternalSessions(filter)
      checkpoint.equal(first.external_session_id, 'session-b')
      checkpoint.deepEqual(first.repository_identities, [repositoryIdentity])
      checkpoint.deepEqual(first.created_at, new Date(createdAt))
      checkpoint.equal(first.sort_at, '2026-01-01T10:12:13.123000Z')
      const [next] = await store.listInternalSessions({ ...filter, cursorAt: String(first.sort_at), cursorId: String(first.external_session_id) })
      checkpoint.equal(next.external_session_id, sessionId)
      const withMicroseconds = await store.listInternalSessions({ ...filter, cursorAt: '2026-01-01T10:12:13.123001Z', cursorId: 'a' })
      checkpoint.equal(withMicroseconds[0].external_session_id, 'session-b', 'a one-microsecond difference must take precedence over the ID')
      const [change] = await store.scanSessionChanges(from, 1)
      const rest = await store.scanSessionChanges(String(change.observed_at), 5, String(change.external_session_id))
      checkpoint.equal(rest.length, 1)
      checkpoint.notEqual(change.external_session_id, rest[0].external_session_id)
      checkpoint.equal(change.title, 'first')
      checkpoint.equal(rest[0].title, 'first')
      await store.putAgentConfig({ sessionId, contentHash: snapshot.sha256, agentConfig: snapshot, workspaceKind: 'git', capturedAt: createdAt })
      checkpoint.equal((await store.agentConfigObservations(sessionId))[0].capturedAt, createdAt)
      const entry = { entryKey: 'c'.repeat(64), contentHash: 'd'.repeat(64), createdAt, question: 'q', answer: 'new', capturedAt: createdAt }
      await store.putSideQuestions({ sessionId, userId, entries: [entry] })
      await store.putSideQuestions({ sessionId, userId, entries: [{ ...entry, capturedAt: from, answer: 'stale' }] })
      checkpoint.equal((await store.sideQuestions(sessionId))[0].answer, 'new')
      const batch = { sessionId, userId, generation: 1, sequence: 1, batchId: 'batch-a', firstSequence: 1, lastSequence: 1, eventCount: 1,
        unparsedCount: 0, gapCount: 0, completeness: 'complete', payloadSha256: 'e'.repeat(64), payloadSize: 60,
        events: [{ sequence: 1, eventType: 'tool', occurredAt: createdAt }] }
      await store.markBatchUnsupported({ ...batch, clientSequence: 1 })
      checkpoint.equal(await store.putEventBatch(batch), 'new')
      checkpoint.equal((await store.listInternalEventRows({ sessionId, generation: 1, eventTypes: ['tool'], limit: 3 })).length, 1)
      checkpoint.equal((await store.listEventGenerations(sessionId))[0].eventCount, 1)
      const adoption = { userId, repositoryIdentity, commit: { sha: 'f'.repeat(40), treeSha: 'a'.repeat(40) }, digest: 'f'.repeat(64), observedAt: createdAt,
        items: [{ sessionId, path: 'file.ts', adoptedLines: 1, diffAddedLines: 2, adoptedRanges: [[1, 1]] }],
        totals: { matchedFiles: 1, adoptedLines: 1, unmatchedStagedFiles: 0 } }
      await attributionStore.putAdoption(adoption)
      await attributionStore.putAdoption({ ...adoption, digest: '1'.repeat(64), items: [{ ...adoption.items[0], adoptedLines: 2 }] })
      await attributionStore.putAdoption({ ...adoption, digest: '2'.repeat(64), observedAt: from })
      const [evidence] = await attributionStore.listAdoptions({ userId, sessionId, limit: 3, offset: 0 })
      checkpoint.equal(Number(evidence.adopted_lines), 2)
      checkpoint.deepEqual(evidence.adopted_ranges, [[1, 1]])
      checkpoint.deepEqual(evidence.observed_at, new Date(createdAt))
      const workspace = { sessionId, userId, repositoryIdentity, detached: false, remoteKind: 'git', stagedEntries: 0, worktreeEntries: 1,
        untrackedEntries: 0, omittedCount: 0, complete: true, body: snapshot, capturedAt: createdAt }
      await store.putWorkspaceState(workspace)
      checkpoint.equal((await store.listWorkspaceStates(sessionId))[0].complete, true)
      await store.putWorkspaceState({ ...workspace, body: { ...snapshot, sha256: second.sha256 } })
      checkpoint.equal((await store.objectRegistryRows([snapshot.sha256])).get(snapshot.sha256)?.state, 'verified', 'workspace replacement preserves other active references')
      const manifest = { schema: SESSION_ARCHIVE_SCHEMA, tenant, sessionId, generation: 1, branchId: 'branch', turn: 1, updatedAt: createdAt, rollbacks: [] } as const
      await store.putSessionArchive({ ...session, branchId: 'branch', turn: 1, codeChange: { ...snapshot, fileCount: 1 }, capturedAt: createdAt, manifest: { ...manifest, rollbacks: [] } })
      checkpoint.deepEqual(await store.sessionManifest(sessionId), manifest)
      const changed = { ...manifest, turn: 2, rollbacks: [] }
      await store.putSessionRollback({ sessionId, rollbackId: 'r1', occurredAt: createdAt, fromTurn: 2, toTurn: 1, superseded: snapshot,
        codeChange: { ...snapshot, fileCount: 1 }, manifest: changed })
      checkpoint.deepEqual(await store.sessionManifest(sessionId), changed)
      checkpoint.equal((await store.sessionBodyReferences(sessionId)).rollbacks.length, 1)
      const summary = await store.snapshot()
      checkpoint.equal(summary.objectsVerified, 1)
      checkpoint.equal(summary.archives, 1)
      checkpoint.equal((await store.stats({ from, to, userId }))[0].sessions, 2)
      const attempts = await Promise.all([1, 2].map(() => attributionStore.chargeContentQuota({ userId, bytes: 6, limit: 10 })))
      checkpoint.equal(attempts.filter(item => item.allowed).length, 1)
      checkpoint.equal(attempts.every(item => item.served === 6), true)
    } finally {
      await attributionFixture.close()
      await close()
    }
  })
}

for (const dialect of ['postgres', ...analyticsDatabases] as const) {
  caseTest(`${dialect} analytics scan never skips a session committed after its cursor`, {
    category: 'unit', reason: 'Force a scan between two real receipt commits and check a repeated or regressed database clock.',
    timeout: 30_000,
  }, async () => {
    const { store, close } = await provisionAnalyticsStore(dialect, randomUUID())
    try {
      const session = { sessionId: 'slow', userId: 'user', generation: 1, sequence: 1, contentHash: 'a'.repeat(64),
        snapshot: { sha256: 'a'.repeat(64), size: 12 }, meta: { createdAt: '2026-01-01T00:00:00Z' },
        turns: [{ turnNumber: 1 }], repositoryIdentities: [] }
      const ctx = store['ctx']
      const { sql, receipt } = ctx
      if (dialect !== 'sqlite') {
        let cursor = ''
        ctx.receipt = (channel, key, hash, commit, beforeReceipt) => receipt(channel, key, hash, tx => commit(new Proxy(tx, {
          apply(target, self, args) {
            const result = Reflect.apply(target, self, args)
            if (!args[0][0]?.includes('insert into') || !args[0][1]?.includes('turn_number')) return result
            return (async () => {
              await store.putSession({ ...session, sessionId: 'fast', turns: [] })
              const [row] = await store.scanSessionChanges('2020-01-01T00:00:00Z', 1)
              checkpoint.equal(row.external_session_id, 'fast')
              cursor = String(row.observed_at)
              return await result
            })()
          },
        })), beforeReceipt)
        await store.putSession(session)
        checkpoint.ok(cursor, 'the fast writer must commit before the slow writer publishes its session')
        ctx.receipt = receipt
        const page = await store.scanSessionChanges(cursor, 1, 'fast')
        checkpoint.deepEqual(page.map(row => row.external_session_id), ['slow'])
      } else await store.putSession(session)

      const high = '2090-01-01T00:00:00.999999Z'
      await sql`update ${sql.unsafe(sql.table('sessions'))} set observed_at = ${dialect === 'mysql' ? '2090-01-01 00:00:00.999999' : high}
        where tenant = ${ctx.tenant} and external_session_id = 'slow'`
      await store.putSession({ ...session, contentHash: 'b'.repeat(64) })
      const page = await store.scanSessionChanges(high, 1, 'slow')
      checkpoint.deepEqual(page.map(row => row.observed_at), ['2090-01-01T00:00:01.000000Z'])

      const turns = [{ turnNumber: 1 }, { turnNumber: 2 }]
      await Promise.all([
        store.putSession({ ...session, contentHash: 'c'.repeat(64), turns }),
        store.putSession({ ...session, contentHash: 'd'.repeat(64), turns: [...turns].reverse() }),
      ])
      const [current] = await store.scanSessionChanges(String(page[0].observed_at), 1, 'slow')
      checkpoint.equal(current.observed_at, '2090-01-01T00:00:01.000002Z')
    } finally { await close() }
  })
}

for (const dialect of ['postgres', ...analyticsDatabases] as const) {
  caseTest(`${dialect} data-access peer sessions.scan passes through trimmed title and omits blank or null title`, {
    category: 'unit',
    reason: 'Verifies scanSessionChanges and callDataAccessPeer sessions.scan return trimmed non-blank title and omit title when absent or whitespace-only.',
    timeout: 30_000,
  }, async () => {
    const { store, close } = await provisionAnalyticsStore(dialect, randomUUID())
    try {
      const base = {
        userId: 'user-title',
        generation: 1,
        sequence: 1,
        contentHash: 'a'.repeat(64),
        snapshot: { sha256: 'a'.repeat(64), size: 12 },
        turns: [{ turnNumber: 1 }],
        repositoryIdentities: [],
      }
      await store.putSession({ ...base, sessionId: 'sess-titled', meta: { createdAt: '2026-01-01T00:00:00Z', title: '  Scan visible title  ', totalTokens: 450 } })
      await store.putSession({ ...base, sessionId: 'sess-blank', meta: { createdAt: '2026-01-01T00:00:01Z', title: '   ', totalTokens: 0 } })
      await store.putSession({ ...base, sessionId: 'sess-untitled', meta: { createdAt: '2026-01-01T00:00:02Z' } })
      const scanned = await callDataAccessPeer(
        store,
        {} as never,
        { action: 'sessions.scan', cursor: '2020-01-01T00:00:00Z', limit: 20 },
        undefined,
        async () => { throw new Error('unexpected snapshot read') },
      ) as { changes: Array<Record<string, unknown>> }
      const titled = scanned.changes.find(item => item.external_session_id === 'sess-titled')
      const blank = scanned.changes.find(item => item.external_session_id === 'sess-blank')
      const untitled = scanned.changes.find(item => item.external_session_id === 'sess-untitled')
      checkpoint.equal(titled?.title, 'Scan visible title')
      checkpoint.equal(titled?.total_tokens, 450)
      checkpoint.equal(Object.hasOwn(blank ?? {}, 'title'), false)
      checkpoint.equal(Object.hasOwn(blank ?? {}, 'total_tokens'), false)
      checkpoint.equal(Object.hasOwn(untitled ?? {}, 'title'), false)
      checkpoint.equal(Object.hasOwn(untitled ?? {}, 'total_tokens'), false)
    } finally { await close() }
  })
}
