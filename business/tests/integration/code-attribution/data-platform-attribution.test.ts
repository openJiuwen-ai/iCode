// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { analyticsPg } from '../../../../engineering/testing/analytics-pg.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { analyticsDatabases } from '../../support/data-platform/analytics-fixture.js'
import { sqliteFixtureUrl } from '../../support/data-platform/sqlite-url.js'
import { portableFixture } from '../../support/portable-database.js'
import {
  ATTRIBUTION_REASONS, DEFAULT_THRESHOLDS, checkThresholdOverride, commitRevision, decideCommitAttribution, evidenceDigestOf,
  localRevision, notMergedRevision, normalizeRanges, pageBlocks, pageDiff, segmentLine, solveFromCalibration, thresholdSetIdFor,
  type DecisionInput, type SimilarityThresholds,
} from '../../../../business/domain/code-attribution/src/service/attribution.js'
import { normalizeRemote, ScmError } from '../../../../framework/shared/scm/contract.js'
import { ScmClient } from '../../../../framework/shared/scm/scm-client.js'
import { diffFileFromParsed, parseScmTime, parseUnifiedDiff } from '../../../../framework/shared/scm/pure.js'
import { parsePullRequestUrl, ScmRegistry } from '../../../../business/domain/code-attribution/src/service/scm-registry.js'
import { buildDiffPayload } from '../../../../business/domain/code-attribution/src/service/attribution-diff.js'
import { discoverAndJudgeMergedPullRequests, loadDiffForRead, runAttributionFor, runCommitAttribution, type AttributionDeps, type ObjectBodyIo } from '../../../../business/domain/code-attribution/src/service/attribution-run.js'
import { SCAN_LEASE_COMPONENT, runAttributionScanTick, scheduleAttributionScanner, type AttributionScanDeps, type ScanObservation, type ScanOperation } from '../../../../business/domain/code-attribution/src/service/attribution-scan.js'
import { checkedAdoptionPut } from '../../../../business/domain/code-attribution/src/service/ingest.js'
import { createPeerSessionLookup } from '../../../domain/code-attribution/src/service/peer-sessions.js'
import { CodeAttributionStore } from '../../../../business/domain/code-attribution/src/service/sql.js'
import { codeAttributionTables } from '../../../../business/domain/code-attribution/src/service/schema.js'
import { initializeCodeAttributionSchema } from '../../../../business/domain/code-attribution/src/service/schema-init.js'
import { attributionSql } from '../../../../business/domain/code-attribution/src/service/sql-client.js'
import codeAttributionServer from '../../../../business/domain/code-attribution/src/service/index.js'
import { AttributionClient } from '../../../../business/domain/code-attribution/src/client/attribution.js'
import { EvidenceUploader } from '../../../../business/domain/code-attribution/src/client/evidence-uploader.js'
import { InboxWriter } from '@icode-teams/internal-data-tools/journal'
import {
  buildBlocks, matchBlock, mergeAdjacent, mrBlocksFromLines, normalizeLines, requireCalibrated, screen,
  type AssociationDraft, type CalibratedPolicy, type CandidateSession,
} from '../../../../business/domain/code-attribution/src/client/local-similarity.js'
import { LocalStore } from '../../../../business/domain/code-attribution/src/client/store.js'
import { Transport } from '../../../../business/domain/code-attribution/src/client/transport.js'
import type { BusinessPrincipal, ServerPluginConfig } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'

const POLICY: CalibratedPolicy = {
  state: 'calibrated', thresholdSetId: 'test-threshold-set', algorithmVersion: 1,
  minMrGrams: 5, minSharedGrams: 4, coverageAccept: 0.6, coverageAcceptPostImage: 0.75,
  coverageWeak: 0.3, uniqueMargin: 0.15, maxCandidateSessions: 200, windowDays: 180,
}

const source = (count: number): string =>
  Array.from({ length: count }, (_, index) => `export const value${index} = ${index} + compute(${index})`).join('\n')

const decisionInput = (overrides: Partial<DecisionInput> = {}): DecisionInput => ({
  headSha: 'head-sha',
  commits: [{ sha: 'head-sha', ordinal: 0 }],
  files: [{ path: 'src/a.ts', changeKind: 'modify', additions: 4, deletions: 0, addedRanges: [[1, 4]], headBlobSha: null, binary: false, tooLarge: false, collapsed: false }],
  claims: [],
  observations: [],
  headBlobShas: new Map(),
  diffComplete: true,
  diffReasons: [],
  scaleReasons: [],
  ...overrides,
})

const file = diffFileFromParsed(parseUnifiedDiff([
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  '+const c = 4',
  ' const d = 5',
  '',
].join('\n'))[0]!, null)
const payload = buildDiffPayload([file])

caseTest('代码归因：本地相似度（01 §6.14.3）· 归一化只做空白处理：去行尾 \\r、折叠空白、丢弃 <4 字符的行', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const lines = normalizeLines('  const a = 1\r\n\r\n\t\r\nxx\r\nconst   b\t=\t2')
  checkpoint.deepEqual(lines.map(line => line.blank), [false, true, true, true, false])
  checkpoint.equal(lines[0]!.text, 'const a = 1')
  checkpoint.equal(lines[4]!.text, 'const b = 2')
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 切块按 ≤60 有效行并丢弃 <5 有效行的尾块', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(buildBlocks(source(4)).length, 0, '尾块不足 5 有效行必须丢弃')
  checkpoint.equal(buildBlocks(source(5)).length, 1)
  const long = buildBlocks(source(130))
  checkpoint.equal(long.length, 3, '130 有效行应切成 60 + 60 + 10')
  checkpoint.deepEqual(long.map(block => block.effectiveLines), [60, 60, 10])
  const withGap = buildBlocks(`${source(6)}\n\ntrailing marker line here`)
  checkpoint.equal(withGap.length, 1)
  checkpoint.equal(withGap[0]!.effectiveLines, 7)
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 逐行下发的新增行按路径与连续性重组为块，只把行号连续的行当作一段', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const lines = Array.from({ length: 12 }, (_, index) => ({ path: 'src/a.ts', newLine: index + 1, text: `line ${index}` }))
  const blocks = mrBlocksFromLines(lines)
  checkpoint.equal(blocks.length, 1)
  checkpoint.equal(blocks[0]!.lineStart, 1)
  checkpoint.equal(blocks[0]!.lineEnd, 12)
  checkpoint.equal(blocks[0]!.grams.size, 10, '12 行按 k=3 应得到 10 个 gram')

  const gapped = mrBlocksFromLines([
    ...lines.slice(0, 5),
    { path: 'src/a.ts', newLine: 40, text: 'line 40' },
    { path: 'src/a.ts', newLine: 41, text: 'line 41' },
  ])
  checkpoint.equal(gapped.length, 1, '不足 5 有效行的尾块被丢弃，只剩第一段')
  checkpoint.equal(gapped[0]!.lineEnd, 5)
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 内容等同即 accepted（coverage=1）；无关内容既不 accepted 也不 weak', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const text = source(12)
  const block = mrBlocksFromLines(text.split('\n').map((line, index) => ({ path: 'src/a.ts', newLine: index + 1, text: line })))[0]!
  const accepted = matchBlock({ mrBlock: block, sessionText: text, policy: POLICY, scope: 'changed_lines' })
  checkpoint.equal(accepted.band, 'accepted')
  checkpoint.equal(accepted.coverage, 1)
  checkpoint.equal(accepted.sharedGrams, block.grams.size)

  const unrelated = matchBlock({ mrBlock: block, sessionText: source(12).replaceAll('export const value', 'const other_name_'), policy: POLICY, scope: 'changed_lines' })
  checkpoint.equal(unrelated.band, 'rejected')
  checkpoint.equal(unrelated.coverage, 0)
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 低于 minMrGrams 的块记 tooShort（不产生声明，也不当成 rejected）', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const block = mrBlocksFromLines([{ path: 'src/a.ts', newLine: 1, text: 'x' }])[0]
  checkpoint.equal(block, undefined, '单行不足以构成块')
  const shortBlock = { path: 'src/a.ts', lineStart: 1, lineEnd: 6, grams: new Set(['a', 'b']), text: 'a\nb' }
  checkpoint.equal(matchBlock({ mrBlock: shortBlock, sessionText: source(12), policy: POLICY, scope: 'changed_lines' }).band, 'tooShort')
})

caseTest('代码归因：本地相似度（01 §6.14.3）· post_image 范围使用更高的接受线', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const text = source(12)
  const block = mrBlocksFromLines(text.split('\n').map((line, index) => ({ path: 'src/a.ts', newLine: index + 1, text: line })))[0]!
  const partial = text.split('\n').slice(0, 9).join('\n')
  const changed = matchBlock({ mrBlock: block, sessionText: partial, policy: POLICY, scope: 'changed_lines' })
  const postImage = matchBlock({ mrBlock: block, sessionText: partial, policy: POLICY, scope: 'post_image' })
  checkpoint.equal(changed.coverage, 0.7)
  checkpoint.equal(changed.band, 'accepted')
  checkpoint.equal(postImage.band, 'weak', 'post_image 的接受线更高，同一覆盖率只到 weak')
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 两级筛选先按仓库排除，再按内容判定；没有强相关会话时结果为空（取消归因）', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, async () => {
  const text = source(12)
  const blocks = mrBlocksFromLines(text.split('\n').map((line, index) => ({ path: 'src/a.ts', newLine: index + 1, text: line })))
  const session = (id: string, identity: string, content: string): CandidateSession => ({
    sessionId: id, repositoryIdentities: [identity], contentPath: `/${id}`, path: 'src/a.ts', hasBeforeHash: true,
  })
  const result = await screen({
    blocks,
    sessions: [session('mine', 'repo-a', text), session('other-repo', 'repo-b', text)],
    candidateLocalIdentities: ['repo-a'],
    policy: POLICY,
    readContent: async path => (path === '/mine' ? text : text),
  })
  checkpoint.equal(result.candidates, 1, '一级筛选必须排除仓库不匹配的会话')
  checkpoint.equal(result.associations.length, 1)
  checkpoint.equal(result.associations[0]!.sessionId, 'mine')
  checkpoint.deepEqual(result.associations[0]!.mrRanges, [[1, 12]])
  checkpoint.equal(result.associations[0]!.mrLines, 12)

  const none = await screen({
    blocks, sessions: [session('mine', 'repo-a', source(12).replaceAll('compute', 'render'))],
    candidateLocalIdentities: ['repo-a'], policy: POLICY, readContent: async () => (source(12).replaceAll('compute', 'render')),
  })
  checkpoint.equal(none.associations.length, 0, '没有达到接受线的会话 → 取消归因（不上报）')

  const missing = await screen({
    blocks, sessions: [session('mine', 'repo-a', text)], candidateLocalIdentities: ['repo-a'], policy: POLICY,
    readContent: async () => { throw new Error('ENOENT') },
  })
  checkpoint.equal(missing.associations.length, 0)
  checkpoint.equal(missing.failures.length, 1, '读不到内容必须显式记为失败，不当作空内容')
})

caseTest('代码归因：本地相似度（01 §6.14.3）· 相邻块合并成区间；未标定的策略不得用于产出声明', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const base: AssociationDraft = {
    sessionId: 's', path: 'src/a.ts', mrRanges: [[1, 3]], mrLines: 3,
    sessionBlock: { path: 'src/a.ts', lineStart: 1, lineEnd: 3, scope: 'changed_lines' },
    coverage: 1, sharedGrams: 1, mrGrams: 1, sessionGrams: 1, band: 'accepted',
  }
  const merged = mergeAdjacent([base, { ...base, mrRanges: [[4, 6]], mrLines: 3 }])
  checkpoint.equal(merged.length, 1)
  checkpoint.deepEqual(merged[0]!.mrRanges, [[1, 6]])
  checkpoint.equal(merged[0]!.mrLines, 6)

  checkpoint.throws(() => requireCalibrated({ state: 'uncalibrated', algorithmVersion: 1 }), /similarity_uncalibrated/)
  checkpoint.throws(() => requireCalibrated({ state: 'calibrated', algorithmVersion: 1 }), /缺少/)
})

caseTest('代码归因：commit 判定（02 §5.6-②）· head 提交的采纳证据按行落到 head 坐标系；全覆盖即 caused', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: 't1', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(decision.verdict, 'caused')
  checkpoint.equal(decision.attributedAddedLines, 4)
  checkpoint.equal(decision.findings.length, 1)
  checkpoint.equal(decision.findings[0]!.alignment, 'head_commit')
  checkpoint.equal(decision.findings[0]!.evidenceLevel, 'line_exact')
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 只覆盖部分分母即 partially_caused；声明必须裁到 MR 新增行区间内', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const partial = decideCommitAttribution(decisionInput({
    files: [{ path: 'src/a.ts', changeKind: 'modify', additions: 6, deletions: 0, addedRanges: [[1, 6]], headBlobSha: null, binary: false, tooLarge: false, collapsed: false }],
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'line_partial', evidenceQuality: 'derived', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(partial.verdict, 'partially_caused')
  checkpoint.equal(partial.attributedAddedLines, 4)
  checkpoint.deepEqual(partial.findings[0]!.ranges, [[1, 4]])

  const clipped = decideCommitAttribution(decisionInput({
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 9, diffAddedLines: 9,
      adoptedRanges: [[1, 9]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.deepEqual(clipped.findings[0]!.ranges, [[1, 4]], '声明必须裁到该文件在 MR 里的新增行区间')
  checkpoint.equal(clipped.verdict, 'caused')
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 无声明且每个提交都被观察、比对完成 → not_caused（阴性证据成立）', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({
    observations: [{ commitSha: 'head-sha', observationOutcome: 'no_match' }],
  }))
  checkpoint.equal(decision.verdict, 'not_caused')
  checkpoint.equal(decision.coverageState, 'complete')
  checkpoint.deepEqual(decision.reasons, [])
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 提交"既未被声明也未被观察"→ undetermined + commit_unobserved；被声明的提交不要求观察', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const unobserved = decideCommitAttribution(decisionInput())
  checkpoint.equal(unobserved.verdict, 'undetermined')
  checkpoint.ok(unobserved.reasons.includes('commit_unobserved'))

  const claimed = decideCommitAttribution(decisionInput({
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(claimed.verdict, 'caused')
  checkpoint.equal(claimed.coverageState, 'complete')

  const capped = decideCommitAttribution(decisionInput({
    commits: [{ sha: 'older', ordinal: 0 }, { sha: 'head-sha', ordinal: 1 }],
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(capped.verdict, 'partially_caused')
  checkpoint.ok(capped.reasons.includes('commit_unobserved'))
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 观察结果为 deferred（索引未穷尽）读作未观察，不构成阴性证据', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({
    observations: [{ commitSha: 'head-sha', observationOutcome: 'deferred' }],
  }))
  checkpoint.equal(decision.verdict, 'undetermined')
  checkpoint.equal(decision.coverageState, 'partial')
  checkpoint.ok(decision.reasons.includes('commit_unobserved'), 'deferred 只能读作未观察（重设计 10 §3.5：索引未穷尽时阴性结论只写 deferred）')
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 坐标无法对齐（非 head 提交且 head blob 摘要不符）只给 file_only 声明', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({
    commits: [{ sha: 'older', ordinal: 0 }, { sha: 'head-sha', ordinal: 1 }],
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'older', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob',
    }],
    headBlobShas: new Map([['src/a.ts', 'different-blob']]),
  }))
  checkpoint.equal(decision.findings.length, 1)
  checkpoint.equal(decision.findings[0]!.evidenceLevel, 'file_only')
  checkpoint.equal(decision.findings[0]!.lineCount, 0)
  checkpoint.ok(decision.reasons.includes('coordinates_unavailable'))
})

