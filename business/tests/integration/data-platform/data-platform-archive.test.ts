// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import {
  checkedSessionArchiveGet, checkedSessionArchivePut, checkedSessionRollbackPut,
} from '../../../../business/domain/data-platform/src/service/ingest.js'


const SESSION = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const sha = (char: string) => char.repeat(64)

caseTest('archive and rollback payloads are validated field by field', { category: 'unit', reason: 'Isolated payload validation; no runtime business flow is exercised.' }, () => {
  const snapshot = { sha256: sha('a'), size: 12345 }
  const codeChange = { sha256: sha('b'), size: 6789, fileCount: 4 }
  const capturedAt = '2026-09-28T08:00:00.000Z'

  checkpoint.deepEqual(
    checkedSessionArchivePut({ sessionId: SESSION, generation: 3, branchId: 'br-1', turn: 12, snapshot, codeChange, capturedAt }, 'user-1'),
    { sessionId: SESSION, generation: 3, branchId: 'br-1', turn: 12, snapshot, codeChange, capturedAt, userId: 'user-1' },
  )
  checkpoint.equal(
    checkedSessionArchivePut({ sessionId: SESSION, branchId: 'br-1', turn: 12, snapshot, codeChange, capturedAt }, 'user-1').generation,
    0,
    'generation 缺省为 0（与 session.put 同一口径）',
  )
  checkpoint.throws(() => checkedSessionArchivePut({ sessionId: SESSION, branchId: 'br-1', turn: 12, snapshot: { sha256: 'nope', size: 1 } }, 'u'), /snapshot\.sha256/)
  checkpoint.throws(() => checkedSessionArchivePut({ sessionId: SESSION, generation: 1, branchId: 'br-1', turn: 12, snapshot, codeChange: { sha256: sha('b'), size: 1 } }, 'u'), /codeChange\.fileCount/)
  checkpoint.throws(() => checkedSessionArchivePut({ sessionId: '../evil', branchId: 'br-1', turn: 12, snapshot, codeChange }, 'u'), /sessionId/)
  checkpoint.throws(() => checkedSessionArchivePut({ sessionId: SESSION, branchId: '', turn: 12, snapshot, codeChange }, 'u'), /branchId/)

  const rollback = { rollbackId: 'roll-1', sessionId: SESSION, occurredAt: capturedAt, fromTurn: 12, toTurn: 7, superseded: snapshot, codeChange }
  checkpoint.deepEqual(checkedSessionRollbackPut(rollback), {
    rollbackId: 'roll-1', sessionId: SESSION, occurredAt: capturedAt, fromTurn: 12, toTurn: 7, superseded: snapshot, codeChange,
  })
  checkpoint.equal(
    checkedSessionRollbackPut({ ...rollback, oldBranchId: 'old', newBranchId: 'new', supersededFromSequence: 120, supersededToSequence: 180 }).newBranchId,
    'new',
  )
  checkpoint.throws(() => checkedSessionRollbackPut({ ...rollback, fromTurn: 5, toTurn: 9 }), /toTurn/)
  checkpoint.throws(() => checkedSessionRollbackPut({ ...rollback, supersededFromSequence: 180, supersededToSequence: 120 }), /supersededToSequence/)
  checkpoint.throws(() => checkedSessionRollbackPut({ ...rollback, rollbackId: '' }), /rollbackId/)
  checkpoint.throws(() => checkedSessionRollbackPut({ ...rollback, superseded: { sha256: sha('c') } }), /superseded\.size/)

  checkpoint.deepEqual(checkedSessionArchiveGet({ sessionId: SESSION }), { sessionId: SESSION })
  checkpoint.throws(() => checkedSessionArchiveGet({ sessionId: 'a/b' }), /sessionId/)
})

caseTest('large UTF-8 superseded messages stream from cached snapshots into file-backed report bodies', { category: 'unit', reason: 'Real private files verify message byte boundaries, prefix validation and queue Blob delivery without a full-history production buffer.' }, async t => {
  const { mkdtemp, mkdir, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { writePreRollbackCache, stagePreRollbackCacheRaw } = await import('../../../domain/data-platform/src/client/archive.js')
  const { buildRollbackUnitFromFiles } = await import('../../../domain/data-platform/src/client/archive-stream.js')
  const { LocalStore } = await import('../../../domain/data-platform/src/client/store.js')
  const root = await mkdtemp(join(tmpdir(), 'stream-rollback-')); t.after(() => rm(root, { recursive: true, force: true }))
  const kept = { type: 'message', contents: [{ type: 'text', text: '原消息 😀' }] }, removed = { type: 'message', contents: [{ type: 'text', text: '中文😀'.repeat(200000) }] }
  const before = { meta: { session_id: SESSION, schema_version: 1 }, state: { messages: [kept, removed], chrys_trajectory: { turns: { '2': { turn_id: 'turn-2', started_sequence: 100 } } } } }
  const after = { ...before, state: { ...before.state, messages: [kept] } }, meta = { sessionId: SESSION, turnCounter: 2, capturedAt: '2026-11-07T01:00:00.000Z' }
  await writePreRollbackCache(root, meta, before)
  const currentFile = await stagePreRollbackCacheRaw(root, { ...meta, turnCounter: 1 }, (async function* () { yield Buffer.from(JSON.stringify(after)) })())
  await mkdir(join(root, 'mutations'))
  const built = await buildRollbackUnitFromFiles({ dataDir: root, sessionId: SESSION, mutationsDir: join(root, 'mutations'), currentFile, signal: { atSequence: 101, oldBranchId: 'old', newBranchId: 'new', supersededFromSequence: 100, occurredAt: '2026-11-07T01:01:00.000Z' }, relativePath: () => undefined })
  if (!('unit' in built)) throw new Error(built.reason)
  const body = built.unit.fileBlobs![0]!, document = JSON.parse(await readFile(body.path, 'utf8'))
  checkpoint.deepEqual(document.messages, [removed]); checkpoint.equal(document.keptCount, 1); checkpoint.equal(document.removedCount, 1)
  const store = new LocalStore({ dataDir: root, logger: { info() {}, warn() {}, error() {} }, clientVersion: 'test' }); await store.initialize()
  const queued = await store.enqueue([built.unit]); checkpoint.equal(queued.accepted.length, 1)
  const upload = await store.blobUploadBody(body.sha256)
  checkpoint.ok(upload instanceof Blob); checkpoint.equal(upload.size, body.sizeBytes)
  checkpoint.equal(JSON.parse(await upload.text()).messages[0].contents[0].text, removed.contents[0]!.text)
})
