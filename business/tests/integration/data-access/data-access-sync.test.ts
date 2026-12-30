// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { createDataPlatformSource } from '../../../domain/data-access/src/service/data-platform-source-trusted.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { bootDataAccessHost, dataAccessTestKeys, dataAccessTestQuery, dataPlatformSchemaFor, dropDataAccessTestSchema } from '../../support/data-access/harness.js'
import { checkedSyncRunResponse } from '../../../../business/domain/data-access/src/contract.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

const waitFor = async (probe: () => Promise<number | boolean>, label: string): Promise<void> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (await probe()) return
    assert.ok(Date.now() < deadline, `condition not met in time: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const rowCount = async (schema: string, table: string): Promise<number> => {
  const rows = await dataAccessTestQuery(schema, `SELECT COUNT(*)::int AS count FROM ${table}`)
  return Number((rows[0] as { count: unknown }).count)
}

interface DataPlatformSessionSeed {
  tenant?: string
  external_session_id: string
  format_version: number
  user_id: string
  team_id: string
  team_path?: string[] | null
  model_id?: string | null
  created_at?: string
  updated_at?: string | null
  parent_external_session_id?: string | null
  snapshot_sha256?: string | null
  content_hash: string
  observed_at: string
  repository_identities: string[]
  object?: { sha256: string; channel: string; size: number }
}

const seedDataPlatformSession = async (schema: string, seed: DataPlatformSessionSeed): Promise<void> => {
  if (seed.object) {
    await dataAccessTestQuery(schema,
      'INSERT INTO objects (tenant, sha256, channel, size, location, integrity_state, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      ['default', seed.object.sha256, seed.object.channel, seed.object.size, `/objects/${seed.object.sha256}`, 'verified', seed.observed_at, null])
  }

  await dataAccessTestQuery(schema,
    `INSERT INTO sessions (tenant, external_session_id, generation, format_version, producer_version, user_id, team_id, team_path,
team_resolution, title, model_provider, model_id, created_at, updated_at, primary_cwd_digest, turn_count, message_count,
total_tokens, parent_external_session_id, snapshot_state, snapshot_sha256, content_hash, observed_at, repository_identities)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [seed.tenant ?? 'default', seed.external_session_id, 1, seed.format_version, '1', seed.user_id, seed.team_id, seed.team_path ?? [],
      'matched', `title of ${seed.external_session_id}`, 'anthropic', seed.model_id ?? null, seed.created_at ?? null, seed.updated_at ?? null,
      'cwd-digest', 3, 12, 456, seed.parent_external_session_id ?? null, 'final', seed.snapshot_sha256 ?? null, seed.content_hash,
      seed.observed_at, seed.repository_identities])
}

interface SyncSnapshot { watermark?: string; synced_at?: string; last_error?: string }

