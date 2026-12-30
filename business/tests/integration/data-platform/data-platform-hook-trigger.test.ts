// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { ICODE_HOOK_EVENT_ACTION, readIcodeHookEvent, recordIcodeHookEvent } from '../../../../business/domain/data-platform/src/client/hook-event.js'
import { GIT_COMMIT_ACTION, readGitCommitDelivery, settleCommitBySha, sweepCommits, type SweepInput } from '../../../../business/domain/code-attribution/src/client/git-settlement.js'
import { ensureIndexCoverage, indexCoverageSnapshot } from '../../../../business/domain/code-attribution/src/client/mutation-index.js'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { MutationIndex, sha256Hex } from '../../../../business/domain/code-attribution/src/client/adoption.js'
import { checkedCommand } from '../../../../business/domain/code-attribution/src/contract.js'
import { LocalStore as AttributionStore } from '../../../../business/domain/code-attribution/src/client/store.js'
import { EvidenceUploader } from '../../../../business/domain/code-attribution/src/client/evidence-uploader.js'
import type { Transport as AttributionTransport } from '../../../../business/domain/code-attribution/src/client/transport.js'
import { catFileBatch, commitAddedRanges, commitDetails, GitUnavailableError, parseAddedRanges, parseCommitDetails, remoteUrl, resolveRepository, stagedEntries, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { discoverSessionRepository } from '../../../../business/domain/data-platform/src/client/hook-registration.js'
import { CODEHUB_NOTES_COMMIT_MESSAGE, sessionAttestationId, writeCommitAuthorshipNote } from '../../../../business/domain/code-attribution/src/client/git-notes.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { discoverContainingRepositories, discoverRepositoryRoot } from '@icode-teams/internal-data-tools/repository-discovery'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


interface DeliveredEvidenceUnit {
  kind: 'commit' | 'adoption'
  payload: Record<string, any>
}

async function collectEvidence(dataDir: string): Promise<DeliveredEvidenceUnit[]> {
  const logger = { info() {}, warn() {}, error() {} }
  const store = new AttributionStore({ dataDir, logger })
  await store.initialize()
  const delivered: DeliveredEvidenceUnit[] = []
  const transport = {
    putRepository: async () => ({}),
    putCommit: async (_call: unknown, payload: Record<string, unknown>) => { delivered.push({ kind: 'commit', payload }); return {} },
    putAdoption: async (_call: unknown, payload: Record<string, unknown>) => { delivered.push({ kind: 'adoption', payload }); return {} },
  } as unknown as AttributionTransport
  const uploader = new EvidenceUploader({ dataDir, store, transport, logger })
  await uploader.initialize()
  await uploader.drainEvidence((async () => ({})) as unknown as CallClientPlugin, [])
  return delivered
}

caseTest('evidence survives upload refusal and process restart until the complete handoff succeeds', {
  category: 'unit', reason: 'Exercises the durable handoff from an older claimed file through a refused upload queue and a restarted reader.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-evidence-replay-'))
  try {
    const logger = { info() {}, warn() {}, error() {} }
    const store = new AttributionStore({ dataDir, logger })
    await store.initialize()
    const attempted: string[] = []
    const refusingTransport = {
      putRepository: async () => ({}),
      putCommit: async () => { attempted.push('commit'); return {} },
      putAdoption: async () => { attempted.push('adoption'); throw new Error('upload refused') },
    } as unknown as AttributionTransport
    const uploader = new EvidenceUploader({ dataDir, store, transport: refusingTransport, logger })
    await uploader.initialize()
    const directory = join(dataDir, 'evidence', 'claimed')
    const commit = { sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) }
    const actor = { name: 'author', email: 'local@example.invalid', at: new Date().toISOString() }
    const record = { kind: 'post_commit', repositoryIdentity: 'repository', commit, author: actor, committer: actor, items: [{ path: 'a.ts' }] }
    await writeFile(join(directory, 'record.json'), JSON.stringify(record))
    await uploader.drainEvidence((async () => ({})) as unknown as CallClientPlugin, [])
    checkpoint.deepEqual(attempted, ['commit', 'adoption'])
    checkpoint.deepEqual(await readdir(directory), ['record.json'])
    checkpoint.deepEqual((await collectEvidence(dataDir)).map(unit => unit.kind), ['commit', 'adoption'])
    checkpoint.deepEqual(await readdir(directory), [])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

const readJournal = async (dataDir: string): Promise<Array<Record<string, unknown>>> => {
  const dir = join(dataDir, 'journal', 'inbox')
  const names = await readdir(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
    throw error
  })
  return Promise.all(names.filter(name => name.endsWith('.json')).sort()
    .map(async name => JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>))
}

interface EvidenceRecord {
  schema: number
  kind: string
  at: string
  hookVersion: string
  repositoryIdentity: string
  commit: { sha: string; parentSha?: string; treeSha: string }
  author: { name: string; email: string; at: string }
  committer: { name: string; email: string; at: string }
  items: Array<{ path: string; sessionId: string; match: string; evidenceQuality: string; timePrecision?: string; adoptedLines: number }>
  totals: { matchedFiles: number; adoptedLines: number; unmatchedStagedFiles: number }
  observation: { outcome: string; candidatesChecked: number; changedPaths: number; reason?: string }
  timeBasis: string
  evidenceOrigin: string
  digest: string
}

const readEvidence = async (dataDir: string): Promise<EvidenceRecord[]> => {
  const dir = join(dataDir, 'evidence', 'inbox')
  const names = await readdir(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
    throw error
  })
  return Promise.all(names.filter(name => name.endsWith('.json')).sort()
    .map(async name => JSON.parse(await readFile(join(dir, name), 'utf8')) as EvidenceRecord))
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false)

const git = (cwd: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
}

const revParse = (cwd: string, ref: string): string =>
  spawnSync('git', ['rev-parse', ref], { cwd, encoding: 'utf8' }).stdout.trim()

const initRepository = async (directory: string): Promise<RepositoryIdentity> => {
  await mkdir(directory, { recursive: true })
  git(directory, ['init', '--quiet'])
  git(directory, ['config', 'user.name', 'hook'])
  git(directory, ['config', 'user.email', 'hook@example.invalid'])
  git(directory, ['config', 'core.autocrlf', 'false'])
  git(directory, ['config', 'commit.gpgsign', 'false'])
  const repository = await resolveRepository(directory)
  if (!repository) throw new Error(`fixture repository unresolved: ${directory}`)
  return repository
}

const dirnameOf = (file: string): string => file.split(/[\\/]/).slice(0, -1).join('/')

const sessionDocumentOf = (sessionId: string, changed: string, content: string, tEnd: number = Date.now()): string => JSON.stringify({
  meta: { session_id: sessionId, schema_version: 1, message_count: 1, turn_count: 1, primary_cwd: join(dirnameOf(changed)) },
  state: {
    turn_counter: 1,
    messages: [],
    chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: sha256Hex(content), t_end: tEnd }] }] },
  },
})

const seedSessionDirectory = async (sessionsRoot: string, sessionId: string, changed: string, content: string): Promise<void> => {
  const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
}

const seedCandidate = async (index: MutationIndex, repository: RepositoryIdentity, path: string, content: string, sessionId = 'sess-1', sessionsRoot?: string): Promise<void> => {
  if (sessionsRoot !== undefined) await seedSessionDirectory(sessionsRoot, sessionId, join(repository.root, path), content)
  await index.replaceSession({
    sessionId, directory: sessionId, contentHash: `fixture:${sha256Hex(content)}`, sessionCreatedAt: Date.now() - 120_000,
    repositories: [{
      repository,
      entries: [{
        sessionId, turnNumber: 1, path, operation: 'create', source: 'write_file',
        afterHash: sha256Hex(content), provenance: 'proven', contested: false, contentUnavailable: false,
        tEnd: Date.now() - 120_000, timePrecision: 'mutation',
      }],
    }],
  })
}

caseTest('readIcodeHookEvent accepts only the dispatched action and rejects malformed events explicitly', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(ICODE_HOOK_EVENT_ACTION, 'data-platform.hook-event')
  checkpoint.deepEqual(
    readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: 'after_turn', payload: { a: 1 } }),
    { event: 'after_turn', payload: { a: 1 } },
  )
  checkpoint.deepEqual(
    readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: 'session_start', payload: null, auth: 'token-material' }),
    { event: 'session_start', payload: null, auth: 'token-material' },
  )
  checkpoint.equal(readIcodeHookEvent({ action: 'status' }), undefined)
  checkpoint.equal(readIcodeHookEvent({ action: 'data-platform.other' }), undefined)
  checkpoint.equal(readIcodeHookEvent(null), undefined)
  checkpoint.equal(readIcodeHookEvent('not-an-object'), undefined)
  checkpoint.equal(readIcodeHookEvent([1, 2, 3]), undefined)
  checkpoint.throws(() => readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION }), /event name/)
  checkpoint.throws(() => readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: '' }), /event name/)
  checkpoint.throws(() => readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: 'x'.repeat(129) }), /event name/)
  checkpoint.throws(() => readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: 7 }), /event name/)
  checkpoint.throws(() => readIcodeHookEvent({ action: ICODE_HOOK_EVENT_ACTION, event: 'ok', auth: 7 }), /auth/)
})

