// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { pinnedRerunCommand } from './pinned-cases.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import type {
  UnifiedUseCaseCatalogEntry,
} from '../e2e-schema-loader.js'
import {
  checkedPrImpact,
  checkedReleaseReadiness,
} from './contracts/index.js'
import {
  isPlatformAcceptanceCase,
  summarizeReadinessSoftGate,
} from './contracts/index.js'
import type {
  CaseFreshnessStatus,
  ChangedComponentInfo,
  ComponentTier,
  IntegrationOnlyNotice,
  PrImpactSummaryInput,
  ReleaseCaseFreshness,
  ReleaseReadinessSnapshotInput,
  ReleaseRerunCommands,
  ReleaseScopeAreaGroup,
  ReleaseScopePrEntry,
  RunCaseOutcome,
  RunCaseStatus,
  TestRun,
} from './contracts/index.js'

const execFileAsync = promisify(execFile)
const PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3'

export interface ComponentTierEntry {
  tier: ComponentTier
  coverage?: 'e2e' | 'integration-only'
  area?: string
}

export interface StandaloneE2eEntry {
  id: string
  title: string
  area: string
  path: string
  components: string[]
  command: string
}

export interface ComponentTiersConfig {
  schemaVersion: 1
  components: Record<string, ComponentTierEntry>
  standaloneE2e: StandaloneE2eEntry[]
}

export interface ComponentGraphItem {
  componentId: string
  directFiles: string[]
  propagatedFiles: string[]
}

export interface ComponentGraphResult {
  changedFiles: string[]
  changedComponents: ComponentGraphItem[]
  unmappedSourceFiles: string[]
  nonBusinessOnly: boolean
}

export interface ParsedPrSummary {
  present: boolean
  text?: string
}

export interface PrSummaryValidation {
  ok: boolean
  businessSummary?: string
  summaryExemptReason?: string
  error?: string
}

export interface PrImpactEvaluation {
  linkedTeamsTasks: string[]
  changedComponents: ChangedComponentInfo[]
  affectedAreas: string[]
  requiredCases: Array<{
    id: string
    title: string
    area: string
    runner: 'windows' | 'linux'
    skeleton: boolean
    triggerReasons: string[]
  }>
  standaloneE2e: Array<StandaloneE2eEntry & { triggerReasons: string[] }>
  integrationOnlyComponents: IntegrationOnlyNotice[]
  unmappedSourceFiles: string[]
  escalation: 'none' | 'skeleton' | 'platform-review'
  rerunCommands: ReleaseRerunCommands
  summaryValidation: PrSummaryValidation
  impact?: PrImpactSummaryInput
}

export interface MergedPrInput {
  prNumber: number
  title: string
  prUrl?: string
  mergeCommit?: string
  prBody?: string
  businessSummary?: string
  summaryExemptReason?: string
  changedComponents: string[]
}

export type RunEvidenceRecord = Pick<
  TestRun,
  'sourceId' | 'target' | 'profile' | 'outcome' | 'report' | 'caseOutcomes' | 'startedAt' | 'finishedAt'
> & { importedAt?: string }

export async function loadComponentTiers(root = process.cwd()): Promise<ComponentTiersConfig> {
  const raw = await readFile(resolve(root, 'engineering/testing/project-testing/component-tiers.json'), 'utf8')
  const parsed = JSON.parse(raw) as ComponentTiersConfig
  if (parsed.schemaVersion !== 1 || !parsed.components || !Array.isArray(parsed.standaloneE2e)) {
    throw new Error('Invalid component-tiers.json schema')
  }
  return parsed
}

