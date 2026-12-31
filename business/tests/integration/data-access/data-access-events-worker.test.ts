// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { bootDataAccessHost, dataAccessObjectsRoot, dataPlatformSchemaFor, dataAccessTestQuery, dropDataAccessTestSchema, fixtureObjectBytes, seedProxyObject, upsertEvent, waitForProjection, withHarnessUsers } from '../../support/data-access/harness.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

caseTest('projection worker disabled: seeded events stay held, queries hold on the stale projection until re-enabled', { category: 'unit', reason: 'Pins ICODE_DATA_ACCESS_PROJECTION_ENABLED=false semantics: seeded events stay queued in the stream, no projection scan span, queries stay on the old projection, and a re-enabled restart catches up.' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_ENABLED = 'false'
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  const telemetry: TelemetryRecord[] = []
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-disabled-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    let h = await bootDataAccessHost(assert, root, false, undefined, record => telemetry.push(record))
    app = h.app
    schema = h.schema
    const [seededSeq] = await h.seed(withHarnessUsers(h.userIds, [upsertEvent('sess_hold1')]))
    assert.equal(typeof seededSeq, 'number')
    await new Promise(resolve => setTimeout(resolve, 300))
    const held = (await h.snapshot()).projection as { applied_seq: number; records: number }
    assert.equal(held.applied_seq, 0, 'disabled worker must not advance the watermark')
    assert.equal(held.records, 0, 'disabled worker must not project rows')
    assert.equal((await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_hold1' })).status, 404, 'queries stay on the stale projection')
    assert.ok(!telemetry.some(record => record.name === 'data-access.projection.apply'), 'disabled worker must not emit scan spans')
    const token = h.token
    await h.app.close()

    delete process.env.ICODE_DATA_ACCESS_PROJECTION_ENABLED
    h = await bootDataAccessHost(assert, root, true, token)
    app = h.app
    await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_hold1' })).status === 200 ? 1 : 0, 1, 're-enabled worker must catch up')
    assert.equal(((await h.snapshot()).projection as { applied_seq: number }).applied_seq, 1)
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_ENABLED
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('projection worker applies more than one batch per cycle', { category: 'unit', reason: 'Covers the worker drain loop beyond a single PROJECTION_BATCH_SIZE batch: >500 events all reach the projection and keep paging consistent.' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  const total = 505
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-multibatch-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    for (let index = 0; index < total; index += 1) await h.seed(withHarnessUsers(h.userIds, [upsertEvent(`sess_bulk_${index}`)]))
    await waitForProjection(async () => ((await h.snapshot()).projection as { records: number }).records, total, 'all batches must reach the projection')
    assert.equal(((await h.snapshot()).projection as { applied_seq: number }).applied_seq, total, 'watermark must drain the whole stream')
    const page = await h.query({ action: 'items.query', product: 'agent-session', limit: 500 })
    const pageBody = page.body as unknown as { items: unknown[]; next_page_cursor?: string }
    assert.equal(pageBody.items.length, 500)
    assert.ok(pageBody.next_page_cursor, 'rows beyond the first page must stay reachable')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('projection row shape drift fails queries loudly instead of reading silently', { category: 'unit', reason: 'Pins the RECORD_ROW_SHAPE guard: an externally drifted column type must surface as an explicit query failure, and reverting restores reads.' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-drift-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    await h.seed(withHarnessUsers(h.userIds, [upsertEvent('sess_drift')]))
    await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_drift' })).status === 200 ? 1 : 0, 1, 'drift fixture must reach the projection')

    await dataAccessTestQuery(h.schema, 'ALTER TABLE data_access_records ALTER COLUMN object_bytes TYPE text USING object_bytes::text')
    const drifted = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.equal(drifted.status, 500, 'drifted rows must fail loudly')
    assert.match(String(drifted.body.error), /drifted from RECORD_ROW_SHAPE.*object_bytes/)

    await dataAccessTestQuery(h.schema, 'ALTER TABLE data_access_records ALTER COLUMN object_bytes TYPE bigint USING object_bytes::bigint')
    assert.equal((await h.query({ action: 'items.query', product: 'agent-session' })).status, 200, 'reverting the drift restores reads')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

type Harness = Awaited<ReturnType<typeof bootDataAccessHost>>
const waitForEnrichmentError = async (harness: Harness, present: boolean): Promise<string | undefined> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const response = await fetch(`${harness.app.url}/components/data-access-server/snapshot`, {
      headers: { authorization: 'Bearer management-secret' },
    })
    const error = response.status === 200
      ? ((await response.json() as { enrichment?: { last_error?: string } }).enrichment)?.last_error
      : undefined
    if (present === (error !== undefined)) return error
    if (Date.now() >= deadline) throw new Error(`enrichment failure evidence never became ${present ? 'present' : 'cleared'}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

caseTest('enrichment recovers after missing object bytes arrive', {
  category: 'unit', reason: 'A failed read keeps the row pending until the registered bytes become available.',
}, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-enrich-recover-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')

    const brokenBytes = fixtureObjectBytes('sess_acct_b')
    const brokenSha = sha256(brokenBytes)
    const brokenLocation = `session/${brokenSha.slice(0, 2)}/${brokenSha}`
    await dataAccessTestQuery(dp,
      'INSERT INTO objects (tenant, sha256, channel, size, location, integrity_state, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      ['default', brokenSha, 'session', brokenBytes.length, brokenLocation, 'verified', '2026-09-21T10:00:00.000Z', null])
    await h.seed(withHarnessUsers(h.userIds, [upsertEvent('sess_acct_b')]))
    await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_acct_b' })).status === 200 ? 1 : 0, 1,
      'the pending record must reach the projection')
    const accounted = await waitForEnrichmentError(h, true)
    assert.match(accounted ?? '', /could not be read from storage/, 'the accounted error must name the original registry read failure')
    const degraded = (await h.snapshot()).enrichment as { pending: number }
    assert.equal(degraded.pending, 1, 'the unreadable record must stay pending while its object bytes are missing')

    await mkdir(join(dataAccessObjectsRoot(root), dirname(brokenLocation)), { recursive: true })
    await writeFile(join(dataAccessObjectsRoot(root), brokenLocation), brokenBytes)
    await waitForProjection(async () => {
      const got = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_acct_b' })
      return got.status === 200 && 'message_stats' in got.body ? 1 : 0
    }, 1, 'the pending record must be enriched once its object bytes arrive')
    await waitForEnrichmentError(h, false)
    const recovered = (await h.snapshot()).enrichment as { pending: number; failed: number; last_error?: string }
    assert.equal(recovered.pending, 0)
    assert.equal(recovered.failed, 0)
    assert.equal(recovered.last_error, undefined, 'a clean round must clear the read error')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('enrichment isolates a registry-verified but unreadable row per-row instead of blocking the queue head', { category: 'unit', reason: 'PR #506 review P1（队首阻塞）：「登记 verified 但字节不可读」（票据签发成功、GET 非 200 → readObject 抛错）旧行为整批中止，最老优先批选下该行永远排在批首、后续 pending 行永久无法富化。逐行 deferred 后：问题行留 pending 下轮重试（进 deferred 计数与 lastError），同批正常行照样富化，进程不崩。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-enrich-isolation-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')

    const goneBytes = fixtureObjectBytes('sess_iso_gone')
    const goneSha = sha256(goneBytes)
    await dataAccessTestQuery(dp,
      'INSERT INTO objects (tenant, sha256, channel, size, location, integrity_state, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      ['default', goneSha, 'session', goneBytes.length, `session/${goneSha.slice(0, 2)}/${goneSha}`, 'verified', '2026-09-21T10:00:00.000Z', null])
    const okBytes = fixtureObjectBytes('sess_iso_ok')
    const okSha = sha256(okBytes)
    await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: okSha, bytes: okBytes, channel: 'session', location: `session/${okSha.slice(0, 2)}/${okSha}` })
    await h.seed(withHarnessUsers(h.userIds, [
      upsertEvent('sess_iso_gone', { started_at: '2026-08-01T08:00:00.000Z' }),
      upsertEvent('sess_iso_ok'),
    ]))

    await waitForProjection(async () => {
      const got = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_iso_ok' })
      return got.status === 200 && 'message_stats' in got.body ? 1 : 0
    }, 1, 'the healthy row behind the unreadable queue head must still be enriched')

    const gone = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_iso_gone' })
    assert.equal(gone.status, 200)
    assert.ok(!('message_stats' in gone.body) && !('message_stats_error' in gone.body), 'the unreadable row must stay pending')
    const enrichment = (await h.snapshot()).enrichment as { pending: number; failed: number; last_error?: string }
    assert.equal(enrichment.pending, 1, 'the unreadable row stays pending for later rounds')
    assert.equal(enrichment.failed, 0, 'a registry read failure is not a terminal failure')
    assert.match(enrichment.last_error ?? '', /登记在册但读取失败/, 'the deferred cause must name the registry read failure class')
    assert.match(enrichment.last_error ?? '', /could not be read from storage/, 'the deferred detail must carry the underlying ticket error')
    await new Promise(resolve => setTimeout(resolve, 300))
    const stillPending = (await h.snapshot()).enrichment as { pending: number; failed: number }
    assert.deepEqual({ pending: stillPending.pending, failed: stillPending.failed }, { pending: 1, failed: 0 },
      'the row must stay deferred across rounds without crashing the worker or turning terminal')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('enrichment marks rows whose declared bytes exceed the enrichment byte cap as terminal without reading', { category: 'unit', reason: 'PR #506 review P1（字节上限）：readObject 不传上限时单对象可达 256MiB 整物化 + 同步 JSON.parse 阻塞共享 Business 进程。声明 object_bytes 超 64 MiB 上限的行必须读前记终态（票据读取对超限静默截断、不产生超限信号），不发起读取；正常行不受影响。fixture 只改声明字节，无需真造 64MiB 对象。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-enrich-cap-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')

    const okBytes = fixtureObjectBytes('sess_cap_ok')
    const okSha = sha256(okBytes)
    await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: okSha, bytes: okBytes, channel: 'session', location: `session/${okSha.slice(0, 2)}/${okSha}` })
    const base = upsertEvent('sess_cap_big')
    const oversized = { ...base, object: { ...base.object, bytes: 64 * 1024 * 1024 + 1 } }
    await h.seed(withHarnessUsers(h.userIds, [oversized, upsertEvent('sess_cap_ok')]))

    await waitForProjection(async () => {
      const [bigGot, okGot] = await Promise.all([
        h.query({ action: 'items.get', product: 'agent-session', key: 'sess_cap_big' }),
        h.query({ action: 'items.get', product: 'agent-session', key: 'sess_cap_ok' }),
      ])
      return bigGot.status === 200 && 'message_stats_error' in bigGot.body
        && okGot.status === 200 && 'message_stats' in okGot.body ? 1 : 0
    }, 1, 'both the oversized terminal failure and the normal sibling enrichment must complete')
    const big = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_cap_big' })
    assert.match(String(big.body.message_stats_error ?? ''), /对象超出富化字节上限/, 'the terminal reason must name the enrichment byte cap')
    assert.ok(!('message_stats' in big.body), 'a terminally failed row must not carry message_stats')
    const gotOk = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_cap_ok' })
    assert.equal(gotOk.status, 200)
    assert.ok('message_stats' in gotOk.body, 'the normal row must be enriched regardless of the oversized sibling')
    const enrichment = (await h.snapshot()).enrichment as { pending: number; failed: number }
    assert.deepEqual({ pending: enrichment.pending, failed: enrichment.failed }, { pending: 0, failed: 1 },
      'the oversized row exits pending via terminal accounting and never blocks the queue')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('enrichment tick row budget stops the round at the budget and continues next round', { category: 'unit', reason: 'PR #506 review P1（行数预算）：单轮排空全部 pending 会让共享 Business 进程长时间被富化独占。小预算（3）下 5 条 pending 首轮只富化最老 3 条、其余下轮继续——用超长间隔让首轮之后不再有第二轮，断言首轮截断面稳定存在。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '600000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-enrich-budget-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    const token = h.token
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    const keys = [0, 1, 2, 3, 4].map(index => `sess_budget_${index}`)
    for (const key of keys) {
      const bytes = fixtureObjectBytes(key)
      const sha = sha256(bytes)
      await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: sha, bytes, channel: 'session', location: `session/${sha.slice(0, 2)}/${sha}` })
    }
    await h.seed(withHarnessUsers(h.userIds, keys.map((key, index) =>
      upsertEvent(key, { started_at: `2026-09-01T08:00:0${index}.000Z` }))))
    await waitForProjection(async () => ((await h.snapshot()).projection as { records: number }).records, 5, 'all five records must reach the projection')
    await h.app.close()

    process.env.ICODE_DATA_ACCESS_ENRICH_TICK_ROW_BUDGET = '3'
    const h2 = await bootDataAccessHost(assert, root, true, token)
    app = h2.app
    const enrichedCount = async (): Promise<number> => {
      let count = 0
      for (const key of keys) {
        const got = await h2.query({ action: 'items.get', product: 'agent-session', key })
        if (got.status === 200 && 'message_stats' in got.body) count += 1
      }
      return count
    }
    await waitForProjection(enrichedCount, 3, 'the first tick must enrich exactly the budgeted three oldest rows')
    for (const key of keys.slice(0, 3)) {
      const got = await h2.query({ action: 'items.get', product: 'agent-session', key })
      assert.ok('message_stats' in got.body, `${key} must be enriched within the first-round budget`)
    }
    for (const key of keys.slice(3)) {
      const got = await h2.query({ action: 'items.get', product: 'agent-session', key })
      assert.equal(got.status, 200)
      assert.ok(!('message_stats' in got.body) && !('message_stats_error' in got.body), `${key} must wait for the next round`)
    }
    await new Promise(resolve => setTimeout(resolve, 400))
    const enrichment = (await h2.snapshot()).enrichment as { pending: number; failed: number }
    assert.deepEqual({ pending: enrichment.pending, failed: enrichment.failed }, { pending: 2, failed: 0 },
      'the round must stop at the row budget with the remainder left pending for the next round')
    assert.equal(await enrichedCount(), 3, 'no further row is enriched before the next interval')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_TICK_ROW_BUDGET
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})

caseTest('enrichment cross-tick cursor keeps healthy rows reachable behind permanently unreadable pending rows', { category: 'unit', reason: 'PR #506 review P1（预算饥饿）回归：「暂不可读留 pending 下轮重试」与「最老优先＋单轮行数预算」叠加——占满预算的常驻不可读行每轮从头重选，队后健康行永久得不到富化（现有逐行隔离与预算截断用例均未覆盖两者组合）。跨轮游标轮转后：不可读行留 pending 不丢、批选从游标处继续并回绕，健康行必然轮到。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_ENRICH_TICK_ROW_BUDGET = '3'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-enrich-rotation-'))
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let schema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    schema = h.schema
    const dp = dataPlatformSchemaFor(schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')

    for (const key of ['sess_rot_a', 'sess_rot_b', 'sess_rot_c']) {
      const bytes = fixtureObjectBytes(key)
      const sha = sha256(bytes)
      await dataAccessTestQuery(dp,
        'INSERT INTO objects (tenant, sha256, channel, size, location, integrity_state, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        ['default', sha, 'session', bytes.length, `session/${sha.slice(0, 2)}/${sha}`, 'verified', '2026-09-21T10:00:00.000Z', null])
    }
    const okBytes = fixtureObjectBytes('sess_rot_ok')
    const okSha = sha256(okBytes)
    await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: okSha, bytes: okBytes, channel: 'session', location: `session/${okSha.slice(0, 2)}/${okSha}` })
    await h.seed(withHarnessUsers(h.userIds, [
      upsertEvent('sess_rot_a', { started_at: '2026-09-01T08:00:00.000Z' }),
      upsertEvent('sess_rot_b', { started_at: '2026-09-01T09:00:00.000Z' }),
      upsertEvent('sess_rot_c', { started_at: '2026-09-01T10:00:00.000Z' }),
      upsertEvent('sess_rot_ok', { started_at: '2026-09-01T11:00:00.000Z' }),
    ]))

    await waitForProjection(async () => {
      const got = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_rot_ok' })
      return got.status === 200 && 'message_stats' in got.body ? 1 : 0
    }, 1, 'the healthy row behind a budget-sized block of unreadable rows must still be enriched')

    const ok = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_rot_ok' })
    assert.ok(!('message_stats_error' in ok.body), 'the enriched row must not carry a terminal failure mark')
    const enrichment = (await h.snapshot()).enrichment as { pending: number; failed: number }
    assert.deepEqual({ pending: enrichment.pending, failed: enrichment.failed }, { pending: 3, failed: 0 },
      'the three unreadable rows must stay pending for later rounds, never dropped or turned terminal')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_ENRICH_TICK_ROW_BUDGET
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (schema !== undefined) await dropDataAccessTestSchema(schema)
  }
})