caseTest('代码归因：commit 判定（02 §5.6-②）· head blob 摘要一致即可把非 head 提交对齐到 head 行号（A3）', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({
    commits: [{ sha: 'older', ordinal: 0 }, { sha: 'head-sha', ordinal: 1 }],
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'older', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob',
    }],
    observations: [{ commitSha: 'head-sha', observationOutcome: 'no_match' }],
    headBlobShas: new Map([['src/a.ts', 'staged-blob']]),
  }))
  checkpoint.equal(decision.findings[0]!.alignment, 'content_identity')
  checkpoint.equal(decision.findings[0]!.evidenceLevel, 'line_exact')
  checkpoint.equal(decision.verdict, 'caused')
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 分母不完整时不给 caused；区间与计数矛盾时丢弃该文件的行级声明', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const partial = decideCommitAttribution(decisionInput({
    diffComplete: false,
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(partial.lineCompleteness, 'partial')
  checkpoint.equal(partial.verdict, 'partially_caused')
  checkpoint.ok(partial.reasons.includes('scm_diff_unavailable'))

  const inconsistent = decideCommitAttribution(decisionInput({
    claims: [{
      path: 'src/a.ts', sessionId: 's1', turnId: '', commitSha: 'head-sha', operation: 'modify',
      matchKind: 'file_exact', evidenceQuality: 'exact', adoptedLines: 1, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'blob',
    }],
  }))
  checkpoint.equal(inconsistent.findings.length, 0, '声明行数超过采纳行数时必须丢弃该行级声明')
  checkpoint.ok(inconsistent.reasons.includes('inconsistent_line_count'))
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 超限即 scale_exceeded 并保持 undetermined，不落半份结论', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const decision = decideCommitAttribution(decisionInput({ scaleReasons: ['scale_exceeded'] }))
  checkpoint.equal(decision.verdict, 'undetermined')
  checkpoint.ok(decision.reasons.includes('scale_exceeded'))
})

caseTest('代码归因：commit 判定（02 §5.6-②）· 区间合并与计数口径；commit revision 覆盖判定输入', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.deepEqual(normalizeRanges([[5, 6], [1, 2], [3, 4]]), [[1, 6]])
  checkpoint.deepEqual(normalizeRanges([[1, 2], [4, 5]]), [[1, 2], [4, 5]])
  const empty = evidenceDigestOf({ claims: [], observations: [], diffComplete: true })
  checkpoint.equal(commitRevision('a', 'b', empty), commitRevision('a', 'b', empty))
  checkpoint.notEqual(commitRevision('a', 'b', empty), commitRevision('a', 'c', empty))
  const withEvidence = evidenceDigestOf({
    claims: [{ path: 'src/a.ts', sessionId: 's', turnId: '', commitSha: 'head', evidenceQuality: 'exact', adoptedRanges: [[1, 2]], stagedBlobSha: 'blob' }],
    observations: [], diffComplete: true,
  })
  checkpoint.notEqual(empty, withEvidence)
  checkpoint.notEqual(
    commitRevision('a', 'b', empty),
    commitRevision('a', 'b', evidenceDigestOf({ claims: [], observations: [{ commitSha: 'head', observationOutcome: 'no_match' }], diffComplete: true })),
  )
})

caseTest('代码归因：正文下行分页（02 §4.6）· 按文件取 full 模式：行号与 kind 正确，claims 由调用方填充', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const page = pageDiff(payload, { path: 'src/a.ts', mode: 'full', maxBytes: 64 * 1024 })
  checkpoint.equal(page.eof, true)
  const lines = page.hunks.flatMap(hunk => hunk.lines)
  checkpoint.deepEqual(lines.map(line => line.kind), ['context', 'del', 'add', 'add', 'context'])
  checkpoint.deepEqual(lines.filter(line => line.kind === 'add').map(line => line.newLine), [2, 3])
  checkpoint.equal(lines.find(line => line.kind === 'del')!.oldLine, 2)
})

caseTest('代码归因：正文下行分页（02 §4.6）· added 模式只回新增行；超长行按字符切段并标 segmented', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const page = pageDiff(payload, { path: 'src/a.ts', mode: 'added', maxBytes: 64 * 1024 })
  checkpoint.deepEqual(page.hunks.flatMap(hunk => hunk.lines).map(line => line.kind), ['add', 'add'])
  const long = segmentLine('x'.repeat(20_000), 0)
  checkpoint.equal(long.text.length, 8192)
  checkpoint.deepEqual(long.segmented, { index: 0, count: 3, chars: 20_000 })
})

caseTest('代码归因：正文下行分页（02 §4.6）· 分页永不切在一行中间，且 cursor 与 (path, mode) 绑定', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const big = buildDiffPayload([diffFileFromParsed(parseUnifiedDiff([
    'diff --git a/big.ts b/big.ts', '--- a/big.ts', '+++ b/big.ts', '@@ -1,0 +1,40 @@',
    ...Array.from({ length: 40 }, (_, index) => `+${'y'.repeat(200)} ${index}`), '',
  ].join('\n'))[0]!, null)])
  const first = pageDiff(big, { path: 'big.ts', mode: 'full', maxBytes: 4096 })
  checkpoint.equal(first.eof, false)
  checkpoint.ok(first.cursor !== undefined)
  const second = pageDiff(big, { path: 'big.ts', mode: 'full', cursor: first.cursor, maxBytes: 4096 })
  const firstLines = first.hunks.flatMap(hunk => hunk.lines).map(line => line.text)
  const secondLines = second.hunks.flatMap(hunk => hunk.lines).map(line => line.text)
  checkpoint.ok(firstLines.every(text => text.length >= 202), '每行长度不变，说明没有横切')
  checkpoint.equal(firstLines.length + secondLines.length <= 40, true)
  checkpoint.throws(() => pageDiff(big, { path: 'big.ts', mode: 'added', cursor: first.cursor, maxBytes: 4096 }), /cursor 与/)
})

caseTest('代码归因：正文下行分页（02 §4.6）· 连续下发新增块：触到单次预算即返回 remaining 与游标，不静默截断', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const lines = Array.from({ length: 60 }, (_, index) => `+export const row${index} = compute(${index}, ${index * 2})`)
  const many = buildDiffPayload([diffFileFromParsed(parseUnifiedDiff([
    'diff --git a/many.ts b/many.ts', '--- a/many.ts', '+++ b/many.ts', '@@ -1,0 +1,60 @@', ...lines, '',
  ].join('\n'))[0]!, null)])
  const first = pageBlocks(many, [{ path: 'many.ts', ordinal: 0 }], { maxBytes: 1024 })
  checkpoint.equal(first.eof, false)
  checkpoint.ok(first.cursor !== undefined)
  checkpoint.ok(first.remaining.bytes > 0)
  const second = pageBlocks(many, [{ path: 'many.ts', ordinal: 0 }], { cursor: first.cursor, maxBytes: 64 * 1024 })
  checkpoint.equal(second.eof, true)
  checkpoint.equal(first.blocks.length + second.blocks.length, 60)
  checkpoint.deepEqual(first.blocks.map(block => block.newLine), Array.from({ length: first.blocks.length }, (_, index) => index + 1))
})

caseTest('代码归因：阈值与标定（02 §5.6-④）· 部署侧覆盖必须带 calibrationId，且 algorithmVersion 必须匹配', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.throws(() => checkThresholdOverride({ coverageAccept: 0.5 }), /calibrationId/)
  checkpoint.throws(() => checkThresholdOverride({ calibrationId: 'c', algorithmVersion: 9 }), /algorithmVersion/)
  const parsed = checkThresholdOverride({ calibrationId: 'c', coverageAccept: 0.5 })
  checkpoint.equal(parsed.thresholds.coverageAccept, 0.5)
  checkpoint.equal(parsed.thresholds.minMrGrams, DEFAULT_THRESHOLDS.minMrGrams)
})

caseTest('代码归因：阈值与标定（02 §5.6-④）· thresholdSetId 覆盖全部阈值参数：改一个参数就换一个 id', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const base: SimilarityThresholds = { ...DEFAULT_THRESHOLDS }
  checkpoint.equal(thresholdSetIdFor(1, 'c', base), thresholdSetIdFor(1, 'c', { ...base }))
  checkpoint.notEqual(thresholdSetIdFor(1, 'c', base), thresholdSetIdFor(1, 'c', { ...base, coverageAccept: 0.65 }))
  checkpoint.notEqual(thresholdSetIdFor(1, 'c', base), thresholdSetIdFor(1, 'c2', base))
})

caseTest('代码归因：阈值与标定（02 §5.6-④）· 取满足 precision ≥ 0.95 的最小 coverageAccept 并向上取整到 0.05', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const solution = solveFromCalibration([
    { coverageAccept: 0.4, tp: 10, fp: 5, fn: 0, tn: 0 },
    { coverageAccept: 0.55, tp: 10, fp: 0, fn: 0, tn: 0 },
  ])
  checkpoint.deepEqual(solution, { coverageAccept: 0.55 })
  checkpoint.equal(solveFromCalibration([{ coverageAccept: 0.4, tp: 1, fp: 9, fn: 0, tn: 0 }]), undefined)
})

caseTest('代码归因：阈值与标定（02 §5.6-④）· 本地判据的 revision 含来源、摘要与阈值集', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const associations = [{ sessionId: 's', path: 'a', mrRanges: [[1, 2]] } as never]
  const base = { headSha: 'h', changesDigest: 'd', thresholdSetId: 't1', associations }
  checkpoint.equal(localRevision(base), localRevision({ ...base, associations: [...associations] }))
  checkpoint.notEqual(localRevision(base), localRevision({ ...base, thresholdSetId: 't2' }))
})

caseTest('代码归因：代码仓连接器（02 附录 C）· remote 归一化支持 https / ssh / scp 形态，非法输入返回 undefined', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.deepEqual(normalizeRemote('https://Host.example.test/Div/Team/Repo.git'), { host: 'host.example.test', path: 'Div/Team/Repo', urlKind: 'https' })
  checkpoint.deepEqual(normalizeRemote('git@host.example.test:Div/Team/Repo.git'), { host: 'host.example.test', path: 'Div/Team/Repo', urlKind: 'ssh' })
  checkpoint.deepEqual(normalizeRemote('ssh://git@host.example.test:2222/Div/Team/Repo'), { host: 'host.example.test', path: 'Div/Team/Repo', urlKind: 'ssh' })
  checkpoint.equal(normalizeRemote('not a url'), undefined)
  checkpoint.equal(normalizeRemote('https://host.example.test/only-one-segment'), undefined)
})

caseTest('代码归因：代码仓连接器（02 附录 C）· glob 路由：命中 1 个才继续，0 个 unmapped，≥2 个 ambiguous', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const registry = new ScmRegistry([
    { id: 'a', provider: 'codehub', apiUrl: 'https://a', token: 't', repositoryHosts: ['codehub.example.test'], requestsPerSecond: 5, syncWindowDays: 90 },
    { id: 'b', provider: 'github', apiUrl: 'https://b', token: 't', repositoryHosts: ['*.github.example.test'], requestsPerSecond: 5, syncWindowDays: 90 },
    { id: 'c', provider: 'github', apiUrl: 'https://c', token: 't', repositoryHosts: ['*.github.example.test'], requestsPerSecond: 5, syncWindowDays: 90 },
  ])
  checkpoint.equal(registry.route('codehub.example.test').id, 'a')
  checkpoint.throws(() => registry.route('unknown.example.test'), (error: unknown) => error instanceof ScmError && error.code === 'repository_unmapped')
  checkpoint.throws(() => registry.route('x.github.example.test'), (error: unknown) => error instanceof ScmError && error.code === 'ambiguous_connection')
  checkpoint.equal(registry.repositoryKey(registry.route('codehub.example.test'), { host: 'codehub.example.test', path: 'Div/Team/Repo', urlKind: 'https' }), 'codehub/a/div/team/repo')
})

caseTest('代码归因：代码仓连接器（02 附录 C）· MR URL 解析：路径类型必须与 provider 匹配，编号必须是正整数', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const registry = new ScmRegistry([
    { id: 'a', provider: 'codehub', apiUrl: 'https://a', token: 't', repositoryHosts: ['codehub.example.test'], requestsPerSecond: 5, syncWindowDays: 90 },
    { id: 'b', provider: 'github', apiUrl: 'https://b', token: 't', repositoryHosts: ['github.example.test'], requestsPerSecond: 5, syncWindowDays: 90 },
  ])
  const parsed = parsePullRequestUrl('https://codehub.example.test/Div/Team/Repo/merge_requests/42', registry)
  checkpoint.equal(parsed.repositoryKey, 'codehub/a/div/team/repo')
  checkpoint.equal(parsed.number, 42)
  checkpoint.throws(() => parsePullRequestUrl('https://github.example.test/o/r/pulls/0', registry), /编号|invalid/)
  checkpoint.throws(() => parsePullRequestUrl('https://codehub.example.test/Div/Team/Repo/pulls/1', registry), /merge_requests/)
  checkpoint.throws(() => parsePullRequestUrl('https://github.example.test/o/r/merge_requests/1', registry), /pull/)
  checkpoint.throws(() => parsePullRequestUrl('https://codehub.example.test/only/merge_requests/1', registry), /host/)
})

caseTest('代码归因：代码仓连接器（02 附录 C）· 时间解析：GitHub 缺时区即 schema_incompatible，CodeHub 接受两种格式', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  checkpoint.equal(parseScmTime('2026-09-16T07:00:00Z', 'github'), '2026-09-16T07:00:00.000Z')
  checkpoint.throws(() => parseScmTime('2026-09-16T07:00:00', 'github'), (error: unknown) => error instanceof ScmError && error.code === 'schema_incompatible')
  checkpoint.equal(parseScmTime('09/16/2026 07:00:00', 'codehub'), new Date('2026-09-16T07:00:00+08:00').toISOString())
})

caseTest('代码归因：代码仓连接器（02 附录 C）· diff 解析保留新旧行号与新增区间，二进制文件不生成 hunk', {
  category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.',
}, () => {
  const files = parseUnifiedDiff([
    'diff --git a/src/new.ts b/src/new.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
    '+first',
    '+second',
    'diff --git a/img.png b/img.png',
    'Binary files a/img.png and b/img.png differ',
    '',
  ].join('\n'))
  checkpoint.equal(files.length, 2)
  checkpoint.equal(files[0]!.changeKind, 'create')
  const parsed = diffFileFromParsed(files[0]!, null)
  checkpoint.deepEqual(parsed.hunks[0]!.lines.map(line => line.newLine), [1, 2])
  checkpoint.equal(files[1]!.binary, true)
  checkpoint.equal(files[1]!.hunks.length, 0)
})

caseTest('代码归因：代码仓连接器（02 附录 C）· 观察结果映射到四值；旧的 no_evidence 记录按"没有候选"读取', {
  category: 'unit', reason: 'Drives EvidenceUploader.drainEvidence against an isolated evidence inbox to verify commit observation outcome normalization.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ca-outcome-norm-'))
  try {
    const store = new LocalStore({ dataDir, logger: silentLogger })
    const transport = new Transport({ logger: silentLogger, serverComponentId: SCAN_LEASE_COMPONENT })
    const uploader = new EvidenceUploader({ dataDir, store, transport, logger: silentLogger })
    await Promise.all([store.initialize(), uploader.initialize()])
    const writer = new InboxWriter({ root: join(dataDir, 'evidence') })
    const author = { name: 'dev', email: 'dev@example.test', at: '2026-10-20T08:00:00Z' }
    const inputs = ['matched', 'no_match', 'no_candidates', 'deferred', 'no_evidence']
    for (const [index, outcome] of inputs.entries()) {
      await writer.write({
        kind: 'post_commit',
        repositoryIdentity: 'a'.repeat(64),
        commit: { sha: String(index + 1).padStart(40, '0'), treeSha: 'b'.repeat(40) },
        author,
        committer: author,
        items: [],
        observation: { outcome, candidatesChecked: 1, changedPaths: 1 },
        at: '2026-10-20T08:00:01Z',
      }, `${String(index + 1).padStart(2, '0')}-${outcome}`)
    }
    const observed: string[] = []
    await uploader.drainEvidence(async (_pluginId, raw) => {
      const invoke = raw as { input?: { action?: string; observation?: { outcome?: string } } }
      if (invoke.input?.action === 'commit.put') observed.push(String(invoke.input.observation?.outcome))
      return { outcome: 'stored', observed: true }
    }, [])
    checkpoint.deepEqual(observed, ['matched', 'no_match', 'no_candidates', 'deferred', 'no_candidates'])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined }

caseTest('session lookup fails closed for required ownership while optional enrichment reports unavailable', {
  category: 'unit', reason: 'Exercises the peer availability probe and transport failure boundaries with a controlled caller.',
}, async () => {
  let deployed = false
  const peer = createPeerSessionLookup(() => deployed, silentLogger)
  const unreachable = async () => { throw new Error('disabled peer was called') }
  checkpoint.equal((await peer.optional(unreachable, { sessionIds: ['s'] })).available, false)
  await checkpoint.rejects(peer.requireSessions(unreachable, ['s']), { status: 503 })
  deployed = true
  const switching = async () => { throw Object.assign(new Error('switching'), { status: 503 }) }
  await checkpoint.rejects(peer.requireSessions(switching, ['s']), { status: 503 })
  const denied = async () => { throw Object.assign(new Error('denied'), { status: 403 }) }
  await checkpoint.rejects(peer.optional(denied, { sessionIds: ['s'] }), { status: 403 })
  await checkpoint.rejects(peer.requireSessions(denied, ['s']), { status: 403 })
})

async function provisionStore(tenant: string, signal?: AbortSignal): Promise<{ store: CodeAttributionStore; database: ReturnType<typeof analyticsPg>['database']; pool: Pool; url: string; drop(): Promise<void> }> {
  const schema = `ca_attr_test_${randomUUID().replaceAll('-', '')}`
  const base = testPgOptions().url
  const admin = new Pool({ connectionString: base, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const scopedUrl = `${base}${base.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
  const fixture = analyticsPg(scopedUrl)
  await initializeCodeAttributionSchema(attributionSql({ database: fixture.database }))
  const store = new CodeAttributionStore({ database: fixture.database, tenant, logger: silentLogger, signal })
  const pool = new Pool({ connectionString: scopedUrl, max: 1 })
  return {
    store, database: fixture.database, pool, url: scopedUrl,
    drop: async () => {
      await store.close()
      await fixture.close()
      await pool.end()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
    },
  }
}

async function provisionPortableCodeAttributionStore(dialect: 'sqlite' | 'mysql', tenant: string) {
  const root = await mkdtemp(join(tmpdir(), 'ca-portable-store-'))
  const url = dialect === 'sqlite'
    ? new URL(sqliteFixtureUrl(join(root, 'code-attribution.sqlite')))
    : new URL(process.env.ICODE_TEST_ANALYTICS_MYSQL_URL!)
  const fixture = await portableFixture(url.href, Object.keys(codeAttributionTables(dialect === 'mysql')).reverse())
  async function dispose() {
    await fixture.close()
    await rm(root, { recursive: true, force: true })
  }
  try {
    await initializeCodeAttributionSchema(attributionSql({ database: fixture.database }))
    const store = new CodeAttributionStore({ database: fixture.database, tenant, logger: silentLogger })
    return { store, async close() { try { await store.close() } finally { await dispose() } } }
  } catch (error) {
    await dispose()
    throw error
  }
}

const memoryBodyIo = (): ObjectBodyIo => {
  const objects = new Map<string, Uint8Array>()
  return {
    readObjectBytes: async (sha256, expectedSize) => {
      const bytes = objects.get(sha256)
      if (bytes === undefined) throw new Error(`object-not-verified: ${sha256}`)
      if (expectedSize !== undefined && expectedSize !== bytes.length) throw new Error(`object-size-mismatch: ${sha256}`)
      return Buffer.from(bytes)
    },
    writeObjectBytes: async (bytes) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      objects.set(sha256, bytes)
      return { sha256, sizeBytes: bytes.length }
    },
  }
}

const REPOSITORY_KEY = 'codehub/conn-1/div/team/repo'
const stubConnection = (origin: string) => ({
  id: 'conn-1', provider: 'codehub' as const, apiUrl: origin, token: 'stub-token',
  repositoryHosts: ['codehub.example.test'], requestsPerSecond: 50, syncWindowDays: 90,
})

interface StubMergeRequest {
  number: number
  state: string
  mergedAt: string | null
  updatedAt: string
  headSha: string
  commits: string[]
  changedPaths: string[]
}

const stubMr = (overrides: Partial<StubMergeRequest> = {}): StubMergeRequest => ({
  number: 7, state: 'merged', mergedAt: '2026-10-20T08:00:00+08:00', updatedAt: '2026-10-20T08:00:00+08:00',
  headSha: 'commit-head', commits: ['commit-head'], changedPaths: ['src/a.ts'], ...overrides,
})

const addedFileDiff = (lines: number): string => [
  '--- a/src/a.ts', '+++ b/src/a.ts', `@@ -0,0 +1,${lines} @@`,
  ...Array.from({ length: lines }, (_, index) => `+row ${index + 1}`),
].join('\n')

async function stubCodeHub(options: { mrs: StubMergeRequest[]; listStatus?: number; detailMissing?: number[]; detailUnavailable?: number[]; diffMissing?: number[]; listExclude?: number[]; pageSize?: number }): Promise<{ origin: string; paths: string[]; close(): Promise<void> }> {
  const paths: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    paths.push(url.pathname)
    const json = (body: unknown, headers: Record<string, string> = {}): void => {
      response.writeHead(200, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(body))
    }
    const mrBody = (mr: StubMergeRequest) => ({
      iid: mr.number, title: `stub ${mr.number}`, state: mr.state, author: { username: 'dev' }, assignees: [],
      target_branch: 'main', source_branch: `feat-${mr.number}`, sha: mr.headSha, merge_commit_sha: 'merge-sha',
      created_at: mr.updatedAt, updated_at: mr.updatedAt, merged_at: mr.mergedAt, closed_at: mr.mergedAt,
      web_url: `https://codehub.example.test/mr/${mr.number}`, id: `ext-${mr.number}`,
    })
    if (url.pathname === '/projects/Div%2FTeam%2FRepo') { json({ id: 42, path_with_namespace: 'Div/Team/Repo', full_path: 'Div/Team/Repo', default_branch: 'main', updated_at: '2026-10-20T08:00:00+08:00', visibility: 'internal', web_url: 'https://codehub.example.test/Div/Team/Repo' }); return }
    if (url.pathname === '/projects/42/isource/merge_requests') {
      if (options.listStatus !== undefined && options.listStatus !== 200) {
        response.writeHead(options.listStatus, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: 'stub refusal' }))
        return
      }
      const listed = options.mrs.filter(mr => !options.listExclude?.includes(mr.number))
      if (options.pageSize !== undefined) {
        const page = Number(url.searchParams.get('page') ?? '1')
        const slice = listed.slice((page - 1) * options.pageSize, page * options.pageSize)
        json(slice.map(mrBody), page * options.pageSize < listed.length ? { 'x-next-page': String(page + 1) } : {})
        return
      }
      json(listed.map(mrBody))
      return
    }
    const detail = /^\/projects\/42\/merge_requests\/(\d+)$/.exec(url.pathname)
    if (detail) {
      if (options.detailMissing?.includes(Number(detail[1]))) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: `stub missing ${detail[1]}` }))
        return
      }
      if (options.detailUnavailable?.includes(Number(detail[1]))) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: `stub unavailable ${detail[1]}` }))
        return
      }
      const mr = options.mrs.find(item => item.number === Number(detail[1]))
      if (!mr) { response.writeHead(404).end('{}'); return }
      json({
        iid: mr.number, title: `stub ${mr.number}`, state: mr.state, author: { username: 'dev' }, assignees: [],
        target_branch: 'main', source_branch: `feat-${mr.number}`, sha: mr.headSha, merge_commit_sha: 'merge-sha',
        created_at: mr.updatedAt, updated_at: mr.updatedAt, merged_at: mr.mergedAt, closed_at: mr.mergedAt,
        web_url: `https://codehub.example.test/mr/${mr.number}`, id: `ext-${mr.number}`,
      })
      return
    }
    const commits = /^\/projects\/42\/merge_requests\/(\d+)\/commits$/.exec(url.pathname)
    if (commits) {
      const mr = options.mrs.find(item => item.number === Number(commits[1]))
      json((mr?.commits ?? []).map(sha => ({ id: sha, short_id: sha.slice(0, 8), authored_date: '2026-10-19T08:00:00+08:00', committed_date: '2026-10-19T08:00:00+08:00', author_email: 'dev@example.test', parent_ids: [] })))
      return
    }
    const changes = /^\/projects\/42\/merge_requests\/(\d+)\/changes$/.exec(url.pathname)
    if (changes) {
      if (options.diffMissing?.includes(Number(changes[1]))) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: 'stub diff unavailable' }))
        return
      }
      const mr = options.mrs.find(item => item.number === Number(changes[1]))
      const files = mr?.changedPaths ?? []
      json({
        changes_count: files.length,
        changes: files.map(path => ({ old_path: path, new_path: path, diff: addedFileDiff(4), new_file: false, deleted_file: false, renamed_file: false, binary: false })),
      })
      return
    }
    if (url.pathname.startsWith('/projects/42/repository/files/')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end('stub head content\n')
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ message: `no route for ${url.pathname}` }))
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { origin, paths, close: async () => { server.close(); await once(server, 'close') } }
}

const fixtureDeps = (store: CodeAttributionStore, origin: string): AttributionDeps & { registry: ScmRegistry } => {
  const registry = new ScmRegistry([stubConnection(origin)])
  return {
    store, objects: memoryBodyIo(), scm: new ScmClient(), registry, logger: silentLogger,
    budget: { requests: 12, durationMs: 8_000, maxPages: 3 },
  }
}

caseTest('diff payload limit applies to expanded bytes, including the exact boundary', {
  category: 'unit', reason: 'Read valid gzip objects with the same JSON value and different amounts of trailing whitespace.',
}, async () => {
  const objects = memoryBodyIo()
  const deps = { objects, logger: silentLogger }
  const limit = 32 * 1024 * 1024
  const raw = Buffer.alloc(limit + 1, 0x20)
  raw.write(JSON.stringify(payload))
  const read = async (bytes: Buffer) => {
    const stored = await objects.writeObjectBytes(bytes, 'diff-payload', 'user-1')
    return loadDiffForRead(deps, stored.sha256, stored.sizeBytes)
  }
  checkpoint.deepEqual(await read(gzipSync(raw.subarray(0, limit))), payload)
  await checkpoint.rejects(read(gzipSync(raw)), /scale_exceeded/)
  await checkpoint.rejects(read(Buffer.from('invalid')), { code: 'Z_DATA_ERROR' })
})

caseTest('diff payload limit rejects oversized refreshes without replacing the verified object or judging stale files', {
  category: 'unit', reason: 'Exercise the attribution store and loopback connector with a bounded synthetic diff just above the archive budget.',
  timeout: 30_000,
}, async () => {
  const mr = stubMr({ number: 7, commits: ['commit-head'], headSha: 'commit-head' })
  const stub = await stubCodeHub({ mrs: [mr] })
  const { store, drop } = await provisionStore('diff-size-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const deps = fixtureDeps(store, stub.origin)
    const input = { repositoryKey: REPOSITORY_KEY, number: 7, userId: 'user-1', refresh: true }
    const original = await runCommitAttribution(deps, input)
    checkpoint.equal(original.fetchReason, null)
    const before = await store.getPullRequest(input.repositoryKey, input.number)
    checkpoint.ok(before?.diff_object_ref)
    const text = '字'.repeat(2731)
    const lines = Array.from({ length: 4096 }, (_, i) => ({ kind: 'add' as const, newLine: i + 1, text }))
    const large = { ...file, hunks: [{ ...file.hunks[0], lines }] }
    deps.scm.changes = async () => ({ files: [large], changedFiles: 1, filesTruncated: false })
    let writes = 0
    deps.objects.writeObjectBytes = async () => { writes++; throw new Error('unexpected write') }
    const result = await runCommitAttribution(deps, input)
    checkpoint.equal(writes, 0)
    checkpoint.equal(result.fetchReason, 'scale_exceeded')
    checkpoint.equal(result.outcome, 'undetermined')
    checkpoint.deepEqual(await store.getPullRequest(input.repositoryKey, input.number), before)
    checkpoint.equal((await runCommitAttribution(deps, { ...input, refresh: false })).revision, original.revision)
  } finally {
    await stub.close()
    await drop()
  }
})

const seedRepositoryAndEvidence = async (store: CodeAttributionStore, input: { commitSha: string; observedAt: string; identity?: string; digest?: string; sessionId?: string; userId?: string }) => {
  const userId = input.userId ?? 'user-1'
  await store.putRepository({
    localIdentity: input.identity ?? 'local-identity-1', userId, repositoryKey: REPOSITORY_KEY,
    provider: 'codehub', connectionId: 'conn-1', host: 'codehub.example.test', apiPath: 'Div/Team/Repo',
    resolution: 'resolved', observedAt: '2026-10-01T08:00:00+08:00',
  })
  await store.putAdoption({
    userId,
    repositoryIdentity: input.identity ?? 'local-identity-1',
    commit: { sha: input.commitSha, treeSha: 'tree-1' },
    observedAt: input.observedAt, digest: input.digest ?? `digest-${input.commitSha}-${input.identity ?? 'local-identity-1'}`,
    items: [{
      path: 'src/a.ts', sessionId: input.sessionId ?? 'session-1', turnId: 't1', toolCallId: 'tool-1', operation: 'modify',
      match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
      adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob',
    }],
    totals: { matchedFiles: 1, adoptedLines: 4, unmatchedStagedFiles: 0 },
  })
}

const scanStateRow = async (pool: Pool, repositoryKey: string): Promise<{ state: string; parked_reason: string | null; pending_count: number; next_scan_at: Date; last_scan_at: Date | null; scan_cursor: string; scan_started_at: Date | null }> => {
  const result = await pool.query('select state, parked_reason, pending_count, next_scan_at, last_scan_at, scan_cursor, scan_started_at from attribution_scan_state where repository_key = $1', [repositoryKey])
  return result.rows[0]
}

const observingStub = (): { observe: ScanObservation; events: string[] } => {
  const events: string[] = []
  const observe: ScanObservation = {
    run: async <T,>(_name: string, _attributes: Record<string, unknown>, body: (operation: ScanOperation) => T | Promise<T>): Promise<T> =>
      body({ event: name => { events.push(name) }, result: () => undefined }),
  }
  return { observe, events }
}