function assertValidGitRef(ref: string, label: string): void {
  if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(ref)}`)
  }
}

export async function runComponentGraph(options: {
  root?: string
  base?: string
  head?: string
  committed?: boolean
  files?: string[]
  noGraph?: boolean
}): Promise<ComponentGraphResult> {
  const root = resolve(options.root ?? process.cwd())
  const script = resolve(root, 'engineering/testing/project-testing/component-graph.py')
  const args = [script, '--root', root]
  if (options.noGraph) args.push('--no-graph')
  if (options.files !== undefined) {
    args.push('--files-json', JSON.stringify(options.files))
  } else {
    if (!options.base) throw new Error('runComponentGraph requires base or files')
    assertValidGitRef(options.base, 'base ref')
    args.push('--base', options.base)
    if (options.head) {
      assertValidGitRef(options.head, 'head ref')
      args.push('--head', options.head)
    }
    if (options.committed) args.push('--committed')
  }
  const { stdout } = await execFileAsync(PYTHON_CMD, args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout) as ComponentGraphResult
}

export async function runComponentGraphRanges(options: {
  root?: string
  ranges: Array<{ id: string; from?: string; to?: string; files?: string[] }>
  noGraph?: boolean
}): Promise<Record<string, ComponentGraphResult>> {
  for (const item of options.ranges) {
    if (item.files === undefined) {
      assertValidGitRef(item.from ?? '', `range "${item.id}" from ref`)
      assertValidGitRef(item.to ?? '', `range "${item.id}" to ref`)
    }
  }
  const root = resolve(options.root ?? process.cwd())
  const script = resolve(root, 'engineering/testing/project-testing/component-graph.py')
  const args = [script, '--root', root, '--ranges-json', JSON.stringify(options.ranges)]
  if (options.noGraph) args.push('--no-graph')
  const { stdout } = await execFileAsync(PYTHON_CMD, args, { cwd: root, maxBuffer: 32 * 1024 * 1024 })
  return (JSON.parse(stdout) as { ranges: Record<string, ComponentGraphResult> }).ranges
}

const NON_TASK_URL_PREFIX = /(?:^|\/)(?:projects|teams|nodes|orgs|users)\/$/i
const TEAMS_TASK_TOKEN =
  /(?<![A-Za-z0-9_-])(?:task-[0-9a-fA-F]{32}|T-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![A-Za-z0-9_-])/g

export function parsePrLinkedTeamsTasks(prBody: string): string[] {
  const normalized = prBody.replace(/\r\n/g, '\n')
  const headingRe = /^##[ \t]+关联任务[ \t]*$/m
  const match = headingRe.exec(normalized)
  if (!match) return []
  const after = normalized.slice(match.index + match[0].length)
  const nextHeading = /\n##[ \t]+\S/.exec(after)
  const section = (nextHeading ? after.slice(0, nextHeading.index) : after).replace(/<!--[\s\S]*?-->/g, '')
  const tasks: string[] = []
  const seen = new Set<string>()
  for (const tokenMatch of section.matchAll(TEAMS_TASK_TOKEN)) {
    const token = tokenMatch[0]
    const index = tokenMatch.index ?? 0
    if (!token.startsWith('task-') && !token.startsWith('T-')) {
      const prefix = section.slice(Math.max(0, index - 16), index)
      if (NON_TASK_URL_PREFIX.test(prefix)) continue
    }
    const key = token.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      tasks.push(token)
    }
  }
  return tasks
}

export function parsePrBusinessSummary(prBody: string): ParsedPrSummary {
  const normalized = prBody.replace(/\r\n/g, '\n')
  const headingRe = /^##[ \t]+业务变更摘要[ \t]*$/m
  const match = headingRe.exec(normalized)
  if (!match) return { present: false }
  const after = normalized.slice(match.index + match[0].length)
  const nextHeading = /\n##[ \t]+\S/.exec(after)
  const section = (nextHeading ? after.slice(0, nextHeading.index) : after)
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && line !== '-' && line !== '*')
    .join('\n')
    .trim()
  if (!section) return { present: true }
  return { present: true, text: section }
}

export function validatePrBusinessSummary(options: {
  prBody: string
  changedComponents: readonly string[]
  unmappedSourceFiles: readonly string[]
  nonBusinessOnly: boolean
}): PrSummaryValidation {
  const parsed = parsePrBusinessSummary(options.prBody)
  const hasMeaningfulChinese = Boolean(parsed.text && /\p{Script=Han}/u.test(parsed.text))
  const exempt = options.nonBusinessOnly && options.changedComponents.length === 0 && options.unmappedSourceFiles.length === 0
  if (exempt) {
    return hasMeaningfulChinese
      ? { ok: true, businessSummary: parsed.text }
      : { ok: true, summaryExemptReason: '仅文档、测试或工程脚本变更，自动豁免业务变更摘要' }
  }
  if (!parsed.present || !hasMeaningfulChinese) {
    return {
      ok: false,
      error: '涉及产品组件或共享源码变更的 PR 必须在描述中填写「## 业务变更摘要」（1–3 句中文说明用户可感知变化，或注明纯内部重构无用户可见变更）',
    }
  }
  return { ok: true, businessSummary: parsed.text }
}

function renderCommandTemplate(
  command: string,
  refs?: { baselineCommit?: string; targetCommit?: string },
): string {
  let rendered = command
  if (refs?.baselineCommit) rendered = rendered.replaceAll('<PROD_COMMIT>', refs.baselineCommit)
  if (refs?.targetCommit) rendered = rendered.replaceAll('<MAIN_COMMIT>', refs.targetCommit)
  return rendered
}

function buildRerunCommands(
  windowsIds: string[],
  linuxIds: string[],
  standalone: Array<{ id: string; title: string; command: string }>,
  refs?: { baselineCommit?: string; targetCommit?: string; channel?: 'main' | 'test' },
): ReleaseRerunCommands {
  const sortedWin = [...new Set(windowsIds)].sort()
  const sortedLinux = [...new Set(linuxIds)].sort()
  const channel = refs?.channel ?? 'main'
  const windowsPrefix = channel === 'test'
    ? 'node --import tsx business/tests/e2e/runner/launch.ts --channel test --version <TEST_VERSION> --usecases'
    : 'node --import tsx business/tests/e2e/runner/launch.ts --channel main --usecases'
  return {
    ...(sortedWin.length
      ? { windows: `${windowsPrefix} ${sortedWin.join(',')}` }
      : {}),
    ...(sortedLinux.length
      ? { linux: `node --import tsx business/tests/e2e/runner/codex-runner.ts --usecases ${sortedLinux.join(',')}` }
      : {}),
    standalone: [...standalone]
      .sort((a, b) => a.id.localeCompare(b.id, 'en'))
      .map(item => ({ ...item, command: renderCommandTemplate(item.command, refs) })),
  }
}

function classifyChangedComponents(
  componentIds: readonly string[],
  tiers: ComponentTiersConfig,
): {
  changed: ChangedComponentInfo[]
  platformIds: string[]
  foundationIds: string[]
  integrationOnly: IntegrationOnlyNotice[]
} {
  const changed: ChangedComponentInfo[] = []
  const platformIds: string[] = []
  const foundationIds: string[] = []
  const integrationOnly: IntegrationOnlyNotice[] = []

  for (const componentId of [...new Set(componentIds)].sort()) {
    const entry = tiers.components[componentId]
    if (!entry) throw new Error(`Component "${componentId}" is not registered in component-tiers.json`)
    changed.push({
      componentId,
      tier: entry.tier,
      ...(entry.coverage ? { coverage: entry.coverage } : {}),
      ...(entry.area ? { area: entry.area } : {}),
    })
    if (entry.tier === 'platform') platformIds.push(componentId)
    if (entry.tier === 'foundation') foundationIds.push(componentId)
    if (entry.coverage === 'integration-only') {
      if (!entry.area) throw new Error(`integration-only component "${componentId}" must declare area`)
      integrationOnly.push({ componentId, area: entry.area })
    }
  }
  return { changed, platformIds, foundationIds, integrationOnly }
}

function unmappedSourceReasons(files: readonly string[]): string[] {
  const prefix = '未归属共享源码保守升级: '
  const reasons: string[] = []
  let reason = ''
  for (const file of files) {
    if (reason && reason.length + 2 + file.length > 4096) {
      reasons.push(reason)
      reason = ''
    }
    reason = reason ? `${reason}, ${file}` : prefix + file
  }
  if (reason) reasons.push(reason)
  return reasons
}

function selectRequiredCases(options: {
  changedComponentIds: readonly string[]
  unmappedSourceFiles: readonly string[]
  tiers: ComponentTiersConfig
  useCases: readonly UnifiedUseCaseCatalogEntry[]
}) {
  const { changed, platformIds, foundationIds, integrationOnly } = classifyChangedComponents(options.changedComponentIds, options.tiers)
  const changedSet = new Set(changed.map(item => item.componentId))
  const escalation: 'none' | 'skeleton' | 'platform-review' =
    platformIds.length > 0 || options.unmappedSourceFiles.length > 0
      ? 'platform-review'
      : foundationIds.length > 0
        ? 'skeleton'
        : 'none'

  const unmappedReasons = unmappedSourceReasons(options.unmappedSourceFiles)
  const requiredCases: PrImpactEvaluation['requiredCases'] = []
  for (const uc of options.useCases) {
    const directHits = uc.playbook.components.filter(c => changedSet.has(c)).sort()
    const isSkeleton = uc.playbook.skeleton === true
    const reasons: string[] = []
    if (directHits.length) reasons.push(`组件变更: ${directHits.join(', ')}`)
    if (isSkeleton && foundationIds.length) reasons.push(`基础插件联动骨架: ${foundationIds.join(', ')}`)
    if (isSkeleton && platformIds.length) reasons.push(`平台底座联动骨架: ${platformIds.join(', ')}`)
    if (isSkeleton) reasons.push(...unmappedReasons)
    if (!reasons.length) continue
    requiredCases.push({
      id: uc.id,
      title: uc.playbook.title,
      area: uc.area,
      runner: uc.runner,
      skeleton: isSkeleton,
      triggerReasons: reasons,
    })
  }
  requiredCases.sort((a, b) => a.id.localeCompare(b.id, 'en'))

  const standaloneE2e: PrImpactEvaluation['standaloneE2e'] = []
  for (const item of options.tiers.standaloneE2e) {
    const hits = item.components.filter(c => changedSet.has(c)).sort()
    if (!hits.length) continue
    standaloneE2e.push({ ...item, triggerReasons: [`组件变更: ${hits.join(', ')}`] })
  }
  standaloneE2e.sort((a, b) => a.id.localeCompare(b.id, 'en'))

  const affectedAreas = [...new Set([
    ...requiredCases.map(item => item.area).filter(Boolean),
    ...standaloneE2e.map(item => item.area).filter(Boolean),
    ...integrationOnly.map(item => item.area).filter(Boolean),
  ])].sort((a, b) => a.localeCompare(b, 'zh-CN'))

  return {
    changed,
    platformIds,
    foundationIds,
    integrationOnly,
    escalation,
    requiredCases,
    standaloneE2e,
    affectedAreas,
  }
}

export function evaluatePrImpact(input: {
  sourceId: string
  prNumber: number
  title: string
  baseCommit: string
  headCommit: string
  mergeCommit?: string
  prUrl?: string
  prBody: string
  recordedAt?: string
  graphDiff: ComponentGraphResult
  tiers: ComponentTiersConfig
  useCases?: readonly UnifiedUseCaseCatalogEntry[]
}): PrImpactEvaluation {
  const useCases = input.useCases ?? []
  const changedIds = input.graphDiff.changedComponents.map(item => item.componentId)
  const selected = selectRequiredCases({
    changedComponentIds: changedIds,
    unmappedSourceFiles: input.graphDiff.unmappedSourceFiles,
    tiers: input.tiers,
    useCases,
  })
  const summaryValidation = validatePrBusinessSummary({
    prBody: input.prBody,
    changedComponents: changedIds,
    unmappedSourceFiles: input.graphDiff.unmappedSourceFiles,
    nonBusinessOnly: input.graphDiff.nonBusinessOnly,
  })
  const rerunCommands = buildRerunCommands(
    selected.requiredCases.filter(c => c.runner === 'windows').map(c => c.id),
    selected.requiredCases.filter(c => c.runner === 'linux').map(c => c.id),
    selected.standaloneE2e.map(({ id, title, command }) => ({ id, title, command })),
    { baselineCommit: input.baseCommit, targetCommit: input.headCommit, channel: 'test' },
  )

  let impact: PrImpactSummaryInput | undefined
  if (summaryValidation.ok) {
    impact = checkedPrImpact({
      schemaVersion: 2,
      sourceId: input.sourceId,
      prNumber: input.prNumber,
      ...(input.mergeCommit ? { mergeCommit: input.mergeCommit } : {}),
      headCommit: input.headCommit,
      baseCommit: input.baseCommit,
      title: input.title,
      ...(input.prUrl ? { prUrl: input.prUrl } : {}),
      ...(summaryValidation.businessSummary ? { businessSummary: summaryValidation.businessSummary } : {}),
      ...(summaryValidation.summaryExemptReason ? { summaryExemptReason: summaryValidation.summaryExemptReason } : {}),
      changedComponents: selected.changed,
      affectedAreas: selected.affectedAreas,
      requiredCaseIds: selected.requiredCases.map(item => item.id),
      standaloneE2eIds: selected.standaloneE2e.map(item => item.id),
      integrationOnlyComponents: selected.integrationOnly,
      escalation: selected.escalation,
      ...(input.recordedAt ? { recordedAt: input.recordedAt } : {}),
    })
  }

  return {
    linkedTeamsTasks: parsePrLinkedTeamsTasks(input.prBody),
    changedComponents: selected.changed,
    affectedAreas: selected.affectedAreas,
    requiredCases: selected.requiredCases,
    standaloneE2e: selected.standaloneE2e,
    integrationOnlyComponents: selected.integrationOnly,
    unmappedSourceFiles: input.graphDiff.unmappedSourceFiles,
    escalation: selected.escalation,
    rerunCommands,
    summaryValidation,
    ...(impact ? { impact } : {}),
  }
}

export function formatPrImpactMarkdown(evaluation: PrImpactEvaluation): string {
  const lines: string[] = ['## PR 变更影响与建议业务 E2E']
  if (evaluation.linkedTeamsTasks.length) {
    lines.push('', `- **关联 Teams 任务**：${evaluation.linkedTeamsTasks.map(id => `\`${id}\``).join('、')}`)
  } else {
    lines.push('', '> [!WARNING] 未检测到关联 Teams 任务（请在 PR 正文「## 关联任务」补充任务 ID 或显示编号）。')
  }
  if (evaluation.summaryValidation.businessSummary) {
    lines.push('', '### 业务变更摘要', evaluation.summaryValidation.businessSummary)
  } else if (evaluation.summaryValidation.summaryExemptReason) {
    lines.push('', `> ${evaluation.summaryValidation.summaryExemptReason}`)
  } else if (evaluation.summaryValidation.error) {
    lines.push('', `> [!WARNING] ${evaluation.summaryValidation.error}`)
  }

  if (evaluation.escalation === 'platform-review') {
    lines.push('', '> [!IMPORTANT] 本次改动触及平台底座或未归属共享源码：必跑全部 `skeleton: true` 核心骨架，发版前请评估是否升级为 `business-full`。')
  } else if (evaluation.escalation === 'skeleton') {
    lines.push('', '> [!NOTE] 本次改动触及基础插件（`foundation`）：已自动追加全部 `skeleton: true` 核心骨架用例。')
  }

  lines.push('', `- **受影响业务域**：${evaluation.affectedAreas.length ? evaluation.affectedAreas.join('、') : '无'}`)
  lines.push(`- **改动组件（${evaluation.changedComponents.length}）**：${evaluation.changedComponents.length ? evaluation.changedComponents.map(c => `\`${c.componentId}\` (${c.tier})`).join('、') : '无'}`)
  if (evaluation.integrationOnlyComponents.length) {
    lines.push(`- **无实机 E2E（仅源码集成覆盖）**：${evaluation.integrationOnlyComponents.map(c => `\`${c.componentId}\`（${c.area}）`).join('、')}`)
  }

  if (evaluation.requiredCases.length || evaluation.standaloneE2e.length) {
    lines.push('', '### 建议回归的真环境验收 / 专项 E2E')
    for (const item of evaluation.requiredCases) {
      lines.push(`- \`${item.id}\` ${item.title}（${item.area} / ${item.runner}${item.skeleton ? ' / skeleton' : ''}）— ${item.triggerReasons.join('；')}`)
    }
    for (const item of evaluation.standaloneE2e) {
      const kindLabel = item.id.startsWith('platform-') ? '平台真环境验收' : '独立专项'
      lines.push(`- \`${item.id}\` ${item.title}（${item.area} / ${kindLabel}）— ${item.triggerReasons.join('；')}`)
    }
    lines.push('', '### 一键调测 / 回归命令')
    if (evaluation.rerunCommands.windows) {
      lines.push('```bash', evaluation.rerunCommands.windows, '```')
    }
    if (evaluation.rerunCommands.linux) {
      lines.push('```bash', evaluation.rerunCommands.linux, '```')
    }
    for (const item of evaluation.rerunCommands.standalone) {
      lines.push(`- ${item.title}：\`${item.command}\``)
    }
  } else {
    lines.push('', '- **建议真环境验收**：无需运行实机专项验收。')
  }
  return lines.join('\n') + '\n'
}