caseTest('recordIcodeHookEvent writes one whitelisted journal record and classifies trigger events', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-event-'))
  try {
    const dataDir = join(root, 'data')
    const outcome = await recordIcodeHookEvent({
      dataDir, event: 'after_turn',
      payload: {
        session_id: 'sess-1', turn: 3, cwd: 'D:\\work', status: 'ok', timestamp: '2026-03-01T10:00:00Z',
        tool: { call_id: 'call-1', kind: 'write_file', arguments: 'MUST NOT BE COPIED' },
        result: { failed: true, approval_rejected: false, rejection_source: 'user', body: 'MUST NOT BE COPIED' },
        transcript: 'MUST NOT BE COPIED',
      },
    })
    checkpoint.equal(outcome.trigger, true, 'after_turn 必须触发上报')
    checkpoint.equal(outcome.sessionId, 'sess-1')
    checkpoint.equal(outcome.cwd, 'D:\\work', '调用方要拿 cwd 去发现仓库')

    const records = await readJournal(dataDir)
    checkpoint.equal(records.length, 1, '一次事件只写一条 journal 记录')
    const record = records[0]
    checkpoint.deepEqual(Object.keys(record).sort(), ['at', 'kind', 'schema', 'sessionId'], '记录字段就是白名单本身')
    checkpoint.equal(record.schema, 1)
    checkpoint.equal(record.kind, 'after_turn')
    checkpoint.equal(record.at, '2026-03-01T10:00:00Z', '载荷时间戳直接作为记录时间')
    checkpoint.equal(record.sessionId, 'sess-1')
    checkpoint.equal(JSON.stringify(record).includes('MUST NOT BE COPIED'), false, '载荷正文不得进入 journal')
    for (const absent of ['transcript', 'event', 'source', 'hookVersion', 'cwd', 'status', 'turn', 'toolCallId', 'toolKind', 'failed', 'approvalRejected', 'rejectionSource']) {
      checkpoint.equal(Object.hasOwn(record, absent), false, `无读者的字段不得落盘：${absent}`)
    }

    for (const event of ['session_start', 'after_turn', 'session_end']) {
      const result = await recordIcodeHookEvent({ dataDir: join(root, `trigger-${event}`), event, payload: { session_id: 'sess-x' } })
      checkpoint.equal(result.trigger, true, `${event} 必须触发`)
      const written = await readJournal(join(root, `trigger-${event}`))
      checkpoint.equal(written.length, 1, `${event} 要留下 durable 的重试记录`)
    }
    const marker = await recordIcodeHookEvent({ dataDir: join(root, 'marker-before-turn'), event: 'before_turn', payload: { session_id: 'sess-x', turn: 2 } })
    checkpoint.equal(marker.trigger, false, 'before_turn 不得触发同步')
    checkpoint.equal((await readJournal(join(root, 'marker-before-turn'))).length, 0, 'before_turn 没有读者，不得落盘')
    for (const event of ['before_tool_call', 'after_tool_call', 'session_restored', 'manual']) {
      const result = await recordIcodeHookEvent({ dataDir: join(root, `observe-${event}`), event, payload: { session_id: 'sess-x' } })
      checkpoint.equal(result.trigger, false, `${event} 不得触发`)
      checkpoint.equal((await readJournal(join(root, `observe-${event}`))).length, 0, `${event} 没有读者，不得落盘`)
    }

    const anonymous = await recordIcodeHookEvent({ dataDir: join(root, 'anon'), event: 'session_end', payload: {} })
    checkpoint.equal(anonymous.sessionId, undefined)
    checkpoint.equal(anonymous.cwd, undefined, '载荷没有 cwd 时如实省略，调用方不猜路径')
    checkpoint.equal(anonymous.trigger, true)
    const anonymousRecord = (await readJournal(join(root, 'anon')))[0]
    checkpoint.equal(Object.hasOwn(anonymousRecord, 'sessionId'), false, '取不到会话 ID 时省略，不填占位')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('readGitCommitDelivery accepts only the dispatched action and rejects malformed events explicitly', {
  category: 'unit',
  reason: 'The post-commit delivery carries the registration-scoped action; an action-scoped reader keeps other host dispatches on the command surface.',
}, () => {
  checkpoint.equal(GIT_COMMIT_ACTION, 'code-attribution.git-commit')
  checkpoint.deepEqual(readGitCommitDelivery({ action: GIT_COMMIT_ACTION, event: 'post-commit' }), { event: 'post-commit' })
  checkpoint.equal(readGitCommitDelivery({ action: 'status' }), undefined)
  checkpoint.equal(readGitCommitDelivery({ action: ICODE_HOOK_EVENT_ACTION, event: 'after_turn' }), undefined)
  checkpoint.equal(readGitCommitDelivery(null), undefined)
  checkpoint.equal(readGitCommitDelivery('not-an-object'), undefined)
  checkpoint.throws(() => readGitCommitDelivery({ action: GIT_COMMIT_ACTION }), /event name/)
  checkpoint.throws(() => readGitCommitDelivery({ action: GIT_COMMIT_ACTION, event: '' }), /event name/)
  checkpoint.throws(() => readGitCommitDelivery({ action: GIT_COMMIT_ACTION, event: 7 }), /event name/)
})

caseTest('commitDetails separates a missing commit from a transient git failure', {
  category: 'unit',
  reason: 'Directly drives the git read primitive over a real repository (review P1 on cc037210): a missing or malformed sha is a deterministic not-a-commit (undefined), while any other git failure — a non-repository directory, a timeout, a permission error — must throw explicitly. Sharing the undefined return between the two made settlements terminalize transient failures as not_a_commit (durable, silently advancing the watermark and permanently dropping the observation evidence). Also pins the parser directly: a successful-but-malformed git log output (truncated fields or missing required fields) has no deterministic git error text behind it and must throw like a read failure instead of being read as not-a-commit (design 10 §4.1 leaves undefined only for deterministic object-missing errors).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-commit-details-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    await writeFile(join(repo, 'app.ts'), 'export const value = 1\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture'])
    const plain = join(root, 'plain')
    await mkdir(plain, { recursive: true })

    checkpoint.equal(await commitDetails(repo, '0'.repeat(40)), undefined, '对象缺失的 sha 是确定性不是提交')
    checkpoint.equal(await commitDetails(repo, 'zzz'), undefined, '坏 revision 是确定性不是提交')

    let thrown: unknown
    try {
      await commitDetails(plain, 'HEAD')
    } catch (error) {
      thrown = error
    }
    checkpoint.ok(thrown instanceof Error && /读取提交失败/.test(thrown.message), '非对象缺失类的 git 失败显式抛出（可重试，不终态化）')
    checkpoint.ok((await commitDetails(repo, 'HEAD')) !== undefined, '真实提交照常解析')

    checkpoint.throws(() => parseCommitDetails('garbage'), /输出不完整/, '分段不足的畸形输出显式抛出')
    checkpoint.throws(() => parseCommitDetails('\x00'.repeat(9)), /缺少必需字段/, '必需字段缺失的输出显式抛出')
    const parsed = parseCommitDetails(`${'a'.repeat(40)}\x00${'b'.repeat(40)}\x00${'c'.repeat(40)}\x00author\x00author@example.test\x002026-11-03T00:00:00+08:00\x00committer\x00committer@example.test\x002026-11-03T00:00:00+08:00`)
    checkpoint.deepEqual({ sha: parsed.sha, parentCount: parsed.parentCount, treeSha: parsed.treeSha }, { sha: 'a'.repeat(40), parentCount: 1, treeSha: 'c'.repeat(40) }, '完整输出照常解析')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failed session keeps a full match out of the terminal ring until healing re-selects', {
  category: 'unit',
  reason: 'Reproduces the reviewer scenario over a real repository and index (review P1 on 9d6c437): a history session whose indexed candidate matches every file, while the newer current session that actually produced the content fails collection (corrupt session.json) and is counted failed — pending=0, evicted=0, failed>0. The authoritative round may write the matched record (positive fact) but must not enter the terminal ring: the failed session\u2019s content is equally absent from the index, so candidate preference (latest tEnd) would re-select it once healed — and the ring excludes the sha from both new-commit enumeration and re-evaluation, freezing the stale attribution forever. After healing, the capture round must re-settle, re-select the current session and only then ring it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-failed-ring-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const sessionA = 'sess-a'
    const sessionB = 'b8c9d0e1-0000-4000-8000-000000000b0b'
    const content = 'export const failedRing = 1\n'
    const changed = join(repo, 'app.ts')
    const index = new MutationIndex(dataDir)
    await mkdir(join(sessionsRoot, sessionA), { recursive: true })
    await mkdir(join(sessionsRoot, shortSessionDirectory(sessionB)), { recursive: true })

    await seedCandidate(index, repository, 'app.ts', content, sessionA)
    await writeFile(join(sessionsRoot, shortSessionDirectory(sessionB), 'session.json'), '{corrupt json')
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: failed ring window'])
    const sha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const failedRound = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(failedRound.records, 1, 'matched 记录照常落盘（正结果事实，不因未穷尽而丢弃）')
    checkpoint.equal(failedRound.matched, 0, 'failed>0 的命中无终态资格（失败会话未入索引，穷尽判据不含 failed 会冻结过期归属）')
    const provisionalRecord = (await readEvidence(dataDir)).find(record => record.commit.sha === sha)
    checkpoint.equal(provisionalRecord?.items[0]?.sessionId, sessionA, '暂态归属落在已索引的旧候选上')
    checkpoint.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).matched, [], 'failed>0 的权威结算不得把命中写进 matched 终态环')

    const commitMs = Date.parse((await commitDetails(repo, sha))!.committer.at)
    await writeFile(join(sessionsRoot, shortSessionDirectory(sessionB), 'session.json'), sessionDocumentOf(sessionB, changed, content, commitMs))
    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionB, cwd: repo } })
    const capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    const round = await capture.capture({ sessionsRoot, scan: false })
    checkpoint.equal(round.outcome, 'captured')
    const delivered = await collectEvidence(dataDir)
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    delivered.push(...await collectEvidence(dataDir))
    const adoptionUnits = delivered
      .filter(unit => unit.kind === 'adoption')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === sha)
    checkpoint.equal(adoptionUnits.filter(payload => payload.items.some((item: Record<string, any>) => item.sessionId === sessionB)).length, 1,
      '失败会话愈合后重评自动改选当前会话（新 digest 记录取代暂态归属，无需人工 attribution.commit）')
    const healedState = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(healedState.matched, [], '提交仍在证据窗口内：改选后的完整命中先登记候补（证据完整性不早于窗口关闭）')
    checkpoint.ok((healedState.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === sha), '改选后的完整命中登记进环候补')

    const matured = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(matured.records, 1, '候补重结算写回同 digest 记录（inbox 已被上轮物化；上行幂等键含 digest，服务端按收据去重）')
    checkpoint.ok((JSON.parse(await readFile(stateFile, 'utf8')).matched as string[]).includes(sha), '索引穷尽且证据窗口关闭后的重结算才进终态环')

    const settled = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(settled.records, 0, '终态环吸收后不再重复结算')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an authoritative background round must not freeze a historical session: the current session lands after the sweep and the held candidate re-selects it automatically', {
  category: 'unit',
  reason: 'Reproduces the review P1 on a33c5d4 (found by Codex) over a real repository: a historical session A carries a candidate identical to the commit content, while the current session B regenerates the same content and commits mid-turn — B\u2019s session.json still holds the older, unrelated content. The background authoritative round sees every on-disk session indexed, stat-quiet and generation-consistent, settles matched to A, and used to ring it; B\u2019s later after_turn evidence could then never re-select it (both enumerations skip ringed shas, so only a manual attribution.commit would correct it). The complete match must stay a held candidate while the commit is inside the evidence window (tau+W): the next authoritative round re-captures B by source stat, re-settles with the current snapshot, re-selects B with a new digest, and only a round past the window admits the terminal ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-late-session-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const sessionB = 'c5e26000-0000-4000-8000-0000000000b4'
    const content = 'export const lateSession = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(join(sessionsRoot, sessionA), { recursive: true })
    const directoryB = join(sessionsRoot, shortSessionDirectory(sessionB))
    await mkdir(directoryB, { recursive: true })
    await seedCandidate(index, repository, 'app.ts', content, sessionA)
    await writeFile(join(directoryB, 'session.json'), sessionDocumentOf(sessionB, join(root, 'outside', 'b.txt'), 'unrelated\n'))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: late session'])
    const commitSha = revParse(repo, 'HEAD')
    const commitMs = Date.parse((await commitDetails(repo, commitSha))!.committer.at)
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const ringOf = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>

    const background = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(background.matched, 1, '完整命中且持久（终态计数）')
    checkpoint.equal((await readEvidence(dataDir))[0].items[0].sessionId, sessionA, '当前快照下只能命中历史会话（B 的 mutation 尚未落盘）')
    const stateOne = await ringOf()
    checkpoint.deepEqual(stateOne.matched, [], '「磁盘快照已覆盖」不等于「证据完整」：窗口内的命中不得进环（环排除一切重评）')
    checkpoint.ok((stateOne.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '窗口内的完整命中登记进环候补')

    await writeFile(join(directoryB, 'session.json'), sessionDocumentOf(sessionB, changed, content, commitMs))
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.records, 1, '晚到证据产出新 digest 记录（归属改选：items 不同）')
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 2, '暂态与改选两条记录并列：服务端按 observed_at 取最新')
    checkpoint.ok(records.some(record => record.items[0]?.sessionId === sessionB), '自动枚举改选当前会话（无需人工 attribution.commit）')
    const stateTwo = await ringOf()
    checkpoint.deepEqual(stateTwo.matched, [], '改选后的命中仍在证据窗口内：继续候补')
    checkpoint.ok((stateTwo.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '候补保留到证据窗口关闭')

    const matured = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(matured.records, 0, '候补重结算同 digest：duplicate 不产新记录')
    checkpoint.ok(((await ringOf()).matched as string[]).includes(commitSha), '证据窗口关闭后才把改选后的归属写进终态环')
    const settled = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(settled.records, 0, '终态环吸收后不再重复结算')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the ring admission re-probes source stats inside the index write gate: a session growing while the sweep waits for the gate cannot be ringed', {
  category: 'unit',
  reason: 'Reproduces the review P1 on a33c5d4 (found by iCode) over a real repository: the ring admission used to probe source stats before acquiring the index write serialization gate. An external session.json write (iCode appending a mutation) landing while the sweep waits for the gate changes neither the ledger nor the index generation, so both the stat probe and the generation check read clean and the stale attribution enters the terminal ring. The probe must run inside the gate, immediately before the state write: the fixture writes the grown session at the gate boundary and the round must hold the ring instead.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-stat-gate-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '6a8e0000-0000-4000-8000-0000000000c5'
    const content = 'export const statGate = 1\n'
    const changed = join(repo, 'app.ts')
    const tEnd = Date.now() - 60_000
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content, tEnd))
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: stat gate'])
    const commitSha = revParse(repo, 'HEAD')
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    const grownDocument = JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 2, turn_count: 2, primary_cwd: join(dirnameOf(changed)) },
      state: {
        turn_counter: 2,
        messages: [],
        chrys_mutations: { turns: [
          { turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: sha256Hex(content), t_end: tEnd }] },
          { turn_id: 2, mutations: [{ path: join(root, 'outside', 'extra.txt'), operation: 'create', source: 'write_file', after_hash: sha256Hex('extra\n'), t_end: Date.now() }] },
        ] },
      },
    })
    const sessionFile = join(directory, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const realExclusion = index.withIndexWriteExclusion.bind(index)
    let grew = false
    index.withIndexWriteExclusion = async work => {
      if (!grew) {
        grew = true
        writeFileSync(sessionFile, grownDocument)
      }
      return await realExclusion(work)
    }
    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '等门期间的会话增长对门外核对不可见：门内复核必须扣住终态环')
    checkpoint.ok((stateOne.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '被扣住的完整命中登记进环候补')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a held candidate whose evidence write failed is not parked by an unchanged index generation: the next round retries and lands the record', {
  category: 'unit',
  reason: 'Guards the held-candidate retry rule (10 §3.7/§4.1): a candidate inside the evidence window only records its snapshot generation when the evidence actually landed, so an unchanged generation parks it until the window closes. A transient inbox failure must clear the generation again — otherwise the failed round itself would suppress the retry it needs (the commit would wait out tau+W with no record on disk).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-held-write-failure-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    const content = 'export const heldRetry = 1\n'
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: held retry'])
    const commitSha = revParse(repo, 'HEAD')
    await seedCandidate(index, repository, 'app.ts', content, 'sess-held', sessionsRoot)
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const heldOf = async (): Promise<Array<{ sha: string; generation?: number }>> =>
      (JSON.parse(await readFile(stateFile, 'utf8')) as { ringHeld?: Array<{ sha: string; generation?: number }> }).ringHeld ?? []

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    checkpoint.equal(first.records, 1, '正结果记录落盘')
    checkpoint.ok((await heldOf()).some(item => item.sha === commitSha), '窗口内的命中登记进环候补')

    const inboxDir = join(dataDir, 'evidence', 'inbox')
    for (const name of await readdir(inboxDir)) await rm(join(inboxDir, name))

    await seedCandidate(index, repository, 'other.ts', 'export const other = 1\n', 'sess-other', sessionsRoot)
    const failing = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, inboxMaxEntries: 0 })
    checkpoint.equal(failing.unwritten, 1, '写失败显式计数')
    checkpoint.equal(failing.matched, 0, '记录未落盘的命中不算持久')
    checkpoint.equal((await readEvidence(dataDir)).length, 0, '失败轮没有落任何记录')

    const generation = index.generation()
    const retry = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(index.generation(), generation, '本轮没有并发索引写入：候补只能靠「失败轮不登记代数」重新到期')
    checkpoint.equal(retry.unwritten, 0, '预算恢复后写成功')
    checkpoint.equal(retry.matched, 1, '写失败的轮次不得把候补停在「代数未变」——下一轮照常重结算')
    checkpoint.equal(retry.records, 1, '记录重新落盘')
    checkpoint.equal((await readEvidence(dataDir)).length, 1)
    checkpoint.deepEqual((JSON.parse(await readFile(stateFile, 'utf8')) as { matched: string[] }).matched, [], '仍在证据窗口内：不进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('merge commits produce no observation facts while their single-parent neighbours settle normally', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real temporary repository containing a no-ff merge: the multi-parent commit is counted and skipped without a record, while the single-parent commits around it produce their honest outcomes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-merge-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await writeFile(join(repo, 'a.ts'), 'export const a = 1\n')
    git(repo, ['add', 'a.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: base'])
    const baseSha = revParse(repo, 'HEAD')
    const branch = spawnSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    git(repo, ['checkout', '--quiet', '-b', 'feature'])
    await writeFile(join(repo, 'b.ts'), 'export const b = 2\n')
    git(repo, ['add', 'b.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: branch'])
    git(repo, ['checkout', '--quiet', branch])
    git(repo, ['merge', '--no-ff', '--quiet', 'feature', '-m', 'chore: merge'])
    const mergeSha = revParse(repo, 'HEAD')

    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(sweep.skippedMerge, 1, '多父（merge）提交必须跳过、不产观察事实')
    checkpoint.equal(sweep.matched, 0)
    checkpoint.equal(sweep.records, 2, '单父提交照常结算：无候选即如实阴性')

    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 2)
    checkpoint.ok(records.every(record => record.observation.outcome === 'no_candidates'))
    checkpoint.ok(records.every(record => record.commit.sha !== mergeSha), 'merge 提交不得产出任何观察事实')
    checkpoint.ok(records.some(record => record.commit.sha === baseSha), '根提交照常结算')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('commits authored by a non-local identity are skipped as foreign without observation facts', {
  category: 'unit',
  reason: 'Author-identity hygiene (10 §6-1) over a real temporary repository: a commit whose author and committer both differ from the local git user is counted and skipped, while the local user commits settle normally.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-foreign-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await writeFile(join(repo, 'mine.ts'), 'export const mine = 1\n')
    git(repo, ['add', 'mine.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: mine'])
    const mineSha = revParse(repo, 'HEAD')
    await writeFile(join(repo, 'theirs.ts'), 'export const theirs = 2\n')
    git(repo, ['add', 'theirs.ts'])
    git(repo, ['-c', 'user.name=other', '-c', 'user.email=other@x', 'commit', '--quiet', '-m', 'feat: theirs'])
    const theirsSha = revParse(repo, 'HEAD')

    git(repo, ['commit', '--quiet', '--allow-empty', '--author=hook <other@x>', '-m', 'same name, other author'])

    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(sweep.skippedForeignAuthor, 2, '本地 committer 或同名作者不能认领他人提交')
    checkpoint.equal(sweep.records, 1, '本地用户的提交照常结算')
    checkpoint.equal(sweep.matched, 0)

    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].commit.sha, mineSha)
    checkpoint.equal(records[0].author.name, 'hook')
    checkpoint.equal(records[0].observation.outcome, 'no_candidates')
    checkpoint.ok(records.every(record => record.commit.sha !== theirsSha), '协作者提交不得产出任何观察事实')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('missing Git identity preserves the local commit for retry outside the reevaluation window', {
  category: 'unit', reason: 'Uses a real HEAD reflog and persisted sweep cursor to exercise identity loss and recovery.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-missing-identity-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    git(repo, ['commit', '--allow-empty', '-m', 'local'])
    const sha = revParse(repo, 'HEAD')
    git(repo, ['config', 'user.email', ''])
    git(repo, ['config', 'user.name', ''])
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot)
    const args = { dataDir, sessionsRoot, version: '1.0.0', index: new MutationIndex(dataDir) }
    const sweep = { ...args, repositories: [{ repository }] }
    const first = await sweepCommits(sweep)
    checkpoint.match(first.failures[0]?.reason ?? '', /user.email/)
    checkpoint.equal(first.blockedBy, 'git-identity')
    checkpoint.equal(first.skippedForeignAuthor, 0)
    checkpoint.equal(first.watermarkSha, undefined)
    await checkpoint.rejects(settleCommitBySha({ ...args, repository, sha }), /user.email/)
    checkpoint.deepEqual(await readEvidence(dataDir), [])
    git(repo, ['config', 'user.email', 'hook@example.invalid'])
    const retry = await sweepCommits({ ...sweep, now: () => Date.now() + 24 * 60 * 60_000 })
    checkpoint.deepEqual(retry.failures, [])
    checkpoint.equal(retry.watermarkSha, sha)
    checkpoint.deepEqual((await readEvidence(dataDir)).map(record => record.commit.sha), [sha])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an authoritative negative stays deferred with reason index-incomplete while the lazy index has not exhausted the sessions', {
  category: 'unit',
  reason: 'Coverage honesty (10 §3.5) over a real temporary repository and session root: with a session that cannot be parsed, the sweep must not turn no-candidates into a complete negative — it writes deferred with the index-incomplete reason and the failed session stays visible for retry.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-coverage-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(join(sessionsRoot, 'broken-session'), { recursive: true })
    await writeFile(join(sessionsRoot, 'broken-session', 'session.json'), '{ not json')
    await writeFile(join(repo, 'app.ts'), 'export const value = 1\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture'])

    const index = new MutationIndex(dataDir)
    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(sweep.records, 1)
    checkpoint.equal(sweep.matched, 0)
    checkpoint.deepEqual(sweep.deferred, [], '仓库本身可读：不进仓库级延后')

    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].observation.outcome, 'deferred', '索引未穷尽时阴性结论只能是 deferred')
    checkpoint.equal(records[0].observation.reason, 'index-incomplete')
    checkpoint.equal(records[0].observation.candidatesChecked, 0)
    checkpoint.equal(records[0].timeBasis, 'reflog')
    checkpoint.deepEqual(await index.failedSessions(), ['broken-session'], '解析失败的会话留待懒索引重试，不得标成已索引')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('repeated sweeps stay idempotent: matched shas enter the ring and equal digests never duplicate a record', {
  category: 'unit',
  reason: 'Drives the authoritative sweep three times over a real temporary repository: a matched sha is terminal (ring), an unchanged negative reproduces the same digest so the inbox key absorbs it, and a commit made after the repository first sweep is marked live.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-idempotent-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const content = 'export const value = 1\n'
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: matched'])
    const index = new MutationIndex(dataDir)
    await seedCandidate(index, repository, 'app.ts', content, 'sess-1', sessionsRoot)

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.matched, 1)
    checkpoint.equal(first.records, 1)
    const firstRecords = await readEvidence(dataDir)
    checkpoint.equal(firstRecords.length, 1)
    checkpoint.equal(firstRecords[0].evidenceOrigin, 'backfill', '仓库首次 sweep 之前的提交按回填标注')

    await writeFile(join(repo, 'other.ts'), 'export const other = 2\n')
    git(repo, ['add', 'other.ts'])
    git(repo, ['commit', '--quiet', '-m', 'chore: later'])
    const laterSha = revParse(repo, 'HEAD')
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.matched, 0, 'matched 是终态：sha 进环后不再重评')
    checkpoint.equal(second.records, 1, '新提交的阴性结论照常写出')
    const secondRecords = await readEvidence(dataDir)
    const later = secondRecords.find(record => record.commit.sha === laterSha)!
    checkpoint.equal(later.observation.outcome, 'no_candidates')
    checkpoint.equal(later.timeBasis, 'reflog')
    checkpoint.equal(later.evidenceOrigin, 'live', '首次 sweep 之后的提交按 live 标注')

    const third = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(third.records, 0, '同输入重复触发 → 同 digest → 不重复产出记录')
    checkpoint.equal(third.matched, 0)
    checkpoint.equal((await readEvidence(dataDir)).length, 2, '两条记录（matched + 阴性）到此为止')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a false negative heals: the commit settles no_candidates first, then a matched record with a new digest after the session reaches the index', {
  category: 'unit',
  reason: 'Drives the single-commit trigger and then a real capture round over the same repository: at the moment of the first settlement no session has landed on disk yet (the turn that produced the content flushes session.json only at after_turn, 10 §4.2), so the negative record is honest and durable; the session then lands, the round sweep re-evaluates the same commit into a matched record with a different digest (the server-side supersede input). Review P1 on a8de184d: without a configured session root the kernel now refuses to settle at all — "never read any session" must never become an authoritative negative.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-selfheal-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'b2c3d4e5-0000-4000-8000-00000000bbbb'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const turnEndedAt = Date.now()
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture'])
    const commitSha = revParse(repo, 'HEAD')
    await mkdir(sessionsRoot, { recursive: true })

    const index = new MutationIndex(dataDir)
    const first = await settleCommitBySha({ dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index })
    checkpoint.equal(first.outcome, 'no_candidates')
    checkpoint.equal(first.written, true, 'authoritative 触发的阴性结论照常写出，等待被新证据取代')
    checkpoint.equal(first.timeBasis, 'reflog')
    checkpoint.deepEqual(first.coverage, { pending: 0, failed: 0, evicted: 0 }, '会话根已配置、尚无会话目录：覆盖判定为空集（诚实阴性，非「未配置拒绝」）')
    const negative = (await readEvidence(dataDir))[0]
    checkpoint.equal(negative.observation.outcome, 'no_candidates')
    checkpoint.equal(negative.commit.sha, commitSha)

    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content, turnEndedAt))
    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    const capture = new CapturePipeline({ dataDir, logger: { info() {}, warn() {}, error() {} } })
    await capture.initialize()
    const outcome = await capture.capture({ sessionsRoot, scan: false })
    checkpoint.equal(outcome.outcome, 'captured')
    const delivered = await collectEvidence(dataDir)
    checkpoint.equal(delivered.filter(unit => unit.kind === 'commit').length, 1, '采集轮只物化已存在的阴性记录：采集不产生任何新结论')
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    delivered.push(...await collectEvidence(dataDir))

    const commitUnits = delivered.filter(unit => unit.kind === 'commit')
    checkpoint.equal(commitUnits.length, 2, '阴性记录与 matched 记录在同一次物化中并列')
    checkpoint.deepEqual(commitUnits.map(unit => unit.payload.observation.outcome).sort(), ['matched', 'no_candidates'],
      '重评后的结论是 matched：服务端按新 digest 更新 outcome、adoption 以新证据取代')
    checkpoint.equal(new Set(commitUnits.map(unit => unit.payload.idempotencyKey)).size, 2,
      '同一提交的两条记录必须以 digest 区分幂等键')
    const adoptionUnits = delivered.filter(unit => unit.kind === 'adoption')
    checkpoint.equal(adoptionUnits.length, 1, '只有 matched 记录带采纳条目')
    checkpoint.notEqual(adoptionUnits[0].payload.digest, negative.digest, '重评产出的是新 digest 记录')
    checkpoint.equal(adoptionUnits[0].payload.items[0].match, 'file_exact')
    checkpoint.equal((await readEvidence(dataDir)).length, 0, '两条记录都已被本轮认领物化')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an index-incomplete deferred does not advance the watermark: a backlog commit predating every session floor still settles to a final verdict once the lazy index catches up', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real repository with 17 session directories (one above the 16-per-round lazy-index budget, so the evidence session stays pending in round one) and the session floor placed after the commit, simulating pre-install/backlog commits no reeval window can cover (review P1 on a8de184d): round one may only write deferred (index-incomplete) and must not advance the watermark — the commit stays enumerated, and round two (clock beyond the reeval window, so only the recorded barrier floor can reach it) settles the final no_match whose digest differs from the deferred record only by outcome, so the evolution is not deduped away.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-index-incomplete-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const evidenceId = 'ffff0000-0000-4000-8000-00000000eeee'
    const committed = 'export const committed = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(join(sessionsRoot, shortSessionDirectory(evidenceId)), { recursive: true })
    await writeFile(join(sessionsRoot, shortSessionDirectory(evidenceId), 'session.json'),
      sessionDocumentOf(evidenceId, changed, 'export const different = 2\n'))
    for (let number = 0; number < 16; number += 1) {
      const decoyId = `dec${String(number).padStart(3, '0')}00000-0000-4000-8000-000000000000`
      await mkdir(join(sessionsRoot, shortSessionDirectory(decoyId)), { recursive: true })
      await writeFile(join(sessionsRoot, shortSessionDirectory(decoyId), 'session.json'),
        sessionDocumentOf(decoyId, join(root, 'outside', `d${number}.txt`), 'unrelated\n'))
    }
    await writeFile(changed, committed)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: backlog'])
    const commitSha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const floorAhead = Date.now() + 60_000
    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index })
    checkpoint.equal(first.records, 1, '非终态 deferred 记录照常落盘（服务端读作 undetermined）')
    checkpoint.equal(first.indexIncomplete, 1, '索引未穷尽的 deferred 显式计数（非终态，水位不越过）')
    checkpoint.equal(first.indexRepairs, 0)
    checkpoint.equal(first.matched, 0)
    const roundOne = await readEvidence(dataDir)
    checkpoint.equal(roundOne.length, 1)
    checkpoint.equal(roundOne[0].observation.outcome, 'deferred')
    checkpoint.equal(roundOne[0].observation.reason, 'index-incomplete')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(stateOne.watermarkMs, undefined, '水位不得越过非终态提交（评审 P1：越过即永久退出自动重评）')
    checkpoint.equal(typeof stateOne.barrierFloorMs, 'number', '无水位时以屏障位置留续跑下界（会话下界不含未索引会话）')

    const second = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(second.records, 1, '终态 no_match 新记录落盘：被挡下的提交仍被自动重评')
    checkpoint.equal(second.indexIncomplete, 0)
    const roundTwo = await readEvidence(dataDir)
    checkpoint.equal(roundTwo.length, 2, 'deferred 与终态两条记录并列：服务端按 observed_at 取最新')
    checkpoint.deepEqual(roundTwo.map(record => record.observation.outcome).sort(), ['deferred', 'no_match'])
    checkpoint.notEqual(roundTwo[0].digest, roundTwo[1].digest, 'digest 必须区分 deferred 与终态结论')
    checkpoint.ok(roundTwo.every(record => record.commit.sha === commitSha))
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof stateTwo.watermarkMs, 'number', '终态落定后水位推进')
    checkpoint.equal(stateTwo.barrierFloorMs, undefined, '水位推进即清除屏障下界')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a settlement that repairs a corrupted shard writes no verdict this round: the commit re-settles matched after the lazy index rebuilds the session', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real repository whose only shard is corrupted after the session was indexed (review P1 on a8de184d): coverage was complete before the load, and the in-load repair drops the session back to unindexed — writing the no_candidates the truncated read suggests would be a permanent wrong negative (server reads not_caused for an MR that actually carries adoption evidence). The settlement must abort (deferred, nothing written, watermark barrier), and the next round must rebuild the session and settle matched.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-shard-repair-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'c1d2e3f4-0000-4000-8000-00000000c0de'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture'])
    const commitSha = revParse(repo, 'HEAD')

    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.size, 1, '基线：候选已在索引里')
    await writeFile(join(dataDir, 'index', 'repos', repository.identity, 'paths', `${sha256Hex('app.ts').slice(0, 40)}.json`), '{corrupt')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.indexRepairs, 1, '结算中触发分片修复：显式计数')
    checkpoint.equal(first.records, 0, '修复中止本轮结论：不得写出任何记录')
    checkpoint.equal(first.unwritten, 0, '修复中止不是写失败（unwritten 保持 0）')
    checkpoint.equal(first.indexIncomplete, 0)
    checkpoint.deepEqual(await readEvidence(dataDir), [], 'inbox 无记录：把「读到一半的索引」写成 no_candidates 是持久的错误阴性')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(stateOne.watermarkMs, undefined, '修复中止挡住水位（下一轮重结算）')
    checkpoint.equal(typeof stateOne.barrierFloorMs, 'number', '无水位时的续跑下界留档')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.indexRepairs, 0)
    checkpoint.equal(second.records, 1, '懒索引重建会话后重结算：matched 记录落盘')
    checkpoint.equal(second.matched, 1)
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].observation.outcome, 'matched')
    checkpoint.equal(records[0].commit.sha, commitSha)
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof stateTwo.watermarkMs, 'number', '终态 matched 推进水位')
    checkpoint.equal(stateTwo.barrierFloorMs, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a session referencing two corrupted shards aborts the mid-repair settlement without a false negative: both shards are repaired by the cascade and the commit re-settles matched', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real repository whose indexed session references two corrupted shards while the settled commit only touches one of them (review P1 on 96d59240, found by Codex): repairing the first shard drops the session, and dropping it must not abort on the second corrupted shard — the old dropSession aborted on non-ENOENT errors, leaving the shard already removed while the ledger still claimed coverage, and the missing shard was later read as empty candidates (a durable no_candidates that no same-contentHash re-capture can heal). The cascade must repair both shards, abort the settlement without any verdict, and the next round must rebuild the session and settle matched.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-dual-corrupt-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'b2c3d4e5-0000-4000-8000-00000000b0b0'
    const appContent = 'export const app = 1\n'
    const libContent = 'export const lib = 1\n'
    const appPath = join(repo, 'app.ts')
    const libPath = join(repo, 'lib.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const shardOf = (path: string): string => join(dataDir, 'index', 'repos', repository.identity, 'paths', `${sha256Hex(path).slice(0, 40)}.json`)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 1, turn_count: 1, primary_cwd: repo },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [
          { path: appPath, operation: 'create', source: 'write_file', after_hash: sha256Hex(appContent), t_end: Date.now() - 120_000 },
          { path: libPath, operation: 'create', source: 'write_file', after_hash: sha256Hex(libContent), t_end: Date.now() - 120_000 },
        ] }] },
      },
    }))
    await writeFile(appPath, appContent)
    await writeFile(libPath, libContent)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: partial stage of two writes'])
    const commitSha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.load(repository.identity, ['app.ts', 'lib.ts'])).byPath.size, 2, '基线：两个分片都可查')

    await writeFile(shardOf('app.ts'), '{corrupt')
    await writeFile(shardOf('lib.ts'), '{corrupt')

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.indexRepairs, 1, '结算中触发分片修复（显式计数；夹具若错改成两文件提交，此处会是 2）')
    checkpoint.equal(first.records, 0, '修复中止本轮结论：不产出任何记录')
    checkpoint.deepEqual(await readEvidence(dataDir), [], 'inbox 无 no_candidates：缺分片不得被读成空候选的完整阴性')
    checkpoint.equal(await exists(shardOf('app.ts')), false, '触发修复的 app 分片被清除')
    checkpoint.equal(await exists(shardOf('lib.ts')), false, '级联修复真实发生：未被结算读取的 lib 分片也被清除（空转级联会让它留在盘上）')
    checkpoint.equal(index.stats().entryCount, 0, '会话退回未索引：级联的 entryCount 扣减精确')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.indexRepairs, 0)
    checkpoint.equal(second.records, 1, '重建后同一提交重结算出终态记录')
    checkpoint.equal(second.matched, 1)
    const record = (await readEvidence(dataDir))[0]
    checkpoint.equal(record.observation.outcome, 'matched')
    checkpoint.equal(record.commit.sha, commitSha)
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof stateTwo.watermarkMs, 'number', '终态推进水位')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an eviction whose drop cascades on a corrupted shard does not double-count or misrecord the co-referencing session', {
  category: 'unit',
  reason: 'Drives the real index with entryBudget=3 over three seeded sessions where the two oldest share a corrupted shard and a fourth-path session triggers the LRU eviction (self-review on 7ad5b52b): the eviction loop holds a snapshot of candidates, and dropping the oldest cascades the repair which drops the co-referencing session — the stale snapshot used to re-drop it, double-subtracting entryCount and recording it as budget-evicted (the eviction record then excludes it from the lazy difference forever, masking the coverage gap as the honest over-budget cost). The loop must re-read the ledger per candidate: only the genuinely evicted session is recorded, the cascaded session rebuilds, and the counts stay exact.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-evict-cascade-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionA = 'a1b2c3d4-0000-4000-8000-00000000aaaa'
    const sessionB = 'b1b2c3d4-0000-4000-8000-00000000bbbb'
    const sessionC = 'c1b2c3d4-0000-4000-8000-00000000cccc'
    const shardOf = (path: string): string => join(dataDir, 'index', 'repos', repository.identity, 'paths', `${sha256Hex(path).slice(0, 40)}.json`)
    const index = new MutationIndex(dataDir, { entryBudget: 3 })
    const seedSession = async (sessionId: string, paths: Array<[string, string]>): Promise<void> => {
      await index.replaceSession({
        sessionId, directory: sessionId, contentHash: `fixture:${sha256Hex(sessionId + String(paths.length) + paths.map(([path]) => path).join())}`, sessionCreatedAt: Date.now() - 120_000,
        repositories: [{
          repository,
          entries: paths.map(([path, content]) => ({
            sessionId, turnNumber: 1, path, operation: 'create' as const, source: 'write_file',
            afterHash: sha256Hex(content), provenance: 'proven' as const, contested: false, contentUnavailable: false,
            tEnd: Date.now() - 120_000, timePrecision: 'mutation' as const,
          })),
        }],
      })
    }
    await seedCandidate(index, repository, 'p1.ts', 'export const a = 1\n', sessionA)
    await seedSession(sessionB, [['p1.ts', 'export const b1 = 1\n'], ['p2.ts', 'export const b2 = 2\n']])
    checkpoint.equal(index.stats().entryCount, 3, '基线：A(1) + B(2) = 3 条')
    await writeFile(shardOf('p1.ts'), '{corrupt')

    await index.replaceSession({
      sessionId: sessionC, directory: sessionC, contentHash: 'fixture:c', sessionCreatedAt: Date.now() - 60_000,
      repositories: [{
        repository,
        entries: [3, 4, 5, 6].map(number => ({
          sessionId: sessionC, turnNumber: 1, path: `p${number}.ts`, operation: 'create' as const, source: 'write_file',
          afterHash: sha256Hex(`export const c${number} = ${number}\n`), provenance: 'proven' as const, contested: false, contentUnavailable: false,
          tEnd: Date.now() - 60_000, timePrecision: 'mutation' as const,
        })),
      }],
    })
    checkpoint.equal(index.stats().evictedSessions, 1, '只有 A 被预算淘汰（B 由级联修复退回，不是淘汰）')
    checkpoint.equal(index.stats().entryCount, 4, '计数精确：7 - 1(A) - 2(B 级联) = 4（重复扣减会得到 2）')
    checkpoint.deepEqual((await index.evictedRecords()).map(entry => entry.id), [sessionA], '淘汰记录只含 A——B 被误记会把它排除出差集，覆盖缺口被掩盖成“超预算代价”')

    const sessionsRoot = join(root, 'sessions')
    await mkdir(join(sessionsRoot, shortSessionDirectory(sessionB)), { recursive: true })
    await writeFile(join(sessionsRoot, shortSessionDirectory(sessionB), 'session.json'), sessionDocumentOf(sessionB, join(repo, 'p1.ts'), 'export const b1 = 1\n'))
    const rebuilt = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(rebuilt.indexed, 1, 'B 经差集重建（不被错误的淘汰记录排除）')
    checkpoint.equal(rebuilt.failed, 0)
    const steady = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(steady.pending, 0, '第二轮差集归零：无重复扣减造成的计数残留，无删建循环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a whole-session replacement cascades on its own corrupted shards without double-counting or failing the round', {
  category: 'unit',
  reason: 'Drives the real index over two scenarios (self-review on 7ad5b52b): a session re-writing a path whose shard it already references (the write-side readShardRepairing used to cascade-drop the replacing session itself and subtract previous.entryCount twice) and a session withdrawing from a path whose shard is corrupted (the withdrawal loop used to re-throw, failing every replacement round and pinning the failed marker). Both paths must cascade the repair for the OTHER referencing sessions, keep the replacing session under its own replacement semantics, and leave the entry count exact.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-replace-cascade-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionOne = '11111111-0000-4000-8000-000000000001'
    const sessionTwo = '22222222-0000-4000-8000-000000000002'
    const shardOf = (path: string): string => join(dataDir, 'index', 'repos', repository.identity, 'paths', `${sha256Hex(path).slice(0, 40)}.json`)
    const index = new MutationIndex(dataDir)

    await seedCandidate(index, repository, 'p1.ts', 'export const one = 1\n', sessionOne)
    await seedCandidate(index, repository, 'p1.ts', 'export const two = 2\n', sessionTwo)
    await writeFile(shardOf('p1.ts'), '{corrupt')
    await seedCandidate(index, repository, 'p1.ts', 'export const one = 3\n', sessionOne)
    checkpoint.equal(index.stats().entryCount, 1, 'S1 新条目 1 条（旧实现在此为 0：级联把 S1 也 drop，previous.entryCount 扣了两次）')
    checkpoint.deepEqual(await index.sessionIds(), new Set([sessionOne]), 'S2 由级联修复退回未索引，S1 由整体替换保留')
    const p1Entries = (await index.load(repository.identity, ['p1.ts'])).byPath.get('p1.ts') ?? []
    checkpoint.equal(p1Entries.length, 1, '共享分片重建后只有 S1 的最新条目')
    checkpoint.equal(p1Entries[0]?.afterHash, sha256Hex('export const one = 3\n'))
    checkpoint.deepEqual(await index.failedSessions(), [], '替换轮不得因损坏分片失败（失败标记卡住会让阴性恒 deferred 且永不自愈）')

    await index.replaceSession({
      sessionId: sessionOne, directory: sessionOne, contentHash: 'fixture:s1-three-paths', sessionCreatedAt: Date.now() - 90_000,
      repositories: [{
        repository,
        entries: [['p1.ts', 'export const one = 3\n'], ['p3.ts', 'export const three = 3\n'], ['p4.ts', 'export const four = 4\n']].map(([path, content]) => ({
          sessionId: sessionOne, turnNumber: 1, path, operation: 'create' as const, source: 'write_file',
          afterHash: sha256Hex(content), provenance: 'proven' as const, contested: false, contentUnavailable: false,
          tEnd: Date.now() - 90_000, timePrecision: 'mutation' as const,
        })),
      }],
    })
    checkpoint.equal(index.stats().entryCount, 3, 'S1 现有 p1/p3/p4 三条')
    await writeFile(shardOf('p4.ts'), '{corrupt')
    await seedCandidate(index, repository, 'p3.ts', 'export const three = 5\n', sessionOne)
    checkpoint.equal(index.stats().entryCount, 1, '新 p3 一条（p1/p4 都随整体替换撤出；撤回路径不重复扣减）')
    checkpoint.equal(await exists(shardOf('p4.ts')), false, '损坏的 p4 分片被级联清除')
    checkpoint.equal((await index.load(repository.identity, ['p4.ts'])).byPath.size, 0, '撤出路径不再有条目')
    checkpoint.deepEqual(await index.sessionIds(), new Set([sessionOne]), '台账仍然只有 S1（except 语义：替换方不被级联 drop）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an empty capture round still withdraws stale entries and clears the failed marker: one stalled session cannot defer every repository', {
  category: 'unit',
  reason: 'Drives the real capture pipeline over a real session that was indexed, then failed a capture round (marker recorded), then becomes healthy with zero mutations (review P1 on 96d59240, found by iCode): the empty round must still go through the whole-session replacement — the early return used to bypass the only entry point that clears the failed marker for an already-covered session, leaving a dataDir-level marker that defers every repository to index-incomplete forever, and stale shard entries stayed as candidates. After the empty capture the marker must be gone, the stale entries withdrawn, and the negative verdict reachable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-empty-capture-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'd3c4b5a6-0000-4000-8000-00000000d0d0'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const logger = { info() {}, warn() {}, error() {} }
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const index = new MutationIndex(dataDir)

    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.length, 1, '基线：候选在索引里')

    await writeFile(join(directory, 'session.json'), '{corrupt json')
    const failedRound = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(failedRound.failed, 1)
    checkpoint.ok((await index.failedSessions()).length >= 1, '失败标记落在全局清单里')

    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 2, turn_count: 2, primary_cwd: repo },
      state: { turn_counter: 2, messages: [], chrys_mutations: { turns: [] } },
    }))
    const emptyRound = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(emptyRound.failed, 0)
    checkpoint.deepEqual(await index.failedSessions(), [], '零条目采集同样清除失败标记（不得绕过整体替换）')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.length, undefined, '旧条目随整体替换撤回（会话当前内容就是零条目）')

    await writeFile(changed, 'export const fresh = 2\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fresh'])
    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(sweep.indexIncomplete, 0, '全局标记已清：阴性不再恒 deferred')
    checkpoint.equal(sweep.records, 1)
    const record = (await readEvidence(dataDir))[0]
    checkpoint.equal(record.observation.outcome, 'no_candidates', '完整阴性可达终态（服务端可判 not_caused）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evicted sessions are not rebuilt by the lazy index forever: content-unchanged stays excluded, re-capture restores coverage, and negatives stay deferred while evicted', {
  category: 'unit',
  reason: 'Drives the real index with entryBudget=1 over three healthy sessions on disk (review P1 on df1f5006, found by Codex): LRU eviction drops the two oldest sessions while their directories remain — without an eviction record the lazy difference would rebuild and re-evict them every round (pending never reaches zero and the whole repository stalls). The record must exclude content-unchanged sessions, the authoritative sweep must keep negatives deferred (evicted counts as not exhausted) with the watermark barrier and its barrierFloorMs continuation floor, and a path-A re-capture must clear the record and bring the session back into the index (the re-capture runs on the capture pipeline own index instance with the default budget, so it does not re-evict anything).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-evicted-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const committed = 'export const committed = 1\n'
    const changed = join(repo, 'app.ts')
    const sessionA = 'a1b2c3d4-0000-4000-8000-00000000aaaa'
    const sessionB = 'b1b2c3d4-0000-4000-8000-00000000bbbb'
    const sessionC = 'c1b2c3d4-0000-4000-8000-00000000cccc'
    const directoryOf = (sessionId: string) => join(sessionsRoot, shortSessionDirectory(sessionId))
    for (const [sessionId, content] of [[sessionA, 'export const a = 1\n'], [sessionB, 'export const b = 2\n'], [sessionC, 'export const c = 3\n']] as const) {
      await mkdir(directoryOf(sessionId), { recursive: true })
      await writeFile(join(directoryOf(sessionId), 'session.json'), sessionDocumentOf(sessionId, changed, content))
    }
    const index = new MutationIndex(dataDir, { entryBudget: 1 })
    for (const [sessionId, content] of [[sessionA, 'export const a = 1\n'], [sessionB, 'export const b = 2\n'], [sessionC, 'export const c = 3\n']] as const) {
      await seedCandidate(index, repository, 'app.ts', content, sessionId)
    }
    checkpoint.equal(index.stats().evictedSessions, 2, 'A/B 超预算被淘汰')
    checkpoint.deepEqual((await index.evictedRecords()).map(entry => entry.id).sort(), [sessionA, sessionB].sort(), '淘汰记录随淘汰落档')

    await writeFile(changed, committed)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: backlog'])
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const roundOne = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.deepEqual({ pending: roundOne.pending, failed: roundOne.failed, evicted: roundOne.evicted }, { pending: 0, failed: 0, evicted: 2 }, '内容未变的被淘汰会话不重建（差集排除）')
    const roundTwo = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.deepEqual({ pending: roundTwo.pending, failed: roundTwo.failed, evicted: roundTwo.evicted }, { pending: 0, failed: 0, evicted: 2 }, '连续两轮稳定：pending 恒 0、不反复删建')
    checkpoint.equal(index.stats().evictedSessions, 2, '累计淘汰计数不再增长（评审 P1：旧实现每轮重建再淘汰）')

    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(sweep.indexIncomplete, 1, '被排除会话存在时阴性只落 deferred（非终态屏障）')
    checkpoint.equal(sweep.records, 1)
    const deferred = (await readEvidence(dataDir))[0]
    checkpoint.equal(deferred.observation.outcome, 'deferred')
    checkpoint.equal(deferred.observation.reason, 'index-incomplete')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as { watermarkMs?: number; barrierFloorMs?: number }
    checkpoint.equal(stateOne.watermarkMs, undefined, '水位不越过被排除会话导致的非终态')
    checkpoint.equal(typeof stateOne.barrierFloorMs, 'number', '被挡下的提交留续跑下界 barrierFloorMs（漏记会让 evicted 积压提交在重评窗口滑走后永久失去自动终态）')

    await writeFile(join(directoryOf(sessionA), 'session.json'), sessionDocumentOf(sessionA, changed, committed, Date.now() - 120_000))
    const defaultIndex = new MutationIndex(dataDir)
    await seedCandidate(defaultIndex, repository, 'app.ts', committed, sessionA)
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: defaultIndex })
    const delivered = await collectEvidence(dataDir)
    checkpoint.deepEqual((await index.evictedRecords()).map(entry => entry.id), [sessionB], 'A 的淘汰记录被重采清除；B 仍在（重采走独立默认预算索引实例，不继承本夹具预算）')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.some(entry => entry.sessionId === sessionA), true, 'A 的最新内容回到索引')
    const observations = delivered
      .filter(unit => unit.kind === 'commit')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === revParse(repo, 'HEAD'))
    checkpoint.equal(observations.length, 2, 'inbox 残留的 deferred 与本轮 matched 记录同轮物化')
    checkpoint.ok(observations.some(payload => payload.observation.outcome === 'matched'), '路径 A 恢复覆盖后提交自动重评至 matched')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('attribution.commit refuses to settle without a configured collection scope: no session root means no coverage verdict', {
  category: 'unit',
  reason: 'Direct kernel check (review P1 on a8de184d): consent and collection.configure are two independent local states — with consent on but the session root unconfigured, the {0,0} coverage reads as "index exhausted" and an authoritative no_candidates would upload as a complete negative while not a single session was read (server verdict not_caused, and with no session root there is no capture round to ever heal it). The kernel must fail explicitly and leave no record.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-unconfigured-scope-'))
  try {
    const dataDir = join(root, 'data')
    let refused: string | undefined
    try {
      await settleCommitBySha({
        dataDir, version: '1.0.0',
        repository: { root: join(root, 'repo'), commonDir: join(root, 'repo', '.git'), identity: '0'.repeat(64) },
        sha: '1'.repeat(40), index: new MutationIndex(dataDir),
      })
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error)
    }
    checkpoint.match(refused ?? '', /会话根目录未配置/, '未配置会话根必须显式拒绝：「从未读取任何会话」不是「索引已穷尽」')
    checkpoint.deepEqual(await readEvidence(dataDir), [], '拒绝时不得落任何观察记录')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a partially matched commit is not terminal: the ring admits only complete matches and later evidence refines the record', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real temporary repository whose commit changes two files: the first round has a candidate for only one file (matched, partial), the second round adds the other file to the index — the commit must be re-evaluated into a complete match with a new digest instead of being frozen in the matched ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-partial-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const contentA = 'export const a = 1\n'
    const contentB = 'export const b = 2\n'
    await writeFile(join(repo, 'a.ts'), contentA)
    await writeFile(join(repo, 'b.ts'), contentB)
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'feat: both files'])
    const index = new MutationIndex(dataDir)
    await seedCandidate(index, repository, 'a.ts', contentA, 'sess-1', sessionsRoot)

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.matched, 0, '部分命中不是完整终态：matched 计数只认完整持久化的命中')
    checkpoint.equal(first.records, 1, '正结果照常写出（部分采纳条目）')
    let records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].observation.outcome, 'matched')
    checkpoint.equal(records[0].items.length, 1, '只覆盖 a.ts：b.ts 的 mutation 还没进索引')
    const partialDigest = records[0].digest

    await seedCandidate(index, repository, 'b.ts', contentB, 'sess-b', sessionsRoot)
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.matched, 1, '补齐后完整命中进环')
    checkpoint.equal(second.records, 1, '重评产出新 digest 记录')
    records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 2, '两条记录并存（digest 不同），服务端按新 digest 取代')
    const complete = records.find(record => record.digest !== partialDigest)!
    checkpoint.equal(complete.observation.outcome, 'matched')
    checkpoint.equal(complete.items.length, 2, '完整命中覆盖全部变更文件')

    const third = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(third.records, 0)
    checkpoint.equal(third.matched, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an evidence write failure leaves the commit in place: no terminal ring, no watermark advance, retried next round', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real temporary repository with the evidence inbox entry budget forced to zero: the matched conclusion cannot be persisted, so the commit must stay unsettled (no ring entry, watermark not advanced) and the next round must settle it once the budget clears (10 §4.1: write the record first, advance the cursor only afterwards).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-unwritten-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const content = 'export const value = 1\n'
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: matched'])
    const index = new MutationIndex(dataDir)
    await seedCandidate(index, repository, 'app.ts', content, 'sess-1', sessionsRoot)

    const failing = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, inboxMaxEntries: 0 })
    checkpoint.equal(failing.unwritten, 1, '证据写不进 inbox 必须显式计数（不是静默成功）')
    checkpoint.equal(failing.records, 0)
    checkpoint.equal(failing.matched, 0, '写失败的 matched 不进终态计数')
    checkpoint.equal((await readEvidence(dataDir)).length, 0)

    const retry = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(retry.unwritten, 0)
    checkpoint.equal(retry.records, 1, '水位未推进：同一提交下一轮照常结算，不永久丢证据')
    checkpoint.equal(retry.matched, 1, '预算恢复后完整命中进环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a wide multi-file commit whose evidence record exceeds the 4 KiB journal budget still lands and settles', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real temporary repository whose commit matches 14 files at once: the serialized post_commit record is ~7 KiB, over the 4 KiB journal default that the evidence inbox used to inherit. That default deterministically rejects a normal multi-file AI commit, and the write-then-advance watermark discipline turns the constant rejection into a permanent barrier freezing the whole repository (review P1 on 05c5dbc0). The evidence inbox must carry its own budget aligned with the 64 KiB business request envelope so that anything writable is uploadable (02 §4.4).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-record-budget-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const files = Array.from({ length: 14 }, (_, number) => ({
      path: `src/feature/module-${String(number).padStart(2, '0')}/component.ts`,
      content: `export const value${number} = ${number}\nexport const other${number} = ${number}\n`,
    }))
    for (const file of files) {
      await mkdir(join(repo, dirnameOf(file.path)), { recursive: true })
      await writeFile(join(repo, file.path), file.content)
    }
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'feat: wide commit'])
    const index = new MutationIndex(dataDir)
    await seedSessionDirectory(sessionsRoot, 'sess-wide', join(repo, files[0]!.path), files[0]!.content)
    await index.replaceSession({
      sessionId: 'sess-wide', directory: 'sess-wide', contentHash: 'fixture:wide', sessionCreatedAt: Date.now() - 120_000,
      repositories: [{
        repository,
        entries: files.map(file => ({
          sessionId: 'sess-wide', turnNumber: 1, path: file.path, operation: 'create', source: 'write_file',
          afterHash: sha256Hex(file.content), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: Date.now() - 120_000, timePrecision: 'mutation' as const,
        })),
      }],
    })

    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(sweep.unwritten, 0, '记录不得因超过 journal 缺省 4 KiB 而被确定性拒写')
    checkpoint.equal(sweep.records, 1)
    checkpoint.equal(sweep.matched, 1, '完整命中正常进环：多文件提交是本功能的正常输入')
    const record = (await readEvidence(dataDir))[0]
    checkpoint.equal(record.observation.outcome, 'matched')
    checkpoint.equal(record.items.length, files.length)
    checkpoint.ok(Buffer.byteLength(JSON.stringify(record)) > 4096, `本用例记录应超过旧 4 KiB 预算（实际 ${Buffer.byteLength(JSON.stringify(record))} B），否则用例失真`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a line_partial match is not terminal: the full post-image refines it to file_exact in the reeval window', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real session directory holding a post-image that matches only one line of a three-line committed file: the first round must produce a matched record whose single item is line_partial and must NOT enter the terminal ring (complete requires every item to be file_exact, review P1 on 8321c160); after the session post-image grows to the full file content, the reeval window re-settles the same commit into a new-digest record with a file_exact item covering all lines.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-partial-line-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'f1e2d3c4-0000-4000-8000-00000000f1f1'
    const full = 'export const a = 1\nexport const b = 2\nexport const c = 3\n'
    const partial = 'export const b = 2\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const sessionDocumentOfImage = (afterHash: string, tEnd: number): string => JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 1, turn_count: 1, primary_cwd: join(dirnameOf(changed)) },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: afterHash, t_end: tEnd }] }] },
      },
    })
    const writeSession = async (image: string, tEnd: number): Promise<void> => {
      await mkdir(join(directory, 'mutations'), { recursive: true })
      await writeFile(join(directory, 'mutations', sha256Hex(image)), image)
      await writeFile(join(directory, 'session.json'), sessionDocumentOfImage(sha256Hex(image), tEnd))
    }
    const turnEndedAt = Date.now()
    await writeSession(partial, turnEndedAt)
    await writeFile(changed, full)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: three lines'])
    const index = new MutationIndex(dataDir)

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.records, 1, '部分行命中照常写出正结果（触发分工不变）')
    checkpoint.equal(first.matched, 0, 'line_partial 不是终态：不进 matched 环、不进终态计数')
    const firstRecord = (await readEvidence(dataDir))[0]
    checkpoint.equal(firstRecord.items.length, 1)
    checkpoint.equal(firstRecord.items[0]!.match, 'line_partial')
    checkpoint.equal(firstRecord.items[0]!.adoptedLines, 1, '首份证据只覆盖匹配到的一行')
    const firstDigest = firstRecord.digest

    await writeSession(full, turnEndedAt)
    const delivered = await collectEvidence(dataDir)
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    delivered.push(...await collectEvidence(dataDir))
    const commitUnits = delivered.filter(unit => unit.kind === 'commit')
    checkpoint.equal(commitUnits.length, 2, '同轮物化两条记录：证据演进以 digest 区分')
    checkpoint.equal(new Set(commitUnits.map(unit => unit.payload.idempotencyKey)).size, 2, '两条 commit 单元幂等键互不相同')
    const refinedAdoption = delivered.filter(unit => unit.kind === 'adoption').map(unit => unit.payload).find(payload => payload.digest !== firstDigest)!
    checkpoint.equal(refinedAdoption.items[0].match, 'file_exact', '晚到的完整后像自动修正归因，无需显式触发')
    checkpoint.equal(refinedAdoption.items[0].adoptedLines, 3, '完整证据覆盖全部新增行')

    const third = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(third.records, 0, '进环后终态不再重评')
    checkpoint.equal((await readEvidence(dataDir)).length, 0, '重评后的记录已被同轮物化，inbox 不残留')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the reeval window rotates its cursor so a non-terminal prefix cannot starve later healable commits', {
  category: 'unit',
  reason: 'Drives three authoritative sweeps over a real repository with 32 foreign-authored commits (skipped, never terminal) followed by one local commit: after the local commit settles negative and its candidates are seeded, the reeval batch must rotate past the always-refilled foreign prefix and reach the local commit in the next round (a fixed earliest-32 prefix would recompute the same foreign commits forever and starve the healable negative, review P1 on 8321c160).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-reeval-rotation-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    for (let number = 0; number < 32; number += 1) {
      git(repo, ['-c', 'user.name=other', '-c', 'user.email=other@x', 'commit', '--quiet', '--allow-empty', '-m', `chore: foreign ${number}`])
    }
    await setTimeout(1_100 - (Date.now() % 1_000))
    const content = 'export const healed = 1\n'
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: healable'])
    const healableSha = revParse(repo, 'HEAD')

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.skippedForeignAuthor, 32, '单轮预算被外作者前缀占满')
    checkpoint.equal(first.records, 0)
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.records, 1, '本地提交下一轮作为新提交结算为阴性')

    await seedCandidate(index, repository, 'app.ts', content, 'sess-heal', sessionsRoot)
    const third = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(third.records, 1, '重评轮转必须跨过外作者前缀到达可自愈提交')
    const healed = (await readEvidence(dataDir)).find(record => record.commit.sha === healableSha && record.observation.outcome === 'matched')
    checkpoint.ok(healed, '补齐候选后的重评产出 matched 记录（自动自愈，不需要显式 attribution.commit）')

    const fourth = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal((await readEvidence(dataDir)).filter(record => record.commit.sha === healableSha).length, 2, '终态环吸收后不再重复结算')
    checkpoint.equal(fourth.records, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an irregularly named session directory stays covered via the ledger-recorded source directory', {
  category: 'unit',
  reason: 'Drives the lazy indexer twice over a real session root whose directory name is an irregular tombstone-like form that matches neither the canonical session id nor its short_session_id: the ledger must project the directory it actually read from, so coverage converges (pending 0, no remove/rebuild churn) instead of deleting the freshly written entries every round and keeping the pending gate permanently open (review P1 on 8321c160).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-irregular-dir-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'aabbccdd-0000-4000-8000-00000000eeee'
    const content = 'export const kept = 1\n'
    const changed = join(repo, 'app.ts')
    const directoryName = 'zz-tombstone-9f2c'
    const directory = join(sessionsRoot, directoryName)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const index = new MutationIndex(dataDir)

    const first = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(first.indexed, 1, '不规则目录被懒索引收录')
    checkpoint.equal(first.pending, 0, '目录名由台账记录的实际读取目录覆盖——差集归零')
    checkpoint.equal(first.removed, 0, '不得把刚写入的台账判成「目录已消失」删除')

    const second = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(second.pending, 0, '第二轮不再反复删建')
    checkpoint.equal(second.removed, 0)
    checkpoint.equal(second.indexed, 0, '同一会话不被两套键重复索引')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.length, 1, '候选在两轮之后仍可查')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a stale session in an irregularly renamed directory is re-captured through the ledger-recorded directory', {
  category: 'unit',
  reason: 'Reproduces the review P1 on 66831d02 (found by Codex) over a real session root: a session indexed under an irregular tombstone-like directory name has its session.json rewritten afterwards (source stat leaves the ledger) and falls outside the capture scan window — the only refresh path is the lazy stat-stale re-capture, which must locate the file through the ledger-recorded actual read directory instead of deriving it from the canonical id. The pre-fix locator never found the file, so the failure marker keyed by the canonical id was judged dead by the {id, short(id)} liveness projection every round, and the session kept re-entering pending, freezing the watermark of every repository under the session root.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-irregular-stale-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'b1c2d3e4-0000-4000-8000-00000000ffab'
    const first = 'export const app = 1\n'
    const second = 'export const app = 2 // grown\n'
    const changed = join(repo, 'app.ts')
    const directoryName = 'zz-tombstone-77ab'
    const directory = join(sessionsRoot, directoryName)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, first))
    const index = new MutationIndex(dataDir)

    const healthy = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healthy.indexed, 1, '健康轮：不规则目录经懒索引入索引（台账记录实际读取目录）')
    checkpoint.equal(healthy.pending, 0)

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, second))
    const stale = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(stale.pending, 0, '重采按台账目录定位成功，陈旧即刻消失（修复前：恒 pending=1、failed=0）')
    checkpoint.equal(stale.failed, 0, '定位成功后不落失败标记')
    checkpoint.equal(stale.removed, 0)
    checkpoint.deepEqual(await index.failedSessions(), [], '不产生任何键形态的失败标记')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.[0]?.afterHash, sha256Hex(second), '台账刷新到当前内容（重采整体替换）')

    const settled = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(settled.pending, 0, '后续轮次稳定收敛，不反复删建')
    checkpoint.equal(settled.removed, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the sweep enumerates new commits from the watermark so a prefix of skipped commits cannot starve later ones', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real temporary repository holding more than the per-sweep commit budget in foreign-authored commits plus one local commit: the first round consumes the budget on the oldest prefix, and the local commit must be reached by the next round instead of being re-starved by the same prefix (the watermark is the continuation cursor for new commits, never for re-evaluation).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-starvation-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    for (let number = 0; number < 32; number += 1) {
      git(repo, ['-c', 'user.name=other', '-c', 'user.email=other@x', 'commit', '--quiet', '--allow-empty', '-m', `chore: foreign ${number}`])
    }
    await setTimeout(1_100 - (Date.now() % 1_000))
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'feat: local'])
    const localSha = revParse(repo, 'HEAD')
    const clock = Date.now()
    const frozen = () => clock

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(first.skippedForeignAuthor, 32, '单轮提交预算先被最早的前缀消耗')
    checkpoint.equal(first.records, 0, '本地提交还没轮到：预算已被前缀占满')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(second.records, 1, '水位推进后，第 33 个提交在下一轮被结算（不被同一前缀饿死）')
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].commit.sha, localSha)
    checkpoint.equal(records[0].observation.outcome, 'no_candidates')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the sweep resumes from the (time, sha) cursor so commits sharing one reflog second are not starved', {
  category: 'unit',
  reason: 'Plants a sweep watermark inside a group of reflog entries sharing one second (git reflog only carries second precision) with a small per-round commit budget and drives two authoritative sweeps over a real temporary repository: the continuation cursor must be the strict (time, sha) pair, so entries at the same second are enumerated past the cursor instead of re-occupying the budget with the same prefix and starving later commits.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-tie-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    for (let number = 0; number < 6; number += 1) {
      git(repo, ['-c', 'user.name=other', '-c', 'user.email=other@x', 'commit', '--quiet', '--allow-empty', '-m', `chore: tie ${number}`])
    }
    const reflog = spawnSync('git', ['reflog', 'show', '--date=unix', '--format=%H%x00%gd', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout
    const entries = reflog.split('\n').filter(Boolean).map(line => {
      const [sha, selector] = line.split('\0') as [string, string]
      return { sha, at: Number(selector.match(/@\{(\d+)\}$/)?.[1]) * 1_000 }
    })
    const groups = new Map<number, string[]>()
    for (const { sha, at } of entries) groups.set(at, [...(groups.get(at) ?? []), sha])
    const [tiedAt, tiedShas] = [...groups.entries()].sort((left, right) => right[1].length - left[1].length || left[0] - right[0])[0]!
    checkpoint.ok(tiedShas.length >= 2, '夹具里必须存在同一 reflog 秒内的多条提交（reflog 只有秒精度）')
    const cursorSha = [...tiedShas].sort()[0]!
    await setTimeout(1_200)
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'feat: local'])
    const localSha = revParse(repo, 'HEAD')
    await mkdir(join(dataDir, 'state', 'sweep'), { recursive: true })
    await writeFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`),
      JSON.stringify({ schema: 1, watermarkMs: tiedAt, watermarkSha: cursorSha, firstSweepAt: 0, matched: [] }))
    const clock = Date.now() + 11 * 60_000
    const frozen = () => clock
    const budget = 6

    const first = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen, commitBudget: budget,
    })
    checkpoint.equal(first.records, 1, '游标后的新提交（本地提交）被结算，不被同秒前缀挤掉预算')
    checkpoint.ok(first.skippedForeignAuthor >= tiedShas.length - 1, `同秒组内越游标的条目必须经新提交枚举到达（重评窗口已滑走）：实际跳过 ${first.skippedForeignAuthor}，组内越游标 ${tiedShas.length - 1}——排斥式时间-only 游标（at > watermark.at）会把它们整秒丢掉且其余断言全部照过`)
    const records = await readEvidence(dataDir)
    checkpoint.deepEqual(records.map(record => record.commit.sha), [localSha], '只有游标之后的本地提交产出记录')
    const state = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as { watermarkMs: number; watermarkSha: string }
    checkpoint.equal(state.watermarkSha, localSha, '水位推进到本轮最后一条新提交的 (时间, sha)')

    const second = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen, commitBudget: budget,
    })
    checkpoint.equal(second.records, 0, '重复 sweep 幂等：同 digest 记录不重复入队')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a commit that deletes one candidate path still matches the other files when the zero blob oid comes first', {
  category: 'unit',
  reason: 'Commits a change that deletes an earlier candidate file (its diff entry carries the all-zero oid) before a modified candidate file in path order, then drives an authoritative sweep over the real repository: the batch blob read must skip the missing object and keep the remaining blobs, so the surviving file is adopted as file_exact instead of the whole commit degrading into a no_match with a lost batch.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-delete-batch-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })
    await writeFile(join(repo, 'src', 'a-gone.ts'), 'export const gone = 1\n')
    await writeFile(join(repo, 'src', 'z-keep.ts'), 'export const keep = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'chore: seed'])
    const index = new MutationIndex(dataDir)
    await writeFile(join(repo, 'src', 'z-keep.ts'), 'export const keep = 2\n')
    await rm(join(repo, 'src', 'a-gone.ts'))
    const gone = join(repo, 'src', 'a-gone.ts')
    const keep = join(repo, 'src', 'z-keep.ts')
    await seedSessionDirectory(sessionsRoot, 'sess-1', keep, 'export const keep = 2\n')
    await index.replaceSession({
      sessionId: 'sess-1', directory: 'sess-1', contentHash: 'fixture:delete', sessionCreatedAt: Date.now() - 120_000,
      repositories: [{
        repository,
        entries: [
          { sessionId: 'sess-1', turnNumber: 1, path: 'src/a-gone.ts', operation: 'delete', source: 'write_file', afterHash: sha256Hex('export const gone = 1\n'), provenance: 'proven', contested: false, contentUnavailable: false, tEnd: Date.now() - 120_000, timePrecision: 'mutation' },
          { sessionId: 'sess-1', turnNumber: 1, path: 'src/z-keep.ts', operation: 'modify', source: 'write_file', afterHash: sha256Hex('export const keep = 2\n'), provenance: 'proven', contested: false, contentUnavailable: false, tEnd: Date.now() - 120_000, timePrecision: 'mutation' },
        ],
      }],
    })
    git(repo, ['add', '-A'])
    git(repo, ['commit', '--quiet', '-m', 'feat: drop one, change the other'])
    const sha = revParse(repo, 'HEAD')
    checkpoint.ok(gone && keep, '夹具路径已确定')

    const run = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: Date.now() - 600_000 }],
      sessionsRoot, index, now: () => Date.now(),
    })
    checkpoint.equal(run.matched, 1, '含删除的提交仍可完整命中（删除不计入可采纳路径）')
    const record = (await readEvidence(dataDir)).find(item => item.commit.sha === sha)
    checkpoint.ok(record !== undefined, '提交被结算')
    checkpoint.equal(record!.observation.outcome, 'matched', '删除路径不把仍存在的文件一起判为未命中')
    checkpoint.deepEqual(record!.items.map(item => item.path), ['src/z-keep.ts'], '只有可采纳路径产生采纳条目')
    checkpoint.equal(record!.observation.changedPaths, 2, '变更路径数仍如实包含删除')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('settlement rejects Git-calibrated and foreign postimages before choosing a session', {
  category: 'unit',
  reason: 'Loads iCode mutation records from disk and compares the selected session with a real local commit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-postimage-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const file = join(repo, 'file.ts')
    const content = 'remote snapshot\n'
    await writeFile(file, content)
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'local commit'])
    const sha = revParse(repo, 'HEAD')
    const sessionsRoot = join(root, 'sessions')
    const dataDir = join(root, 'data')
    const input = { dataDir, sessionsRoot, version: '1.0.0', index: new MutationIndex(dataDir), repository, sha }
    const tEnd = Date.now() - 60_000
    for (const [id, source, provenance] of [['git-window', 'implicit', 'proven'], ['peer', 'write_file', 'foreign']] as const) {
      const dir = join(sessionsRoot, id)
      await mkdir(dir, { recursive: true })
      const doc = JSON.parse(sessionDocumentOf(id, file, content, tEnd))
      Object.assign(doc.state.chrys_mutations.turns[0].mutations[0], { source, provenance })
      await writeFile(join(dir, 'session.json'), JSON.stringify(doc))
    }
    const excluded = await settleCommitBySha(input)
    checkpoint.deepEqual(excluded.items, [])
    const direct = join(sessionsRoot, 'direct')
    await mkdir(direct)
    await writeFile(join(direct, 'session.json'), sessionDocumentOf('direct', file, content, tEnd - 10_000))
    const selected = await settleCommitBySha(input)
    checkpoint.deepEqual(selected.items.map(item => [item.sessionId, item.evidenceQuality]), [['direct', 'exact']])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a linked worktree cannot claim a commit it only checked out or fast-forwarded to', {
  category: 'unit',
  reason: 'Uses two real worktrees and matching session snapshots to exercise both sweep and explicit SHA settlement against a shared evidence inbox.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cross-worktree-'))
  try {
    const repo = join(root, 'repo')
    const origin = await initRepository(repo)
    git(repo, ['commit', '--allow-empty', '-m', 'base'])
    const linkedRoot = join(root, 'linked')
    git(repo, ['worktree', 'add', '-b', 'linked', linkedRoot, 'HEAD'])
    const linked = await resolveRepository(linkedRoot)
    if (!linked) throw new Error('linked worktree unresolved')
    const sessionsRoot = join(root, 'sessions')
    const dataDir = join(root, 'data')
    const content = 'shared content'
    const filename = 'file.ts'
    const sessionIds = ['12345678-0000-4000-8000-000000000001', '23456789-0000-4000-8000-000000000002']
    for (const [i, worktree] of [repo, linkedRoot].entries()) {
      const directory = join(sessionsRoot, shortSessionDirectory(sessionIds[i]!))
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionIds[i]!, join(worktree, filename), content))
    }
    await writeFile(join(repo, filename), content)
    git(repo, ['add', filename])
    git(repo, ['commit', '-m', 'created in origin'])
    const sha = revParse(repo, 'HEAD')
    const input = { dataDir, sessionsRoot, version: '1.0.0', index: new MutationIndex(dataDir) }
    await sweepCommits({ ...input, repositories: [{ repository: origin }] })
    const original = (await readEvidence(dataDir)).filter(item => item.commit.sha === sha)
    checkpoint.equal(original.length, 1)
    checkpoint.equal(original[0]?.items[0]?.sessionId, sessionIds[0])
    const absent = await settleCommitBySha({ ...input, repository: linked, sha })
    checkpoint.equal(absent.outcome, 'ref_move', '共享对象库中可读、此工作树 reflog 中缺席')
    checkpoint.equal(absent.written, false)
    git(linkedRoot, ['merge', '--ff-only', sha])
    git(linkedRoot, ['checkout', '--detach', sha])
    const swept = await sweepCommits({ ...input, repositories: [{ repository: linked }] })
    checkpoint.deepEqual(swept.failures, [])
    checkpoint.equal(swept.records, 0)
    const targeted = await settleCommitBySha({ ...input, repository: linked, sha })
    checkpoint.equal(targeted.written, false)
    checkpoint.deepEqual((await readEvidence(dataDir)).filter(item => item.commit.sha === sha), original)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a later checkout of an old commit does not widen its time window and admit mutations made after it', {
  category: 'unit',
  reason: 'Commits a file, waits past the tolerance, seeds a candidate ending after that commit, then checks the old commit out again so the HEAD reflog carries a newer entry for the same sha: the sweep must anchor T_commit at the earliest reflog entry, otherwise checkout/reset entries would push the anchor forward and adopt mutations that happened after the commit (a false positive).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-anchor-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    const content = 'export const value = 1\n'
    await writeFile(join(repo, 'file.ts'), content)
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'feat: first'])
    const first = revParse(repo, 'HEAD')
    await setTimeout(3_500)
    const later = Date.now() - 1_000
    await seedSessionDirectory(sessionsRoot, 'sess-1', join(repo, 'file.ts'), content)
    await index.replaceSession({
      sessionId: 'sess-1', directory: 'sess-1', contentHash: 'fixture:anchor', sessionCreatedAt: later - 120_000,
      repositories: [{
        repository,
        entries: [{
          sessionId: 'sess-1', turnNumber: 1, path: 'file.ts', operation: 'modify', source: 'write_file',
          afterHash: sha256Hex(content), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: later, timePrecision: 'mutation',
        }],
      }],
    })
    await writeFile(join(repo, 'other.ts'), 'export const other = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'chore: move on'])
    git(repo, ['checkout', '--quiet', first])

    const clock = Date.now()
    await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: clock - 3_600_000 }],
      sessionsRoot, index, now: () => clock,
    })
    const record = (await readEvidence(dataDir)).find(item => item.commit.sha === first)
    checkpoint.ok(record !== undefined, '旧提交被结算')
    checkpoint.equal(record!.observation.outcome, 'no_match', '时间锚取最早 reflog 条目：提交之后的 mutation 不被采纳')
    checkpoint.equal(record!.items.length, 0, '不产生采纳条目')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failed lazy-index session is retried on the next round and heals once the session file becomes readable', {
  category: 'unit',
  reason: 'Drives the real lazy indexer (ensureIndexCoverage) over a real session root and repository: a session whose file cannot be parsed is marked failed and blocks negative conclusions, and after the transient corruption is repaired the next round must retry it (bounded per round) instead of leaving it failed forever (10 §3.5).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-retry-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'c3d4e5f6-0000-4000-8000-00000000cccc'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const directoryName = shortSessionDirectory(sessionId)
    const directory = join(sessionsRoot, directoryName)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), '{ not json')
    const index = new MutationIndex(dataDir)

    const failed = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(failed.failed, 1, '解析失败的会话进入失败清单')
    checkpoint.equal(failed.pending, 0)
    checkpoint.deepEqual(await index.failedSessions(), [directoryName], '失败会话留在可重试清单里')

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const healed = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healed.failed, 0, '重试成功后失败清单清空')
    checkpoint.equal(healed.indexed, 1)
    checkpoint.equal((await index.failedSessions()).length, 0)
    checkpoint.equal((await index.sessionIds()).has(sessionId), true, '修复后的会话进入索引（台账键 = 规范会话 id，不是目录短名）')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.length, 1, '候选可查')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the index ledger keys sessions by canonical id: repeated capture rounds never evict path-A entries under the real iCode layout', {
  category: 'unit',
  reason: 'Drives two real capture rounds over a real iCode layout (a short_session_id directory holding a session.json whose meta.session_id is the canonical UUID): the ledger, manifests and shard entries must all key by the canonical session id, and the coverage diff must project indexed sessions back to their candidate directory names — otherwise every round treats the online session as "directory gone", deletes the just-written entries, and the second round settles its commit against an empty index with pending=0 (false negatives; review P1 on bf29d9c6).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-index-keys-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'd4e5f6a7-0000-4000-8000-00000000dddd'
    const first = 'export const value = 1\n'
    const second = 'export const value = 2\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, first))

    await writeFile(changed, first)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture 1'])
    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.deepEqual(await index.sessionIds(), new Set([sessionId]), '台账键是规范会话 id（meta.session_id），目录短名不得成为第二本账')
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts')?.length, 1, '轮 1 的候选在覆盖判定之后仍在索引里')

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, second))
    await writeFile(changed, second)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: fixture 2'])
    const secondSha = revParse(repo, 'HEAD')
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    const delivered = await collectEvidence(dataDir)

    checkpoint.deepEqual(await index.sessionIds(), new Set([sessionId]), '两轮之后仍只有一本规范 id 台账')
    const entriesAfterRound2 = (await index.load(repository.identity, ['app.ts'])).byPath.get('app.ts') ?? []
    checkpoint.equal(entriesAfterRound2.length, 1, '轮 2 的候选整体替换轮 1 的条目，而不是被清空')
    checkpoint.equal(entriesAfterRound2[0]?.afterHash, sha256Hex(second), '轮 2 重采后条目是最新内容（同会话整体替换语义）')
    const secondObservation = delivered
      .filter(unit => unit.kind === 'commit')
      .find(unit => unit.payload.commit?.sha === secondSha)
    checkpoint.equal(secondObservation?.payload.observation?.outcome, 'matched', '轮 2 的提交对着存活的候选结算：不得读成 no_candidates 假阴性')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a canonical-id session write clears a failed marker recorded under the directory name', {
  category: 'unit',
  reason: 'Failed lazy-index markers are keyed by the directory name (a failed parse cannot resolve the canonical session id); when the same session is later written through path A (canonical id), replaceSession must clear the marker in both key forms or coverage keeps reporting failed>0 and negative conclusions stay deferred forever after a successful capture.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-failed-forms-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'e5f6a7b8-0000-4000-8000-00000000eeee'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const directoryName = shortSessionDirectory(sessionId)
    await mkdir(join(sessionsRoot, directoryName), { recursive: true })
    await writeFile(join(sessionsRoot, directoryName, 'session.json'), '{ not json')
    const index = new MutationIndex(dataDir)

    const failed = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(failed.failed, 1, '解析失败的会话进入失败清单（按目录名记录）')

    await writeFile(join(sessionsRoot, directoryName, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    await seedCandidate(index, repository, 'app.ts', content, sessionId)
    checkpoint.deepEqual(await index.failedSessions(), [], '路径 A 写入成功后失败标记被清除，不得按目录名残留')
    const healed = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healed.failed, 0)
    checkpoint.equal(healed.pending, 0, '目录短名经键归一后读作已覆盖，不再反复重建')
    checkpoint.equal(healed.indexed, 0, '同一会话不得因两套键被索引两次')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('discoverRepositoryRoot walks upward only: the working directory itself, else the nearest ancestor, never subdirectories', {
  category: 'unit',
  reason: 'Isolated calculation over a real temporary directory tree; no packaged bundle or plugin worker is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-repository-discovery-'))
  const repository = (directory: string): string => {
    mkdirSync(directory, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' })
    return directory
  }
  try {
    const self = repository(join(root, 'self'))
    repository(join(self, 'nested'))
    checkpoint.equal(await discoverRepositoryRoot(self), self, '仓库边界之内不再找嵌套仓库')

    const workspace = join(root, 'workspace')
    repository(join(workspace, 'shallow'))
    repository(join(workspace, 'container', 'project'))
    checkpoint.equal(await discoverRepositoryRoot(workspace), undefined, '会话开始不扫描工作目录的子目录')

    const upstream = repository(join(root, 'upstream'))
    mkdirSync(join(upstream, 'src', 'deep'), { recursive: true })
    checkpoint.equal(await discoverRepositoryRoot(join(upstream, 'src', 'deep')), upstream)

    const beyond = join(root, 'beyond')
    mkdirSync(beyond, { recursive: true })
    repository(join(beyond, 'a', 'b', 'project'))
    checkpoint.equal(await discoverRepositoryRoot(beyond), undefined)

    const plain = join(root, 'plain')
    mkdirSync(plain, { recursive: true })
    checkpoint.equal(await discoverRepositoryRoot(plain), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('repository identity comes from .git metadata, not the inherited git environment; git-derived facts degrade explicitly', {
  category: 'unit',
  reason: 'Exercises filesystem-only identity (normal repo and malformed pointer) and proves PATH/GIT_DIR cannot change repository facts; git-dependent reads fail with a typed unavailable error and session capture still produces its units.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-repository-identity-'))
  const repo = join(root, 'repo')
  const previousGitDir = process.env.GIT_DIR
  const previousPath = process.env.PATH
  try {
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n')
    execFileSync('git', ['add', 'a.ts'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/repo.git'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'url.https://mirror.invalid/.insteadOf', 'git@github.com:'], { cwd: repo, stdio: 'ignore' })

    const expected = await resolveRepository(repo)
    checkpoint.equal(expected?.root, await realpath(repo))
    checkpoint.equal(expected?.commonDir, await realpath(join(repo, '.git')))
    checkpoint.equal((await discoverSessionRepository(repo))?.identity, expected?.identity, 'session discovery uses the same filesystem identity')
    checkpoint.deepEqual(await remoteUrl(repo), { url: 'git@github.com:acme/repo.git', remote: 'origin' })

    process.env.GIT_DIR = join(root, 'missing-git-dir')
    checkpoint.deepEqual((await stagedEntries(repo)).map(entry => entry.path), ['a.ts'], 'GIT_* overrides are stripped from git children')
    if (previousGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previousGitDir

    const emptyBin = join(root, 'empty-bin')
    mkdirSync(emptyBin)
    process.env.PATH = emptyBin
    checkpoint.equal((await resolveRepository(repo))?.identity, expected?.identity, 'repository identity does not spawn git')
    checkpoint.deepEqual(await remoteUrl(repo), { reason: 'git_unavailable' }, 'missing git is a typed degradation reason, not "no remote"')
    let unavailable: unknown
    try { await stagedEntries(repo) } catch (error) { unavailable = error }
    checkpoint.ok(unavailable instanceof GitUnavailableError, 'git-only reads fail with GitUnavailableError')
    unavailable = undefined
    try { await catFileBatch(repo, ['0123456789abcdef0123456789abcdef01234567']) } catch (error) { unavailable = error }
    checkpoint.ok(unavailable instanceof GitUnavailableError, 'cat-file spawn ENOENT is classified from the child-process error')

    const sessionsRoot = join(root, 'sessions'), dataDir = join(root, 'data')
    const sessionId = '9f1c2b3a-0000-4000-8000-00000000abcd'
    const sessionDirectory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'session.json'), sessionDocumentOf(sessionId, join(repo, 'a.ts'), 'export const a = 1\n'))
    const capture = new CapturePipeline({ dataDir, logger: { info() {}, warn() {}, error() {} } })
    await capture.initialize()
    const captured = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(captured.failures, [], 'missing git must not fail session capture')
    checkpoint.ok(captured.units.some(unit => unit.kind === 'session'), 'session unit still reaches the queue')
    checkpoint.ok(captured.units.every(unit => (unit.kind as string) !== 'repository'), 'repository remote unit degrades instead of throwing')

    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath

    const gone = join(root, 'gone'); mkdirSync(gone); await rm(gone, { recursive: true, force: true })
    let goneError: unknown
    try { await stagedEntries(gone) } catch (error) { goneError = error }
    checkpoint.ok(goneError !== undefined && !(goneError instanceof GitUnavailableError), 'a missing cwd is not reported as git unavailable')

    const broken = join(root, 'broken')
    mkdirSync(broken)
    writeFileSync(join(broken, '.git'), 'not a gitdir pointer\n')
    let malformed: unknown
    try { await discoverSessionRepository(broken) } catch (error) { malformed = error }
    checkpoint.match(String(malformed), /malformed-git-file/)
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previousGitDir
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('discoverContainingRepositories walks upward from changed files, dedupes per repository and skips paths outside any repository', {
  category: 'unit',
  reason: 'Isolated calculation over a real temporary directory tree; no packaged bundle or plugin worker is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-containing-repository-'))
  const repository = (directory: string): string => {
    mkdirSync(directory, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' })
    return directory
  }
  try {
    const repo = repository(join(root, 'repo'))
    const other = repository(join(root, 'other'))
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true })
    mkdirSync(join(other, 'docs'), { recursive: true })
    mkdirSync(join(root, 'outside', 'plain'), { recursive: true })

    checkpoint.deepEqual(
      await discoverContainingRepositories([join(repo, 'src', 'a.ts'), join(repo, 'src', 'deep', 'b.ts'), join(repo, 'src', 'a.ts')]),
      [repo], '同一仓库的多个路径必须收敛成一个根，且不重复')
    checkpoint.deepEqual(
      await discoverContainingRepositories([join(repo, 'src', 'a.ts'), join(root, 'outside', 'plain', 'notes.md'), join(root, 'gone', 'x.ts'), join(other, 'docs', 'readme.md')]),
      [repo, other], '不在任何仓库里的路径、不存在的目录一律不返回')
    checkpoint.deepEqual(await discoverContainingRepositories(['', 'src/a.ts', './a.ts']), [])
    const gitdir = join(repo, 'vendor', 'sub')
    mkdirSync(gitdir, { recursive: true })
    await writeFile(join(gitdir, '.git'), 'gitdir: ../../../.git/modules/sub\n')
    checkpoint.deepEqual(await discoverContainingRepositories([join(gitdir, 'lib.ts')]), [gitdir], '`.git` 是文件也算仓库，最近的仓库优先')
    checkpoint.deepEqual(await discoverContainingRepositories([join(repo, 'a.ts'), join(other, 'b.ts')], { limit: 1 }), [repo])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a single sweep serves at most 16 repositories and defers the overflow to the next call', {
  category: 'unit',
  reason: 'Pins the post-refactor repository scope (03 §16.1 #18): attribution tasks carry one repository each and fairness lives in the task queue, so the sweep kernel no longer rotates repositories — multi-repository calls are served in the given order with the 17th explicitly reported in `deferred` (a lost cap would serve all 17; a silent truncation would drop the 观察面 without a trace). The overflowed repository must be served when it is passed again on its own.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-repository-cap-'))
  try {
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    const repositories: Array<{ repository: RepositoryIdentity }> = []
    for (let number = 0; number < 17; number += 1) {
      const repo = join(root, `repo-${String(number).padStart(2, '0')}`)
      const repository = await initRepository(repo)
      await writeFile(join(repo, 'seed.txt'), `seed ${number}\n`)
      git(repo, ['add', '.'])
      git(repo, ['commit', '--quiet', '-m', 'chore: seed'])
      repositories.push({ repository })
    }
    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories, sessionsRoot, index })
    const overflow = repositories[16]!.repository
    checkpoint.equal(first.deferred.includes(overflow.identity), true, '第 17 个仓库显式计入 deferred')
    checkpoint.equal(await readFile(join(dataDir, 'state', 'sweep', `${overflow.identity}.json`), 'utf8').then(() => 'state', (error: NodeJS.ErrnoException) => error.code), 'ENOENT', '溢出仓库本轮根本没有开始结算')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [repositories[16]!], sessionsRoot, index })
    checkpoint.deepEqual(second.deferred, [])

    const served = repositories[0]!.repository
    await writeFile(join(served.root, 'late.txt'), 'export const late = 1\n')
    git(served.root, ['add', '.'])
    git(served.root, ['commit', '--quiet', '-m', 'feat: served'])
    const servedSha = revParse(served.root, 'HEAD')
    await writeFile(join(overflow.root, 'late.txt'), 'export const overflowLate = 1\n')
    git(overflow.root, ['add', '.'])
    git(overflow.root, ['commit', '--quiet', '-m', 'feat: overflow'])
    const overflowSha = revParse(overflow.root, 'HEAD')

    const third = await sweepCommits({ dataDir, version: '1.0.0', repositories, sessionsRoot, index })
    checkpoint.equal(third.deferred.includes(overflow.identity), true, '单轮上界仍是 16，溢出仓库继续显式 deferred')
    checkpoint.equal((await readEvidence(dataDir)).filter(record => record.commit.sha === servedSha).length, 1, '名额内仓库的新提交产出观察记录')
    checkpoint.equal((await readEvidence(dataDir)).filter(record => record.commit.sha === overflowSha).length, 0, '溢出仓库本轮未被结算（不越界抢名额）')

    await sweepCommits({ dataDir, version: '1.0.0', repositories: [repositories[16]!], sessionsRoot, index })
    checkpoint.equal((await readEvidence(dataDir)).filter(record => record.commit.sha === overflowSha).length, 1, '被 deferred 的仓库在下一次调用产出观察记录')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('evidence records dedupe per repository identity: a fork carrying the same commit sha still lands its own observation', {
  category: 'unit',
  reason: 'Drives one authoritative sweep over an original repository and its clone carrying the identical commit sha with identical (empty) adoption items: the evidence inbox dedup key must include the repository identity, otherwise the clone observation collides with the original record name, is treated as duplicate, drops silently while its watermark advances — the fork then reads unobserved forever (server keys commit_bindings by repository identity; review P1 on e9e29108).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-fork-dedupe-'))
  try {
    const origin = join(root, 'origin-repo')
    const repository = await initRepository(origin)
    await writeFile(join(origin, 'app.ts'), 'export const value = 1\n')
    git(origin, ['add', '.'])
    git(origin, ['commit', '--quiet', '-m', 'feat: shared sha'])
    const sharedSha = revParse(origin, 'HEAD')
    const fork = join(root, 'fork-repo')
    git(root, ['clone', '--quiet', origin, fork])
    const forkRepository = await initRepository(fork)
    checkpoint.equal(revParse(fork, 'HEAD'), sharedSha, '克隆携带同一提交 sha')
    checkpoint.notEqual(forkRepository.identity, repository.identity, '两个仓库身份不同（commonDir 不同）')

    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    const args = { dataDir, version: '1.0.0', sessionsRoot, index }
    const cloned = await settleCommitBySha({ ...args, repository: forkRepository, sha: sharedSha })
    checkpoint.equal(cloned.outcome, 'ref_move')
    checkpoint.equal((await sweepCommits({ ...args, repositories: [{ repository: forkRepository }] })).records, 0)
    const committedAt = spawnSync('git', ['show', '-s', '--format=%cI', sharedSha], { cwd: origin, encoding: 'utf8' }).stdout.trim()
    const amend = spawnSync('git', ['commit', '--amend', '--no-edit'], {
      cwd: fork, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: committedAt },
    })
    checkpoint.equal(amend.status, 0, amend.stderr)
    checkpoint.equal(revParse(fork, 'HEAD'), sharedSha)
    const sweep = await sweepCommits({
      dataDir, version: '1.0.0',
      repositories: [{ repository }, { repository: forkRepository }],
      sessionsRoot, index,
    })
    checkpoint.equal(sweep.records, 2, '两个仓库的观察都要落盘：去重键必须含仓库身份')
    const records = await readEvidence(dataDir)
    const identities = new Set(records.filter(record => record.commit.sha === sharedSha).map(record => record.repositoryIdentity))
    checkpoint.equal(identities.size, 2, '同 sha 的两条记录各属其仓库，服务端按 (identity, sha) 各自可读')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a failed capture marks the indexed session stale: the same-round negative stays deferred and heals after the session captures again', {
  category: 'unit',
  reason: 'Drives the real capture pipeline over two sessions in one repository (review P1 on ee05bfc0): a previously indexed session whose capture fails mid-round leaves the index stale while the ledger still covers its directory — the same-round authoritative sweep must not turn that into an honest-looking no_match; the stale marker keeps the negative deferred (index-incomplete) until the next successful capture clears it and the reeval window settles matched.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-stale-session-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionA = 'a1b2c3d4-0000-4000-8000-00000000aaaa'
    const sessionB = 'b1b2c3d4-0000-4000-8000-00000000bbbb'
    const logger = { info() {}, warn() {}, error() {} }
    const directoryOf = (sessionId: string) => join(sessionsRoot, shortSessionDirectory(sessionId))
    const first = 'export const app = 1\n'
    const second = 'export const app = 2\nexport const extra = 3\n'
    const util = 'export const util = 1\n'
    const changed = join(repo, 'app.ts')

    const index = new MutationIndex(dataDir)
    for (const [sessionId, file, content] of [[sessionA, changed, first], [sessionB, join(repo, 'util.ts'), util]] as const) {
      await mkdir(directoryOf(sessionId), { recursive: true })
      await writeFile(join(directoryOf(sessionId), 'session.json'), sessionDocumentOf(sessionId, file, content))
      await writeFile(file, content)
      git(repo, ['add', '.'])
      git(repo, ['commit', '--quiet', '-m', 'feat: first round'])
    }
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    const firstDelivered = await collectEvidence(dataDir)
    checkpoint.equal(firstDelivered.filter(unit => unit.kind === 'commit' && unit.payload.observation.outcome === 'matched').length, 2, '基线：两个提交都 matched（会话已索引）')

    await setTimeout(1_100)
    const turnEndedAt = Date.now()
    await writeFile(join(directoryOf(sessionA), 'session.json'), sessionDocumentOf(sessionA, changed, second, turnEndedAt))
    await writeFile(changed, second)
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'feat: stale index round'])
    const staleSha = revParse(repo, 'HEAD')
    await writeFile(join(directoryOf(sessionA), 'session.json'), '{corrupt json')
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    const staleDelivered = await collectEvidence(dataDir)
    const staleObservations = staleDelivered
      .filter(unit => unit.kind === 'commit')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === staleSha)
    checkpoint.equal(staleObservations.length, 1)
    checkpoint.equal(staleObservations[0].observation.outcome, 'deferred', '已索引会话的采集失败必须让本轮阴性降级为 deferred（索引未穷尽）')
    checkpoint.equal(staleObservations[0].observation.reason, 'index-incomplete', '不得把「索引没跟上」伪装成 no_match（服务端会读成 not_caused）')
    checkpoint.equal((await index.failedSessions()).length, 1, '失败标记留在索引清单里（按规范会话 id 键）')

    await writeFile(join(directoryOf(sessionA), 'session.json'), sessionDocumentOf(sessionA, changed, second, turnEndedAt))
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.deepEqual(await index.failedSessions(), [], '成功采集按 {id, short(id)} 清除失败标记')
    const healedDelivered = await collectEvidence(dataDir)
    const healed = healedDelivered
      .filter(unit => unit.kind === 'commit')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === staleSha)
    checkpoint.equal(healed.length, 1)
    checkpoint.equal(healed[0].observation.outcome, 'matched', '修复后的采集轮以重评窗口自愈：matched 新 digest 记录取代 deferred')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a permanently corrupted indexed session counts only as failed: the watermark never freezes and a backlog beyond the budget still settles', {
  category: 'unit',
  reason: 'Reproduces the review P1 on 4e08f53e (found by Codex) over a real repository and index: a session that was indexed successfully is later corrupted on disk — the failed marker is recorded while the shard projection (contentHash/source) stays in the ledger, so every stat/content check keeps reading it stale. The pending count used to re-admit that session through both stale channels, turning the failed-only watermark exemption (§3.5/§4.1) into a permanent pending barrier: each round re-settled the same earliest 32 commits with zero new records while the 33rd commit never reached an observation. A failed session must count only as failed (failed>0 still keeps negatives deferred and matched out of the terminal ring), so deferred records advance the watermark and the next round drains the backlog.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-failed-watermark-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'e5f6a7b8-0000-4000-8000-00000000eeee'
    const changed = join(repo, 'app.ts')
    const index = new MutationIndex(dataDir)

    await seedSessionDirectory(sessionsRoot, sessionId, changed, 'export const app = 1\n')
    const healthy = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healthy.pending, 0)
    checkpoint.equal(healthy.failed, 0)
    checkpoint.equal(healthy.indexed, 1, '会话 A 成功入索引（台账投影在册）')

    await writeFile(join(sessionsRoot, shortSessionDirectory(sessionId), 'session.json'), '{corrupt json')
    const corrupted = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(corrupted.failed, 1, '损坏会话进失败清单（重试失败照实留待下一轮）')
    checkpoint.equal(corrupted.pending, 0, '失败会话只计 failed——不得再以陈旧/stat 身份重复计入 pending（否则 failed-only 的水位豁免被抵消成屏障）')
    const snapshot = await indexCoverageSnapshot({ dataDir, sessionsRoot, index })
    checkpoint.equal(snapshot.pending, 0, 'status 投影同一口径：失败会话不是待索引缺口')
    checkpoint.equal(snapshot.failed, 1)

    for (let number = 0; number < 32; number += 1) {
      git(repo, ['commit', '--quiet', '--allow-empty', '-m', `chore: backlog ${number}`])
    }
    await setTimeout(1_100 - (Date.now() % 1_000))
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'feat: the thirty-third'])
    const lastSha = revParse(repo, 'HEAD')
    const clock = Date.now()
    const frozen = () => clock

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(first.records, 32, '预算内的 32 条全部落 deferred 记录')
    checkpoint.equal(first.indexIncomplete, 0, 'failed-only 不是未穷尽屏障：不计数、水位推进（2026-11-05 评审 P1）')
    const stateOne = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof stateOne.watermarkMs, 'number', 'failed-only 的 deferred 推进水位（修复前：连续多轮水位不动）')
    checkpoint.equal(stateOne.barrierFloorMs, undefined, '没有 pending 屏障就不留续跑屏障')
    const deferredRecord = (await readEvidence(dataDir)).find(record => record.observation.outcome === 'deferred')
    checkpoint.equal(deferredRecord?.observation.reason, 'index-incomplete', 'failed>0 的阴性仍是 deferred（index-incomplete），不因计数修复伪装成 no_match')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(second.records, 1, '水位推进后第 33 条在下一轮被结算（损坏会话不冻结观察面）')
    checkpoint.equal(second.indexIncomplete, 0)
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 33, '33 条积压提交全部得到观察记录')
    checkpoint.ok(records.some(record => record.commit.sha === lastSha), '最后一条提交不再被饿死（修复前：每轮重复同一批 32 条、第 33 条永远轮不到）')
    checkpoint.deepEqual(await index.failedSessions(), [sessionId], '损坏会话如实留在失败清单（处置可见），不因计数修复被隐藏')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a corrupted session in an irregularly renamed directory counts only as failed: the failed-only watermark exemption still holds', {
  category: 'unit',
  reason: 'Reproduces the review P1 on 66831d02 (found by Codex) over a real repository, index and session root: a session indexed under an irregular directory name is later corrupted on disk. The pre-fix lazy retry could not locate the file from the canonical id, and the resulting failure marker (canonical-id key) was judged dead by the {id, short(id)} liveness projection — so the session kept counting as pending, cancelling the failed-only watermark exemption and starving every commit beyond the per-round budget across the session root. The retry must locate through the ledger-recorded directory and mark failure in both key forms (canonical id + actual directory) so the marker stays live and the session counts only as failed.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-irregular-failed-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'd4c3b2a1-0000-4000-8000-00000000cdef'
    const content = 'export const app = 1\n'
    const changed = join(repo, 'app.ts')
    const directoryName = 'zz-tombstone-31dd'
    const directory = join(sessionsRoot, directoryName)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const index = new MutationIndex(dataDir)

    const healthy = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healthy.indexed, 1, '健康轮：不规则目录经懒索引入索引（触发前提「曾成功索引」）')
    checkpoint.equal(healthy.pending, 0)

    await writeFile(join(directory, 'session.json'), '{corrupt json')
    const corrupted = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.deepEqual(await index.failedSessions(), [sessionId, directoryName], '失败标记按规范 id 与实际读取目录双形态写入')
    checkpoint.equal(corrupted.failed, 1, '目录形态的标记存活：损坏会话只计 failed（修复前：failed=0）')
    checkpoint.equal(corrupted.pending, 0, '不得再以陈旧/stat 身份重复计入 pending（修复前：pending=1，failed-only 水位豁免被抵消成永久屏障）')
    const snapshot = await indexCoverageSnapshot({ dataDir, sessionsRoot, index })
    checkpoint.equal(snapshot.pending, 0, 'status 投影同一口径：失败会话不是待索引缺口')

    for (let number = 0; number < 32; number += 1) {
      git(repo, ['commit', '--quiet', '--allow-empty', '-m', `chore: backlog ${number}`])
    }
    await setTimeout(1_100 - (Date.now() % 1_000))
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'feat: the thirty-third'])
    const lastSha = revParse(repo, 'HEAD')
    const clock = Date.now()
    const frozen = () => clock

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(first.records, 32, '预算内的 32 条全部落 deferred 记录（failed>0 → index-incomplete）')
    checkpoint.equal(first.indexIncomplete, 0, 'failed-only 不是未穷尽屏障：水位照常推进（修复前：pending=1、水位冻结、同一批 32 条反复结算）')
    const stateOne = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof stateOne.watermarkMs, 'number', 'failed-only 的 deferred 推进水位')
    checkpoint.equal(stateOne.barrierFloorMs, undefined, '没有 pending 屏障就不留续跑屏障')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: frozen })
    checkpoint.equal(second.records, 1, '第 33 条在下一轮被结算（不被损坏的不规则会话饿死）')
    const records = await readEvidence(dataDir)
    checkpoint.ok(records.some(record => record.commit.sha === lastSha), '最后一条提交得到观察记录')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a matching-phase read failure defers the repository for retry: no durable deferred record, no watermark advance', {
  category: 'unit',
  reason: 'Reproduces the review P1 on 66831d02 (found by iCode) over a real repository, session root and index: the matching phase reads git blobs and the session snapshot content — a transient failure there (timeout, permissions, antivirus lock) used to be degraded to a per-commit deferred outcome, which in authoritative mode landed as a durable reasonless record and advanced the watermark past the commit (the barrier only looks at coverage counts); once the re-evaluation window slid past, both enumerations skipped the sha and the observation was lost forever. Design 10 §4.1 requires such failures to be thrown so the sweep retries the whole repository with the watermark untouched; the heal must then settle the commit normally.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-plumbing-defer-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = '1a2b3c4d-0000-4000-8000-0000000090ab'
    const content = 'export const app = 1\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(join(directory, 'mutations'), { recursive: true })
    const contentHash = sha256Hex(content)
    await writeFile(join(directory, 'mutations', contentHash), content)
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const index = new MutationIndex(dataDir)

    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: plumbing failure'])
    const sha = revParse(repo, 'HEAD')

    await rm(join(directory, 'mutations', contentHash), { recursive: true, force: true })
    await mkdir(join(directory, 'mutations', contentHash))

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.failures.length, 1, '匹配阶段读取失败进入有界重试')
    checkpoint.ok(first.failures[0]?.reason)
    checkpoint.equal(first.records, 0, '不得把降级 deferred 落成 durable 记录')
    checkpoint.deepEqual(await readEvidence(dataDir), [], 'evidence inbox 零记录（修复前：一条无 reason 的 deferred 已落盘待上行）')
    checkpoint.equal(await exists(join(dataDir, 'state', 'sweep', `${repository.identity}.json`)), false, '状态不写：水位没有越过失败提交（修复前：watermarkMs 已推进、屏障清除）')

    await rm(join(directory, 'mutations', contentHash), { recursive: true, force: true })
    await writeFile(join(directory, 'mutations', contentHash), content)
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.deferred.length, 0)
    checkpoint.equal(second.records, 1, '恢复后同一提交正常结算')
    const records = await readEvidence(dataDir)
    checkpoint.equal(records[0]?.commit.sha, sha)
    checkpoint.equal(records[0]?.observation.outcome, 'matched', '证据不再永久丢失（服务端不再读作 commit_unobserved）')
    const state = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.equal(typeof state.watermarkMs, 'number', '水位在结算成功后才推进')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent settlements serialize through the sweep gate without corrupting state or records', {
  category: 'unit',
  reason: 'Drives sweepCommits and settleCommitBySha concurrently over one repository and one shared dataDir (review P1): the delivery entry, the capture-round sweep and the attribution command execute concurrently in the host worker, and the state read-modify-write plus the same-digest inbox writes used to share one fixed .tmp path — interleaving left an unparseable state file (the repository then defers every round until manual repair) or a corrupted record claimed as failed while the watermark had already advanced. The sweep gate must serialize the state work, and the unique temp names must keep the same-key record whole: the follow-up sweep reads the state cleanly (no corrupt deferral) with the matched sha in the ring and no temp residue.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-concurrent-sweep-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const content = 'export const concurrent = 1\n'
    await seedCandidate(index, repository, 'app.ts', content)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: concurrent settle'])
    const sha = revParse(repo, 'HEAD')
    await mkdir(join(sessionsRoot, 'sess-1'), { recursive: true })
    const stateDir = join(dataDir, 'state', 'sweep')

    const [settled, swept] = await Promise.all([
      settleCommitBySha({ dataDir, version: '1.0.0', repository, sha, sessionsRoot, index }),
      sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index }),
    ])
    checkpoint.equal(settled.outcome, 'matched')
    checkpoint.equal(swept.deferred.includes(repository.identity), false, '仓库本身可读：不进仓库级延后')

    const records = (await readEvidence(dataDir)).filter(record => record.commit.sha === sha)
    checkpoint.equal(records.length, 1, '并发结算同 (repository, sha, digest) 键只落一条完整记录（唯一临时名）')
    checkpoint.equal(records[0].observation.outcome, 'matched')
    checkpoint.equal(records[0].items.length, 1, '记录内容完整（不是两个写者交错出的拼接体）')

    const stateNames = await readdir(stateDir)
    checkpoint.deepEqual(stateNames.filter(name => !name.endsWith('.json')), [], '状态目录无临时文件残留')
    const state = JSON.parse(await readFile(join(stateDir, `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.equal(state.schema, 1)
    checkpoint.ok((state.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === sha), '窗口内的完整命中登记进环候补（settleCommitBySha 的登记不被并发 sweep 回卷）')

    const matured = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.deepEqual(matured.deferred, [])
    checkpoint.ok((JSON.parse(await readFile(join(stateDir, `${repository.identity}.json`), 'utf8')).matched as string[]).includes(sha), '证据窗口关闭后候补进终态环（并发写者不丢状态）')

    const followUp = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.deepEqual(followUp.deferred, [], '状态可解析：后续轮不因并发写损坏而持续 deferred')
    checkpoint.equal(followUp.indexRepairs, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a consent revoked mid-flight voids the sweep round without landing evidence', {
  category: 'unit',
  reason: 'Drives sweepCommits with a consent predicate that flips off between the entry check and the evidence write (review P1 on d4f7025d): the delivery entry only guards arrival, and the round waits on repository reads and the sweep gate — a revoke during that window must void the whole round (aborted, consentRevoked, zero evidence inbox writes, no watermark advance), with the commit re-settled by a later round once consent is re-enabled.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-consent-revoke-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const content = 'export const consented = 1\n'
    await mkdir(join(sessionsRoot, 'sess-1'), { recursive: true })
    class RevokingIndex extends MutationIndex {
      consentOn = true
      async load(identity: string, paths: string[]) {
        this.consentOn = false
        return await super.load(identity, paths)
      }
    }
    const index = new RevokingIndex(dataDir)
    await seedCandidate(index, repository, 'app.ts', content)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: consent window'])
    const sha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const voided = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      consent: () => index.consentOn,
    })
    checkpoint.equal(voided.aborted, true, '在途撤销即整轮作废（aborted 如实带出，不升温为失败）')
    checkpoint.equal(voided.consentRevoked, 1, '撤销前已开始的提交结算被作废并显式计数')
    checkpoint.equal(voided.records, 0)
    checkpoint.equal(voided.matched, 0)
    checkpoint.deepEqual(await readEvidence(dataDir), [], '证据 inbox 零写入：撤销后不落任何采集事实')
    const voidedState = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(voidedState.watermarkMs, undefined, '作废的提交不推进水位（重新开启后由下一轮重结算）')

    const settled = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      consent: () => true,
    })
    checkpoint.equal(settled.aborted, false)
    checkpoint.equal(settled.matched, 1, '重新开启后同一提交重结算 matched')
    checkpoint.equal(settled.records, 1)
    const records = (await readEvidence(dataDir)).filter(record => record.commit.sha === sha)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].observation.outcome, 'matched')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a consent revoked after the attribution entry check voids the settlement round', {
  category: 'unit',
  reason: 'Drives settleCommitBySha with a consent predicate that flips off after the entry check (review P1 on d4f7025d): the command performs reflog reads, a lazy index round (reading sessions and writing index shards) and the evidence write after its entry gate — a revoke in that window must void the round (consent_revoked, zero evidence, no sweep state written), and a retry with consent re-enabled settles normally.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-consent-command-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const content = 'export const command = 1\n'
    await seedCandidate(index, repository, 'app.ts', content)
    await mkdir(join(sessionsRoot, 'sess-1'), { recursive: true })
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: command window'])
    const sha = revParse(repo, 'HEAD')
    const stateDir = join(dataDir, 'state', 'sweep')

    let consentCalls = 0
    const voided = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha, sessionsRoot, index,
      consent: () => { consentCalls += 1; return consentCalls < 2 },
    })
    checkpoint.equal(voided.outcome, 'consent_revoked', '在途撤销以 consent_revoked 如实返回，由命令面显式拒绝')
    checkpoint.equal(voided.written, false)
    checkpoint.deepEqual(await readEvidence(dataDir), [], '证据 inbox 零写入')
    checkpoint.equal((await readdir(stateDir).catch(() => [] as string[])).length, 0, '不落 sweep 状态（作废的轮次不留下进度痕迹）')

    const settled = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha, sessionsRoot, index,
      consent: () => true,
    })
    checkpoint.equal(settled.outcome, 'matched', '重新开启后同一命令重试结算 matched')
    checkpoint.equal(settled.written, true)
    checkpoint.equal((await readEvidence(dataDir)).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a budget-skipped session leaves a claimable journal recapture record', {
  category: 'unit',
  reason: 'Drives the targeted capture with an exhausted deadline over a previously indexed session (review P1): the old design wrote an index failed marker on budget skip — its clearing depended on a future successful capture that may never come (no new journal events, out of the scan window), leaving one live marker to defer every repository negative forever. The skip must instead write a deterministic-key journal recapture record that any later round claims, and leave failedSessions empty.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-budget-skip-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const sessionId = 'c3d4e5f6-0000-4000-8000-00000000c0de'
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const first = 'export const budget = 1\n'
    const second = 'export const budget = 2\nexport const extra = 3\n'
    const changed = join(repo, 'app.ts')

    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, first))
    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    await writeFile(changed, first)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: first round'])
    let capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    checkpoint.equal((await capture.capture({ sessionsRoot, scan: false })).outcome, 'captured')

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, second))
    const skipped = await capture.captureSessionsByIds(sessionsRoot, [sessionId], Date.now())
    checkpoint.deepEqual(skipped.budgetSkipped, [sessionId], '预算到点：会话本轮不动、如实列入 budgetSkipped')
    checkpoint.deepEqual(await new MutationIndex(dataDir).failedSessions(), [], '预算跳过不得写失败标记（设置与清除条件不对称的永久闸门）')
    const recaptured = (await readJournal(dataDir)).filter(record => record.sessionId === sessionId)
    checkpoint.equal(recaptured.length, 1, '跳过会话落一条补采记录')
    checkpoint.equal(recaptured[0].kind, 'session-recapture')

    const skippedAgain = await capture.captureSessionsByIds(sessionsRoot, [sessionId], Date.now())
    checkpoint.deepEqual(skippedAgain.budgetSkipped, [sessionId])
    checkpoint.equal((await readJournal(dataDir)).filter(record => record.sessionId === sessionId).length, 1, '重复跳过不产生第二条补采记录')

    capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    const healed = await capture.capture({ sessionsRoot, scan: false })
    checkpoint.equal(healed.outcome, 'captured')
    checkpoint.equal(healed.sessions, 1, '补采记录被认领：该会话进入本轮采集')
    checkpoint.equal((await readJournal(dataDir)).filter(record => record.sessionId === sessionId).length, 0, '认领后补采记录被消费')
    checkpoint.deepEqual(await new MutationIndex(dataDir).failedSessions(), [], '全程无失败标记存活')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a covered session with an unclaimed journal record defers negatives only while its content left the ledger hash', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over an indexed session that carries an unclaimed journal record (review P1 redesign): the record alone is not staleness — the targeted sync path refreshes the index without claiming records, so only the content hash comparison decides. While the session.json has actually changed, the same-round negative must stay deferred (index-incomplete, watermark barrier) and the commit must re-settle matched after the record is claimed and the session re-captured; with the record present but the content unchanged, the negative must settle terminal immediately (no false deferral window).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-stale-signal-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const sessionId = 'd4e5f6a7-0000-4000-8000-00000000000d'
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const first = 'export const signal = 1\n'
    const second = 'export const signal = 2\nexport const extra = 4\n'
    const changed = join(repo, 'app.ts')
    const turnEndedAt = Date.now()

    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, first, turnEndedAt))
    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    await writeFile(changed, first)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: baseline round'])
    let capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    checkpoint.equal((await capture.capture({ sessionsRoot, scan: false })).outcome, 'captured')
    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    await setTimeout(1_100)

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, second, Date.now()))
    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    await writeFile(changed, second)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: stale window round'])
    const staleSha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const stale = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(stale.indexIncomplete, 0, 'stat 陈旧在覆盖判定内同轮重采自愈（不留屏障）')
    const staleRecords = (await readEvidence(dataDir)).filter(record => record.commit.sha === staleSha)
    checkpoint.equal(staleRecords.length, 1)
    checkpoint.equal(staleRecords[0].observation.outcome, 'matched', '重采后的新内容参与结算：不把「索引没跟上」写成诚实模样的阴性')
    checkpoint.equal(staleRecords[0].items[0].sessionId, sessionId)
    const staleState = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.ok((staleState.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === staleSha), '同轮重采后的完整命中登记进环候补（提交仍在证据窗口内）')

    capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    const healed = await capture.capture({ sessionsRoot, scan: false })
    checkpoint.equal(healed.outcome, 'captured')
    const healedRecords = (await collectEvidence(dataDir))
      .filter(unit => unit.kind === 'commit')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === staleSha)
    checkpoint.equal(healedRecords.filter(payload => payload.observation.outcome === 'matched').length, 1, '陈旧轮的 matched 记录随轮 3 物化上行（服务端按 observed_at 取最新）')

    await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    await setTimeout(1_100)
    await writeFile(changed, 'export const signal = 99\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'chore: fresh record, unchanged content'])
    const freshSha = revParse(repo, 'HEAD')
    const fresh = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(fresh.indexIncomplete, 0, '未认领记录 + 内容核对一致：不是陈旧，不得制造假 deferral 窗口')
    const freshRecords = (await readEvidence(dataDir)).filter(record => record.commit.sha === freshSha)
    checkpoint.equal(freshRecords.length, 1)
    checkpoint.equal(freshRecords[0].observation.outcome, 'no_match', '覆盖完整时阴性照常终态化')
    checkpoint.equal(freshRecords[0].observation.reason, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the lazy index retries covered-but-marked sessions without new journal events', {
  category: 'unit',
  reason: 'Drives the lazy coverage round over an indexed session that carries a failed marker from a broken capture (review P1): the retry set used to contain only unindexed directories, so a covered session with a live marker had no second clearing path — one live marker kept every repository negative deferred forever. After the session file is repaired, a lazy round (no journal event, no scan) must re-capture it, clear the marker, and a subsequent negative must settle terminal instead of deferred.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-marked-retry-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const sessionId = 'e5f6a7b8-0000-4000-8000-000000000e0f'
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    const content = 'export const marked = 1\n'
    const changed = join(repo, 'app.ts')

    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })

    await writeFile(join(directory, 'session.json'), '{corrupt json')
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.failedSessions()).length, 1, '真实失败照常落标记（预算跳过才改走 journal 补采记录）')

    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    const healed = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(healed.failed, 0, '重试成功后失败标记清空（第二条清除路径不依赖新事件）')
    checkpoint.deepEqual(await index.failedSessions(), [])
    checkpoint.equal(healed.pending, 0, '陈旧核对通过：台账与磁盘内容一致')

    await setTimeout(1_100)
    await writeFile(changed, 'export const marked = 99\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'chore: negative after marker cleared'])
    const settled = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(settled.indexIncomplete, 0, '无存活标记时阴性不再恒 deferred')
    const records = await readEvidence(dataDir)
    checkpoint.ok(records.every(record => record.observation.outcome !== 'deferred'), '终态阴性不被失败标记降级')
    checkpoint.ok(records.some(record => record.observation.outcome === 'no_match'), '阴性照常落盘终态')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('claimed sessions beyond the per-pass batch keep a recapture signal', {
  category: 'unit',
  reason: 'Drives a full capture round with a pass limit smaller than the claimed batch (review P1 on 1d006a08): claimJournal consumes up to 200 trigger records while the pass processes only the first maxSessionsPerPass sessions — the count-cut tail neither hits the deadline-skip branch nor keeps an unclaimed signal, so its content changes become invisible to the staleness check and the stale index reads as exhausted (persistent wrong no_candidates, verified by the reviewer with a 51-session probe). The cut tail must keep a deterministic recapture record, stay a coverage gap while unclaimed, and heal after the next pass re-captures the session.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-batch-cut-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const logger = { info() {}, warn() {}, error() {} }
    const sessions = ['f1a2b3c4-0000-4000-8000-0000000000aa', 'f2b3c4d5-0000-4000-8000-0000000000bb', 'f3c4d5e6-0000-4000-8000-0000000000cc'] as const
    const first = 'export const batch = 1\n'
    const second = 'export const batch = 2\nexport const extra = 5\n'
    const changed = join(repo, 'app.ts')
    const directoryOf = (sessionId: string) => join(sessionsRoot, shortSessionDirectory(sessionId))

    for (const sessionId of sessions) {
      await mkdir(directoryOf(sessionId), { recursive: true })
      await writeFile(join(directoryOf(sessionId), 'session.json'), sessionDocumentOf(sessionId, changed, first))
      await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
    }
    let capture = new CapturePipeline({ dataDir, logger, maxSessionsPerPass: 3 })
    await capture.initialize()
    checkpoint.equal((await capture.capture({ sessionsRoot, scan: false })).outcome, 'captured')
    const index = new MutationIndex(dataDir)
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })

    await writeFile(join(directoryOf(sessions[2]!), 'session.json'), sessionDocumentOf(sessions[2]!, changed, second, Date.now()))
    for (const sessionId of sessions) {
      await recordIcodeHookEvent({ dataDir, event: 'after_turn', payload: { session_id: sessionId, cwd: repo } })
      await setTimeout(12)
    }
    const beforeClaim = await indexCoverageSnapshot({ dataDir, sessionsRoot, index })
    checkpoint.ok(beforeClaim.pending >= 1, '截断尾部的会话仍是覆盖缺口（源 stat 离开台账读前值）——信号链未断')
    capture = new CapturePipeline({ dataDir, logger, maxSessionsPerPass: 2 })
    await capture.initialize()
    checkpoint.equal((await capture.capture({ sessionsRoot, scan: false })).outcome, 'captured')
    const recaptured = (await readJournal(dataDir)).filter(record => record.kind === 'session-recapture')
    checkpoint.equal(recaptured.length, 1, '认领后截断的尾部恰留一条补采记录（A/B 已处理并被消费）')
    checkpoint.equal(recaptured[0].sessionId, sessions[2], '被截断的是批次尾部的会话')

    await writeFile(changed, second)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: batch cut window'])
    const cutSha = revParse(repo, 'HEAD')
    const cutSweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(cutSweep.indexIncomplete, 0, '截断尾部的陈旧在覆盖判定内同轮重采自愈')
    const cutRecords = (await readEvidence(dataDir)).filter(record => record.commit.sha === cutSha)
    checkpoint.equal(cutRecords[0].observation.outcome, 'matched', '重采后的新内容命中（截断不产出持久错误阴性）')

    capture = new CapturePipeline({ dataDir, logger, maxSessionsPerPass: 3 })
    await capture.initialize()
    const healed = await capture.capture({ sessionsRoot, scan: false })
    checkpoint.equal(healed.outcome, 'captured')
    checkpoint.equal((await readJournal(dataDir)).length, 0, '补采记录被认领消费')
    const healedRecords = (await collectEvidence(dataDir))
      .filter(unit => unit.kind === 'commit')
      .map(unit => unit.payload)
      .filter(payload => payload.commit.sha === cutSha)
    checkpoint.equal(healedRecords.filter(payload => payload.observation.outcome === 'matched').length, 1, '截断轮的 matched 记录随轮 3 物化上行（服务端按 observed_at 取最新）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an oversized evidence record is dropped explicitly without freezing the watermark: later commits still settle', {
  category: 'unit',
  reason: 'Drives the authoritative sweep with a tiny per-record byte budget over a real temporary repository (review P1 on ee05bfc0): a deterministic budget rejection is counted as oversizedEvidence, never enters the matched ring, and still advances the watermark — while an entry-budget failure (transient) keeps the barrier, so the repository observation face cannot be frozen by one unshippable record.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-oversized-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const index = new MutationIndex(dataDir)
    const big = 'export const big = 1\n'
    await writeFile(join(repo, 'big.ts'), big)
    git(repo, ['add', 'big.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: oversized record'])
    await seedCandidate(index, repository, 'big.ts', big)
    await writeFile(join(repo, 'small.ts'), 'export const small = 2\n')
    git(repo, ['add', 'small.ts'])
    git(repo, ['commit', '--quiet', '-m', 'chore: after the oversized one'])

    const dropped = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      inboxMaxRecordBytes: 1,
    })
    checkpoint.equal(dropped.oversizedEvidence, 2, '两个提交的证据记录都超预算被显式放弃')
    checkpoint.equal(dropped.unwritten, 0, '确定性拒写不占用「下一轮重试」的屏障语义')
    checkpoint.equal(dropped.records, 0)
    checkpoint.equal(dropped.matched, 0, '被放弃的证据不得进 matched 终态环（matched 且完整但非 durable）')
    checkpoint.deepEqual(await readEvidence(dataDir), [], 'inbox 无记录；拒写证据落在 failed 目录与 overflow 计数（显式、可见）')

    const beyondWindow = () => Date.now() + 11 * 60 * 1_000
    const settled = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: beyondWindow,
    })
    checkpoint.equal(settled.records, 0, '水位已越过两个提交：观察面没有被单条超大记录冻结')
    checkpoint.equal(settled.oversizedEvidence, 0)

    await setTimeout(1_100)
    await writeFile(join(repo, 'later.ts'), 'export const later = 3\n')
    git(repo, ['add', 'later.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: after the freeze would have started'])
    const alive = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, now: () => Date.now() + 12 * 60 * 1_000,
    })
    checkpoint.equal(alive.records, 1, '屏障之后的提交照常产出观察记录')
    checkpoint.equal(alive.oversizedEvidence, 0)
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].commit.sha, revParse(repo, 'HEAD'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a matched over an unexhausted index does not advance the watermark: a backlog commit outside every reeval window re-attributes once the lazy index catches up', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real repository with 17 session directories (review P1 on 7f9efd917, found by Codex): the old session was indexed first and its candidate file_exact-matches every adoptable file, while the newer session (same content, later t_end) stays pending past the 16-per-round lazy budget. Round one matches the OLD session attribution — advancing the watermark past it would strand the commit outside both the new-commit and reeval enumerations (the session floor predates nothing relevant and the window slides away), leaving the wrong attribution with no automatic correction. Round one must hold the watermark (index-incomplete barrier), and round two (clock beyond the reeval window, so only the recorded barrier floor can reach the commit) re-settles with the newer candidate winning tEnd-descending disambiguation, entering the terminal ring with a new-digest record.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-matched-incomplete-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const content = 'export const attribution = 1\n'
    const changed = join(repo, 'app.ts')
    const oldId = 'aaaa0000-0000-4000-8000-0000000000d1'
    const oldDirectory = join(sessionsRoot, shortSessionDirectory(oldId))
    await mkdir(oldDirectory, { recursive: true })
    await writeFile(join(oldDirectory, 'session.json'), sessionDocumentOf(oldId, changed, content, Date.now() - 120_000))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.size, 1, '基线：旧会话候选已在索引里')
    const freshId = 'ffff0000-0000-4000-8000-0000000000e1'
    const freshDirectory = join(sessionsRoot, shortSessionDirectory(freshId))
    await mkdir(freshDirectory, { recursive: true })
    await writeFile(join(freshDirectory, 'session.json'), sessionDocumentOf(freshId, changed, content, Date.now() - 30_000))
    for (let number = 0; number < 16; number += 1) {
      const decoyId = `dec${String(number).padStart(3, '0')}00000-0000-4000-8000-000000000000`
      await mkdir(join(sessionsRoot, shortSessionDirectory(decoyId)), { recursive: true })
      await writeFile(join(sessionsRoot, shortSessionDirectory(decoyId), 'session.json'),
        sessionDocumentOf(decoyId, join(root, 'outside', `d${number}.txt`), 'unrelated\n'))
    }
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: backlog match'])
    const commitSha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const floorAhead = Date.now() + 60_000
    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index })
    checkpoint.equal(first.records, 1, '未穷尽索引上的 matched 记录照常落盘（正结果事实）')
    checkpoint.equal(first.matched, 0, 'matched 无终态资格（索引未穷尽）')
    checkpoint.equal(first.indexIncomplete, 1, '未穷尽索引上的 matched 构成屏障（显式计数）')
    const roundOne = await readEvidence(dataDir)
    checkpoint.equal(roundOne.length, 1)
    checkpoint.equal(roundOne[0].observation.outcome, 'matched')
    checkpoint.equal(roundOne[0].items[0].sessionId, oldId, '暂态归属落在已索引的旧候选上（tEnd 更早）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.equal(stateOne.watermarkMs, undefined, '水位不得越过未终态 matched（评审 P1：重评窗口外的积压提交靠它保留自愈资格）')
    checkpoint.equal(typeof stateOne.barrierFloorMs, 'number', '无水位时以屏障位置留续跑下界')
    checkpoint.deepEqual(stateOne.matched, [], '未穷尽索引上的命中不得进 matched 终态环')

    const second = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(second.records, 1, '重结算产出新 digest 记录（归属改选：items 不同）')
    checkpoint.equal(second.matched, 1, '索引穷尽后的重结算完整命中')
    checkpoint.equal(second.indexIncomplete, 0)
    const roundTwo = await readEvidence(dataDir)
    checkpoint.equal(roundTwo.length, 2, '暂态与改选两条记录并列：服务端按 observed_at 取最新')
    const reattributed = roundTwo.find(record => record.observation.outcome === 'matched' && record.items[0].sessionId === freshId)
    checkpoint.ok(reattributed, '重结算改选新会话（tEnd 降序消歧）')
    checkpoint.notEqual(roundTwo[0].digest, roundTwo[1].digest)
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.ok((stateTwo.matched as string[]).includes(commitSha), '穷尽后的正确归属进终态环')
    checkpoint.equal(typeof stateTwo.watermarkMs, 'number', '终态落定后水位推进')
    checkpoint.equal(stateTwo.barrierFloorMs, undefined, '水位推进即清除屏障下界')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a single-commit settlement stamps the record with the evidence snapshot time, not the completion time: a slow stale settlement cannot outrank a fresher one by observed_at', {
  category: 'unit',
  reason: 'Drives settleCommitBySha over a real repository with an indexed, quiet session (review P1 on 7f9efd917, found by Codex): the settlement body waits on git/blob reads outside the sweep gate, and a stale snapshot completing late used to stamp record.at with the completion moment — the server-side observed_at ordering ("latest observation wins") would then let it overwrite a fresher authoritative settlement and the sha may already sit in the terminal ring with no correction path. The consent predicate is re-checked between the index load and the record write, so the test advances the clock by one hour at that point (simulating the wait): the written record must carry the pre-wait snapshot time.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-observed-at-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '0b5e0000-0000-4000-8000-000000000001'
    const content = 'export const snapshotTime = 1\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content))
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: snapshot time'])
    const commitSha = revParse(repo, 'HEAD')
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    let clockAt = Date.now()
    let snapshotClock = 0
    const realLoad = index.load.bind(index)
    index.load = async (identity: string, paths: string[]) => {
      const outcome = await realLoad(identity, paths)
      snapshotClock = clockAt
      return outcome
    }
    const settled = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index,
      now: () => clockAt,
      consent: () => {
        if (snapshotClock !== 0) clockAt = snapshotClock + 3_600_000
        return true
      },
    })
    checkpoint.equal(settled.outcome, 'matched')
    checkpoint.ok(settled.complete, '索引静默且穷尽：完整命中具备终态资格')
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(clockAt, snapshotClock + 3_600_000, '时钟确实在快照之后被拨快（等待被注入）')
    checkpoint.equal(Date.parse(records[0].at), snapshotClock, '记录 at = 证据快照时刻（等待前的读值），不取等待后的完成时刻')
    checkpoint.equal(records[0].items[0].sessionId, sessionId)
    const state = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(state.matched, [], '快照时刻语义不受影响，但提交仍在证据窗口内：只登记候补、不进终态环')
    checkpoint.ok((state.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '窗口内的完整命中登记进环候补')

    const matured = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(matured.outcome, 'matched')
    checkpoint.equal((await readEvidence(dataDir)).length, 1, '同 digest 重结算不重复落盘')
    checkpoint.ok((JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')).matched as string[]).includes(commitSha), '证据窗口关闭后进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the terminal ring admission requires a quiet index: a session that grows during the settlement holds the ring and re-settles on the next round', {
  category: 'unit',
  reason: 'Drives the authoritative sweep with a consent predicate that synchronously rewrites the (indexed, matching) session document at the first commit boundary — after the coverage check but before the state write (review P1 on 7f9efd917, found by Codex): the matched-complete result was computed from the pre-growth snapshot, and ringing it would freeze an attribution that misses the in-flight growth (admissible for a commit made within the tolerance window). The ring admission re-probes the source stats and must hold the ring for the round; the next round re-captures the grown session, re-settles the same digest idempotently and only then enters the ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-quiet-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '1c6f0000-0000-4000-8000-000000000002'
    const content = 'export const quietRing = 1\n'
    const changed = join(repo, 'app.ts')
    const tEnd = Date.now() - 60_000
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content, tEnd))
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: quiet ring'])
    const commitSha = revParse(repo, 'HEAD')
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    const grownDocument = JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 2, turn_count: 2, primary_cwd: join(dirnameOf(changed)) },
      state: {
        turn_counter: 2,
        messages: [],
        chrys_mutations: { turns: [
          { turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: sha256Hex(content), t_end: tEnd }] },
          { turn_id: 2, mutations: [{ path: join(root, 'outside', 'extra.txt'), operation: 'create', source: 'write_file', after_hash: sha256Hex('extra\n'), t_end: Date.now() }] },
        ] },
      },
    })
    const sessionFile = join(directory, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    let consentCalls = 0
    const first = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      consent: () => {
        consentCalls += 1
        if (consentCalls === 3) writeFileSync(sessionFile, grownDocument)
        return true
      },
    })
    checkpoint.equal(first.records, 1, 'matched-complete 记录像常落盘（正结果事实）')
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '结算期间会话仍在增长（stat 陈旧）：进环的静默前置扣住终态环')
    checkpoint.equal(typeof stateOne.watermarkMs, 'number', '完整命中的水位照常推进（提交由重评窗口承接改判）')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(second.records, 0, '重结算同 digest：duplicate 不产新记录')
    checkpoint.equal(second.matched, 1, '重采后索引静默：同结果重结算完整命中')
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateTwo.matched, [], '提交仍在证据窗口内：静默且完整也只登记候补')
    checkpoint.ok((stateTwo.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '静默后的完整命中保留在候补清单')

    const third = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(third.records, 0, '候补重结算同 digest：duplicate 不产新记录')
    checkpoint.ok((JSON.parse(await readFile(stateFile, 'utf8')).matched as string[]).includes(commitSha), '证据窗口关闭且索引静默后才进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an indexed session whose session.json grew past the ledger stat counts as a coverage gap and is re-captured before the settlement', {
  category: 'unit',
  reason: 'Indexes a session whose mutation does not match the commit, then grows the session document to the committed content without any journal signal (review P1 on 7f9efd917, found by Codex — mid-turn growth is invisible to the signal-based staleness check, so the old coverage would read the index as exhausted): the coverage must see the stat mismatch, re-capture the session in the same round ("settlement waits for collection to catch up") and settle matched to the grown content; without the stat check the sweep would write an honest-looking no_match over missing adoption evidence.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-stat-stale-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '2d700000-0000-4000-8000-000000000003'
    const initial = 'export const before = 1\n'
    const grown = 'export const after = 2\n'
    const changed = join(repo, 'app.ts')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, initial, Date.now() - 90_000))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal((await index.load(repository.identity, ['app.ts'])).byPath.size, 1, '基线：旧内容候选已在索引里')
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, grown, Date.now() - 30_000))
    await writeFile(changed, grown)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: grown content'])
    const commitSha = revParse(repo, 'HEAD')

    const sweep = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(sweep.indexIncomplete, 0, 'stat 陈旧在覆盖判定内同轮重采自愈（不留屏障）')
    checkpoint.equal(sweep.matched, 1, '重采后的候选完整命中（结算等采集跟上）')
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].observation.outcome, 'matched', '不得把「索引没跟上」写成诚实模样的阴性')
    checkpoint.equal(records[0].items[0].sessionId, sessionId)
    const state = JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.ok((state.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '同轮重采后的完整命中登记进环候补（提交仍在证据窗口内）')

    const matured = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(matured.records, 0, '候补重结算同 digest：duplicate 不产新记录')
    checkpoint.ok((JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')).matched as string[]).includes(commitSha), '证据窗口关闭后才进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a single-commit ring admission requires the index generation of the settle snapshot: a concurrent refresh during the settlement holds the ring', {
  category: 'unit',
  reason: 'Drives settleCommitBySha over a real repository with an indexed old session and an indexed, stat-quiet active session whose newer same-content mutation lands and gets captured during the settlement git/blob reads (review P1 on a936d5a5, found by Codex — simulated by wrapping index.load to rewrite the active session and re-capture it after the snapshot): the settlement matches the old session with complete=true (coverage was clean at entry) and writes the record, but the ring admission must verify the ledger is still the snapshot version — the source-stat check is blind here (the refreshed ledger matches disk). Without the generation check the stale attribution enters the terminal ring with no correction path; a second trigger with the current index re-selects the active session and only then rings it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-generation-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const sessionB = 'b8c9d0e2-0000-4000-8000-000000000b1b'
    const content = 'export const ringGeneration = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(join(sessionsRoot, sessionA), { recursive: true })
    const directoryB = join(sessionsRoot, shortSessionDirectory(sessionB))
    await mkdir(directoryB, { recursive: true })
    await seedCandidate(index, repository, 'app.ts', content, sessionA)
    await writeFile(join(directoryB, 'session.json'), sessionDocumentOf(sessionB, join(root, 'outside', 'b.txt'), 'unrelated\n'))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: ring generation'])
    const commitSha = revParse(repo, 'HEAD')
    const commitMs = Date.parse((await commitDetails(repo, commitSha))!.committer.at)
    const sessionFileB = join(directoryB, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const realLoad = index.load.bind(index)
    let refreshed = false
    index.load = async (identity: string, paths: string[]) => {
      const outcome = await realLoad(identity, paths)
      if (!refreshed) {
        refreshed = true
        await writeFile(sessionFileB, sessionDocumentOf(sessionB, changed, content, commitMs))
        await ensureIndexCoverage({ dataDir, sessionsRoot, index: new MutationIndex(dataDir) })
      }
      return outcome
    }

    const first = await settleCommitBySha({ dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index })
    checkpoint.equal(first.outcome, 'matched')
    checkpoint.ok(first.complete, '覆盖在入口判定时穷尽：完整命中具备终态资格（进环与否是另一道前置）')
    checkpoint.equal(first.items[0].sessionId, sessionA, '结算用的是刷新前的候选快照（暂态归属）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '快照之后索引被并发刷新：代数核对扣住终态环（源 stat 核对对此盲——刷新后的台账与磁盘一致）')
    checkpoint.equal((await readEvidence(dataDir)).length, 1, 'matched 记录照常落盘（正结果事实）')

    const second = await settleCommitBySha({ dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(second.outcome, 'matched')
    checkpoint.equal(second.items[0].sessionId, sessionB, '新快照重结算：消歧改选更晚的当前会话候选')
    checkpoint.ok(second.complete)
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateTwo.matched, [], '提交仍在证据窗口内：改选后的完整命中先登记候补')
    checkpoint.ok((stateTwo.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '改选后的完整命中登记进环候补')
    checkpoint.equal((await readEvidence(dataDir)).length, 2, '暂态与改选两条记录并列（新 digest）')

    const third = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(third.outcome, 'matched')
    checkpoint.equal(third.items[0].sessionId, sessionB)
    checkpoint.ok((JSON.parse(await readFile(stateFile, 'utf8')).matched as string[]).includes(commitSha), '证据窗口关闭且索引版本一致的重结算进终态环')
    checkpoint.equal((await readEvidence(dataDir)).length, 2, '同 digest 重结算不重复落盘')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a sweep ring admission requires the index generation of the settle snapshot: a concurrent refresh during the commit loop holds the ring and the reeval window re-settles', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over the same concurrent-refresh fixture (review P1 on a936d5a5): the coverage is computed clean before the commit loop, the settle reads its candidate snapshot, and the wrapped index.load refreshes the active session during the settle — the matched-complete result is durable so the watermark advances, but the ring admission must hold the sha (generation superseded) instead of freezing the stale attribution. The next sweep re-settles the commit through the reeval window with the current candidates, re-selects the active session and only then enters the ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-generation-sweep-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const sessionB = 'b8c9d0e3-0000-4000-8000-000000000b2b'
    const content = 'export const sweepGeneration = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(join(sessionsRoot, sessionA), { recursive: true })
    const directoryB = join(sessionsRoot, shortSessionDirectory(sessionB))
    await mkdir(directoryB, { recursive: true })
    await seedCandidate(index, repository, 'app.ts', content, sessionA)
    await writeFile(join(directoryB, 'session.json'), sessionDocumentOf(sessionB, join(root, 'outside', 'b.txt'), 'unrelated\n'))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: sweep generation'])
    const commitSha = revParse(repo, 'HEAD')
    const commitMs = Date.parse((await commitDetails(repo, commitSha))!.committer.at)
    const sessionFileB = join(directoryB, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const realLoad = index.load.bind(index)
    let refreshed = false
    index.load = async (identity: string, paths: string[]) => {
      const outcome = await realLoad(identity, paths)
      if (!refreshed) {
        refreshed = true
        await writeFile(sessionFileB, sessionDocumentOf(sessionB, changed, content, commitMs))
        await ensureIndexCoverage({ dataDir, sessionsRoot, index: new MutationIndex(dataDir) })
      }
      return outcome
    }

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.records, 1, 'matched-complete 记录照常落盘（正结果事实）')
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    checkpoint.equal((await readEvidence(dataDir))[0].items[0].sessionId, sessionA, '结算用的是刷新前的候选快照')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '快照之后索引被并发刷新：代数核对扣住终态环')
    checkpoint.equal(typeof stateOne.watermarkMs, 'number', '完整命中的水位照常推进（提交由重评窗口承接改判）')

    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir) })
    checkpoint.equal(second.records, 1, '重结算产出新 digest 记录（归属改选：items 不同）')
    checkpoint.equal(second.matched, 1)
    const roundTwo = await readEvidence(dataDir)
    checkpoint.equal(roundTwo.length, 2, '暂态与改选两条记录并列：服务端按 observed_at 取最新')
    checkpoint.ok(roundTwo.some(record => record.items[0]?.sessionId === sessionB), '重结算改选当前会话（tEnd 降序消歧）')
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateTwo.matched, [], '提交仍在证据窗口内：改选后的完整命中先登记候补')
    checkpoint.ok((stateTwo.ringHeld as Array<{ sha: string }> | undefined ?? []).some(item => item.sha === commitSha), '改选后的完整命中登记进环候补')

    const third = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(third.records, 0, '候补重结算同 digest：duplicate 不产新记录')
    checkpoint.ok((JSON.parse(await readFile(stateFile, 'utf8')).matched as string[]).includes(commitSha), '证据窗口关闭且索引版本一致的重结算进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a ring admission held outside the reeval window stays re-settleable through the recorded held list: the next authoritative round re-settles and admits it', {
  category: 'unit',
  reason: 'Drives the authoritative sweep twice over a real repository with the session floor placed after the commit and the second round clocked past the sliding reeval window (review P1 on 0ba89c6bc, found by Codex): round one settles matched-complete-durable and advances the watermark, but the ring admission re-probe sees the session file grow during the settlement (a wrapped index.load rewrites the document after the candidate snapshot). Without a recorded correction path the sha leaves both enumerations — afterWatermark for new commits, at>=windowFloor for reeval — freezing the stale attribution with no automatic correction; the held list must keep it re-settleable so the out-of-window second round re-captures the grown session, re-settles the same digest idempotently and admits it into the terminal ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-held-window-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '3e810000-0000-4000-8000-0000000000c3'
    const content = 'export const heldRing = 1\n'
    const changed = join(repo, 'app.ts')
    const tEnd = Date.now() - 60_000
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, changed, content, tEnd))
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: held ring'])
    const commitSha = revParse(repo, 'HEAD')
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    const grownDocument = JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, message_count: 2, turn_count: 2, primary_cwd: join(dirnameOf(changed)) },
      state: {
        turn_counter: 2,
        messages: [],
        chrys_mutations: { turns: [
          { turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: sha256Hex(content), t_end: tEnd }] },
          { turn_id: 2, mutations: [{ path: join(root, 'outside', 'extra.txt'), operation: 'create', source: 'write_file', after_hash: sha256Hex('extra\n'), t_end: Date.now() }] },
        ] },
      },
    })
    const sessionFile = join(directory, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const realLoad = index.load.bind(index)
    let grown = false
    index.load = async (identity: string, paths: string[]) => {
      const outcome = await realLoad(identity, paths)
      if (!grown) {
        grown = true
        writeFileSync(sessionFile, grownDocument)
      }
      return outcome
    }
    const floorAhead = Date.now() + 60_000
    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index })
    checkpoint.equal(first.records, 1, 'matched-complete 记录照常落盘（正结果事实）')
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '结算期间会话仍在增长（stat 陈旧）：进环的静默前置扣住终态环')
    checkpoint.equal(typeof stateOne.watermarkMs, 'number', '完整命中的水位照常推进（记录本身是持久事实）')
    const heldOne = stateOne.ringHeld as Array<{ at: number; sha: string }> | undefined
    checkpoint.ok(Array.isArray(heldOne) && heldOne.some(item => item.sha === commitSha), '被挡下的提交登记进环候补 ringHeld（重结算资格不依赖重评窗口）')

    const second = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(second.records, 0, '重结算同 digest：duplicate 不产新记录（候选未变）')
    checkpoint.equal(second.matched, 1, '重采后索引静默：候补重结算完整命中')
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.ok((stateTwo.matched as string[]).includes(commitSha), '候补重结算进终态环（重评窗口外的自动纠正路径）')
    checkpoint.deepEqual((stateTwo.ringHeld as unknown[] | undefined) ?? [], [], '进环即从候补清单移除')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a held candidate whose re-settle is still index-incomplete stays on the held list: the exhausted next round re-selects the later session', {
  category: 'unit',
  reason: 'Drives the authoritative sweep three times over a real repository with the session floor placed after the commit (review P1 on f0ac75e53, found by Codex). Round one settles matched and advances the watermark, leaving the commit on the held list. Round two adds seventeen unindexed sessions — one of them a later same-content mutation — so the raw lazy-index budget (16 sessions) leaves pending=1: the held candidate re-settles to matched but index-incomplete, and deleting the held entry there would leave the sha outside both enumerations (afterWatermark, at>=windowFloor) with the stale session frozen on the server and no automatic correction. Round three indexes the last session and must still reach the commit through the held list, re-select the later session and admit it into the terminal ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-held-incomplete-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const sessionB = 'e5f16000-0000-4000-8000-000000000c4d'
    const content = 'export const heldIncomplete = 1\n'
    const changed = join(repo, 'app.ts')
    await seedCandidate(index, repository, 'app.ts', content, sessionA, sessionsRoot)
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: held incomplete'])
    const commitSha = revParse(repo, 'HEAD')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const heldOf = async (): Promise<Array<{ sha: string; generation?: number; ready?: boolean }>> =>
      (JSON.parse(await readFile(stateFile, 'utf8')) as { ringHeld?: Array<{ sha: string; generation?: number; ready?: boolean }> }).ringHeld ?? []
    const floorAhead = Date.now() + 60_000

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index })
    checkpoint.equal(first.matched, 1, '完整命中且持久（终态计数）')
    checkpoint.deepEqual((JSON.parse(await readFile(stateFile, 'utf8')) as { matched: string[] }).matched, [], '证据窗口内的完整命中不进终态环')
    checkpoint.ok((await heldOf()).some(item => item.sha === commitSha && item.ready === true && item.generation !== undefined), '窗口内的完整命中登记候补（终端候选 + 快照代数）')

    const directoryB = join(sessionsRoot, shortSessionDirectory(sessionB))
    const sessionFileB = join(directoryB, 'session.json')
    await mkdir(directoryB, { recursive: true })
    await writeFile(sessionFileB, sessionDocumentOf(sessionB, changed, content, Date.now() - 1_000))
    const older = new Date(Date.now() - 600_000)
    await utimes(sessionFileB, older, older)
    for (let offset = 0; offset < 16; offset += 1) {
      const sessionId = `n${String(offset).padStart(2, '0')}`
      const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, join(root, 'outside', `n${offset}.txt`), `export const n${offset} = 1\n`))
    }
    const second = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index })
    checkpoint.equal(second.indexIncomplete, 1, '索引未穷尽：本轮结论是暂态（不终态化）')
    checkpoint.deepEqual((JSON.parse(await readFile(stateFile, 'utf8')) as { matched: string[] }).matched, [], '索引未穷尽的 matched 不得进终态环')
    checkpoint.ok((await heldOf()).some(item => item.sha === commitSha), '记录已落盘但索引未穷尽：候补必须保留（删掉即永久停在过期归属上）')

    const third = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(third.matched, 1, '候选补齐后的候补重结算完整命中')
    const corrected = await readEvidence(dataDir)
    checkpoint.ok(corrected.some(record => record.items[0]?.sessionId === sessionB), '候补重结算改选更晚的会话（重评窗口外的自动纠正路径）')
    const stateThree = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.ok((stateThree.matched as string[]).includes(commitSha), '纠正后的完整命中进终态环')
    checkpoint.deepEqual((stateThree.ringHeld as unknown[] | undefined) ?? [], [], '进环即从候补清单移除')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a single-commit ring hold registers the held list: an out-of-window authoritative sweep re-settles the re-selected attribution and admits it', {
  category: 'unit',
  reason: 'Drives settleCommitBySha with a wrapped index.load that lands and captures a newer same-content session mutation during the settlement (review P1 on 0ba89c6bc — the generation check holds the ring, but the single-shot trigger has no next round of its own): the held sha must be recorded in the sweep state so an authoritative sweep whose clock is past the reeval window — where neither the new-commit enumeration (no watermark yet, floor above the commit) nor the reeval enumeration can reach it — still re-settles it, re-selects the concurrent session with a new digest and admits it into the terminal ring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-ring-held-single-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const sessionB = 'c4d150000-0000-4000-8000-000000000b3c'
    const content = 'export const heldSingle = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(join(sessionsRoot, sessionA), { recursive: true })
    const directoryB = join(sessionsRoot, shortSessionDirectory(sessionB))
    await mkdir(directoryB, { recursive: true })
    await seedCandidate(index, repository, 'app.ts', content, sessionA)
    await writeFile(join(directoryB, 'session.json'), sessionDocumentOf(sessionB, join(root, 'outside', 'b.txt'), 'unrelated\n'))
    await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: held single'])
    const commitSha = revParse(repo, 'HEAD')
    const commitMs = Date.parse((await commitDetails(repo, commitSha))!.committer.at)
    const sessionFileB = join(directoryB, 'session.json')
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)

    const realLoad = index.load.bind(index)
    let refreshed = false
    index.load = async (identity: string, paths: string[]) => {
      const outcome = await realLoad(identity, paths)
      if (!refreshed) {
        refreshed = true
        await writeFile(sessionFileB, sessionDocumentOf(sessionB, changed, content, commitMs))
        await ensureIndexCoverage({ dataDir, sessionsRoot, index: new MutationIndex(dataDir) })
      }
      return outcome
    }
    const first = await settleCommitBySha({ dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index })
    checkpoint.equal(first.outcome, 'matched')
    checkpoint.ok(first.complete, '覆盖在入口判定时穷尽：完整命中具备终态资格（进环与否是另一道前置）')
    checkpoint.equal(first.items[0].sessionId, sessionA, '结算用的是刷新前的候选快照（暂态归属）')
    const stateOne = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(stateOne.matched, [], '快照之后索引被并发刷新：代数核对扣住终态环')
    const heldOne = stateOne.ringHeld as Array<{ at: number; sha: string }> | undefined
    checkpoint.ok(Array.isArray(heldOne) && heldOne.some(item => item.sha === commitSha), '被扣住的单提交触发登记进环候补 ringHeld（单提交触发没有下一轮，由 sweep 状态承接）')
    checkpoint.equal((await readEvidence(dataDir)).length, 1, 'matched 记录照常落盘（正结果事实）')

    const floorAhead = Date.now() + 60_000
    const sweep = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: floorAhead }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(sweep.records, 1, '候补重结算产出新 digest 记录（归属改选：items 不同）')
    checkpoint.equal(sweep.matched, 1)
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 2, '暂态与改选两条记录并列：服务端按 observed_at 取最新')
    checkpoint.ok(records.some(record => record.items[0]?.sessionId === sessionB), '候补重结算改选当前会话（tEnd 降序消歧）')
    const stateTwo = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.ok((stateTwo.matched as string[]).includes(commitSha), '候补重结算进终态环（窗口外的自动纠正路径）')
    checkpoint.deepEqual((stateTwo.ringHeld as unknown[] | undefined) ?? [], [], '进环即从候补清单移除')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a single-commit match on an incomplete index registers the held list instead of stopping at a transient attribution', {
  category: 'unit',
  reason: 'Drives settleCommitBySha over a real repository whose session root holds more unindexed sessions than the lazy-index round budget (review P1 on f0ac75e53, found by Codex): the settlement matches an indexed session but the coverage counts stay non-zero, so the conclusion is transient (complete=false, no ring eligibility). The single-shot trigger has no next round of its own — an older backfilled commit is below the watermark and outside the reeval window — so the previous implementation reported the match without leaving any correction path at all; the held sha must be recorded with its snapshot generation so a later authoritative round re-settles it once the candidates are exhausted.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-held-incomplete-single-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionA = 'sess-a'
    const content = 'export const heldIncompleteSingle = 1\n'
    await seedCandidate(index, repository, 'app.ts', content, sessionA, sessionsRoot)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: held incomplete single'])
    const commitSha = revParse(repo, 'HEAD')
    for (let offset = 0; offset < 17; offset += 1) {
      const sessionId = `m${String(offset).padStart(2, '0')}`
      const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'session.json'), sessionDocumentOf(sessionId, join(root, 'outside', `n${offset}.txt`), `export const n${offset} = 1\n`))
    }
    const stateFile = join(dataDir, 'state', 'sweep', `${repository.identity}.json`)
    const settled = await settleCommitBySha({ dataDir, version: '1.0.0', repository, sha: commitSha, sessionsRoot, index })
    checkpoint.equal(settled.outcome, 'matched')
    checkpoint.equal(settled.complete, false, '覆盖未穷尽：完整文件命中也只是暂态归属')
    checkpoint.equal(settled.coverage.pending, 1, '单轮懒索引预算用尽，剩余会话如实计入 pending')
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, unknown>
    checkpoint.deepEqual(state.matched, [], '索引未穷尽：不得进终态环')
    const held = state.ringHeld as Array<{ sha: string; generation?: number }> | undefined
    checkpoint.ok(Array.isArray(held) && held.some(item => item.sha === commitSha && item.generation !== undefined), '暂态命中登记候补（带快照代数：单提交触发没有下一轮）')

    const sweep = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository, sessionFloorMs: Date.now() + 60_000 }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(sweep.matched, 1, '候选补齐后候补重结算完整命中')
    checkpoint.ok(((JSON.parse(await readFile(stateFile, 'utf8')) as { matched: string[] }).matched).includes(commitSha), '纠正后的完整命中进终态环')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a consent revoked between the lazy-index session read and the index write lands no index facts', {
  category: 'unit',
  reason: 'Drives ensureIndexCoverage over real unindexed session directories with a consent predicate that flips off mid-flight (review P1 on 0ba89c6bc, found by Codex — the per-session entry check only covers arrival; the session read, repository resolution and index commit had no re-check, so a revocation landing in that window still wrote the session path, content hash and session-repository association into the ledger): the index-write boundary must discard the read result — no ledger entries, no failed marker (a revocation is an abort, not a capture failure), the sessions stay pending for the next round after consent returns. Two variants cover both in-flight windows: after the session document read (before replaceSession) and after session-file location (before the document read).',
}, async () => {
  const runVariant = async (flipAt: number): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), 'icode-hook-lazy-consent-'))
    try {
      const dataDir = join(root, 'data')
      const sessionsRoot = join(root, 'sessions')
      const index = new MutationIndex(dataDir)
      const ids = ['4f920000-0000-4000-8000-0000000000d4', '5a030000-0000-4000-8000-0000000000e5']
      for (const id of ids) {
        const directory = join(sessionsRoot, shortSessionDirectory(id))
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, 'session.json'), sessionDocumentOf(id, join(root, 'outside', `${id}.txt`), 'unrelated\n'))
      }
      let calls = 0
      const coverage = await ensureIndexCoverage({
        dataDir, sessionsRoot, index,
        consent: () => { calls += 1; return calls < flipAt },
      })
      checkpoint.equal(coverage.pending, ids.length, '撤销后全部会话留在 pending（本轮零采集事实，重新开启后续跑）')
      checkpoint.equal(coverage.failed, 0, '撤销不是采集失败：不落失败标记')
      checkpoint.equal(coverage.indexed, 0, '零会话入索引')
      checkpoint.deepEqual(await index.sessionProjections(), [], '索引台账零写入（会话路径/内容摘要/会话-仓库关联都不得落盘）')
      checkpoint.deepEqual(await index.failedSessions(), [], '无失败标记')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  await runVariant(3)
  await runVariant(2)
})

