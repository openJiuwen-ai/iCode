// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { openObservationFiles } from '../../../telemetry/src/observation-files.js'
import { openObservationArchive, parseObservationArchiveEnv } from '../../../telemetry/src/observation-archive.js'
import { createObservationStore } from '../../../telemetry/src/observation-store.js'
import { isImportantTelemetryRecord, telemetryRecordBytes, telemetryRecords } from '../../../telemetry/src/record-contract.js'
import { telemetryRecordIdentity, type TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const record = (index: number, important = false): TelemetryRecord => ({ kind: 'event', nodeId: 'server', traceId: index.toString(16).padStart(32, '0'), spanId: 'b'.repeat(16),
  componentId: 'test', version: '1.0.0', name: `request.${index}`, status: important ? 'error' : 'ok', startedAt: '2026-10-01T00:00:00.000Z', endedAt: '2026-10-01T00:00:00.000Z' })
const fresh = (file: string) => openObservationFiles(file, undefined, { present: false, value: undefined })

caseTest('segmented observations preserve retention, bounded queries, duplicates and restart without retaining payloads', {
  category: 'unit', reason: 'Uses real segment and manifest files to check retention ordering and payload-free metadata under a full retained window.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-segments-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    const records = Array.from({ length: 10_000 }, (_, index) => record(index, index === 0))
    await files.append(records)
    const added = await files.append([records[0]!, record(10_000)])
    assert.equal(added.duplicates, 1); assert.equal(added.evicted, 1); assert.equal(files.count, 10_000)
    const last = await files.readRecords(() => true, 3)
    assert.deepEqual(last.map(item => item.name), ['request.9998', 'request.9999', 'request.10000'])
    assert.equal((await files.readRecords(item => item.status === 'error')).length, 1, 'important old evidence outlives ordinary polling records')
    assert.equal((await files.readRecords(item => item.name === 'request.1')).length, 0)
    const manifest = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8'))
    assert.ok(manifest.segments.length <= 80)
    assert.ok(manifest.segments.every((segment: { entries: unknown[] }) => segment.entries.length <= 256))
    assert.equal(Object.hasOwn(manifest.segments[0]!.entries[0]!, 'record'), false, 'the resident index contains identities and retention metadata')
    const restored = await openObservationFiles(file, 2, { present: true, value: [record(999_999)] })
    assert.equal(restored.count, 10_000)
    assert.deepEqual(await restored.readRecords(() => true, 3), last)
    assert.equal((await restored.append([record(10_000)])).duplicates, 1)
    assert.equal((await restored.readRecords(item => item.name === 'request.999999')).length, 0, 'a committed v2 index cannot replay a legacy source')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('observation byte retention evicts ordinary records before important records and stays writable', {
  category: 'unit', reason: 'Reproduces the byte ceiling below the record-count limit, checks normal admission and preservation of the important evidence.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-byte-retention-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    const detail = '诊'.repeat(2_000)
    const padded = (index: number) => ({ ...record(index), attributes: { one: detail, two: detail, three: detail, four: detail, five: detail } })
    await files.append([record(0, true)])
    let evicted = 0
    for (let offset = 1; offset <= 1_400; offset += 200) {
      const result = await files.append(Array.from({ length: 200 }, (_, index) => padded(offset + index)))
      evicted += result.evicted
      assert.equal(result.evictedImportant, 0)
    }
    assert.ok(evicted > 0 && files.count < 1_401, 'byte pressure applies before the record limit')
    await files.append([record(1_401, true)])
    const reopened = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.deepEqual((await reopened.readRecords(item => item.status === 'error')).map(item => item.name), ['request.0', 'request.1401'])
    assert.deepEqual((await reopened.readRecords(item => item.name === 'request.1')).map(item => item.name), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('observation publication tolerates transient Windows reader contention and preserves hard failures', {
  category: 'unit', reason: 'Injects rename failures at the manifest boundary and verifies the committed snapshot on disk after restart.',
}, async () => {
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const directory = await mkdtemp(join(tmpdir(), 'observation-rename-')), file = join(directory, 'control.json')
  const rename = fs.rename
  try {
    const files = await fresh(file)
    let code = 'EPERM'
    let attempts = 0
    fs.rename = async (from, to) => {
      if (to === file + '.telemetry-index.json' && (++attempts === 1 || code === 'EACCES')) {
        throw Object.assign(new Error('manifest publication denied'), { code })
      }
      return rename(from, to)
    }
    syncBuiltinESMExports()
    if (process.platform === 'win32') {
      await files.append([record(1, true)])
      assert.equal(attempts, 2)
    } else {
      await assert.rejects(files.append([record(1, true)]), { code: 'EPERM' })
      assert.equal(attempts, 1)
      await files.append([record(1, true)])
    }
    attempts = 0
    code = 'EACCES'
    await assert.rejects(files.append([record(2, true)]), { code: 'EACCES' })
    assert.equal(attempts, 1)
    const restored = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.deepEqual((await restored.readRecords()).map(item => item.name), ['request.1'])
  } finally {
    fs.rename = rename
    syncBuiltinESMExports()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('observation manifest failures preserve acknowledged bytes and missing committed segments cannot trigger migration', {
  category: 'unit', reason: 'Injects the file publication failure and damaged-reference paths, including cleanup of uncommitted owned files on restart.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-segment-atomic-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file); await files.append([record(1)])
    const committed = await readFile(`${file}.telemetry-index.json`, 'utf8')
    await mkdir(`${file}.telemetry-index.json.tmp`)
    await assert.rejects(files.append([record(2)]))
    assert.equal(await readFile(`${file}.telemetry-index.json`, 'utf8'), committed)
    assert.equal(files.count, 1); assert.equal(files.contains([record(2)]), false)
    await rm(`${file}.telemetry-index.json.tmp`, { recursive: true })
    const restored = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.deepEqual((await restored.readRecords()).map(item => item.name), ['request.1'])
    assert.equal((await readdir(`${file}.telemetry-segments`)).length, 1, 'restart removes only unreferenced owned candidate segments')
    const segment = JSON.parse(committed).segments[0]!.sha256
    await writeFile(`${file}.telemetry.json`, JSON.stringify([record(999)]))
    await writeFile(join(`${file}.telemetry-segments`, `${segment}.json`), '{}')
    await assert.rejects(openObservationFiles(file, 1, { present: false, value: undefined }), /integrity/)
    await rm(join(`${file}.telemetry-segments`, `${segment}.json`))
    await assert.rejects(openObservationFiles(file, 1, { present: true, value: [record(999)] }), /unavailable/)
    assert.equal(await readFile(`${file}.telemetry-index.json`, 'utf8'), committed)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('fragmented observation retention compacts segment files and serializes queries with manifest publication', {
  category: 'unit', reason: 'Builds sparse retained segments and validates compacted logical records through concurrent reads and writes.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-segment-compact-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    for (let batch = 0; batch < 85; batch++) await files.append(Array.from({ length: 256 }, (_, offset) => record(batch * 256 + offset, offset === 0)))
    const snapshot = await files.readRecords(), manifest = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8'))
    assert.equal(files.count, 10_000)
    assert.equal(snapshot.filter(item => item.status === 'error').length, 85)
    assert.ok(manifest.segments.length <= 80, 'sparse retained segments cannot grow one file per important record')
    assert.equal((await readdir(`${file}.telemetry-segments`)).length, manifest.segments.length)
    const [before] = await Promise.all([files.readRecords(() => true, 1), files.append([record(50_000)])])
    assert.equal(before[0]!.name, snapshot.at(-1)!.name)
    assert.equal((await files.readRecords(() => true, 1))[0]!.name, 'request.50000')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('observation admission bounds bytes as well as record count and never overwrites unavailable evidence', {
  category: 'unit', reason: 'Holds the business boundary to test byte admission and verifies that corrupt optional storage rejects writes explicitly.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-byte-admission-')), file = join(directory, 'control.json')
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const events: string[] = []
  const observe = { event(name: string) { events.push(name) } } as never
  let store: Awaited<ReturnType<typeof createObservationStore>> | undefined
  let damaged: Awaited<ReturnType<typeof createObservationStore>> | undefined
  try {
    store = await createObservationStore({ dataFile: file, legacy: { present: false, value: undefined }, startup: observe, observe: () => observe, waitForBusiness: () => waiting })
    const reads = Array.from({ length: 3 }, () => store!.readWindow({ status: 'error' }))
    await assert.rejects(store.readWindow({ status: 'error' }), /观测查询繁忙/)
    await Promise.all(reads)
    assert.deepEqual(await store.readWindow({ status: 'error' }), [])
    const large = { ...record(1), attributes: Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`field${index}`, 'x'.repeat(2048)])) }
    const makeBatch = (offset: number) => Array.from({ length: 60 }, (_, index) => ({ ...large, traceId: (offset + index).toString(16).padStart(32, '0') }))
    const first = makeBatch(0)
    await store.append(first)
    await store.append(makeBatch(60))
    await store.append(makeBatch(120))
    assert.equal(store.state.queued, 180); assert.ok(store.state.queuedBytes > 21 * 1024 * 1024)
    const bufferedRead = await store.readRecords(item => item.traceId === first[0]!.traceId)
    assert.equal(bufferedRead.length, 1, 'buffered records must be immediately queryable before disk flush')
    const activeStore = store
    assert.throws(() => activeStore.checkCapacity(4 * 1024 * 1024), /queue is full/)
    await assert.rejects(store.append(makeBatch(180)), /queue is full/)
    assert.equal(store.state.queued, 180)
    assert.ok(store.state.dropped >= 60)
    release()
    await store.flush()
    assert.equal(store.state.queued, 0); assert.equal(store.state.queuedBytes, 0)
    assert.equal((await store.readRecords(item => item.traceId === first[0]!.traceId)).length, 1)
    await store.close()
    store = undefined
    await writeFile(`${file}.telemetry-index.json`, '{corrupt')
    damaged = await createObservationStore({ dataFile: file, version: 2, legacy: { present: true, value: [record(999)] }, startup: observe, observe: () => observe, waitForBusiness: async () => {} })
    assert.equal(damaged.state.restoreFailures, 1)
    await assert.rejects(damaged.readRecords(), /unavailable/)
    assert.deepEqual(await damaged.readEvidence(), { available: false, reason: 'storage-unavailable', records: [] })
    assert.equal(damaged.state.readFailures, 2)
    assert.equal(damaged.state.evidenceGap, true)
    await assert.rejects(damaged.append([record(2)]), /unavailable/)
    assert.equal(await readFile(`${file}.telemetry-index.json`, 'utf8'), '{corrupt')
    assert.ok(events.includes('control.observation.restore_failed')); assert.ok(events.includes('control.observation.failed'))
  } finally {
    release()
    await Promise.all([store?.close(), damaged?.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('a full important observation window avoids rewrites for evicted arrivals and retains its exact priority order', {
  category: 'unit', reason: 'TEST retained 10,000 important records; every ordinary arrival scanned and rewrote the same window. Verify unchanged committed bytes and oldest-first important replacement without relaxing retention.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-full-window-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    await files.append(Array.from({ length: 10_000 }, (_, index) => record(index, true)))
    const before = await readFile(`${file}.telemetry-index.json`, 'utf8'), names = await readdir(`${file}.telemetry-segments`)
    const discarded = await files.append(Array.from({ length: 100 }, (_, index) => record(10_000 + index)))
    assert.equal(discarded.evicted, 100)
    assert.equal(discarded.evictedImportant, 0)
    assert.equal(await readFile(`${file}.telemetry-index.json`, 'utf8'), before)
    assert.deepEqual(await readdir(`${file}.telemetry-segments`), names)
    const replaced = await files.append(Array.from({ length: 100 }, (_, index) => record(20_000 + index, true)))
    assert.equal(replaced.evicted, 100)
    assert.equal(replaced.evictedImportant, 100)
    const actual = await files.readRecords()
    assert.equal(actual.length, 10_000)
    assert.equal(actual[0]!.name, 'request.100')
    assert.equal(actual.at(-1)!.name, 'request.20099')
    assert.equal(actual.some(item => item.name === 'request.10000'), false)
    const restored = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.deepEqual(await restored.readRecords(), actual)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('observation store separates ordinary retention rollover from important-evidence eviction and abnormal drops', {
  category: 'unit', reason: 'Ordinary 10,000-record rollover must not raise false drop alarms, while evicting important error/operation evidence must still surface evictedImportant and evidenceGap.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-eviction-state-')), ordinaryFile = join(directory, 'ordinary.json'), importantFile = join(directory, 'important.json')
  const observe = { event() {} } as never
  try {
    const ordinaryFiles = await fresh(ordinaryFile)
    await ordinaryFiles.append(Array.from({ length: 10_000 }, (_, index) => record(index)))
    const ordinaryStore = await createObservationStore({ dataFile: ordinaryFile, version: 2, legacy: { present: false, value: undefined }, startup: observe, observe: () => observe, waitForBusiness: async () => {} })
    await ordinaryStore.append(Array.from({ length: 5 }, (_, index) => record(10_000 + index)))
    await ordinaryStore.flush()
    assert.equal(ordinaryStore.count, 10_000)
    assert.equal(ordinaryStore.state.evicted, 5)
    assert.equal(ordinaryStore.state.evictedImportant, 0)
    assert.equal(ordinaryStore.state.dropped, 0)
    assert.equal(ordinaryStore.state.evidenceGap, false)
    await ordinaryStore.close()

    const importantFiles = await fresh(importantFile)
    await importantFiles.append(Array.from({ length: 10_000 }, (_, index) => record(index, true)))
    const importantStore = await createObservationStore({ dataFile: importantFile, version: 2, legacy: { present: false, value: undefined }, startup: observe, observe: () => observe, now: () => Date.parse(record(0).startedAt) + 60_000, waitForBusiness: async () => {} })
    await importantStore.append(Array.from({ length: 3 }, (_, index) => record(10_000 + index, true)))
    await importantStore.flush()
    assert.equal(importantStore.count, 10_000)
    assert.equal(importantStore.state.evicted, 3)
    assert.equal(importantStore.state.evictedImportant, 3)
    assert.equal(importantStore.state.dropped, 0)
    assert.equal(importantStore.state.evidenceGap, true)
    await importantStore.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('old hot records respect each configured archive lifetime without masking an in-scope loss', {
  category: 'unit', reason: 'Exercise a full important ring after independent stream retention and on the inclusive retention boundary.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-expiry-')), file = join(directory, 'control.json')
  const observe = { event() {} } as never
  const hour = 3_600_000
  const now = () => Date.parse(record(0).startedAt) + 6 * hour
  const timed = (index: number, age: number) => {
    const at = new Date(now() - age).toISOString()
    return { ...record(index, true), startedAt: at, endedAt: at }
  }
  const limits = { retentionHours: 1, errorsRetentionHours: 2 }
  try {
    const hot = await fresh(file)
    const old = [timed(0, 2 * hour + 1), timed(1, 2 * hour), timed(2, hour + 1), timed(3, hour + 1)]
    await hot.append([...old, ...Array.from({ length: 9996 }, (_, i) => timed(i + 4, 0))])
    const archive = await openObservationArchive({ dataFile: file, now, observe: () => observe, ...limits })
    archive.enqueue(old.slice(1, 3))
    await archive.close()
    const store = await createObservationStore({ dataFile: file, version: 2, legacy: { present: false, value: undefined },
      startup: observe, observe: () => observe, now, waitForBusiness: async () => {}, archive: limits })
    try {
      await store.append([timed(10000, 0), timed(10001, 0), timed(10002, 0)])
      await store.flush()
      assert.equal(store.state.evictedImportant, 3)
      assert.equal(store.state.expiredImportant, 1)
      assert.equal(store.state.archivedImportant, 2)
      assert.equal(store.state.evidenceGap, false)
      await store.append([timed(10003, 0)])
      await store.flush()
      assert.equal(store.state.expiredImportant, 1)
      assert.equal(store.state.archivedImportant, 2)
      assert.equal(store.state.evidenceGap, true)
    } finally { await store.close() }
    assert.ok((await fresh(file)).evidenceGap)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('confirmed archive handoff keeps a rolling important window complete across restart', {
  category: 'unit', reason: 'Exercise actual hot segments and both persisted archive streams, including queued and previously committed observations.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-handoff-')), file = join(directory, 'control.json')
  const observe = { event() {} } as never
  const now = () => Date.parse(record(0).startedAt) + 60_000
  const open = () => createObservationStore({ dataFile: file, legacy: { present: false, value: undefined }, startup: observe, observe: () => observe,
    now, waitForBusiness: async () => {}, archive: { flushBytes: 12 * 1024 * 1024 } })
  let store = await open()
  try {
    const first = Array.from({ length: 10_000 }, (_, index) => record(index, true))
    await store.append(first)
    await store.flush()
    assert.equal(store.archiveState.bufferedRecords, 10_000)
    await store.append([record(10_000, true), record(10_001, true)])
    await store.flush()
    assert.equal(store.count, 10_000)
    assert.equal(store.state.evictedImportant, 2)
    assert.equal(store.state.archivedImportant, 2)
    assert.equal(store.state.evidenceGap, false)
    assert.equal(store.archiveState.archivedRecords, 10_000)
    await store.close()
    store = await open()
    await store.append([record(10_002, true)])
    await store.flush()
    assert.equal(store.state.evictedImportant, 1)
    assert.equal(store.state.archivedImportant, 1)
    assert.equal(store.state.evidenceGap, false)
    const firstThree = (r: TelemetryRecord) => ['request.0', 'request.1', 'request.2'].includes(r.name)
    assert.equal((await store.readRecords(firstThree)).length, 0)
    for (const window of [{ since: record(0).startedAt }, { status: 'error' as const }]) {
      assert.deepEqual((await store.readWindow(window, firstThree)).map(r => r.name).sort(), first.slice(0, 3).map(r => r.name))
    }
  } finally {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('missing archive copies cannot be inferred from neighboring important observations', {
  category: 'unit', reason: 'Correlate actual identities under a partial handoff instead of relying on stream counts or time ranges.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-partial-')), file = join(directory, 'control.json')
  const observe = { event() {} } as never
  const now = () => Date.parse(record(0).startedAt) + 60_000
  try {
    const hot = await fresh(file)
    await hot.append(Array.from({ length: 10_000 }, (_, index) => record(index, true)))
    const archive = await openObservationArchive({ dataFile: file, now, observe: () => observe })
    archive.enqueue([record(0, true), record(2, true)])
    await archive.close()
    const store = await createObservationStore({ dataFile: file, version: 2, legacy: { present: false, value: undefined }, startup: observe,
      now, observe: () => observe, waitForBusiness: async () => {} })
    try {
      await store.append([record(10_000, true), record(10_001, true)])
      await store.flush()
      assert.equal(store.state.evictedImportant, 2)
      assert.equal(store.state.archivedImportant, 1)
      assert.equal(store.state.evidenceGap, true)
      assert.equal(store.state.evidenceGapSince, new Date(now()).toISOString())
    } finally { await store.close() }
    assert.ok((await fresh(file)).evidenceGap)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('operationId on ok spans does not mark hot records important and legacy v2 manifests re-index on open', {
  category: 'unit', reason: 'Every OTel span carries an operationId; treating operationId as important fills all 10,000 hot slots and causes error records to be evicted.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-important-policy-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    const errorRecord: TelemetryRecord = { ...record(0, true), operationId: 'op-err' }
    const updateRecord: TelemetryRecord = { ...record(1, false), name: 'update.apply', operationId: 'op-update' }
    const okWithOp = (index: number): TelemetryRecord => ({ ...record(index, false), operationId: `op-${index}` })
    await files.append([errorRecord, updateRecord])
    for (let start = 2; start < 10_007; start += 500) {
      await files.append(Array.from({ length: Math.min(500, 10_007 - start) }, (_, offset) => okWithOp(start + offset)))
    }
    assert.equal(files.count, 10_000)
    const retained = await files.readRecords()
    assert.equal(retained.some(item => item.name === 'request.0' && item.status === 'error'), true, 'error record survives 10k operationId ok arrivals')
    assert.equal(retained.some(item => item.name === 'update.apply'), true, 'update lifecycle record survives 10k operationId ok arrivals')
    assert.equal(retained.some(item => item.name === 'request.2'), false, 'oldest ordinary ok record with operationId is evicted first')

    const upgradeFile = join(directory, 'upgrade.json')
    const upgradeFiles = await fresh(upgradeFile)
    await upgradeFiles.append([okWithOp(42), errorRecord])
    const indexPath = `${upgradeFile}.telemetry-index.json`
    const manifest = JSON.parse(await readFile(indexPath, 'utf8'))
    delete manifest.importantPolicy
    manifest.segments[0].entries[0].important = true
    await writeFile(indexPath, JSON.stringify(manifest))
    const reopened = await openObservationFiles(upgradeFile, 2, { present: false, value: undefined })
    const upgradedManifest = JSON.parse(await readFile(indexPath, 'utf8'))
    assert.equal(upgradedManifest.importantPolicy, 2)
    assert.equal(upgradedManifest.segments[0].entries[0].important, false)
    assert.equal(upgradedManifest.segments[0].entries[1].important, true)
    assert.equal((await reopened.readRecords()).length, 2)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('local rolling gzip archive retains dual streams by age and byte budget and serves evicted history through observation store', {
  category: 'unit', reason: 'Verifies atomic gzip chunking, 3d all / 7d errors retention, all-before-errors byte eviction, fail-closed env validation, corrupt-chunk reporting, and window reads across hot + archive storage.',
}, async () => {
  assert.throws(() => parseObservationArchiveEnv({ ICODE_TELEMETRY_ARCHIVE_MAX_BYTES: 'not-a-number' }), /ICODE_TELEMETRY_ARCHIVE_MAX_BYTES/)
  assert.throws(() => parseObservationArchiveEnv({ ICODE_TELEMETRY_ARCHIVE_MAX_BYTES: '512' }), /ICODE_TELEMETRY_ARCHIVE_MAX_BYTES/)
  assert.throws(() => parseObservationArchiveEnv({ ICODE_TELEMETRY_ARCHIVE_RETENTION_HOURS: '0' }), /ICODE_TELEMETRY_ARCHIVE_RETENTION_HOURS/)
  assert.deepEqual(parseObservationArchiveEnv({ ICODE_TELEMETRY_ARCHIVE_MAX_BYTES: '2048', ICODE_TELEMETRY_ARCHIVE_RETENTION_HOURS: '72' }), { maxBytes: 2048, retentionHours: 72 })

  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-')), file = join(directory, 'control.json')
  let clock = Date.parse('2026-10-10T12:00:00.000Z')
  const makeRecord = (index: number, startedAt: string, status: 'ok' | 'error' = 'ok', pad = ''): TelemetryRecord => ({
    kind: 'span', nodeId: 'node-1', traceId: index.toString(16).padStart(32, '0'), spanId: 'c'.repeat(16),
    componentId: 'core', version: '1.0.0', name: `archive.${index}`, status, startedAt, endedAt: startedAt,
    ...(pad ? { attributes: { detail: pad } } : {}),
  })
  try {
    const archive = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024, now: () => clock })
    archive.enqueue([
      makeRecord(1, '2026-10-06T08:00:00.000Z', 'ok'),
      makeRecord(2, '2026-10-06T08:05:00.000Z', 'error'),
      makeRecord(3, '2026-10-09T10:00:00.000Z', 'ok'),
      makeRecord(4, '2026-10-10T11:00:00.000Z', 'error'),
    ])
    await archive.flush()
    assert.equal(archive.state.chunkCount, 2, 'only recent all chunks survive 72h retention')
    assert.equal(archive.state.errorChunkCount, 2, '4-day-old error chunk survives 7d errors retention')
    const oldErrors = await archive.readWindow({ since: '2026-10-06T00:00:00.000Z', until: '2026-10-07T00:00:00.000Z', status: 'error' })
    assert.deepEqual(oldErrors.map(item => item.name), ['archive.2'])
    const oldTrace = { traceId: oldErrors[0]!.traceId }
    assert.deepEqual(await archive.readWindow(oldTrace), oldErrors, 'exact lookup reaches the longer-lived stream')
    assert.deepEqual(await archive.readWindow({ ...oldTrace, until: oldErrors[0]!.startedAt }), [])
    assert.deepEqual(await archive.readWindow({ ...oldTrace, status: 'ok' }), [])
    assert.deepEqual((await archive.readWindow({ traceId: '4'.padStart(32, '0') })).map(row => row.name), ['archive.4'],
      'a record in both streams is returned once')
    const oldAll = await archive.readWindow({ since: '2026-10-06T00:00:00.000Z', until: '2026-10-07T00:00:00.000Z' })
    assert.equal(oldAll.length, 0)
    await archive.close()

    const budgetFile = join(directory, 'budget.json')
    const budgetArchive = await openObservationArchive({ dataFile: budgetFile, maxBytes: 1400, retentionHours: 72, errorsRetentionHours: 168, now: () => clock })
    budgetArchive.enqueue([makeRecord(10, '2026-10-10T01:00:00.000Z', 'error', 'err-marker')])
    await budgetArchive.flush()
    for (let hour = 2; hour <= 10; hour++) {
      const hh = String(hour).padStart(2, '0')
      const noisy = Array.from({ length: 8 }, (_, idx) => makeRecord(100 + hour * 10 + idx, `2026-10-10T${hh}:00:0${idx}.000Z`, 'ok', `${hour}-${idx}-${'x'.repeat(120)}-${Math.sin(hour * 31 + idx)}`))
      budgetArchive.enqueue(noisy)
      await budgetArchive.flush()
    }
    assert.ok(budgetArchive.state.compressedBytes <= 1400)
    assert.ok(budgetArchive.state.prunedChunks > 0)
    const keptErrors = await budgetArchive.readWindow({ since: '2026-10-10T00:00:00.000Z', until: '2026-10-10T12:00:00.000Z', status: 'error' })
    assert.deepEqual(keptErrors.map(item => item.name), ['archive.10'], 'errors stream survives while oldest all chunks are pruned for disk budget')
    await budgetArchive.close()

    const storeFile = join(directory, 'store.json')
    const observe = { event() {} } as never
    const store = await createObservationStore({
      dataFile: storeFile, version: undefined, legacy: { present: false, value: undefined },
      startup: observe, observe: () => observe, waitForBusiness: async () => {},
      now: () => clock,
      archive: { maxBytes: 10 * 1024 * 1024, retentionHours: 72, flushIntervalMs: 60_000 },
    })
    const early = { ...makeRecord(1, '2026-10-09T01:00:00.000Z', 'ok'), nodeId: 'server' }
    await store.append([early])
    for (let batch = 0; batch < 11; batch++) {
      await store.append(Array.from({ length: 1000 }, (_, offset) => makeRecord(1000 + batch * 1000 + offset, '2026-10-10T10:00:00.000Z', 'ok')))
    }
    await store.flush()
    assert.equal(store.count, 10_000)
    assert.equal((await store.readRecords(item => item.name === 'archive.1')).length, 0, 'early record has been evicted from hot window')
    await store.close()

    const reopened = await createObservationStore({
      dataFile: storeFile, version: 2, legacy: { present: false, value: undefined },
      startup: observe, observe: () => observe, waitForBusiness: async () => {},
      now: () => clock,
      archive: { maxBytes: 10 * 1024 * 1024, retentionHours: 72 },
    })
    const recovered = await reopened.readWindow({ since: '2026-10-09T00:00:00.000Z', until: '2026-10-09T02:00:00.000Z' })
    assert.deepEqual(recovered.map(item => item.name), ['archive.1'], 'evicted historical record is seamlessly queried from gzip archive after restart')
    const exactRecovered = await reopened.readWindow({ since: '2026-10-09T00:00:00.000Z', until: '2026-10-09T02:00:00.000Z', traceId: early.traceId })
    assert.deepEqual(exactRecovered.map(item => item.name), ['archive.1'])
    assert.ok(reopened.archiveState.chunkCount >= 2)
    assert.ok(reopened.archiveState.compressedBytes > 0)
    const exact = { traceId: recovered[0]!.traceId }
    assert.deepEqual(await reopened.readWindow(exact), recovered, 'no window is needed after eviction and restart')

    const metricsStart = Date.parse('2026-10-09T00:59:55.000Z'), metricsEnd = Date.parse('2026-10-09T01:00:45.000Z')
    const metrics = await reopened.readServerMetrics(metricsStart, metricsEnd)
    assert.deepEqual(metrics.facts.map(item => item.durationMs), [0], 'existing archive chunks supply exact durations after restart')
    assert.deepEqual(await reopened.readServerMetrics(metricsStart, metricsEnd), metrics, 'warm reads keep the same records')
    const late = { ...makeRecord(12_500, '2026-10-09T01:00:30.000Z', 'error'), nodeId: 'server', kind: 'event' as const }
    await reopened.append([early, late])
    const withLate = await reopened.readServerMetrics(metricsStart, metricsEnd)
    assert.deepEqual(withLate.facts.map(item => [item.error, item.durationMs]), [[false, 0], [true, undefined]])
    assert.equal(withLate.latestHotMs, Date.parse(late.startedAt))
    await reopened.flushArchive()
    assert.deepEqual(await reopened.readServerMetrics(metricsStart, metricsEnd), withLate, 'flush preserves deduplicated late records and event duration semantics')

    const dayDir = join(`${storeFile}.telemetry-archive`, 'all', '2026-10-09', '01')
    const [chunkFile] = await readdir(dayDir)
    await writeFile(join(dayDir, chunkFile!), 'not-valid-gzip')
    await assert.rejects(reopened.readServerMetrics(metricsStart, metricsEnd))
    await assert.rejects(reopened.readWindow({ since: '2026-10-09T00:00:00.000Z', until: '2026-10-09T02:00:00.000Z' }))
    assert.equal(reopened.archiveState.readFailures, 2)
    await assert.rejects(reopened.readWindow(exact), 'a corrupt matching chunk must fail an exact lookup')
    assert.equal(reopened.archiveState.readFailures, 3)
    await reopened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('draining a large OTLP burst bounds event-loop timer lag while preserving integrity, eviction, and dedup semantics', {
  category: 'unit',
  reason: 'Verifies memoized record keys/entries, bounded drain batches, and cooperative event-loop yields keep timer lag well under 250ms while draining 12,000+ queued records without relaxing retention or integrity invariants.',
  timeout: 30_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-burst-lag-')), file = join(directory, 'control.json')
  const observe = { event() {} } as never
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    const store = await createObservationStore({
      dataFile: file,
      version: undefined,
      legacy: { present: false, value: undefined },
      startup: observe,
      observe: () => observe,
      waitForBusiness: () => held,
    })
    const importantRecords = Array.from({ length: 10 }, (_, index) => record(index, true))
    await store.append(importantRecords)
    for (let batch = 0; batch < 120; batch++) {
      await store.append(Array.from({ length: 100 }, (_, offset) => ({
        ...record(100 + batch * 100 + offset, false),
        attributes: { batch, offset, detail: 'x'.repeat(256) },
      })))
    }
    await store.append(importantRecords)
    assert.equal(store.state.queued, 12_020)

    const tickMs = 10
    let lastTick = performance.now()
    let maxLagMs = 0
    let ticks = 0
    const probe = setInterval(() => {
      const now = performance.now()
      const lag = Math.max(0, now - lastTick - tickMs)
      if (lag > maxLagMs) maxLagMs = lag
      lastTick = now
      ticks++
    }, tickMs)
    try {
      release()
      await store.flush()
    } finally {
      clearInterval(probe)
    }

    t.diagnostic(`12k OTLP drain: ticks=${ticks}, maxLagMs=${maxLagMs}`)
    assert.ok(ticks >= 1, 'event-loop probe timer must advance while draining the OTLP burst')
    assert.ok(maxLagMs < 250, `expected max event-loop timer lag < 250ms during 12k OTLP burst drain, got ${maxLagMs.toFixed(1)}ms`)
    assert.equal(store.state.queued, 0)
    assert.equal(store.state.queuedBytes, 0)
    assert.equal(store.count, 10_000)
    assert.equal(store.state.duplicates, 10)
    assert.equal(store.state.evicted, 2_010)
    assert.equal(store.state.evictedImportant, 0)
    assert.equal(store.state.dropped, 0)
    assert.equal(store.state.evidenceGap, false)

    const retained = await store.readRecords()
    assert.equal(retained.length, 10_000)
    assert.equal(retained.filter(item => item.status === 'error').length, 10, 'all important error records must survive ordinary burst eviction')
    assert.equal(retained.at(-1)?.name, 'request.12099')
    await store.close()

    const restored = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.equal(restored.count, 10_000)
    assert.equal((await restored.readRecords(item => item.status === 'error')).length, 10)
  } finally {
    release()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('observation segment LRU cache serves repeated reads and detects on-disk tampering via stat fingerprint', {
  category: 'unit',
  reason: 'Verifies decoded segment caching does not mask on-disk segment tampering or return evicted entries after partial segment shrinkage.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-cache-')), file = join(directory, 'control.json')
  try {
    const files = await fresh(file)
    await files.append([record(1, true), record(2, false)])
    const firstRead = await files.readRecords()
    const secondRead = await files.readRecords()
    assert.deepEqual(secondRead, firstRead)

    const manifest = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8'))
    const segPath = join(`${file}.telemetry-segments`, `${manifest.segments[0]!.sha256}.json`)
    await writeFile(segPath, JSON.stringify([record(1, true)]))
    await assert.rejects(files.readRecords(), /integrity/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('a cold archive uses durable ID indexes across traces and retained error history', {
  category: 'unit', reason: 'A lookup after restart must skip unrelated gzip files and still validate any matching chunk.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-lookup-'))
  const dataFile = join(directory, 'control.json')
  const root = dataFile + '.telemetry-archive'
  const options = { dataFile, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024,
    now: () => Date.parse('2026-10-05T12:00:00Z') }
  const operationId = 'cafebabe-03cd-4455-9999-0123456789ab'
  const requestId = 'ffab1234-5768-4890-8765-0123456789ab'
  const first = { ...record(7, true), operationId, attributes: { 'request.id': requestId } }
  const second = { ...record(8, true), operationId, startedAt: '2026-10-05T10:00:00.000Z', endedAt: '2026-10-05T10:00:00.000Z' }
  try {
    const archive = await openObservationArchive(options)
    archive.enqueue([first, second])
    await archive.flush()
    archive.enqueue([{ ...record(2, true), startedAt: '2026-10-02T00:00:00.000Z', endedAt: '2026-10-02T00:00:00.000Z' }])
    await archive.close()
    const dir = join(root, 'errors', '2026-10-02')
    const [unrelated] = await readdir(dir)
    await writeFile(join(dir, unrelated!), 'corrupt unrelated history')
    const cold = await openObservationArchive(options)
    assert.deepEqual(await cold.readWindow({ requestId: operationId }), [first, second])
    assert.deepEqual(await cold.readWindow({ requestId }), [first])
    assert.deepEqual(await cold.readWindow({ traceId: first.traceId }), [first])
    assert.equal(cold.state.readFailures, 0)
    await assert.rejects(cold.readWindow({ traceId: record(2).traceId }))
    assert.equal(cold.state.readFailures, 1)
    await cold.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('legacy archives and damaged ID indexes are rebuilt from original evidence', {
  category: 'unit', reason: 'An invalid index must never suppress a retained error or prevent startup.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-reindex-'))
  const dataFile = join(directory, 'control.json')
  const options = { dataFile, now: () => Date.parse('2026-10-01T12:00:00Z') }
  const entry = { ...record(9, true), operationId: 'cafebabe-03cd-4455-9999-0123456789ab' }
  const lookup = join(dataFile + '.telemetry-archive', 'lookup')
  try {
    const archive = await openObservationArchive(options)
    archive.enqueue([entry])
    await archive.close()
    const errorIndex = join(lookup, 'errors', '2026-10-01.idx')
    const allIndex = join(lookup, 'all', '2026-10-01-00.idx')
    const index = await readFile(errorIndex)
    const [chunk, encoded] = Object.entries(JSON.parse(index.toString()) as Record<string, string>)[0]!
    await writeFile(errorIndex, JSON.stringify({ [chunk]: Buffer.alloc(Buffer.from(encoded, 'base64').length).toString('base64') }))
    await rm(allIndex)
    const cold = await openObservationArchive(options)
    assert.equal(cold.state.readFailures, 1)
    assert.equal(cold.pendingLookupChunks({ requestId: entry.operationId }), 2)
    assert.equal(cold.pendingLookupChunks({ traceId: entry.traceId }), 2)
    assert.equal(cold.pendingLookupChunks({ traceId: entry.traceId, until: entry.startedAt }), 0)
    assert.equal(cold.pendingLookupChunks({ traceId: entry.traceId, since: '2026-10-01T00:00:01Z' }), 0)
    assert.equal(cold.pendingLookupChunks({ status: 'error' }), 0)
    assert.deepEqual(await cold.readWindow({ requestId: entry.operationId }), [entry])
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if ((await readdir(join(lookup, 'all'))).includes('2026-10-01-00.idx') && (await readFile(errorIndex)).equals(index)) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(cold.pendingLookupChunks({ requestId: entry.operationId }), 0)
    await cold.close()
    assert.deepEqual(await readFile(errorIndex), index)
    assert.deepEqual(await readFile(allIndex), index)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('failed archive backfill ends the indexing state and exposes the unreadable source', {
  category: 'unit', reason: 'A broken gzip file must not cause endless indexing responses or a false negative.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-broken-'))
  const dataFile = join(directory, 'control.json')
  const options = { dataFile, now: () => Date.parse('2026-10-01T12:00:00Z') }
  const entry = record(91)
  const window = { traceId: entry.traceId }
  try {
    const archive = await openObservationArchive(options)
    archive.enqueue([entry])
    await archive.close()
    const root = dataFile + '.telemetry-archive'
    await rm(join(root, 'lookup', 'all', '2026-10-01-00.idx'))
    const bucket = join(root, 'all', '2026-10-01', '00')
    await writeFile(join(bucket, (await readdir(bucket))[0]!), 'invalid gzip')
    const cold = await openObservationArchive(options)
    try {
      assert.equal(cold.pendingLookupChunks(window), 1)
      const deadline = Date.now() + 5000
      while (cold.pendingLookupChunks(window) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.equal(cold.pendingLookupChunks(window), 0)
      assert.equal(cold.state.readFailures, 1)
      await assert.rejects(cold.readWindow(window))
    } finally { await cold.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('observation archive stops scanning older chunks once exact limit matches are collected', {
  category: 'unit',
  reason: 'Regression test for off-by-one trimToLimit bug where matching exactly `limit` records left minKeptMs=-Infinity and forced scanning all older chunks.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-limit-')), file = join(directory, 'control.json')
  const clock = Date.parse('2026-10-10T12:00:00.000Z')
  const makeErr = (id: number, startedAt: string): TelemetryRecord => ({
    kind: 'span', nodeId: 'server', traceId: id.toString(16).padStart(32, '0'), spanId: 'c'.repeat(16),
    componentId: 'teams-server', version: '1.0.0', name: `err.${id}`, status: 'error', startedAt, endedAt: startedAt,
  })
  try {
    const archive = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024, now: () => clock })
    archive.enqueue([makeErr(1, '2026-10-08T10:00:00.000Z')])
    await archive.flush()
    archive.enqueue([makeErr(2, '2026-10-10T10:00:00.000Z'), makeErr(3, '2026-10-10T10:01:00.000Z')])
    await archive.flush()
    await archive.close()

    const oldDayDir = join(`${file}.telemetry-archive`, 'errors', '2026-10-08')
    const [oldChunk] = await readdir(oldDayDir)
    await writeFile(join(oldDayDir, oldChunk!), 'corrupt-older-chunk')

    const reopened = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024, now: () => clock })
    const latestTwo = await reopened.readWindow({ status: 'error' }, () => true, 2)
    assert.deepEqual(latestTwo.map(item => item.name), ['err.2', 'err.3'])
    assert.equal(reopened.state.readFailures, 0)
    await reopened.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('observation archive ChunkSummary prunes non-error lifecycle chunks and unrelated-node chunks without decompression', {
  category: 'unit',
  reason: 'Verifies ChunkSummary built on write and lazily after restart skips non-error and unrelated-node chunks in errors/ archive without decompressing them.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-archive-summary-')), file = join(directory, 'control.json')
  const clock = Date.parse('2026-10-10T12:00:00.000Z')
  const makeRec = (id: number, nodeId: string, name: string, status: 'ok' | 'error', startedAt: string): TelemetryRecord => ({
    kind: 'span', nodeId, traceId: id.toString(16).padStart(32, '0'), spanId: 'd'.repeat(16),
    componentId: 'teams-server', version: '1.0.0', name, status, startedAt, endedAt: startedAt,
  })
  try {
    const archive = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024, now: () => clock })
    archive.enqueue([makeRec(1, 'server', 'update.completed', 'ok', '2026-10-08T10:00:00.000Z')])
    await archive.flush()
    archive.enqueue([makeRec(2, 'client-1', 'client.err', 'error', '2026-10-09T10:00:00.000Z')])
    await archive.flush()
    archive.enqueue([makeRec(3, 'server', 'server.err', 'error', '2026-10-10T10:00:00.000Z')])
    await archive.flush()

    await archive.close()
    const reopened = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168, maxBytes: 10 * 1024 * 1024, now: () => clock })
    const initial = await reopened.readWindow({ status: 'error', nodeIds: ['server'] }, () => true, 3)
    assert.deepEqual(initial.map(item => item.name), ['server.err'])

    for (const day of ['2026-10-08', '2026-10-09']) {
      const dayDir = join(`${file}.telemetry-archive`, 'errors', day)
      const [chunk] = await readdir(dayDir)
      await writeFile(join(dayDir, chunk!), 'corrupt-pruned-chunk')
    }

    const pruned = await reopened.readWindow({ status: 'error', nodeIds: ['server'] }, () => true, 3)
    assert.deepEqual(pruned.map(item => item.name), ['server.err'])
    assert.equal(reopened.state.readFailures, 0)
    await reopened.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('a 24 hour archive scan rejects excessive materialization and remains available for scoped queries', {
  category: 'unit', reason: 'Protects Control against retaining every decompressed record for an aggregate query.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archive-scan-budget-'))
  const file = join(directory, 'control.json')
  const window = { since: '2026-10-01T00:00:00.000Z', until: '2026-10-02T00:00:00.000Z' }
  const archive = await openObservationArchive({ dataFile: file, retentionHours: 72, errorsRetentionHours: 168,
    maxBytes: 16 * 1024 * 1024, now: () => Date.parse(window.until) })
  try {
    for (let i = 0; i < 12; i++) {
      archive.enqueue(Array.from({ length: 1000 }, (_, j) => record(i * 1000 + j, !i && !j)))
      await archive.flush()
    }
    await assert.rejects(archive.readWindow(window), /观测查询超过容量限制/)
    assert.equal(archive.state.readFailures, 0)
    assert.deepEqual(await archive.readWindow({ ...window, status: 'error' }), [record(0, true)])
    assert.equal((await archive.readWindow(window, undefined, 10)).length, 10)
    await archive.flush()
  } finally {
    await archive.close()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('bounded readWindow merges archive and hot ring without tripping 12 MiB byte budget on trimmed older hot records', {
  category: 'unit', reason: 'Guards bounded newest-N archive+hot reads against false 422 when hot buffer still holds older records trimmed by archive.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'store-bounded-merge-'))
  const file = join(directory, 'control.json')
  const start = Date.parse('2026-10-01T00:00:00.000Z')
  const end = start + 24 * 3_600_000
  const noopObserve = {
    headers: () => ({}),
    runSync: (_name: string, _attrs: unknown, cb: (op: { id: string; event(): void; result(): void }) => unknown) => cb({ id: 'op', event() {}, result() {} }),
    run: async (_name: string, _attrs: unknown, cb: (op: { id: string; event(): void; result(): void }) => unknown) => cb({ id: 'op', event() {}, result() {} }),
    event() {},
  }
  const store = await createObservationStore({
    dataFile: file,
    legacy: { present: false, value: undefined },
    startup: noopObserve as never,
    waitForBusiness: async () => {},
    observe: () => noopObserve as never,
    now: () => end,
    archive: { maxBytes: 64 * 1024 * 1024, retentionHours: 72, errorsRetentionHours: 168 },
  })
  try {
    const pad = 'x'.repeat(1_100)
    for (let batch = 0; batch < 110; batch++) {
      const records = Array.from({ length: 100 }, (_, j) => {
        const index = batch * 100 + j
        const at = new Date(start + index * 1_000).toISOString()
        return {
          ...record(index),
          startedAt: at,
          endedAt: at,
          attributes: { payload: pad, seq: index },
        }
      })
      store.append(records)
      if (batch % 20 === 19) await store.flushArchive()
    }
    await store.flush()
    await store.flushArchive()

    const window = { since: new Date(start).toISOString(), until: new Date(end).toISOString() }
    await assert.rejects(store.readWindow(window), /观测查询超过容量限制/)
    const latest50 = await store.readWindow(window, undefined, 50)
    assert.equal(latest50.length, 50)
    assert.equal(latest50[0]!.attributes?.seq, 10_950)
    assert.equal(latest50[49]!.attributes?.seq, 10_999)
    const latest4000 = await store.readWindow(window, undefined, 4_000)
    assert.equal(latest4000.length, 4_000)
    assert.equal(latest4000[0]!.attributes?.seq, 7_000)
    assert.equal(latest4000[3_999]!.attributes?.seq, 10_999)
  } finally {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('persisted observations with instants outside the accepted ingress range stay readable and writable', {
  category: 'unit', reason: 'Tightening the accepted telemetry instant range must not retroactively invalidate evidence an older version already accepted and persisted in segments, archive chunks or a legacy store.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-legacy-instants-')), file = join(directory, 'control.json')
  const outOfRange = (index: number, at: string): TelemetryRecord => ({ ...record(index), startedAt: at, endedAt: at })
  const legacy = [outOfRange(1, '9999-01-01T00:00:00.000Z'), outOfRange(2, '1970-01-01T00:00:00.000Z')]
  try {
    assert.throws(() => telemetryRecords([legacy[0]], 'server'), /invalid telemetry record/)
    const bytes = Buffer.from(JSON.stringify(legacy))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    await mkdir(`${file}.telemetry-segments`, { recursive: true })
    await writeFile(join(`${file}.telemetry-segments`, `${sha256}.json`), bytes)
    const entries = legacy.map(item => ({
      key: createHash('sha256').update(telemetryRecordIdentity(item)).digest('hex'),
      bytes: telemetryRecordBytes(item), important: isImportantTelemetryRecord(item),
    }))
    await writeFile(`${file}.telemetry-index.json`, JSON.stringify({ schemaVersion: 2, importantPolicy: 2, segments: [{ sha256, entries }] }))
    const files = await fresh(file)
    assert.deepEqual((await files.readRecords()).map(item => item.startedAt), ['9999-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'])
    assert.equal((await files.append([record(3)])).accepted.length, 1, 'the tail segment with a legacy instant still merges')
    assert.equal((await files.readRecords()).length, 3)
    const legacyFile = join(directory, 'legacy.json')
    await writeFile(`${legacyFile}.telemetry.json`, JSON.stringify(legacy))
    const migrated = await openObservationFiles(legacyFile, 1, { present: false, value: undefined })
    assert.equal(migrated.count, 2)
    const archiveFile = join(directory, 'archive.json')
    const future = outOfRange(4, '2101-01-01T00:00:00.000Z')
    const window = { since: '2026-01-01T00:00:00.000Z', until: '2102-01-01T00:00:00.000Z' }
    const archive = await openObservationArchive({ dataFile: archiveFile, retentionHours: 72, errorsRetentionHours: 168,
      maxBytes: 16 * 1024 * 1024, now: () => Date.parse('2026-10-05T12:00:00Z') })
    try {
      archive.enqueue([future, record(5)])
      await archive.flush()
      const read = await archive.readWindow(window)
      assert.deepEqual(read.map(item => item.startedAt), ['2101-01-01T00:00:00.000Z'])
      assert.equal(archive.state.readFailures, 0)
      assert.equal((await archive.readWindow({ ...window, status: 'error' })).length, 0)
    } finally {
      await archive.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('evidence gap survives restart until acknowledged and rejects corrupted gap records', {
  category: 'unit', reason: 'A process restart must not clear a recorded evidence gap; the durable record stays atomic and explicit until an administrator acknowledges it.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-durable-gap-')), file = join(directory, 'control.json')
  const start = Date.parse('2026-10-09T00:00:00.000Z')
  let clock = start
  const noopObserve = {
    headers: () => ({}),
    runSync: (_name: string, _attrs: unknown, cb: (op: { id: string; event(): void; result(): void }) => unknown) => cb({ id: 'op', event() {}, result() {} }),
    run: async (_name: string, _attrs: unknown, cb: (op: { id: string; event(): void; result(): void }) => unknown) => cb({ id: 'op', event() {}, result() {} }),
    event() {},
  }
  const open = () => createObservationStore({
    dataFile: file, version: 2, legacy: { present: false, value: undefined },
    startup: noopObserve as never, observe: () => noopObserve as never, waitForBusiness: async () => {},
    now: () => clock, maxQueuedRecords: 5,
  })
  try {
    await fresh(file)
    const first = await open()
    await assert.rejects(first.append(Array.from({ length: 6 }, (_, index) => record(index))), /queue is full/)
    assert.equal(first.state.evidenceGap, true)
    assert.equal(first.state.evidenceGapSince, new Date(start).toISOString())
    assert.equal(first.evidenceGapLastAt, new Date(start).toISOString())
    await first.close()
    const persisted = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8')) as { evidenceGap?: { firstAt: string; lastAt: string } }
    assert.deepEqual(persisted.evidenceGap, { firstAt: new Date(start).toISOString(), lastAt: new Date(start).toISOString() })

    clock = start + 5_000
    const restored = await open()
    assert.equal(restored.state.evidenceGap, true)
    assert.equal(restored.state.evidenceGapSince, new Date(start).toISOString())
    assert.equal(restored.evidenceGapSince, new Date(start).toISOString())
    assert.equal(restored.evidenceGapLastAt, new Date(start).toISOString())
    await assert.rejects(restored.append(Array.from({ length: 6 }, (_, index) => record(6 + index))), /queue is full/)
    assert.equal(restored.evidenceGapSince, new Date(start).toISOString())
    assert.equal(restored.evidenceGapLastAt, new Date(clock).toISOString())
    assert.equal(await restored.acknowledgeEvidenceGap(), new Date(clock).toISOString())
    assert.equal(restored.state.evidenceGap, false)
    assert.equal(restored.state.evidenceGapSince, null)
    assert.equal(restored.evidenceGapLastAt, null)
    assert.equal(await restored.acknowledgeEvidenceGap(), null)
    await restored.close()

    const acknowledged = await open()
    assert.equal(acknowledged.state.evidenceGap, false)
    assert.equal(acknowledged.state.evidenceGapSince, null)
    clock = start + 10_000
    await assert.rejects(acknowledged.append(Array.from({ length: 6 }, (_, index) => record(10 + index))), /queue is full/)
    assert.equal(acknowledged.state.evidenceGap, true)
    assert.equal(acknowledged.state.evidenceGapSince, new Date(start + 10_000).toISOString())
    await acknowledged.close()

    const relapsed = await open()
    assert.equal(relapsed.state.evidenceGap, true)
    assert.equal(relapsed.state.evidenceGapSince, new Date(start + 10_000).toISOString())
    assert.equal(relapsed.evidenceGapLastAt, new Date(start + 10_000).toISOString())
    for (let step = 1; step <= 40; step++) {
      clock = start + 10_000 + step * 30_000
      await assert.rejects(relapsed.append(Array.from({ length: 6 }, (_, index) => record(index))), /queue is full/)
    }
    await relapsed.close()
    const continuous = await open()
    assert.equal(continuous.evidenceGapSince, new Date(start + 10_000).toISOString())
    assert.equal(continuous.evidenceGapLastAt, new Date(clock).toISOString())
    const acknowledging = continuous.acknowledgeEvidenceGap()
    const nextGap = new Date(clock).toISOString()
    const rejected = assert.rejects(continuous.append(Array.from({ length: 6 }, (_, index) => record(index))), /queue is full/)
    clock += 1_000
    const repeated = assert.rejects(continuous.append(Array.from({ length: 6 }, (_, index) => record(index))), /queue is full/)
    assert.equal(await acknowledging, nextGap)
    assert.equal(continuous.state.evidenceGap, true)
    await Promise.all([rejected, repeated])
    assert.equal(continuous.evidenceGapSince, nextGap)
    assert.equal(continuous.evidenceGapLastAt, new Date(clock).toISOString())
    await continuous.close()
    const reopened = await open()
    assert.equal(reopened.evidenceGapSince, nextGap)
    assert.equal(reopened.state.evidenceGap, true)
    await reopened.close()

    const corrupt = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8')) as Record<string, unknown>
    const firstAt = '2026-10-09T01:00:00+01:00'
    const lastAt = '2026-10-09T01:20:00+01:00'
    corrupt.evidenceGap = { firstAt, lastAt, acknowledgedAt: '2026-10-09T00:10:00Z' }
    await writeFile(`${file}.telemetry-index.json`, JSON.stringify(corrupt))
    await assert.rejects(openObservationFiles(file, 2, { present: false, value: undefined }), /invalid observation evidence gap record/)
    corrupt.evidenceGap = { firstAt, lastAt }
    await writeFile(`${file}.telemetry-index.json`, JSON.stringify(corrupt))
    const offset = await open()
    clock = start + 21 * 60_000
    await assert.rejects(offset.append(Array.from({ length: 6 }, (_, index) => record(index))), /queue is full/)
    assert.equal(offset.evidenceGapLastAt, new Date(clock).toISOString())
    await offset.close()
    const afterMinute = await open()
    assert.equal(afterMinute.evidenceGapLastAt, new Date(clock).toISOString())
    clock = start
    assert.equal(await afterMinute.acknowledgeEvidenceGap(), new Date(start + 21 * 60_000).toISOString())
    await afterMinute.close()
    corrupt.evidenceGap = { firstAt: new Date(start + 10_000).toISOString(), lastAt: new Date(start).toISOString() }
    await writeFile(`${file}.telemetry-index.json`, JSON.stringify(corrupt))
    await assert.rejects(openObservationFiles(file, 2, { present: false, value: undefined }), /invalid observation evidence gap record/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('openObservationFiles migrates pre-redactionPolicy segments while preserving tamper rejection', {
  category: 'unit',
  reason: 'Strengthened telemetry redaction rules shrink previously indexed segment records on decode; startup migration must verify raw sha256/bytes, rewrite redacted segments to redactionPolicy 2, clean stale segments, and still reject tampered indexes.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'observation-redaction-migration-'))
  try {
    const file = join(directory, 'control.json')
    const rawRecords = [
      {
        ...record(1),
        name: 'http Bearer raw-secret-token-value',
        attributes: {
          keep: 'ok',
          session_text: 'private transcript to redact',
          detail: 'Authorization: Bearer another-secret-token',
        },
      },
      record(2),
    ]
    const bytes = Buffer.from(JSON.stringify(rawRecords))
    const oldSha = createHash('sha256').update(bytes).digest('hex')
    await mkdir(`${file}.telemetry-segments`, { recursive: true })
    await writeFile(join(`${file}.telemetry-segments`, `${oldSha}.json`), bytes)
    const entries = rawRecords.map(item => ({
      key: createHash('sha256').update(telemetryRecordIdentity(item)).digest('hex'),
      bytes: telemetryRecordBytes(item),
      important: isImportantTelemetryRecord(item),
    }))
    await writeFile(`${file}.telemetry-index.json`, JSON.stringify({
      schemaVersion: 2,
      importantPolicy: 2,
      segments: [{ sha256: oldSha, entries }],
    }))

    const migrated = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.equal(migrated.count, 2)
    const records = await migrated.readRecords()
    assert.equal(records.length, 2)
    assert.equal(records[0]?.name, 'http Bearer [REDACTED]')
    assert.equal(records[0]?.attributes?.keep, 'ok')
    assert.equal(records[0]?.attributes?.session_text, undefined)
    assert.equal(records[0]?.attributes?.detail, 'Authorization: [REDACTED]')

    const upgradedManifest = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8')) as {
      importantPolicy?: number
      redactionPolicy?: number
      segments: Array<{ sha256: string }>
    }
    assert.equal(upgradedManifest.importantPolicy, 2)
    assert.equal(upgradedManifest.redactionPolicy, 2)
    assert.notEqual(upgradedManifest.segments[0]?.sha256, oldSha)
    const segmentFiles = await readdir(`${file}.telemetry-segments`)
    assert.deepEqual(segmentFiles, [`${upgradedManifest.segments[0]!.sha256}.json`])

    const reopened = await openObservationFiles(file, 2, { present: false, value: undefined })
    assert.equal((await reopened.readRecords()).length, 2)

    const tamperedFile = join(directory, 'tampered.json')
    await mkdir(`${tamperedFile}.telemetry-segments`, { recursive: true })
    await writeFile(join(`${tamperedFile}.telemetry-segments`, `${oldSha}.json`), bytes)
    const tamperedEntries = entries.map((item, idx) => idx === 0 ? { ...item, bytes: item.bytes + 1 } : item)
    await writeFile(`${tamperedFile}.telemetry-index.json`, JSON.stringify({
      schemaVersion: 2,
      importantPolicy: 2,
      segments: [{ sha256: oldSha, entries: tamperedEntries }],
    }))
    await assert.rejects(
      openObservationFiles(tamperedFile, 2, { present: false, value: undefined }),
      /observation segment index differs from records/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
