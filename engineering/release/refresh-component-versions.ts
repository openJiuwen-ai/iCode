// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isPublicSourceContract } from '../architecture/source-boundaries.js'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import type { ReleaseManifest } from './contracts/releases.js'
import type { ComponentDependency } from '../../framework/shared/plugin-contracts/declarations.js'
import { checkedDependencyDeclarations } from '../../framework/shared/plugin-validation/declarations.js'
import { compareReleaseVersions } from './contracts/release-versions.js'
import { sourceInputs, validatePlannedDependencies } from './incremental-plan.js'
import { authoredRuntimeManifests } from './source-declarations.js'
import { mainVersionOrigins } from './publish-main-versions.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { selectDeclaredMainVersion } from './src/main-release-selection.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { releaseComponentIds } from './src/release-request.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { clientPlatformIds } from './contracts/client-platform.js'
import { pluginCatalog } from './contracts/plugin-catalog.generated.js'
import type { DeliveryRelease, DeliveryReleaseInput, ReleaseReadinessSnapshotInput } from '../testing/project-testing/contracts/index.js'
import { isPlatformAcceptanceCase, summarizeReadinessSoftGate } from '../testing/project-testing/contracts/index.js'
import {
  evaluateVersionRefreshVerification,
  type ComponentTiersConfig,
  type RunEvidenceRecord,
  type VersionRefreshVerificationResult,
} from '../testing/project-testing/impact.js'
import {
  DEFAULT_API_TOKEN_ENV,
  DEFAULT_SERVICE_URL_ENV,
  fetchProjectTestingRelease,
  fetchProjectTestingReleases,
  fetchProjectTestingRuns,
  submitTestingBundle,
} from '../testing/project-testing/io.js'
import {
  buildDeliveryReleaseForStage,
  computeReleaseReadinessForRange,
  readinessIdOf,
  resolveAutoBaseline,
} from '../testing/project-testing/releases.js'

const versionsPath = 'engineering/release/versions.json'
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const commitPattern = /^[a-f0-9]{40}$/
type Command = (args: string[], input?: string) => string
interface Declarations { schemaVersion: 1; deliveryVersion: string; clientVersion?: string; serverVersion?: string; components: Record<string, string> }
interface Input { sha256: string; files: string[]; projectedDigests?: Record<string, string> }
interface PluginComparison { componentId: string; version: string; baselineCommit: string }
interface RefreshReader {
  git: Command
  inputs(commit: string, components: string[]): Record<string, Input | null> | Promise<Record<string, Input | null>>
  comparePluginOutputs?: (source: string, components: PluginComparison[]) => Record<string, boolean>
}
function comparePluginOutputs(sourceCommit: string, components: PluginComparison[]): Record<string, boolean> {
  const script = fileURLToPath(new URL('./compare_plugin_outputs.py', import.meta.url))
  const result = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', script], {
    input: JSON.stringify({ sourceCommit, components }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
  })
  return JSON.parse(result)
}
export interface VersionRefreshPlan {
  sourceCommit: string
  catalogRevision: string
  declarations: Declarations
  components: Array<{ componentId: string; from: string; to: string; status: 'changed' | 'same' | 'pending'; baselineCommit: string; changedFiles: string[]; identicalPluginOutput?: true }>
  assembly: Array<{ componentId: string; changedFiles: string[] }>
  delivery: { from: string; to: string }
}