async function waitUntil(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 3_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('lifecycle fixture did not reach its declared in-flight operation')
    await wait(10)
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

caseTest('代码归因：提交观察（01 §6.10、10 §4.5）· 同一提交的新观察状态以新收据更新 outcome：deferred 不被首次结论冻结，同载荷重传幂等', {
  category: 'unit', reason: 'Drives the real DataStore.putCommit against a schema-scoped test PostgreSQL: the first delivery settles deferred, the re-evaluated matched record must update the observation row (evidence evolution by digest, not a frozen first conclusion), and an identical re-delivery stays a duplicate.',
  timeout: 20_000,
}, async () => {
  const { store, pool, drop } = await provisionStore('commit-put-evolution-test')
  const commit = { sha: 'commit-head', treeSha: 'tree-1' }
  const author = { name: 'hook', email: 'hook@example.invalid', at: '2026-10-20T08:00:00+08:00' }
  try {
    const first = await store.putCommit({
      repositoryIdentity: 'local-identity-1', userId: 'user-1', commit, author, committer: author,
      observation: { outcome: 'deferred', candidatesChecked: 0, changedPaths: 1, reason: 'index-incomplete' },
      evidenceOrigin: 'live', timeBasis: 'reflog', observedAt: '2026-10-20T08:00:01+08:00',
    })
    checkpoint.equal(first, 'new')
    const replay = await store.putCommit({
      repositoryIdentity: 'local-identity-1', userId: 'user-1', commit, author, committer: author,
      observation: { outcome: 'deferred', candidatesChecked: 0, changedPaths: 1, reason: 'index-incomplete' },
      evidenceOrigin: 'live', timeBasis: 'reflog', observedAt: '2026-10-20T08:00:01+08:00',
    })
    checkpoint.equal(replay, 'duplicate')
    const refined = await store.putCommit({
      repositoryIdentity: 'local-identity-1', userId: 'user-1', commit, author, committer: author,
      observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
      evidenceOrigin: 'live', timeBasis: 'reflog', observedAt: '2026-10-20T08:00:05+08:00',
    })
    checkpoint.equal(refined, 'new')
    const row = (await pool.query('select observation_outcome, candidates_checked from commit_bindings where commit_sha = $1', [commit.sha])).rows[0]!
    checkpoint.equal(row.observation_outcome, 'matched', '重评的 matched 必须取代 deferred：观察行是当前状态投影')
    checkpoint.equal(Number(row.candidates_checked), 1)
    const refinedReplay = await store.putCommit({
      repositoryIdentity: 'local-identity-1', userId: 'user-1', commit, author, committer: author,
      observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
      evidenceOrigin: 'live', timeBasis: 'reflog', observedAt: '2026-10-20T08:00:05+08:00',
    })
    checkpoint.equal(refinedReplay, 'duplicate')
    checkpoint.equal((await pool.query('select count(*)::int as receipts from ingest_receipts where channel = $1', ['commit'])).rows[0].receipts, 1,
      '同一提交只占一条收据（摘要推进，不堆积）')
  } finally {
    await drop()
  }
})

caseTest('代码归因：证据更新顺序（10 §4.5）· 乱序上载的旧记录重试不得回退已精化的完整证据，晚到的精化照常取代', {
  category: 'unit', reason: 'Drives the real DataStore.putAdoption/putCommit against a schema-scoped test PostgreSQL with out-of-order delivery: the retry of an older observation must not regress the stored refined evidence or the matched observation row, while in-order refinement keeps updating.',
  timeout: 20_000,
}, async () => {
  const { store, pool, drop } = await provisionStore('evidence-ordering-test')
  const commit = { sha: 'commit-order', treeSha: 'tree-1' }
  const author = { name: 'hook', email: 'hook@example.invalid', at: '2026-10-30T08:00:00+08:00' }
  const partial = { path: 'src/a.ts', sessionId: 'session-1', turnId: 't1', toolCallId: 'tool-1', operation: 'modify',
    match: 'line_partial', evidenceQuality: 'derived', adoptedLines: 1, diffAddedLines: 3, adoptedRanges: [[1, 1]], stagedBlobSha: 'staged-blob' }
  const exact = { ...partial, match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 3, adoptedRanges: [[1, 3]] }
  const adoption = (items: Array<Record<string, unknown>>, observedAt: string, digest: string) => store.putAdoption({
    userId: 'user-1', repositoryIdentity: 'local-identity-1', commit, observedAt, digest, items,
    totals: { matchedFiles: items.length, adoptedLines: Number(items[0]?.adoptedLines ?? 0), unmatchedStagedFiles: 0 },
  })
  try {
    checkpoint.equal((await adoption([exact], '2026-10-30T08:00:05+08:00', 'digest-refined')).outcome, 'new')
    checkpoint.equal((await adoption([partial], '2026-10-30T08:00:01+08:00', 'digest-stale')).outcome, 'new',
      '旧记录的收据键含 digest：晚到重试照常入收据（200），被拒的只是行回退')
    const row = (await pool.query('select match_kind, adopted_lines, evidence_digest, observed_at from adoption_evidence where commit_sha = $1', [commit.sha])).rows[0]!
    checkpoint.equal(row.match_kind, 'file_exact', '乱序到达的旧载荷不得把 file_exact 回退成 line_partial')
    checkpoint.equal(Number(row.adopted_lines), 3)
    checkpoint.equal(row.evidence_digest, 'digest-refined')
    checkpoint.equal(new Date(row.observed_at).toISOString(), new Date('2026-10-30T08:00:05+08:00').toISOString())

    const earlyPath = { ...partial, path: 'src/b.ts' }
    const latePath = { ...exact, path: 'src/b.ts' }
    await adoption([earlyPath], '2026-10-30T08:00:01+08:00', 'digest-b-partial')
    await adoption([latePath], '2026-10-30T08:00:05+08:00', 'digest-b-exact')
    const refinedRow = (await pool.query('select match_kind, adopted_lines from adoption_evidence where commit_sha = $1 and path = $2', [commit.sha, 'src/b.ts'])).rows[0]!
    checkpoint.equal(refinedRow.match_kind, 'file_exact', '不早于已存观察时刻的载荷照常 upsert（精化仍取代）')
    checkpoint.equal(Number(refinedRow.adopted_lines), 3)

    const matched = { repositoryIdentity: 'local-identity-1', userId: 'user-1', commit, author, committer: author,
      observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
      evidenceOrigin: 'live' as const, timeBasis: 'reflog' as const, observedAt: '2026-10-30T08:00:05+08:00' }
    const stale = { ...matched, observation: { outcome: 'deferred', candidatesChecked: 0, changedPaths: 1, reason: 'index-incomplete' },
      observedAt: '2026-10-30T08:00:01+08:00' }
    checkpoint.equal(await store.putCommit(matched), 'new')
    checkpoint.equal(await store.putCommit(stale), 'new', '同键不同载荷照常更新收据并重放 upsert（返回 stored）')
    const binding = (await pool.query('select observation_outcome, observed_at from commit_bindings where commit_sha = $1', [commit.sha])).rows[0]!
    checkpoint.equal(binding.observation_outcome, 'matched', '乱序到达的旧观察状态不得把 matched 回退成 deferred')
    checkpoint.equal(new Date(binding.observed_at).toISOString(), new Date('2026-10-30T08:00:05+08:00').toISOString())
  } finally {
    await drop()
  }
})

caseTest('adoption.put stores absolute file lines beyond the added line count', {
  category: 'unit', reason: 'Verifies the production ingestion validator and PostgreSQL store agree on new-side line coordinates.',
}, async () => {
  const { store, drop } = await provisionStore('adoption-coordinates')
  try {
    const repositoryIdentity = 'a'.repeat(64)
    const commit = { sha: 'b'.repeat(40), treeSha: 'c'.repeat(40) }
    const item = { path: 'app.ts', sessionId: 'session', match: 'file_exact', evidenceQuality: 'exact',
      adoptedLines: 2, diffAddedLines: 2, adoptedRanges: [[7, 8]], contentHash: 'd'.repeat(64), stagedBlobSha: 'e'.repeat(64) }
    const request = { repositoryIdentity, commit, observedAt: '2026-11-28T08:00:00Z', digest: 'f'.repeat(64), items: [item] }
    checkpoint.equal((await store.putAdoption(checkedAdoptionPut(request, 'user-1'))).outcome, 'new')
    const [claim] = await store.adoptionClaims([repositoryIdentity], [commit.sha])
    checkpoint.deepEqual(claim?.adopted_ranges, [[7, 8]])
    checkpoint.equal(claim?.adopted_lines, 2)
    checkpoint.equal(claim?.diff_added_lines, 2)
    const oversizedRange = checkedAdoptionPut({
      ...request, digest: '1'.repeat(64), items: [{ ...item, adoptedRanges: [[7, 10]] }],
    }, 'user-1')
    await checkpoint.rejects(store.putAdoption(oversizedRange), /采纳区间行数超过/)
    checkpoint.throws(() => checkedAdoptionPut({ ...request, items: [{ ...item, diffAddedLines: 1 }] }, 'user-1'), /exceeds diffAddedLines/)
  } finally {
    await drop()
  }
})

caseTest('代码归因：跨会话声明取代（10 §4.5）· 改选逐路径取代暂态声明，乱序与并发不回退', {
  category: 'unit', reason: 'Drives the real DataStore.putAdoption against a schema-scoped test PostgreSQL with cross-session re-selection (review P1): a newer observation claiming a path must supersede the older session provisional claim for that path (session-level attribution and daily stats read every row), paths the newer observation does not claim keep their rows, an older observation arriving late must be skipped entirely, and concurrent delivery of both records must converge to the later observation instead of leaving two claim keys side by side.',
  timeout: 20_000,
}, async () => {
  const { store, pool, drop } = await provisionStore('adoption-supersede-test')
  const commit = { sha: 'commit-reselect', treeSha: 'tree-1' }
  const claim = (sessionId: string, path: string): Record<string, unknown> => ({
    path, sessionId, turnId: `turn-${sessionId}`, toolCallId: 'tool-1', operation: 'modify',
    match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 3, diffAddedLines: 3, adoptedRanges: [[1, 3]], stagedBlobSha: 'staged-blob',
  })
  const adoption = (items: Array<Record<string, unknown>>, observedAt: string, digest: string, sha = commit.sha, treeSha = 'tree-1') => store.putAdoption({
    userId: 'user-1', repositoryIdentity: 'local-identity-1', commit: { sha, treeSha }, observedAt, digest, items,
    totals: { matchedFiles: items.length, adoptedLines: 3 * items.length, unmatchedStagedFiles: 0 },
  })
  try {
    await adoption([claim('session-a', 'src/a.ts'), claim('session-a', 'src/b.ts')], '2026-11-03T08:00:01+08:00', 'digest-provisional-a')
    checkpoint.equal((await adoption([claim('session-b', 'src/a.ts')], '2026-11-03T08:00:05+08:00', 'digest-reselect-b')).outcome, 'new')
    const byPath = new Map((await store.adoptionClaims(['local-identity-1'], [commit.sha])).map(row => [String(row.path), String(row.session_id)]))
    checkpoint.equal(byPath.size, 2, '每路径至多一条当前声明（不随会话数膨胀）')
    checkpoint.equal(byPath.get('src/a.ts'), 'session-b', '改选后的当前声明取代旧会话的暂态声明')
    checkpoint.equal(byPath.get('src/b.ts'), 'session-a', '新观察未声明的路径不撤回旧行（内容判据是事实）')

    checkpoint.equal((await adoption([claim('session-b', 'src/a.ts')], '2026-11-03T09:00:05+08:00', 'digest-reselect-b-first', 'commit-out-of-order', 'tree-2')).outcome, 'new')
    checkpoint.equal((await adoption([claim('session-a', 'src/a.ts')], '2026-11-03T09:00:01+08:00', 'digest-provisional-a-late', 'commit-out-of-order', 'tree-2')).outcome, 'new',
      '旧记录的收据键含 digest：晚到重试照常入收据（200），被拒的只是行插入')
    const late = (await pool.query('select session_id from adoption_evidence where commit_sha = $1 and path = $2', ['commit-out-of-order', 'src/a.ts'])).rows
    checkpoint.equal(late.length, 1, '乱序晚到的旧声明不得把已取代的暂态声明插回来')
    checkpoint.equal(late[0].session_id, 'session-b', '乱序晚到不得把当前声明回退到旧会话')

    await Promise.all([
      adoption([claim('session-a', 'src/a.ts')], '2026-11-03T09:30:01+08:00', 'digest-concurrent-a', 'commit-concurrent', 'tree-3'),
      adoption([claim('session-b', 'src/a.ts')], '2026-11-03T09:30:05+08:00', 'digest-concurrent-b', 'commit-concurrent', 'tree-3'),
    ])
    const concurrent = (await pool.query('select session_id from adoption_evidence where commit_sha = $1 and path = $2', ['commit-concurrent', 'src/a.ts'])).rows
    checkpoint.equal(concurrent.length, 1, '并发送达不得留下两个声明键并存的中间态')
    checkpoint.equal(concurrent[0].session_id, 'session-b', '并发下同样以观察时刻定胜负（更晚的一方是当前声明）')
  } finally {
    await drop()
  }
})

caseTest('代码归因：扫描器生命周期 · 正常 tick 完整提交归因后关闭，取消连接不影响已提交结果', {
  category: 'unit', reason: 'Runs the actual successful scanner through its cancellation-aware PostgreSQL connection and lifecycle owner, then verifies committed attribution and quiet state remain after close.',
  timeout: 20_000,
}, async () => {
  const controller = new AbortController()
  const { store, pool, drop } = await provisionStore('scanner-normal-close', controller.signal)
  const stub = await stubCodeHub({ mrs: [stubMr()] })
  const finished = deferred()
  let outcome: string | undefined
  const errors: unknown[] = []
  let scanner: ReturnType<typeof scheduleAttributionScanner> | undefined
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    scanner = scheduleAttributionScanner({ controller, intervalMs: 1, jitterFraction: 0,
      run: async () => {
        outcome = (await runAttributionScanTick({ ...fixtureDeps(store, stub.origin), signal: controller.signal, observe: observingStub().observe },
          { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'normal-scanner' })).outcome
        finished.resolve()
      },
      dispose: () => store.close(), onError: error => { errors.push(error); finished.resolve() },
    })
    await finished.promise
    await scanner.close()
    checkpoint.equal(outcome, 'ok')
    checkpoint.deepEqual(errors, [])
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
    checkpoint.equal((await pool.query('select count(*)::int as count from attribution_findings')).rows[0].count, 1)
    checkpoint.equal((await pool.query('select holder from maintenance_lease')).rows[0].holder, null)
  } finally {
    await scanner?.close()
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：扫描器关闭 · 取消在途 SCM 请求、停止后续 tick 并释放自身租约供新实例接管', {
  category: 'unit', reason: 'Exercises the real scanner lifecycle, loopback network cancellation and PostgreSQL lease cleanup without starting a hosted business operation.',
  timeout: 20_000,
}, async () => {
  const controller = new AbortController()
  const { store, pool, url, drop } = await provisionStore('scanner-network-close', controller.signal)
  let received = false
  const server = createServer(() => { received = true })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const errors: unknown[] = []
  let ticks = 0
  let outcome: string | undefined
  let scanner: ReturnType<typeof scheduleAttributionScanner> | undefined
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    scanner = scheduleAttributionScanner({ controller, intervalMs: 1, jitterFraction: 0,
      run: async () => {
        ticks += 1
        outcome = (await runAttributionScanTick({ ...fixtureDeps(store, origin), signal: controller.signal, observe: observingStub().observe },
          { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'old-scanner' })).outcome
      },
      dispose: () => store.close(), onError: error => { errors.push(error) },
    })
    await waitUntil(() => received)
    const before = await scanStateRow(pool, REPOSITORY_KEY)
    const started = Date.now()
    await scanner.close()
    checkpoint.ok(Date.now() - started < 4_000, 'SCM cancellation must settle inside the unchanged Host lifecycle budget')
    checkpoint.equal(outcome, 'cancelled')
    checkpoint.deepEqual(errors, [])
    await wait(30)
    checkpoint.equal(ticks, 1)
    checkpoint.deepEqual(await scanStateRow(pool, REPOSITORY_KEY), before)
    await checkpoint.rejects(store.activateScanState(REPOSITORY_KEY), /scanner is stopping/)
    checkpoint.equal((await pool.query('select holder from maintenance_lease')).rows[0].holder, null)
    const fresh = analyticsPg(url)
    const next = new CodeAttributionStore({ database: fresh.database, tenant: 'scanner-network-close', logger: silentLogger })
    try {
      checkpoint.equal(await next.acquireMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: 'new-scanner', ttlMs: 1000 }), true)
      await next.releaseMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: 'new-scanner' })
    } finally { await next.close(); await fresh.close() }
  } finally {
    await scanner?.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await drop()
  }
})