function isEligibleMainRun(run: RunEvidenceRecord, mainCommits?: ReadonlySet<string>): boolean {
  const revision = run.target.revision
  if (!revision) return false
  const profileLower = run.profile.toLowerCase()
  const labelLower = run.target.label.toLowerCase()
  if (profileLower.startsWith('pr') || profileLower.includes('branch') || labelLower.startsWith('pr ') || labelLower.startsWith('pr#')) {
    return false
  }
  if (mainCommits && !mainCommits.has(revision)) {
    return false
  }
  return true
}

function runTimestamp(run: RunEvidenceRecord): number {
  const value = run.finishedAt ?? run.startedAt ?? run.importedAt
  return value ? Date.parse(value) : 0
}

function derivePrAreas(
  componentIds: readonly string[],
  tiers: ComponentTiersConfig,
  useCases: readonly UnifiedUseCaseCatalogEntry[],
): { areas: string[]; integrationOnly: string[] } {
  const set = new Set(componentIds)
  const areas = new Set<string>()
  const integrationOnly: string[] = []
  for (const uc of useCases) {
    if (uc.area && uc.playbook.components.some(c => set.has(c))) areas.add(uc.area)
  }
  for (const item of tiers.standaloneE2e) {
    if (item.components.some(c => set.has(c))) areas.add(item.area)
  }
  for (const componentId of componentIds) {
    const entry = tiers.components[componentId]
    if (entry?.coverage === 'integration-only' && entry.area) {
      areas.add(entry.area)
      integrationOnly.push(componentId)
    }
  }
  if (!areas.size && componentIds.length) {
    areas.add('平台底座与公共基础设施')
  }
  return {
    areas: [...areas].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    integrationOnly: [...new Set(integrationOnly)].sort(),
  }
}

