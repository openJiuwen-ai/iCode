// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { canonical, checkedDeliveryRelease } from './contracts/index.js'
import type { DeliveryRelease, DeliveryReleaseInput, QualityLink, ReleaseReadinessSnapshotInput } from './contracts/index.js'
import {
  evaluateReleaseReadiness,
  graphDiffFromVersionRefreshPlan,
  listMainCommitsBetween,
  loadComponentTiers,
  mergeComponentGraphResults,
  runComponentGraphRanges,
  type ComponentGraphResult,
  type MergedPrInput,
  type RunEvidenceRecord,
  type VersionRefreshPlanLike,
} from './impact.js'

const execFileAsync = promisify(execFile)

interface VersionsSnapshot {
  deliveryVersion: string
  clientVersion: string
  serverVersion: string
  components: Record<string, string>
}

interface GitCommitRow {
  sha: string
  date: string
  subject: string
}

export interface RepositoryRunReference extends RunEvidenceRecord {
  runId?: string
}

export interface ExportRepositoryReleasesOptions {
  root?: string
  sourceId: string
  repository: string
  limit?: number
  readinessCount?: number
  includeHeadCandidate?: boolean
  runs?: readonly RepositoryRunReference[]
  noGraph?: boolean
}

export interface ExportRepositoryReleasesResult {
  releases: DeliveryReleaseInput[]
  readinessList: ReleaseReadinessSnapshotInput[]
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

function parseCommitLines(raw: string): GitCommitRow[] {
  return raw
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const [sha = '', date = '', ...rest] = line.split('\x1f')
      return { sha, date, subject: rest.join('\x1f').trim() }
    })
    .filter(row => Boolean(row.sha && row.date))
}

function extractPrFromSubject(subject: string): { prNumber: number; title: string } | null {
  const mergeMatch = /^Merge pull request #(\d+) from \S+/.exec(subject)
  if (mergeMatch) {
    return { prNumber: Number(mergeMatch[1]), title: subject }
  }
  const squashMatch = /\(#(\d+)\)\s*$/.exec(subject)
  if (squashMatch) {
    return { prNumber: Number(squashMatch[1]), title: subject }
  }
  return null
}

function bumpPatchCandidate(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!match) return `${version}-rc`
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}-rc`
}

function diffVersionsComponents(from: VersionsSnapshot | undefined, to: VersionsSnapshot | undefined): string[] {
  if (!from || !to) return []
  const changed: string[] = []
  for (const [comp, ver] of Object.entries(to.components)) {
    if (from.components[comp] !== ver) changed.push(comp)
  }
  return changed.sort()
}

const COMMIT_REF_PATTERN = /^[0-9a-f]{40}\^?$/i

export function isValidCommitCheckOutput(raw: string): boolean {
  const line = raw.replace(/\r?\n$/, '')
  return /^[0-9a-f]{40} commit \d+$/.test(line)
}

export async function commitExists(root: string, sha: string): Promise<boolean> {
  if (!COMMIT_REF_PATTERN.test(sha)) return false
  const out = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd: root,
    input: `${sha}^{commit}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return isValidCommitCheckOutput(out)
}

function labelMentionsPr(label: string, prNumber: number): boolean {
  return new RegExp(`(^|[^0-9])#${prNumber}([^0-9]|$)`).test(label)
}

export function readinessIdOf(readiness: ReleaseReadinessSnapshotInput): string {
  return createHash('sha256').update(canonical(readiness)).digest('hex')
}

export async function readVersionsAt(root: string, sha: string): Promise<VersionsSnapshot | null> {
  const listed = (await git(root, ['ls-tree', '-r', '--name-only', sha, '--', 'engineering/release/versions.json'])).trim()
  if (!listed) return null
  const raw = await git(root, ['show', `${sha}:engineering/release/versions.json`])
  const parsed = JSON.parse(raw) as Partial<VersionsSnapshot>
  if (!parsed.deliveryVersion || !parsed.clientVersion || !parsed.serverVersion || !parsed.components) return null
  return parsed as VersionsSnapshot
}

export async function isAncestorCommit(root: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!COMMIT_REF_PATTERN.test(ancestor) || !COMMIT_REF_PATTERN.test(descendant)) return false
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: root,
    stdio: 'ignore',
  })
  if (result.error) throw result.error
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error(`git merge-base --is-ancestor exited with status ${String(result.status)}`)
}

