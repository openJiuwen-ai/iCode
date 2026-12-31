// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '../../../../business/domain/data-platform/src/client/hash.js'
import { buildRollbackUnit, readPreRollbackCache, rollbackIdFor, supersededTurns, writePreRollbackCache } from '../../../../business/domain/data-platform/src/client/archive.js'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { codeChangeGeneratedAt, EMPTY_GENERATED_AT, generateCodeChange, unifiedDiff } from '../../../../business/domain/data-platform/src/client/code-change.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { initialCursor, readTrajectoryWindow } from '../../../../business/domain/data-platform/src/client/trajectory.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


const silentLogger = { info() {}, warn() {}, error() {} }

const STAMP = '2026-09-28T08:00:00Z'

const eventText = (...lines: unknown[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n'

const message = (turn: number) => ({
  type: 'message',
  role: 'assistant',
  message_id: `m-${turn}`,
  contents: [{ type: 'text', text: `turn ${turn}` }],
  additional_properties: { _chrys_created_at: `2026-09-28T0${turn}:00:00.000Z`, _excluded: false, _group: `g-${turn}` },
})

caseTest('code-change document renders create/modify/delete, marks binary and never leaks absolute paths', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-code-change-'))
  try {
    const mutationsDir = join(root, 'mutations')
    await mkdir(mutationsDir, { recursive: true })
    const put = async (value: string | Buffer) => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
      const sha = sha256Hex(bytes)
      await writeFile(join(mutationsDir, sha), bytes)
      return sha
    }
    const created = await put('hello\nworld\n')
    const before = await put('a\nb\nc\n')
    const after = await put('a\nB\nc\nd\n')
    const gone = await put('gone\n')
    const binBefore = await put(Buffer.from([0x00, 0x01, 0x02, 0x00]))
    const binAfter = await put(Buffer.from([0x00, 0x09, 0x00]))

    const repo = 'D:\\repo'
    const relativePath = (path: string) => (path.startsWith(repo) ? path.slice(repo.length + 1).replace(/\\/g, '/') : undefined)
    const input = {
      sessionId: 'sess-1', scope: 'session' as const, mutationsDir, generatedAt: '2026-09-28T08:00:00.000Z', relativePath,
      mutations: [
        { path: join(repo, 'src', 'new.ts'), operation: 'create', provenance: 'proven', afterHash: created },
        { path: join(repo, 'src', 'mod.ts'), operation: 'modify', provenance: 'proven', beforeHash: before, afterHash: after },
        { path: join(repo, 'src', 'old.ts'), operation: 'delete', beforeHash: gone },
        { path: join(repo, 'src', 'bin.dat'), operation: 'modify', beforeHash: binBefore, afterHash: binAfter },
        { path: join(repo, 'src', 'noop.ts'), operation: 'modify', beforeHash: before, afterHash: before },
      ],
    }
    const result = await generateCodeChange(input)
    const document = result.document
    checkpoint.deepEqual(document.files.map(file => file.path), ['src/bin.dat', 'src/mod.ts', 'src/new.ts', 'src/old.ts'], '按路径稳定排序，净零文件被省略')
    const byPath = new Map(document.files.map(file => [file.path, file]))
    checkpoint.equal(byPath.get('src/new.ts')!.operation, 'create')
    checkpoint.equal(byPath.get('src/new.ts')!.beforeSha256, undefined, 'create 没有 before 正文')
    checkpoint.match(byPath.get('src/new.ts')!.diff, /\n\+hello\n/)
    checkpoint.equal(byPath.get('src/old.ts')!.operation, 'delete')
    checkpoint.equal(byPath.get('src/old.ts')!.afterSha256, undefined)
    checkpoint.match(byPath.get('src/old.ts')!.diff, /\n-gone\n/)
    checkpoint.equal(byPath.get('src/mod.ts')!.operation, 'modify')
    checkpoint.ok(byPath.get('src/bin.dat')!.binary, '含 NUL 的正文标 binary')
    checkpoint.equal(byPath.get('src/bin.dat')!.diff, '', 'binary 不生成 diff 正文')
    checkpoint.equal(byPath.get('src/bin.dat')!.beforeSha256, binBefore)
    checkpoint.equal(document.summary.files, 4)
    checkpoint.equal(document.summary.added, 4, 'create 2 行 + modify 2 行新增')
    checkpoint.equal(document.summary.removed, 2, 'modify 1 行 + delete 1 行删除')
    checkpoint.equal(JSON.stringify(document).includes('D:'), false, '绝不写绝对路径')
    checkpoint.deepEqual((await generateCodeChange(input)).bytes, result.bytes)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a path that cannot be made repository-relative is recorded as a path digest', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-code-change-digest-'))
  try {
    const mutationsDir = join(root, 'mutations')
    await mkdir(mutationsDir, { recursive: true })
    const bytes = Buffer.from('secret\n')
    const sha = sha256Hex(bytes)
    await writeFile(join(mutationsDir, sha), bytes)
    const absolute = 'C:\\elsewhere\\x.ts'
    const { document } = await generateCodeChange({
      sessionId: 'sess-digest', scope: 'session', mutationsDir, generatedAt: '2026-09-28T08:00:00.000Z', relativePath: () => undefined,
      mutations: [{ path: absolute, operation: 'create', afterHash: sha }],
    })
    checkpoint.equal(document.files[0].path, `sha256:${sha256Hex(absolute)}`, '无法映射到仓库相对路径时记路径摘要')
    checkpoint.equal(JSON.stringify(document).includes('C:'), false, '摘要代替绝对路径')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('unified diff keeps standard headers, hunks and the no-newline marker', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const diff = unifiedDiff('src/a.ts', 'a\nb\nc\nd\ne\nf\ng\n', 'a\nb\nC\nd\ne\nf\ng\n')
  checkpoint.match(diff, /^--- a\/src\/a\.ts\n\+\+\+ b\/src\/a\.ts\n@@ -\d+,\d+ \+\d+,\d+ @@\n/)
  checkpoint.match(diff, /\n-c\n\+C\n/)
  checkpoint.match(unifiedDiff('x', 'one', 'one\ntwo\n'), /\\ No newline at end of file/)
  checkpoint.equal(unifiedDiff('x', 'same\n', 'same\n'), '')
})

caseTest('the trajectory reader treats a branch switch as a rollback signal and bumps the generation', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-rollback-detect-'))
  try {
    const file = join(root, 'events.jsonl')
    const content = eventText(
      { schema_version: 1, event_id: 'e1', sequence: 1, event_type: 'turn.started', branch_id: 'b1', occurred_at: STAMP, payload: { turn_number: 1 } },
      { schema_version: 1, event_id: 'e2', sequence: 2, event_type: 'turn.finished', branch_id: 'b1', occurred_at: STAMP, payload: {} },
      {
        schema_version: 1, event_id: 'e3', sequence: 3, event_type: 'session.rollback', branch_id: 'b1', occurred_at: STAMP,
        payload: { new_branch_id: 'b2', old_branch_id: 'b1', superseded_from_sequence: 10, superseded_to_sequence: 20, target_turn_id: 't1' },
      },
      { schema_version: 1, event_id: 'e4', sequence: 4, event_type: 'branch.superseded', branch_id: 'b1', occurred_at: STAMP, payload: { target_turn_id: 't1' } },
      { schema_version: 1, event_id: 'e5', sequence: 5, event_type: 'turn.started', branch_id: 'b2', occurred_at: STAMP, payload: { turn_number: 2 } },
    )
    await writeFile(file, content)
    const result = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(result.window!.rollbacks.length, 1)
    const signal = result.window!.rollbacks[0]
    checkpoint.equal(signal.newBranchId, 'b2')
    checkpoint.equal(signal.oldBranchId, 'b1')
    checkpoint.equal(signal.supersededFromSequence, 10, 'branch.superseded 的部分载荷不得覆盖已给出的区间')
    checkpoint.equal(signal.supersededToSequence, 20)
    checkpoint.equal(signal.targetTurnId, 't1')
    checkpoint.equal(signal.atSequence, 5, '以分支真正切换的事件行为准')
    checkpoint.equal(result.cursor.branchId, 'b2', '游标带走当前分支')
    checkpoint.equal(result.cursor.generation, 1, '分支切换按重置语义递增代际')
    checkpoint.equal(result.cursor.lastByteOffset, Buffer.byteLength(content), '回滚只追加，字节偏移不重置')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('rollback derivation slices superseded turns and inverts the code change from the pre-rollback snapshot', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const document = {
    state: {
      chrys_trajectory: { turns: { '1': { turn_id: 't1', started_sequence: 1 }, '2': { turn_id: 't2', started_sequence: 10 }, '3': { turn_id: 't3', started_sequence: 20 } } },
      messages: [message(1), message(2), message(3)],
    },
  }
  const superseded = supersededTurns(document, 10)
  checkpoint.deepEqual(superseded.map(turn => turn.turnNumber), [2, 3], 'started_sequence >= 10 的轮次被超越')
  checkpoint.equal(superseded[0].turnId, 't2')
  checkpoint.equal(rollbackIdFor('sess-1', 'b1', 'b2', 3, 1), sha256Hex('sess-1:b1:b2:3:1'), 'rollbackId 稳定派生')
})

caseTest('a captured session emits an archive unit; a branch switch emits a rollback unit whose paths stay repository-relative; re-enqueue adds nothing', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-rollback-e2e-'))
  try {
    const repository = join(root, 'repo')
    await mkdir(join(repository, 'src'), { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    const aPath = join(repository, 'src', 'a.ts')
    await writeFile(aPath, 'a1\n')
    const bPath = join(repository, 'src', 'b.ts')
    await writeFile(bPath, 'b1\n')

    const sessionsRoot = join(root, 'sessions')
    const sessionId = '52a7cfd4-ee24-41e7-9f4a-bba434bb8ab6'
    const sessionDir = join(sessionsRoot, sessionId)
    const mutationsDir = join(sessionDir, 'mutations')
    const trajectoryDir = join(sessionDir, 'trajectory')
    await mkdir(mutationsDir, { recursive: true })
    await mkdir(trajectoryDir, { recursive: true })
    const put = async (value: string) => {
      const bytes = Buffer.from(value)
      const sha = sha256Hex(bytes)
      await writeFile(join(mutationsDir, sha), bytes)
      return sha
    }
    const H_A1 = await put('a1\n')
    const H_A2 = await put('a2\n')
    const H_B1 = await put('b1\n')

    const meta = { session_id: sessionId, schema_version: 1, message_count: 3, primary_cwd: repository }
    const sessionA = {
      meta,
      state: {
        turn_counter: 3,
        messages: [message(1), message(2), message(3)],
        chrys_trajectory: { turns: { '1': { turn_id: 't1', started_sequence: 1 }, '2': { turn_id: 't2', started_sequence: 10 }, '3': { turn_id: 't3', started_sequence: 20 } } },
        chrys_mutations: {
          turns: [
            { turn_id: 1, mutations: [{ path: aPath, operation: 'create', source: 'write_file', provenance: 'proven', after_hash: H_A1, timestamp: 1780000000.5 }] },
            { turn_id: 3, mutations: [
              { path: aPath, operation: 'modify', source: 'write_file', provenance: 'proven', before_hash: H_A1, after_hash: H_A2, timestamp: 1780000100.25 },
              { path: bPath, operation: 'create', source: 'write_file', provenance: 'proven', after_hash: H_B1, timestamp: 1780000101.5 },
            ] },
          ],
        },
      },
    }
    const baselineEvents = [
      { schema_version: 1, event_id: 'e1', sequence: 1, event_type: 'session.started', branch_id: 'b1', occurred_at: STAMP, payload: {} },
      { schema_version: 1, event_id: 'e2', sequence: 2, event_type: 'turn.started', branch_id: 'b1', occurred_at: STAMP, payload: { turn_number: 1 } },
      { schema_version: 1, event_id: 'e3', sequence: 3, event_type: 'turn.finished', branch_id: 'b1', occurred_at: STAMP, payload: {} },
    ]
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify(sessionA))
    await writeFile(join(trajectoryDir, 'events.jsonl'), eventText(...baselineEvents))

    const dataDir = join(root, 'data')
    const store = new LocalStore({ dataDir, logger: silentLogger, clientVersion: 'test' })
    await store.initialize()
    const capture = new CapturePipeline({ dataDir, logger: silentLogger })
    await capture.initialize()

    const first = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(first.failures, [])
    const firstKinds = first.units.map(unit => unit.kind)
    checkpoint.equal(firstKinds.filter(kind => kind === 'session').length, 1)
    checkpoint.equal(firstKinds.filter(kind => kind === 'session-archive').length, 1)
    checkpoint.equal(firstKinds.includes('session-rollback'), false, '没有分支切换不得凭空产生回滚单元')
    const archive1 = first.units.find(unit => unit.kind === 'session-archive')!
    const archive1Payload = JSON.parse(archive1.payload) as { schema: string; branchId: string; snapshot: { sha256: string }; codeChange: { sha256: string; fileCount: number } }
    checkpoint.equal(archive1Payload.schema, 'session-archive/1.0')
    checkpoint.equal(archive1Payload.branchId, 'b1')
    checkpoint.equal(archive1Payload.codeChange.fileCount, 2, '会话归档覆盖本轮两处改动')
    const sessionUnit = first.units.find(unit => unit.kind === 'session')!
    const sessionSnapshot = JSON.parse(sessionUnit.payload).snapshot.sha256 as string
    checkpoint.equal(archive1Payload.snapshot.sha256, sessionSnapshot, '归档沿用会话单元的 session.json blob')
    checkpoint.deepEqual(archive1.blobs!.map(blob => blob.sha256).sort(), [archive1Payload.snapshot.sha256, archive1Payload.codeChange.sha256].sort())
    const cache = await readPreRollbackCache(dataDir, sessionId)
    checkpoint.equal(cache?.turnCounter, 3, '采集后写入回退前缓存')
    const repeat = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    const repeatArchive = repeat.units.find(unit => unit.kind === 'session-archive')!
    checkpoint.equal(
      (JSON.parse(repeatArchive.payload) as { codeChange: { sha256: string } }).codeChange.sha256,
      archive1Payload.codeChange.sha256,
      '同一 mutation 集合 → 代码变更字节稳定（不再随会话 mtime 抖动）',
    )
    const acceptedFirst = await store.enqueue(first.units)
    checkpoint.ok(acceptedFirst.accepted.length >= 2)

    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({
      meta,
      state: {
        turn_counter: 1,
        messages: [message(1)],
        chrys_trajectory: { turns: { '1': { turn_id: 't1', started_sequence: 1 } } },
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: aPath, operation: 'create', source: 'write_file', provenance: 'proven', after_hash: H_A1 }] }] },
      },
    }))
    await writeFile(join(trajectoryDir, 'events.jsonl'), eventText(...baselineEvents,
      {
        schema_version: 1, event_id: 'e4', sequence: 4, event_type: 'session.rollback', branch_id: 'b1', occurred_at: STAMP,
        payload: { new_branch_id: 'b2', old_branch_id: 'b1', superseded_from_sequence: 10, superseded_to_sequence: 20, target_turn_id: 't1' },
      },
      { schema_version: 1, event_id: 'e5', sequence: 5, event_type: 'turn.started', branch_id: 'b2', occurred_at: STAMP, payload: { turn_number: 2 } },
    ))

    const second = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(second.failures, [])
    const secondKinds = second.units.map(unit => unit.kind)
    checkpoint.equal(secondKinds.filter(kind => kind === 'session-rollback').length, 1)
    checkpoint.equal(secondKinds.filter(kind => kind === 'session-archive').length, 1)
    const rollback = second.units.find(unit => unit.kind === 'session-rollback')!
    const rollbackPayload = JSON.parse(rollback.payload) as {
      schema: string; rollbackId: string; fromTurn: number; toTurn: number
      oldBranchId?: string; newBranchId?: string; supersededFromSequence?: number
      superseded: { sha256: string }; codeChange: { sha256: string; fileCount: number }
    }
    checkpoint.equal(rollbackPayload.schema, 'session-rollback/1.0')
    checkpoint.equal(rollbackPayload.fromTurn, 3)
    checkpoint.equal(rollbackPayload.toTurn, 1)
    checkpoint.equal(rollbackPayload.oldBranchId, 'b1')
    checkpoint.equal(rollbackPayload.newBranchId, 'b2')
    checkpoint.equal(rollbackPayload.supersededFromSequence, 10)
    checkpoint.equal(rollbackPayload.rollbackId, rollbackIdFor(sessionId, 'b1', 'b2', 3, 1), 'rollbackId 幂等稳定')
    const supersededBlob = rollback.blobs!.find(blob => blob.sha256 === rollbackPayload.superseded.sha256)!
    const supersededDocument = JSON.parse(Buffer.from(supersededBlob.bytes).toString('utf8')) as {
      schema: string; turns: Array<{ turnNumber: number; turnId?: string }>
      messages: Array<{ contents: Array<{ text: string }> }>; keptCount: number; removedCount: number
    }
    checkpoint.equal(supersededDocument.schema, 'session-superseded/1.0')
    checkpoint.deepEqual(supersededDocument.turns.map(turn => turn.turnNumber), [2, 3], '轮次边界元数据来自 trajectory')
    checkpoint.equal(supersededDocument.turns[0].turnId, 't2')
    checkpoint.deepEqual(Object.keys(supersededDocument.turns[0]).sort(), ['turnId', 'turnNumber'], 'turns 不再承载消息（消息无逐条轮次标记）')
    checkpoint.equal(supersededDocument.keptCount, 1, '回退后保留 1 条消息')
    checkpoint.equal(supersededDocument.removedCount, 2, '被移除消息 = 回退前 3 - 回退后 1')
    checkpoint.deepEqual(supersededDocument.messages.map(m => m.contents[0].text), ['turn 2', 'turn 3'], '被超越的 turn 内容（消息）被单独归档，不再因缺少 _turn 而丢失')
    const codeBlob = rollback.blobs!.find(blob => blob.sha256 === rollbackPayload.codeChange.sha256)!
    const codeDocument = JSON.parse(Buffer.from(codeBlob.bytes).toString('utf8')) as {
      scope: string
      files: Array<{ path: string; operation: string; diff?: string; binary?: boolean; beforeSha256?: string; afterSha256?: string }>
    }
    checkpoint.equal(codeDocument.scope, 'rollback')
    checkpoint.deepEqual(codeDocument.files.map(file => file.path).sort(), ['src/a.ts', 'src/b.ts'], '被超越轮次写入的文件必须映射为仓库相对路径（不是不可逆摘要）')
    const createdInSuperseded = codeDocument.files.find(file => file.path === 'src/b.ts')!
    checkpoint.equal(createdInSuperseded.operation, 'delete', '回滚要撤销的是被超越轮次新建的文件')
    checkpoint.equal(createdInSuperseded.beforeSha256, H_B1)
    checkpoint.match(createdInSuperseded.diff ?? '', /^--- a\/src\/b\.ts$/m, 'diff 头同样用仓库相对路径')
    const changedInSuperseded = codeDocument.files.find(file => file.path === 'src/a.ts')!
    checkpoint.equal(changedInSuperseded.beforeSha256, H_A2)
    checkpoint.equal(changedInSuperseded.afterSha256, H_A1)
    const acceptedSecond = await store.enqueue(second.units)
    checkpoint.ok(acceptedSecond.accepted.length >= 2)

    const blobsDir = join(dataDir, 'staging', 'blobs')
    const blobCount = (await readdir(blobsDir)).length
    const beforePrepared = store.counts().prepared
    const replay = await store.enqueue(second.units)
    checkpoint.deepEqual(replay.accepted, [], '重复采集不得产生重复单元')
    checkpoint.equal(store.counts().prepared, beforePrepared, '重复入队不新增单元')
    checkpoint.equal((await readdir(blobsDir)).length, blobCount, '重复入队不新增正文对象')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-change generatedAt is content-derived from mutation timestamps (byte-stable)', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-generated-at-'))
  try {
    const mutationsDir = join(root, 'mutations')
    await mkdir(mutationsDir, { recursive: true })
    const put = async (value: string) => {
      const bytes = Buffer.from(value)
      const sha = sha256Hex(bytes)
      await writeFile(join(mutationsDir, sha), bytes)
      return sha
    }
    const before = await put('a\n')
    const after = await put('a\nb\n')
    const mutations = [{ path: 'D:\\repo\\src\\a.ts', operation: 'modify', beforeHash: before, afterHash: after, timestamp: 1780000000 }]

    checkpoint.equal(codeChangeGeneratedAt([]), EMPTY_GENERATED_AT, '空 mutation 集合 → 确定性空串')
    checkpoint.equal(
      codeChangeGeneratedAt([{ timestamp: 1780000000 }, { timestamp: 1780000100.25 }, { timestamp: 1780000050 }]),
      new Date(1780000100.25 * 1000).toISOString(),
      '取 mutation 集合里最晚的 timestamp',
    )
    checkpoint.equal(codeChangeGeneratedAt([{}]), EMPTY_GENERATED_AT, '全部缺 timestamp → 空串')

    const input = { sessionId: 'sess-stable', scope: 'session' as const, mutationsDir, mutations, generatedAt: codeChangeGeneratedAt(mutations), relativePath: () => undefined }
    const first = await generateCodeChange(input)
    const second = await generateCodeChange(input)
    checkpoint.deepEqual(second.bytes, first.bytes, '同一 mutation 集合 → 逐字节相同（内容寻址可去重）')
    checkpoint.equal(first.document.generatedAt, new Date(1780000000 * 1000).toISOString(), 'generatedAt 来自内容，不是墙钟')
    const changed = await generateCodeChange({ ...input, generatedAt: codeChangeGeneratedAt([{ timestamp: 1780000999 }]) })
    checkpoint.notDeepEqual(changed.bytes, first.bytes, '内容变化才改变字节')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('rollback superseded content is archived as a verified prefix difference, or rejected with an explicit reason', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-superseded-'))
  try {
    const dataDir = join(root, 'data')
    const mutationsDir = join(root, 'mutations')
    await mkdir(mutationsDir, { recursive: true })
    const sessionId = 'superseded-sess'
    const preDocument = {
      state: {
        messages: [message(1), message(2), message(3)],
        chrys_trajectory: { turns: { '1': { turn_id: 't1', started_sequence: 1 }, '2': { turn_id: 't2', started_sequence: 10 }, '3': { turn_id: 't3', started_sequence: 20 } } },
        chrys_mutations: { turns: [{ turn_id: 3, mutations: [{ path: 'D:\\repo\\src\\a.ts', operation: 'modify', source: 'write_file', provenance: 'proven', before_hash: 'a'.repeat(64), after_hash: 'b'.repeat(64) }] }] },
      },
    }
    await writePreRollbackCache(dataDir, { sessionId, turnCounter: 3, capturedAt: STAMP }, preDocument)
    const signal = { oldBranchId: 'b1', newBranchId: 'b2', supersededFromSequence: 10, atSequence: 5, occurredAt: STAMP }

    const built = await buildRollbackUnit({ dataDir, sessionId, mutationsDir, signal, currentDocument: { state: { messages: [message(1)] } }, relativePath: () => undefined })
    checkpoint.ok('unit' in built, '前缀成立时必须产出回滚单元')
    if ('unit' in built) {
      const payload = JSON.parse(built.unit.payload) as { superseded: { sha256: string } }
      const blob = built.unit.blobs!.find(item => item.sha256 === payload.superseded.sha256)!
      const document = JSON.parse(Buffer.from(blob.bytes).toString('utf8')) as { messages: Array<{ contents: Array<{ text: string }> }>; keptCount: number; removedCount: number }
      checkpoint.deepEqual(document.messages.map(m => m.contents[0].text), ['turn 2', 'turn 3'], '被移除消息全部归档（不因缺 _turn 丢失）')
      checkpoint.equal(document.keptCount, 1)
      checkpoint.equal(document.removedCount, 2)
    }

    const mismatched = await buildRollbackUnit({ dataDir, sessionId, mutationsDir, signal, currentDocument: { state: { messages: [message(1), message(9)] } }, relativePath: () => undefined })
    checkpoint.equal('unit' in mismatched, false, '前缀验算不通过不得产出单元')
    if ('reason' in mismatched) checkpoint.match(mismatched.reason, /前缀/, '显式给出前缀验算失败原因')

    const missing = await buildRollbackUnit({ dataDir, sessionId, mutationsDir, signal, currentDocument: { state: {} }, relativePath: () => undefined })
    checkpoint.equal('unit' in missing, false)
    if ('reason' in missing) checkpoint.match(missing.reason, /state\.messages/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