export interface VersionRefreshPlanLike {
  sourceCommit: string
  catalogRevision?: string
  components: ReadonlyArray<{
    componentId: string
    from: string
    to: string
    status: 'changed' | 'same' | 'pending'
    baselineCommit?: string
    changedFiles: readonly string[]
    identicalPluginOutput?: true
  }>
  assembly?: ReadonlyArray<{
    componentId: string
    changedFiles: readonly string[]
  }>
  delivery: { from: string; to: string }
}

export interface VersionRefreshVerificationResult {
  targetVersion: string
  sourceCommit: string
  changedComponents: ChangedComponentInfo[]
  changedByTier: {
    platform: ChangedComponentInfo[]
    foundation: ChangedComponentInfo[]
    domain: ChangedComponentInfo[]
  }
  identicalPluginComponents: string[]
  affectedAreas: string[]
  requiredCases: PrImpactEvaluation['requiredCases']
  standaloneE2e: PrImpactEvaluation['standaloneE2e']
  businessStandaloneE2e: PrImpactEvaluation['standaloneE2e']
  platformAcceptance: PrImpactEvaluation['standaloneE2e']
  integrationOnlyComponents: IntegrationOnlyNotice[]
  escalation: 'none' | 'skeleton' | 'platform-review'
  rerunCommands: ReleaseRerunCommands
  incrementalGraphDiff: ComponentGraphResult
  cumulativeReadiness?: ReleaseReadinessSnapshotInput
}