export interface ResolvedAutoBaseline {
  fromCommit: string
  fromLabel: string
  targetVersion: string
  source: 'teams-prod' | 'versions-anchor'
  note: string
}

export async function resolveAutoBaseline(options: {
  root: string
  toCommit: string
  releases?: readonly DeliveryRelease[]
}): Promise<ResolvedAutoBaseline | null> {
  const resolvedTo = (await git(options.root, ['rev-parse', options.toCommit])).trim()
  const targetSnapshot = await readVersionsAt(options.root, resolvedTo)
  const targetVersion = targetSnapshot?.deliveryVersion

  if (options.releases?.length) {
    const prodReleases = options.releases
      .filter(r => r.currentStage === 'PROD' && r.status === 'released' && Boolean(r.toCommit))
      .sort((a, b) => Date.parse(b.releasedAt ?? b.updatedAt) - Date.parse(a.releasedAt ?? a.updatedAt))
    for (const rel of prodReleases) {
      const candidateCommit = rel.toCommit!
      if (candidateCommit === resolvedTo) continue
      if (!(await commitExists(options.root, candidateCommit))) continue
      if (!(await isAncestorCommit(options.root, candidateCommit, resolvedTo))) continue
      return {
        fromCommit: candidateCommit,
        fromLabel: rel.targetVersion,
        targetVersion: targetVersion ?? rel.targetVersion,
        source: 'teams-prod',
        note: `基线来源：Teams 线上已发布 PROD 版本 \`${rel.targetVersion}\` (\`${candidateCommit.slice(0, 12)}\`)`,
      }
    }
  }

  const anchor = await resolvePreviousVersionAnchor(options.root, resolvedTo)
  if (!anchor) return null
  return {
    ...anchor,
    source: 'versions-anchor',
    note: `基线来源：上一版本声明锚点 \`${anchor.fromLabel}\` (\`${anchor.fromCommit.slice(0, 12)}\`)（未查询到更早的 Teams PROD 发布记录）`,
  }
}
export async function resolvePreviousVersionAnchor(
  root: string,
  toCommit: string,
): Promise<{ fromCommit: string; fromLabel: string; targetVersion: string } | null> {
  const targetSnapshot = await readVersionsAt(root, toCommit)
  if (!targetSnapshot) return null
  const rows = parseCommitLines(
    await git(root, [
      'log',
      '--first-parent',
      '-n',
      '40',
      '--format=%H%x1f%cI%x1f%s',
      toCommit,
      '--',
      'engineering/release/versions.json',
    ]),
  )
  for (const row of rows) {
    const snap = await readVersionsAt(root, row.sha)
    if (!snap) continue
    if (snap.deliveryVersion !== targetSnapshot.deliveryVersion) {
      return {
        fromCommit: row.sha,
        fromLabel: snap.deliveryVersion,
        targetVersion: targetSnapshot.deliveryVersion,
      }
    }
  }
  return null
}

