// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  AssociateOutcome, AttributionDetailResult, AttributionListResult, AttributionRefreshResult, AttributionVerdict,
  BlocksPageResult, CalibrationResult, DiffPageResult, SimilarityPolicyView,
} from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { relativeToRoot, resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import {
  ALGORITHM_VERSION, matchBlock, mergeAdjacent, mrBlocksFromLines, requireCalibrated, requireParameters, screen,
  type AssociationDraft, type CandidateSession,
} from './local-similarity.js'
import { mapContainingRepositories, RepositoryIdentityError } from '@icode-teams/internal-data-tools/repository-discovery'
import { captureSession, listSessionDirectories, type SourceCaptureInput, type SourceCaptureResult } from '@icode-teams/internal-data-tools/icode-session'
import type { Transport } from './transport.js'

export interface AttributionLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface AttributionClientOptions {
  captureSource?: (input: SourceCaptureInput, call: ManagedCall) => Promise<SourceCaptureResult>
  dataDir: string
  transport: Transport
  logger: AttributionLogger
  sessionsRoot: (call?: ManagedCall) => Promise<string | undefined>
  pluginVersion: string
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`服务端应答缺少 ${field}`)
  return value as Record<string, unknown>
}

function asPolicy(value: unknown): SimilarityPolicyView {
  const record = asRecord(value, 'similarityPolicy')
  const state = record.state === 'calibrated' ? 'calibrated' : 'uncalibrated'
  const algorithmVersion = typeof record.algorithmVersion === 'number' ? record.algorithmVersion : ALGORITHM_VERSION
  const numbers = ['minMrGrams', 'minSharedGrams', 'coverageAccept', 'coverageAcceptPostImage', 'coverageWeak', 'uniqueMargin', 'maxCandidateSessions', 'windowDays'] as const
  const policy: SimilarityPolicyView = {
    state,
    algorithmVersion,
    ...(typeof record.thresholdSetId === 'string' ? { thresholdSetId: record.thresholdSetId } : {}),
  }
  for (const key of numbers) if (typeof record[key] === 'number') policy[key] = record[key] as number
  return policy
}

export class AttributionBlocked extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AttributionBlocked'
    this.code = code
  }
}

export class AttributionClient {
  private readonly options: AttributionClientOptions

  constructor(options: AttributionClientOptions) {
    this.options = options
  }

  async list(call: Parameters<Transport['attribution']>[0], input: { repositoryKey?: string; verdict?: string; source?: string; from?: string; to?: string; pageCursor?: string; limit?: number }): Promise<AttributionListResult> {
    const response = await this.options.transport.attribution(call, { action: 'attribution.list', ...input })
    return {
      items: Array.isArray(response.items) ? response.items as AttributionListResult['items'] : [],
      ...(typeof response.nextCursor === 'string' ? { nextCursor: response.nextCursor } : {}),
      repositoryAuthority: Array.isArray(response.repositoryAuthority) ? response.repositoryAuthority as string[] : [],
    }
  }

  async refresh(call: Parameters<Transport['attribution']>[0], input: { repositoryKey?: string; verdict?: string; source?: string; from?: string; to?: string; limit?: number; budgetMs?: number; windowDays?: number }): Promise<AttributionRefreshResult> {
    const response = await this.options.transport.attribution(call, { action: 'attribution.refresh', ...input })
    const sweep = (response.sweep ?? {}) as Record<string, unknown>
    return {
      items: Array.isArray(response.items) ? response.items as AttributionListResult['items'] : [],
      ...(typeof response.nextCursor === 'string' ? { nextCursor: response.nextCursor } : {}),
      repositoryAuthority: Array.isArray(response.repositoryAuthority) ? response.repositoryAuthority as string[] : [],
      sweep: {
        discovered: typeof sweep.discovered === 'number' ? sweep.discovered : 0,
        examined: typeof sweep.examined === 'number' ? sweep.examined : 0,
        computed: typeof sweep.computed === 'number' ? sweep.computed : 0,
        remaining: typeof sweep.remaining === 'number' ? sweep.remaining : 0,
        skipped: Array.isArray(sweep.skipped) ? sweep.skipped as Array<{ number: number; reason: string }> : [],
      },
    }
  }

