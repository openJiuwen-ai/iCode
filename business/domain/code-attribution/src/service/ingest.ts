// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdoptionInput } from './sql-core.js'
import { DEFAULT_PAGE_BYTES, MAX_LOCAL_ASSOCIATIONS, MAX_LOCAL_ASSOCIATION_SESSIONS, MAX_PAGE_BYTES } from './attribution.js'

export const fail: (status: number, message: string) => never = (status, message) => {
  throw Object.assign(new Error(message), { status })
}

export const UNIT_SCHEMA = {
  adoption: 'adoption-evidence/1.0',
  repository: 'repository/1.0',
  commit: 'commit/2.0',
} as const

export type UnitKind = keyof typeof UNIT_SCHEMA

export function inspectUnitSchema(value: unknown, kind: UnitKind): { schema: string; supported: boolean } {
  if (typeof value !== 'string' || !value) fail(400, `${kind} unit must declare schema (supported: ${UNIT_SCHEMA[kind]})`)
  return { schema: value, supported: value === UNIT_SCHEMA[kind] }
}

const object = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${field} must be an object`)
  return value as Record<string, unknown>
}

const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value || value.length > max) fail(400, `${field} must be a non-empty string of at most ${max} characters`)
  return value
}

const optionalText = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined
  return text(value, field, max)
}

const int = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(400, `${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

const optionalInt = (value: unknown, field: string, min: number, max: number): number | undefined => {
  if (value === undefined || value === null) return undefined
  return int(value, field, min, max)
}

const array = (value: unknown, field: string, max: number): unknown[] => {
  if (!Array.isArray(value)) fail(400, `${field} must be an array`)
  if (value.length > max) fail(400, `${field} must contain at most ${max} entries`)
  return value
}

const SHA = /^[a-f0-9]{64}$/
const HEX40 = /^[a-f0-9]{40}$/
const HEX64 = /^[a-f0-9]{64}$/
const REPOSITORY_KEY = /^[a-z0-9][a-z0-9._/-]{0,255}$/
const IDENTITY64 = /^[a-f0-9]{64}$/

const sha256 = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SHA.test(value)) fail(400, `${field} must be a lowercase sha256 hex digest`)
  return value
}

const sha256Loose = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !(HEX40.test(value) || HEX64.test(value))) {
    fail(400, `${field} must be a 40 or 64 character hex digest`)
  }
  return value
}

export const repositoryKeyOf = (value: unknown, field = 'repositoryKey'): string => {
  if (typeof value !== 'string' || !REPOSITORY_KEY.test(value)) fail(400, `${field} must be a lowercase repository key`)
  return value
}

export const identityOf = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !IDENTITY64.test(value)) fail(400, `${field} must be a lowercase sha256 hex digest`)
  return value
}