caseTest('a revocation landing while the index write waits on the serialization gate persists no collection facts', {
  category: 'unit',
  reason: 'Reproduces the fourth-round review P1 (Codex, candidate 1c63c1c): the caller checked consent before replaceSession, but the write then queued on the index serialization gate held by a concurrent capture — a revocation during that wait was invisible and the queued replace still wrote the session ledger, content hash, session paths and session-repository association. The authorization re-check now runs inside the critical section (after acquiring the gate, before the first byte), so a queued write that lost consent returns revoked with zero bytes written, no failed marker, and completes normally once consent returns.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-index-write-gate-'))
  try {
    const dataDir = join(root, 'data')
    const index = new MutationIndex(dataDir)
    const repository = { root: join(root, 'repo'), commonDir: join(root, 'repo', '.git'), identity: 'a'.repeat(64) }
    const sessionCreatedAt = Date.now() - 60_000
    const write = {
      sessionId: 'sess-gate', directory: 'sess-gate', contentHash: 'fixture:gate', sessionCreatedAt,
      repositories: [{
        repository,
        entries: [{
          sessionId: 'sess-gate', turnNumber: 1, path: 'src/a.ts', operation: 'modify' as const, source: 'write_file',
          afterHash: 'c'.repeat(64), provenance: 'proven' as const, contested: false, contentUnavailable: false,
          tEnd: sessionCreatedAt, timePrecision: 'mutation' as const,
        }],
      }],
    }
    let allowed = true
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const gate = index.withIndexWriteExclusion(async () => { await held })
    const pending = index.replaceSession(write, { authorize: () => allowed })
    allowed = false
    release()
    const outcome = await pending
    await gate
    checkpoint.deepEqual(outcome, { revoked: true }, '门内复查撤销：本次替换零字节落盘')
    checkpoint.equal(await exists(join(dataDir, 'index', 'sessions')), false, '没有会话台账落盘')
    checkpoint.equal(await exists(join(dataDir, 'index', 'repos')), false, '没有仓库分片/清单落盘')
    checkpoint.deepEqual(await index.sessionProjections(), [], '索引台账零写入（会话路径/内容摘要/会话-仓库关联都不得落盘）')
    checkpoint.equal((await index.load(repository.identity, ['src/a.ts'])).byPath.size, 0, '分片零写入')
    checkpoint.equal(index.stats().entryCount, 0, '条目计数不动')
    const replayed = await index.replaceSession(write, { authorize: () => true })
    checkpoint.equal(replayed.revoked, false)
    checkpoint.equal((await index.load(repository.identity, ['src/a.ts'])).byPath.get('src/a.ts')?.length, 1, '重新开启后同一写入完整落盘')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an authoritative sweep refuses to settle without a configured session root: zero coverage is not an exhausted index', {
  category: 'unit',
  reason: 'Reproduces the fourth-round review P1 (iCode, candidate 1c63c1c): sweepCommits defaulted its coverage to {0,0,0} whenever no session root was supplied, so an authoritative round read "no coverage verdict" as "index exhausted" — commits whose sessions were never enumerated became durable no_match/no_candidates (server verdict not_caused, no re-evaluation once the watermark passed and the ten-minute window slid away) and same-round hits were admitted into the terminal ring on an unverified index. The entry guard now refuses the call and leaves no record and no sweep state; a configured empty root honestly settles the empty coverage set.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-sweep-no-scope-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    await writeFile(join(repo, 'app.ts'), 'export const scope = 1\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: unconfigured scope'])
    const index = new MutationIndex(dataDir)

    let refused: string | undefined
    try {
      await sweepCommits({
        dataDir, version: '1.0.0', repositories: [{ repository }], index,
      } as unknown as SweepInput)
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error)
    }
    checkpoint.match(refused ?? '', /会话根目录未配置/, '未配置会话根必须显式拒绝')
    checkpoint.deepEqual(await readEvidence(dataDir), [], '拒绝时不得落任何观察记录（持久阴性）')
    checkpoint.equal(await exists(join(dataDir, 'state', 'sweep', `${repository.identity}.json`)), false, '不得写 sweep 状态（水位/屏障）')

    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    const settled = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(settled.records, 1)
    checkpoint.equal((await readEvidence(dataDir))[0]?.observation.outcome, 'no_candidates', '配置后同一提交得到诚实的空覆盖阴性')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const readAuthorshipNote = (repo: string, sha: string): { status: number | null; text: string } => {
  const result = spawnSync('git', ['notes', '--ref=refs/notes/ai', 'show', sha], { cwd: repo, encoding: 'utf8' })
  return { status: result.status, text: result.stdout }
}