function command(file: string, args: string[], input?: string, cwd?: string): string {
  try { return execFileSync(file, args, { input, cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).trim() }
  catch { throw new Error(`${file} ${args[0]} failed; inspect the original operation before retrying`) }
}
const git: Command = (args, input) => command('git', args, input)
const nextPatch = (version: string) => version.replace(/\d+$/, patch => String(BigInt(patch) + 1n))

function isSharedPluginInput(path: string): boolean {
  return path.startsWith('packages/plugin-sdk/')
    || path.startsWith('business/shared/')
    || /^business\/(domain|foundation)\/[^/]+\/(?:contracts\/|src\/(?:contract\.ts$|(?:shared|contract)\/))/.test(path)
    || (path.startsWith('framework/') && isPublicSourceContract(path))
}

export function checkedVersionDeclarations(value: unknown, expected = releaseComponentIds): Declarations {
  const declarations = value as Declarations
  if (!declarations || declarations.schemaVersion !== 1 || !stable.test(declarations.deliveryVersion)
    || (declarations.clientVersion !== undefined || declarations.serverVersion !== undefined) && (!stable.test(declarations.clientVersion ?? '') || !stable.test(declarations.serverVersion ?? ''))
    || !declarations.components || typeof declarations.components !== 'object' || Array.isArray(declarations.components)
    || Object.values(declarations.components).some(version => typeof version !== 'string' || !stable.test(version))
    || JSON.stringify(Object.keys(declarations.components).sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error('invalid or incomplete component version declarations')
  }
  return declarations
}

export async function scanComponentVersions(source: string, declarations: Declarations, catalog: ReleaseCatalogSnapshot,
  reader: RefreshReader = { git, inputs: sourceInputs }): Promise<VersionRefreshPlan> {
  if (!commitPattern.test(source) || !/^[a-f0-9]{64}$/.test(catalog.revision)) throw new Error('fixed source and committed catalog required')
  const pending: Record<string, string> = {}, baselines = new Map<string, string>()
  for (const [id, version] of Object.entries(declarations.components)) {
    const history = catalog.releases[id] ?? {}
    if (selectDeclaredMainVersion(id, version, history, catalog.withdrawn) === 'build') pending[id] = version
    else {
      const release = history[version] as ReleaseManifest
      baselines.set(id, release.source?.commit ?? '')
    }
  }
  for (const [id, commit] of mainVersionOrigins(source, pending, reader.git)) baselines.set(id, commit)
  const full = Object.values(catalog.combinations).filter(item => item.scope === 'all' && stable.test(item.version ?? '')
    && ['main', 'refs/heads/main'].includes(item.source.ref)).sort((a, b) => compareReleaseVersions(b.version!, a.version!))[0]
  if (full) {
    let assemblySource = full.source.commit
    if (compareReleaseVersions(declarations.deliveryVersion, full.version!) > 0) {
      const history = reader.git(['log', '--first-parent', '--reverse', '--format=%H', source, '--', versionsPath]).split('\n').filter(Boolean)
      const origin = history.find(commit => JSON.parse(reader.git(['show', `${commit}:${versionsPath}`])).deliveryVersion === declarations.deliveryVersion)
      if (!origin) throw new Error('pending delivery version has no main source')
      assemblySource = origin
    }
    for (const id of ['bootstrap', 'server-install']) baselines.set(id, assemblySource)
  }
  const needed = new Map<string, string[]>([[source, [...baselines.keys()]]])
  for (const [id, commit] of baselines) {
    if (!commitPattern.test(commit)) throw new Error(`missing baseline source for ${id}`)
    if (commit === source) continue
    needed.set(commit, [...(needed.get(commit) ?? []), id])
  }
  const inputs = new Map<string, Record<string, Input | null>>()
  for (const [commit, ids] of needed) {
    let object = reader.git(['cat-file', '--batch-check=%(objecttype)'], `${commit}\n`)
    if (object === `${commit} missing`) {
      reader.git(['fetch', '--no-tags', '--no-recurse-submodules', '--', 'origin', commit])
      object = reader.git(['cat-file', '--batch-check=%(objecttype)'], `${commit}\n`)
    }
    if (object !== 'commit') throw new Error(`baseline source is unavailable: ${commit}`)
    reader.git(['merge-base', '--is-ancestor', commit, source])
    const values = await reader.inputs(commit, ids)
    for (const id of ids) if (!values[id] || !/^[a-f0-9]{64}$/.test(values[id]!.sha256) || !Array.isArray(values[id]!.files)) throw new Error(`build inputs cannot prove ${id}@${commit}`)
    inputs.set(commit, values)
  }
  const diffs = new Map<string, string[]>()
  const comparison = (id: string) => {
    const baseline = baselines.get(id)!, current = inputs.get(source)![id]!, previous = inputs.get(baseline)![id]!
    const changed = current.sha256 !== previous.sha256
    if (changed && !diffs.has(baseline)) diffs.set(baseline, reader.git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', baseline, source, '--']).split('\0').filter(Boolean))
    const paths = new Set([...current.files, ...previous.files])
    const sameFiles = current.files.length === previous.files.length && current.files.every((file, index) => file === previous.files[index])
    const projectedUnchanged = (path: string) => {
      if (path === 'engineering/release/release-components.json' && sameFiles) return true
      return Boolean(current.projectedDigests && previous.projectedDigests
        && Object.hasOwn(current.projectedDigests, path) && Object.hasOwn(previous.projectedDigests, path)
        && current.projectedDigests[path] === previous.projectedDigests[path])
    }
    return { changed, changedFiles: changed ? diffs.get(baseline)!.filter(path => paths.has(path) && !projectedUnchanged(path)).sort() : [] }
  }
  const next = structuredClone(declarations)
  const components: VersionRefreshPlan['components'] = []
  const comparisons = new Map(Object.keys(declarations.components).map(id => [id, comparison(id)]))
  const pluginIds = new Set(pluginCatalog.flatMap(plugin => [plugin.client, plugin.service]))
  const replay: PluginComparison[] = []
  for (const [id, result] of comparisons) {
    if (pluginIds.has(id) && result.changedFiles.length && result.changedFiles.every(isSharedPluginInput)) {
      replay.push({ componentId: id, version: declarations.components[id]!, baselineCommit: baselines.get(id)! })
    }
  }
  const identical = replay.length ? (reader.comparePluginOutputs ?? comparePluginOutputs)(source, replay) : {}
  if (Object.keys(identical).length !== replay.length || replay.some(item => typeof identical[item.componentId] !== 'boolean')) {
    throw new Error('incomplete fixed-version plugin output comparison')
  }
  for (const [id, version] of Object.entries(declarations.components)) {
    const result = comparisons.get(id)!
    const changed = result.changed && !identical[id]
    const to = changed ? nextPatch(version) : version
    next.components[id] = to
    components.push({ componentId: id, from: version, to, status: changed ? 'changed' : id in pending ? 'pending' : 'same',
      baselineCommit: baselines.get(id)!, changedFiles: result.changedFiles, ...(identical[id] ? { identicalPluginOutput: true } : {}) })
  }
  const assembly = full ? ['bootstrap', 'server-install'].flatMap(id => {
    const result = comparison(id)
    return result.changed ? [{ componentId: id, changedFiles: result.changedFiles }] : []
  }) : []
  const clientIds = new Set<string>([...clientPlatformIds, ...pluginCatalog.flatMap(plugin => plugin.client ? [plugin.client] : []), 'skill-teams-collaboration', 'skill-teams-configuration', 'skill-teams-domain-sharing'])
  const serverIds = new Set(['control-host', 'business-host', 'control-cli', 'server-runtime', 'server-deployment', ...pluginCatalog.flatMap(plugin => plugin.service ? [plugin.service] : [])])
  const changed = components.filter(item => item.status === 'changed')
  const authoredDependencies = new Map<string, ComponentDependency[]>()
  const manifestPaths = reader.git(['ls-tree', '-r', '--name-only', source, '--', 'business', 'engineering/release/skills']).split('\n')
    .filter(path => /^(?:business\/(?:domain|foundation|third-party)\/.+\/(?:manifest|server-manifest)\.json|engineering\/release\/skills\/[^/]+\.json)$/.test(path))
  for (const path of manifestPaths) {
    for (const manifest of authoredRuntimeManifests(path, JSON.parse(reader.git(['show', `${source}:${path}`])))) {
      const id = manifest.componentId ?? manifest.id
      if (!id || !(id in next.components)) continue
      if (authoredDependencies.has(id)) throw new Error(`duplicate source component declaration: ${id}`)
      authoredDependencies.set(id, checkedDependencyDeclarations(manifest.dependencies, id))
    }
  }
  const plannedComponents = components.map(item => ({
    componentId: item.componentId,
    version: item.to,
    dependencies: item.status === 'same'
      ? (catalog.releases[item.componentId]?.[item.to] as ReleaseManifest | undefined)?.dependencies ?? authoredDependencies.get(item.componentId) ?? []
      : authoredDependencies.get(item.componentId) ?? [],
  }))
  validatePlannedDependencies(plannedComponents)
  if (next.clientVersion && (changed.some(item => clientIds.has(item.componentId)) || assembly.some(item => item.componentId === 'bootstrap'))) next.clientVersion = nextPatch(next.clientVersion)
  if (next.serverVersion && (changed.some(item => serverIds.has(item.componentId)) || assembly.some(item => item.componentId === 'server-install'))) next.serverVersion = nextPatch(next.serverVersion)
  if (components.some(item => item.status === 'changed') || assembly.length) {
    const highest = Object.values(catalog.combinations).filter(item => !item.product).map(item => item.version).filter((version): version is string => typeof version === 'string' && stable.test(version))
      .sort((a, b) => compareReleaseVersions(b, a))[0]
    next.deliveryVersion = nextPatch(highest && compareReleaseVersions(highest, next.deliveryVersion) > 0 ? highest : next.deliveryVersion)
  }
  return { sourceCommit: source, catalogRevision: catalog.revision, declarations: next, components, assembly,
    delivery: { from: declarations.deliveryVersion, to: next.deliveryVersion } }
}

const defaultComponentTiersPath = fileURLToPath(new URL('../testing/project-testing/component-tiers.json', import.meta.url))
let cachedDefaultTiers: ComponentTiersConfig | undefined
function loadDefaultComponentTiersSync(): ComponentTiersConfig {
  if (!cachedDefaultTiers) {
    cachedDefaultTiers = JSON.parse(readFileSync(defaultComponentTiersPath, 'utf8')) as ComponentTiersConfig
  }
  return cachedDefaultTiers
}

export interface VersionRefreshBodyOptions {
  verification?: VersionRefreshVerificationResult
  offlineFreshnessNotice?: string
  qualityUiUrl?: string
}

export interface VersionRefreshQualityOptions {
  projectId: string
  sourceId?: string
  client?: string
  serviceUrl?: string
  tokenEnv?: string
  prodBaselineCommit?: string
  prodBaselineLabel?: string
  repositoryUrl?: string
  uiUrl?: string
  env?: NodeJS.ProcessEnv
  fetchRuns?: () => Promise<RunEvidenceRecord[]>
  fetchReleases?: () => Promise<DeliveryRelease[]>
  computeReadiness?: (args: {
    fromCommit: string
    toCommit: string
    fromLabel?: string
    targetVersion: string
    runs: readonly RunEvidenceRecord[]
    plan: VersionRefreshPlan
  }) => Promise<ReleaseReadinessSnapshotInput>
  sync?: (payload: { readiness: ReleaseReadinessSnapshotInput; release: DeliveryReleaseInput }) => Promise<void>
}

const sharedInputComponentThreshold = 10
const maxComponentChangedFilesDisplay = 3
const maxSharedInputsDisplay = 12
const maxIdenticalFilesDisplay = 3
const maxPrBodyChars = 60_000

function summarizeFileList(files: readonly string[], limit: number, emptyLabel: string): string {
  if (!files.length) return emptyLabel
  if (files.length <= limit) return files.join(', ')
  return `${files.slice(0, limit).join(', ')} 等 ${files.length} 个文件`
}

function formatComponentChangedCell(
  changedFiles: readonly string[],
  sharedFileSet: ReadonlySet<string>,
  fileDisplayLimit: number,
): string {
  if (!changedFiles.length) return '构建输入摘要变化'
  const ownFiles = changedFiles.filter(file => !sharedFileSet.has(file))
  const sharedCount = changedFiles.length - ownFiles.length
  if (!ownFiles.length) return `仅共享构建输入变化（${sharedCount} 个文件）`
  if (fileDisplayLimit <= 0) {
    return sharedCount > 0
      ? `组件自身 ${ownFiles.length} 个 + 共享 ${sharedCount} 个文件`
      : `共 ${ownFiles.length} 个文件`
  }
  const ownSummary = summarizeFileList(ownFiles, fileDisplayLimit, '')
  return sharedCount > 0 ? `${ownSummary}（另含 ${sharedCount} 个共享输入）` : ownSummary
}

function renderVersionRefreshBodyContent(
  plan: VersionRefreshPlan,
  verification: VersionRefreshVerificationResult,
  options: VersionRefreshBodyOptions,
  budget: {
    fileDisplayLimit: number
    sharedDisplayLimit: number
    identicalDisplayLimit: number
    maxIdenticalEntries: number
  },
): string {
  const changed = plan.components.filter(item => item.status === 'changed')
  const changedMap = new Map(changed.map(item => [item.componentId, item]))
  const fileCounts = new Map<string, number>()
  for (const item of changed) {
    for (const file of item.changedFiles) {
      fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1)
    }
  }
  const sharedEntries = [...fileCounts.entries()]
    .filter(([, count]) => count >= sharedInputComponentThreshold)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const sharedFileSet = new Set(sharedEntries.map(([file]) => file))

  const identicalItems = plan.components.filter(item => item.identicalPluginOutput)
  const identical = identicalItems.slice(0, budget.maxIdenticalEntries)
    .map(item => `- ${item.componentId}@${item.from} — ${summarizeFileList(item.changedFiles, budget.identicalDisplayLimit, '构建输入摘要变化')}`)
  if (identicalItems.length > budget.maxIdenticalEntries) {
    identical.push(`- …（其余 ${identicalItems.length - budget.maxIdenticalEntries} 个插件已省略）`)
  }

  const tierSections: Array<{ key: 'platform' | 'foundation' | 'domain'; heading: string }> = [
    { key: 'platform', heading: '平台底座组件（platform）' },
    { key: 'foundation', heading: '平台基础插件（foundation）' },
    { key: 'domain', heading: '业务领域插件（domain）' },
  ]
  const tierCounts = [
    `platform ${verification.changedByTier.platform.length}`,
    `foundation ${verification.changedByTier.foundation.length}`,
    `domain ${verification.changedByTier.domain.length}`,
  ].join(' / ')

  const lines: string[] = [
    '## 关联任务',
    '',
    '- 纯版本刷新 PR 仅变更 `engineering/release/versions.json`，按仓库研发门禁规则自动豁免关联 Teams 任务。',
    '',
    '## 业务变更摘要',
    '',
    `按真实构建输入扫描 main，生成交付版本 \`${plan.delivery.from} → ${plan.delivery.to}\` 的组件升版声明（真实升版组件 ${changed.length} 个：${tierCounts}`
      + `${plan.assembly.length ? `；组包输入变化：${plan.assembly.map(item => item.componentId).join(', ')}` : ''}`
      + `${identicalItems.length ? `；另有 ${identicalItems.length} 个插件同版本出包一致已去噪保留原版本` : ''}）。`
      + '无业务功能代码改动，合入后由现有 main 工作流按声明统一出包，兼容性与 major/minor 调整仍需维护者审查。',
    '',
    '## 变更说明',
    '',
    `- **源码提交**：\`${plan.sourceCommit}\``,
    `- **发布目录**：\`${plan.catalogRevision}\``,
    `- **交付版本**：\`${plan.delivery.from} → ${plan.delivery.to}\``
      + (plan.declarations.clientVersion || plan.declarations.serverVersion
        ? `（client \`${plan.declarations.clientVersion ?? '—'}\` / server \`${plan.declarations.serverVersion ?? '—'}\`）`
        : ''),
    `- **组包输入变化**：${plan.assembly.map(item => `\`${item.componentId}\``).join('、') || '无'}`,
  ]

  if (sharedEntries.length) {
    lines.push('', `### 共享构建输入变化（影响 ≥${sharedInputComponentThreshold} 个组件，共 ${sharedEntries.length} 个文件）`, '')
    if (budget.sharedDisplayLimit > 0) {
      for (const [file, count] of sharedEntries.slice(0, budget.sharedDisplayLimit)) {
        lines.push(`- \`${file}\`（影响 ${count} 个组件）`)
      }
      if (sharedEntries.length > budget.sharedDisplayLimit) {
        lines.push(`- …（其余 ${sharedEntries.length - budget.sharedDisplayLimit} 个共享输入文件已省略）`)
      }
    } else {
      lines.push(`- 共 ${sharedEntries.length} 个共享输入文件变化（因正文长度预算已折叠明细）`)
    }
  }

  for (const section of tierSections) {
    const items = verification.changedByTier[section.key]
      .map(info => changedMap.get(info.componentId))
      .filter((item): item is VersionRefreshPlan['components'][number] => Boolean(item))
    if (!items.length) continue
    lines.push('', `### ${section.heading}`, '', '| 组件 | 版本 | 变化输入 |', '| --- | --- | --- |')
    for (const item of items) {
      const cell = formatComponentChangedCell(item.changedFiles, sharedFileSet, budget.fileDisplayLimit)
      lines.push(`| ${item.componentId} | ${item.from} → ${item.to} | ${cell} |`)
    }
  }

  if (identical.length) {
    lines.push('', '### 同版本出包一致，保留版本（已过滤噪声）', '', ...identical)
  }

  lines.push('', 'MAIN 按完整版本声明统一出包；未变化组件保留版本，已有包复用，待发布版本同批构建。')

  lines.push('', '## 开发调测说明', '')
  if (verification.escalation === 'platform-review') {
    lines.push('> [!IMPORTANT] 本次升版涉及平台底座（`platform`）：已自动纳入全部 `skeleton` 核心骨架与平台真环境验收项（Docker 容器升级实验台、Windows 原生安装、跨版本发版验收），请发版负责人评估是否升级为 `business-full`。', '')
  } else if (verification.escalation === 'skeleton') {
    lines.push('> [!NOTE] 本次升版涉及平台基础插件（`foundation`）：已自动追加全部 `skeleton` 核心骨架业务 E2E。', '')
  }

  const winCases = verification.requiredCases.filter(c => c.runner === 'windows')
  const linuxCases = verification.requiredCases.filter(c => c.runner === 'linux')
  lines.push('### 本版本完整必跑验证清单（基于真实升版组件）')
  lines.push(`- **受影响业务域**：${verification.affectedAreas.length ? verification.affectedAreas.join('、') : '无'}`)
  lines.push(`- **Windows 业务 E2E（${winCases.length}）**：${winCases.length ? winCases.map(c => `\`${c.id}\``).join('、') : '无'}`)
  lines.push(`- **Linux Codex E2E（${linuxCases.length}）**：${linuxCases.length ? linuxCases.map(c => `\`${c.id}\``).join('、') : '无'}`)
  lines.push(`- **独立业务专项 E2E（${verification.businessStandaloneE2e.length}）**：${verification.businessStandaloneE2e.length ? verification.businessStandaloneE2e.map(c => `\`${c.id}\` ${c.title}`).join('、') : '无'}`)
  lines.push(`- **平台真环境验收（${verification.platformAcceptance.length}）**：${verification.platformAcceptance.length ? verification.platformAcceptance.map(c => `\`${c.id}\` ${c.title}`).join('、') : '无'}`)
  if (verification.integrationOnlyComponents.length) {
    lines.push(`- **无实机 E2E 盲区（仅源码集成覆盖）**：${verification.integrationOnlyComponents.map(c => `\`${c.componentId}\`（${c.area}）`).join('、')}`)
  }

  if (verification.cumulativeReadiness) {
    const snap = verification.cumulativeReadiness
    const gate = summarizeReadinessSoftGate(snap)
    lines.push(
      '',
      '### Teams Freshness 累计发版就绪统计',
      `- **累计对比区间**：\`${snap.fromLabel ?? snap.fromCommit.slice(0, 12)}\` → \`${snap.targetVersion}\` (\`${snap.toCommit.slice(0, 12)}\`)`,
      `- **三态统计**：必跑 ${gate.total} · 已新鲜通过 ${gate.freshPass.length} · 已有结果但失败/异常 ${gate.failedWithResult.length} · 缺少结果需补跑 ${gate.missingResult.length}`,
    )
    if (options.qualityUiUrl) {
      lines.push(`- **Teams 质量交付页**：${options.qualityUiUrl}`)
    }
    const cmds = gate.missingResult.length ? gate.missingRerunCommands : snap.rerunCommands
    if (cmds.windows || cmds.linux || cmds.standalone.length) {
      lines.push('', '### 最小补跑命令（按执行器分组）')
      if (cmds.windows) lines.push('- **Windows 桌面池**：', '```bash', cmds.windows, '```')
      if (cmds.linux) lines.push('- **Linux Codex 节点池**：', '```bash', cmds.linux, '```')
      for (const st of cmds.standalone) {
        const kind = isPlatformAcceptanceCase(st.id) ? '平台真环境验收' : '独立专项'
        lines.push(`- **${st.title}（${kind}）**：\`${st.command}\``)
      }
    }
  } else {
    const notice = options.offlineFreshnessNotice
      ?? '未连接质量服务，未做历史 Freshness 复用；以下为基于本次升版组件离线推导的完整必跑范围与执行命令。'
    lines.push('', `> [!NOTE] ${notice}`)
    const cmds = verification.rerunCommands
    if (cmds.windows || cmds.linux || cmds.standalone.length) {
      lines.push('', '### 必跑执行命令（离线推导，按执行器分组）')
      if (cmds.windows) lines.push('- **Windows 桌面池**：', '```bash', cmds.windows, '```')
      if (cmds.linux) lines.push('- **Linux Codex 节点池**：', '```bash', cmds.linux, '```')
      for (const st of cmds.standalone) {
        const kind = isPlatformAcceptanceCase(st.id) ? '平台真环境验收' : '独立专项'
        lines.push(`- **${st.title}（${kind}）**：\`${st.command}\``)
      }
    }
  }

  lines.push('', 'PR 必要源码态门禁由 CI 自动执行；合入 `main` 并完成 `Deploy MAIN` 后按上述清单补跑真环境验收，发版前由 `Deploy PROD` 软门禁核验结果。')
  return lines.join('\n') + '\n'
}