export async function computeReleaseReadinessForRange(options: {
  root?: string
  sourceId: string
  fromCommit: string
  toCommit: string
  fromLabel?: string
  targetVersion: string
  generatedAt?: string
  prs?: readonly MergedPrInput[]
  runs?: readonly RunEvidenceRecord[]
  versionPlan?: VersionRefreshPlanLike
  noGraph?: boolean
  repository?: string
}): Promise<{
  readiness: ReleaseReadinessSnapshotInput
  readinessId: string
  overallDiff: ComponentGraphResult
  prs: MergedPrInput[]
}> {
  const root = resolve(options.root ?? process.cwd())
  const tiers = await loadComponentTiers(root)
  const runs = options.runs ?? []
  const resolvedTo = (await git(root, ['rev-parse', options.toCommit])).trim()
  const resolvedFrom = (await git(root, ['rev-parse', options.fromCommit])).trim()

  const candidatePassCommits = [...new Set(
    runs.map(r => r.target.revision).filter((rev): rev is string => Boolean(rev && rev !== resolvedTo)),
  )]
  const uniquePassCommits: string[] = []
  for (const commit of candidatePassCommits) {
    if (await commitExists(root, commit)) uniquePassCommits.push(commit)
  }

  const repoUrl = options.repository?.replace(/\/+$/, '')
  let discoveredPrs: Array<{ prNumber: number; title: string; mergeCommit: string; prUrl?: string }> = []
  if (!options.prs) {
    const commits = parseCommitLines(
      await git(root, ['log', '--format=%H%x1f%cI%x1f%s', `${resolvedFrom}..${resolvedTo}`]),
    )
    const prMap = new Map<number, { prNumber: number; title: string; mergeCommit: string; prUrl?: string }>()
    for (const c of commits) {
      const extracted = extractPrFromSubject(c.subject)
      if (extracted && !prMap.has(extracted.prNumber)) {
        prMap.set(extracted.prNumber, {
          prNumber: extracted.prNumber,
          title: extracted.title,
          mergeCommit: c.sha,
          ...(repoUrl ? { prUrl: `${repoUrl}/pull/${extracted.prNumber}` } : {}),
        })
      }
    }
    discoveredPrs = [...prMap.values()].sort((a, b) => b.prNumber - a.prNumber).slice(0, 20)
  }

  const rangeSpecs: Array<{ id: string; from: string; to: string }> = [
    { id: '__overall__', from: resolvedFrom, to: resolvedTo },
    ...uniquePassCommits.map(commit => ({ id: `since:${commit}`, from: commit, to: resolvedTo })),
  ]
  for (const pr of discoveredPrs) {
    if (await commitExists(root, pr.mergeCommit) && await commitExists(root, `${pr.mergeCommit}^`)) {
      rangeSpecs.push({ id: `pr:${pr.prNumber}`, from: `${pr.mergeCommit}^`, to: pr.mergeCommit })
    }
  }

  const ranges = await runComponentGraphRanges({
    root,
    ranges: rangeSpecs,
    noGraph: options.noGraph === true,
  })
  let overallDiff = ranges.__overall__!
  if (options.versionPlan) {
    overallDiff = mergeComponentGraphResults(overallDiff, graphDiffFromVersionRefreshPlan(options.versionPlan))
  }
  const changesSinceCommit: Record<string, ComponentGraphResult> = {}
  for (const commit of uniquePassCommits) {
    const diff = ranges[`since:${commit}`]
    if (diff) changesSinceCommit[commit] = diff
  }

  const prs: MergedPrInput[] = options.prs
    ? [...options.prs]
    : discoveredPrs.map(pr => {
        const prDiff = ranges[`pr:${pr.prNumber}`]
        return {
          prNumber: pr.prNumber,
          title: pr.title,
          ...(pr.prUrl ? { prUrl: pr.prUrl } : {}),
          mergeCommit: pr.mergeCommit,
          businessSummary: pr.title,
          changedComponents: prDiff ? prDiff.changedComponents.map(c => c.componentId) : [],
        }
      })

  const mainCommits = await listMainCommitsBetween(root, resolvedFrom, resolvedTo)
  const readiness = evaluateReleaseReadiness({
    sourceId: options.sourceId,
    fromCommit: resolvedFrom,
    toCommit: resolvedTo,
    ...(options.fromLabel ? { fromLabel: options.fromLabel } : {}),
    targetVersion: options.targetVersion,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    overallDiff,
    prs,
    tiers,
    runs,
    changesSinceCommit,
    mainCommits,
  })
  return {
    readiness,
    readinessId: readinessIdOf(readiness),
    overallDiff,
    prs,
  }
}