const waitForSyncError = async (harness: Awaited<ReturnType<typeof bootDataAccessHost>>, present: boolean): Promise<SyncSnapshot> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const sync = (await harness.snapshot()).sync as SyncSnapshot
    if (present === (sync?.last_error !== undefined)) return sync ?? {}
    assert.ok(Date.now() < deadline, `sync failure evidence never became ${present ? 'present' : 'cleared'}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const hex = (digit: string): string => digit.repeat(64)

caseTest('sync worker first scan: data-platform sessions become events, projection rows and external content refs', { category: 'unit', reason: 'V5 批次③主链路：拉模式扫描按水位增量映射为外部引用形 record.upsert，经事件流投影为记录行并落内容引用表；lineage/index/object 直通映射与 ⊘ 缺席语义、watermark 推进、Trace 证据一并覆盖。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
  const telemetry: TelemetryRecord[] = []
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-first-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false, undefined, record => telemetry.push(record))
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    const shaAlpha = hex('a')
    const shaBeta = hex('b')
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-alpha', format_version: 2, user_id: h.userIds.owner, team_id: 'team_dp',
      team_path: ['team_dp'], model_id: 'chrys-max', created_at: '2026-09-20T08:00:00.000Z', updated_at: '2026-09-20T09:30:00.000Z',
      snapshot_sha256: shaAlpha, content_hash: 'hash-alpha', observed_at: '2026-09-21T10:00:00.000000Z',
      repository_identities: ['github.com/org/repo-a'], object: { sha256: shaAlpha, channel: 'session-transcript', size: 1234 },
    })
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-beta', format_version: 1, user_id: h.userIds.u_li, team_id: 'team_dp2',
      team_path: ['team_hw', 'team_dp2'], model_id: null, created_at: '2026-09-21T07:00:00.000Z',
      parent_external_session_id: 'ext-alpha', snapshot_sha256: shaBeta, content_hash: 'hash-beta',
      observed_at: '2026-09-21T11:00:00.000000Z', repository_identities: ['github.com/org/repo-b'],
    })

    await waitFor(async () => (await rowCount(schema, 'data_access_events')) >= 2, 'both sessions must be appended as events')
    assert.equal(await rowCount(schema, 'data_access_events'), 2, 'the first scan must append exactly one event per session')
    const events = await dataAccessTestQuery(schema, 'SELECT seq, type, product, record_key FROM data_access_events ORDER BY seq')
    assert.deepEqual(events.map(row => row.type), ['record.upsert', 'record.upsert'])
    assert.deepEqual(events.map(row => row.product), ['agent-session', 'agent-session'])
    assert.deepEqual(events.map(row => row.record_key), ['sess_dp_ext-alpha', 'sess_dp_ext-beta'])

    await waitFor(async () => (await rowCount(schema, 'data_access_records')) >= 2, 'both projection rows must appear')
    const alpha = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_dp_ext-alpha' })
    assert.equal(alpha.status, 200)
    const alphaBody = alpha.body as unknown as {
      started_at: string; ended_at?: string; user_id: string; team_id: string; team_path: string[]; snapshot_id: string
      checkpoint_reason: string; lineage?: { parent_session_id: string }; repository_identities: string[]
      index: { model: string }; object: { ref: string; sha256: string; bytes: number; format_version: number }
      total_tokens?: number
    }
    assert.equal(alphaBody.started_at, '2026-09-20T08:00:00.000Z')
    assert.ok(!('ended_at' in alphaBody), 'ended_at must stay absent: upstream updated_at is not a session end')
    assert.equal(alphaBody.user_id, h.userIds.owner)
    assert.equal(alphaBody.team_id, 'team_dp')
    assert.deepEqual(alphaBody.team_path, ['team_dp'])
    assert.equal(alphaBody.snapshot_id, shaAlpha)
    assert.equal(alphaBody.checkpoint_reason, 'upstream_ingest')
    assert.deepEqual(alphaBody.repository_identities, ['github.com/org/repo-a'])
    assert.equal(alphaBody.index.model, 'chrys-max')
    assert.equal(alphaBody.total_tokens, 456)
    assert.deepEqual(alphaBody.object, { ref: `obj_${shaAlpha.slice(0, 16)}`, sha256: shaAlpha, bytes: 1234, format_version: 2 })
    const beta = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_dp_ext-beta' })
    assert.equal(beta.status, 200)
    const betaBody = beta.body as unknown as typeof alphaBody
    assert.equal(betaBody.object.bytes, 0)
    assert.equal(betaBody.lineage?.parent_session_id, 'sess_dp_ext-alpha')

    const refs = await dataAccessTestQuery(schema,
      'SELECT product, record_key, sha256, producer, channel, bytes::int AS bytes, seq::int AS seq FROM data_access_content_refs ORDER BY record_key')
    assert.equal(refs.length, 2)
    assert.deepEqual(refs[0], {
      product: 'agent-session', record_key: 'sess_dp_ext-alpha', sha256: shaAlpha,
      producer: 'data-platform', channel: 'session-transcript', bytes: 1234, seq: 1,
    })
    assert.deepEqual(refs[1], {
      product: 'agent-session', record_key: 'sess_dp_ext-beta', sha256: shaBeta,
      producer: 'data-platform', channel: 'session', bytes: 0, seq: 2,
    })

    const sync = (await h.snapshot()).sync as SyncSnapshot
    assert.equal(sync.watermark, '2026-09-21T11:00:00.000000Z')
    assert.ok(typeof sync.synced_at === 'string' && Number.isFinite(Date.parse(sync.synced_at)), 'a completed cycle must stamp synced_at')
    assert.equal(sync.last_error, undefined)

    await waitFor(async () => telemetry.some(record => record.kind === 'span' && record.name === 'data-access.sync.scan')
      && telemetry.some(record => record.name === 'operation.completed' && record.attributes?.name === 'data-access.sync.scan'),
    'the sync scan must deliver a span with a successful operation terminal')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('sync worker idle cycle: no upstream change appends nothing and keeps the watermark', { category: 'unit', reason: '空转轮必须零副作用：不追加事件、不推进 watermark（synced_at 刷新除外），证明增量语义按水位成立。observed_at 带微秒尾数（.123456）兼作回归：水位若经毫秒精度序列化会丢尾数，边界行将永远大于水位被每轮重复摄入。' }, async () => {
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-idle-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-idle', format_version: 1, user_id: 'u_dp', team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-20T08:00:00.000Z', snapshot_sha256: hex('c'), content_hash: 'hash-idle',
      observed_at: '2026-09-21T10:00:00.123456Z', repository_identities: ['github.com/org/repo-a'],
    })
    await waitFor(async () => rowCount(schema, 'data_access_events'), 'the first scan must pick up the seeded session')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await rowCount(schema, 'data_access_events'), 1, 'an idle upstream must not append events')
    const sync = (await h.snapshot()).sync as SyncSnapshot
    assert.equal(sync.watermark, '2026-09-21T10:00:00.123456Z', 'an idle cycle must keep the watermark at full microsecond precision')
    assert.equal(sync.last_error, undefined, 'an idle cycle must not record a failure')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('sync worker generation update: re-observed session re-appends and the projection advances', { category: 'unit', reason: '同一 external_session_id 重新 observed（generation 更新）→ 重新 append（投影 upsert 幂等，无指纹去重）：新事件、投影行 seq 前进、content_refs seq 沿用新事件、watermark 推进。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-update-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)
    const sha = hex('d')
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-gen', format_version: 2, user_id: 'u_dp', team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-20T08:00:00.000Z', snapshot_sha256: sha, content_hash: 'hash-gen',
      observed_at: '2026-09-21T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
      object: { sha256: sha, channel: 'session-transcript', size: 42 },
    })
    await waitFor(async () => rowCount(schema, 'data_access_events'), 'first observation must be appended')
    await dataAccessTestQuery(dp, 'UPDATE sessions SET observed_at = $1, title = $2, generation = $3 WHERE external_session_id = $4',
      ['2026-09-21T12:00:00.000000Z', 'updated title', 2, 'ext-gen'])
    await waitFor(async () => (await rowCount(schema, 'data_access_events')) >= 2, 'the re-observed session must be re-appended')
    assert.equal(await rowCount(schema, 'data_access_events'), 2, 're-observation must append a second event')
    await waitFor(async () => {
      const rows = await dataAccessTestQuery(schema, 'SELECT seq FROM data_access_records WHERE record_key = $1', ['sess_dp_ext-gen'])
      return rows.length === 1 && Number(rows[0].seq) === 2
    }, 'the projection row must advance to the new event seq')
    const refs = await dataAccessTestQuery(schema, 'SELECT seq::int AS seq, bytes::int AS bytes FROM data_access_content_refs WHERE record_key = $1', ['sess_dp_ext-gen'])
    assert.deepEqual(refs, [{ seq: 2, bytes: 42 }], 'the content ref must follow the new event seq')
    const sync = (await h.snapshot()).sync as SyncSnapshot
    assert.equal(sync.watermark, '2026-09-21T12:00:00.000000Z')
    assert.equal(sync.last_error, undefined)
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('sync worker failure is explicit and self-heals: dropped upstream tables surface last_error, recovery resumes', { category: 'unit', reason: '失败显式化合同：对方表被删 → sync_state.last_error 落账（health 变红的证据以管理投影为准）、水位保留；重建表后下一周期自动恢复续扫并清账。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-failure-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-base', format_version: 1, user_id: 'u_dp', team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-20T08:00:00.000Z', snapshot_sha256: hex('e'), content_hash: 'hash-base',
      observed_at: '2026-09-21T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    await waitFor(async () => rowCount(schema, 'data_access_events'), 'the healthy baseline scan must succeed')

    await dataAccessTestQuery(dp, 'DROP TABLE sessions')
    const failed = await waitForSyncError(h, true)
    assert.ok(failed.last_error, 'the scan failure must be visible in the management snapshot')
    assert.equal(failed.watermark, '2026-09-21T10:00:00.000000Z', 'a failed cycle must keep the previous watermark')

    await dataAccessTestQuery(dp, `CREATE TABLE sessions (
  tenant TEXT, external_session_id TEXT, generation BIGINT, format_version BIGINT, producer_version BIGINT,
  user_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path TEXT[], team_resolution TEXT, title TEXT,
  model_provider TEXT, model_id TEXT, created_at TEXT, updated_at TEXT, primary_cwd_digest TEXT,
  turn_count BIGINT NOT NULL, message_count BIGINT NOT NULL, total_tokens BIGINT NOT NULL,
  parent_external_session_id TEXT, snapshot_state TEXT NOT NULL, snapshot_sha256 TEXT, content_hash TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL, repository_identities TEXT[] NOT NULL)`)
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-after', format_version: 1, user_id: 'u_dp', team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-21T13:00:00.000Z', snapshot_sha256: hex('f'), content_hash: 'hash-after',
      observed_at: '2026-09-22T12:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    await waitFor(async () => (await rowCount(schema, 'data_access_events')) >= 2, 'recovery must resume ingesting after the upstream is rebuilt')
    assert.equal(await rowCount(schema, 'data_access_events'), 2, 'only the newly observed session must be ingested after recovery')
    const healed = await waitForSyncError(h, false)
    assert.equal(healed.last_error, undefined, 'a recovered cycle must clear last_error')
    assert.equal(healed.watermark, '2026-09-22T12:00:00.000000Z', 'the watermark must advance past the retained value')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('manual sync.run scans immediately, surfaces new upstream sessions in items.query and reports failures explicitly', { category: 'unit', reason: '手动触发同步合同（sync.run）：轮询间隔拉长到 10 分钟使定时器在用例期间不触发——上游注入新会话后经 server call({action:"sync.run"}) 立即扫描并在 items.query 可见，成功应答恒为 {action,ok:true}（健康即 lastError 缺席）；上游失败应答 ok=false 且 lastError 带原始扫描错误（显式失败优于静默），上游恢复后再次触发 ok=true 并清管理投影 last_error。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '600000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-run-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)

    await waitFor(async () => ((await h.snapshot()).sync as SyncSnapshot).synced_at !== undefined, 'the boot scan must complete before seeding')

    const idle = await h.query({ action: 'sync.run' })
    assert.equal(idle.status, 200)
    assert.deepEqual(idle.body, { action: 'sync.run', ok: true })

    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-manual', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-20T08:00:00.000Z', snapshot_sha256: hex('7'), content_hash: 'hash-manual',
      observed_at: '2026-09-21T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    const run = await h.query({ action: 'sync.run' })
    assert.equal(run.status, 200)
    assert.deepEqual(run.body, { action: 'sync.run', ok: true })
    assert.equal(await rowCount(schema, 'data_access_events'), 1, 'the manual trigger must append exactly the new session as one event')
    await waitFor(async () => (await rowCount(schema, 'data_access_records')) >= 1, 'the projection must apply the manually synced event')
    const listed = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.equal(listed.status, 200)
    assert.deepEqual((listed.body as unknown as { items: Array<{ session_id: string }> }).items.map(item => item.session_id),
      ['sess_dp_ext-manual'], 'the manually synced session must be visible through items.query')

    await dataAccessTestQuery(dp, 'DROP TABLE sessions')
    const failed = await h.query({ action: 'sync.run' })
    assert.equal(failed.status, 200)
    const failedBody = failed.body as unknown as { action: string; ok: boolean; lastError?: string }
    assert.equal(failedBody.action, 'sync.run')
    assert.equal(failedBody.ok, false)
    assert.match(failedBody.lastError ?? '', /sessions\.scan failed/, 'the response must carry the original scan error verbatim')
    assert.equal(((await h.snapshot()).sync as SyncSnapshot).last_error, failedBody.lastError, 'the management snapshot must show the same failure evidence')

    await dataAccessTestQuery(dp, `CREATE TABLE sessions (
  tenant TEXT, external_session_id TEXT, generation BIGINT, format_version BIGINT, producer_version BIGINT,
  user_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path TEXT[], team_resolution TEXT, title TEXT,
  model_provider TEXT, model_id TEXT, created_at TEXT, updated_at TEXT, primary_cwd_digest TEXT,
  turn_count BIGINT NOT NULL, message_count BIGINT NOT NULL, total_tokens BIGINT NOT NULL,
  parent_external_session_id TEXT, snapshot_state TEXT NOT NULL, snapshot_sha256 TEXT, content_hash TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL, repository_identities TEXT[] NOT NULL)`)
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-after', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-21T13:00:00.000Z', snapshot_sha256: hex('8'), content_hash: 'hash-after',
      observed_at: '2026-09-22T12:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    const healed = await h.query({ action: 'sync.run' })
    assert.equal(healed.status, 200)
    assert.deepEqual(healed.body, { action: 'sync.run', ok: true }, 'a recovered manual cycle must answer ok without lastError')
    const healedSync = (await h.snapshot()).sync as SyncSnapshot
    assert.equal(healedSync.last_error, undefined, 'a recovered manual cycle must clear last_error in the management snapshot')
    assert.equal(healedSync.watermark, '2026-09-22T12:00:00.000000Z')
    await waitFor(async () => (await rowCount(schema, 'data_access_records')) >= 2, 'the recovered session must reach the projection')
    const recovered = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.deepEqual((recovered.body as unknown as { items: Array<{ session_id: string }> }).items.map(item => item.session_id).sort(),
      ['sess_dp_ext-after', 'sess_dp_ext-manual'], 'both manually synced sessions must be listed after recovery')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('data-access-server boots zero-config on the default trusted-entry chain and refuses only explicit invalid values', { category: 'unit', reason: '零配置缺省链合同：两个 DP 专属 env 完全未配置时插件照常启动，同步 Worker 以缺省链（回环自连 127.0.0.1:ICODE_BUSINESS_PORT + 全局服务凭据 ICODE_BUSINESS_CALL_TOKEN）真实摄取；只有显式设置了非 http(s) URL、缺省链端口不可用或两个凭据来源都拿不到值才拒绝启动，报错不含凭据值。' }, async () => {
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-zerocfg-'))
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    cleanupSchema = h.schema
    const dp = dataPlatformSchemaFor(h.schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    await h.app.close()
    assert.equal(process.env.ICODE_DATA_ACCESS_DP_SERVER_URL, undefined, 'the zero-config path must not rely on the DP server URL override')
    assert.equal(process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN, undefined, 'the zero-config path must not rely on the DP call token override')
    assert.ok(process.env.ICODE_BUSINESS_CALL_TOKEN, 'the harness must register the global service credential')
    const restarted = await createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions(), port: 0 })
    try {
      await seedDataPlatformSession(dp, {
        external_session_id: 'ext-zero-config', format_version: 1, user_id: 'u_dp', team_id: 'team_dp', team_path: ['team_dp'],
        created_at: '2026-09-20T08:00:00.000Z', snapshot_sha256: hex('1'), content_hash: 'hash-zero-config',
        observed_at: '2026-09-21T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
      })
      await waitFor(async () => (await rowCount(h.schema, 'data_access_events')) >= 1, 'the default chain must reach the trusted entry and ingest without any DP-specific configuration')
    } finally {
      await restarted.close()
    }
    process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = 'redis://127.0.0.1:6379/0'
    await assert.rejects(
      createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }),
      /must use http/, 'an explicitly invalid DP server URL must refuse startup')
    delete process.env.ICODE_DATA_ACCESS_DP_SERVER_URL
    const savedPort = process.env.ICODE_BUSINESS_PORT
    process.env.ICODE_BUSINESS_PORT = 'not-a-port'
    try {
      await assert.rejects(
        createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }),
        /ICODE_BUSINESS_PORT/, 'an unusable default-chain port must refuse startup naming the port source')
    } finally {
      process.env.ICODE_BUSINESS_PORT = savedPort
    }
    const savedCallToken = process.env.ICODE_BUSINESS_CALL_TOKEN
    assert.ok(savedCallToken, 'the global service credential must be present before the both-sources-missing refusal')
    delete process.env.ICODE_BUSINESS_CALL_TOKEN
    try {
      await assert.rejects((async () => {
        try {
          await createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          assert.ok(!message.includes(savedCallToken), 'the refusal must not leak the service credential')
          throw error
        }
      })(), /ICODE_DATA_ACCESS_DP_CALL_TOKEN/, 'a trusted credential missing from both sources must refuse startup')
    } finally {
      process.env.ICODE_BUSINESS_CALL_TOKEN = savedCallToken
    }
  } finally {
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-access-server refuses startup on an invalid sync interval with the original configuration error', { category: 'unit', reason: '同步 Worker 拒启路径（非法 ICODE_DATA_ACCESS_SYNC_INTERVAL_MS）必须原样抛出配置错误。PG 迁移②b 起 DP 源无自持连接（经受信入口调用），拒启路径没有需要兜底销毁的资源（dp-sync-init-dispose 例外随直连退役一并移除）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-refusal-'))
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    cleanupSchema = h.schema
    await h.app.close()
    process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = 'not-a-number'
    await assert.rejects(
      createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }),
      /ICODE_DATA_ACCESS_SYNC_INTERVAL_MS must be a positive integer/, 'an invalid sync interval must surface the original config error')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a non-JSON trusted-entry response fails the scan explicitly with the upstream status', { category: 'unit', reason: 'fallback-reviewed: dp-source-response-json 的回归面：受信入口背后可能存在返回非 JSON 体的中间层（网关 502 HTML、200 响应体损坏）——适配器绝不把不可解析体静默当空扫描：非 OK 以上游 status 显式失败，OK 体不可解析按响应形状合同报 malformed。' }, async () => {
  const savedUrl = process.env.ICODE_DATA_ACCESS_DP_SERVER_URL
  const savedToken = process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN
  let calls = 0
  const stub = createServer((_request, response) => {
    calls += 1
    if (calls === 1) {
      response.writeHead(502, { 'content-type': 'text/html' })
      response.end('<html>gateway exploded</html>')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('definitely not json')
  })
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', () => resolve()))
  try {
    process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/components/data-platform-server/call`
    process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = 'stub-secret'
    const source = createDataPlatformSource()
    await assert.rejects(source.scanSince('1970-01-01T00:00:00Z'),
      /data-platform sessions\.scan failed: status 502/, 'an unparseable error body must surface the upstream status instead of scanning silently')
    await assert.rejects(source.scanSince('1970-01-01T00:00:00Z'),
      /data-platform response is malformed: sessions\.scan response is not an object/, 'an unparseable success body must fail the response shape contract')
    assert.equal(calls, 2, 'both probes must have reached the stub trusted entry')
  } finally {
    if (savedUrl === undefined) delete process.env.ICODE_DATA_ACCESS_DP_SERVER_URL
    else process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = savedUrl
    if (savedToken === undefined) delete process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN
    else process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = savedToken
    await new Promise<void>(resolve => stub.close(() => resolve()))
  }
})