caseTest('代码归因：扫描器关闭 · 取消 PostgreSQL 锁等待，关闭后释放外部锁也不能再把 quiet 状态推进 active', {
  category: 'unit', reason: 'Exercises actual PostgreSQL query cancellation during scanner reconciliation and verifies no deferred state write survives successful disposal.',
  timeout: 20_000,
}, async () => {
  const controller = new AbortController()
  const { store, pool, url, drop } = await provisionStore('scanner-sql-close', controller.signal)
  const locker = new Pool({ connectionString: url, max: 1 })
  const errors: unknown[] = []
  let ticks = 0
  let outcome: string | undefined
  let scanner: ReturnType<typeof scheduleAttributionScanner> | undefined
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    await store.activateScanState(REPOSITORY_KEY)
    await pool.query("update attribution_scan_state set state='quiet'")
    const before = await scanStateRow(pool, REPOSITORY_KEY)
    await locker.query('begin')
    await locker.query('select * from attribution_scan_state for update')
    scanner = scheduleAttributionScanner({ controller, intervalMs: 1, jitterFraction: 0,
      run: async () => {
        ticks += 1
        outcome = (await runAttributionScanTick({ ...fixtureDeps(store, 'http://127.0.0.1:1'), signal: controller.signal, observe: observingStub().observe },
          { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'sql-scanner' })).outcome
      },
      dispose: () => store.close(), onError: error => { errors.push(error) },
    })
    await waitUntil(async () => (await pool.query(`select 1 from pg_stat_activity where pid<>pg_backend_pid()
      and wait_event_type='Lock' and query like '%with unresolved as%'`)).rowCount === 1)
    const started = Date.now()
    await scanner.close()
    checkpoint.ok(Date.now() - started < 4_000, 'the PostgreSQL cancel protocol must finish before the lifecycle deadline')
    await locker.query('rollback')
    await wait(30)
    checkpoint.equal(outcome, 'cancelled')
    checkpoint.deepEqual(errors, [])
    checkpoint.equal(ticks, 1)
    checkpoint.deepEqual(await scanStateRow(pool, REPOSITORY_KEY), before)
    checkpoint.equal((await pool.query('select holder from maintenance_lease')).rows[0].holder, null)
    await checkpoint.rejects(store.activateScanState(REPOSITORY_KEY), /scanner is stopping/)
  } finally {
    await locker.query('rollback')
    await scanner?.close()
    await locker.end()
    await drop()
  }
})

caseTest('代码归因：扫描器取消 · 在途事务取消必须回滚此前的 DELETE，不能提交半份 commit 清单', {
  category: 'unit', reason: 'Uses a real PostgreSQL transaction and blocked INSERT to verify scanner cancellation rolls back the preceding DELETE and prevents later writes.',
  timeout: 20_000,
}, async () => {
  const controller = new AbortController()
  const { store, pool, drop } = await provisionStore('scanner-transaction-cancel', controller.signal)
  let replacement: Promise<{ error?: unknown }> | undefined
  try {
    const commit = { sha: 'old-commit', authoredAt: null, committedAt: null, authorExternalId: null, isMerge: false }
    await store.replacePullRequestCommits(REPOSITORY_KEY, 7, [commit])
    const before = (await pool.query('select * from pull_request_commits')).rows
    await pool.query(`create function wait_for_cancel() returns trigger language plpgsql as $$begin perform pg_sleep(60); return new; end$$`)
    await pool.query('create trigger wait_for_cancel before insert on pull_request_commits for each row execute function wait_for_cancel()')
    replacement = store.replacePullRequestCommits(REPOSITORY_KEY, 7, [{ ...commit, sha: 'new-commit' }]).then(() => ({}), error => ({ error }))
    await waitUntil(async () => (await pool.query(`select 1 from pg_stat_activity where wait_event='PgSleep'
      and query like '%insert into pull_request_commits%'`)).rowCount === 1)
    controller.abort(new Error('scanner transaction cancelled'))
    checkpoint.ok((await replacement).error)
    checkpoint.deepEqual((await pool.query('select * from pull_request_commits')).rows, before)
    await checkpoint.rejects(store.replacePullRequestCommits(REPOSITORY_KEY, 7, []), /scanner transaction cancelled/)
    checkpoint.deepEqual((await pool.query('select * from pull_request_commits')).rows, before)
  } finally {
    controller.abort()
    if (replacement) await replacement
    await drop()
  }
})

caseTest('代码归因：扫描器关闭 · 取消在途数据库正文对象写入，结束后不残留对象记录且只清理一次', {
  category: 'unit', reason: 'Exercises scanner lifecycle cancellation of an in-flight object_registry body_base64 write in PostgreSQL and verifies idempotent disposal leaves no object row behind.',
  timeout: 20_000,
}, async () => {
  const controller = new AbortController()
  const { store, pool, drop } = await provisionStore('scanner-object-cancel', controller.signal)
  let committed = 0
  let disposed = 0
  const errors: unknown[] = []
  let scanner: ReturnType<typeof scheduleAttributionScanner> | undefined
  try {
    await pool.query(`create function wait_for_object_cancel() returns trigger language plpgsql as $$begin perform pg_sleep(60); return new; end$$`)
    await pool.query('create trigger wait_for_object_cancel before insert on object_registry for each row execute function wait_for_object_cancel()')
    scanner = scheduleAttributionScanner({ controller, intervalMs: 1, jitterFraction: 0,
      run: async () => {
        try {
          await store.upsertVerifiedObject({
            sha256: 'a'.repeat(64),
            sizeBytes: 2,
            channel: 'diff-payload',
            userId: 'user-1',
            etag: 'a'.repeat(64),
            bodyBase64: Buffer.from('ok').toString('base64'),
          })
        } catch (error) {
          if (controller.signal.aborted) return
          throw error
        }
        committed += 1
      },
      dispose: async () => { disposed += 1; await store.close() },
      onError: error => { errors.push(error) },
    })
    await waitUntil(async () => (await pool.query(`select 1 from pg_stat_activity where wait_event='PgSleep'
      and query like '%insert into object_registry%'`)).rowCount === 1)
    await scanner.close()
    await scanner.close()
    checkpoint.deepEqual({ committed, disposed, errors }, { committed: 0, disposed: 1, errors: [] })
    checkpoint.equal((await pool.query('select count(*)::int as count from object_registry')).rows[0].count, 0)
  } finally {
    await scanner?.close()
    await drop()
  }
})

caseTest('代码归因：扫描器关闭 · 不合作的在途任务在 4 秒内明确失败，不把超时当作已排空', {
  category: 'unit', reason: 'Checks the bounded lifecycle failure contract with an intentionally uncooperative task; no runtime business flow is exercised.',
  timeout: 15_000,
}, async () => {
  const controller = new AbortController()
  const finish = deferred()
  const cleanup = deferred()
  let started = false
  const scanner = scheduleAttributionScanner({ controller, intervalMs: 1, jitterFraction: 0,
    run: async () => { started = true; await finish.promise },
    dispose: async () => { cleanup.resolve() }, onError: error => { throw error },
  })
  try {
    await waitUntil(() => started)
    const at = Date.now()
    await checkpoint.rejects(scanner.close(), /did not close within 4s/)
    checkpoint.ok(Date.now() - at < 5_000, 'the plugin must fail before the unchanged Host deadline')
    checkpoint.equal(controller.signal.aborted, true)
  } finally {
    finish.resolve()
    await cleanup.promise
  }
})

caseTest('代码归因：merged-only 判定资格（09 §3.5）· 未合入 MR 显式 not_merged：不产判决、不算分母、不刷投影，且与正常判定的 revision 区分', {
  category: 'unit', reason: 'Isolated static contract check plus gate revision distinctness; no runtime business flow is exercised.',
}, () => {
  checkpoint.ok(ATTRIBUTION_REASONS.includes('not_merged'), 'not_merged 必须在原因码封闭集合里')
  const head = 'head-sha', digest = 'changes-digest'
  const evidence = evidenceDigestOf({ claims: [], observations: [], diffComplete: true })
  checkpoint.notEqual(notMergedRevision(head, digest), commitRevision(head, digest, evidence), '门控 revision 与正常判定必须区分：合入后重跑不得被判成 duplicate')
  checkpoint.equal(notMergedRevision(head, digest), notMergedRevision(head, digest), '同一未合入 MR 重复 run 必须幂等')
})

caseTest('代码归因：MR 发现（09 §3.1）· 发现插入此前未知的已合入 MR 并报告 discovered；未变化的 MR 不重取数；预算触顶显式跳过', {
  category: 'unit', reason: 'Drives the real attribution pipeline (store, connector, judgment) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const mr = stubMr({ number: 7, commits: ['commit-head'], headSha: 'commit-head' })
  const stub = await stubCodeHub({ mrs: [mr] })
  const { store, drop } = await provisionStore('discovery-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const deps = fixtureDeps(store, stub.origin)
    const discover = (requests: number) => discoverAndJudgeMergedPullRequests(deps, {
      repositoryKey: REPOSITORY_KEY, connection: deps.registry.byId('conn-1')!, apiPath: 'Div/Team/Repo',
      updatedAfter: new Date(Date.now() - 90 * 86_400_000), userId: 'user-1',
      budget: { requests, deadlineMs: Date.now() + 8_000 }, wallDeadlineMs: Date.now() + 60_000,
    })
    const first = await discover(12)
    checkpoint.equal(first.discovered, 1)
    checkpoint.equal(first.examined, 1)
    checkpoint.equal(first.computed, 1)
    const stored = await store.getPullRequest(REPOSITORY_KEY, 7)
    checkpoint.ok(stored !== undefined, '发现的 MR 必须入库')
    checkpoint.ok(stored!.merged_at !== null)
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 1)
    const detailRequests = () => stub.paths.filter(path => /^\/projects\/42\/merge_requests\/7$/.test(path)).length
    checkpoint.equal(detailRequests(), 1)
    const second = await discover(12)
    checkpoint.equal(second.discovered, 0)
    checkpoint.equal(second.examined, 0, '增量判据：updated_at 未被推高的 MR 不重取数')
    checkpoint.equal(detailRequests(), 1)
    mr.updatedAt = '2026-10-21T08:00:00+08:00'
    const starved = await discover(2)
    checkpoint.deepEqual(starved.skipped, [{ number: 7, reason: 'budget_exceeded' }])
    checkpoint.equal(starved.discovered, 0)
    const retried = await discover(12)
    checkpoint.equal(retried.examined, 1)
    checkpoint.equal(retried.discovered, 0)
    checkpoint.equal(retried.computed, 0, '同内容重跑是 duplicate：只有新 run 行才计 computed')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：merged-only 判定资格（09 §3.5）· 未合入 MR 的 run 得到 undetermined + not_merged：无声明、无分母投影，重复 run 幂等，合入后重跑不被吞掉', {
  category: 'unit', reason: 'Drives the real attribution pipeline (store, connector, gated judgment) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const mr = stubMr({ number: 9, state: 'opened', mergedAt: null, headSha: 'open-head', commits: ['open-head'] })
  const stub = await stubCodeHub({ mrs: [mr] })
  const { store, drop } = await provisionStore('not-merged-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const deps = fixtureDeps(store, stub.origin)
    const run = () => runAttributionFor(deps, { repositoryKey: REPOSITORY_KEY, number: 9, userId: 'user-1', refresh: false })
    const first = await run()
    checkpoint.equal(first.verdict, 'undetermined')
    checkpoint.ok(first.reasons.includes('not_merged'), '未合入必须显式 not_merged')
    checkpoint.equal(first.outcome, 'stored')
    checkpoint.deepEqual(first.totals, { totalAddedLines: 0, attributedAddedLines: 0, attributedFiles: 0, totalFiles: 0, bySource: { commit: 0, local_session: 0 } })
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 9)).length, 0, '未合入不产任何声明')
    checkpoint.equal(await store.currentProjection(REPOSITORY_KEY, 9), undefined, '未合入不刷 attribution_current（不算分母）')
    const row = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(row !== undefined && row.merged_at === null, 'MR 行本身仍入库（状态可见）')
    const again = await run()
    checkpoint.equal(again.outcome, 'duplicate')
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 9)).length, 0)
    checkpoint.equal(await store.currentProjection(REPOSITORY_KEY, 9), undefined)
    mr.state = 'merged'
    mr.mergedAt = '2026-10-21T08:00:00+08:00'
    mr.updatedAt = '2026-10-21T08:00:00+08:00'
    const merged = await runAttributionFor(deps, { repositoryKey: REPOSITORY_KEY, number: 9, userId: 'user-1', refresh: true })
    checkpoint.equal(merged.outcome, 'stored', '合入后的重跑必须产生新的 run 行')
    checkpoint.notEqual(merged.revision, again.revision)
    checkpoint.ok(!merged.reasons.includes('not_merged'))
    checkpoint.ok((await store.currentProjection(REPOSITORY_KEY, 9)) !== undefined, '合入后的正常判定才写投影')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：共享预算 · MR 取数与 A3 head 摘要共用额度，耗尽后不再发请求且总消耗只记一次', {
  category: 'unit', reason: 'Drives the real attribution entrypoint and SCM connector with bounded request counts against a loopback HTTP stub and schema-scoped PostgreSQL; no hosted business operation is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr()] })
  const { store, drop } = await provisionStore('shared-attribution-budget-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    for (const requests of [4, 5]) {
      stub.paths.length = 0
      const deps = fixtureDeps(store, stub.origin)
      deps.budget.requests = requests
      const result = await runAttributionFor(deps, { repositoryKey: REPOSITORY_KEY, number: 7, userId: 'user-1', refresh: true })
      checkpoint.equal(result.fetchReason, null, 'four requests complete repository, MR, commits and changes retrieval')
      checkpoint.equal(stub.paths.length, requests, 'A3 must use only the remaining shared request allowance')
      checkpoint.equal(result.requests, stub.paths.length, 'the caller must charge each actual request exactly once')
      const headRequests = stub.paths.filter(path => path.includes('/repository/files/'))
      checkpoint.equal(headRequests.length, requests - 4, 'exhaustion prevents the head request; one remaining slot permits it')
    }
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 未决集合清空后自熄灭（active→quiet），新证据到达重新激活', {
  category: 'unit', reason: 'Drives the real scanner tick (lease, reconcile, discovery, judgment) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })] })
  const { store, pool, drop } = await provisionStore('scan-quiet-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    checkpoint.equal(first.computed, 1)
    checkpoint.ok(events.includes('lease.acquired'))
    checkpoint.ok(events.includes('workitem.quiet'), '未决集合清空必须发 workitem.quiet')
    const quietRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(quietRow.state, 'quiet')
    checkpoint.equal(quietRow.pending_count, 0)
    const idle = await tick()
    checkpoint.equal(idle.outcome, 'ok')
    checkpoint.equal(idle.examined, 0)
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-orphan', observedAt: new Date().toISOString(), identity: 'local-identity-1', digest: 'digest-orphan' })
    const reactivated = await tick()
    checkpoint.equal(reactivated.outcome, 'ok')
    const activeRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(activeRow.state, 'active', '存在未决提交的仓库必须回到 active 调度')
    checkpoint.equal(activeRow.pending_count, 1)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 证据晚到：已判定的已合入 MR 以当前证据重判（不重取数），sha 声明落库后未决集合清空', {
  category: 'unit', reason: 'Drives the real scanner tick late-evidence re-judgment against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const mr = stubMr({ number: 7, commits: ['commit-head', 'commit-other'], headSha: 'commit-head' })
  const stub = await stubCodeHub({ mrs: [mr] })
  const { store, pool, drop } = await provisionStore('late-evidence-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-other', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 1, 'commit-other 的证据已落声明')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet', '证据被判定覆盖 → quiet')
    const detailRequests = () => stub.paths.filter(path => /^\/projects\/42\/merge_requests\/7$/.test(path)).length
    const afterFirst = detailRequests()
    await store.putAdoption({
      userId: 'user-1',
      repositoryIdentity: 'local-identity-1',
      commit: { sha: 'commit-head', treeSha: 'tree-1' },
      observedAt: new Date().toISOString(), digest: 'digest-late',
      items: [{
        path: 'src/a.ts', sessionId: 'session-2', turnId: 't1', toolCallId: 'tool-2', operation: 'modify',
        match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
        adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob-2',
      }],
      totals: { matchedFiles: 1, adoptedLines: 4, unmatchedStagedFiles: 0 },
    })
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.computed, 1, '晚到证据必须触发一次新的判定 run')
    checkpoint.equal(detailRequests(), afterFirst, '上游未变化：重判不得重取数')
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 2, '重判后新增 commit-head 的 sha 声明')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet', '重判覆盖晚到证据后未决集合清空')
    const third = await tick()
    checkpoint.equal(third.outcome, 'ok')
    checkpoint.equal(third.examined, 0, '无未决工作：不判定任何 MR')
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 2)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 未决提交全部超过 horizon → parked(horizon_exceeded) + 7 天复查；新鲜未决不 parking', {
  category: 'unit', reason: 'Drives the real scanner tick horizon decision against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [] })
  const { store, pool, drop } = await provisionStore('scan-parked-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-ancient', observedAt: '2026-07-01T08:00:00+08:00' })
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const first = await runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.ok(events.includes('workitem.parked'), 'horizon 终态必须发 workitem.parked')
    const parkedRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(parkedRow.state, 'parked')
    checkpoint.equal(parkedRow.parked_reason, 'horizon_exceeded')
    checkpoint.equal(parkedRow.pending_count, 1)
    const recheckDelay = parkedRow.next_scan_at.getTime() - Date.now()
    checkpoint.ok(recheckDelay > 6 * 24 * 60 * 60 * 1000 && recheckDelay < 8 * 24 * 60 * 60 * 1000, 'parked 的低频复查约 7 天')
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-fresh', observedAt: new Date().toISOString(), identity: 'local-identity-1', digest: 'digest-fresh' })
    await store.activateScanState(REPOSITORY_KEY)
    const second = await runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    checkpoint.equal(second.outcome, 'ok')
    const activeRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(activeRow.state, 'active', '存在窗口内新鲜未决的仓库不得 parking')
    checkpoint.equal(activeRow.pending_count, 2)
    checkpoint.equal(activeRow.parked_reason, null)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 粘滞 SCM 错误（401）→ blocked 并暴露原因码，下一 tick 重新评估', {
  category: 'unit', reason: 'Drives the real scanner tick sticky-error branch against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [], listStatus: 401 })
  const { store, pool, drop } = await provisionStore('scan-blocked-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.blocked, 1)
    const blockedRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(blockedRow.state, 'blocked')
    checkpoint.equal(blockedRow.parked_reason, 'authentication_failed', '粘滞错误的原因码必须显式暴露')
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.blocked, 1)
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'blocked')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 租约单实例护栏：另一持有者在租约期内被显式拒绝（not-holder），不产生任何扫描副作用', {
  category: 'unit', reason: 'Drives the real scanner tick lease CAS against a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7 })] })
  const { store, pool, drop } = await provisionStore('scan-lease-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const acquired = await store.acquireMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: 'other-instance', ttlMs: 5 * 60_000 })
    checkpoint.equal(acquired, true)
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const denied = await runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'second-instance' })
    checkpoint.equal(denied.outcome, 'not-holder', '租约被占时必须显式 not-holder')
    checkpoint.ok(events.includes('lease.denied'))
    checkpoint.ok(!events.includes('lease.acquired'))
    checkpoint.equal((await store.scanStateCounts()).active, 0)
    checkpoint.equal(stub.paths.length, 0)
    checkpoint.equal((await pool.query('select count(*)::int as count from maintenance_lease where holder = $1', ['other-instance'])).rows[0].count, 1, '被拒方不得改写持有者')
    await store.releaseMaintenanceLease({ component: SCAN_LEASE_COMPONENT, holder: 'other-instance' })
    const granted = await runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'second-instance' })
    checkpoint.equal(granted.outcome, 'ok')
    checkpoint.ok(events.includes('lease.acquired'))
    const leaseRows = (await pool.query('select holder from maintenance_lease where component = $1', [SCAN_LEASE_COMPONENT])).rows
    checkpoint.equal(leaseRows[0]!.holder, null, 'tick 结束必须释放租约')
  } finally {
    await drop()
    await stub.close()
  }
})