const readNotesCommitMessage = (repo: string): string => spawnSync('git', ['log', '-1', '--format=%B', 'refs/notes/ai'], { cwd: repo, encoding: 'utf8' }).stdout

const maskTraceIds = (text: string): string => text.replace(/::t_[0-9a-f]{14}/g, '::t_')

caseTest('an admitted commit gets a git authorship note that only claims the lines it added', {
  category: 'unit',
  reason: 'Same reviewer-approved boundary change over a real repository: the note is the only approved write. It must be written exactly once, when the commit enters the terminal ring, and its line numbers must be the commit-added lines that the adoption evidence covers — a full postimage includes pre-existing lines that must stay outside the claim. The human baseline committed before the candidate was indexed must stay note-free, and a repeated sweep must not rewrite the existing note.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-note-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = 'n0te0000-1111-4222-8333-444455556666'
    const baseline = 'export const a = 1\nexport const b = 2\nexport const c = 3\nexport const d = 4\n'

    await writeFile(join(repo, 'app.ts'), baseline)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'base'])
    const baseSha = revParse(repo, 'HEAD')
    await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })

    const content = `${baseline}export const e = 5\nexport const f = 6\n`
    await seedCandidate(index, repository, 'app.ts', content, sessionId, sessionsRoot)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: ai tail'])
    const sha = revParse(repo, 'HEAD')

    const openWindow = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index, authorNote: 'github' })
    checkpoint.equal(openWindow.matched, 1, '完整命中落盘')
    const evidence = (await readEvidence(dataDir)).find(record => record.commit.sha === sha)
    checkpoint.equal(evidence?.items[0]?.adoptedLines, 2, '整文件匹配只上报本次新增两行')
    checkpoint.equal(openWindow.notes, 0, '窗口内的命中不是终态：不写 note')
    checkpoint.equal(readAuthorshipNote(repo, sha).status, 1, '窗口内仓库里没有 note')

    const admitted = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      authorNote: 'github', now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(admitted.notes, 1, '进终态环即写一条 authorship note')
    checkpoint.equal(admitted.noteFailures, 0)
    checkpoint.equal(readNotesCommitMessage(repo).trim(), '', 'GitHub 格式写 git-ai 基线的空 notes 提交信息')

    const note = readAuthorshipNote(repo, sha)
    checkpoint.equal(note.status, 0, 'note 落在 refs/notes/ai')
    const [attestation, metadataText] = note.text.split('\n---\n')
    const lines = attestation!.trimEnd().split('\n')
    checkpoint.equal(lines[0], 'app.ts', '文件路径顶格、仓库相对路径')
    checkpoint.match(lines[1] ?? '', /^ {2}s_[0-9a-f]{14}::t_[0-9a-f]{14} 5-6$/, '只声明本次提交新增且被采纳的第 5-6 行（file_exact 的整文件区间被裁到提交新增行）')
    const metadata = JSON.parse(metadataText!) as {
      schema_version: string
      base_commit_sha: string
      prompts: Record<string, unknown>
      sessions: Record<string, { agent_id: { tool: string; id: string; model: string } }>
    }
    checkpoint.equal(metadata.schema_version, 'authorship/3.0.0', 'schema 版本按标准 v3')
    checkpoint.equal(metadata.base_commit_sha, sha, 'base_commit_sha 是被标注的提交')
    checkpoint.deepEqual(metadata.prompts, {}, '会话格式不写 legacy prompts（标准要求该字段存在）')
    const sessionKey = sessionAttestationId(sessionId)
    checkpoint.equal((lines[1] ?? '').split(' ')[2]?.split('::')[0], sessionKey, 's_ 键 = sha256("<tool>:<session>")[0..14]')
    checkpoint.deepEqual(metadata.sessions[sessionKey]?.agent_id, { tool: 'icode', id: sessionId, model: 'unknown' }, '会话记录带 agent_id（模型未知如实写 unknown）')

    checkpoint.equal(readAuthorshipNote(repo, baseSha).status, 1, '人工基线提交不产 note（没有 AI 行）')
    const noteCommits = (() => {
      const result = spawnSync('git', ['rev-list', '--count', 'refs/notes/ai'], { cwd: repo, encoding: 'utf8' })
      return Number(result.stdout.trim())
    })()
    const again = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      authorNote: 'github', now: () => Date.now() + 12 * 60 * 1_000,
    })
    checkpoint.equal(again.notes, 0, '已进环的提交不再结算、也不再写 note')
    checkpoint.equal(spawnSync('git', ['rev-list', '--count', 'refs/notes/ai'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), String(noteCommits), 'note ref 不多出提交（一提交只写一次）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a git authorship note already on the commit is never overwritten, and no AI lines means no note', {
  category: 'unit',
  reason: 'Collision and empty-attestation boundaries of the one approved repository write: git-ai (or an earlier run) may already own the note for a commit, so the writer must detect it and leave the content byte-identical instead of clobbering it; a commit whose adopted ranges do not intersect its added lines carries no AI lines and must not produce an empty attestation note.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-note-collision-'))
  try {
    const repo = join(root, 'repo')
    await initRepository(repo)
    await writeFile(join(repo, 'app.ts'), 'one\ntwo\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'base'])
    const sha = revParse(repo, 'HEAD')

    const foreign = `app.ts\n  s_aaaaaaaaaaaaaa::t_bbbbbbbbbbbbbb 1-2\n---\n${JSON.stringify({ schema_version: 'authorship/3.0.0', git_ai_version: '1.4.5', base_commit_sha: sha, prompts: {} })}`
    const write = spawnSync('git', ['notes', '--ref=refs/notes/ai', 'add', '-F', '-', sha], { cwd: repo, encoding: 'utf8', input: foreign })
    checkpoint.equal(write.status, 0, '外来 note 写入成功')

    const collision = await writeCommitAuthorshipNote({ root: repo, sha, items: [{ path: 'app.ts', sessionId: 'sess-other', adoptedRanges: [[1, 2]] }], format: 'github' })
    checkpoint.equal(collision.outcome, 'exists', '已存在 note 即放弃写入')
    checkpoint.equal(readAuthorshipNote(repo, sha).text.trimEnd(), foreign, '外来 note 逐字节保留（不覆盖他人归属）')

    await writeFile(join(repo, 'app.ts'), 'one\ntwo\nthree\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'append'])
    const appended = revParse(repo, 'HEAD')
    const empty = await writeCommitAuthorshipNote({ root: repo, sha: appended, items: [{ path: 'app.ts', sessionId: 'sess-other', adoptedRanges: [[1, 2]] }], format: 'codehub' })
    checkpoint.equal(empty.outcome, 'no_attestation', '没有覆盖到提交新增行的采纳区间不写 note')
    checkpoint.equal(readAuthorshipNote(repo, appended).status, 1, '该提交没有 note')

    const written = await writeCommitAuthorshipNote({ root: repo, sha: appended, items: [{ path: 'app.ts', sessionId: 'sess-other', adoptedRanges: [[3, 3]] }], format: 'codehub' })
    checkpoint.equal(written.outcome, 'written')
    checkpoint.match(readAuthorshipNote(repo, appended).text.split('\n')[1] ?? '', /^ {2}s_[0-9a-f]{14}::t_[0-9a-f]{14} 3$/, '单行区间写成裸行号')
    checkpoint.equal(readNotesCommitMessage(repo).trim(), CODEHUB_NOTES_COMMIT_MESSAGE, 'CodeHub 格式写常量 DTS 工单号（服务端 push 规则要求）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the single-commit trigger writes the authorship note only when it admits, and never writes twice', {
  category: 'unit',
  reason: 'Second entry point of the same approved write: `attribution.commit` settles a backfill commit outside the sweep loop, so it must follow the identical rule — a terminal admission writes the note once, and repeating the trigger for an already-noted commit leaves the notes ref untouched instead of appending another notes commit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-note-single-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = 's1ngle00-2222-4333-8444-555566667777'
    const content = 'export const single = 1\nexport const second = 2\n'
    await seedCandidate(index, repository, 'app.ts', content, sessionId, sessionsRoot)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: single trigger'])
    const sha = revParse(repo, 'HEAD')

    const settled = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha, sessionsRoot, index, authorNote: 'codehub', now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(settled.outcome, 'matched', '单提交触发结算出 matched')
    checkpoint.deepEqual(JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')).matched, [sha], '进终态环')
    const note = readAuthorshipNote(repo, sha)
    checkpoint.equal(note.status, 0, '进环即写 note（与 sweep 同一口径）')
    checkpoint.match(note.text.split('\n')[1] ?? '', /^ {2}s_[0-9a-f]{14}::t_[0-9a-f]{14} 1-2$/, '新建文件的两行全部归属 AI')
    checkpoint.equal(readNotesCommitMessage(repo).trim(), CODEHUB_NOTES_COMMIT_MESSAGE, 'CodeHub 格式的选择沿三条路径一致')

    const noteCommits = spawnSync('git', ['rev-list', '--count', 'refs/notes/ai'], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    const again = await settleCommitBySha({
      dataDir, version: '1.0.0', repository, sha, sessionsRoot, index: new MutationIndex(dataDir), authorNote: 'codehub', now: () => Date.now() + 12 * 60 * 1_000,
    })
    checkpoint.equal(again.outcome, 'matched', '重复触发照常重新结算')
    checkpoint.equal(readAuthorshipNote(repo, sha).text, note.text, 'note 内容不变')
    checkpoint.equal(spawnSync('git', ['rev-list', '--count', 'refs/notes/ai'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), noteCommits, '不追加新的 notes 提交')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the authorship note stays off unless the reporting configuration picks a hosting format', {
  category: 'unit',
  reason: 'The one approved repository write is opt-in: the reporting configuration field is absent by default, and a terminal admission without it must leave the repository untouched (no note, no notes ref) while everything else — record, terminal ring, counters — proceeds as usual. Only an explicit hosting format from the persisted tri-state choice turns it on; the command surface rejects booleans and unknown values instead of guessing a format that a hosting platform may refuse.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-note-optin-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = '0pt1n000-3333-4444-8555-666677778888'
    const content = 'export const optIn = 1\n'
    await seedCandidate(index, repository, 'app.ts', content, sessionId, sessionsRoot)
    await writeFile(join(repo, 'app.ts'), content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: opt in'])
    const sha = revParse(repo, 'HEAD')

    const openWindow = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(openWindow.matched, 1, '结算照常')
    checkpoint.equal(openWindow.notes, 0, '未选格式：不写 note')
    const admitted = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index: new MutationIndex(dataDir),
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(admitted.notes, 0, '未选格式：进环也不写 note')
    checkpoint.deepEqual(JSON.parse(await readFile(join(dataDir, 'state', 'sweep', `${repository.identity}.json`), 'utf8')).matched, [sha], '进环照常')
    checkpoint.equal(spawnSync('git', ['for-each-ref', '--format=%(refname)', 'refs/notes'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), '', '仓库里没有任何 notes 引用')

    checkpoint.throws(() => checkedCommand({ action: 'config.set', authorNote: true }), /authorNote/)
    checkpoint.throws(() => checkedCommand({ action: 'config.set', authorNote: 'yes' }), /authorNote/)
    checkpoint.deepEqual(checkedCommand({ action: 'config.set', authorNote: null }), { action: 'config.set', authorNote: null })
    checkpoint.deepEqual(checkedCommand({ action: 'config.set', authorNote: 'off' }), { action: 'config.set', authorNote: 'off' })
    checkpoint.deepEqual(checkedCommand({ action: 'config.set', authorNote: 'codehub' }), { action: 'config.set', authorNote: 'codehub' })

    const logger = { info() {}, warn() {}, error() {} }
    const storeDir = join(root, 'store')
    await mkdir(join(storeDir, 'state'), { recursive: true })
    const store = new AttributionStore({ dataDir: storeDir, logger })
    await store.initialize()
    checkpoint.equal(store.config().authorNote, undefined, '未配置即不开启（缺键）')
    await store.setConfig({ attributionMode: 'teams', sessionsRoot: '/sessions', authorNote: 'codehub' })
    const reopened = new AttributionStore({ dataDir: storeDir, logger })
    await reopened.initialize()
    checkpoint.equal(reopened.config().authorNote, 'codehub', '选定后的格式落盘并可复原')
    await reopened.setConfig({ attributionMode: 'teams', sessionsRoot: '/sessions' })
    checkpoint.equal(reopened.config().authorNote, undefined, '改回不开启即清除持久化键')
    await checkpoint.rejects(() => reopened.setConfig({ attributionMode: 'teams', authorNote: true as unknown as 'github' }), /authorNote/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the two note formats differ only in the notes commit message, never in the note body', {
  category: 'unit',
  reason: 'The design gives the user two mutually exclusive formats because git-ai writes the same authorship blob for GitHub and for the CodeHub fork: only the wrapping notes commit message diverges — empty for GitHub/GitLab (the git-ai baseline), the constant DTS ticket number for CodeHub, whose server-side push rule rejects empty messages. This pins both halves of that claim on a real repository: the message per format, and a byte-identical note body once the random trace id is masked.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-git-note-format-'))
  try {
    const repo = join(root, 'repo')
    await initRepository(repo)
    const write = async (name: string, format: 'github' | 'codehub'): Promise<{ sha: string; note: string; message: string }> => {
      await writeFile(join(repo, name), 'export const value = 1\n')
      git(repo, ['add', name])
      git(repo, ['commit', '--quiet', '-m', `add ${name}`])
      const sha = revParse(repo, 'HEAD')
      const result = await writeCommitAuthorshipNote({ root: repo, sha, items: [{ path: name, sessionId: 'sess-format', adoptedRanges: [[1, 1]] }], format })
      checkpoint.equal(result.outcome, 'written', `${format} 格式写入成功`)
      return { sha, note: readAuthorshipNote(repo, sha).text, message: readNotesCommitMessage(repo) }
    }
    const github = await write('github.ts', 'github')
    checkpoint.equal(github.message.trim(), '', 'GitHub 格式沿用 git-ai 的空 notes 提交信息（GitHub/GitLab 不校验）')
    const codehub = await write('codehub.ts', 'codehub')
    checkpoint.equal(codehub.message.trim(), CODEHUB_NOTES_COMMIT_MESSAGE, 'CodeHub 格式的 notes 提交信息是常量 DTS 工单号')
    const normalizeNote = (text: string): string => maskTraceIds(text).replace(/"base_commit_sha": "[0-9a-f]{40}"/, '"base_commit_sha": "<sha>"')
    checkpoint.equal(normalizeNote(codehub.note).replace('codehub.ts', 'github.ts'), normalizeNote(github.note), 'note 正文与格式无关')
    checkpoint.equal(readAuthorshipNote(repo, github.sha).text, github.note, '后一次写入沿用既有 notes 条目（树不丢历史）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the patch parser keeps hunk bodies out of the file headers and decodes quoted paths', {
  category: 'unit',
  reason: 'Isolated parsing of `git diff -p -U0` output: a committed line that itself starts with "++" renders as a "+++ ..." line inside the hunk, and a naive prefix check would treat it as the next file header and attribute the following hunk to a bogus path; paths with spaces arrive unquoted with a trailing TAB and non-ASCII paths arrive C-quoted with octal bytes that must be decoded as UTF-8.',
}, () => {
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,0 +2,2 @@',
    '+++ not a header',
    '+real',
    '@@ -10,0 +12 @@',
    '+later',
    'diff --git "a/\\344\\270\\255.md" "b/\\344\\270\\255.md"',
    '--- "a/\\344\\270\\255.md"',
    '+++ "b/\\344\\270\\255.md"',
    '@@ -0,0 +1,2 @@',
    '+x',
    'diff --git a/a b.txt b/a b.txt',
    '--- a/a b.txt\t',
    '+++ b/a b.txt\t',
    '@@ -2,0 +3 @@',
    '+y',
  ].join('\n')
  const ranges = parseAddedRanges(patch)
  checkpoint.deepEqual(ranges.get('src/a.ts'), [[2, 3], [12, 12]], 'hunk 正文里的 +++ 行不当作文件头，后续 hunk 仍归原路径')
  checkpoint.deepEqual(ranges.get('中.md'), [[1, 2]], 'C 风格八进制转义按 UTF-8 还原路径')
  checkpoint.deepEqual(ranges.get('a b.txt'), [[3, 3]], '含空格的路径去掉尾随 TAB')
  checkpoint.equal(ranges.size, 3, '没有把正文行解析成假路径')
  checkpoint.equal(parseAddedRanges('').size, 0, '空 patch 没有区间')
})

caseTest('added ranges preserve literal candidates beyond the Windows command line limit', {
  category: 'unit',
  reason: 'Runs Git on a committed tree with a literal path list longer than a Windows process command line.',
}, async () => {
  const repo = await mkdtemp(join(tmpdir(), 'icode-diff-paths-'))
  try {
    await initRepository(repo)
    const paths = Array.from({ length: 480 }, (_, index) => `candidate [literal] ${index}-${'x'.repeat(64)}.ts`)
    checkpoint.ok(paths.join(' ').length > 32_767)
    for (const path of paths) await writeFile(join(repo, path), 'one\ntwo\n')
    await writeFile(join(repo, 'unrelated.ts'), 'other\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '--quiet', '-m', 'many candidate paths'])
    const sha = revParse(repo, 'HEAD')
    const ranges = await commitAddedRanges(repo, sha, 30_000, paths)
    checkpoint.equal(ranges.size, paths.length)
    for (const path of paths) checkpoint.deepEqual(ranges.get(path), [[1, 2]])
    checkpoint.equal(ranges.has('unrelated.ts'), false)
    checkpoint.equal((await commitAddedRanges(repo, sha, undefined, [])).size, 0)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('settlement limits range reads to candidate paths and streams patches over 32 MiB', {
  category: 'unit',
  reason: 'Uses a real Git commit containing a small mutation-backed source file and an unrelated 33 MiB file. Settlement must read added-line ranges only for candidate paths, so the unrelated patch cannot exceed git()’s 32 MiB output limit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-large-unrelated-diff-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const content = 'export const adopted = true\n'

    await writeFile(join(repo, 'generated.txt'), '')
    git(repo, ['add', 'generated.txt'])
    git(repo, ['commit', '--quiet', '-m', 'baseline'])
    await writeFile(join(repo, 'app.ts'), content)
    await writeFile(join(repo, 'generated.txt'), Buffer.alloc(33 * 1024 * 1024, 0x78))
    git(repo, ['add', 'app.ts', 'generated.txt'])
    git(repo, ['commit', '--quiet', '-m', 'add source and generated output'])
    const sha = revParse(repo, 'HEAD')
    checkpoint.deepEqual((await commitAddedRanges(repo, sha, undefined, ['app.ts'])).get('app.ts'), [[1, 1]])
    await seedCandidate(index, repository, 'app.ts', content, 'large-diff-session', sessionsRoot)

    const result = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    const evidence = await readEvidence(dataDir)
    checkpoint.deepEqual(result.failures, [], '无关大文件不得使真实归因结算失败')
    checkpoint.ok(result.records >= 1)
    checkpoint.equal(evidence.find(item => item.commit.sha === sha)?.observation.outcome, 'matched',
      `小型候选文件仍按其新增行正常归因（${JSON.stringify(evidence.map(item => ({ sha: item.commit.sha, outcome: item.observation.outcome, reason: item.observation.reason, candidatesChecked: item.observation.candidatesChecked, items: item.items.length })))}）`)

    const largeCandidate = 'x'.repeat(33 * 1024 * 1024)
    await writeFile(join(repo, 'app.ts'), largeCandidate)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'add a large candidate file'])
    const largeSha = revParse(repo, 'HEAD')
    await seedCandidate(index, repository, 'app.ts', largeCandidate, 'large-candidate-session', sessionsRoot)
    const largeResult = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    const largeEvidence = await readEvidence(dataDir)
    checkpoint.deepEqual(largeResult.failures, [], '候选文件自身超过 32 MiB 仍可完成结算')
    checkpoint.equal(largeEvidence.find(item => item.commit.sha === largeSha)?.items[0]?.adoptedLines, 1,
      '大补丁流式提取新增行区间并写出采纳证据')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the first sweep anchors its lower bound to the earliest indexed session instead of the wall clock: a commit older than the reeval window still settles', {
  category: 'unit',
  reason: 'Drives the authoritative sweep over a real repository whose first scan runs 11 minutes after the commit (beyond REEVAL_WINDOW_MS) with the session already indexed and no watermark: the persisted session floor must enumerate the commit and write a matched record, otherwise a late first scan loses the evidence forever (2026-11-18 local failure: session indexed 18:38, first sweep 18:43, commit at 17:49 never enumerated).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-first-scan-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = 'ffff0000-0000-4000-8000-000000000001'
    const content = 'export const value = 1\n'
    const changed = join(repo, 'app.ts')
    const sessionStart = Date.now() - 3_600_000

    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: first scan'])
    const commitSha = revParse(repo, 'HEAD')

    const document = sessionDocumentOf(sessionId, changed, content, sessionStart)
    const directory = shortSessionDirectory(sessionId)
    await mkdir(join(sessionsRoot, directory), { recursive: true })
    await writeFile(join(sessionsRoot, directory, 'session.json'), document)
    await utimes(join(sessionsRoot, directory, 'session.json'), new Date(sessionStart), new Date(sessionStart))
    await index.replaceSession({
      sessionId, directory, contentHash: sha256Hex(document), sessionCreatedAt: sessionStart,
      repositories: [{
        repository,
        entries: [{
          sessionId, turnNumber: 1, path: 'app.ts', operation: 'create', source: 'write_file',
          afterHash: sha256Hex(content), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: sessionStart, timePrecision: 'mutation',
        }],
      }],
    })

    const first = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(first.records, 1, '首扫必须为滑动窗口之外的提交落一条观察记录')
    checkpoint.equal(first.matched, 1)
    const records = await readEvidence(dataDir)
    checkpoint.equal(records.length, 1)
    checkpoint.equal(records[0].commit.sha, commitSha)
    checkpoint.equal(records[0].observation.outcome, 'matched')
    checkpoint.equal(records[0].items[0].match, 'file_exact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('late evidence arriving after the reeval window still re-settles: the re-evaluation floor is anchored to the earliest indexed session', {
  category: 'unit',
  reason: 'Drives two authoritative rounds over a real repository: round one settles no_candidates and advances the watermark (session content not on disk yet), then the session and its mutation land 11 minutes later — beyond REEVAL_WINDOW_MS. The reeval enumeration must still reach the commit through the persisted session floor, otherwise a long turn or client restart loses the evidence (2026-11-18 local failure).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-late-evidence-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const index = new MutationIndex(dataDir)
    const sessionId = 'ffff0000-0000-4000-8000-000000000002'
    const content = 'export const late = 1\n'
    const changed = join(repo, 'app.ts')
    await mkdir(sessionsRoot, { recursive: true })
    await writeFile(changed, content)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: late evidence'])
    const commitSha = revParse(repo, 'HEAD')

    const first = await sweepCommits({ dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index })
    checkpoint.equal(first.records, 1)
    const firstRecords = await readEvidence(dataDir)
    checkpoint.equal(firstRecords[0]?.observation.outcome, 'no_candidates')

    const sessionStart = Date.now() - 1_000
    const document = sessionDocumentOf(sessionId, changed, content, sessionStart)
    const directory = shortSessionDirectory(sessionId)
    await mkdir(join(sessionsRoot, directory), { recursive: true })
    await writeFile(join(sessionsRoot, directory, 'session.json'), document)
    await utimes(join(sessionsRoot, directory, 'session.json'), new Date(sessionStart), new Date(sessionStart))
    await index.replaceSession({
      sessionId, directory, contentHash: sha256Hex(document), sessionCreatedAt: sessionStart,
      repositories: [{
        repository,
        entries: [{
          sessionId, turnNumber: 1, path: 'app.ts', operation: 'create', source: 'write_file',
          afterHash: sha256Hex(content), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: sessionStart, timePrecision: 'mutation',
        }],
      }],
    })

    const second = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot, index,
      now: () => Date.now() + 11 * 60 * 1_000,
    })
    checkpoint.equal(second.records, 1, '晚到证据必须产出新的观察记录')
    const records = await readEvidence(dataDir)
    const matched = records.find(record => record.commit.sha === commitSha && record.observation.outcome === 'matched')
    checkpoint.ok(matched !== undefined, '窗口外仍按会话下界重评到 matched')
    checkpoint.equal(matched!.items[0]?.match, 'file_exact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a CRLF workspace snapshot and an LF commit blob settle as file_exact end to end', {
  category: 'unit',
  reason: 'Indexes a real session whose mutation after_hash and mutations/<hash> snapshot are CRLF while the committed blob is LF, then runs the authoritative sweep: loadAgentContent followed by matchStaged must normalize the candidate content and write a file_exact matched record. The unit-level matchStaged case is not enough — a regression in contentPath/snapshot reading would silently degrade every multi-line Windows core.autocrlf=true file to line_partial (2026-11-18 local failure).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-crlf-e2e-'))
  try {
    const repo = join(root, 'repo')
    const repository = await initRepository(repo)
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const sessionId = 'ffff0000-0000-4000-8000-0000000000c1'
    const changed = join(repo, 'app.ts')
    const lf = 'export const first = 1\nexport const second = 2\n'
    const crlf = lf.replace(/\n/g, '\r\n')
    await writeFile(changed, lf)
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '--quiet', '-m', 'feat: crlf workspace'])
    const commitSha = revParse(repo, 'HEAD')

    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(join(directory, 'mutations'), { recursive: true })
    await writeFile(join(directory, 'mutations', sha256Hex(crlf)), crlf)
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: {
        session_id: sessionId, schema_version: 1, message_count: 1, turn_count: 1,
        primary_cwd: dirnameOf(changed), createdAt: new Date(Date.now() - 60_000).toISOString(),
      },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: changed, operation: 'create', source: 'write_file', after_hash: sha256Hex(crlf), t_end: Date.now() - 1_000 }] }] },
      },
    }))

    const capture = new CapturePipeline({
      dataDir, logger: { info() {}, warn() {}, error() {} },
    })
    await capture.initialize()
    const targeted = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(targeted.failures, [])

    const settled = await sweepCommits({
      dataDir, version: '1.0.0', repositories: [{ repository }], sessionsRoot,
      index: new MutationIndex(dataDir),
    })
    checkpoint.equal(settled.records, 1, 'CRLF 工作区与 LF blob 必须产出观察记录')
    const records = await readEvidence(dataDir)
    const record = records.find(item => item.commit.sha === commitSha)
    checkpoint.ok(record !== undefined, '记录必须对应真实提交')
    checkpoint.equal(record!.observation.outcome, 'matched')
    checkpoint.equal(record!.items[0]?.match, 'file_exact', '等价命中不得退化成 line_partial')
    checkpoint.equal(record!.items[0]?.evidenceQuality, 'exact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


caseTest('a bounded reevaluation pass traverses duplicate evidence and stops at the tail', {
  category: 'unit',
  reason: 'Replays three previously settled commits with one commit per task segment and verifies the continuation after each duplicate.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-bounded-pass-'))
  try {
    const repository = await initRepository(join(root, 'repo'))
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot)
    for (let i = 0; i < 3; i++) git(repository.root, ['commit', '--quiet', '--allow-empty', '-m', String(i)])
    const input = { dataDir, sessionsRoot, version: '1.0.0', index: new MutationIndex(dataDir) }
    const first = await sweepCommits({ ...input, repositories: [{ repository }] })
    checkpoint.equal(first.records, 3)
    let after: { at: number; sha: string } | undefined
    for (let i = 0; i < 3; i++) {
      const outcome = await sweepCommits({ ...input, commitBudget: 1, repositories: [{ repository, reevalPass: { after } }] })
      checkpoint.deepEqual(outcome.failures, [])
      checkpoint.equal(outcome.records, 0)
      checkpoint.equal(Boolean(outcome.moreCommits), i < 2)
      checkpoint.equal(Boolean(outcome.nextReevaluation), i < 2)
      if (i < 2) checkpoint.notEqual(outcome.nextReevaluation?.sha, after?.sha)
      after = outcome.nextReevaluation
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