const ASSEMBLY_COMPONENT_MAP: Record<string, string> = {
  bootstrap: 'client-installer',
  'server-install': 'server-install',
}

export function graphDiffFromVersionRefreshPlan(plan: VersionRefreshPlanLike): ComponentGraphResult {
  const byComponent = new Map<string, Set<string>>()
  const allFiles = new Set<string>()
  const add = (componentId: string, files: readonly string[]) => {
    let bucket = byComponent.get(componentId)
    if (!bucket) {
      bucket = new Set<string>()
      byComponent.set(componentId, bucket)
    }
    for (const file of files) {
      if (!file) continue
      bucket.add(file)
      allFiles.add(file)
    }
  }
  for (const item of plan.components) {
    if (item.status !== 'changed' || item.identicalPluginOutput) continue
    add(item.componentId, item.changedFiles)
  }
  for (const item of plan.assembly ?? []) {
    const mapped = ASSEMBLY_COMPONENT_MAP[item.componentId]
    if (!mapped) {
      throw new Error(`Unknown assembly component in VersionRefreshPlan: "${item.componentId}"`)
    }
    add(mapped, item.changedFiles)
  }
  const changedComponents: ComponentGraphItem[] = [...byComponent.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([componentId, files]) => ({
      componentId,
      directFiles: [...files].sort(),
      propagatedFiles: [],
    }))
  return {
    changedFiles: [...allFiles].sort(),
    changedComponents,
    unmappedSourceFiles: [],
    nonBusinessOnly: changedComponents.length === 0,
  }
}

export function mergeComponentGraphResults(
  primary: ComponentGraphResult,
  extra: ComponentGraphResult,
): ComponentGraphResult {
  const files = new Set<string>([...primary.changedFiles, ...extra.changedFiles])
  const unmapped = new Set<string>([...primary.unmappedSourceFiles, ...extra.unmappedSourceFiles])
  const byComponent = new Map<string, { direct: Set<string>; propagated: Set<string> }>()
  for (const src of [primary, extra]) {
    for (const item of src.changedComponents) {
      let bucket = byComponent.get(item.componentId)
      if (!bucket) {
        bucket = { direct: new Set<string>(), propagated: new Set<string>() }
        byComponent.set(item.componentId, bucket)
      }
      for (const f of item.directFiles) bucket.direct.add(f)
      for (const f of item.propagatedFiles) bucket.propagated.add(f)
    }
  }
  const changedComponents: ComponentGraphItem[] = [...byComponent.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([componentId, bucket]) => ({
      componentId,
      directFiles: [...bucket.direct].sort(),
      propagatedFiles: [...bucket.propagated].sort(),
    }))
  return {
    changedFiles: [...files].sort(),
    changedComponents,
    unmappedSourceFiles: [...unmapped].sort(),
    nonBusinessOnly: changedComponents.length === 0 && unmapped.size === 0 && primary.nonBusinessOnly && extra.nonBusinessOnly,
  }
}