const expireScanBackoff = async (pool: Pool, repositoryKey: string): Promise<void> => {
  await pool.query("update attribution_scan_state set next_scan_at = now() - interval '1 second' where repository_key = $1", [repositoryKey])
}

caseTest('代码归因：周期扫描器（09 §3.4）· 预算触顶的 tick 不推进 last_scan_at：被跳过的 MR 在下一 tick 补齐，不被增量窗口漏掉', {
  category: 'unit', reason: 'Drives the real scanner tick budget path (discovery skips, scan state watermark) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const mrs = [7, 8, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs })
  const { store, pool, drop } = await provisionStore('scan-budget-watermark-test')
  try {
    for (const number of [7, 8, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 2)
    checkpoint.equal(first.computed, 2)
    checkpoint.ok(events.includes('workitem.backlog'), '预算触顶必须显式报告积压（不静默丢 MR）')
    checkpoint.equal(await store.getPullRequest(REPOSITORY_KEY, 9), undefined, '被跳过的 MR 尚未入库')
    const backlogRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(backlogRow.state, 'active', '不完整的扫描不得进入 quiet/parked 终态')
    checkpoint.equal(backlogRow.last_scan_at, null, '不完整的扫描不得推进水位（推进后增量窗口会漏掉被跳过的 MR）')
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 1)
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '被跳过的 MR 必须在续跑中入库')
    const doneRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(doneRow.state, 'quiet')
    checkpoint.ok(doneRow.last_scan_at !== null, '完整扫描才推进扫描水位')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 单条永久取数失败（详情 404）转隔离清单：不冻结整仓水位，同一上游版本不重发请求，变化后立即重试', {
  category: 'unit', reason: 'Drives the real scanner tick per-MR permanent fetch failure path (isolation list, watermark, bounded retry) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const detailMissing: number[] = [9]
  const mrs = [7, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs, detailMissing })
  const { store, pool, drop } = await provisionStore('scan-fetch-failure-isolated-test')
  try {
    for (const number of [7, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const detailRequests = () => stub.paths.filter(path => /^\/projects\/42\/merge_requests\/9$/.test(path)).length
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    checkpoint.ok(!events.includes('workitem.backlog'), '隔离的单条失败不是整轮不完整（水位照常推进）')
    checkpoint.equal(await store.getPullRequest(REPOSITORY_KEY, 9), undefined)
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason]),
      [[9, 'pull_request_not_found']],
      '永久失败必须进隔离清单（status 要能看到它）',
    )
    const isolatedRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(isolatedRow.state, 'active', '未决证据仍在（MR#9 未入库）：不得进 quiet/parked 终态')
    checkpoint.ok(isolatedRow.last_scan_at !== null, '一条坏 MR 不得冻结整仓水位')
    const before = detailRequests()
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 0)
    checkpoint.equal(detailRequests(), before, '隔离期内不得重发请求')
    detailMissing.length = 0
    mrs[1]!.updatedAt = '2026-10-22T08:00:00+08:00'
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const third = await tick()
    checkpoint.equal(third.outcome, 'ok')
    checkpoint.equal(third.discovered, 1)
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '恢复后被隔离的 MR 必须补齐入库')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '取数成功后必须从隔离清单移除')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 单条临时取数失败（详情 5xx）按 tick 立即重试：未到限不停放、水位不推进，恢复后补齐', {
  category: 'unit', reason: 'Drives the real scanner tick transient per-MR failure path (attempt accounting, watermark, immediate retry) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const detailUnavailable: number[] = [9]
  const mrs = [7, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs, detailUnavailable })
  const { store, pool, drop } = await provisionStore('scan-transient-failure-retry-test')
  try {
    for (const number of [7, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    checkpoint.ok(events.includes('workitem.backlog'), '可恢复失败必须显式报告 backlog（本轮没扫完）')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason, row.attempts]),
      [[9, 'scm_unavailable', 1]],
      '第一次可恢复失败只记账，不得停放为隔离条目（status 要能区分「等重试」与「已隔离」）',
    )
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).last_scan_at, null, '可恢复失败不推进水位：否则该 MR 会落在下一次增量窗口之外')
    detailUnavailable.length = 0
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 1)
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '临时失败恢复后必须补齐入库（不能被 7 天隔离窗口错过）')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '取数成功后必须从隔离清单移除')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 停放的隔离条目掉出增量窗口后仍按有界间隔重试：列表不列出也补齐入库', {
  category: 'unit', reason: 'Drives the real scanner tick isolated-list consumption outside the incremental listing window (bounded retry by number) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const detailMissing: number[] = [9]
  const listExclude: number[] = []
  const mrs = [7, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs, detailMissing, listExclude })
  const { store, pool, drop } = await provisionStore('scan-isolated-list-retry-test')
  try {
    for (const number of [7, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'active')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason]),
      [[9, 'pull_request_not_found']],
    )
    detailMissing.length = 0
    listExclude.push(9)
    await pool.query("update attribution_scan_skips set last_attempt_at = now() - interval '8 days'")
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 1, '到期隔离条目必须重新判定（不依赖列表再次列出来）')
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '到期重试成功后必须补齐入库')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '成功重试后必须从隔离清单移除')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 停放条目到期重试再次失败（可恢复原因）不改变停放分类：仍按有界间隔重试，恢复后补齐', {
  category: 'unit', reason: 'Drives the real scanner tick isolated-list state transition when an expired parked entry fails its retry with a recoverable reason (parking classification must survive) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const detailMissing: number[] = [9]
  const detailUnavailable: number[] = []
  const listExclude: number[] = []
  const mrs = [7, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs, detailMissing, detailUnavailable, listExclude })
  const { store, pool, drop } = await provisionStore('scan-isolated-retry-refail-test')
  try {
    for (const number of [7, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const expireIsolated = async (): Promise<void> => {
      await pool.query("update attribution_scan_skips set last_attempt_at = now() - interval '8 days'")
      await expireScanBackoff(pool, REPOSITORY_KEY)
    }
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason, row.attempts]),
      [[9, 'pull_request_not_found', 1]],
    )
    detailMissing.length = 0
    detailUnavailable.push(9)
    listExclude.push(9)
    await expireIsolated()
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 0, '重试失败不得算作发现')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason, row.attempts]),
      [[9, 'pull_request_not_found', 2]],
      '到期重试的可恢复失败只累计尝试次数，不得改写停放分类',
    )
    checkpoint.equal(await store.getPullRequest(REPOSITORY_KEY, 9), undefined, '重试失败不得留下半份入库')
    detailUnavailable.length = 0
    await expireIsolated()
    const third = await tick()
    checkpoint.equal(third.outcome, 'ok')
    checkpoint.equal(third.discovered, 1, '停放分类保留后，到期条目必须仍有重试入口')
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '再次到期重试成功后必须补齐入库')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '成功重试后必须从隔离清单移除')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 列表内到期重试失败（可恢复原因）不改写停放分类：掉出窗口后清单入口仍能补齐', {
  category: 'unit', reason: 'Drives the real scanner tick listing-path failure for an expired parked entry (user refresh lists it via the full window) and proves the parking classification survives so the isolated-list entry can still recover it, against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const detailMissing: number[] = [9]
  const detailUnavailable: number[] = []
  const listExclude: number[] = []
  const mrs = [7, 9].map(number => stubMr({ number, headSha: `commit-head-${number}`, commits: [`commit-head-${number}`] }))
  const stub = await stubCodeHub({ mrs, detailMissing, detailUnavailable, listExclude })
  const { store, pool, drop } = await provisionStore('scan-isolated-listing-refail-test')
  try {
    for (const number of [7, 9]) {
      await seedRepositoryAndEvidence(store, { commitSha: `commit-head-${number}`, observedAt: '2026-10-18T08:00:00+08:00', digest: `digest-head-${number}` })
    }
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const expireIsolated = async (): Promise<void> => {
      await pool.query("update attribution_scan_skips set last_attempt_at = now() - interval '8 days'")
      await expireScanBackoff(pool, REPOSITORY_KEY)
    }
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason, row.attempts]),
      [[9, 'pull_request_not_found', 1]],
    )
    detailMissing.length = 0
    detailUnavailable.push(9)
    await expireIsolated()
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 0, '列表内重试失败不得算作发现')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason, row.attempts]),
      [[9, 'pull_request_not_found', 2]],
      '列表内到期重试的可恢复失败只累计尝试次数，不得改写停放分类',
    )
    checkpoint.equal(await store.getPullRequest(REPOSITORY_KEY, 9), undefined, '重试失败不得留下半份入库')
    detailUnavailable.length = 0
    listExclude.push(9)
    await expireIsolated()
    const third = await tick()
    checkpoint.equal(third.outcome, 'ok')
    checkpoint.equal(third.discovered, 1, '停放分类保留后，清单重试入口必须仍然有效')
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 9)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '掉出窗口后清单入口必须补齐入库')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '成功重试后必须从隔离清单移除')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 判定期间并发入库的证据不被首轮判定误记为已覆盖：同 tick 重判以新证据落声明', {
  category: 'unit', reason: 'Drives the real scanner tick with evidence arriving between the claims read and the judgment commit (hooked DataStore) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head', 'commit-late'] })] })
  const { store, pool, drop } = await provisionStore('scan-concurrent-evidence-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    let late = true
    const hooked = Object.create(store) as CodeAttributionStore
    hooked.adoptionClaims = async (identities: string[], shas: string[]) => {
      const rows = await store.adoptionClaims(identities, shas)
      if (late) {
        late = false
        await store.putAdoption({
          userId: 'user-1',
          repositoryIdentity: 'local-identity-1',
          commit: { sha: 'commit-late', treeSha: 'tree-2' },
          observedAt: new Date().toISOString(), digest: 'digest-late-concurrent',
          items: [{
            path: 'src/a.ts', sessionId: 'session-2', turnId: 't1', toolCallId: 'tool-2', operation: 'modify',
            match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
            adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob-2',
          }],
          totals: { matchedFiles: 1, adoptedLines: 4, unmatchedStagedFiles: 0 },
        })
      }
      return rows
    }
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(hooked, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 2, '并发到达的证据必须落成声明')
    const coverage = (await pool.query(
      `select count(*)::int as covering from attribution_runs r, adoption_evidence e
       where r.number = 7 and r.source = 'commit' and e.commit_sha = 'commit-late'
         and r.evidence_snapshot is not null
         and r.evidence_identities @> to_jsonb(e.repository_identity::text)
         and pg_visible_in_snapshot((e.xmin::text)::xid8, r.evidence_snapshot::pg_snapshot)`,
    )).rows[0]!.covering as number
    checkpoint.equal(coverage, 1, '只有证据行对它可见的那次判定算覆盖（时间比较挡不住「事务开始早、提交晚」）')
    const runs = (await pool.query("select evidence_snapshot from attribution_runs where number = 7 and source = 'commit'")).rows
    checkpoint.equal(runs.length, 2, '首轮判定与追上并发证据的重判各产生一次 run')
    checkpoint.ok(runs.every(row => typeof row.evidence_snapshot === 'string'), '每次判定都必须落自己的证据快照')
    const settled = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(settled.state, 'quiet')
    checkpoint.equal(settled.pending_count, 0)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· v8 迁移前的存量 run（无证据快照）经一次 duplicate 重判刷新快照：证据不永久占据重判名额', {
  category: 'unit', reason: 'Drives the real scanner tick duplicate re-judgment and coverage refresh (v8 migration semantics) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })] })
  const { store, pool, drop } = await provisionStore('scan-duplicate-coverage-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.computed, 1)
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
    await pool.query("update attribution_runs set evidence_snapshot = null, evidence_identities = '[]'::jsonb where number = 7")
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 1, '同一 revision 的重判不重复写声明')
    const runs = (await pool.query("select evidence_snapshot, evidence_identities from attribution_runs where number = 7 and source = 'commit'")).rows
    checkpoint.equal(runs.length, 1, '相同 revision 的重判是 duplicate：不新增 run 行')
    checkpoint.ok(typeof runs[0]!.evidence_snapshot === 'string', '重判必须刷新证据快照（存量 run 的两列为空不算覆盖）')
    checkpoint.deepEqual(runs[0]!.evidence_identities, ['local-identity-1'], '重判必须刷新身份范围')
    const settled = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(settled.state, 'quiet', '存量证据一次重判后收敛，不再占据重判名额')
    checkpoint.equal(settled.pending_count, 0)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 列表分页到顶时保存续跑游标与本轮开始时刻：水位不动，下一 tick 从游标页接着列出更旧的区间', {
  category: 'unit', reason: 'Drives the real scanner tick pagination-cap path (cursor continuation, sweep start watermark, scan state) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const opened = [8, 9, 10, 11, 12, 13].map((number, index) => stubMr({
    number, state: 'opened', mergedAt: null, updatedAt: `2026-10-${String(20 - index).padStart(2, '0')}T08:00:00+08:00`,
  }))
  const merged = stubMr({ number: 7, updatedAt: '2026-10-02T08:00:00+08:00', mergedAt: '2026-10-02T08:00:00+08:00', headSha: 'commit-head', commits: ['commit-head'] })
  const stub = await stubCodeHub({ mrs: [...opened, merged], pageSize: 2 })
  const { store, pool, drop } = await provisionStore('scan-truncated-listing-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 0)
    checkpoint.ok(events.includes('workitem.backlog'), '分页截断必须显式报告积压')
    const truncatedRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(truncatedRow.state, 'active', '截断的扫描不得进入 quiet/parked 终态')
    checkpoint.equal(truncatedRow.last_scan_at, null, '没列出更旧的区间之前水位不得推进（否则那些区间永久漏检）')
    checkpoint.equal(truncatedRow.scan_cursor, '4', '续跑游标指向下一页，而不是回到第 1 页')
    checkpoint.ok(truncatedRow.scan_started_at !== null, '本轮开始时刻必须落库：扫完时水位推到这里')
    checkpoint.equal(stub.paths.filter(path => path === '/projects/42/isource/merge_requests').length, 3, '分页上限（3 页）到顶即停')
    checkpoint.equal(stub.paths.filter(path => /^\/projects\/42\/merge_requests\/\d+$/.test(path)).length, 0, '未合入条目在发现阶段被过滤：不为它们取数')
    await expireScanBackoff(pool, REPOSITORY_KEY)
    stub.paths.length = 0
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal(second.discovered, 1, '续跑必须列到更旧区间里的已合入 MR')
    const listing = stub.paths.filter(path => path === '/projects/42/isource/merge_requests')
    checkpoint.equal(listing.length, 1, '续跑只列出游标页（不满一页即止），不回到第 1 页')
    const doneRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(doneRow.state, 'quiet')
    checkpoint.equal(
      doneRow.last_scan_at?.getTime() ?? null,
      truncatedRow.scan_started_at?.getTime() ?? null,
      '整轮扫完才推进水位，且推进到**本轮开始时刻**（续跑期间合入的 MR 不会被越过）',
    )
    checkpoint.equal(doneRow.scan_cursor, '1', '扫完后游标复位')
    checkpoint.equal(doneRow.scan_started_at, null)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 窗口内最旧几页全是未合入 MR 时扫描仍能收尾：merged-only 过滤不参与分页水位', {
  category: 'unit', reason: 'Drives the real scanner tick with a window full of unmerged MRs (merged-only filtering moved to discovery) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const opened = [11, 12, 13, 14, 15, 16, 17, 18].map((number, index) => stubMr({
    number, state: 'opened', mergedAt: null, updatedAt: `2026-10-${String(20 - index).padStart(2, '0')}T08:00:00+08:00`,
  }))
  const stub = await stubCodeHub({ mrs: opened, pageSize: 2 })
  const { store, pool, drop } = await provisionStore('scan-unmerged-window-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-orphan', observedAt: new Date().toISOString(), digest: 'digest-orphan' })
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.examined, 0, '未合入条目在发现阶段被过滤：不进入判定')
    const truncatedRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(truncatedRow.scan_cursor, '4', '未合入条目照样消耗分页：游标必须前移')
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    const doneRow = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.ok(doneRow.last_scan_at !== null, '整轮扫完后水位必须推进')
    checkpoint.equal(doneRow.scan_cursor, '1')
    checkpoint.equal(stub.paths.filter(path => /^\/projects\/42\/merge_requests\/\d+$/.test(path)).length, 0, '未合入条目从不为它们取数')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 扫描水位取列表快照时刻而非 tick 结束时刻：执行期间合入的 MR 不被新水位越过', {
  category: 'unit', reason: 'Drives the real scanner tick watermark snapshot (scan start vs tick end) with a store hook against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })] })
  const { store, pool, drop } = await provisionStore('scan-watermark-snapshot-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const discovery: { finishedAt?: Date } = {}
    const hooked = Object.create(store) as CodeAttributionStore
    hooked.evidenceStaleMergedPullRequests = async (input: { repositoryKey: string; limit: number }) => {
      await new Promise(resolve => setTimeout(resolve, 80))
      discovery.finishedAt = new Date()
      return await store.evidenceStaleMergedPullRequests(input)
    }
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(hooked, stub.origin), observe }
    const first = await runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.computed, 1)
    const row = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(row.state, 'quiet')
    const finishedAt = discovery.finishedAt
    checkpoint.ok(finishedAt !== undefined, '桩必须被执行到')
    if (finishedAt !== undefined && row.last_scan_at !== null) {
      checkpoint.ok(finishedAt.getTime() - row.last_scan_at.getTime() >= 40, '水位必须是列表请求前的快照时刻，不能是 tick 结束时刻')
    }
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 已入库 MR 的刷新取数永久失败转隔离清单：沿用旧行落到 not_merged 门控，但不再冻结水位，恢复后补齐', {
  category: 'unit', reason: 'Drives the real scanner tick refresh-failure path for an already stored MR (not_merged gate, isolation list, scan state watermark) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stubMrOne = stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })
  const detailMissing: number[] = []
  const stub = await stubCodeHub({ mrs: [stubMrOne], detailMissing })
  const { store, pool, drop } = await provisionStore('scan-refresh-failure-isolated-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.computed, 1)
    const settled = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(settled.state, 'quiet')
    checkpoint.ok(settled.last_scan_at !== null)
    await pool.query("update pull_requests set merged_at = null where number = 7")
    stubMrOne.updatedAt = '2026-10-21T08:00:00+08:00'
    detailMissing.push(7)
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.ok(!events.includes('workitem.backlog'), '隔离的单条失败不算整轮不完整')
    const gated = await pool.query("select reasons from attribution_runs where number = 7 and source = 'commit' order by computed_at desc limit 1")
    checkpoint.ok((gated.rows[0]!.reasons as string[]).includes('not_merged'), '本次判定落到 not_merged 门控（库内仍是合入前的状态）')
    checkpoint.deepEqual(
      (await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).map(row => [row.number, row.reason]),
      [[7, 'pull_request_not_found']],
      '已入库 MR 的刷新取数永久失败同样进隔离清单',
    )
    const advanced = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(advanced.state, 'active', '证据仍未覆盖（库内 merged_at 为空）：不得进终态')
    checkpoint.ok(
      advanced.last_scan_at !== null && settled.last_scan_at !== null && advanced.last_scan_at.getTime() > settled.last_scan_at.getTime(),
      '隔离条目不得冻结水位（该 MR 由隔离清单与晚到证据重判继续追）',
    )
    detailMissing.length = 0
    stubMrOne.updatedAt = '2026-10-22T08:00:00+08:00'
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const third = await tick()
    checkpoint.equal(third.outcome, 'ok')
    const recovered = await store.getPullRequest(REPOSITORY_KEY, 7)
    checkpoint.ok(recovered !== undefined && recovered.merged_at !== null, '恢复后必须取到合入状态')
    checkpoint.equal((await store.scanSkips({ repositoryKey: REPOSITORY_KEY })).length, 0, '取数成功后必须从隔离清单移除')
    checkpoint.equal((await scanStateRow(pool, REPOSITORY_KEY)).state, 'quiet')
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· 映射晚到的身份整批证据不被旧 run 判成已覆盖：登记身份后重判追上', {
  category: 'unit', reason: 'Drives the real scanner tick identity-range coverage predicate (late repository mapping) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-other', 'commit-head'] })] })
  const { store, pool, drop } = await provisionStore('scan-late-identity-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-other', observedAt: '2026-10-18T08:00:00+08:00', digest: 'digest-other' })
    await store.putAdoption({
      userId: 'user-1',
      repositoryIdentity: 'local-identity-2',
      commit: { sha: 'commit-head', treeSha: 'tree-2' },
      observedAt: '2026-10-18T09:00:00+08:00', digest: 'digest-head-unmapped',
      items: [{
        path: 'src/a.ts', sessionId: 'session-2', turnId: 't1', toolCallId: 'tool-2', operation: 'modify',
        match: 'file_exact', evidenceQuality: 'exact', adoptedLines: 4, diffAddedLines: 4,
        adoptedRanges: [[1, 4]], stagedBlobSha: 'staged-blob-2',
      }],
      totals: { matchedFiles: 1, adoptedLines: 4, unmatchedStagedFiles: 0 },
    })
    const { observe } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.deepEqual(
      (await pool.query("select evidence_identities from attribution_runs where number = 7 and source = 'commit'")).rows.map(row => row.evidence_identities),
      [['local-identity-1']],
      'run 必须记录本次读取的身份范围',
    )
    const uncovered = (await pool.query(
      `select count(*)::int as covering from attribution_runs r, adoption_evidence e
       where r.number = 7 and r.source = 'commit' and e.commit_sha = 'commit-head'
         and r.evidence_identities @> to_jsonb(e.repository_identity::text)`,
    )).rows[0]!.covering as number
    checkpoint.equal(uncovered, 0, '身份范围之外的证据不得被旧 run 判成已覆盖')
    const firstState = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(firstState.pending_count, 0, '未映射身份的证据尚不在未决集合里（归属登记 join）')
    checkpoint.equal(firstState.state, 'quiet')
    await store.putRepository({
      localIdentity: 'local-identity-2', userId: 'user-1', repositoryKey: REPOSITORY_KEY,
      provider: 'codehub', connectionId: 'conn-1', host: 'codehub.example.test', apiPath: 'Div/Team/Repo',
      resolution: 'resolved', observedAt: '2026-10-19T08:00:00+08:00',
    })
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    checkpoint.equal((await store.currentFindings(REPOSITORY_KEY, 7)).length, 2, 'identity-2 的证据必须在重判后落成声明')
    const settled = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(settled.state, 'quiet', '映射晚到的证据被覆盖后自熄灭')
    checkpoint.equal(settled.pending_count, 0)
  } finally {
    await drop()
    await stub.close()
  }
})