  async detail(call: Parameters<Transport['attribution']>[0], repositoryKey: string, number: number): Promise<AttributionDetailResult> {
    const response = await this.options.transport.attribution(call, { action: 'attribution.get', repositoryKey, number })
    const pullRequest = asRecord(response.pullRequest, 'pullRequest')
    const run = asRecord(response.run, 'run')
    return {
      pullRequest: { repositoryKey, number, diffState: String(pullRequest.diffState ?? 'unknown'), ...pullRequest } as AttributionDetailResult['pullRequest'],
      run: run as unknown as AttributionDetailResult['run'],
      files: Array.isArray(response.files) ? response.files as AttributionDetailResult['files'] : [],
      sessions: (response.sessions ?? { mine: [], others: { declarations: 0, lines: 0 } }) as AttributionDetailResult['sessions'],
      similarityPolicy: asPolicy(response.similarityPolicy),
      precondition: asRecord(response.precondition, 'precondition') as unknown as AttributionDetailResult['precondition'],
      candidateLocalIdentities: Array.isArray(response.candidateLocalIdentities) ? response.candidateLocalIdentities as string[] : [],
      ...(Array.isArray(response.reasons) ? { reasons: response.reasons as string[] } : {}),
    }
  }

  async locate(call: Parameters<Transport['attribution']>[0], url: string): Promise<AttributionDetailResult & { repositoryKey: string; number: number }> {
    const response = await this.options.transport.attribution(call, { action: 'attribution.locate', url })
    const reasons = Array.isArray(response.reasons) ? response.reasons as string[] : []
    const repositoryKey = typeof response.repositoryKey === 'string' ? response.repositoryKey : ''
    const number = typeof response.number === 'number' ? response.number : 0
    if (!repositoryKey || !number) throw new AttributionBlocked(reasons[0] ?? 'pull_request_url_invalid', reasons.join(', ') || '服务端未返回可用的 repositoryKey/number')
    const detail = await this.detail(call, repositoryKey, number)
    return { ...detail, repositoryKey, number, ...(reasons.length ? { reasons } : {}) }
  }

  async diff(call: Parameters<Transport['attribution']>[0], input: { repositoryKey: string; number: number; path: string; mode: 'full' | 'added'; cursor?: string; maxBytes?: number }): Promise<DiffPageResult> {
    const response = await this.options.transport.attribution(call, { action: 'attribution.diff', ...input })
    return response as unknown as DiffPageResult
  }

  async pullBlocks(
    call: Parameters<Transport['attribution']>[0],
    repositoryKey: string,
    number: number,
    cursor: string | undefined,
    maxBytes: number,
    purpose?: 'calibration' | 'associate',
  ): Promise<BlocksPageResult> {
    const response = await this.options.transport.attribution(call, {
      action: 'attribution.blocks',
      repositoryKey,
      number,
      maxBytes,
      ...(purpose === undefined ? {} : { purpose }),
      ...(cursor === undefined ? {} : { cursor }),
    })
    return {
      blocks: Array.isArray(response.blocks) ? response.blocks as BlocksPageResult['blocks'] : [],
      ...(typeof response.cursor === 'string' ? { cursor: response.cursor } : {}),
      eof: response.eof === true,
      remaining: (response.remaining ?? { files: 0, bytes: 0 }) as BlocksPageResult['remaining'],
      bytes: typeof response.bytes === 'number' ? response.bytes : 0,
    }
  }

