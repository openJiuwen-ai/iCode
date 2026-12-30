// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { MutationIndex, matchLineRanges, matchStaged, normalizedHash } from '../../../../business/domain/code-attribution/src/client/adoption.js'
import { sha256Hex } from '../../../../business/domain/data-platform/src/client/hash.js'
import { checkedCommand } from '../../../../business/domain/data-platform/src/contract.js'
import { checkedCommand as checkedAttributionCommand } from '../../../../business/domain/code-attribution/src/contract.js'
import { resolveRepository } from '@icode-teams/internal-data-tools/git'
import { captureSession, deriveIcodeConfigRoot, extractSessionIndex, locateSessionDirectory, locateSessionFile, sessionDirectoryCandidates, shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { readLatestTurnMutationPaths, type SourceCapture } from '../../../../business/domain/data-platform/src/client/session.js'
import { extractEventRow, extractTurnIndex, initialCursor, paginate, readTrajectoryWindow } from '../../../../business/domain/data-platform/src/client/trajectory.js'
import { CapturePipeline, paginateByBudget } from '../../../../business/domain/data-platform/src/client/capture.js'
import { sideQuestionBaseKey, sideQuestionFileChanged } from '../../../../business/domain/data-platform/src/client/side-questions.js'
import { ensureIndexCoverage } from '../../../../business/domain/code-attribution/src/client/mutation-index.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { LocalStore as AttributionLocalStore } from '../../../../business/domain/code-attribution/src/client/store.js'
import { Transport } from '../../../../business/domain/data-platform/src/client/transport.js'
import { icodeCandidates, listLocalSessions, probeIcodeLayout, resolveIcodeLayout, stampSessionDirectories, summarizeSessionDocument } from '../../../../business/domain/data-platform/src/client/inventory.js'
import { detectGitAi, gitAiPlatformLayout, installGitAi, posixInstallerCommands, readGitAiInstallConfig, uninstallGitAi, unlinkWithTransientLockRetry } from '../../../../business/domain/code-attribution/src/client/git-ai.js'
import { checkedGitAiInstallerPlatform, resolveServerGitAiInstallerConfig } from '../../../../business/domain/code-attribution/src/service/git-ai-installer.js'
import { platformOf } from '../../../../business/domain/code-attribution/src/git-ai-installer.js'
import { GIT_AI_HOOKS } from '../../../../business/domain/code-attribution/src/client/git-ai-hook-definitions.js'
import { writeGitAiHookHandler } from '../../../../business/domain/code-attribution/src/client/git-ai-hook.js'
import { LocalSessionsCache } from '../../../../business/domain/data-platform/src/client/local-cache.js'
import { remoteEndpoint } from '../../../../business/domain/data-platform/src/client/status.js'
import { matchSession, paginateSessions, storageWarning } from '../../../../business/domain/data-platform/src/client/session-filter.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import type { SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { receiverReportNativeFixture } from '../../support/data-platform/receiver-report-native.fixture.js'
import { SharedSessionClient } from '../../../domain/data-platform/src/client/shared-session/client.js'
import { sourceReadStats } from '../../../domain/data-platform/src/client/shared-session/file-export.js'
import { realpath } from 'node:fs/promises'


const sessionDocument = (mutations: Array<Record<string, unknown>> = []) => ({
  meta: {
    session_id: 'sess-1', schema_version: 1, app_version: '0.18.2', title: '会话标题', custom_title: '自定义标题',
    agent_profile: 'Code', model_provider: 'deepseek', model_id: 'v4', message_count: 4, turn_count: 2,
    primary_cwd: 'D:\\code\\demo',
  },
  state: { turn_counter: 2, total_session_tokens: 128, messages: [], chrys_mutations: { turns: [{ turn_id: 2, mutations }] } },
})

const events = (...lines: unknown[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n'

function importedReportInput(pair: typeof receiverReportNativeFixture.continued | typeof receiverReportNativeFixture.inherited) {
  const document = JSON.parse(pair.baseline), state = document.state, turns = Object.entries(state.chrys_trajectory?.turns ?? {}) as Array<[string, { started_sequence: number }]>
  const provenance: SessionImportProvenance = {
    contractVersion: 1, kind: 'icode-session-import', nativeSessionId: document.meta.session_id,
    source: { ...pair.sourceIdentity }, snapshot: { ...pair.snapshot },
    recipient: { subject: 'receiver-format-fixture', deviceId: 'core-device-fixture', serviceBindingId: `sha256:${'a'.repeat(64)}` },
    inherited: { turnCounter: state.turn_counter,
      usage: { totalTokens: state.total_session_tokens ?? 0, inputTokens: state.total_session_input_tokens ?? 0, outputTokens: state.total_session_output_tokens ?? 0, cacheHitTokens: state.total_session_cache_hit_tokens ?? null },
      trajectory: { turnCount: turns.length, maxTurnNumber: Math.max(0, ...turns.map(([number]) => Number(number))), maxStartedSequence: Math.max(0, ...turns.map(([, value]) => value.started_sequence)), eventsCopied: false },
    },
  }
  return { nativeSessionId: document.meta.session_id as string, provenance, baselineSha256: sha256Hex(pair.baseline) }
}
async function boundProjectCaptureFixture(pair: typeof receiverReportNativeFixture.continued | typeof receiverReportNativeFixture.inherited) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bound-receiver-report-'))), source = JSON.parse(pair.source), input = importedReportInput(pair), sessionsRoot = join(root, 'sessions'), directory = join(sessionsRoot, source.meta.session_id.replaceAll('-', '').slice(0, 12)), file = join(directory, 'session.json')
  await mkdir(directory, { recursive: true, mode: 0o700 }); await writeFile(file, pair.source, { mode: 0o600 }); await writeFile(join(directory, 'teams-session-import.json'), JSON.stringify(input.provenance), { mode: 0o600 })
  const account = { contractVersion: 1 as const, subject: input.provenance.recipient.subject, serviceBindingId: input.provenance.recipient.serviceBindingId }, owner = { adapterId: 'chrys', instanceId: '/fixture/icode', environment: 'local' as const }
  const counters = { open: 0, read: 0, close: 0, remote: 0, upload: 0 }
  const enabled = true
  const call = async (component: string, raw: unknown): Promise<unknown> => {
    const request = raw as Record<string, unknown>
    if (component === 'account-access' && request.action === 'request-identity') return account
    if (component === 'agent-adapter-icode' && request.action === 'session.export.capabilities') return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner: owner, sessionsRoot } }
    if (component === 'account-access' && request.action === 'invoke-bound') { counters.remote++; throw new Error('fixture report service is intentionally offline') }
    if (component === 'account-access' && (request.action === 'content.upload' || request.action === 'content.transfer.upload')) { counters.upload++; throw new Error('No network upload is allowed in the local consumer fixture') }
    if (request.action === 'session.import.baseline.open') counters.open++
    if (request.action === 'session.import.baseline.read') counters.read++
    if (request.action === 'session.import.baseline.close') counters.close++
    throw new Error('Complete project capture must not contact a parent baseline')
  }
  const client = new SharedSessionClient(join(root, 'data'), () => enabled)
  const capture = () => client.captureReport({ sessionsRoot, sessionId: source.meta.session_id, generation: 0, consent: () => enabled }, call)
  return { root, file, source, client, call, capture, counters, async close() { await client.dispose(); await rm(root, { recursive: true, force: true }) } }
}

caseTest('project fork captures the complete independent history without reading a parent baseline', {
  category: 'unit', reason: 'Complete native fixture bytes, including inherited live and compressed messages, remain independently importable; the capture path must not contact parent or baseline providers.',
}, async () => {
  for (const pair of [receiverReportNativeFixture.continued, receiverReportNativeFixture.inherited]) {
    const s = await boundProjectCaptureFixture(pair)
    try {
      const result = await s.capture()
      if (!('sourceSnapshot' in result)) throw new Error('Expected a complete project snapshot')
      checkpoint.equal(result.sourceSnapshot.source.descriptor.selection, 'entire-session')
      checkpoint.ok(result.sourceSnapshot.source.descriptor.native)
      const parts: Uint8Array[] = []; for await (const part of result.raw()) parts.push(part)
      checkpoint.deepEqual(JSON.parse(Buffer.concat(parts).toString('utf8')), JSON.parse(pair.source))
      checkpoint.deepEqual(s.counters, { open: 0, read: 0, close: 0, remote: 0, upload: 0 })
      const retry = await s.capture()
      if (!('sourceSnapshot' in retry)) throw new Error('Expected complete snapshot on retry')
      checkpoint.equal(retry.sourceSnapshot.source.sourceRevision, result.sourceSnapshot.source.sourceRevision)
      await result.release(); await retry.release()
    } finally { await s.close() }
  }
})

caseTest('captures proceed without any project assignment and importing does not restrict local history reads', {
  category: 'unit', reason: 'Reporting hangs off the owner session space, so a session that no project claims still queues one publication while its complete local history stays readable.',
}, async () => {
  const s = await boundProjectCaptureFixture(receiverReportNativeFixture.continued)
  try {
    const result = await s.capture()
    if (!('sourceSnapshot' in result)) throw new Error('Expected a complete owner-space snapshot')
    checkpoint.equal(result.sourceSnapshot.source.context.scope.kind, 'personal-session')
    const queue = await s.client.call({ action: 'shared-session.queue.status' }, s.call) as { jobs: Array<{ scope: { kind: string } }> }
    checkpoint.equal(queue.jobs.length, 1); checkpoint.equal(queue.jobs[0]!.scope.kind, 'personal-session')
    const local = await captureSession({ sessionsRoot: join(s.root, 'sessions'), sessionId: s.source.meta.session_id, generation: 0 })
    if (!('bytes' in local)) throw new Error('Expected full independent local history')
    checkpoint.deepEqual(JSON.parse(local.bytes.toString('utf8')), s.source)
    checkpoint.deepEqual(s.counters, { open: 0, read: 0, close: 0, remote: 0, upload: 0 })
  } finally { await s.close() }
})

const eventLine = (sequence: number, eventType: string, payload: Record<string, unknown> = {}) => ({
  schema_version: 1, event_id: `e${sequence}`, sequence, event_type: eventType, occurred_at: '2026-09-09T08:00:00Z',
  monotonic_ns: sequence * 1_000, actor: { kind: 'agent', role: 'main' }, turn_id: 't1', payload,
})

caseTest('session.json whitelist extraction keeps index metadata and mutation candidates only', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const bytes = Buffer.from(JSON.stringify(sessionDocument([
    { path: 'D:\\code\\demo\\src\\a.ts', operation: 'modify', source: 'write_file', tool_call_id: 'call-1', after_hash: 'a'.repeat(64), timestamp: 1 },
    { path: 'D:\\code\\demo\\src\\b.bin', operation: 'create', source: 'shell', after_skip: 'binary' },
    { path: 'D:\\code\\demo\\src\\c.ts', operation: 'modify', source: 'shell', provenance: 'assumed', contested: true, after_hash: 'b'.repeat(64) },
  ])))
  const index = extractSessionIndex({ sessionId: 'sess-1', generation: 0, bytes, parsed: JSON.parse(bytes.toString('utf8')), mtime: '2026-09-09T09:00:00.000Z', mutationsDir: join('D:', 'code', 'demo', 'mutations') })
  checkpoint.equal(index.sessionId, 'sess-1')
  checkpoint.equal(index.contentHash, sha256Hex(bytes))
  checkpoint.equal(index.meta.title, '自定义标题', 'custom_title 优先于 title')
  checkpoint.equal(index.meta.turnCount, 2)
  checkpoint.equal(index.meta.messageCount, 4)
  checkpoint.equal(index.meta.totalTokens, 128)
  checkpoint.equal(index.meta.updatedAt, '2026-09-09T09:00:00.000Z')
  checkpoint.ok(index.meta.primaryCwdDigest !== undefined && index.meta.primaryCwdDigest.length === 32, 'cwd 只保留摘要')
  checkpoint.equal(index.mutations.length, 3)
  checkpoint.equal(index.mutations[0].provenance, 'proven', 'write_file 默认 proven')
  checkpoint.equal(index.mutations[0].contentPath?.endsWith('a'.repeat(64)), true, '候选带本地后像路径')
  checkpoint.equal(index.mutations[1].contentUnavailable, true, 'after_skip 表示内容不可用')
  checkpoint.equal(index.mutations[2].provenance, 'assumed')
  checkpoint.equal(index.mutations[2].contested, true)

  const missing = await captureSession({ sessionsRoot: '/definitely/not/here', sessionId: 'sess-x', generation: 0 })
  checkpoint.ok('failure' in missing, '缺失会话文件必须显式失败而不是产出空内容')

  const untitledDoc = {
    meta: { session_id: 'sess-untitled', schema_version: 1, title: '   ', primary_cwd: 'D:\\code\\demo' },
    state: {
      turn_counter: 1,
      compressed_msgs: [],
      messages: [
        { type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'Ignored assistant text' }] },
        { type: 'message', role: 'user', contents: [{ type: 'text', text: '  First real\nuser prompt  ' }] },
      ],
    },
  }
  const untitledBytes = Buffer.from(JSON.stringify(untitledDoc))
  const untitledIndex = extractSessionIndex({
    sessionId: 'sess-untitled',
    generation: 0,
    bytes: untitledBytes,
    parsed: untitledDoc,
    mtime: '2026-09-09T09:00:00.000Z',
  })
  checkpoint.equal(untitledIndex.meta.title, 'First real user prompt')
})