caseTest('代码归因：周期扫描器（09 §3.4）· diff 取数失败的判定不算覆盖：证据保持未决，上游恢复后自动重判', {
  category: 'unit', reason: 'Drives the real scanner tick coverage predicate for an incomplete diff (line_completeness) against a loopback SCM stub and a schema-scoped test PostgreSQL; no runtime business flow through the host is exercised.',
  timeout: 60_000,
}, async () => {
  const diffMissing: number[] = [7]
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })], diffMissing })
  const { store, pool, drop } = await provisionStore('scan-partial-diff-coverage-test')
  try {
    await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', observedAt: '2026-10-18T08:00:00+08:00' })
    const { observe, events } = observingStub()
    const scanDeps: AttributionScanDeps = { ...fixtureDeps(store, stub.origin), observe }
    const tick = () => runAttributionScanTick(scanDeps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: 'tick-holder' })
    const first = await tick()
    checkpoint.equal(first.outcome, 'ok')
    checkpoint.equal(first.discovered, 1)
    const partial = await pool.query("select line_completeness from attribution_runs where number = 7 and source = 'commit'")
    checkpoint.equal(partial.rows[0]!.line_completeness, 'partial', 'diff 取数失败的判定只能是 partial')
    const pending = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(pending.state, 'active', '没有完整 diff 依据的判定不能把仓库推进 quiet')
    checkpoint.ok(pending.pending_count > 0, '证据必须保持未决')
    checkpoint.ok(!events.includes('workitem.quiet'), '未决集合非空时不得自熄灭')
    diffMissing.length = 0
    await expireScanBackoff(pool, REPOSITORY_KEY)
    const second = await tick()
    checkpoint.equal(second.outcome, 'ok')
    const settled = await scanStateRow(pool, REPOSITORY_KEY)
    checkpoint.equal(settled.state, 'quiet', 'diff 恢复后必须被自动补齐并收敛')
    checkpoint.equal(settled.pending_count, 0)
    const complete = await pool.query("select count(*)::int as complete from attribution_runs where number = 7 and source = 'commit' and line_completeness = 'complete'")
    checkpoint.equal(complete.rows[0]!.complete, 1, '恢复后必须落一次完整依据的判定')
  } finally {
    await drop()
    await stub.close()
  }
})