export function evaluateVersionRefreshVerification(input: {
  plan: VersionRefreshPlanLike
  tiers: ComponentTiersConfig
  useCases?: readonly UnifiedUseCaseCatalogEntry[]
  sourceId?: string
  cumulative?: {
    fromCommit: string
    fromLabel?: string
    overallDiff: ComponentGraphResult
    prs?: readonly MergedPrInput[]
    runs: readonly RunEvidenceRecord[]
    changesSinceCommit: Record<string, ComponentGraphResult>
    mainCommits?: ReadonlySet<string>
    generatedAt?: string
  }
}): VersionRefreshVerificationResult {
  const useCases = input.useCases ?? []
  const incrementalGraphDiff = graphDiffFromVersionRefreshPlan(input.plan)
  const changedIds = incrementalGraphDiff.changedComponents.map(item => item.componentId)
  const selected = selectRequiredCases({
    changedComponentIds: changedIds,
    unmappedSourceFiles: incrementalGraphDiff.unmappedSourceFiles,
    tiers: input.tiers,
    useCases,
  })
  const rerunCommands = buildRerunCommands(
    selected.requiredCases.filter(c => c.runner === 'windows').map(c => c.id),
    selected.requiredCases.filter(c => c.runner === 'linux').map(c => c.id),
    selected.standaloneE2e.map(({ id, title, command }) => ({ id, title, command })),
    {
      baselineCommit: input.cumulative?.fromCommit,
      targetCommit: input.plan.sourceCommit,
      channel: 'main',
    },
  )
  const changedByTier = {
    platform: selected.changed.filter(c => c.tier === 'platform'),
    foundation: selected.changed.filter(c => c.tier === 'foundation'),
    domain: selected.changed.filter(c => c.tier === 'domain'),
  }
  const identicalPluginComponents = input.plan.components
    .filter(item => item.identicalPluginOutput)
    .map(item => item.componentId)
    .sort()

  const platformAcceptance = selected.standaloneE2e.filter(item => isPlatformAcceptanceCase(item.id))
  const businessStandaloneE2e = selected.standaloneE2e.filter(item => !isPlatformAcceptanceCase(item.id))

  let cumulativeReadiness: ReleaseReadinessSnapshotInput | undefined
  if (input.cumulative) {
    const mergedOverall = mergeComponentGraphResults(input.cumulative.overallDiff, incrementalGraphDiff)
    cumulativeReadiness = evaluateReleaseReadiness({
      sourceId: input.sourceId ?? 'repository',
      fromCommit: input.cumulative.fromCommit,
      toCommit: input.plan.sourceCommit,
      fromLabel: input.cumulative.fromLabel,
      targetVersion: input.plan.delivery.to,
      generatedAt: input.cumulative.generatedAt ?? new Date().toISOString(),
      overallDiff: mergedOverall,
      prs: input.cumulative.prs ?? [],
      tiers: input.tiers,
      useCases,
      runs: input.cumulative.runs,
      changesSinceCommit: input.cumulative.changesSinceCommit,
      mainCommits: input.cumulative.mainCommits,
    })
  }

  return {
    targetVersion: input.plan.delivery.to,
    sourceCommit: input.plan.sourceCommit,
    changedComponents: selected.changed,
    changedByTier,
    identicalPluginComponents,
    affectedAreas: selected.affectedAreas,
    requiredCases: selected.requiredCases,
    standaloneE2e: selected.standaloneE2e,
    businessStandaloneE2e,
    platformAcceptance,
    integrationOnlyComponents: selected.integrationOnly,
    escalation: selected.escalation,
    rerunCommands,
    incrementalGraphDiff,
    ...(cumulativeReadiness ? { cumulativeReadiness } : {}),
  }
}