export function checkedAdoptionPut(input: Record<string, unknown>, userId: string): AdoptionInput {
  const commit = object(input.commit, 'commit')
  const totals = object(input.totals ?? {}, 'totals')
  const items = array(input.items, 'items', 200).map((item, index) => {
    const record = object(item, `items[${index}]`)
    const match = text(record.match, `items[${index}].match`, 32)
    if (!['file_exact', 'line_partial'].includes(match)) fail(400, `items[${index}].match must be file_exact or line_partial`)
    const quality = text(record.evidenceQuality, `items[${index}].evidenceQuality`, 32)
    if (!['exact', 'derived'].includes(quality)) fail(400, `items[${index}].evidenceQuality must be exact or derived`)
    const ranges = array(record.adoptedRanges ?? [], `items[${index}].adoptedRanges`, 5_000).map((range, position) => {
      if (!Array.isArray(range) || range.length !== 2) fail(400, `items[${index}].adoptedRanges[${position}] must be [start, end]`)
      const start = int(range[0], `items[${index}].adoptedRanges[${position}][0]`, 1, Number.MAX_SAFE_INTEGER)
      const end = int(range[1], `items[${index}].adoptedRanges[${position}][1]`, start, Number.MAX_SAFE_INTEGER)
      return [start, end]
    })
    const adoptedLines = int(record.adoptedLines, `items[${index}].adoptedLines`, 0, Number.MAX_SAFE_INTEGER)
    const diffAddedLines = optionalInt(record.diffAddedLines, `items[${index}].diffAddedLines`, 0, Number.MAX_SAFE_INTEGER)
    if (diffAddedLines !== undefined && adoptedLines > diffAddedLines) fail(400, `items[${index}]: adoptedLines exceeds diffAddedLines`)
    const timePrecision = optionalText(record.timePrecision, `items[${index}].timePrecision`, 16)
    if (timePrecision !== undefined && !['mutation', 'session'].includes(timePrecision)) {
      fail(400, `items[${index}].timePrecision must be mutation or session`)
    }
    const turnId = optionalText(record.turnId, `items[${index}].turnId`, 128)
    const toolCallId = optionalText(record.toolCallId, `items[${index}].toolCallId`, 128)
    const operation = optionalText(record.operation, `items[${index}].operation`, 32)
    const deferredReason = optionalText(record.deferredReason, `items[${index}].deferredReason`, 128)
    return {
      path: text(record.path, `items[${index}].path`, 1024),
      sessionId: text(record.sessionId, `items[${index}].sessionId`, 128),
      ...(turnId === undefined ? {} : { turnId }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(operation === undefined ? {} : { operation }),
      match,
      evidenceQuality: quality,
      adoptedLines,
      ...(diffAddedLines === undefined ? {} : { diffAddedLines }),
      adoptedRanges: ranges,
      contentHash: sha256Loose(record.contentHash, `items[${index}].contentHash`),
      stagedBlobSha: sha256Loose(record.stagedBlobSha, `items[${index}].stagedBlobSha`),
      ...(deferredReason === undefined ? {} : { deferredReason }),
      ...(timePrecision === undefined ? {} : { timePrecision: timePrecision as 'mutation' | 'session' }),
    }
  })
  const parentSha = optionalText(commit.parentSha, 'commit.parentSha', 64)
  return {
    userId,
    repositoryIdentity: sha256(input.repositoryIdentity, 'repositoryIdentity'),
    commit: {
      sha: text(commit.sha, 'commit.sha', 64),
      ...(parentSha === undefined ? {} : { parentSha }),
      treeSha: text(commit.treeSha, 'commit.treeSha', 64),
    },
    observedAt: text(input.observedAt, 'observedAt', 64),
    digest: sha256(input.digest, 'digest'),
    items,
    totals: {
      matchedFiles: int(totals.matchedFiles ?? items.length, 'totals.matchedFiles', 0, 1_000_000),
      adoptedLines: int(totals.adoptedLines ?? 0, 'totals.adoptedLines', 0, Number.MAX_SAFE_INTEGER),
      unmatchedStagedFiles: int(totals.unmatchedStagedFiles ?? 0, 'totals.unmatchedStagedFiles', 0, 1_000_000),
    },
  }
}

export function checkedPaging(input: Record<string, unknown>, defaultLimit = 50): { limit: number; offset: number } {
  const limit = optionalInt(input.limit, 'limit', 1, 200) ?? defaultLimit
  const cursor = optionalText(input.pageCursor, 'pageCursor', 512)
  const offset = cursor === undefined ? 0 : Number.parseInt(Buffer.from(cursor, 'base64url').toString('utf8'), 10)
  if (!Number.isInteger(offset) || offset < 0) fail(400, 'pageCursor is not a valid cursor')
  return { limit, offset }
}

export const cursorFor = (offset: number): string | undefined =>
  (offset > 0 ? Buffer.from(String(offset)).toString('base64url') : undefined)

export function checkedRepositoryPut(input: Record<string, unknown>): {
  repositoryIdentity: string
  remote: { host: string; path: string; urlKind: 'https' | 'ssh' }
  remoteDigest: string
  observedAt: string
} {
  const remote = object(input.remote, 'remote')
  const urlKind = text(remote.urlKind, 'remote.urlKind', 16)
  if (!['https', 'ssh'].includes(urlKind)) fail(400, 'remote.urlKind must be https or ssh')
  return {
    repositoryIdentity: identityOf(input.repositoryIdentity, 'repositoryIdentity'),
    remote: {
      host: text(remote.host, 'remote.host', 255).toLowerCase().replace(/\.$/, ''),
      path: text(remote.path, 'remote.path', 1024),
      urlKind: urlKind as 'https' | 'ssh',
    },
    remoteDigest: identityOf(input.remoteDigest, 'remoteDigest'),
    observedAt: text(input.observedAt, 'observedAt', 64),
  }
}

export function checkedCommitPut(input: Record<string, unknown>): {
  repositoryIdentity: string
  commit: { sha: string; parentSha?: string; treeSha: string }
  author: { name: string; email: string; at: string }
  committer: { name: string; email: string; at: string }
  observation: { outcome: string; candidatesChecked: number; changedPaths: number; reason?: string }
  evidenceOrigin: 'live' | 'backfill'
  timeBasis: 'reflog' | 'committer'
  observedAt: string
} {
  const commit = object(input.commit, 'commit')
  const actor = (value: unknown, field: string) => {
    const record = object(value, field)
    return {
      name: text(record.name, `${field}.name`, 512),
      email: text(record.email, `${field}.email`, 512),
      at: text(record.at, `${field}.at`, 64),
    }
  }
  const observation = object(input.observation, 'observation')
  const outcome = text(observation.outcome, 'observation.outcome', 32)
  if (!['matched', 'no_match', 'no_candidates', 'deferred'].includes(outcome)) {
    fail(400, 'observation.outcome must be matched, no_match, no_candidates or deferred')
  }
  const evidenceOrigin = text(input.evidenceOrigin, 'evidenceOrigin', 16)
  if (!['live', 'backfill'].includes(evidenceOrigin)) fail(400, 'evidenceOrigin must be live or backfill')
  const timeBasis = text(input.timeBasis, 'timeBasis', 16)
  if (!['reflog', 'committer'].includes(timeBasis)) fail(400, 'timeBasis must be reflog or committer')
  const parentSha = optionalText(commit.parentSha, 'commit.parentSha', 64)
  const reason = optionalText(observation.reason, 'observation.reason', 512)
  return {
    repositoryIdentity: identityOf(input.repositoryIdentity, 'repositoryIdentity'),
    commit: {
      sha: text(commit.sha, 'commit.sha', 64),
      ...(parentSha === undefined ? {} : { parentSha }),
      treeSha: text(commit.treeSha, 'commit.treeSha', 64),
    },
    author: actor(input.author, 'author'),
    committer: actor(input.committer, 'committer'),
    observation: {
      outcome,
      candidatesChecked: int(observation.candidatesChecked ?? 0, 'observation.candidatesChecked', 0, 1_000_000),
      changedPaths: int(observation.changedPaths ?? 0, 'observation.changedPaths', 0, 1_000_000),
      ...(reason === undefined ? {} : { reason }),
    },
    evidenceOrigin: evidenceOrigin as 'live' | 'backfill',
    timeBasis: timeBasis as 'reflog' | 'committer',
    observedAt: text(input.observedAt, 'observedAt', 64),
  }
}

export function checkedLocalAssociationsPut(input: Record<string, unknown>): {
  repositoryKey: string
  number: number
  headSha: string
  changesDigest: string
  algorithmVersion: number
  thresholdSetId: string
  source: 'local_session'
  producer: { clientVersion: string; pluginVersion: string }
  associations: Array<{
    sessionId: string
    turnId?: string
    path: string
    operation?: 'create' | 'modify' | 'delete' | 'move'
    mrRanges: Array<[number, number]>
    mrLines: number
    sessionBlock: { path: string; lineStart: number; lineEnd: number; scope: 'changed_lines' | 'post_image' }
    coverage: number
    sharedGrams: number
    mrGrams: number
    sessionGrams: number
    band: 'accepted' | 'weak'
  }>
  summary: { sessions: number; paths: number; lines: number; bands: Record<string, number>; coverageHistogram: number[] }
  observedAt: string
} {
  const source = text(input.source, 'source', 32)
  if (source !== 'local_session') fail(400, 'source must be local_session')
  const associations = array(input.associations, 'associations', MAX_LOCAL_ASSOCIATIONS)
  if (!associations.length) fail(400, 'associations must not be empty：没有强相关会话时应当「取消归因」而不是上报空结果')
  const parsed = associations.map((entry, index) => {
    const record = object(entry, `associations[${index}]`)
    const band = text(record.band, `associations[${index}].band`, 16)
    if (!['accepted', 'weak'].includes(band)) fail(400, `associations[${index}].band must be accepted or weak`)
    const block = object(record.sessionBlock, `associations[${index}].sessionBlock`)
    const scope = text(block.scope, `associations[${index}].sessionBlock.scope`, 32)
    if (!['changed_lines', 'post_image'].includes(scope)) {
      fail(400, `associations[${index}].sessionBlock.scope must be changed_lines or post_image`)
    }
    const mrRanges = array(record.mrRanges ?? [], `associations[${index}].mrRanges`, 5_000).map((range, position) => {
      if (!Array.isArray(range) || range.length !== 2) fail(400, `associations[${index}].mrRanges[${position}] must be [start, end]`)
      const start = int(range[0], `associations[${index}].mrRanges[${position}][0]`, 1, Number.MAX_SAFE_INTEGER)
      const end = int(range[1], `associations[${index}].mrRanges[${position}][1]`, start, Number.MAX_SAFE_INTEGER)
      return [start, end] as [number, number]
    })
    const mrLines = int(record.mrLines, `associations[${index}].mrLines`, 0, Number.MAX_SAFE_INTEGER)
    const expected = mrRanges.reduce((sum, [start, end]) => sum + (end - start + 1), 0)
    if (mrLines !== expected) fail(400, `associations[${index}].mrLines 与区间不一致（${mrLines} != ${expected}）`)
    const coverage = record.coverage
    if (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
      fail(400, `associations[${index}].coverage must be between 0 and 1`)
    }
    const sharedGrams = int(record.sharedGrams, `associations[${index}].sharedGrams`, 0, Number.MAX_SAFE_INTEGER)
    const mrGrams = int(record.mrGrams, `associations[${index}].mrGrams`, 0, Number.MAX_SAFE_INTEGER)
    if (sharedGrams > mrGrams) fail(400, `associations[${index}].sharedGrams 大于 mrGrams`)
    const turnId = optionalText(record.turnId, `associations[${index}].turnId`, 128)
    const operation = optionalText(record.operation, `associations[${index}].operation`, 32)
    return {
      sessionId: text(record.sessionId, `associations[${index}].sessionId`, 128),
      ...(turnId === undefined ? {} : { turnId }),
      path: text(record.path, `associations[${index}].path`, 1024),
      ...(operation === undefined ? {} : { operation: operation as 'create' | 'modify' | 'delete' | 'move' }),
      mrRanges,
      mrLines,
      sessionBlock: {
        path: text(block.path, `associations[${index}].sessionBlock.path`, 1024),
        lineStart: int(block.lineStart, `associations[${index}].sessionBlock.lineStart`, 1, Number.MAX_SAFE_INTEGER),
        lineEnd: int(block.lineEnd, `associations[${index}].sessionBlock.lineEnd`, 1, Number.MAX_SAFE_INTEGER),
        scope: scope as 'changed_lines' | 'post_image',
      },
      coverage,
      sharedGrams,
      mrGrams,
      sessionGrams: int(record.sessionGrams, `associations[${index}].sessionGrams`, 0, Number.MAX_SAFE_INTEGER),
      band: band as 'accepted' | 'weak',
    }
  })
  const sessions = new Set(parsed.map(entry => entry.sessionId))
  if (sessions.size > MAX_LOCAL_ASSOCIATION_SESSIONS) fail(400, `单次上报的会话数不得超过 ${MAX_LOCAL_ASSOCIATION_SESSIONS}`)
  const summary = object(input.summary, 'summary')
  const bands = object(summary.bands ?? {}, 'summary.bands')
  const histogram = array(summary.coverageHistogram ?? [], 'summary.coverageHistogram', 21)
  if (histogram.length !== 21) fail(400, 'summary.coverageHistogram 必须是 21 个 0.05 一档的桶')
  const producer = object(input.producer, 'producer')
  return {
    repositoryKey: repositoryKeyOf(input.repositoryKey),
    number: int(input.number, 'number', 1, 100_000_000),
    headSha: text(input.headSha, 'headSha', 64),
    changesDigest: text(input.changesDigest, 'changesDigest', 128),
    algorithmVersion: int(input.algorithmVersion, 'algorithmVersion', 1, 1_000),
    thresholdSetId: text(input.thresholdSetId, 'thresholdSetId', 128),
    source: 'local_session',
    producer: {
      clientVersion: text(producer.clientVersion, 'producer.clientVersion', 128),
      pluginVersion: text(producer.pluginVersion, 'producer.pluginVersion', 128),
    },
    associations: parsed,
    summary: {
      sessions: int(summary.sessions ?? sessions.size, 'summary.sessions', 0, 1_000),
      paths: int(summary.paths ?? new Set(parsed.map(entry => entry.path)).size, 'summary.paths', 0, 1_000),
      lines: int(summary.lines ?? parsed.reduce((sum, entry) => sum + entry.mrLines, 0), 'summary.lines', 0, Number.MAX_SAFE_INTEGER),
      bands: Object.fromEntries(Object.entries(bands).map(([key, value]) => [key, int(value, `summary.bands.${key}`, 0, 1_000_000)])),
      coverageHistogram: histogram.map((value, index) => int(value, `summary.coverageHistogram[${index}]`, 0, 1_000_000)),
    },
    observedAt: text(input.observedAt, 'observedAt', 64),
  }
}

export function checkedPullRequestRef(input: Record<string, unknown>): { repositoryKey: string; number: number } {
  return {
    repositoryKey: repositoryKeyOf(input.repositoryKey),
    number: int(input.number, 'number', 1, 100_000_000),
  }
}

export function checkedDiffRequest(input: Record<string, unknown>): { path: string; mode: 'full' | 'added'; cursor?: string; maxBytes?: number } {
  const mode = text(input.mode ?? 'full', 'mode', 16)
  if (!['full', 'added'].includes(mode)) fail(400, 'mode must be full or added')
  const cursor = optionalText(input.cursor, 'cursor', 512)
  const maxBytes = optionalInt(input.maxBytes, 'maxBytes', 4 * 1024, MAX_PAGE_BYTES)
  return {
    path: text(input.path, 'path', 1024),
    mode: mode as 'full' | 'added',
    ...(cursor === undefined ? {} : { cursor }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  }
}

export function checkedBlocksRequest(input: Record<string, unknown>): { purpose: 'associate' | 'calibration'; cursor?: string; maxBytes: number } {
  let purpose: 'associate' | 'calibration' = 'associate'
  if (input.purpose !== undefined) {
    if (input.purpose !== 'associate' && input.purpose !== 'calibration') {
      fail(400, 'purpose must be associate or calibration')
    }
    purpose = input.purpose
  }
  const cursor = optionalText(input.cursor, 'cursor', 512)
  let maxBytes = DEFAULT_PAGE_BYTES
  if (input.maxBytes !== undefined) {
    if (typeof input.maxBytes !== 'number' || !Number.isFinite(input.maxBytes)) {
      fail(400, 'maxBytes must be a finite number')
    }
    maxBytes = Math.max(4 * 1024, Math.min(Math.trunc(input.maxBytes), MAX_PAGE_BYTES))
  }
  return {
    purpose,
    ...(cursor === undefined ? {} : { cursor }),
    maxBytes,
  }
}

export function checkedCalibrationPut(input: Record<string, unknown>): {
  algorithmVersion: number
  thresholdGrid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
  samples: { mrs: number; sessions: number; blocks: number; positives: number; negatives: number }
  observedAt: string
} {
  const grid = array(input.thresholdGrid, 'thresholdGrid', 64).map((entry, index) => {
    const record = object(entry, `thresholdGrid[${index}]`)
    const coverageAccept = record.coverageAccept
    if (typeof coverageAccept !== 'number' || !Number.isFinite(coverageAccept) || coverageAccept < 0 || coverageAccept > 1) {
      fail(400, `thresholdGrid[${index}].coverageAccept must be between 0 and 1`)
    }
    return {
      coverageAccept,
      tp: int(record.tp, `thresholdGrid[${index}].tp`, 0, Number.MAX_SAFE_INTEGER),
      fp: int(record.fp, `thresholdGrid[${index}].fp`, 0, Number.MAX_SAFE_INTEGER),
      fn: int(record.fn, `thresholdGrid[${index}].fn`, 0, Number.MAX_SAFE_INTEGER),
      tn: int(record.tn, `thresholdGrid[${index}].tn`, 0, Number.MAX_SAFE_INTEGER),
    }
  })
  if (!grid.length) fail(400, 'thresholdGrid must not be empty')
  const samples = object(input.samples, 'samples')
  return {
    algorithmVersion: int(input.algorithmVersion, 'algorithmVersion', 1, 1_000),
    thresholdGrid: grid,
    samples: {
      mrs: int(samples.mrs ?? 0, 'samples.mrs', 0, Number.MAX_SAFE_INTEGER),
      sessions: int(samples.sessions ?? 0, 'samples.sessions', 0, Number.MAX_SAFE_INTEGER),
      blocks: int(samples.blocks ?? 0, 'samples.blocks', 0, Number.MAX_SAFE_INTEGER),
      positives: int(samples.positives ?? 0, 'samples.positives', 0, Number.MAX_SAFE_INTEGER),
      negatives: int(samples.negatives ?? 0, 'samples.negatives', 0, Number.MAX_SAFE_INTEGER),
    },
    observedAt: text(input.observedAt, 'observedAt', 64),
  }
}