  async candidateSessions(candidateLocalIdentities: string[], windowDays: number, maxSessions: number, call?: ManagedCall): Promise<{ sessions: CandidateSession[]; failures: { sessionId: string; reason: string }[] }> {
    const sessionsRoot = await this.options.sessionsRoot(call)
    if (!sessionsRoot) throw new Error('未配置会话根目录（iCode 会话根）：无法做本地筛选')
    const identities = new Set(candidateLocalIdentities)
    const directories = await listSessionDirectories(sessionsRoot)
    const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000
    const scored: Array<{ name: string; mtime: number }> = []
    for (const name of directories) {
      const info = await stat(join(sessionsRoot, name, 'session.json')).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (info && info.mtimeMs >= cutoff) scored.push({ name, mtime: info.mtimeMs })
    }
    scored.sort((left, right) => right.mtime - left.mtime)
    const sessions: CandidateSession[] = []
    const failures: { sessionId: string; reason: string }[] = []
    const repositoryCache = new Map<string, RepositoryIdentity | undefined>()
    for (const entry of scored.slice(0, maxSessions)) {
      try {
        const input = { sessionsRoot, sessionId: entry.name, generation: 0 }
        const captured = this.options.captureSource && call ? await this.options.captureSource(input, call) : await captureSession(input)
        if ('pending' in captured) { failures.push({ sessionId: entry.name, reason: 'Source capture is pending' }); continue }
        if ('revoked' in captured) continue
        if ('failure' in captured) { failures.push({ sessionId: entry.name, reason: captured.failure }); continue }
        const { index } = captured
        const mapped = await mapContainingRepositories(index.mutations.map(mutation => mutation.path))
        const repositoryOfRoot = new Map<string, RepositoryIdentity | undefined>()
        for (const root of mapped.roots) {
          let repository = repositoryCache.get(root)
          if (repository === undefined && !repositoryCache.has(root)) {
            try {
              repository = await resolveRepository(root)
            } catch (error) {
              if (!(error instanceof RepositoryIdentityError)) throw error
              repository = undefined
            }
            repositoryCache.set(root, repository)
          }
          repositoryOfRoot.set(root, repository)
        }
        for (const mutation of index.mutations) {
          if (!mutation.afterHash || !mutation.contentPath) continue
          const root = mapped.byPath.get(mutation.path)
          const repository = root === undefined ? undefined : repositoryOfRoot.get(root)
          if (!repository || !identities.has(repository.identity)) continue
          const relative = await relativeToRoot(repository.root, mutation.path)
          if (!relative) continue
          sessions.push({
            sessionId: index.sessionId,
            repositoryIdentities: [repository.identity],
            contentPath: mutation.contentPath,
            path: relative,
            ...(mutation.turnId === undefined ? {} : { turnId: mutation.turnId }),
            ...(mutation.operation === 'create' || mutation.operation === 'modify' || mutation.operation === 'delete' || mutation.operation === 'move'
              ? { operation: mutation.operation } : {}),
            hasBeforeHash: mutation.beforeHash !== undefined,
          })
        }
      } catch (error) {
        failures.push({ sessionId: entry.name, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return { sessions, failures }
  }

  async associate(call: Parameters<Transport['attribution']>[0], input: { url: string; budgetMs: number; cursor?: string }): Promise<AssociateOutcome> {
    const deadline = Date.now() + input.budgetMs
    let located: AttributionDetailResult & { repositoryKey: string; number: number }
    try {
      located = await this.locate(call, input.url)
    } catch (error) {
      if (error instanceof AttributionBlocked) return { outcome: 'blocked', reason: error.code, detail: error.message }
      return { outcome: 'blocked', reason: 'locate_failed', detail: error instanceof Error ? error.message : String(error) }
    }
    if (!located.precondition.eligible) {
      return {
        outcome: 'blocked',
        reason: 'commit_judgment_exists',
        detail: `该 MR 已有 sha 判据（verdict=${located.precondition.verdict}，覆盖=${located.precondition.coverageState}），按设计不做本地补录`,
      }
    }
    if (located.similarityPolicy.state !== 'calibrated') {
      return { outcome: 'blocked', reason: 'similarity_uncalibrated', detail: '服务端尚未标定相似度阈值：本轮不产出本地判据（「运行本机标定」仍可用）' }
    }
    const policy = requireCalibrated(located.similarityPolicy)

    const lines: Array<{ path: string; newLine: number; text: string }> = []
    let cursor = input.cursor
    let finished = false
    while (Date.now() < deadline) {
      const page = await this.pullBlocks(call, located.repositoryKey, located.number, cursor, 128 * 1024)
      for (const block of page.blocks) lines.push({ path: block.path, newLine: block.newLine, text: block.text })
      if (page.eof) { finished = true; break }
      cursor = page.cursor
      if (cursor === undefined) { finished = false; break }
    }
    if (!finished) {
      return {
        outcome: 'interrupted',
        repositoryKey: located.repositoryKey,
        number: located.number,
        cursor: cursor ?? '',
        remaining: { files: 0, bytes: 0 },
      }
    }

    const blocks = mrBlocksFromLines(lines)
    const candidates = await this.candidateSessions(located.candidateLocalIdentities, policy.windowDays, policy.maxCandidateSessions, call)
    const screened = await screen({ blocks, sessions: candidates.sessions, candidateLocalIdentities: located.candidateLocalIdentities, policy })
    this.options.logger.info('code-attribution.screened', {
      blocks: blocks.length,
      sessions: screened.candidates,
      bands: screened.bands,
      failures: screened.failures.length,
    })
    const accepted = screened.associations.filter(association => association.band === 'accepted')
    if (!accepted.length) {
      return {
        outcome: 'cancelled',
        repositoryKey: located.repositoryKey,
        number: located.number,
        reason: '本地没有与该 MR 修改内容强相关的会话，未产生归因结论',
        candidates: screened.candidates,
        screened: blocks.length,
        bands: screened.bands,
        failures: screened.failures,
      }
    }
    const associationDrafts: AssociationDraft[] = mergeAdjacent(accepted)
    const summary = summarize(associationDrafts, screened.bands, screened.coverageHistogram)
    const response = await this.options.transport.attribution(call, {
      action: 'localAssociations.put',
      repositoryKey: located.repositoryKey,
      number: located.number,
      headSha: located.pullRequest.headSha,
      changesDigest: located.pullRequest.changesDigest,
      algorithmVersion: policy.algorithmVersion,
      thresholdSetId: policy.thresholdSetId,
      source: 'local_session',
      producer: { clientVersion: this.options.pluginVersion, pluginVersion: this.options.pluginVersion },
      associations: associationDrafts,
      summary,
      observedAt: new Date().toISOString(),
    })
    const verdict: AttributionVerdict = response.verdict === 'caused' || response.verdict === 'partially_caused'
      || response.verdict === 'not_caused' || response.verdict === 'undetermined'
      ? response.verdict
      : 'undetermined'
    return {
      outcome: 'associated',
      repositoryKey: located.repositoryKey,
      number: located.number,
      sessions: summary.sessions,
      lines: summary.lines,
      verdict,
      superseded: typeof response.superseded === 'number' ? response.superseded : 0,
    }
  }

  async calibrate(call: Parameters<Transport['attribution']>[0], input: { limit: number; budgetMs: number }): Promise<CalibrationResult> {
    const deadline = Date.now() + input.budgetMs
    const samples = await this.options.transport.attribution(call, { action: 'attribution.calibrationSamples', limit: input.limit })
    const base = requireParameters(asPolicy(samples.similarityPolicy))
    const items = Array.isArray(samples.items) ? samples.items as Array<Record<string, unknown>> : []
    if (!items.length) return { outcome: 'nothing-to-do', samples: 0, state: base.state, contributors: 0 }
    const thresholds = [0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9]
    const grid = thresholds.map(coverageAccept => ({ coverageAccept, tp: 0, fp: 0, fn: 0, tn: 0 }))
    const counters = { mrs: 0, sessions: 0, blocks: 0, positives: 0, negatives: 0 }
    for (const item of items) {
      if (Date.now() >= deadline) break
      const repositoryKey = String(item.repositoryKey ?? '')
      const number = Number(item.number ?? 0)
      if (!repositoryKey || !number) continue
      const claimed = Array.isArray(item.claimedRanges) ? item.claimedRanges as Array<{ path: string; ranges: Array<[number, number]> }> : []
      const sessionIds = new Set(Array.isArray(item.sessionIds) ? item.sessionIds as string[] : [])
      if (!sessionIds.size) continue
      const detail = await this.detail(call, repositoryKey, number)
      const pulled = await this.pullAllBlocks(call, repositoryKey, number, deadline, 'calibration')
      if (!pulled.finished) continue
      const candidates = await this.candidateSessions(detail.candidateLocalIdentities, base.windowDays, base.maxCandidateSessions, call)
      const relevant = candidates.sessions.filter(session => sessionIds.has(session.sessionId))
      if (!relevant.length) continue
      const contentBySession = new Map<string, string>()
      for (const session of relevant) {
        const key = `${session.sessionId}\u0000${session.path}`
        if (contentBySession.has(key)) continue
        try {
          contentBySession.set(key, await readFile(session.contentPath, 'utf8'))
        } catch (error) {
          candidates.failures.push({ sessionId: session.sessionId, reason: `${session.path}: ${error instanceof Error ? error.message : String(error)}` })
        }
      }
      counters.mrs += 1
      counters.sessions += new Set(relevant.map(session => session.sessionId)).size
      const blocks = mrBlocksFromLines(pulled.lines)
      counters.blocks += blocks.length
      for (const block of blocks) {
        for (const session of relevant.filter(candidate => candidate.path === block.path)) {
          const text = contentBySession.get(`${session.sessionId}\u0000${session.path}`)
          if (text === undefined) continue
          const scope: 'changed_lines' | 'post_image' = session.hasBeforeHash ? 'changed_lines' : 'post_image'
          const matched = matchBlock({ mrBlock: block, sessionText: text, policy: base, scope })
          const label = claimed.some(entry => entry.path === block.path && entry.ranges.some(([start, end]) => block.lineStart >= start && block.lineEnd <= end))
          if (label) counters.positives += 1
          else counters.negatives += 1
          for (const entry of grid) {
            const predicted = matched.band !== 'tooShort' && matched.coverage >= entry.coverageAccept
            if (predicted && label) entry.tp += 1
            else if (predicted && !label) entry.fp += 1
            else if (!predicted && label) entry.fn += 1
            else entry.tn += 1
          }
        }
      }
    }
    if (!counters.mrs) return { outcome: 'nothing-to-do', samples: 0, state: base.state, contributors: 0 }
    const response = await this.options.transport.attribution(call, {
      action: 'similarityCalibration.put',
      algorithmVersion: ALGORITHM_VERSION,
      thresholdGrid: grid,
      samples: counters,
      observedAt: new Date().toISOString(),
    })
    return {
      outcome: 'reported',
      samples: counters.mrs,
      state: typeof response.state === 'string' ? response.state : 'collecting',
      contributors: typeof response.contributors === 'number' ? response.contributors : 0,
      ...(typeof response.thresholdSetId === 'string' && response.thresholdSetId ? { thresholdSetId: response.thresholdSetId } : {}),
    }
  }

  private async pullAllBlocks(
    call: Parameters<Transport['attribution']>[0],
    repositoryKey: string,
    number: number,
    deadline: number,
    purpose?: 'calibration' | 'associate',
  ): Promise<{ lines: Array<{ path: string; newLine: number; text: string }>; finished: boolean }> {
    const lines: Array<{ path: string; newLine: number; text: string }> = []
    let cursor: string | undefined
    while (Date.now() < deadline) {
      const page = await this.pullBlocks(call, repositoryKey, number, cursor, 128 * 1024, purpose)
      for (const block of page.blocks) lines.push({ path: block.path, newLine: block.newLine, text: block.text })
      if (page.eof) return { lines, finished: true }
      if (page.cursor === undefined) return { lines, finished: false }
      cursor = page.cursor
    }
    return { lines, finished: false }
  }
}

export function summarize(
  associations: AssociationDraft[],
  bands: { accepted: number; weak: number; rejected: number; ambiguous: number; tooShort: number },
  histogram: number[],
): {
  sessions: number
  paths: number
  lines: number
  bands: { accepted: number; weak: number; rejected: number; ambiguous: number; tooShort: number }
  coverageHistogram: number[]
} {
  return {
    sessions: new Set(associations.map(association => association.sessionId)).size,
    paths: new Set(associations.map(association => association.path)).size,
    lines: associations.reduce((sum, association) => sum + association.mrLines, 0),
    bands,
    coverageHistogram: histogram,
  }
}

export { matchBlock, screen }
