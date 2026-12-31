// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'

export const ALGORITHM_VERSION = 1
export const MAX_BLOCK_LINES = 60
export const MIN_TAIL_LINES = 5
export const K_GRAM = 3
export const MIN_CONTENT_LENGTH = 4

export interface SimilarityPolicy {
  state: 'calibrated' | 'uncalibrated'
  thresholdSetId?: string
  algorithmVersion: number
  minMrGrams?: number
  minSharedGrams?: number
  coverageAccept?: number
  coverageAcceptPostImage?: number
  coverageWeak?: number
  uniqueMargin?: number
  maxCandidateSessions?: number
  windowDays?: number
}

export interface ParameterizedPolicy extends SimilarityPolicy {
  minMrGrams: number
  minSharedGrams: number
  coverageAccept: number
  coverageAcceptPostImage: number
  coverageWeak: number
  uniqueMargin: number
  maxCandidateSessions: number
  windowDays: number
}

const REQUIRED_PARAMETERS = ['minMrGrams', 'minSharedGrams', 'coverageAccept', 'coverageAcceptPostImage', 'coverageWeak', 'uniqueMargin', 'maxCandidateSessions', 'windowDays'] as const

export function requireParameters(policy: SimilarityPolicy): ParameterizedPolicy {
  for (const key of REQUIRED_PARAMETERS) {
    if (policy[key] === undefined || policy[key] === null) throw new Error(`similarityPolicy 不完整：缺少 ${key}（阈值只能由服务端下发）`)
  }
  return policy as ParameterizedPolicy
}

export interface CalibratedPolicy extends ParameterizedPolicy {
  state: 'calibrated'
  thresholdSetId: string
}

export function requireCalibrated(policy: SimilarityPolicy): CalibratedPolicy {
  if (policy.state !== 'calibrated') throw new Error('similarity_uncalibrated：服务端尚未标定阈值，按设计不产出本地判据')
  if (typeof policy.thresholdSetId !== 'string' || !policy.thresholdSetId) throw new Error('similarityPolicy 不完整：缺少 thresholdSetId')
  return requireParameters(policy) as CalibratedPolicy
}

export function normalizeLines(text: string): Array<{ text: string; blank: boolean }> {
  return text.split('\n').map(raw => {
    const trimmed = raw.replace(/\r$/, '').trim().replace(/\s+/g, ' ')
    return { text: trimmed, blank: trimmed.length < MIN_CONTENT_LENGTH }
  })
}

export interface Block {
  lineStart: number
  lineEnd: number
  effectiveLines: number
  grams: Set<string>
}

export function buildBlocks(text: string): Block[] {
  const lines = normalizeLines(text)
  const blocks: Block[] = []
  let current: { start: number; end: number; effective: number; grams: Set<string> } | undefined
  let window: string[] = []
  const push = (): void => {
    if (current && current.effective >= MIN_TAIL_LINES) {
      blocks.push({ lineStart: current.start, lineEnd: current.end, effectiveLines: current.effective, grams: current.grams })
    }
    current = undefined
    window = []
  }
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1
    if (line.blank) { window = []; continue }
    if (!current || current.effective >= MAX_BLOCK_LINES) {
      push()
      current = { start: lineNumber, end: lineNumber, effective: 0, grams: new Set<string>() }
    }
    current.end = lineNumber
    current.effective += 1
    window.push(line.text)
    if (window.length > K_GRAM) window = window.slice(-K_GRAM)
    if (window.length === K_GRAM) current.grams.add(window.join('\u0000'))
  }
  push()
  return blocks
}

export type Band = 'accepted' | 'weak' | 'rejected' | 'ambiguous' | 'tooShort'

export interface MatchResult {
  band: Band
  coverage: number
  sharedGrams: number
  mrGrams: number
  sessionGrams: number
  sessionBlock?: Block
}

export function matchBlock(input: {
  mrBlock: MrBlock
  sessionText: string
  policy: ParameterizedPolicy
  scope: 'changed_lines' | 'post_image'
}): MatchResult {
  const mrGrams = input.mrBlock.grams.size
  const sessionBlocks = buildBlocks(input.sessionText)
  let best: { coverage: number; shared: number; block: Block } | undefined
  for (const block of sessionBlocks) {
    let shared = 0
    for (const gram of input.mrBlock.grams) if (block.grams.has(gram)) shared += 1
    const coverage = mrGrams === 0 ? 0 : shared / mrGrams
    if (!best || coverage > best.coverage) best = { coverage, shared, block }
  }
  if (!best || !sessionBlocks.length) {
    return { band: 'rejected', coverage: 0, sharedGrams: 0, mrGrams, sessionGrams: 0 }
  }
  const acceptLine = input.scope === 'post_image' ? input.policy.coverageAcceptPostImage : input.policy.coverageAccept
  const base = { coverage: best.coverage, sharedGrams: best.shared, mrGrams, sessionGrams: best.block.grams.size, sessionBlock: best.block }
  if (mrGrams < input.policy.minMrGrams) return { band: 'tooShort', ...base }
  if (best.shared < input.policy.minSharedGrams) return { band: 'rejected', ...base }
  if (best.coverage >= acceptLine) return { band: 'accepted', ...base }
  if (best.coverage >= input.policy.coverageWeak) return { band: 'weak', ...base }
  return { band: 'rejected', ...base }
}

export interface CandidateSession {
  sessionId: string
  repositoryIdentities: string[]
  contentPath: string
  turnId?: string
  path: string
  operation?: 'create' | 'modify' | 'delete' | 'move'
  hasBeforeHash: boolean
}

export interface MrBlock {
  path: string
  lineStart: number
  lineEnd: number
  grams: Set<string>
  text: string
}