export function versionRefreshBody(plan: VersionRefreshPlan, options: VersionRefreshBodyOptions = {}): string {
  const verification = options.verification ?? evaluateVersionRefreshVerification({
    plan,
    tiers: loadDefaultComponentTiersSync(),
  })
  const identicalCount = plan.components.filter(item => item.identicalPluginOutput).length
  const tiers = [
    {
      fileDisplayLimit: maxComponentChangedFilesDisplay,
      sharedDisplayLimit: maxSharedInputsDisplay,
      identicalDisplayLimit: maxIdenticalFilesDisplay,
      maxIdenticalEntries: identicalCount,
    },
    {
      fileDisplayLimit: 0,
      sharedDisplayLimit: 5,
      identicalDisplayLimit: 1,
      maxIdenticalEntries: 10,
    },
    {
      fileDisplayLimit: 0,
      sharedDisplayLimit: 0,
      identicalDisplayLimit: 0,
      maxIdenticalEntries: 5,
    },
  ]
  let rendered = ''
  for (const budget of tiers) {
    rendered = renderVersionRefreshBodyContent(plan, verification, options, budget)
    if (rendered.length <= maxPrBodyChars) return rendered
  }
  return rendered
}

export async function applyVersionRefresh(plan: VersionRefreshPlan, options: {
  pr: boolean
  repository?: string
  git?: Command
  gh?: Command
  validate?: (base: string, event?: string) => void
  quality?: VersionRefreshQualityOptions
}): Promise<string | undefined> {
  const repository = resolve(options.repository ?? '.')
  const runGit: Command = options.git ?? ((args, input) => command('git', ['-C', repository, ...args], input))
  const runGh: Command = options.gh ?? (args => command('gh', args, undefined, repository))
  const validate = options.validate ?? ((base: string, event?: string) => {
    const args = event ? ['engineering/testing/ci_evidence.py', 'validate-pr', '--base', base, '--event', event]
      : ['engineering/testing/test_scope.py', '--base', base, '--run']
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', args, { cwd: repository, stdio: 'inherit', timeout: 30 * 60_000 })
  })
  if (!plan.components.some(item => item.status === 'changed') && !plan.assembly.length) return undefined
  if (runGit(['rev-parse', 'HEAD']) !== plan.sourceCommit || runGit(['status', '--porcelain'])) throw new Error('version refresh requires the original clean source checkout')
  const branch = `codex/refresh-component-versions-${plan.sourceCommit.slice(0, 12)}`
  if (options.pr) runGit(['switch', '-c', branch])
  const target = join(repository, versionsPath), temporaryVersions = `${target}.${randomUUID()}.tmp`
  try {
    const file = await open(temporaryVersions, 'wx', 0o644)
    try { await file.writeFile(JSON.stringify(plan.declarations, null, 2) + '\n'); await file.sync() } finally { await file.close() }
    await rename(temporaryVersions, target)
  } finally { await rm(temporaryVersions, { force: true }) }
  if (!options.pr) return undefined
  validate(plan.sourceCommit)
  if (runGit(['diff', '--name-only']).split('\n').filter(Boolean).some(path => path !== versionsPath)
    || runGit(['diff', '--cached', '--name-only'])) throw new Error('validation changed additional files; inspect the checkout before committing')
  runGit(['add', '--', versionsPath])
  runGit(['commit', '-m', 'chore: refresh changed component versions'])

  let verification: VersionRefreshVerificationResult | undefined
  let computedReadiness: ReleaseReadinessSnapshotInput | undefined
  if (options.quality) {
    const q = options.quality
    const sourceId = q.sourceId ?? 'repository'
    const transportOpts = {
      projectId: q.projectId,
      ...(q.client ? { client: q.client } : { serviceUrl: q.serviceUrl, tokenEnv: q.tokenEnv ?? DEFAULT_API_TOKEN_ENV }),
      env: q.env,
    }
    const runs = q.fetchRuns
      ? await q.fetchRuns()
      : await fetchProjectTestingRuns({ ...transportOpts, sourceId })
    let fromCommit = q.prodBaselineCommit
    let fromLabel = q.prodBaselineLabel
    if (!fromCommit) {
      const releases = q.fetchReleases
        ? await q.fetchReleases()
        : await fetchProjectTestingReleases({ ...transportOpts, sourceId, status: 'released' })
      const anchor = await resolveAutoBaseline({ root: repository, toCommit: plan.sourceCommit, releases })
      fromCommit = anchor?.fromCommit ?? plan.sourceCommit
      if (!fromLabel) fromLabel = anchor?.fromLabel ?? plan.delivery.from
    }
    const readiness = q.computeReadiness
      ? await q.computeReadiness({
          fromCommit,
          toCommit: plan.sourceCommit,
          fromLabel,
          targetVersion: plan.delivery.to,
          runs,
          plan,
        })
      : (await computeReleaseReadinessForRange({
          root: repository,
          sourceId,
          fromCommit,
          toCommit: plan.sourceCommit,
          fromLabel,
          targetVersion: plan.delivery.to,
          runs,
          versionPlan: plan,
          repository: q.repositoryUrl,
        })).readiness
    computedReadiness = readiness
    verification = {
      ...evaluateVersionRefreshVerification({ plan, tiers: loadDefaultComponentTiersSync(), sourceId }),
      cumulativeReadiness: readiness,
    }
  }

  const temporary = await mkdtemp(join(tmpdir(), 'icode-version-refresh-'))
  try {
    const renderedBody = versionRefreshBody(plan, {
      ...(verification ? { verification } : {}),
      ...(options.quality?.uiUrl ? { qualityUiUrl: options.quality.uiUrl } : {}),
    })
    const body = join(temporary, 'body.md')
    await writeFile(body, renderedBody)
    const event = join(temporary, 'event.json')
    await writeFile(event, JSON.stringify({ pull_request: { body: renderedBody } }))
    validate(plan.sourceCommit, event)
    runGit(['push', '--set-upstream', 'origin', branch])
    const prUrl = runGh(['pr', 'create', '--base', 'main', '--head', branch, '--title', 'chore: refresh changed component versions', '--body-file', body])

    if (options.quality && computedReadiness) {
      const q = options.quality
      const sourceId = q.sourceId ?? 'repository'
      const changedCount = plan.components.filter(item => item.status === 'changed').length
      const existingRelease = q.sync
        ? null
        : await fetchProjectTestingRelease({
            projectId: q.projectId,
            sourceId,
            releaseKey: plan.delivery.to,
            ...(q.client ? { client: q.client } : { serviceUrl: q.serviceUrl, tokenEnv: q.tokenEnv ?? DEFAULT_API_TOKEN_ENV }),
            env: q.env,
          })
      const release = buildDeliveryReleaseForStage({
        sourceId,
        targetVersion: plan.delivery.to,
        stage: '候选',
        stageStatus: 'in_progress',
        fromCommit: computedReadiness.fromCommit,
        toCommit: plan.sourceCommit,
        fromLabel: computedReadiness.fromLabel,
        title: `版本刷新候选 ${plan.delivery.to}`,
        note: `升版 PR 已创建（真实升版组件 ${changedCount} 个）`,
        changeSummary: `交付版本 ${plan.delivery.from} → ${plan.delivery.to} · 升版组件 ${changedCount} 个`,
        readinessId: readinessIdOf(computedReadiness),
        links: /^https?:\/\//.test(prUrl) ? [{ title: '版本刷新 PR', url: prUrl }] : [],
        existing: existingRelease,
      })
      if (q.sync) {
        await q.sync({ readiness: computedReadiness, release })
      } else {
        await submitTestingBundle(
          { schemaVersion: 2, runs: [], readiness: computedReadiness, releases: [release] },
          {
            projectId: q.projectId,
            activate: false,
            ...(q.client ? { client: q.client } : { serviceUrl: q.serviceUrl, tokenEnv: q.tokenEnv ?? DEFAULT_API_TOKEN_ENV }),
            env: q.env,
          },
        )
      }
    }

    return prUrl
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

const usage = 'Usage: node --import tsx engineering/release/refresh-component-versions.ts [--write | --pr] --registry URL [--registry-config FILE] [--quality-project ID (--quality-service-url URL | --quality-client PATH)]\n'
  + 'Run from a clean, current main checkout. Default: scan only. --write: update versions.json. --pr: update, commit, push and create a PR.'
export async function runVersionRefresh(args: string[], report: (message: string) => void = console.log,
  createTelemetry: typeof setupTelemetry = setupTelemetry): Promise<void> {
  const { values } = parseArgs({ args, options: {
    write: { type: 'boolean' }, pr: { type: 'boolean' }, help: { type: 'boolean' },
    registry: { type: 'string' }, 'registry-config': { type: 'string' },
    'quality-project': { type: 'string' },
    'quality-source': { type: 'string' },
    'quality-service-url': { type: 'string' },
    'quality-token-env': { type: 'string' },
    'quality-client': { type: 'string' },
    'quality-ui-url': { type: 'string' },
    'prod-baseline-commit': { type: 'string' },
    'prod-baseline-label': { type: 'string' },
    'repository-url': { type: 'string' },
  }, strict: true, allowPositionals: false })
  if (values.help) { report(usage); return }
  if (values.write && values.pr) throw new Error('choose --write or --pr')
  const local = [...(values.registry ? ['--registry', values.registry] : []),
    ...(values['registry-config'] ? ['--registry-config', values['registry-config']] : [])]
  const qualityServiceUrl = values['quality-service-url']?.trim() || process.env[DEFAULT_SERVICE_URL_ENV]?.trim() || undefined
  const qualityClient = values['quality-client']?.trim() || undefined
  if (qualityClient && (qualityServiceUrl || values['quality-token-env'])) {
    throw new Error('quality transport modes are mutually exclusive: choose either --quality-client or --quality-service-url')
  }
  const quality: VersionRefreshQualityOptions | undefined = values['quality-project']
    ? {
        projectId: values['quality-project'],
        ...(values['quality-source'] ? { sourceId: values['quality-source'] } : {}),
        ...(qualityClient ? { client: qualityClient } : { serviceUrl: qualityServiceUrl, tokenEnv: values['quality-token-env'] ?? DEFAULT_API_TOKEN_ENV }),
        ...(values['prod-baseline-commit'] ? { prodBaselineCommit: values['prod-baseline-commit'] } : {}),
        ...(values['prod-baseline-label'] ? { prodBaselineLabel: values['prod-baseline-label'] } : {}),
        ...(values['repository-url'] ? { repositoryUrl: values['repository-url'] } : {}),
        ...(values['quality-ui-url'] ? { uiUrl: values['quality-ui-url'] } : {}),
      }
    : undefined
  const telemetry = createTelemetry({ serviceName: 'component-version-refresh' })
  try {
    await telemetry.observe.run('release.versions.refresh', {}, async operation => {
      const { registry, args: rest, assembleOnly } = await npmRegistryArguments(local, telemetry.observe)
      if (!registry || rest.length || assembleOnly) throw new Error(usage)
      if (git(['status', '--porcelain'])) throw new Error('version refresh requires a clean checkout')
      git(['fetch', '--no-tags', 'origin', 'main'])
      const source = git(['rev-parse', 'HEAD'])
      if (source !== git(['rev-parse', 'refs/remotes/origin/main'])) throw new Error('checkout must match current origin/main; update it before scanning')
      const declarations = checkedVersionDeclarations(JSON.parse(await readFile(versionsPath, 'utf8')))
      const captured = await fetchNpmReleaseCatalog(registry, undefined, {
        releases: Object.entries(declarations.components).map(([componentId, version]) => ({ componentId, version })),
        sourceRefs: [{ ref: 'main', channel: 'prod' }],
      })
      if (!captured) throw new Error('npm publication catalog is not initialized')
      const plan = await scanComponentVersions(source, declarations, captured.catalog)
      report(JSON.stringify(plan, null, 2))
      if (values.write || values.pr) {
        if (git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s/)[0] !== source) throw new Error('main advanced during scanning; start a new scan')
        if ((await fetchNpmReleaseCatalog(registry))?.catalog.revision !== plan.catalogRevision) throw new Error('publication catalog advanced during scanning; start a new scan')
        const url = await applyVersionRefresh(plan, { pr: Boolean(values.pr), ...(quality ? { quality } : {}) })
        if (url) report(url)
      }
      operation.result({ changed: plan.components.filter(item => item.status === 'changed').length, assembly: plan.assembly.length })
    })
  } finally { await telemetry.shutdown() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runVersionRefresh(process.argv.slice(2))