caseTest('sync.run response checker enforces the explicit failure contract', { category: 'unit', reason: '客户端分发器按本合同放行 sync.run 应答：成功不得夹带 lastError，失败必须携带非空 lastError（不静默），异动作应答拒绝——缺此守卫时分发器兜底误报 invalid data-access result。' }, () => {
  assert.deepEqual(checkedSyncRunResponse({ action: 'sync.run', ok: true }), { action: 'sync.run', ok: true })
  assert.deepEqual(checkedSyncRunResponse({ action: 'sync.run', ok: false, lastError: 'sessions.scan failed' }), { action: 'sync.run', ok: false, lastError: 'sessions.scan failed' })
  assert.throws(() => checkedSyncRunResponse({ action: 'sync.run', ok: false }), /invalid data-access result/, '失败缺 lastError 必拒')
  assert.throws(() => checkedSyncRunResponse({ action: 'sync.run', ok: true, lastError: 'stale' }), /invalid data-access result/, '成功带 lastError 必拒')
  assert.throws(() => checkedSyncRunResponse({ action: 'items.get' }), /invalid data-access result/, '异动作必拒')
  assert.throws(() => checkedSyncRunResponse(null), /invalid data-access result/)
})

caseTest('manual sync.run skips unmappable upstream rows with explicit accounting instead of stalling', { category: 'unit', reason: '产品决策（2026-10-12 用户授权）：单条上游行缺必填字段（teams-test 实测缺 created_at 的毒行卡死全部摄取）不再停摆同步——确定性映射失败跳过并显式记账：应答 ok=false 且 lastError 携带摄取/跳过计数与字段级原因（脱敏，不含行标识），管理投影 last_error 同证据，好行照常摄取、水位照常推进；干净轮次自动清账。存储/网络类失败仍整批重试，不做静默兜底。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '600000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-skip-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)
    await waitFor(async () => ((await h.snapshot()).sync as SyncSnapshot).synced_at !== undefined, 'the boot scan must complete before seeding')

    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-poison', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      snapshot_sha256: hex('9'), content_hash: 'hash-poison',
      observed_at: '2026-09-23T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-good', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-24T08:00:00.000Z', snapshot_sha256: hex('a'), content_hash: 'hash-good',
      observed_at: '2026-09-24T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    const run = await h.query({ action: 'sync.run' })
    assert.equal(run.status, 200)
    const body = run.body as unknown as { action: string; ok: boolean; lastError?: string }
    assert.equal(body.action, 'sync.run')
    assert.equal(body.ok, false, 'a scan that skipped rows must answer ok=false (explicit, not silent)')
    assert.match(body.lastError ?? '', /成功摄取 1 条，跳过 1 条/, 'the response must carry ingest/skip counts')
    assert.ok(!/ext-poison/.test(body.lastError ?? ''), 'the response must NOT carry row identifiers (sync_notice reaches any authenticated user)')
    assert.match(body.lastError ?? '', /created_at/, 'the response must carry the field-level mapping reason')
    assert.match(body.lastError ?? '', /created_at/, 'the response must carry the mapping failure reason')
    assert.equal(((await h.snapshot()).sync as SyncSnapshot).last_error, body.lastError, 'the management snapshot must show the same skip evidence')
    const catalog = await h.query({ action: 'products.list' })
    assert.match((catalog.body as unknown as { sync_notice?: string }).sync_notice ?? '', /跳过 1 条/, 'the catalog must surface the skip notice while unresolved')

    assert.equal(await rowCount(schema, 'data_access_events'), 1, 'only the mappable row becomes an event')
    await waitFor(async () => (await rowCount(schema, 'data_access_records')) >= 1, 'the good session must reach the projection')
    assert.equal(((await h.snapshot()).sync as SyncSnapshot).watermark, '2026-09-24T10:00:00.000000Z', 'the watermark must advance past the skipped row')
    const listed = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.deepEqual((listed.body as unknown as { items: Array<{ session_id: string }> }).items.map(item => item.session_id),
      ['sess_dp_ext-good'], 'the good session must be listed; the skipped one must not be fabricated')

    const clean = await h.query({ action: 'sync.run' })
    assert.deepEqual(clean.body, { action: 'sync.run', ok: true }, 'a clean cycle must clear the skip notice')
    assert.equal(((await h.snapshot()).sync as SyncSnapshot).last_error, undefined, 'a clean cycle must clear last_error in the management snapshot')
    const cleanCatalog = await h.query({ action: 'products.list' })
    assert.equal((cleanCatalog.body as unknown as { sync_notice?: string }).sync_notice, undefined, 'a clean cycle must clear the catalog notice')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('value-shape-invalid upstream rows are skipped with accounting instead of stalling the scan', { category: 'unit', reason: 'P1 回归（行级校验归一）：值形状非法（format_version=0、repository_identities 含空串、snapshot_bytes 为负）与字段缺失同走「跳过＋显式记账」——信封级失败（行非对象/observed_at 不可解析/nextCursor 缺失）仍停摆报警，两类失败不再行为相反。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '600000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sync-shape-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    const schema = h.schema
    cleanupSchema = schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp)
    await waitFor(async () => ((await h.snapshot()).sync as SyncSnapshot).synced_at !== undefined, 'the boot scan must complete before seeding')

    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-shape-fmt', format_version: 0, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-28T08:00:00.000Z', snapshot_sha256: hex('4'), content_hash: 'hash-fmt',
      observed_at: '2026-09-28T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-shape-repo', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-09-29T08:00:00.000Z', snapshot_sha256: hex('5'), content_hash: 'hash-repo',
      observed_at: '2026-09-29T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a', ''],
    })
    await seedDataPlatformSession(dp, {
      external_session_id: 'ext-good-shape', format_version: 1, user_id: h.userIds.owner, team_id: 'team_dp', team_path: ['team_dp'],
      created_at: '2026-10-01T08:00:00.000Z', snapshot_sha256: hex('8'), content_hash: 'hash-good-shape',
      observed_at: '2026-10-01T10:00:00.000000Z', repository_identities: ['github.com/org/repo-a'],
    })
    const run = await h.query({ action: 'sync.run' })
    assert.equal(run.status, 200)
    const body = run.body as unknown as { ok: boolean; lastError?: string }
    assert.equal(body.ok, false, 'value-shape-invalid rows must be accounted explicitly, not stall silently')
    assert.match(body.lastError ?? '', /成功摄取 1 条，跳过 2 条/, 'good rows must ingest; both shape-invalid rows must be skipped with counts')
    assert.match(body.lastError ?? '', /format_version/, 'the first skipped sample must carry the mapping failure reason')
    assert.equal(await rowCount(schema, 'data_access_events'), 1, 'only the mappable row becomes an event despite two invalid rows')
    assert.equal(((await h.snapshot()).sync as SyncSnapshot).watermark, '2026-10-01T10:00:00.000000Z', 'the watermark must advance past the skipped rows')
    const clean = await h.query({ action: 'sync.run' })
    assert.deepEqual(clean.body, { action: 'sync.run', ok: true }, 'a clean cycle must clear the skip accounting')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('local trusted entry waits for restore once and never replays a business request', {
  category: 'unit', reason: 'Only the local restoring signal may postpone the initial read.',
}, async () => {
  const keys = ['ICODE_DATA_ACCESS_DP_SERVER_URL', 'ICODE_DATA_ACCESS_DP_CALL_TOKEN', 'ICODE_BUSINESS_PORT']
  const saved = new Map(keys.map(key => [key, process.env[key]]))
  const calls: string[] = []
  const stub = createServer((request, response) => {
    calls.push(request.method!)
    const probe = request.url === '/health' && !request.headers.authorization
    const restoring = calls.length === 1
    response.writeHead(restoring ? 503 : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(probe ? restoring ? { error: 'Service is restoring' } : { ok: true } : { changes: [] }))
  })
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve))
  try {
    delete process.env.ICODE_DATA_ACCESS_DP_SERVER_URL
    process.env.ICODE_BUSINESS_PORT = String((stub.address() as AddressInfo).port)
    process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = 'stub-secret'
    const source = createDataPlatformSource()
    for (let i = 0; i < 2; i++) await source.scanSince('1970-01-01T00:00:00Z')
    assert.deepEqual(calls, ['GET', 'GET', 'POST', 'POST'])
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    stub.close()
  }
})