export function buildDeliveryReleaseForStage(options: {
  sourceId: string
  targetVersion: string
  stage: '候选' | 'MAIN' | 'PROD'
  stageStatus: DeliveryReleaseInput['status']
  fromCommit?: string
  toCommit: string
  fromLabel?: string
  title?: string
  note?: string
  changeSummary?: string
  readinessId?: string
  runIds?: string[]
  prNumbers?: number[]
  links?: QualityLink[]
  timestamp?: string
  existing?: DeliveryRelease | null
}): DeliveryReleaseInput {
  const now = options.timestamp ?? new Date().toISOString()
  const existingStages = new Map((options.existing?.stages ?? []).map(step => [step.stage, step]))
  const preservedStage = (
    name: '候选' | 'MAIN',
    fallbackStatus: DeliveryReleaseInput['status'],
  ): DeliveryReleaseInput['stages'][number] => {
    const prev = existingStages.get(name)
    if (prev) {
      return {
        stage: name,
        status: prev.status === 'planned' ? fallbackStatus : prev.status,
        ...(prev.reachedAt ? { reachedAt: prev.reachedAt } : { reachedAt: now }),
        ...(prev.note ? { note: prev.note } : {}),
      }
    }
    return { stage: name, status: fallbackStatus, reachedAt: now }
  }

  const stages: DeliveryReleaseInput['stages'] =
    options.stage === '候选'
      ? [
          { stage: '候选', status: options.stageStatus, reachedAt: existingStages.get('候选')?.reachedAt ?? now, ...(options.note ? { note: options.note } : {}) },
          existingStages.get('MAIN') ?? { stage: 'MAIN', status: 'planned' },
          existingStages.get('PROD') ?? { stage: 'PROD', status: 'planned' },
        ]
      : options.stage === 'MAIN'
        ? [
            preservedStage('候选', 'released'),
            { stage: 'MAIN', status: options.stageStatus, reachedAt: now, ...(options.note ? { note: options.note } : {}) },
            existingStages.get('PROD') ?? { stage: 'PROD', status: 'planned' },
          ]
        : [
            preservedStage('候选', 'released'),
            preservedStage('MAIN', 'released'),
            { stage: 'PROD', status: options.stageStatus, reachedAt: now, ...(options.note ? { note: options.note } : {}) },
          ]

  const releaseStatus: DeliveryReleaseInput['status'] =
    options.stage === 'PROD' ? options.stageStatus : options.stageStatus === 'rolled_back' ? 'rolled_back' : 'in_progress'

  const mergedLinks: QualityLink[] = []
  const seenUrls = new Set<string>()
  for (const item of [...(options.existing?.links ?? []), ...(options.links ?? [])]) {
    if (seenUrls.has(item.url)) continue
    seenUrls.add(item.url)
    mergedLinks.push(item)
  }

  const mergedPrNumbers = [...new Set([...(options.existing?.prNumbers ?? []), ...(options.prNumbers ?? [])])]
  const mergedRunIds = [...new Set([...(options.existing?.runIds ?? []), ...(options.runIds ?? [])])]

  return checkedDeliveryRelease({
    schemaVersion: 2,
    sourceId: options.sourceId,
    releaseKey: options.targetVersion,
    targetVersion: options.targetVersion,
    ...(options.title ?? options.existing?.title ? { title: options.title ?? options.existing?.title } : {}),
    currentStage: options.stage,
    status: releaseStatus,
    stages,
    ...(releaseStatus === 'released'
      ? { releasedAt: now, ...(options.existing?.plannedAt ? { plannedAt: options.existing.plannedAt } : {}) }
      : { plannedAt: options.existing?.plannedAt ?? now }),
    updatedAt: now,
    ...(releaseStatus === 'rolled_back' ? { rolledBack: true } : {}),
    ...(options.fromCommit ?? options.existing?.fromCommit ? { fromCommit: options.fromCommit ?? options.existing?.fromCommit } : {}),
    toCommit: options.toCommit,
    ...(options.fromLabel ?? options.existing?.fromLabel ? { fromLabel: options.fromLabel ?? options.existing?.fromLabel } : {}),
    ...(mergedPrNumbers.length ? { prNumbers: mergedPrNumbers } : {}),
    ...(options.changeSummary ?? options.existing?.changeSummary ? { changeSummary: options.changeSummary ?? options.existing?.changeSummary } : {}),
    ...(options.readinessId ?? options.existing?.readinessId ? { readinessId: options.readinessId ?? options.existing?.readinessId } : {}),
    ...(mergedRunIds.length ? { runIds: mergedRunIds } : {}),
    links: mergedLinks,
  })
}