caseTest('trajectory reader consumes complete lines, accounts gaps and resets generations on rebuild', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-capture-'))
  try {
    const file = join(root, 'events.jsonl')
    await writeFile(file, events(eventLine(1, 'turn.started', { turn_number: 1 }), eventLine(2, 'tool.operation.started', { tool_name: 'edit_file', tool_kind: 'filesystem.write' })) + '{"schema_version":1,"event_id":"torn"')
    const first = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(first.window?.eventCount, 2)
    checkpoint.equal(first.window?.rows[0].eventType, 'turn.started')
    checkpoint.equal(first.window?.rows[1].toolName, 'edit_file')
    checkpoint.equal(first.cursor.lineNumber, 2)
    checkpoint.equal(first.window?.completeness, 'complete')

    await writeFile(file, events(eventLine(1, 'turn.started', { turn_number: 1 }), eventLine(2, 'tool.operation.started', { tool_name: 'edit_file', tool_kind: 'filesystem.write' })) + JSON.stringify(eventLine(3, 'turn.finished', { duration_ms: 12, end_reason: 'ok' })) + '\n')
    const second = await readTrajectoryWindow(file, first.cursor)
    checkpoint.equal(second.window?.eventCount, 1, '只读增量窗口')
    checkpoint.equal(second.window?.rows[0].sequence, 3)
    checkpoint.equal(second.window?.rows[0].durationMs, 12)
    checkpoint.equal(second.window?.reset, false)
    const turns = extractTurnIndex([...(first.window?.rows ?? []), ...(second.window?.rows ?? [])])
    checkpoint.equal(turns.length, 1, '同一 turn_id 归并为一个轮次')
    checkpoint.equal(turns[0].durationMs, 12)

    const rewritten = events(eventLine(1, 'turn.started', { turn_number: 9 }), eventLine(2, 'tool.operation.started', { tool_name: 'write_file' }))
    await writeFile(file, rewritten)
    const afterRewrite = await readTrajectoryWindow(file, second.cursor)
    checkpoint.equal(afterRewrite.window?.reset, true, '前缀摘要不符必须重置重读而不是接着解析尾巴')
    checkpoint.equal(afterRewrite.window?.rows[1].toolName, 'write_file')

    await writeFile(file, events(eventLine(1, 'turn.started'), eventLine(5, 'trajectory.gap', { lost_sequences: [2, 4] })))
    const third = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(third.window?.gapCount, 1)
    checkpoint.equal(third.window?.completeness, 'gapped', '有缺口不得标为 complete')
    checkpoint.deepEqual(third.cursor.coveredRanges, [[2, 4]], 'coveredRanges 只记 gap 行声明的区间')

    const rebuilt = initialCursor(0)
    rebuilt.lastByteOffset = 1_000_000
    rebuilt.prefixDigest = 'stale'
    const fourth = await readTrajectoryWindow(file, rebuilt)
    checkpoint.equal(fourth.window?.reset, true)
    checkpoint.equal(fourth.cursor.generation, 1, '重建必须递增代际，避免与服务端旧行冲突')
    checkpoint.equal(fourth.window?.rows.length, 2)

    await writeFile(file, `${JSON.stringify({ ...eventLine(1, 'future.event.type'), payload: { unknown: true } })}\nnot-json\n`)
    const fifth = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(fifth.window?.rows[0].eventType, 'future.event.type')
    checkpoint.equal(fifth.window?.unparsedCount, 1)
    checkpoint.equal(fifth.window?.completeness, 'gapped')

    const row = extractEventRow({ ...eventLine(7, 'model.exchange.finished', { usage: { normalized: { input_total: 10, output_total: 20 } }, secret: 'x' }), argument_fingerprint: 'deadbeef' })
    checkpoint.equal(row?.inputTokens, 10)
    checkpoint.equal(row?.outputTokens, 20)
    checkpoint.equal(Object.hasOwn(row ?? {}, 'argument_fingerprint'), false)
    checkpoint.equal(Object.hasOwn(row ?? {}, 'secret'), false)

    await writeFile(file, events(eventLine(1, 'turn.started'), eventLine(2, 'turn.finished'), eventLine(5, 'turn.started')))
    const uncovered = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(uncovered.window?.gapCount, 0)
    checkpoint.equal(uncovered.window?.rows.length, 3)
    checkpoint.equal(uncovered.window?.completeness, 'gapped', '序号 3、4 缺失且无 gap 声明，不得标 complete')
    checkpoint.deepEqual(uncovered.cursor.coveredRanges, [], '推断出的空洞不得冒充已覆盖区间')

    await writeFile(file, events(eventLine(1, 'turn.started'), eventLine(2, 'turn.finished'), eventLine(3, 'turn.started')))
    const contiguous = await readTrajectoryWindow(file, initialCursor(0))
    checkpoint.equal(contiguous.window?.completeness, 'complete')
    checkpoint.equal(contiguous.window?.gapCount, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('chrys session directories are the compact uuid prefix, not a slice of the dashed id', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-shortid-'))
  try {
    const sessionId = 'b3465541-b35e-4704-8bc6-2f41020c8673'
    checkpoint.equal(shortSessionDirectory(sessionId), 'b3465541b35e')
    const directory = join(root, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, title: '真实命名的会话', message_count: 1, turn_count: 1, created_at: '2026-09-01T09:00:00.000000+00:00' },
      state: { turn_counter: 1, messages: [] },
    }))
    checkpoint.equal(await locateSessionFile(root, sessionId), join(directory, 'session.json'), '必须按 short_session_id 找到真实目录')
    const captured = await captureSession({ sessionsRoot: root, sessionId, generation: 0 })
    checkpoint.ok(!('failure' in captured), `真实 UUID 会话必须能采集：${'failure' in captured ? captured.failure : ''}`)
    if (!('failure' in captured) && !('revoked' in captured)) checkpoint.equal(captured.index.sessionId, sessionId)
    checkpoint.equal(await locateSessionFile(root, sessionId.slice(0, 12)), undefined, 'b3465541-b35 不是任何真实目录名')

    const plainId = 'local-session-0001'
    await mkdir(join(root, plainId), { recursive: true })
    await writeFile(join(root, plainId, 'session.json'), JSON.stringify({ meta: { session_id: plainId, schema_version: 1 }, state: {} }))
    checkpoint.equal(await locateSessionFile(root, plainId), join(root, plainId, 'session.json'))

    checkpoint.deepEqual(sessionDirectoryCandidates(root, sessionId), [join(root, sessionId), directory])
    checkpoint.equal(await locateSessionDirectory(root, sessionId), directory, '打开文件夹必须按 short_session_id 解析')
    checkpoint.equal(await locateSessionDirectory(root, plainId), join(root, plainId))
    const pendingId = 'ffffffff-0000-1111-2222-333333333333'
    await mkdir(join(root, shortSessionDirectory(pendingId)), { recursive: true })
    checkpoint.equal(await locateSessionFile(root, pendingId), undefined, 'session.json 尚未落盘')
    checkpoint.equal(await locateSessionDirectory(root, pendingId), join(root, shortSessionDirectory(pendingId)), '目录已存在即可打开')
    checkpoint.equal(await locateSessionDirectory(root, 'ffffffff-9999-8888-7777-666666666666'), undefined, '两个候选都不存在即显式返回 undefined')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('adoption matching credits only matching commit additions across candidate sessions', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const agentText = 'line one\nline two\nline three\nline four\n'
  const exact = Buffer.from(agentText)
  const exactHash = sha256Hex(exact)
  const candidates = new Map([['src/a.ts', [{
    sessionId: 'sess-1', turnNumber: 2, path: 'src/a.ts', operation: 'modify', source: 'write_file',
    afterHash: exactHash, provenance: 'proven' as const, contested: false, contentUnavailable: false,
    tEnd: Date.now(), timePrecision: 'mutation' as const,
  }]]])

  const fileExact = matchStaged({
    candidatesByPath: candidates,
    entries: [{ path: 'src/a.ts', blobOid: 'oid-1' }],
    blobs: new Map([['oid-1', exact]]),
    addedRanges: new Map([['src/a.ts', [[2, 2], [4, 4]]]]),
  })
  checkpoint.equal(fileExact.matchedFiles, 1)
  checkpoint.equal(fileExact.items[0].match, 'file_exact')
  checkpoint.equal(fileExact.items[0].evidenceQuality, 'exact')
  checkpoint.equal(fileExact.items[0].adoptedLines, 2)
  checkpoint.deepEqual(fileExact.items[0].adoptedRanges, [[2, 2], [4, 4]])

  const crlf = Buffer.from(agentText.replace(/\n/g, '\r\n'))
  const normalized = matchStaged({
    addedRanges: new Map([['src/a.ts', [[1, 4]]]]),
    candidatesByPath: candidates, entries: [{ path: 'src/a.ts', blobOid: 'oid-2' }], blobs: new Map([['oid-2', crlf]]),
  })
  checkpoint.equal(normalized.items.length, 1, 'CRLF 与 LF 必须按等价 hash 匹配')
  checkpoint.equal(normalized.items[0].evidenceQuality, 'exact')

  const workspaceCrlf = agentText.replace(/\n/g, '\r\n')
  const workspaceCrlfHash = sha256Hex(workspaceCrlf)
  const workspaceCandidates = new Map([['src/a.ts', [{
    sessionId: 'sess-1', turnNumber: 2, path: 'src/a.ts', operation: 'modify', source: 'write_file',
    afterHash: workspaceCrlfHash, provenance: 'proven' as const, contested: false, contentUnavailable: false,
    tEnd: Date.now(), timePrecision: 'mutation' as const,
  }]]])
  const workspaceExact = matchStaged({
    candidatesByPath: workspaceCandidates,
    entries: [{ path: 'src/a.ts', blobOid: 'oid-lf' }],
    blobs: new Map([['oid-lf', Buffer.from(agentText)]]),
    agentContentByPath: new Map([['src/a.ts', new Map([[workspaceCrlfHash, workspaceCrlf]])]]),
    addedRanges: new Map([['src/a.ts', [[2, 2], [4, 4]]]]),
  })
  checkpoint.equal(workspaceExact.items.length, 1, 'CRLF 工作区与 LF blob 必须按内容等价命中')
  checkpoint.equal(workspaceExact.items[0].match, 'file_exact', '等价命中不得退化成 line_partial')
  checkpoint.equal(workspaceExact.items[0].evidenceQuality, 'exact')

  const partial = matchStaged({
    candidatesByPath: candidates,
    entries: [{ path: 'src/a.ts', blobOid: 'oid-3' }],
    blobs: new Map([['oid-3', Buffer.from('line one\nHUMAN EDIT\nline three\nline four\n')]]),
    agentContentByPath: new Map([['src/a.ts', new Map([[exactHash, agentText]])]]),
    addedRanges: new Map([['src/a.ts', [[2, 2], [4, 4]]]]),
  })
  checkpoint.equal(partial.items.length, 1)
  checkpoint.equal(partial.items[0].match, 'line_partial')
  checkpoint.equal(partial.items[0].evidenceQuality, 'derived')
  checkpoint.deepEqual(partial.items[0].adoptedRanges, [[4, 4]])
  checkpoint.equal(partial.items[0].adoptedLines, 1)

  checkpoint.equal(partial.items[0].diffAddedLines, 2)
  const historyText = 'line one\nline three\n'
  const historyHash = sha256Hex(historyText)
  const history = { ...candidates.get('src/a.ts')![0]!, sessionId: 'history', afterHash: historyHash }
  const current = candidates.get('src/a.ts')![0]!
  const changedBlob = Buffer.from('line one\nline three\nline four\n')
  for (const list of [[history], [history, current]]) {
    const result = matchStaged({
      candidatesByPath: new Map([['src/a.ts', list]]),
      entries: [{ path: 'src/a.ts', blobOid: 'modified' }],
      blobs: new Map([['modified', changedBlob]]),
      agentContentByPath: new Map([['src/a.ts', new Map([[historyHash, historyText], [exactHash, agentText]])]]),
      addedRanges: new Map([['src/a.ts', [[3, 3]]]]),
    })
    checkpoint.deepEqual(result.items.map(item => [item.sessionId, item.adoptedRanges]),
      list.length === 1 ? [] : [['sess-1', [[3, 3]]]])
  }

  const none = matchStaged({
    addedRanges: new Map(), candidatesByPath: new Map(), entries: [{ path: 'src/other.ts', blobOid: 'oid-4' }], blobs: new Map([['oid-4', Buffer.from('x\n')]]),
  })
  checkpoint.equal(none.items.length, 0)
  checkpoint.equal(none.unmatchedStagedFiles, 1, '未匹配不做来源声明，只计数')

  checkpoint.deepEqual(matchLineRanges('}\nconst value = 1\n', '}\nconst value = 1\n'), [[2, 2]])
  checkpoint.equal(normalizedHash(Buffer.from('a\r\nb\r\n')), normalizedHash(Buffer.from('a\nb\n')))
})

caseTest('mutation index and event pagination stay bounded and addressable', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-'))
  try {
    const index = new MutationIndex(root)
    const sessionCreatedAt = Date.now() - 60_000
    const candidate = {
      sessionId: 'sess-1', turnNumber: 1, path: 'src/a.ts', operation: 'modify', source: 'write_file',
      afterHash: 'c'.repeat(64), provenance: 'proven' as const, contested: false, contentUnavailable: false,
      tEnd: sessionCreatedAt, timePrecision: 'mutation' as const,
    }
    await index.replaceSession({
      sessionId: 'sess-1', directory: 'sess-1', contentHash: 'fixture-content', sessionCreatedAt,
      repositories: [{ repository: { root: '/repo', commonDir: '/repo/.git', identity: 'repo-1' }, entries: [candidate, candidate] }],
    })
    const loaded = (await index.load('repo-1', ['src/a.ts', 'src/missing.ts'])).byPath
    checkpoint.equal(loaded.size, 1, '只按（仓库 × 路径）命中已写分片')
    checkpoint.equal(loaded.get('src/a.ts')?.length, 1, '同一 (session, turn, hash) 去重')
    checkpoint.equal(loaded.get('src/a.ts')?.[0]?.afterHash, 'c'.repeat(64))
    checkpoint.deepEqual(await index.sessionIds(), new Set(['sess-1']), '会话整体替换后可在会话清单中定位')
    checkpoint.equal((await index.manifest('repo-1'))?.sessions.length, 1, '仓库清单记录涉及会话（任意仓库定位的入口）')
    checkpoint.equal((await index.load('repo-other', ['src/a.ts'])).byPath.size, 0, '别的仓库身份读不到本仓库候选')

    const rows = Array.from({ length: 450 }, (_, position) => ({ sequence: position + 1, eventType: 'e', eventId: `e${position}` }))
    const byRows = paginate(rows as never, 200)
    checkpoint.deepEqual(byRows.map(page => page.length), [200, 200, 50])
    const byBudget = paginateByBudget(rows, 200, 4 * 1024)
    checkpoint.ok(byBudget.length > byRows.length, '字节预算比行数预算更早触发切页')
    checkpoint.ok(byBudget.every(page => Buffer.byteLength(JSON.stringify(page)) <= 5 * 1024 + 64), '每页字节数受预算约束')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent session replacements into one shard serialize: no entry is lost to a last-writer overwrite', {
  category: 'unit',
  reason: 'Drives the real MutationIndex with concurrently awaited replaceSession calls over the same repository shard (path A capture round vs path B lazy index, 10 §3.7): the index write gate must serialize the read-modify-write so every session entry survives instead of the last writer clobbering the rest.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-lock-'))
  try {
    const index = new MutationIndex(root)
    const repository = { root: '/repo', commonDir: '/repo/.git', identity: 'repo-1' }
    const sessionCreatedAt = Date.now() - 60_000
    const sessions = Array.from({ length: 20 }, (_, number) => `sess-${number}`)
    await Promise.all(sessions.map(sessionId => index.replaceSession({
      sessionId, directory: sessionId, contentHash: `fixture:${sessionId}`, sessionCreatedAt,
      repositories: [{
        repository,
        entries: [{
          sessionId, turnNumber: 1, path: 'src/a.ts', operation: 'create', source: 'write_file',
          afterHash: 'c'.repeat(64), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: sessionCreatedAt, timePrecision: 'mutation',
        }],
      }],
    })))
    const loaded = (await index.load('repo-1', ['src/a.ts'])).byPath
    checkpoint.equal(loaded.get('src/a.ts')?.length, sessions.length, '并发整体替换不得丢任何会话的条目')
    checkpoint.equal((await index.sessionIds()).size, sessions.length, '会话清单与分片一致')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a corrupt shard is deleted and its sessions fall back to unindexed instead of blocking the repository', {
  category: 'unit',
  reason: 'Corrupts a real MutationIndex shard on disk and reads it back through load (10 §3.6): the corrupt file must be removed and every session that referenced it must return to the unindexed set, so one damaged shard degrades into lazy re-indexing rather than failing the whole repository attribution with an exception.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-corrupt-'))
  try {
    const index = new MutationIndex(root)
    const repository = { root: '/repo', commonDir: '/repo/.git', identity: 'repo-1' }
    const sessionCreatedAt = Date.now() - 60_000
    await index.replaceSession({
      sessionId: 'sess-1', directory: 'sess-1', contentHash: 'fixture:1', sessionCreatedAt,
      repositories: [{
        repository,
        entries: [{
          sessionId: 'sess-1', turnNumber: 1, path: 'src/a.ts', operation: 'create', source: 'write_file',
          afterHash: 'c'.repeat(64), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: sessionCreatedAt, timePrecision: 'mutation',
        }],
      }],
    })
    const shards = await readdir(join(root, 'index', 'repos', 'repo-1', 'paths'))
    checkpoint.equal(shards.length, 1)
    await writeFile(join(root, 'index', 'repos', 'repo-1', 'paths', shards[0]!), '{ not json', 'utf8')

    const loaded = (await index.load('repo-1', ['src/a.ts'])).byPath
    checkpoint.equal(loaded.size, 0, '损坏分片按"未索引"读取，不抛异常、不伪装成已有候选')
    checkpoint.equal((await index.sessionIds()).size, 0, '引用该分片的会话回到未索引集合，由懒索引重建')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an indexer version bump invalidates every shard so stale entries never answer a query', {
  category: 'unit',
  reason: 'Writes a meta.json carrying an older indexerVersion next to a real session shard and reads the index back (10 §3.5): the version mismatch must drop the derived shards and session ledger so the extractor change cannot leave entries without the new timing fields, which would silently reject every candidate on the time window.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-version-'))
  try {
    const repository = { root: '/repo', commonDir: '/repo/.git', identity: 'repo-1' }
    const sessionCreatedAt = Date.now() - 60_000
    await new MutationIndex(root).replaceSession({
      sessionId: 'sess-1', directory: 'sess-1', contentHash: 'fixture:1', sessionCreatedAt,
      repositories: [{
        repository,
        entries: [{
          sessionId: 'sess-1', turnNumber: 1, path: 'src/a.ts', operation: 'create', source: 'write_file',
          afterHash: 'c'.repeat(64), provenance: 'proven', contested: false, contentUnavailable: false,
          tEnd: sessionCreatedAt, timePrecision: 'mutation',
        }],
      }],
    })
    const metaFile = join(root, 'index', 'meta.json')
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as Record<string, unknown>
    await writeFile(metaFile, JSON.stringify({ ...meta, indexerVersion: 1 }), 'utf8')

    const reopened = new MutationIndex(root)
    checkpoint.equal((await reopened.sessionIds()).size, 0, '抽取器版本变化后会话分片整体失效、按未索引处理')
    checkpoint.equal((await reopened.load('repo-1', ['src/a.ts'])).byPath.size, 0, '旧版本分片不再回答查询')
    checkpoint.equal(reopened.stats().entryCount, 0, '条目计数随失效归零，懒索引重建后重新累计')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('entry-budget eviction reports the sessions and entries it dropped, and never evicts the session being written', {
  category: 'unit',
  reason: 'Seeds three real sessions into a MutationIndex with a tiny entry budget (10-D5): eviction must report both evictedSessions and evictedEntries in status, keep the session just written (the newest writer is the one most likely to be queried), and leave a single over-budget session visible as overBudget instead of silently discarding its entries.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-budget-'))
  try {
    const index = new MutationIndex(root, { entryBudget: 2 })
    const repository = { root: '/repo', commonDir: '/repo/.git', identity: 'repo-1' }
    const entry = (sessionId: string, tEnd: number) => ({
      sessionId, turnNumber: 1, path: `src/${sessionId}.ts`, operation: 'create', source: 'write_file',
      afterHash: 'c'.repeat(64), provenance: 'proven' as const, contested: false, contentUnavailable: false,
      tEnd, timePrecision: 'mutation' as const,
    })
    const write = (sessionId: string, at: number) => index.replaceSession({
      sessionId, directory: sessionId, contentHash: `fixture:${sessionId}`, sessionCreatedAt: at,
      repositories: [{ repository, entries: [entry(sessionId, at)] }],
    })
    await write('sess-old', Date.now() - 300_000)
    await write('sess-mid', Date.now() - 200_000)
    const third = await write('sess-new', Date.now() - 100_000)
    checkpoint.equal(third.revoked, false, '未给授权谓词的写入照常完成')
    if (!third.revoked) {
      checkpoint.ok(third.evictedSessions >= 1, '超出条目上限时按会话淘汰')
      checkpoint.ok(third.evictedEntries >= 1, '淘汰量必须带条目计数（status 可见）')
    }
    checkpoint.deepEqual([...(await index.sessionIds())].includes('sess-new'), true, '刚写入的会话不被自己淘汰')
    const stats = index.stats()
    checkpoint.equal(stats.evictedEntries >= stats.evictedSessions, true, '条目数不少于会话数')

    const solo = new MutationIndex(join(root, 'solo'), { entryBudget: 0 })
    await solo.replaceSession({
      sessionId: 'sess-huge', directory: 'sess-huge', contentHash: 'fixture:huge', sessionCreatedAt: Date.now(),
      repositories: [{ repository, entries: [entry('sess-huge', Date.now()), entry('sess-huge', Date.now())] }],
    })
    checkpoint.equal(solo.stats().overBudget, true, '单个会话自身超限时如实 overBudget，不静默丢弃')
    checkpoint.equal(solo.stats().entryCount, 2, '超限条目仍如实计数')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the lazy index picks the most recently active sessions first so a fresh commit is not deferred forever', {
  category: 'unit',
  reason: 'Runs one bounded lazy-index round over a real sessions root holding a stale session and a fresh one (10 §3.4): with a single-session budget the round must index the session whose session.json was touched most recently, because attribution is triggered by recent commits and oldest-first ordering would keep returning deferred for them.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-index-order-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const dataDir = join(root, 'data')
    const index = new MutationIndex(dataDir)
    const old = new Date(Date.now() - 86_400_000)
    for (const sessionId of ['sess-stale', 'sess-fresh']) {
      await mkdir(join(sessionsRoot, sessionId), { recursive: true })
      const document = JSON.stringify({
        meta: { session_id: sessionId, schema_version: 1, message_count: 0, turn_count: 0, primary_cwd: 'D:\\code\\demo' },
        state: { turn_counter: 0, messages: [], chrys_mutations: { turns: [] } },
      })
      await writeFile(join(sessionsRoot, sessionId, 'session.json'), document, 'utf8')
      await utimes(join(sessionsRoot, sessionId, 'session.json'), old, old)
    }
    const fresh = new Date()
    await utimes(join(sessionsRoot, 'sess-fresh', 'session.json'), fresh, fresh)

    const coverage = await ensureIndexCoverage({ dataDir, sessionsRoot, index, maxSessions: 1 })
    checkpoint.equal(coverage.pending, 1, '单轮只索引一个会话，另一个如实留在 pending')
    const indexed = await index.sessionIds()
    checkpoint.deepEqual([...indexed], ['sess-fresh'], '优先索引最近活动的会话，而不是目录名最小的那个')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('local session inventory detects the chrys layout and renders uuid, times and excerpt honestly', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-inventory-'))
  try {
    const chrys = join(root, 'chrys')
    const sessionsRoot = join(chrys, 'sessions')
    const titled = join(sessionsRoot, 'aaaa11112222')
    const untitled = join(sessionsRoot, 'bbbb33334444')
    const broken = join(sessionsRoot, 'cccc55556666')
    await mkdir(titled, { recursive: true })
    await mkdir(untitled, { recursive: true })
    await mkdir(broken, { recursive: true })
    await writeFile(join(titled, 'session.json'), JSON.stringify({
      meta: {
        session_id: 'aaaaaaaa-1111-2222-3333-444444444444', schema_version: 1, title: '带标题的会话',
        created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T02:30:00.000000+00:00', message_count: 3,
        primary_cwd: 'D:\\work\\icode-teams',
      },
      state: { turn_counter: 2, total_session_tokens: 999, messages: [] },
    }))
    await writeFile(join(untitled, 'session.json'), JSON.stringify({
      meta: { session_id: 'bbbbbbbb-1111-2222-3333-444444444444', schema_version: 1, message_count: 1, created_at: '2026-03-02T10:00:00.000000+08:00' },
      state: {
        turn_counter: 1,
        messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '  第一条\n用户消息  ' }], additional_properties: { _chrys_created_at: '2026-03-02T09:00:00.000000+08:00' } }],
      },
    }))
    await writeFile(join(broken, 'session.json'), '{ not json')

    const fromConfig = await probeIcodeLayout(chrys)
    checkpoint.equal(fromConfig.sessionsRoot, sessionsRoot)
    const fromSessions = await probeIcodeLayout(sessionsRoot)
    checkpoint.equal(fromSessions.sessionsRoot, sessionsRoot)
    const fromSession = await probeIcodeLayout(titled)
    checkpoint.equal(fromSession.sessionsRoot, sessionsRoot)
    const none = await resolveIcodeLayout({ candidates: [join(root, 'missing'), join(root, 'empty')] })
    checkpoint.equal(none.sessionsRoot, undefined)
    checkpoint.ok(none.probed.includes(join(root, 'missing')) && none.probed.includes(join(root, 'empty')), '未关联时必须说明探测过哪些候选目录')
    const detected = await resolveIcodeLayout({ candidates: [join(root, 'missing'), chrys] })
    checkpoint.equal(detected.sessionsRoot, sessionsRoot)
    checkpoint.equal(detected.rootSource, 'detected')
    const explicitBad = await resolveIcodeLayout({ explicitRoot: join(root, 'nope') })
    checkpoint.equal(explicitBad.sessionsRoot, undefined)
    checkpoint.match(explicitBad.rootError ?? '', /目录不存在/)
    checkpoint.equal(await deriveIcodeConfigRoot(sessionsRoot), chrys, '名为 sessions 的会话根 → 父目录即配置目录')
    checkpoint.equal(await deriveIcodeConfigRoot(chrys), chrys, '填的是存储/配置目录本身（其下有 sessions/）→ 它自己就是配置目录')
    checkpoint.equal(await deriveIcodeConfigRoot(join(root, 'session-backup')), undefined, '任意名字的会话根不取父目录（父目录不是配置目录）')
    checkpoint.equal(await deriveIcodeConfigRoot(titled), undefined, '单个会话目录不推导配置目录')

    const listing = await listLocalSessions(sessionsRoot, { limit: 50 })
    checkpoint.equal(listing.sessions.length, 2)
    checkpoint.equal(listing.failures.length, 1, '损坏的 session.json 必须逐条列出而不是静默跳过')
    checkpoint.match(listing.failures[0].reason, /解析失败/)
    const byId = new Map(listing.sessions.map(row => [row.sessionId, row]))
    const withTitle = byId.get('aaaaaaaa-1111-2222-3333-444444444444')
    checkpoint.equal(withTitle?.directory, 'aaaa11112222')
    checkpoint.equal(withTitle?.excerptSource, 'title')
    checkpoint.equal(withTitle?.excerpt, '带标题的会话')
    checkpoint.equal(withTitle?.turns, 2)
    checkpoint.equal(withTitle?.totalTokens, 999)
    checkpoint.equal(withTitle?.startedAtSource, 'meta', '没有消息时间时开始时间取 meta.created_at')
    checkpoint.ok((withTitle?.contentHash ?? '').match(/^[a-f0-9]{64}$/) !== null, '内容摘要必须是 sha256')
    checkpoint.equal(withTitle?.workingDirectory, 'D:\\work\\icode-teams')
    const withoutTitle = byId.get('bbbbbbbb-1111-2222-3333-444444444444')
    checkpoint.equal(withoutTitle?.workingDirectory, undefined, '没有 primary_cwd 时省略，不填占位')
    checkpoint.equal(withoutTitle?.excerptSource, 'first-user-message')
    checkpoint.equal(withoutTitle?.excerpt, '第一条 用户消息', '没有标题时取用户第一次交互内容并折叠空白')
    checkpoint.equal(withoutTitle?.startedAtSource, 'message')
    checkpoint.equal(withoutTitle?.startedAt, '2026-03-02T09:00:00.000000+08:00')
    let page = await listLocalSessions(sessionsRoot, { limit: 1 })
    const paged: typeof page.sessions = []
    let rounds = 0
    while (true) {
      paged.push(...page.sessions)
      rounds += 1
      if (page.complete) break
      checkpoint.ok(page.cursor !== undefined, '未完成的一页必须带游标')
      page = await listLocalSessions(sessionsRoot, { limit: 1, ...(page.cursor === undefined ? {} : { after: page.cursor }) })
    }
    checkpoint.equal(rounds, 3, '三个候选目录（含读取失败的那个）逐个投递：游标不会卡住')
    checkpoint.equal(paged.length, 2, '续载页把剩余会话全部读出')
    checkpoint.equal(new Set(paged.map(row => row.directory)).size, 2, '分页之间不重复投递同一会话')
    const byteLimited = await listLocalSessions(sessionsRoot, { limit: 50, maxBytes: 512 })
    checkpoint.equal(byteLimited.complete, false, '累计读取字节触到上限也要停止本页并给出游标')
    checkpoint.equal(byteLimited.sessions.length, 1, '上限之前的会话仍要正常读出')
    checkpoint.equal(byteLimited.progress.total, 3, '进度里的候选总数与实际候选目录一致')

    const document = (extra: Record<string, unknown>) => ({
      meta: { session_id: 'dddddddd-1111-2222-3333-444444444444', schema_version: 1, ...extra },
      state: {},
    })
    const metaNewer = summarizeSessionDocument({
      bytes: Buffer.from('{}'), mtime: new Date('2026-03-01T02:00:00.000Z'),
      parsed: document({ updated_at: '2026-03-01T02:30:00.000000+00:00' }),
    })
    checkpoint.equal(metaNewer.updatedAtSource, 'meta', '02:30Z 晚于 02:00Z（偏移不同也必须按时间戳比较）')
    checkpoint.equal(metaNewer.updatedAt, '2026-03-01T02:30:00.000000+00:00')
    const fileNewer = summarizeSessionDocument({
      bytes: Buffer.from('{}'), mtime: new Date('2026-03-01T03:00:00.000Z'),
      parsed: document({ updated_at: '2026-03-01T10:00:00.000000+08:00' }),
    })
    checkpoint.equal(fileNewer.updatedAtSource, 'file', '03:00Z 晚于 10:00+08:00（=02:00Z）时必须报文件 mtime')
    const noTimes = summarizeSessionDocument({ bytes: Buffer.from('{}'), mtime: new Date('2026-03-01T03:00:00.000Z'), parsed: document({}) })
    checkpoint.equal(noTimes.startedAtSource, 'file', '三者都缺失时按文件 mtime 兜底并标注来源')
    checkpoint.equal(noTimes.excerptSource, 'none')
    checkpoint.equal(noTimes.excerpt, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('local session inventory hands page cursors to the command validator as whole-millisecond safe integers', {
  category: 'unit',
  reason: 'Drives the real inventory cursor into the real command validator over a temporary session root; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-cursor-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const directories = ['aaaa11112222', 'bbbb33334444']
    for (const [index, directory] of directories.entries()) {
      const dir = join(sessionsRoot, directory)
      await mkdir(dir, { recursive: true })
      const file = join(dir, 'session.json')
      await writeFile(file, JSON.stringify({
        meta: { session_id: `00000000-0000-4000-8000-00000000000${index}`, schema_version: 1, message_count: 0 },
        state: { turn_counter: 0, messages: [] },
      }))
      await utimes(file, 1792987118.5313687 + index, 1792987118.5313687 + index)
    }
    const raw = await stampSessionDirectories(sessionsRoot)
    checkpoint.ok(raw.every(stamp => stamp.mtimeMs !== undefined && !Number.isSafeInteger(stamp.mtimeMs)),
      '前置条件：指纹带亚毫秒小数，原样写进游标会通不过命令校验')

    const first = await listLocalSessions(sessionsRoot, { limit: 1 })
    checkpoint.equal(first.complete, false, '单页容量 1 而有两个候选：第一页必须未完成')
    const cursor = first.cursor
    checkpoint.ok(cursor !== undefined, '未完成的一页必须带游标')
    checkpoint.equal(Number.isSafeInteger(cursor?.updatedMs), true, '游标时间戳必须是整毫秒安全整数')
    const accepted = checkedCommand({ action: 'local.sessions', after: cursor })
    checkpoint.equal(accepted.action, 'local.sessions')
    if (accepted.action === 'local.sessions') checkpoint.deepEqual(accepted.after, cursor)
    const delivered = first.sessions.map(row => row.directory)
    let page = first
    while (!page.complete) {
      checkpoint.ok(page.cursor !== undefined, '未完成的一页必须带游标')
      page = await listLocalSessions(sessionsRoot, { limit: 1, ...(page.cursor === undefined ? {} : { after: page.cursor }) })
      delivered.push(...page.sessions.map(row => row.directory))
    }
    checkpoint.deepEqual([...delivered].sort(), [...directories].sort(), '续载必须把全部会话各投递一次')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('local session cache reuses unchanged rows, re-reads on fingerprint change and honours refresh', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-cache-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const first = join(sessionsRoot, 'aaaa11112222')
    const second = join(sessionsRoot, 'bbbb33334444')
    await mkdir(first, { recursive: true })
    await mkdir(second, { recursive: true })
    await mkdir(join(sessionsRoot, 'cccc55556666'), { recursive: true })
    const document = (id: string, turnCounter: number) => JSON.stringify({
      meta: { session_id: id, schema_version: 1, message_count: 1 },
      state: { turn_counter: turnCounter, total_session_tokens: turnCounter, messages: [] },
    })
    await writeFile(join(first, 'session.json'), document('aaaaaaaa-1111-2222-3333-444444444444', 1))

    const stamps = await stampSessionDirectories(sessionsRoot)
    checkpoint.equal(stamps.length, 3, '三个会话目录都要进入指纹（含缺 session.json 的目录）')
    checkpoint.ok(stamps.find(item => item.directory === 'aaaa11112222')?.size !== undefined, '有 session.json 的目录要带上 size/mtime')
    checkpoint.equal(stamps.find(item => item.directory === 'cccc55556666')?.size, undefined, '缺 session.json 的目录不带指纹')

    const cache = new LocalSessionsCache()
    const cold = await cache.page({ sessionsRoot, limit: 50, mode: 'prefer' })
    checkpoint.equal(cold.cached, false, '冷读不来自缓存')
    checkpoint.equal(cold.page.sessions.length, 1)
    checkpoint.equal(cold.page.failures.length, 2, '缺 session.json 的目录仍要逐条报告，不静默跳过')
    const warm = await cache.page({ sessionsRoot, limit: 50, mode: 'prefer' })
    checkpoint.equal(warm.cached, true, '指纹不变即命中缓存')
    checkpoint.ok(warm.page.sessions[0] === cold.page.sessions[0], '命中缓存返回同一投影行')

    await writeFile(join(second, 'session.json'), document('bbbbbbbb-1111-2222-3333-444444444444', 2))
    const grown = await cache.page({ sessionsRoot, limit: 50, mode: 'prefer' })
    checkpoint.equal(grown.cached, false, '读到了新行就不算整页命中')
    checkpoint.equal(grown.page.sessions.length, 2)
    checkpoint.ok(grown.page.sessions.find(row => row.directory === 'aaaa11112222') === cold.page.sessions[0], '未变目录必须复用上次投影（同一对象）')

    const forced = await cache.page({ sessionsRoot, limit: 50, mode: 'refresh' })
    checkpoint.equal(forced.cached, false)
    checkpoint.ok(forced.page.sessions.find(row => row.directory === 'aaaa11112222') !== cold.page.sessions[0], 'refresh 必须重新读取，不复用上次投影')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('local session first page honours the smaller first-paint byte budget and continuation pages take the rest', {
  category: 'unit',
  reason: 'Isolated calculation over a temporary session root: proves the first page stops at FIRST_PAGE_BYTES so the sync view paints early, while continuation pages still use the large budget.',
}, async () => {
  const { MAX_LOCAL_SESSIONS } = await import('../../../domain/data-platform/src/contract.js')
  const { FIRST_PAGE_BYTES, listLocalSessions } = await import('../../../domain/data-platform/src/client/inventory.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-first-page-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const filler = 'x'.repeat(1024 * 1024)
    const bigDocument = (id: string) => JSON.stringify({
      meta: { session_id: id, schema_version: 1, message_count: 20 },
      state: {
        turn_counter: 10,
        messages: Array.from({ length: 20 }, (_, turn) => ({ role: turn % 2 === 0 ? 'user' : 'assistant', contents: [{ type: 'text', text: `${turn}${filler}` }] })),
      },
    })
    for (const [index, directory] of ['aaaa11112222', 'bbbb33334444'].entries()) {
      const dir = join(sessionsRoot, directory)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.json'), bigDocument(`00000000-0000-4000-8000-00000000000${index}`))
    }

    const first = await listLocalSessions(sessionsRoot, { limit: MAX_LOCAL_SESSIONS })
    checkpoint.equal(first.complete, false, '首屏预算只够一页的一部分：必须未完成并给游标')
    checkpoint.equal(first.sessions.length, 1, '首屏只投递预算内的会话，不把整根目录读完才出图')
    checkpoint.ok(first.cursor !== undefined, '未完成的首屏必须带游标')
    checkpoint.ok(first.sessions[0].sizeBytes > 0)

    const rest = await listLocalSessions(sessionsRoot, { limit: MAX_LOCAL_SESSIONS, ...(first.cursor === undefined ? {} : { after: first.cursor }) })
    checkpoint.equal(rest.sessions.length, 1, '续载页用大预算，一次取完剩余会话')
    checkpoint.equal(rest.complete, true, '续载完成')
    checkpoint.ok(FIRST_PAGE_BYTES < 256 * 1024 * 1024, '首屏预算必须明显小于整页预算')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('rolling local listing reuses one directory snapshot for continuation pages instead of rescanning the root', {
  category: 'unit',
  reason: 'Isolated calculation over a temporary session root: proves continuation pages keep the first-page candidate snapshot, so a rolling pass costs one readdir/stat sweep instead of one per page.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-pass-snapshot-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const document = (id: string) => JSON.stringify({ meta: { session_id: id, schema_version: 1, message_count: 0 }, state: { turn_counter: 0, messages: [] } })
    for (const [index, directory] of ['aaaa11112222', 'bbbb33334444', 'cccc55556666'].entries()) {
      const dir = join(sessionsRoot, directory)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.json'), document(`00000000-0000-4000-8000-00000000000${index}`))
      await utimes(join(dir, 'session.json'), 1_792_987_118 + index, 1_792_987_118 + index)
    }

    const cache = new LocalSessionsCache()
    const first = await cache.page({ sessionsRoot, limit: 1, mode: 'prefer' })
    checkpoint.equal(first.page.sessions.length, 1)
    checkpoint.ok(first.page.cursor !== undefined, '单行容量而有三份会话：必须给游标')

    const late = join(sessionsRoot, 'dddd77778888')
    await mkdir(late, { recursive: true })
    await writeFile(join(late, 'session.json'), document('00000000-0000-4000-8000-000000000003'))
    await utimes(join(late, 'session.json'), 1_792_987_200, 1_792_987_200)

    const second = await cache.page({ sessionsRoot, limit: 1, ...(first.page.cursor === undefined ? {} : { after: first.page.cursor }), mode: 'prefer' })
    checkpoint.deepEqual(second.page.sessions.map(row => row.directory), ['bbbb33334444'], '续载页沿用本轮快照：本轮新增的目录由下一轮接走，不插进游标之后')
    checkpoint.equal(second.page.complete, false)

    const fresh = await cache.page({ sessionsRoot, limit: 50, mode: 'prefer' })
    checkpoint.equal(fresh.page.sessions.length, 4, '下一轮（无游标）重扫目录，新会话出现在清单里')
    checkpoint.equal(fresh.page.sessions[0].directory, 'dddd77778888', '新一轮按更新时间倒序：最新会话排在最前')
    checkpoint.equal(fresh.page.complete, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session directory stamps keep directory-name order and fingerprint coverage under bounded concurrency', {
  category: 'unit',
  reason: 'Isolated calculation over a temporary session root: guards the parallel stat rewrite so ordering, ENOENT handling and fingerprints stay identical to the serial implementation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-stamp-order-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const names = Array.from({ length: 130 }, (_, index) => `s${String(index).padStart(11, '0')}`)
    for (const [index, name] of names.entries()) {
      const dir = join(sessionsRoot, name)
      await mkdir(dir, { recursive: true })
      if (index % 3 === 0) continue
      await writeFile(join(dir, 'session.json'), JSON.stringify({ meta: { session_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` }, state: { messages: [] } }))
    }
    const stamps = await stampSessionDirectories(sessionsRoot)
    checkpoint.deepEqual(stamps.map(stamp => stamp.directory), names, '并发 stat 不得改变目录名升序')
    checkpoint.equal(stamps.filter(stamp => stamp.size === undefined).length, Math.ceil(names.length / 3), '缺 session.json 的目录如实不带指纹')
    checkpoint.ok(stamps.filter(stamp => stamp.size !== undefined).every(stamp => stamp.size! > 0 && stamp.mtimeMs !== undefined), '有文件的目录必须带 size/mtimeMs')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session sync view keeps the last verified sync state across routine local-first polls', {
  category: 'unit',
  reason: 'Pure rendering-state contract: a 30s poll must not downgrade already verified rows to 无法判定, while changed local content and never-verified rows stay unknown.',
}, async () => {
  const { carryVerifiedSync, pruneVerifiedSync, rememberVerifiedSync } = await import('../../../domain/data-platform/src/client/ui/sessions.js')
  const row = (sessionId: string, contentHash: string, sync: string) => ({
    sessionId, directory: sessionId.slice(0, 12), contentHash, sync,
    startedAt: '2026-12-10T09:00:00.000Z', startedAtSource: 'meta' as const,
    updatedAt: '2026-12-10T09:05:00.000Z', updatedAtSource: 'meta' as const, fileModifiedAt: '2026-12-10T09:05:00.000Z',
    turns: 1, messages: 1, totalTokens: 1, sizeBytes: 1, excerpt: 't', excerptSource: 'title' as const,
  })
  const page = (sessions: unknown[], verification: unknown) => ({
    sessionsRoot: '/sessions', probed: ['/sessions'], sessions, failures: [], complete: true,
    progress: { delivered: sessions.length, total: sessions.length }, scannedAt: '2026-12-10T09:06:00.000Z',
    verification,
  }) as never

  const verified = new Map<string, { contentHash: string; sync: never; syncDetail?: string; remoteObservedAt?: string }>()
  rememberVerifiedSync(page([
    { ...row('aaaaaaaa-1111-2222-3333-444444444444', 'h1', 'in-sync'), remoteObservedAt: '2026-12-10T09:04:00.000Z' },
    { ...row('bbbbbbbb-1111-2222-3333-444444444444', 'h2', 'out-of-sync'), syncDetail: '远端摘要 1 ≠ 本地 2' },
  ], { state: 'ready' }), verified as never)
  rememberVerifiedSync(page([row('cccccccc-1111-2222-3333-444444444444', 'h3', 'unknown')], { state: 'ready' }), verified as never)
  checkpoint.equal(verified.size, 2, '只记账真实结论；unknown 不进入记账')
  checkpoint.equal(verified.has('cccccccc-1111-2222-3333-444444444444'), false)

  const pending = { state: 'unavailable', reason: 'local-verify-pending' } as const
  const carried = carryVerifiedSync(page([
    row('aaaaaaaa-1111-2222-3333-444444444444', 'h1', 'unknown'),
    row('bbbbbbbb-1111-2222-3333-444444444444', 'h2', 'unknown'),
    row('dddddddd-1111-2222-3333-444444444444', 'h4', 'unknown'),
  ], pending), verified as never) as unknown as { sessions: Array<Record<string, unknown>> }
  checkpoint.equal(carried.sessions[0].sync, 'in-sync', '内容摘要未变：沿用上次真实结论，不退回无法判定')
  checkpoint.equal(carried.sessions[0].remoteObservedAt, '2026-12-10T09:04:00.000Z')
  checkpoint.equal(carried.sessions[1].sync, 'out-of-sync')
  checkpoint.equal(carried.sessions[1].syncDetail, '远端摘要 1 ≠ 本地 2')
  checkpoint.equal(carried.sessions[2].sync, 'unknown', '没有上次真实结论的行保持无法判定，绝不猜成已同步')

  const changed = carryVerifiedSync(page([row('aaaaaaaa-1111-2222-3333-444444444444', 'h1-changed', 'unknown')], pending), verified as never) as unknown as { sessions: Array<Record<string, unknown>> }
  checkpoint.equal(changed.sessions[0].sync, 'unknown', '本地内容变了就不沿用旧结论')

  const notPending = carryVerifiedSync(page([row('aaaaaaaa-1111-2222-3333-444444444444', 'h1', 'unknown')], { state: 'unavailable', reason: '未登录' }), verified as never) as unknown as { sessions: Array<Record<string, unknown>> }
  checkpoint.equal(notPending.sessions[0].sync, 'unknown', '只有本地优先页（local-verify-pending）才沿用；真失败原因照实呈现')

  pruneVerifiedSync({ sessions: [row('aaaaaaaa-1111-2222-3333-444444444444', 'h1', 'in-sync')] } as never, verified as never)
  checkpoint.equal(verified.has('bbbbbbbb-1111-2222-3333-444444444444'), false, '一轮读完后汰换已不在清单里的记录')
  checkpoint.equal(verified.has('aaaaaaaa-1111-2222-3333-444444444444'), true)
})

caseTest('remote endpoint exposes the upload target with a non-default port', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(remoteEndpoint(undefined), undefined, '未配置 businessUrl 时不得编造端点')
  checkpoint.equal(remoteEndpoint('https://hub.example.com'), 'https://hub.example.com')
  checkpoint.equal(remoteEndpoint('https://hub.example.com:443'), 'https://hub.example.com', 'https 443 是默认端口')
  checkpoint.equal(remoteEndpoint('http://hub.example.com:80'), 'http://hub.example.com', 'http 80 是默认端口')
  checkpoint.equal(remoteEndpoint('http://127.0.0.1:45840'), 'http://127.0.0.1:45840')
  checkpoint.equal(remoteEndpoint('https://hub.example.com:8443'), 'https://hub.example.com:8443')
  checkpoint.equal(remoteEndpoint('https://hub.example.com:8443/'), 'https://hub.example.com:8443', '路径不参与端点显示')
  checkpoint.throws(() => remoteEndpoint('not-a-url'), /businessUrl 不是合法的 origin/)
})

caseTest('session list paging collapses, pages and clamps out-of-range pages', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const rows = Array.from({ length: 25 }, (_, index) => index)
  const options = { compactLimit: 2, pageSize: 10 }
  const collapsed = paginateSessions(rows, { ...options, open: false, page: 0 })
  checkpoint.deepEqual(collapsed.items, [0, 1])
  checkpoint.equal(collapsed.pageCount, 13, '折叠态每页 2 个')
  const first = paginateSessions(rows, { ...options, open: true, page: 0 })
  checkpoint.deepEqual(first.items, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  checkpoint.equal(first.pageCount, 3, '25 个按每页 10 个分 3 页')
  checkpoint.equal(first.start, 0)
  const third = paginateSessions(rows, { ...options, open: true, page: 2 })
  checkpoint.deepEqual(third.items, [20, 21, 22, 23, 24], '最后一页只给剩余条目')
  checkpoint.equal(third.start, 20)
  checkpoint.equal(paginateSessions(rows, { ...options, open: true, page: 99 }).page, 2, '越界页码收敛到最后一页')
  checkpoint.deepEqual(paginateSessions(rows, { ...options, open: true, page: 99 }).items.length, 5)
  checkpoint.equal(paginateSessions(rows, { ...options, open: false, page: -5 }).page, 0, '负页码收敛到第一页')
  const empty = paginateSessions([], { ...options, open: true, page: 0 })
  checkpoint.deepEqual(empty.items, [])
  checkpoint.equal(empty.pageCount, 1)
  checkpoint.equal(empty.page, 0)
  checkpoint.equal(paginateSessions(rows.slice(0, 10), { ...options, open: true, page: 0 }).pageCount, 1)
  checkpoint.equal(paginateSessions(rows.slice(0, 2), { ...options, open: false, page: 0 }).pageCount, 1)
})

caseTest('storage warning asks for a directory only when the iCode session storage is really missing', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(storageWarning({ storage: { detected: true }, probed: ['a'] }), undefined)
  checkpoint.equal(storageWarning({ storage: { detected: true, configuredRoot: 'D:\\x' }, probed: ['a'] }), undefined)
  const missing = storageWarning({ storage: { detected: false }, probed: ['C:\\a\\chrys', 'C:\\b\\.chrys'] })
  checkpoint.match(missing ?? '', /没有探测到 iCode 会话存储/)
  checkpoint.match(missing ?? '', /C:\\a\\chrys、C:\\b\\\.chrys/, '必须说明找过哪些路径')
  checkpoint.match(missing ?? '', /填写 iCode 存储目录/)
  const configured = storageWarning({ storage: { detected: false, configuredRoot: 'D:\\gone\\chrys' }, probed: [] })
  checkpoint.match(configured ?? '', /配置的 iCode 会话根不可用：D:\\gone\\chrys/)
  checkpoint.doesNotMatch(configured ?? '', /没有探测到/, '不得把"配置过但找不到"说成"没探测到"')
  checkpoint.match(storageWarning({ storage: { detected: false }, probed: [] }) ?? '', /平台默认位置/)
})

caseTest('session filter matches full or truncated uuid and task title keywords', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const row = {
    sessionId: 'b3465541-b35e-4704-8bc6-2f41020c8673',
    directory: 'b3465541b35e',
    excerpt: '修复数据平台的同步状态显示',
  }
  checkpoint.equal(matchSession(row, ''), true)
  checkpoint.equal(matchSession(row, '   '), true)
  checkpoint.equal(matchSession(row, 'b3465541-b35e-4704-8bc6-2f41020c8673'), true, '完整 UUID')
  checkpoint.equal(matchSession(row, 'b3465541'), true, '前 8 位')
  checkpoint.equal(matchSession(row, 'B3465541-B35E'), true, '大小写不敏感')
  checkpoint.equal(matchSession(row, '5541b35e'), true, '中段（连字符边界跨越）')
  checkpoint.equal(matchSession(row, 'b346-5541'), true, '用户贴入带连字符的片段')
  checkpoint.equal(matchSession(row, 'b3465541b35e'), true, '会话目录名')
  checkpoint.equal(matchSession(row, '同步状态'), true)
  checkpoint.equal(matchSession(row, '数据平台'), true)
  checkpoint.equal(matchSession(row, 'b3465541 同步'), true, '多词分别命中 UUID 与标题')
  checkpoint.equal(matchSession(row, 'b3465541 不存在'), false, '任一词不命中即整体不命中')
  checkpoint.equal(matchSession(row, 'zzzzzzzz'), false)
  checkpoint.equal(matchSession(row, '未收录的标题'), false)
  checkpoint.equal(matchSession({ ...row, excerpt: '' }, 'b3465541'), true)
  checkpoint.equal(matchSession({ ...row, excerpt: '' }, ''), true)
})

caseTest('a legacy session without trajectory/events.jsonl still uploads its session unit and never fakes events', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-legacy-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const sessionId = '52a7cfd4-ee24-41e7-9f4a-bba434bb8ab6'
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, app_version: '0.19.2', title: '旧版会话', message_count: 2, turn_count: 1 },
      state: { turn_counter: 1, messages: [] },
    }))
    const capture = new CapturePipeline({ dataDir: join(root, 'data'), logger: { info() {}, warn() {}, error() {} } })
    await capture.initialize()
    const result = await capture.captureSessionsByIds(sessionsRoot, [sessionId])

    checkpoint.deepEqual(result.failures, [], '缺少 events.jsonl 是合法缺省，不得判为采集失败')
    checkpoint.deepEqual(result.captured, [sessionId])
    const kinds = result.units.map(unit => unit.kind)
    checkpoint.equal(kinds.filter(kind => kind === 'session').length, 1, '会话单元必须照常产出')
    checkpoint.equal(kinds.includes('event_batch'), false, '没有事件行时不得伪造 event_batch 单元')
    const session = result.units.find(unit => unit.kind === 'session')!
    const payload = JSON.parse(session.payload) as { sessionId: string; turns: unknown[]; snapshot?: { sha256?: string } }
    checkpoint.equal(payload.sessionId, sessionId)
    checkpoint.deepEqual(payload.turns, [], '没有事件行时轮次索引为空，而不是报错')
    checkpoint.ok(typeof payload.snapshot?.sha256 === 'string', '会话快照仍带内容寻址摘要')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an interrupted drain returns every already-claimed unit to the queue instead of stranding it in sending', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-drain-'))
  try {
    const logger = { info() {}, warn() {}, error() {} }
    const dataDir = join(root, 'data')
    const store = new LocalStore({ dataDir, logger, clientVersion: 'test' })
    await store.initialize()
    await new CapturePipeline({ dataDir, logger }).initialize()
    await store.enqueue(Array.from({ length: 4 }, (_, index) => ({
      kind: 'session' as const,
      idempotencyKey: `session:sess-1:0:${index}`,
      sessionId: 'sess-1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      payload: JSON.stringify({ schema: 'session/1.0', sessionId: 'sess-1', sequence: 1, contentHash: `hash-${index}` }),
    })))
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server' })
    const unavailable = async () => { throw new Error('account-access 暂时不可用（无状态码）') }

    const claimed = await store.claim(10)
    checkpoint.equal(claimed.length, 4)
    checkpoint.equal(store.counts().sending, 4, '认领后整批处于 sending')
    const interrupted = await transport.upload(unavailable, claimed, 8_000)
    checkpoint.equal(interrupted.outcome, 'unavailable')
    checkpoint.equal(interrupted.acknowledged.length, 0)
    checkpoint.deepEqual(interrupted.retry.map(item => item.unitId).sort(), claimed.map(unit => unit.unitId).sort(),
      '本轮未走到的已认领单元必须全部退回，不能只退当前一个')
    await store.release(interrupted.retry.map(item => item.unitId), interrupted.retry[0].reason)
    checkpoint.equal(store.counts().sending, 0, '退回后不得再有 sending 单元')
    checkpoint.equal(store.counts().prepared, 4, '全部回到 prepared 供下一轮重试')

    const exhausted = await transport.upload(unavailable, await store.claim(10), 0)
    checkpoint.equal(exhausted.acknowledged.length, 0)
    checkpoint.equal(exhausted.retry.length, 4, '预算耗尽时整批已认领单元都要退回')
    await store.release(exhausted.retry.map(item => item.unitId), exhausted.retry[0].reason)
    checkpoint.equal(store.counts().sending, 0)
    checkpoint.equal(store.counts().prepared, 4)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('chrys default locations follow the plugin process user profile without spawning helpers', {
  category: 'unit',
  reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  if (process.platform !== 'win32') {
    checkpoint.deepEqual(icodeCandidates({ XDG_CONFIG_HOME: '/profile/config', APPDATA: '/foreign/profile' }),
      [join('/profile/config', 'chrys'), join(homedir(), '.chrys')])
    checkpoint.deepEqual(icodeCandidates({ APPDATA: '/foreign/profile' }),
      [join(homedir(), '.config', 'chrys'), join(homedir(), '.chrys')])
    return
  }
  checkpoint.deepEqual(
    icodeCandidates({ APPDATA: 'C:\\Users\\wty\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\wty' }),
    [join('C:\\Users\\wty', 'AppData', 'Roaming', 'chrys'), join(homedir(), '.chrys')],
  )

  checkpoint.deepEqual(
    icodeCandidates({ SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Windows\\system32\\config\\systemprofile\\AppData\\Roaming' }),
    [join('C:\\Windows\\system32\\config\\systemprofile\\AppData\\Roaming', 'chrys'), join(homedir(), '.chrys')],
  )
})

caseTest('candidates and session identities follow each mutation own repository, not the session working directory', {
  category: 'unit',
  reason: 'Drives the real capture pipeline over a temporary session and two local repositories; no runtime business flow is exercised.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-multi-repo-'))
  try {
    const repoB = join(root, 'repo-b')
    await mkdir(join(repoB, 'src'), { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repoB, stdio: 'ignore' })
    const identityB = (await resolveRepository(repoB))!
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const sessionId = '9f1c2b3a-0000-4000-8000-00000000abcd'
    const directory = join(root, 'sessions', shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    const changed = join(repoB, 'src', 'a.ts')
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, app_version: '0.19.2', title: '跨仓会话', message_count: 1, turn_count: 1, primary_cwd: workspace },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: {
          turns: [{
            turn_id: 1,
            mutations: [
              { path: changed, operation: 'modify', source: 'agent', timestamp: 1, after_hash: 'a'.repeat(64) },
              { path: join(workspace, 'notes.md'), operation: 'modify', source: 'agent', timestamp: 2, after_hash: 'b'.repeat(64) },
            ],
          }],
        },
      },
    }))
    const dataDir = join(root, 'data')
    const capture = new CapturePipeline({ dataDir, logger: { info() {}, warn() {}, error() {} } })
    await capture.initialize()
    const pass = await capture.captureSessionsByIds(join(root, 'sessions'), [sessionId])
    checkpoint.deepEqual(pass.failures, [])

    const index = new MutationIndex(dataDir)
    const coverage = await ensureIndexCoverage({ dataDir, sessionsRoot: join(root, 'sessions'), index })
    checkpoint.equal(coverage.failed, 0)
    const loaded = (await index.load(identityB.identity, ['src/a.ts'])).byPath
    checkpoint.equal(loaded.get('src/a.ts')?.length, 1, '会话仓库之外的改动也必须进候选索引')
    checkpoint.equal(loaded.get('src/a.ts')?.[0]?.afterHash, 'a'.repeat(64))

    const session = pass.units.find(unit => unit.kind === 'session')!
    const payload = JSON.parse(session.payload) as { meta: { repositoryIdentities?: string[] } }
    checkpoint.deepEqual(payload.meta.repositoryIdentities, [identityB.identity], '改动所属仓库要进会话仓库集合')

    checkpoint.equal((await index.load(identityB.identity, ['notes.md'])).byPath.size, 0, '工作区里的非仓库文件不得混进任何仓库的候选')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('cursor statistics count damaged cursor files instead of reporting zero', { category: 'unit', reason: 'Isolated accounting over the cursor directory: a damaged file must be reported in unparsed rather than silently excluded from the counters.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cursor-accounting-'))
  const logger = { info() {}, warn() {}, error() {} }
  try {
    await mkdir(join(root, 'state', 'cursors'), { recursive: true })
    await writeFile(join(root, 'state', 'cursors', 'damaged.json'), '{not json')
    const pipeline = new CapturePipeline({ dataDir: root, logger })
    await pipeline.initialize()
    checkpoint.deepEqual(pipeline.cursorStatus(), { sessions: 1, lastSequence: 0, gaps: 0, unparsed: 1, resets: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('unified ordinary capture preserves the fixed legacy index corpus and complete message body across incremental saves', { category: 'unit', reason: 'A nonzero fixed native corpus checks the legacy metadata contract and exact raw bytes independently from sharing bindings or downstream statistics.', timeout: 30000 }, async t => {
  const { SharedSessionClient } = await import('../../../domain/data-platform/src/client/shared-session/client.js')
  const { sourceReadStats } = await import('../../../domain/data-platform/src/client/shared-session/file-export.js')
  const root = await mkdtemp(join(tmpdir(), 'legacy-unified-corpus-')); t.after(() => rm(root, { recursive: true, force: true }))
  const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444', sessionsRoot = join(root, 'sessions'), directory = join(sessionsRoot, shortSessionDirectory(sessionId)), file = join(directory, 'session.json')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const doc = { meta: { schema_version: 1, session_id: sessionId, title: 'original title', custom_title: 'frozen corpus', agent_profile: 'Code', model_provider: 'fixture-provider', model_id: 'fixture-model', app_version: '0.18.2', message_count: 3, primary_cwd: '/isolated/work', parent_session_id: 'original-parent' }, session_checkpoint_id: 'legacy-one', state: { turn_counter: 2, total_session_tokens: 321, messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: '中文😀 input' }], additional_properties: { _chrys_created_at: '2026-11-01T00:00:01.000Z' } }, { type: 'message', role: 'assistant', contents: [{ type: 'function_call', name: 'write_file', arguments: '{"path":"src/a.ts","content":"export const n=1"}' }] }], compressed_msgs: [{ messages: [{ type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'compressed history retained' }], additional_properties: { _chrys_created_at: '2026-10-31T23:59:59.000Z' } }] }], chrys_mutations: { turns: [{ turn_id: 2, mutations: [{ path: '/isolated/work/src/a.ts', operation: 'modify', source: 'write_file', tool_call_id: 'tool-1', after_hash: 'a'.repeat(64), timestamp: 100 }] }] } } }
  const save = async () => { const bytes = Buffer.from(JSON.stringify(doc)); await writeFile(file, bytes, { mode: 0o600 }); await utimes(file, new Date('2026-11-01T01:00:00.000Z'), new Date('2026-11-01T01:00:00.000Z')); return bytes }
  let enabled = true, accountCalls = 0
  const client = new SharedSessionClient(join(root, 'client'), () => enabled)
  const call = async (component: string, raw: unknown) => { if (component !== 'account-access' || (raw as { action: string }).action !== 'request-identity') throw new Error('Ordinary capture must not require Task, share or adapter discovery'); accountCalls++; return { contractVersion: 1, subject: 'legacy-owner', serviceBindingId: `sha256:${'a'.repeat(64)}` } }
  const input = { sessionsRoot, sessionId, generation: 3, consent: () => enabled }
  const capture = async () => { for (let n = 0; n < 5; n++) { const result = await client.captureReport(input, call); if (!('pending' in result)) { if (!('sourceSnapshot' in result)) throw new Error('Expected complete corpus capture'); return result } }; throw new Error('Capture did not finish') }
  const bytes = await save(), before = sourceReadStats(), first = await capture()
  checkpoint.deepEqual(first.index.meta, { title: 'frozen corpus', agentProfile: 'Code', modelProvider: 'fixture-provider', modelId: 'fixture-model', schemaVersion: 1, appVersion: '0.18.2', turnCount: 2, messageCount: 3, totalTokens: 321, createdAt: '2026-10-31T23:59:59.000Z', updatedAt: '2026-11-01T01:00:00.000Z', parentSessionId: 'original-parent', primaryCwdDigest: sha256Hex('/isolated/work').slice(0, 32), startedAtDerived: true })
  checkpoint.equal(first.index.contentHash, sha256Hex(bytes)); checkpoint.equal(first.index.generation, 3); checkpoint.equal(first.index.primaryCwd, '/isolated/work')
  checkpoint.equal(first.index.mutations.length, 1); checkpoint.equal(first.index.mutations[0]!.toolCallId, 'tool-1'); checkpoint.equal(first.index.mutations[0]!.path, '/isolated/work/src/a.ts')
  const raw: Uint8Array[] = []; for await (const part of first.raw()) raw.push(part)
  checkpoint.deepEqual(Buffer.concat(raw), bytes)
  checkpoint.equal('messages' in (first.parsed.state as Record<string, unknown>), false, 'Index projection must not retain full message strings')
  const retry = await capture(); checkpoint.equal(retry.sourceSnapshot.source.sourceRevision, first.sourceSnapshot.source.sourceRevision); checkpoint.equal(sourceReadStats().scans - before.scans, 1)
  await first.release(); await retry.release()
  doc.session_checkpoint_id = 'legacy-two'; doc.state.turn_counter = 3; doc.state.total_session_tokens = 444; doc.meta.message_count = 4
  await save(); await client.changed(sessionId)
  const next = await capture(); checkpoint.equal(next.index.meta.totalTokens, 444); checkpoint.equal(next.index.meta.messageCount, 4); checkpoint.equal(next.index.meta.turnCount, 3); checkpoint.equal(next.index.meta.createdAt, first.index.meta.createdAt); checkpoint.equal(next.sourceSnapshot.source.sourceRevision, 2); checkpoint.equal(sourceReadStats().scans - before.scans, 2); await next.release()
  enabled = false; const stopped = sourceReadStats(), calls = accountCalls
  checkpoint.ok('revoked' in await client.captureReport(input, call)); checkpoint.deepEqual(sourceReadStats(), stopped); checkpoint.equal(accountCalls, calls)
})

caseTest('local session scanning skips internal sessions/attribution metadata directory without hiding broken session directories', {
  category: 'unit',
  reason: 'Regression for chrys sessions/attribution mis-scan: reserved non-session metadata directories must be excluded from session directory listings and lazy indexing while genuinely broken or incomplete session directories still surface explicit failures.',
}, async () => {
  const { listSessionDirectories } = await import('@icode-teams/internal-data-tools/icode-session')
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-attribution-dir-'))
  try {
    const sessionsRoot = join(root, 'sessions')
    const validDir = join(sessionsRoot, 'aaaa11112222')
    const attributionDir = join(sessionsRoot, 'attribution')
    const locksDir = join(sessionsRoot, '.locks')
    const emptySessionDir = join(sessionsRoot, 'cccc55556666')
    const corruptSessionDir = join(sessionsRoot, 'dddd77778888')
    await mkdir(validDir, { recursive: true })
    await mkdir(attributionDir, { recursive: true })
    await mkdir(locksDir, { recursive: true })
    await mkdir(emptySessionDir, { recursive: true })
    await mkdir(corruptSessionDir, { recursive: true })

    await writeFile(join(attributionDir, 'state.json'), JSON.stringify({ version: 1 }))
    await writeFile(join(validDir, 'session.json'), JSON.stringify({
      meta: { session_id: 'aaaaaaaa-1111-2222-3333-444444444444', schema_version: 1, title: '正常会话', message_count: 1 },
      state: { turn_counter: 1, total_session_tokens: 42, messages: [] },
    }))
    await writeFile(join(corruptSessionDir, 'session.json'), '{broken-json')

    const listed = await listSessionDirectories(sessionsRoot)
    checkpoint.deepEqual(listed, ['aaaa11112222', 'cccc55556666', 'dddd77778888'], 'attribution 与 .locks 不得进入会话目录清单')

    const stamps = await stampSessionDirectories(sessionsRoot)
    checkpoint.deepEqual(stamps.map(item => item.directory), ['aaaa11112222', 'cccc55556666', 'dddd77778888'])

    const page = await listLocalSessions(sessionsRoot, { limit: 50 })
    checkpoint.equal(page.sessions.length, 1)
    checkpoint.equal(page.sessions[0]?.directory, 'aaaa11112222')
    checkpoint.deepEqual(
      page.failures.map(item => item.directory).sort(),
      ['cccc55556666', 'dddd77778888'],
      '缺失/损坏的真实会话目录仍须逐条报错，而 attribution 不应产生读取失败',
    )

    await rm(emptySessionDir, { recursive: true, force: true })
    await rm(corruptSessionDir, { recursive: true, force: true })
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { recursive: true })
    const index = new MutationIndex(dataDir)
    const coverage = await ensureIndexCoverage({ dataDir, sessionsRoot, index })
    checkpoint.equal(coverage.failed, 0, 'sessions/attribution 不得导致懒索引失败计数 > 0')
    checkpoint.equal(coverage.pending, 0)
    checkpoint.equal(coverage.indexed, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const sideQuestionSession = '52a7cfd4-ee24-41e7-9f4a-bba434bb8ab6'

async function sideQuestionCaptureFixture() {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-platform-side-questions-'))
  const sessionsRoot = join(root, 'sessions')
  const directory = join(sessionsRoot, shortSessionDirectory(sideQuestionSession))
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'session.json'), JSON.stringify({
    meta: { session_id: sideQuestionSession, schema_version: 1, app_version: '0.38.0', title: 'side questions', message_count: 2, turn_count: 1 },
    state: { turn_counter: 1, messages: [] },
  }))
  const warnings: Array<{ message: string; detail?: unknown }> = []
  const capture = new CapturePipeline({
    dataDir: join(root, 'data'),
    logger: { info() {}, warn(message, detail) { warnings.push({ message, detail }) }, error() {} },
  })
  await capture.initialize()
  const stateFile = () => join(root, 'data', 'state', 'side-questions', `${sha256Hex(sideQuestionSession).slice(0, 32)}.json`)
  return {
    root, sessionsRoot, directory, warnings, capture,
    writeBtw: async (items: unknown[]) => await writeFile(join(directory, 'btw.json'), JSON.stringify({ session_id: sideQuestionSession, items }, null, 2)),
    btwFile: () => join(directory, 'btw.json'),
    state: async () => {
      try {
        return JSON.parse(await readFile(stateFile(), 'utf8')) as {
          fileSha256?: string
          entries?: Record<string, unknown>
          rejected?: Record<string, string>
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    },
    async close() { await rm(root, { recursive: true, force: true }) },
  }
}

caseTest('an unreadable btw.json is marked so a btw-only scan falls back instead of retrying forever', {
  category: 'unit',
  reason: 'A corrupt top-level btw.json must not keep the session on the side-question-only path; the failure marker makes the next scan fall back to a full capture while a changed file is retried.',
}, async () => {
  const fixture = await sideQuestionCaptureFixture()
  try {
    await writeFile(fixture.btwFile(), JSON.stringify({ session_id: sideQuestionSession, items: 'not-an-array' }))
    const failed = await fixture.capture.captureSideQuestions(fixture.sessionsRoot, sideQuestionSession)
    checkpoint.equal(failed.units.length, 0)
    checkpoint.ok(failed.failure !== undefined, '损坏的 btw.json 必须显式失败')
    checkpoint.equal(await sideQuestionFileChanged(join(fixture.root, 'data'), sideQuestionSession, fixture.directory), false,
      '同一份失败文件不得继续走 side-question-only 快进')

    await fixture.writeBtw([{ created_at: '2026-12-07T09:00:00+08:00', question: '修复后的问题', answer: '修复后的回答' }])
    checkpoint.equal(await sideQuestionFileChanged(join(fixture.root, 'data'), sideQuestionSession, fixture.directory), true,
      '文件变化后必须重新尝试 side-question')
  } finally {
    await fixture.close()
  }
})

caseTest('btw-only capture reads the directory found by the scan after a session directory rename', {
  category: 'unit',
  reason: 'The on-disk directory name can differ from both names derived from the session ID.',
}, async () => {
  const fixture = await sideQuestionCaptureFixture()
  try {
    await fixture.writeBtw([{ created_at: '2026-12-07T09:00:00+08:00', question: '问题', answer: '回答' }])
    const directory = 'tombstone-renamed'
    await rename(fixture.directory, join(fixture.sessionsRoot, directory))
    const result = await fixture.capture.captureSideQuestions(fixture.sessionsRoot, sideQuestionSession, directory)
    checkpoint.equal(result.failure, undefined)
    checkpoint.deepEqual(result.units.map(unit => unit.kind), ['side_question'])
  } finally {
    await fixture.close()
  }
})

caseTest('/btw side questions upload incrementally and a late thread_id re-reports only the changed entry', {
  category: 'unit',
  reason: 'A real CapturePipeline reads btw.json twice and proves the file/entry hash watermark emits only new or changed side questions.',
}, async () => {
  const fixture = await sideQuestionCaptureFixture()
  try {
    const firstCreatedAt = '2026-12-07T09:00:00+08:00'
    const secondCreatedAt = '2026-12-07T09:05:00+08:00'
    const threadId = 'c'.repeat(32)
    await fixture.writeBtw([
      { created_at: firstCreatedAt, question: '为什么要拆分?', answer: '因为同步规律不同。', thread_id: null },
      { created_at: secondCreatedAt, question: '如何判重?', answer: '文件摘要加逐条摘要。', turn_number: 2, is_mid_turn: false, last_item_id: 'd'.repeat(32) },
    ])

    const first = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    const sideUnits = first.units.filter(unit => unit.kind === 'side_question')
    checkpoint.equal(sideUnits.length, 1, '两份 side question 应合成一个有界上报单元')
    checkpoint.equal(sideUnits[0]!.sessionId, sideQuestionSession)
    const firstPayload = JSON.parse(sideUnits[0]!.payload) as { schema: string; sessionId: string; items: Array<Record<string, unknown>> }
    checkpoint.equal(firstPayload.schema, 'side-question/1.0')
    checkpoint.equal(firstPayload.sessionId, sideQuestionSession)
    checkpoint.equal(firstPayload.items.length, 2)
    checkpoint.equal(firstPayload.items[0]!.threadId, undefined, '旧文件没有 thread_id 时不得填猜测值')
    checkpoint.equal(firstPayload.items[1]!.turnNumber, 2)
    checkpoint.equal(firstPayload.items[1]!.lastItemId, 'd'.repeat(32))

    await fixture.capture.confirmSideQuestions(sideUnits.map(unit => unit.idempotencyKey))
    const unchanged = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    checkpoint.equal(unchanged.units.filter(unit => unit.kind === 'side_question').length, 0, '文件字节摘要未变即不重复上报')

    const thirdCreatedAt = '2026-12-07T09:10:00+08:00'
    await fixture.writeBtw([
      { created_at: firstCreatedAt, question: '为什么要拆分?', answer: '因为同步规律不同。', thread_id: threadId },
      { created_at: secondCreatedAt, question: '如何判重?', answer: '文件摘要加逐条摘要。', turn_number: 2, is_mid_turn: false, last_item_id: 'd'.repeat(32) },
      { created_at: thirdCreatedAt, question: '新追问', answer: '同一卡片。', thread_id: threadId },
    ])
    const changed = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    const changedUnits = changed.units.filter(unit => unit.kind === 'side_question')
    checkpoint.equal(changedUnits.length, 1)
    const changedPayload = JSON.parse(changedUnits[0]!.payload) as { items: Array<{ entryKey: string; threadId?: string }> }
    checkpoint.deepEqual(
      changedPayload.items.map(item => item.entryKey).sort(),
      [sideQuestionBaseKey(firstCreatedAt, '为什么要拆分?'), sideQuestionBaseKey(thirdCreatedAt, '新追问')].sort(),
      '未变化的条目（含已上报的位置字段）不得重报',
    )
    checkpoint.equal(changedPayload.items.every(item => item.threadId === threadId), true)

    await fixture.capture.confirmSideQuestions(changedUnits.map(unit => unit.idempotencyKey))
    const settled = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    checkpoint.equal(settled.units.filter(unit => unit.kind === 'side_question').length, 0)
    checkpoint.equal(fixture.warnings.some(warning => warning.message === 'data.client.sideQuestions.invalid'), false)
  } finally {
    await fixture.close()
  }
})

caseTest('btw.json entries missing historical fields are logged and do not block valid side questions', {
  category: 'unit',
  reason: 'Legacy btw.json may omit thread_id or turn position; malformed entries must stay visible without dropping completed questions.',
}, async () => {
  const fixture = await sideQuestionCaptureFixture()
  try {
    await fixture.writeBtw([
      { created_at: '2026-12-07T09:00:00+08:00', question: '有效问题', answer: '有效回答' },
      { created_at: '2026-12-07T09:01:00+08:00', question: '缺答案' },
      { created_at: '2026-12-07T09:02:00+08:00', question: '线程标识损坏', answer: 'a', thread_id: 'not-a-thread' },
      { created_at: '2026-12-07T09:03:00+08:00', question: '位置不完整', answer: 'a', turn_number: 3 },
      { created_at: '2026-12-07T09:04:00+08:00', question: 'NUL 答案', answer: 'bad\u0000answer' },
    ])
    const first = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    const sideUnits = first.units.filter(unit => unit.kind === 'side_question')
    checkpoint.equal(sideUnits.length, 1)
    const payload = JSON.parse(sideUnits[0]!.payload) as { items: Array<{ question: string }> }
    checkpoint.deepEqual(payload.items.map(item => item.question), ['有效问题'])
    const invalid = fixture.warnings.find(warning => warning.message === 'data.client.sideQuestions.invalid')
    checkpoint.ok(invalid !== undefined, '结构不完整的条目必须留痕')
    checkpoint.equal((invalid!.detail as { invalid: number }).invalid, 4)
    await fixture.capture.confirmSideQuestions(sideUnits.map(unit => unit.idempotencyKey))
    const settled = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    checkpoint.equal(settled.units.filter(unit => unit.kind === 'side_question').length, 0)
  } finally {
    await fixture.close()
  }
})

caseTest('unreportable btw.json entries are recorded once and stop pinning the file watermark', {
  category: 'unit',
  reason: 'A real CapturePipeline proves a corrupt or oversize entry is logged once, never blocks the file watermark, and does not displace the session unit in the enqueue order.',
}, async () => {
  const fixture = await sideQuestionCaptureFixture()
  try {
    const firstCreatedAt = '2026-12-07T09:00:00+08:00'
    await fixture.writeBtw([
      { created_at: firstCreatedAt, question: '有效问题', answer: '有效回答' },
      { created_at: '2026-12-07T09:01:00+08:00', question: '缺答案' },
      { created_at: '2026-12-07T09:02:00+08:00', question: '超长回答', answer: '中'.repeat(200_000) },
    ])
    const first = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    const sideUnits = first.units.filter(unit => unit.kind === 'side_question')
    checkpoint.equal(sideUnits.length, 1)
    const payload = JSON.parse(sideUnits[0]!.payload) as { items: Array<{ question: string }> }
    checkpoint.deepEqual(payload.items.map(item => item.question), ['有效问题'], '只上报能形成事实的条目')
    const sessionIndex = first.units.findIndex(unit => unit.kind === 'session')
    checkpoint.ok(sessionIndex >= 0 && first.units.indexOf(sideUnits[0]!) > sessionIndex,
      '会话单元必须排在 side-question 单元之前：队列按数组顺序消费容量')
    const invalid = fixture.warnings.filter(warning => warning.message === 'data.client.sideQuestions.invalid')
    const oversize = fixture.warnings.filter(warning => warning.message === 'data.client.sideQuestions.oversize')
    checkpoint.equal(invalid.length, 1, '坏条目只在首次出现时留痕')
    checkpoint.equal((invalid[0]!.detail as { invalid: number }).invalid, 1)
    checkpoint.equal(oversize.length, 1)
    checkpoint.equal((oversize[0]!.detail as { entries: number }).entries, 1)

    await fixture.capture.confirmSideQuestions(sideUnits.map(unit => unit.idempotencyKey))
    const settledState = await fixture.state()
    checkpoint.equal(settledState?.fileSha256, sha256Hex(await readFile(fixture.btwFile())), '坏条目不得钉住文件水位')
    checkpoint.equal(Object.keys(settledState?.entries ?? {}).length, 1, '只有可交付条目进入逐条水位')
    checkpoint.deepEqual(Object.values(settledState?.rejected ?? {}).sort(), ['missing-or-oversize', 'oversize'])

    fixture.warnings.length = 0
    await fixture.writeBtw([
      { created_at: firstCreatedAt, question: '有效问题', answer: '有效回答' },
      { created_at: '2026-12-07T09:01:00+08:00', question: '缺答案' },
      { created_at: '2026-12-07T09:02:00+08:00', question: '超长回答', answer: '中'.repeat(200_000) },
      { created_at: '2026-12-07T09:05:00+08:00', question: '新问题', answer: '新回答' },
    ])
    const next = await fixture.capture.captureSessionsByIds(fixture.sessionsRoot, [sideQuestionSession])
    const nextUnits = next.units.filter(unit => unit.kind === 'side_question')
    checkpoint.equal(nextUnits.length, 1)
    const nextPayload = JSON.parse(nextUnits[0]!.payload) as { items: Array<{ question: string }> }
    checkpoint.deepEqual(nextPayload.items.map(item => item.question), ['新问题'])
    checkpoint.equal(fixture.warnings.some(warning => warning.message.startsWith('data.client.sideQuestions.')), false,
      '已记过的坏条目不得每轮重复告警')
    await fixture.capture.confirmSideQuestions(nextUnits.map(unit => unit.idempotencyKey))
    const advanced = await fixture.state()
    checkpoint.equal(advanced?.fileSha256, sha256Hex(await readFile(fixture.btwFile())))
    checkpoint.equal(Object.keys(advanced?.rejected ?? {}).length, 2)
  } finally {
    await fixture.close()
  }
})

caseTest('Git AI mode is an exclusive attribution source and its iCode handler stays small and deterministic', {
  category: 'unit', reason: 'Validates the persisted attribution mode, the server-delivered per-platform install script selection (including explicit unavailability), honest detection of a missing executable, and the generated Git AI checkpoint handler contract without starting the runtime.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-git-ai-'))
  const previous = { bin: process.env.ICODE_GIT_AI_BIN }
  try {
    checkpoint.deepEqual(checkedAttributionCommand({ action: 'config.set', attributionMode: 'git-ai' }), { action: 'config.set', attributionMode: 'git-ai' })
    checkpoint.throws(() => checkedAttributionCommand({ action: 'config.set', attributionMode: 'native' }), /attributionMode/)
    checkpoint.deepEqual(checkedAttributionCommand({ action: 'gitAi.inspect' }), { action: 'gitAi.inspect' })

    const logger = { info() {}, warn() {}, error() {} }
    const dataDir = join(root, 'data')
    const store = new AttributionLocalStore({ dataDir, logger })
    await store.initialize()
    checkpoint.equal(store.config().attributionMode, 'teams', '旧落盘缺键按 Teams 原生归因读取')
    const configured = await store.setConfig({ attributionMode: 'git-ai' })
    checkpoint.equal(configured.attributionMode, 'git-ai')
    const reopened = new AttributionLocalStore({ dataDir, logger })
    await reopened.initialize()
    checkpoint.equal(reopened.config().attributionMode, 'git-ai', '归因来源必须跨实例持久化')

    const externalDarwin = resolveServerGitAiInstallerConfig('darwin', {})
    checkpoint.equal(externalDarwin.profile, 'external')
    checkpoint.equal(externalDarwin.available, true)
    checkpoint.equal(externalDarwin.scriptUrl, 'https://usegitai.com/install.sh')
    const externalLinux = resolveServerGitAiInstallerConfig('linux', {})
    checkpoint.equal(externalLinux.available, true)
    checkpoint.equal(externalLinux.scriptUrl, 'https://usegitai.com/install.sh')
    checkpoint.equal(resolveServerGitAiInstallerConfig('win32', {}).scriptUrl, 'https://usegitai.com/install.ps1')

    const missingInternal = resolveServerGitAiInstallerConfig('linux', { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE: 'internal' })
    checkpoint.equal(missingInternal.available, false, '内网安装脚本未配置时不得假装可安装')
    checkpoint.match(missingInternal.detail ?? '', /ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX/)
    const internal = resolveServerGitAiInstallerConfig('win32', {
      ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE: 'internal',
      ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_WIN32: 'https://mirror.example.test/git-ai/install.ps1',
    })
    checkpoint.equal(internal.available, true)
    checkpoint.equal(internal.scriptUrl, 'https://mirror.example.test/git-ai/install.ps1')
    checkpoint.equal(resolveServerGitAiInstallerConfig('darwin', {
      ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE: 'internal',
      ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX: 'https://mirror.example.test/git-ai/install-linux.sh',
    }).available, false, '一个操作系统的脚本不得顶替另一个操作系统')
    checkpoint.equal(resolveServerGitAiInstallerConfig('linux', { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE: 'bogus' }).available, false, '未知安装方式必须显式不可用')
    checkpoint.equal(resolveServerGitAiInstallerConfig('linux', {
      ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX: 'http://mirror.example.test/install.sh',
    }).available, false, '非回环 HTTP 必须显式拒绝')
    checkpoint.equal(checkedGitAiInstallerPlatform('darwin'), 'darwin')
    checkpoint.equal(checkedGitAiInstallerPlatform('linux'), 'linux')
    checkpoint.throws(() => checkedGitAiInstallerPlatform('posix'), /platform/, 'POSIX 不是具体操作系统，不能作为请求平台')
    checkpoint.throws(() => checkedGitAiInstallerPlatform('freebsd'), /platform/)
    checkpoint.equal(platformOf('win32'), 'win32')
    checkpoint.equal(platformOf('darwin'), 'darwin')
    checkpoint.equal(platformOf('linux'), 'linux')
    checkpoint.equal(platformOf('freebsd'), undefined, '不支持的操作系统不得归入 POSIX')

    checkpoint.deepEqual(gitAiPlatformLayout('linux'), { executableName: 'git-ai', shimName: 'git' })
    checkpoint.deepEqual(gitAiPlatformLayout('darwin'), { executableName: 'git-ai', shimName: 'git' })
    checkpoint.deepEqual(gitAiPlatformLayout('win32'), { executableName: 'git-ai.exe', shimName: 'git.exe' })

    const clientPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const serverCall = (response: unknown) => async (pluginId: string, input: unknown) => {
      checkpoint.equal(pluginId, 'account-access')
      checkpoint.deepEqual(input, {
        action: 'invoke', componentId: 'code-attribution-server',
        input: { action: 'gitAi.installer', platform: clientPlatform },
        timeoutMs: 10_000,
      })
      return response
    }
    const fromServer = await readGitAiInstallConfig(serverCall({
      outcome: 'ok', profile: 'internal', available: true, scriptUrl: 'https://mirror.example.test/git-ai/install.sh',
    }))
    checkpoint.equal(fromServer.available, true)
    checkpoint.equal(fromServer.scriptUrl, 'https://mirror.example.test/git-ai/install.sh')
    const rejected = await readGitAiInstallConfig(serverCall({
      outcome: 'ok', profile: 'external', available: true, scriptUrl: 'http://public.example.test/install.sh',
    }))
    checkpoint.equal(rejected.available, false, '客户端仍复核服务端下发的 URL 形状')
    const malformed = await readGitAiInstallConfig(serverCall({ outcome: 'ok', profile: 'weird', available: true }))
    checkpoint.equal(malformed.available, false)
    checkpoint.match(malformed.detail ?? '', /安装方式非法/)
    const noUrl = await readGitAiInstallConfig(serverCall({ outcome: 'ok', profile: 'internal', available: true }))
    checkpoint.equal(noUrl.available, false)
    checkpoint.match(noUrl.detail ?? '', /未提供 Git AI 安装脚本地址/)
    const offline = await readGitAiInstallConfig(async () => { throw new Error('server unavailable') })
    checkpoint.equal(offline.available, false)
    checkpoint.match(offline.detail ?? '', /server unavailable/)
    const unavailable = await installGitAi({ profile: 'internal', available: false, detail: '内网脚本未配置' })
    checkpoint.equal(unavailable.ok, false)
    checkpoint.match(unavailable.detail ?? '', /未配置/)

    process.env.ICODE_GIT_AI_BIN = join(root, 'missing-git-ai')
    const missing = await detectGitAi()
    checkpoint.equal(missing.found, undefined)
    checkpoint.match(missing.detail ?? '', /missing-git-ai/)

    const handler = await writeGitAiHookHandler(dataDir)
    const source = await readFile(handler, 'utf8')
    execFileSync(process.execPath, ['--check', handler], { stdio: 'pipe' })
    checkpoint.match(source, /checkpoint', 'agent-v1', '--hook-input', 'stdin'/)
    checkpoint.match(source, /post_shell_command/)
    checkpoint.match(source, /pre_shell_command/)
    checkpoint.match(source, /filesystem\.write/)
    checkpoint.match(source, /type: 'human'[\s\S]*will_edit_filepaths/, '文件编辑前必须发 human 基线')
    checkpoint.match(source, /result\.error === true/, '抛异常的工具调用不得发检查点')
    checkpoint.match(source, /workdirOf\(args, repo\)/, 'shell 的 workdir 必须参与 repo_working_dir 选择')
    checkpoint.deepEqual(GIT_AI_HOOKS.map(hook => hook.event), ['before_tool_call', 'after_tool_call', 'before_tool_call', 'after_tool_call'])
    checkpoint.deepEqual(posixInstallerCommands('/tmp/install.sh')[0], { command: 'bash', args: ['/tmp/install.sh'] }, 'POSIX 安装脚本必须优先用 bash')

    const uninstallHome = join(root, 'uninstall-home')
    const uninstallBin = join(uninstallHome, '.git-ai', 'bin')
    const executable = join(uninstallBin, process.platform === 'win32' ? 'git-ai.exe' : 'git-ai')
    await mkdir(uninstallBin, { recursive: true })
    await writeFile(executable, 'test executable')
    const localBin = join(uninstallHome, '.local', 'bin')
    await mkdir(localBin, { recursive: true })
    const localLink = join(localBin, process.platform === 'win32' ? 'git-ai.exe' : 'git-ai')
    if (process.platform !== 'win32') await symlink(executable, localLink)
    const uninstallCalls: string[][] = []
    const uninstalled = await uninstallGitAi(executable, uninstallHome, async (_binary, args) => {
      uninstallCalls.push(args)
      return args[1] === 'status' ? JSON.stringify({ daemon_running: true }) : ''
    })
    const fileExists = async (path: string): Promise<boolean> => {
      try { await lstat(path); return true }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }
    checkpoint.equal(uninstalled.removed, true)
    checkpoint.deepEqual(uninstallCalls.map(args => args.slice(0, 2)), [['uninstall-hooks', '--dry-run=false'], ['daemon', 'status'], ['daemon', 'shutdown']])
    checkpoint.equal(await fileExists(executable), false)
    if (process.platform !== 'win32') checkpoint.equal(await fileExists(localLink), false, 'only the installer-created link to this binary is removed')

    if (process.platform === 'win32') {
      const posixHome = join(root, 'posix-uninstall-home')
      const posixBin = join(posixHome, '.git-ai', 'bin')
      await mkdir(posixBin, { recursive: true })
      const posixExecutable = join(posixBin, 'git-ai')
      const windowsCopy = join(posixBin, 'git-ai.exe')
      await writeFile(posixExecutable, 'posix executable')
      await writeFile(windowsCopy, 'windows executable')
      const posixUninstall = await uninstallGitAi(posixExecutable, posixHome, async (_binary, args) =>
        args[1] === 'status' ? JSON.stringify({ daemon_running: false }) : '', 'linux')
      checkpoint.equal(posixUninstall.removed, true)
      checkpoint.equal(await fileExists(posixExecutable), false)
      checkpoint.equal(await fileExists(windowsCopy), true, 'POSIX 卸载不得删除 Windows 命名的副本')
    }

    const failedExecutable = join(uninstallBin, process.platform === 'win32' ? 'git-ai.exe' : 'git-ai')
    await writeFile(failedExecutable, 'test executable')
    const failedUninstall = await uninstallGitAi(failedExecutable, uninstallHome, async () => {
      throw new Error('Failed to remove hooks for a managed Agent')
    })
    checkpoint.equal(failedUninstall.removed, false)
    checkpoint.equal(await fileExists(failedExecutable), true, 'do not remove the executable when its Agent Hook cleanup fails')
  } finally {
    if (previous.bin === undefined) delete process.env.ICODE_GIT_AI_BIN; else process.env.ICODE_GIT_AI_BIN = previous.bin
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('executable unlink retries exactly the win32 in-use window and never hides a persistent or foreign failure', {
  category: 'unit',
  reason: 'Windows rejects deleting a running or exiting process image with EPERM/EBUSY; the retry may only bridge that exact win32 error inside its budget, and must surface persistent occupation, EACCES, ENOENT and non-Windows EPERM on the first attempt so an unremoved executable is never reported as uninstalled.',
}, async () => {
  const errno = (code: string) => Object.assign(new Error(`${code}: fixture`), { code })
  const attempts: string[] = []
  await unlinkWithTransientLockRetry('C:/fixture/git-ai.exe', {
    platform: 'win32', timeoutMs: 500, delayMs: 10,
    remove: async () => {
      attempts.push('attempt')
      if (attempts.length < 3) throw errno(attempts.length === 1 ? 'EPERM' : 'EBUSY')
    },
  })
  checkpoint.equal(attempts.length, 3, 'win32 上 EPERM/EBUSY 必须重试到文件真正释放')

  const persistent: string[] = []
  await checkpoint.rejects(
    unlinkWithTransientLockRetry('C:/fixture/git-ai.exe', {
      platform: 'win32', timeoutMs: 60, delayMs: 10,
      remove: async () => { persistent.push('attempt'); throw errno('EPERM') },
    }),
    (error: NodeJS.ErrnoException) => error.code === 'EPERM',
  )
  checkpoint.ok(persistent.length >= 2, `持续占用必须走完预算后原样失败，实际尝试 ${persistent.length} 次`)

  for (const [label, platform, code] of [['非 Windows EPERM', 'linux', 'EPERM'], ['win32 权限拒绝', 'win32', 'EACCES'], ['win32 文件已不存在', 'win32', 'ENOENT']] as const) {
    const single: string[] = []
    await checkpoint.rejects(
      unlinkWithTransientLockRetry('C:/fixture/git-ai.exe', {
        platform, timeoutMs: 500, delayMs: 10,
        remove: async () => { single.push('attempt'); throw errno(code) },
      }),
      (error: NodeJS.ErrnoException) => error.code === code,
    )
    checkpoint.equal(single.length, 1, `${label} 不得被当成可重试的占用`)
  }
})

if (process.platform === 'win32') caseTest('uninstalling Git AI removes git-ai.exe once the background service releases it', {
  category: 'unit',
  reason: 'A native Windows handle without delete sharing holds git-ai.exe the way the still-exiting Git AI background service does after `git-ai daemon shutdown` returns; the uninstall must wait out that short occupation and finish, instead of surfacing the EPERM unlink failure observed in the field.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-uninstall-lock-'))
  const home = join(root, 'home')
  const bin = join(home, '.git-ai', 'bin')
  const executable = join(bin, 'git-ai.exe')
  const release = join(root, 'release-holder')
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  let holder: ReturnType<typeof spawn> | undefined
  try {
    await mkdir(bin, { recursive: true })
    await writeFile(executable, 'test executable')
    const script = `$ErrorActionPreference='Stop';$stream=[IO.File]::Open(${literal(executable)},[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);try{[Console]::Out.WriteLine('locked');while(![IO.File]::Exists(${literal(release)})){Start-Sleep -Milliseconds 10}}finally{$stream.Dispose()}`
    holder = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = new Promise<number | null>(resolve => holder!.once('exit', code => resolve(code)))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('原生占用进程未在 10 秒内报告锁已生效')), 10_000)
      timer.unref()
      holder!.stdout!.once('data', chunk => {
        clearTimeout(timer)
        String(chunk).includes('locked') ? resolve() : reject(new Error('原生占用进程未报告锁已生效：' + String(chunk)))
      })
      holder!.once('error', error => { clearTimeout(timer); reject(error) })
    })

    let released = false
    const uninstalled = await uninstallGitAi(executable, home, async (_binary, args) => args[1] === 'status' ? JSON.stringify({ daemon_running: true }) : '', 'win32', async (path, options) => {
      await unlinkWithTransientLockRetry(path, {
        ...options,
        timeoutMs: 10_000,
        delayMs: 20,
        remove: async candidate => {
          try {
            await unlink(candidate)
          } catch (error) {
            if (!released) {
              released = true
              await writeFile(release, 'release')
            }
            throw error
          }
        },
      })
    })
    checkpoint.equal(released, true, '卸载必须先撞上原生占用再释放映像')
    checkpoint.equal(uninstalled.removed, true, uninstalled.detail)
    const exists = await lstat(executable).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error })
    checkpoint.equal(exists, false, '卸载成功必须真的删掉可执行文件')
    checkpoint.equal(await exited, 0, '原生占用进程必须正常退出')
  } finally {
    await writeFile(release, 'release').catch(() => {})
    holder?.kill()
    await rm(root, { recursive: true, force: true })
  }
})