export function mrBlocksFromLines(lines: Array<{ path: string; newLine: number; text: string }>): MrBlock[] {
  const byPath = new Map<string, Array<{ newLine: number; text: string }>>()
  for (const line of lines) {
    const list = byPath.get(line.path) ?? []
    list.push({ newLine: line.newLine, text: line.text })
    byPath.set(line.path, list)
  }
  const blocks: MrBlock[] = []
  for (const [path, rows] of byPath) {
    const sorted = [...rows].sort((left, right) => left.newLine - right.newLine)
    let run: Array<{ newLine: number; text: string }> = []
    const flush = (): void => {
      if (!run.length) return
      const text = run.map(row => row.text).join('\n')
      for (const block of buildBlocks(text)) {
        blocks.push({
          path,
          lineStart: run[block.lineStart - 1]!.newLine,
          lineEnd: run[block.lineEnd - 1]!.newLine,
          grams: block.grams,
          text: run.slice(block.lineStart - 1, block.lineEnd).map(row => row.text).join('\n'),
        })
      }
      run = []
    }
    for (const row of sorted) {
      const last = run[run.length - 1]
      if (last && row.newLine !== last.newLine + 1) flush()
      run.push(row)
    }
    flush()
  }
  return blocks.sort((left, right) => left.path.localeCompare(right.path) || left.lineStart - right.lineStart)
}

export interface AssociationDraft {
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
}

export interface ScreeningResult {
  associations: AssociationDraft[]
  bands: { accepted: number; weak: number; rejected: number; ambiguous: number; tooShort: number }
  coverageHistogram: number[]
  failures: { sessionId: string; path: string; reason: string }[]
  candidates: number
}

export async function screen(input: {
  blocks: MrBlock[]
  sessions: CandidateSession[]
  candidateLocalIdentities: string[]
  policy: CalibratedPolicy
  readContent?: (path: string) => Promise<string>
}): Promise<ScreeningResult> {
  const identities = new Set(input.candidateLocalIdentities)
  const eligible = input.sessions.filter(session => session.repositoryIdentities.some(identity => identities.has(identity)))
  const grouped = new Map<string, MrBlock[]>()
  for (const block of input.blocks) {
    const list = grouped.get(block.path) ?? []
    list.push(block)
    grouped.set(block.path, list)
  }
  const bands = { accepted: 0, weak: 0, rejected: 0, ambiguous: 0, tooShort: 0 }
  const histogram = new Array<number>(21).fill(0)
  const accepted: AssociationDraft[] = []
  const failures: ScreeningResult['failures'] = []
  const read = input.readContent ?? (async (path: string) => await readFile(path, 'utf8'))
  const contentCache = new Map<string, string | undefined>()

  for (const session of eligible) {
    let text = contentCache.get(session.contentPath)
    if (text === undefined && !contentCache.has(session.contentPath)) {
      text = await read(session.contentPath).catch((error: unknown) => {
        failures.push({ sessionId: session.sessionId, path: session.path, reason: error instanceof Error ? error.message : String(error) })
        return undefined
      })
      contentCache.set(session.contentPath, text)
    }
    if (text === undefined) continue
    const scope: 'changed_lines' | 'post_image' = session.hasBeforeHash ? 'changed_lines' : 'post_image'
    for (const block of grouped.get(session.path) ?? []) {
      const result = matchBlock({ mrBlock: block, sessionText: text, policy: input.policy, scope })
      bands[result.band] += 1
      histogram[Math.min(20, Math.floor(result.coverage * 20))]! += 1
      if (result.band !== 'accepted' || !result.sessionBlock) continue
      accepted.push({
        sessionId: session.sessionId,
        ...(session.turnId === undefined ? {} : { turnId: session.turnId }),
        path: session.path,
        ...(session.operation === undefined ? {} : { operation: session.operation }),
        mrRanges: [[block.lineStart, block.lineEnd]],
        mrLines: block.lineEnd - block.lineStart + 1,
        sessionBlock: { path: session.path, lineStart: result.sessionBlock.lineStart, lineEnd: result.sessionBlock.lineEnd, scope },
        coverage: result.coverage,
        sharedGrams: result.sharedGrams,
        mrGrams: result.mrGrams,
        sessionGrams: result.sessionGrams,
        band: 'accepted',
      })
    }
  }

  return { associations: mergeAdjacent(accepted), bands, coverageHistogram: histogram, failures, candidates: eligible.length }
}

export function mergeAdjacent(associations: AssociationDraft[]): AssociationDraft[] {
  const byKey = new Map<string, AssociationDraft[]>()
  for (const association of associations) {
    const key = `${association.sessionId}\u0000${association.path}`
    const list = byKey.get(key) ?? []
    list.push(association)
    byKey.set(key, list)
  }
  const merged: AssociationDraft[] = []
  for (const list of byKey.values()) {
    const sorted = [...list].sort((left, right) => left.mrRanges[0]![0] - right.mrRanges[0]![0])
    let current = sorted[0]!
    for (const next of sorted.slice(1)) {
      const lastRange = current.mrRanges[current.mrRanges.length - 1]!
      const nextRange = next.mrRanges[0]!
      if (nextRange[0] <= lastRange[1] + 1) {
        lastRange[1] = Math.max(lastRange[1], nextRange[1])
        current.mrLines = current.mrRanges.reduce((sum, [start, end]) => sum + (end - start + 1), 0)
        current.coverage = Math.max(current.coverage, next.coverage)
        current.sharedGrams = Math.max(current.sharedGrams, next.sharedGrams)
        current.mrGrams = Math.max(current.mrGrams, next.mrGrams)
        current.sessionGrams = Math.max(current.sessionGrams, next.sessionGrams)
        continue
      }
      merged.push(current)
      current = next
    }
    merged.push(current)
  }
  return merged
}