export function reconcileRepositoryReleasesForSync(
  exported: readonly DeliveryReleaseInput[],
  existing: readonly DeliveryRelease[],
): DeliveryReleaseInput[] {
  const existingByKey = new Map<string, DeliveryRelease>()
  for (const item of existing) {
    existingByKey.set(`${item.sourceId}:${item.releaseKey}`, item)
  }
  const stageRank = (stage: string): number => (stage === 'PROD' ? 3 : stage === 'MAIN' ? 2 : 1)
  const result: DeliveryReleaseInput[] = []
  for (const candidate of exported) {
    const prior = existingByKey.get(`${candidate.sourceId}:${candidate.releaseKey}`)
    if (!prior) {
      result.push(candidate)
      continue
    }
    const priorUpdated = Date.parse(prior.updatedAt)
    const candidateUpdated = Date.parse(candidate.updatedAt)
    if (Number.isFinite(priorUpdated) && Number.isFinite(candidateUpdated) && priorUpdated >= candidateUpdated) {
      continue
    }
    if (stageRank(prior.currentStage) > stageRank(candidate.currentStage)) {
      continue
    }
    if (prior.status === 'released' || prior.status === 'rolled_back') {
      continue
    }
    result.push({
      ...candidate,
      ...(prior.plannedAt && !candidate.plannedAt ? { plannedAt: prior.plannedAt } : {}),
    })
  }
  return result
}