for (const dialect of ['postgres', ...analyticsDatabases] as const) {
  caseTest(`分析库 ${dialect} · 晚到证据触发重判，扫描租约、隔离和标定保持幂等`, {
    category: 'unit', reason: 'Exercises the storage contract against the real SQL store, a loopback SCM and isolated object storage.',
    timeout: 60_000,
  }, async () => {
    const tenant = randomUUID()
    const fixture = dialect === 'postgres' ? await provisionStore(tenant) : await provisionPortableCodeAttributionStore(dialect, tenant)
    const { store } = fixture
    const repositoryKey = REPOSITORY_KEY
    const userId = 'user-1'
    const stub = await stubCodeHub({ mrs: [stubMr({ commits: ['commit-head', 'commit-other'], updatedAt: new Date().toISOString() })] })
    try {
      const lease = { component: tenant, holder: 'first', ttlMs: 10_000 }
      checkpoint.equal(await store.acquireMaintenanceLease(lease), true)
      await store.releaseMaintenanceLease({ ...lease, holder: 'other' })
      checkpoint.equal(await store.acquireMaintenanceLease(lease), false)
      await store.releaseMaintenanceLease(lease)
      checkpoint.equal(await store.acquireMaintenanceLease({ ...lease, holder: 'other' }), true)
      await store.releaseMaintenanceLease({ ...lease, holder: 'other' })

      const skip = { repositoryKey, number: 7, reason: 'transient', seenUpdatedAt: null }
      checkpoint.equal((await store.recordScanSkip(skip)).attempts, 1)
      checkpoint.equal((await store.recordScanSkip(skip)).attempts, 2)
      checkpoint.equal((await store.recordScanSkip({ ...skip, seenUpdatedAt: new Date() })).attempts, 1)
      await store.clearScanSkip(skip)
      checkpoint.equal((await store.scanSkips(skip)).length, 0)

      const author = { name: 'worker', email: 'worker@example.invalid', at: '2026-01-01T00:00:00Z' }
      const commit = {
        repositoryIdentity: 'local-identity-1', userId, commit: { sha: 'commit-other', treeSha: 'tree' },
        author, committer: author, evidenceOrigin: 'live' as const, timeBasis: 'reflog' as const,
        observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 }, observedAt: '2026-01-03T00:00:00Z',
      }
      checkpoint.equal(await store.putCommit(commit), 'new')
      checkpoint.equal(await store.putCommit(commit), 'duplicate')
      await store.putCommit({ ...commit, observedAt: '2026-01-02T00:00:00Z', observation: { ...commit.observation, outcome: 'deferred' } })
      checkpoint.equal((await store.commitObservations([commit.repositoryIdentity], [commit.commit.sha]))[0]?.observation_outcome, 'matched')

      await seedRepositoryAndEvidence(store, { commitSha: 'commit-other', observedAt: new Date().toISOString() })
      const deps = { ...fixtureDeps(store, stub.origin), observe: observingStub().observe }
      const tick = () => runAttributionScanTick(deps, { componentId: SCAN_LEASE_COMPONENT, version: 'test', leaseHolder: tenant })
      checkpoint.equal((await tick()).discovered, 1)
      checkpoint.equal((await store.unresolvedEvidenceByRepository()).length, 0)
      checkpoint.equal((await store.scanStateCounts()).quiet, 1)

      await seedRepositoryAndEvidence(store, { commitSha: 'commit-head', sessionId: 'session-2', observedAt: '2026-01-01T00:00:00Z' })
      checkpoint.deepEqual(await store.evidenceStaleMergedPullRequests({ repositoryKey, limit: 3 }), [7])
      checkpoint.equal((await tick()).computed, 1)
      checkpoint.equal((await store.unresolvedEvidenceByRepository()).length, 0)
      checkpoint.equal((await tick()).examined, 0)
      checkpoint.equal((await store.sweepCandidates({ userId, repositoryKeys: [repositoryKey], windowDays: 3, limit: 1 }))[0]?.number, 7)
      const samples = await store.calibrationSamples({ userId, limit: 1, offset: 0 })
      const claims = samples[0]?.claims as Array<{ sessionId: string }>
      checkpoint.deepEqual(claims.sort((a, b) => a.sessionId.localeCompare(b.sessionId)), [
        { sessionId: 'session-1', path: 'src/a.ts', ranges: [] },
        { sessionId: 'session-2', path: 'src/a.ts', ranges: [[1, 4]] },
      ])
      const rows = await store.statsAttribution({
        from: '2020-01-01T00:00:00Z',
        to: '2100-01-01T00:00:00Z',
        userId,
        authorizedRepositoryKeys: [repositoryKey],
        ownedSessionIds: [],
      })
      checkpoint.equal(rows[0]?.commit_lines, 4)
      checkpoint.equal(rows[0]?.mrs, 1)
      checkpoint.equal((await store.statsAttribution({
        from: '2020-01-01T00:00:00Z',
        to: '2100-01-01T00:00:00Z',
        userId: 'other-user',
        authorizedRepositoryKeys: [],
        ownedSessionIds: [],
      })).length, 0)

      await store.upsertPullRequest({
        repositoryKey, pull: { number: 8, headSha: 'sha' }, changesDigest: 'digest', diffCompleteness: 'complete',
        diffState: 'available', diffObjectRef: null, diffSha256: null, diffSize: null, fetchState: 'ok', fetchError: null,
      })
      const finding = {
        sessionId: 'local', path: 'feature.ts', turnId: null, operation: 'modify', ranges: [[1, 2] as [number, number]],
        lineCount: 2, evidenceLevel: 'line_derived', evidenceQuality: 'derived',
      }
      const local = {
        repositoryKey, userId, number: 8, revision: 'local', headSha: 'sha', changesDigest: 'digest', thresholdSetId: 'test',
        summary: { sessions: 1, paths: 1, lines: 2, bands: {}, coverageHistogram: [] },
        findings: [{ ...finding, coverage: 1, scope: 'file' }], verdict: 'caused', totalAddedLines: 2,
      }
      checkpoint.deepEqual(await store.writeLocalAssociations(local), { outcome: 'new', superseded: 0 })
      checkpoint.deepEqual(await store.writeLocalAssociations(local), { outcome: 'duplicate', superseded: 0 })
      const snapshot = await store.currentEvidenceSnapshot()
      const judgement = {
        repositoryKey, userId, number: 8, revision: 'commit', evidenceReadAt: snapshot.at,
        evidenceSnapshot: snapshot.snapshot, evidenceIdentities: [commit.repositoryIdentity],
        decision: { verdict: 'caused', totalAddedLines: 2, attributedAddedLines: 2, attributedFiles: 1, totalFiles: 1,
          binaryFiles: 0, excludedFiles: 0, lineCompleteness: 'complete', coverageState: 'complete', actorState: 'unresolved',
          reasons: [], sessions: [{ sessionId: 'verified', lines: 2, files: 1, source: 'commit' }], scmRequests: 0 },
        findings: [{ ...finding, sessionId: 'verified', commitSha: 'sha', alignment: 'head_commit' }],
      }
      checkpoint.deepEqual(await store.writeCommitJudgement(judgement), { outcome: 'new', superseded: 1 })
      checkpoint.deepEqual(await store.writeCommitJudgement(judgement), { outcome: 'duplicate', superseded: 0 })
      checkpoint.deepEqual(await store.writeLocalAssociations(local), { conflict: 'commit_judgment_exists' })
      checkpoint.equal((await store.currentProjection(repositoryKey, 8))?.superseded_reason, 'commit_available')
      checkpoint.deepEqual((await store.currentFindings(repositoryKey, 8)).map(row => row.session_id), ['verified'])

      const contribution = {
        calibrationId: 'labels', algorithmVersion: 1, contributor: 'machine-a',
        grid: [{ coverageAccept: 0.7, tp: 1, fp: 0, fn: 0, tn: 1 }],
        samples: { mrs: 1, sessions: 1, blocks: 2, positives: 1, negatives: 1 },
      }
      await store.accumulateCalibration(contribution)
      await store.accumulateCalibration(contribution)
      await store.accumulateCalibration({ ...contribution, contributor: 'machine-b' })
      const calibration = await store.calibration('labels')
      checkpoint.equal(calibration?.grid[0]?.tp, 2)
      checkpoint.equal(calibration?.samples.mrs, 2)
      checkpoint.deepEqual(calibration?.contributors, ['machine-a', 'machine-b'])
    } finally {
      await stub.close()
      if ('drop' in fixture) await fixture.drop()
      else await fixture.close()
    }
  })
}

caseTest('codeAttributionServer 使用数据库对象正文，并强制身份归属、授权隔离与标定前置条件', {
  category: 'unit', reason: 'Exercises codeAttributionServer directly over PostgreSQL and a loopback SCM stub without objectStorage to verify DB diff storage, anti-hijack ownership, caller authorization, calibration blocks purpose, and calibration eligibility.',
  timeout: 60_000,
}, async () => {
  const tenant = `ca-srv-${randomUUID()}`
  const { database, pool, drop } = await provisionStore(tenant)
  const stub = await stubCodeHub({ mrs: [stubMr({ number: 7, headSha: 'commit-head', commits: ['commit-head'] })] })
  const tempDir = await mkdtemp(join(tmpdir(), 'ca-srv-cfg-'))
  const observed = observedTestContext('code-attribution-server-test')
  try {
    const connectionsFile = join(tempDir, 'scm-connections.json')
    await writeFile(connectionsFile, JSON.stringify([{
      id: 'conn-1',
      provider: 'codehub',
      api_url: stub.origin,
      token: 'stub-token',
      repository_hosts: ['codehub.example.test'],
      requests_per_second: 50,
      sync_window_days: 90,
    }]), 'utf8')
    await codeAttributionServer(observed.context, {
      database,
      dataDir: tempDir,
      secrets: { scmConnectionsFile: connectionsFile },
      config: { tenant },
    } as unknown as ServerPluginConfig)
    const service = observed.context.get(SCAN_LEASE_COMPONENT) as {
      call(input: unknown, principal?: BusinessPrincipal): Promise<Record<string, unknown>>
    }
    const owner: BusinessPrincipal = { subject: 'user-1', role: 'member', scopes: [] } as unknown as BusinessPrincipal
    const stranger: BusinessPrincipal = { subject: 'user-2', role: 'member', scopes: [] } as unknown as BusinessPrincipal
    const localIdentity = '1'.repeat(64)
    const author = { name: 'dev', email: 'dev@example.test', at: '2026-10-18T08:00:00Z' }

    const status = await service.call({ action: 'status' }, owner)
    checkpoint.equal(status.bodyTransport, 'database')
    checkpoint.equal(status.l1, 'ready')

    const repoPut = await service.call({
      action: 'repository.put',
      schema: 'repository/1.0',
      repositoryIdentity: localIdentity,
      remote: { host: 'codehub.example.test', path: 'Div/Team/Repo', urlKind: 'https' },
      remoteDigest: '2'.repeat(64),
      observedAt: '2026-10-01T08:00:00Z',
    }, owner)
    checkpoint.equal(repoPut.resolution, 'resolved')
    checkpoint.equal(repoPut.repositoryKey, REPOSITORY_KEY)

    const adoptionPayload = {
      action: 'adoption.put',
      schema: 'adoption-evidence/1.0',
      repositoryIdentity: localIdentity,
      commit: { sha: 'commit-head', treeSha: 'a'.repeat(40) },
      observedAt: '2026-10-18T08:00:00Z',
      digest: '3'.repeat(64),
      items: [{
        path: 'src/a.ts',
        sessionId: 'session-1',
        turnId: 't1',
        toolCallId: 'tool-1',
        operation: 'modify',
        match: 'file_exact',
        evidenceQuality: 'exact',
        adoptedLines: 4,
        diffAddedLines: 4,
        adoptedRanges: [[1, 4]],
        contentHash: '4'.repeat(64),
        stagedBlobSha: '5'.repeat(64),
      }],
      totals: { matchedFiles: 1, adoptedLines: 4, unmatchedStagedFiles: 0 },
    }
    const commitPayload = {
      action: 'commit.put',
      schema: 'commit/2.0',
      repositoryIdentity: localIdentity,
      commit: { sha: 'commit-head', treeSha: 'a'.repeat(40) },
      author,
      committer: author,
      observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
      evidenceOrigin: 'live',
      timeBasis: 'reflog',
      observedAt: '2026-10-18T08:00:00Z',
    }

    await checkpoint.rejects(
      service.call({ ...adoptionPayload, digest: '6'.repeat(64) }, stranger),
      /repository_identity_owned_by_another_user/,
    )
    await checkpoint.rejects(
      service.call(commitPayload, stranger),
      /repository_identity_owned_by_another_user/,
    )

    checkpoint.equal((await service.call(adoptionPayload, owner)).outcome, 'stored')
    checkpoint.equal((await service.call(commitPayload, owner)).outcome, 'stored')

    const runResult = await service.call({
      action: 'attribution.run',
      repositoryKey: REPOSITORY_KEY,
      number: 7,
      refresh: true,
    }, owner)
    checkpoint.equal(runResult.verdict, 'caused')

    const storedObjects = (await pool.query(
      "select body_base64 from object_registry where tenant = $1 and channel = 'diff-payload' and state = 'verified'",
      [tenant],
    )).rows
    checkpoint.equal(storedObjects.length, 1)
    checkpoint.ok(typeof storedObjects[0]!.body_base64 === 'string' && storedObjects[0]!.body_base64.length > 0)

    checkpoint.equal(((await service.call({ action: 'adoptions.list', limit: 10 }, owner)).items as unknown[]).length, 1)
    checkpoint.equal(((await service.call({ action: 'adoptions.list', limit: 10 }, stranger)).items as unknown[]).length, 0)
    checkpoint.equal(((await service.call({ action: 'attribution.list', limit: 10 }, owner)).items as unknown[]).length, 1)
    checkpoint.equal(((await service.call({ action: 'attribution.list', limit: 10 }, stranger)).items as unknown[]).length, 0)
    checkpoint.equal(((await service.call({ action: 'stats.attribution', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' }, owner)).items as unknown[]).length, 1)
    checkpoint.equal(((await service.call({ action: 'stats.attribution', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' }, stranger)).items as unknown[]).length, 0)

    checkpoint.equal((await service.call({ action: 'attribution.get', repositoryKey: REPOSITORY_KEY, number: 7 }, owner)).outcome, 'ok')
    await checkpoint.rejects(
      service.call({ action: 'attribution.get', repositoryKey: REPOSITORY_KEY, number: 7 }, stranger),
      /content_forbidden/,
    )
    const diff = await service.call({ action: 'attribution.diff', repositoryKey: REPOSITORY_KEY, number: 7, path: 'src/a.ts', mode: 'added' }, owner)
    checkpoint.equal(diff.eof, true)
    await checkpoint.rejects(
      service.call({ action: 'attribution.diff', repositoryKey: REPOSITORY_KEY, number: 7, path: 'src/a.ts', mode: 'added' }, stranger),
      /content_forbidden/,
    )

    await checkpoint.rejects(
      service.call({ action: 'attribution.blocks', repositoryKey: REPOSITORY_KEY, number: 7, purpose: 'associate' }, owner),
      /similarity_uncalibrated/,
    )
    await checkpoint.rejects(
      service.call({ action: 'attribution.blocks', repositoryKey: REPOSITORY_KEY, number: 7, purpose: 'calibration' }, stranger),
      /content_forbidden/,
    )
    const calBlocks = await service.call({
      action: 'attribution.blocks',
      repositoryKey: REPOSITORY_KEY,
      number: 7,
      purpose: 'calibration',
    }, owner)
    checkpoint.equal(calBlocks.eof, true)
    checkpoint.equal((calBlocks.blocks as unknown[]).length, 4)

    const recordedBlockRequests: Array<Record<string, unknown>> = []
    const client = new AttributionClient({
      dataDir: tempDir,
      transport: new Transport({ logger: silentLogger, serverComponentId: SCAN_LEASE_COMPONENT }),
      logger: silentLogger,
      sessionsRoot: async () => tempDir,
      pluginVersion: '1.0.0-test',
    })
    const calRun = await client.calibrate(async (_pluginId, raw) => {
      const request = (raw as { input: Record<string, unknown> }).input
      if (request.action === 'attribution.blocks') recordedBlockRequests.push(request)
      return await service.call(request, owner)
    }, { limit: 1, budgetMs: 5_000 })
    checkpoint.equal(calRun.outcome, 'nothing-to-do')
    checkpoint.equal(recordedBlockRequests.length, 1)
    checkpoint.equal(recordedBlockRequests[0]!.purpose, 'calibration')

    const calibrationPut = {
      action: 'similarityCalibration.put',
      algorithmVersion: 1,
      thresholdGrid: [{ coverageAccept: 0.6, tp: 10, fp: 0, fn: 0, tn: 10 }],
      samples: { mrs: 1, sessions: 1, blocks: 4, positives: 2, negatives: 2 },
      observedAt: '2026-10-20T08:00:00Z',
    }
    await checkpoint.rejects(service.call(calibrationPut, stranger), /calibration_forbidden/)
    checkpoint.equal((await service.call(calibrationPut, owner)).outcome, 'stored')
  } finally {
    await observed.context.fiber.dispose()
    await rm(tempDir, { recursive: true, force: true })
    await stub.close()
    await drop()
  }
})