export function evaluateReleaseReadiness(input: {
  sourceId: string
  fromCommit: string
  toCommit: string
  fromLabel?: string
  targetVersion: string
  generatedAt: string
  overallDiff: ComponentGraphResult
  prs: readonly MergedPrInput[]
  tiers: ComponentTiersConfig
  useCases?: readonly UnifiedUseCaseCatalogEntry[]
  runs: readonly RunEvidenceRecord[]
  changesSinceCommit: Record<string, ComponentGraphResult>
  mainCommits?: ReadonlySet<string>
}): ReleaseReadinessSnapshotInput {
  const useCases = input.useCases ?? []
  const changedIds = input.overallDiff.changedComponents.map(item => item.componentId)
  const selected = selectRequiredCases({
    changedComponentIds: changedIds,
    unmappedSourceFiles: input.overallDiff.unmappedSourceFiles,
    tiers: input.tiers,
    useCases,
  })

  const areaMap = new Map<string, { prs: ReleaseScopePrEntry[]; components: Set<string>; integrationOnly: Set<string> }>()
  const ensureArea = (area: string) => {
    let bucket = areaMap.get(area)
    if (!bucket) {
      bucket = { prs: [], components: new Set(), integrationOnly: new Set() }
      areaMap.set(area, bucket)
    }
    return bucket
  }
  for (const notice of selected.integrationOnly) {
    ensureArea(notice.area).integrationOnly.add(notice.componentId)
    ensureArea(notice.area).components.add(notice.componentId)
  }
  for (const pr of input.prs) {
    const summaryText = pr.businessSummary ?? (pr.prBody ? parsePrBusinessSummary(pr.prBody).text : undefined)
    const exemptReason = pr.summaryExemptReason
    const { areas, integrationOnly } = derivePrAreas(pr.changedComponents, input.tiers, useCases)
    if (!areas.length) continue
    const prEntry: ReleaseScopePrEntry = {
      prNumber: pr.prNumber,
      title: pr.title,
      ...(pr.prUrl ? { prUrl: pr.prUrl } : {}),
      ...(pr.mergeCommit ? { mergeCommit: pr.mergeCommit } : {}),
      ...(summaryText ? { businessSummary: summaryText } : {}),
      ...(exemptReason && !summaryText ? { summaryExemptReason: exemptReason } : {}),
      components: [...new Set(pr.changedComponents)].sort(),
    }
    for (const area of areas) {
      const bucket = ensureArea(area)
      bucket.prs.push(prEntry)
      for (const c of prEntry.components) bucket.components.add(c)
      for (const c of integrationOnly) {
        if (input.tiers.components[c]?.area === area) bucket.integrationOnly.add(c)
      }
    }
  }
  const releaseScopeByArea: ReleaseScopeAreaGroup[] = [...areaMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
    .map(([area, bucket]) => ({
      area,
      prs: bucket.prs.sort((a, b) => b.prNumber - a.prNumber),
      components: [...bucket.components].sort(),
      integrationOnlyComponents: [...bucket.integrationOnly].sort(),
    }))

  interface CaseObservation {
    run: RunEvidenceRecord
    outcome: RunCaseOutcome
    commit: string
    ts: number
  }
  const observationsByCase = new Map<string, CaseObservation[]>()
  for (const run of input.runs) {
    if (!isEligibleMainRun(run, input.mainCommits)) continue
    if (!run.caseOutcomes?.length) continue
    const commit = run.target.revision!
    const ts = runTimestamp(run)
    for (const outcome of run.caseOutcomes) {
      const list = observationsByCase.get(outcome.caseId) ?? []
      list.push({ run, outcome, commit, ts })
      observationsByCase.set(outcome.caseId, list)
    }
  }
  for (const list of observationsByCase.values()) {
    list.sort((a, b) => b.ts - a.ts)
  }

  const useCaseComponentsById = new Map<string, string[]>(
    useCases.map(uc => [uc.id, uc.playbook.components]),
  )
  const allRequired: Array<{
    caseId: string
    title: string
    area: string
    runner: ReleaseCaseFreshness['runner']
    skeleton: boolean
    components: string[]
    triggerReasons: string[]
  }> = [
    ...selected.requiredCases.map(item => ({
      caseId: item.id,
      title: item.title,
      area: item.area,
      runner: item.runner,
      skeleton: item.skeleton,
      components: useCaseComponentsById.get(item.id) ?? [],
      triggerReasons: item.triggerReasons,
    })),
    ...selected.standaloneE2e.map(item => ({
      caseId: item.id,
      title: item.title,
      area: item.area,
      runner: (isPlatformAcceptanceCase(item.id) ? 'platform' : 'standalone') as ReleaseCaseFreshness['runner'],
      skeleton: false,
      components: item.components,
      triggerReasons: item.triggerReasons,
    })),
  ]

  const checkCommitFreshForCase = (
    commit: string,
    req: (typeof allRequired)[number],
  ): { fresh: boolean; staleComponents?: string[] } => {
    if (commit === input.toCommit) return { fresh: true }
    const delta = input.changesSinceCommit[commit]
    if (!delta) return { fresh: false }
    const deltaCompIds = new Set(delta.changedComponents.map(c => c.componentId))
    const staleDirect = req.components.filter(c => deltaCompIds.has(c)).sort()
    const deltaBaseComps = [...deltaCompIds].filter(c => {
      const tier = input.tiers.components[c]?.tier
      return tier === 'foundation' || tier === 'platform'
    }).sort()
    const hasBaseDelta = deltaBaseComps.length > 0 || delta.unmappedSourceFiles.length > 0
    if (staleDirect.length > 0) return { fresh: false, staleComponents: staleDirect }
    if (req.skeleton && hasBaseDelta) {
      return { fresh: false, staleComponents: deltaBaseComps.length ? deltaBaseComps : ['unmapped-shared-source'] }
    }
    return { fresh: true }
  }

  const caseFreshness: ReleaseCaseFreshness[] = []
  const windowsRerun: string[] = []
  const linuxRerun: string[] = []
  const standaloneRerun: Array<{ id: string; title: string; command: string }> = []
  const standaloneById = new Map(selected.standaloneE2e.map(item => [item.id, item]))

  for (const req of allRequired) {
    const obsList = observationsByCase.get(req.caseId) ?? []
    const latest = obsList[0]
    const latestPass = obsList.find(o => o.outcome.status === 'passed')
    let status: CaseFreshnessStatus
    let staleComponents: string[] | undefined
    const latestStatus: RunCaseStatus | undefined = latest?.outcome.status

    if (latest && (latest.outcome.status === 'failed' || latest.outcome.status === 'error')) {
      const freshness = checkCommitFreshForCase(latest.commit, req)
      if (freshness.fresh) {
        status = 'blocked'
      } else {
        status = 'stale'
        staleComponents = freshness.staleComponents
      }
    } else if (!latestPass) {
      status = 'uncovered'
    } else {
      const freshness = checkCommitFreshForCase(latestPass.commit, req)
      if (freshness.fresh) {
        status = 'fresh_pass'
      } else {
        status = 'stale'
        staleComponents = freshness.staleComponents
      }
    }

    const reportAnchor = latest && (status === 'blocked' || (status === 'stale' && !latestPass)) ? latest.run : latestPass?.run
    caseFreshness.push({
      caseId: req.caseId,
      title: req.title,
      area: req.area,
      runner: req.runner,
      skeleton: req.skeleton,
      status,
      triggerReasons: req.triggerReasons,
      ...(latestPass ? {
        lastPassCommit: latestPass.commit,
        lastPassVersion: latestPass.run.target.label,
        ...(latestPass.run.finishedAt ?? latestPass.run.startedAt ? { lastPassAt: latestPass.run.finishedAt ?? latestPass.run.startedAt } : {}),
      } : {}),
      ...(reportAnchor ? { lastReport: reportAnchor.report } : {}),
      ...(latestStatus ? { latestStatus } : {}),
      ...(staleComponents?.length ? { staleComponents } : {}),
    })

    if (status !== 'fresh_pass') {
      if (req.runner === 'windows') windowsRerun.push(req.caseId)
      else if (req.runner === 'linux') linuxRerun.push(req.caseId)
      else {
        const st = standaloneById.get(req.caseId)
        if (st) standaloneRerun.push({ id: st.id, title: st.title, command: pinnedRerunCommand(st.id, input.toCommit) ?? st.command })
      }
    }
  }

  const rerunCommands = buildRerunCommands(windowsRerun, linuxRerun, standaloneRerun, {
    baselineCommit: input.fromCommit,
    targetCommit: input.toCommit,
    channel: 'main',
  })
  if (rerunCommands.windows) rerunCommands.windows += ' --testing-context "${ICODE_WINDOWS_TESTING_CONTEXT:?}"'
  if (rerunCommands.linux) rerunCommands.linux += ' --testing-context "${ICODE_LINUX_TESTING_CONTEXT:?}"'
  const overallStatus = caseFreshness.every(item => item.status === 'fresh_pass') ? 'ready' : 'needs_verification'

  return checkedReleaseReadiness({
    schemaVersion: 2,
    sourceId: input.sourceId,
    fromCommit: input.fromCommit,
    toCommit: input.toCommit,
    ...(input.fromLabel ? { fromLabel: input.fromLabel } : {}),
    targetVersion: input.targetVersion,
    status: overallStatus,
    platformEscalationAdvised: selected.platformIds.length > 0 || input.overallDiff.unmappedSourceFiles.length > 0,
    platformChangedComponents: selected.platformIds,
    foundationChangedComponents: selected.foundationIds,
    releaseScopeByArea,
    caseFreshness,
    rerunCommands,
    integrationOnlyComponents: selected.integrationOnly,
    generatedAt: input.generatedAt,
  })
}

export function formatReleaseReadinessMarkdown(
  snapshot: ReleaseReadinessSnapshotInput,
  options: { uiUrl?: string; offlineNotice?: string } = {},
): string {
  const gate = summarizeReadinessSoftGate(snapshot)
  const statusLabel = gate.decision === 'all_fresh_pass'
    ? 'Ready（全部必跑项已新鲜通过）'
    : gate.decision === 'has_failures_only'
      ? `已有全部结果（存在 ${gate.failedWithResult.length} 项失败/异常，不硬阻断 PROD，请人工决策）`
      : `Needs Verification（缺少 ${gate.missingResult.length} 项当前有效结果，需补跑）`
  const lines: string[] = [
    `## 发版就绪报告 · ${snapshot.targetVersion}`,
    '',
    `- **版本区间**：\`${snapshot.fromLabel ?? snapshot.fromCommit.slice(0, 12)}\` → \`${snapshot.toCommit.slice(0, 12)}\``,
    `- **就绪结论**：${statusLabel}`,
    `- **三态统计**：必跑 ${gate.total} · 新鲜通过 ${gate.freshPass.length} · 已有结果但失败/异常 ${gate.failedWithResult.length} · 缺少有效结果 ${gate.missingResult.length}`,
  ]
  if (options.uiUrl) {
    lines.push(`- **Teams 质量交付页**：${options.uiUrl}`)
  }
  if (options.offlineNotice) {
    lines.push(`- **质量数据源说明**：${options.offlineNotice}`)
  }
  if (snapshot.platformEscalationAdvised) {
    lines.push(`- **底座变更警示**：触及平台底座（${snapshot.platformChangedComponents.join('、') || '未归属共享源码'}），全部 \`skeleton\` 与平台真环境验收已纳入必跑，请发版负责人确认是否升级为 \`business-full\`。`)
  }
  if (snapshot.integrationOnlyComponents.length) {
    lines.push(`- **无实机 E2E（仅源码集成覆盖）**：${snapshot.integrationOnlyComponents.map(c => `\`${c.componentId}\`（${c.area}）`).join('、')}`)
  }

  lines.push('', '### 版本业务变更范围（Release Scope）')
  if (!snapshot.releaseScopeByArea.length) {
    lines.push('- 无业务组件变更。')
  } else {
    for (const group of snapshot.releaseScopeByArea) {
      lines.push('', `#### ${group.area}`)
      for (const pr of group.prs) {
        const text = pr.businessSummary ?? pr.summaryExemptReason ?? pr.title
        lines.push(`- #${pr.prNumber} ${text}（\`${pr.components.join('`, `')}\`）`)
      }
    }
  }

  lines.push('', '### 必跑真环境验收三态明细')
  if (!snapshot.caseFreshness.length) {
    lines.push('- 无需运行真环境验收。')
  } else {
    if (gate.missingResult.length) {
      lines.push('', '#### 缺少当前有效结果（需补跑）')
      for (const item of gate.missingResult) {
        const extra = item.staleComponents?.length ? `（失效组件: ${item.staleComponents.join(', ')}）` : ''
        const passRef = item.lastPassCommit ? ` · 上次 PASS: \`${item.lastPassCommit.slice(0, 8)}\`` : ''
        lines.push(`- [${item.status}] \`${item.caseId}\` ${item.title}（${item.area} / ${item.runner}）${extra}${passRef}`)
      }
    }
    if (gate.failedWithResult.length) {
      lines.push('', '#### 已有结果但失败/异常（不硬阻断，供发版决策）')
      for (const item of gate.failedWithResult) {
        const resultLabel = item.latestStatus === 'error' ? 'INFRA/异常' : 'FAIL/失败'
        const reportRef = item.lastReport ? ` · [原报告](${item.lastReport.url})` : ''
        lines.push(`- [blocked · ${resultLabel}] \`${item.caseId}\` ${item.title}（${item.area} / ${item.runner}）${reportRef}`)
      }
    }
    if (gate.freshPass.length) {
      lines.push('', '#### 已新鲜通过（fresh_pass）')
      for (const item of gate.freshPass) {
        const passRef = item.lastPassCommit ? ` · 最近 PASS: \`${item.lastPassCommit.slice(0, 8)}\`` : ''
        const reportRef = item.lastReport ? ` · [原报告](${item.lastReport.url})` : ''
        lines.push(`- [fresh_pass] \`${item.caseId}\` ${item.title}（${item.area}）${passRef}${reportRef}`)
      }
    }
  }

  const cmds = gate.missingResult.length ? gate.missingRerunCommands : snapshot.rerunCommands
  if (cmds.windows || cmds.linux || cmds.standalone.length) {
    lines.push('', gate.missingResult.length ? '### 最小补跑命令（仅缺少结果项）' : '### 最小补跑命令')
    if (cmds.windows) lines.push('- **Windows 桌面池**：', '```bash', cmds.windows, '```')
    if (cmds.linux) lines.push('- **Linux Codex 节点池**：', '```bash', cmds.linux, '```')
    for (const st of cmds.standalone) {
      const kind = isPlatformAcceptanceCase(st.id) ? '平台真环境验收' : '独立专项'
      lines.push(`- **${st.title}（${kind}）**：\`${st.command}\``)
    }
  }
  return lines.join('\n') + '\n'
}

export async function listMainCommitsBetween(root: string, fromCommit: string, toCommit: string): Promise<Set<string>> {
  assertValidGitRef(fromCommit, 'fromCommit')
  assertValidGitRef(toCommit, 'toCommit')
  const { stdout } = await execFileAsync(
    'git',
    ['rev-list', '--first-parent', '--end-of-options', `${fromCommit}..${toCommit}`],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  )
  const set = new Set(stdout.split('\n').map(s => s.trim()).filter(Boolean))
  set.add(fromCommit)
  set.add(toCommit)
  return set
}