export async function exportRepositoryReleases(
  options: ExportRepositoryReleasesOptions,
): Promise<ExportRepositoryReleasesResult> {
  const root = resolve(options.root ?? process.cwd())
  const repoUrl = options.repository.replace(/\/+$/, '')
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new Error(`limit must be a positive integer (got ${String(options.limit)})`)
  }
  if (options.readinessCount !== undefined && (!Number.isInteger(options.readinessCount) || options.readinessCount < 0)) {
    throw new Error(`readinessCount must be a non-negative integer (got ${String(options.readinessCount)})`)
  }
  const limit = Math.min(options.limit ?? 15, 50)
  const readinessCount = Math.min(options.readinessCount ?? 0, limit)
  const includeHeadCandidate = options.includeHeadCandidate !== false
  const runs = options.runs ?? []

  const versionsLog = parseCommitLines(
    await git(root, [
      'log',
      '--first-parent',
      '-n',
      String(limit * 5),
      '--format=%H%x1f%cI%x1f%s',
      '--',
      'engineering/release/versions.json',
    ]),
  )

  interface VersionAnchor {
    version: string
    sha: string
    date: string
    subject: string
    snapshot: VersionsSnapshot
  }

  const anchors: VersionAnchor[] = []
  const seenVersions = new Set<string>()
  for (const row of versionsLog) {
    const snapshot = await readVersionsAt(root, row.sha)
    if (!snapshot) continue
    if (seenVersions.has(snapshot.deliveryVersion)) continue
    seenVersions.add(snapshot.deliveryVersion)
    anchors.push({
      version: snapshot.deliveryVersion,
      sha: row.sha,
      date: row.date,
      subject: row.subject,
      snapshot,
    })
    if (anchors.length >= limit + 1) break
  }

  if (!anchors.length) {
    return { releases: [], readinessList: [] }
  }

  const headLine = parseCommitLines(await git(root, ['log', '-n', '1', '--format=%H%x1f%cI%x1f%s', 'HEAD']))[0]
  const latestAnchor = anchors[0]!

  interface CandidateInterval {
    releaseKey: string
    targetVersion: string
    isCandidate: boolean
    fromCommit?: string
    fromLabel?: string
    fromSnapshot?: VersionsSnapshot
    toCommit: string
    toSnapshot?: VersionsSnapshot
    date: string
    subject: string
  }

  const intervals: CandidateInterval[] = []
  if (includeHeadCandidate && headLine && headLine.sha !== latestAnchor.sha) {
    const aheadCount = Number((await git(root, ['rev-list', '--count', `${latestAnchor.sha}..HEAD`])).trim())
    if (aheadCount > 0) {
      const candidateVersion = bumpPatchCandidate(latestAnchor.version)
      intervals.push({
        releaseKey: candidateVersion,
        targetVersion: candidateVersion,
        isCandidate: true,
        fromCommit: latestAnchor.sha,
        fromLabel: latestAnchor.version,
        fromSnapshot: latestAnchor.snapshot,
        toCommit: headLine.sha,
        toSnapshot: latestAnchor.snapshot,
        date: headLine.date,
        subject: `主干候选（含 ${aheadCount} 个新提交）`,
      })
    }
  }

  for (let i = 0; i < Math.min(anchors.length, limit); i++) {
    const current = anchors[i]!
    const previous = anchors[i + 1]
    intervals.push({
      releaseKey: current.version,
      targetVersion: current.version,
      isCandidate: false,
      fromCommit: previous?.sha,
      fromLabel: previous?.version,
      fromSnapshot: previous?.snapshot,
      toCommit: current.sha,
      toSnapshot: current.snapshot,
      date: current.date,
      subject: current.subject,
    })
  }

  interface EnrichedInterval extends CandidateInterval {
    commits: GitCommitRow[]
    prs: Array<{ prNumber: number; title: string; mergeCommit: string; prUrl: string }>
    changedVersionComponents: string[]
    matchedRunIds: string[]
  }

  const enriched: EnrichedInterval[] = []
  for (const item of intervals) {
    const commits = item.fromCommit
      ? parseCommitLines(await git(root, ['log', '--format=%H%x1f%cI%x1f%s', `${item.fromCommit}..${item.toCommit}`]))
      : [{ sha: item.toCommit, date: item.date, subject: item.subject }]
    const prMap = new Map<number, { prNumber: number; title: string; mergeCommit: string; prUrl: string }>()
    for (const c of commits) {
      const extracted = extractPrFromSubject(c.subject)
      if (extracted && !prMap.has(extracted.prNumber)) {
        prMap.set(extracted.prNumber, {
          prNumber: extracted.prNumber,
          title: extracted.title,
          mergeCommit: c.sha,
          prUrl: `${repoUrl}/pull/${extracted.prNumber}`,
        })
      }
    }
    const commitSet = new Set(commits.map(c => c.sha))
    commitSet.add(item.toCommit)
    const prNums = [...prMap.keys()]
    const matchedRunIds = runs
      .filter(r => Boolean(
        r.runId && (
          (r.target.revision && commitSet.has(r.target.revision))
          || prNums.some(num => labelMentionsPr(r.target.label, num))
        ),
      ))
      .map(r => r.runId!)

    enriched.push({
      ...item,
      commits,
      prs: [...prMap.values()].sort((a, b) => b.prNumber - a.prNumber),
      changedVersionComponents: diffVersionsComponents(item.fromSnapshot, item.toSnapshot),
      matchedRunIds: [...new Set(matchedRunIds)],
    })
  }

  const readinessByKey = new Map<string, ReleaseReadinessSnapshotInput>()
  const readinessList: ReleaseReadinessSnapshotInput[] = []
  const readinessTargets = enriched.filter(item => Boolean(item.fromCommit)).slice(0, readinessCount)
  if (readinessTargets.length > 0) {
    const tiers = await loadComponentTiers(root)
    const candidatePassCommits = [...new Set(
      runs.map(r => r.target.revision).filter((rev): rev is string => Boolean(rev)),
    )]
    const uniquePassCommits: string[] = []
    for (const commit of candidatePassCommits) {
      if (await commitExists(root, commit)) uniquePassCommits.push(commit)
    }
    const rangeSpecs: Array<{ id: string; from: string; to: string }> = []
    for (const item of readinessTargets) {
      rangeSpecs.push({ id: `overall:${item.releaseKey}`, from: item.fromCommit!, to: item.toCommit })
      for (const pr of item.prs.slice(0, 20)) {
        if (await commitExists(root, pr.mergeCommit) && await commitExists(root, `${pr.mergeCommit}^`)) {
          rangeSpecs.push({ id: `pr:${item.releaseKey}:${pr.prNumber}`, from: `${pr.mergeCommit}^`, to: pr.mergeCommit })
        }
      }
      for (const passCommit of uniquePassCommits) {
        if (passCommit !== item.toCommit) {
          rangeSpecs.push({ id: `since:${item.releaseKey}:${passCommit}`, from: passCommit, to: item.toCommit })
        }
      }
    }
    const graphMap = await runComponentGraphRanges({
      root,
      ranges: rangeSpecs,
      noGraph: options.noGraph === true,
    })

    for (const item of readinessTargets) {
      const overallDiff = graphMap[`overall:${item.releaseKey}`]
      if (!overallDiff) continue
      const prInputs: MergedPrInput[] = item.prs.slice(0, 20).map(pr => {
        const prDiff = graphMap[`pr:${item.releaseKey}:${pr.prNumber}`]
        const components = prDiff ? prDiff.changedComponents.map(c => c.componentId) : []
        return {
          prNumber: pr.prNumber,
          title: pr.title,
          prUrl: pr.prUrl,
          mergeCommit: pr.mergeCommit,
          businessSummary: pr.title,
          changedComponents: components,
        }
      })
      const changesSinceCommit: Record<string, typeof overallDiff> = {}
      for (const passCommit of uniquePassCommits) {
        const diff = graphMap[`since:${item.releaseKey}:${passCommit}`]
        if (diff) changesSinceCommit[passCommit] = diff
      }
      const mainCommits = await listMainCommitsBetween(root, item.fromCommit!, item.toCommit)
      const readiness = evaluateReleaseReadiness({
        sourceId: options.sourceId,
        fromCommit: item.fromCommit!,
        toCommit: item.toCommit,
        fromLabel: item.fromLabel,
        targetVersion: item.targetVersion,
        generatedAt: item.date,
        overallDiff,
        prs: prInputs,
        tiers,
        runs,
        changesSinceCommit,
        mainCommits,
      })
      readinessByKey.set(item.releaseKey, readiness)
      readinessList.push(readiness)
    }
  }

  const releases: DeliveryReleaseInput[] = enriched.map(item => {
    const earliestCommit = item.commits[item.commits.length - 1]
    const readiness = readinessByKey.get(item.releaseKey)
    const links: QualityLink[] = []
    if (item.fromCommit) {
      links.push({
        title: `变更对比 (${item.fromLabel ?? item.fromCommit.slice(0, 8)}..${item.targetVersion})`,
        url: `${repoUrl}/compare/${item.fromCommit}...${item.toCommit}`,
      })
    }
    links.push({
      title: `目标提交 (${item.toCommit.slice(0, 8)})`,
      url: `${repoUrl}/commit/${item.toCommit}`,
    })
    for (const pr of item.prs.slice(0, 5)) {
      links.push({ title: `PR #${pr.prNumber}`, url: pr.prUrl })
    }

    const versionNote = item.toSnapshot
      ? `client ${item.toSnapshot.clientVersion} · server ${item.toSnapshot.serverVersion}`
      : undefined

    const stages: DeliveryReleaseInput['stages'] = item.isCandidate
      ? [
          { stage: '候选', status: 'in_progress', reachedAt: item.date, note: item.subject },
          { stage: 'MAIN', status: 'planned' },
          { stage: 'PROD', status: 'planned' },
        ]
      : [
          { stage: '候选', status: 'released', reachedAt: item.date, ...(versionNote ? { note: versionNote } : {}) },
          { stage: 'MAIN', status: 'planned' },
          { stage: 'PROD', status: 'planned' },
        ]

    const hotfix = item.commits.some(c => /\bhotfix\b/i.test(c.subject))
    const summaryParts: string[] = []
    if (versionNote && !item.isCandidate) summaryParts.push(versionNote)
    if (item.changedVersionComponents.length > 0) {
      summaryParts.push(`升版组件 ${item.changedVersionComponents.length} 个`)
    }
    if (item.prs.length > 0) {
      summaryParts.push(`合入 ${item.prs.length} 个 PR`)
    } else if (item.commits.length > 0) {
      summaryParts.push(`包含 ${item.commits.length} 次提交`)
    }

    const title = item.isCandidate
      ? item.subject
      : item.prs[0]?.title ?? item.subject

    return checkedDeliveryRelease({
      schemaVersion: 2,
      sourceId: options.sourceId,
      releaseKey: item.releaseKey,
      targetVersion: item.targetVersion,
      title,
      currentStage: '候选',
      status: 'in_progress',
      stages,
      plannedAt: earliestCommit?.date ?? item.date,
      updatedAt: item.date,
      ...(hotfix ? { hotfix: true } : {}),
      ...(item.fromCommit ? { fromCommit: item.fromCommit } : {}),
      toCommit: item.toCommit,
      ...(item.fromLabel ? { fromLabel: item.fromLabel } : {}),
      ...(item.prs.length ? { prNumbers: item.prs.map(p => p.prNumber) } : {}),
      ...(summaryParts.length ? { changeSummary: summaryParts.join(' · ') } : {}),
      ...(readiness ? { readinessId: readinessIdOf(readiness) } : {}),
      ...(item.matchedRunIds.length ? { runIds: item.matchedRunIds } : {}),
      links,
    })
  })

  return { releases, readinessList }
}
