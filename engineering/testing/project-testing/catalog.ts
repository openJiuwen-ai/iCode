// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, glob, access } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'
import { parse as parseYaml } from 'yaml'
import {
  listUseCaseCatalogSync,
  listCodexUseCaseCatalogSync,
  stageToExecutionMilestone,
  readDfxStages,
} from '../e2e-schema-loader.js'
import { checkedProjectBlueprint, type ProjectBlueprintDomain, type ProjectBlueprintInput } from '@icode-teams/plugin-sdk/foundation/workspace'
import { parseBlueprintYaml, type ParseBlueprintYamlDefaults } from './blueprint-yaml.js'
import { checkedCatalog, checkedMap } from './contracts/index.js'
import type {
  CatalogInput,
  CoverageLink,
  QualityCapability,
  QualityMapInput,
  QualityMethodColumn,
  QualityPresentation,
  QualityCaseDefinition,
  DfxMeasurementItem,
  QualityStageDefinition,
  QualityUseCase,
} from './contracts/index.js'
import type { ComponentTiersConfig, StandaloneE2eEntry } from './impact.js'
import { checkedDfxTags, checkedRelatedUseCases, displayBudget, projectPath, qualityConfig, type CatalogBudget, type QualityConfig } from './quality-config.js'
import { repositoryReferences } from './repository-reference.js'

const exec = promisify(execFile)
const classifierScript = fileURLToPath(new URL('./test-classification.py', import.meta.url))

export interface CatalogOptions {
  root: string
  sourceId: string
  repository: string
  revision: string
  dfx?: QualityConfig['dfx']
  includePresentation?: boolean
  blueprintPath?: string
}

interface ConcernDefinition {
  key: string
  dimensionKey: string
  parentKey?: string
  title: string
  expectation?: string
  owners: string[]
  useCaseArea?: string
  matchPrefixes: string[]
  references: Array<{ title: string; url: string }>
}

interface SpecialCapabilityDefinition {
  key: string
  title: string
  concernKey: string
  method: string
  scope: string
  paths: string[]
  command: string
  conditions: string[]
  limits: string[]
  architectureRules?: Array<{ title: string; path: string }>
}

interface DfxDimensionDeclaration {
  key: string
  title: string
  concernKey: string
  method: string
  stages: string[]
  scope: string
  conditions: string[]
  limits: string[]
}

interface DfxCaseDeclaration extends QualityCaseDefinition {
  id: string
  dimension: string
  group: string
  tags?: string[]
  relatedUseCases?: string[]
  sourcePath: string
  assets: string[]
  rerunCommand: string
  measurement: DfxMeasurementItem[]
  budgets: CatalogBudget[]
}

interface DfxCatalogDeclaration {
  schemaVersion: 1
  dimensions: DfxDimensionDeclaration[]
  cases: DfxCaseDeclaration[]
}

interface Definition {
  blueprintPath: string | null
  caseRoot: string | null
  methodColumns?: QualityMethodColumn[]
  stages?: QualityStageDefinition[]
  areaToConcernKey?: Record<string, string>
  standaloneConcernOverrides?: Record<string, string>
  extraTestPrefixes?: Record<string, string[]>
  specialCapabilities?: SpecialCapabilityDefinition[]
}

export async function loadBlueprintFile(
  filePath: string,
  defaults?: ParseBlueprintYamlDefaults,
): Promise<ProjectBlueprintInput> {
  const raw = await readFile(filePath, 'utf8')
  if (/\.ya?ml$/i.test(filePath)) {
    return parseBlueprintYaml(raw, defaults)
  }
  return checkedProjectBlueprint(JSON.parse(raw))
}

function testPrefixesFromModule(mod: string): string[] {
  if (!mod.includes('/')) return []
  const levels = ['unit', 'integration', 'system', 'e2e'] as const
  if (mod.startsWith('business/domain/')) {
    const slug = mod.slice('business/domain/'.length).split('/')[0]
    return slug ? levels.map(level => `business/tests/${level}/${slug}/`) : []
  }
  if (mod.startsWith('business/foundation/')) {
    const slug = mod.slice('business/foundation/'.length).split('/')[0]
    return slug ? levels.map(level => `business/tests/${level}/${slug}/`) : []
  }
  if (mod.startsWith('business/third-party/')) {
    const slug = mod.slice('business/third-party/'.length).split('/')[0]
    return slug ? levels.map(level => `business/tests/${level}/third-party-${slug}/`) : []
  }
  if (mod.startsWith('business/tests/')) {
    return [mod.endsWith('/') ? mod : `${mod}/`]
  }
  if (mod === 'framework/client/ui') {
    return levels.map(level => `framework/tests/${level}/ui/`)
  }
  if (mod === 'framework/client/gateway') {
    return levels.map(level => `framework/tests/${level}/gateway/`)
  }
  if (mod.startsWith('framework/client/')) {
    return levels.map(level => `framework/tests/${level}/client/`)
  }
  if (mod === 'framework/shared') {
    return levels.map(level => `framework/tests/${level}/shared/`)
  }
  if (mod === 'framework/sdk') {
    return levels.map(level => `framework/tests/${level}/sdk/`)
  }
  if (mod === 'framework/service/business-host') {
    return levels.map(level => `framework/tests/${level}/business-host/`)
  }
  if (mod === 'console/src') {
    return ['console/tests/unit/', 'console/tests/integration/management/', 'console/tests/system/management/']
  }
  if (mod.startsWith('console/tests/')) {
    return [mod.endsWith('/') ? mod : `${mod}/`]
  }
  if (mod.startsWith('observability/')) {
    const slug = mod.slice('observability/'.length).split('/')[0]
    return slug ? levels.map(level => `observability/tests/${level}/${slug}/`) : []
  }
  if (mod.startsWith('operations/')) {
    const slug = mod.slice('operations/'.length).split('/')[0]
    return slug ? levels.map(level => `operations/tests/${level}/${slug}/`) : []
  }
  if (mod.startsWith('engineering/')) {
    const slug = mod.slice('engineering/'.length).split('/')[0]
    return slug ? levels.map(level => `engineering/tests/${level}/${slug}/`) : []
  }
  return []
}

function deriveConcernFromDomain(
  domain: ProjectBlueprintDomain,
  hasChildren: boolean,
  extraPrefixes: readonly string[],
  sourceUrl: (path: string) => string,
): ConcernDefinition {
  const derivedPrefixes = hasChildren ? [] : domain.modules.flatMap(testPrefixesFromModule)
  const matchPrefixes = [...new Set([...derivedPrefixes, ...extraPrefixes])]
  const references = domain.docs.map(doc => ({
    title: doc.title,
    url: doc.url ?? sourceUrl(doc.path!),
  }))
  return {
    key: domain.key,
    dimensionKey: domain.layerKey,
    ...(domain.parentKey ? { parentKey: domain.parentKey } : {}),
    title: domain.title,
    expectation: domain.summary,
    owners: domain.owners,
    ...(!domain.parentKey ? { useCaseArea: domain.title } : {}),
    matchPrefixes,
    references,
  }
}

interface FileClassification {
  stage: string
  usesBrowser: boolean
  isCapacity: boolean
}

const METHOD_LABELS: Record<string, string> = {
  static: '静态规则',
  unit: '单元测试',
  integration: '集成测试',
  ui: '界面 UI 测试',
  system: '系统测试',
  e2e: '端到端 E2E',
  performance: '性能 / 容量基准',
}

const STAGE_CONDITIONS: Record<string, string[]> = {
  'dev-gate': ['仓库依赖已安装', 'PR / Main 研发门禁按影响范围自动执行'],
  'integration-smoke': ['已产出制品包或容器环境', 'Main 合入后集成冒烟自动验证'],
  'real-env-acceptance': ['独立真机 / 升级实验台 / 手动专项环境执行'],
  'reliability-perf': ['独占性能 / 容量压测环境执行'],
}

export async function workingRevision(root: string): Promise<string> {
  const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()
  if (!(await exec('git', ['status', '--porcelain'], { cwd: root })).stdout) return head
  const hash = createHash('sha256').update(head).update((await exec('git', ['diff', '--binary', 'HEAD'], { cwd: root, maxBuffer: 32 * 1024 * 1024 })).stdout)
  const paths = (await exec('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root })).stdout.split('\0').filter(Boolean).sort()
  for (const path of paths) hash.update(path).update(await readFile(resolve(root, path)))
  return `worktree:${hash.digest('hex')}`
}

async function classifyTestFiles(root: string, files: string[]): Promise<Record<string, FileClassification>> {
  if (!files.length) return {}
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3'
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(pythonCmd, [classifierScript, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', code => {
      if (code !== 0) {
        rejectPromise(new Error(`test-classification.py failed (${code}): ${stderr.trim()}`))
        return
      }
      try {
        resolvePromise(JSON.parse(stdout) as Record<string, FileClassification>)
      } catch (error) {
        rejectPromise(error)
      }
    })
    endChildStdin(child.stdin, JSON.stringify(files), { onError: rejectPromise })
  })
}

function deriveMethod(
  path: string,
  info: FileClassification,
  systemSuite: ReadonlySet<string>,
  standalonePaths: ReadonlySet<string>,
): string {
  if (path.includes('/tests/e2e/')) return 'e2e'
  if (standalonePaths.has(path) || path.includes('/tests/system/') || systemSuite.has(path)) return 'system'
  if (
    path.startsWith('engineering/tests/integration/performance/')
    || path.startsWith('business/tests/integration/performance/')
    || info.isCapacity
    || path.startsWith('console/tests/integration/capacity/')
  ) return 'performance'
  if (path.startsWith('engineering/tests/unit/architecture/')) return 'static'
  if (path.includes('/tests/unit/')) return 'unit'
  if (info.usesBrowser || path.startsWith('framework/tests/integration/ui/')) return 'ui'
  return 'integration'
}

function defaultCommand(assets: string[], method: string, stage: string, systemSuite: ReadonlySet<string>, deploymentSuite: ReadonlySet<string>): string {
  if (method === 'system' || method === 'e2e') {
    if (assets.every(asset => systemSuite.has(asset))) return 'npm run test:system'
    if (assets.some(asset => deploymentSuite.has(asset)) && (stage === 'integration-smoke' || stage === 'real-env-acceptance')) {
      return 'npm run test:deployment'
    }
  }
  return `npm run test:focus -- ${assets[0]}`
}

function defaultConditions(method: string, stage: string): string[] {
  const base = [...(STAGE_CONDITIONS[stage] ?? ['仓库依赖已安装'])]
  if (method === 'integration') base.push('涉及服务端的集成测试需准备独立 PostgreSQL（ICODE_TEST_PG_URL）')
  if (method === 'ui') base.push('需本地 Playwright 无头浏览器运行时')
  return base
}

function matchesPrefix(path: string, prefix: string): boolean {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix
}

function slug(input: string): string {
  const ascii = input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (ascii) return ascii
  return createHash('sha256').update(input).digest('hex').slice(0, 10)
}

function stripParens(title: string): string {
  return title.replace(/（[^）]*）$/, '').trim() || title
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function caseProjection(options: CatalogOptions) {
  const reference = await repositoryReferences(options.root, options.repository, options.revision)
  const repoBase = options.repository.replace(/\/+$/, '')
  const sourceUrl = (path: string) => {
    const ref = /^[a-f0-9]{40}$/.test(options.revision) ? options.revision : 'main'
    const encoded = path.replace(/^\/+/, '').split('/').map(segment => encodeURIComponent(segment)).join('/')
    return `${repoBase}/tree/${ref}/${encoded}`
  }

  async function projectUseCase(
    id: string, group: string, path: string, playbook: QualityCaseDefinition,
    extra: QualityPresentation & { kind: 'business' | 'dfx'; rerunCommand: string },
  ): Promise<QualityUseCase> {
    const presentation: QualityPresentation = {
      ...extra,
      summary: playbook.summary,
      stages: playbook.stages.map(stage => ({
        id: stage.id,
        title: stage.title,
        goal: stage.goal,
        ...(stage.page ? { page: stage.page } : {}),
        ...(stage.mode ? { mode: stage.mode } : {}),
        ...(stage.skill ? { skill: stage.skill } : {}),
        ...(stage.prompt ? { prompt: stage.prompt } : {}),
        ...(stage.cli?.length ? { cli: stage.cli } : {}),
        ...(stage.teardown ? { teardown: true } : {}),
        steps: stage.steps.map(step => ({
          id: step.id,
          action: step.action,
          expect: step.expect,
          ...(step.capture !== undefined ? { capture: step.capture } : {}),
        })),
      })),
    }
    return {
      id, group, title: playbook.title, actors: playbook.actors,
      steps: playbook.stages.map(stage => {
        const { title, Given, When, Then } = stageToExecutionMilestone(stage)
        return { title, Given, When, Then }
      }),
      source: await reference(path, extra.kind === 'business' ? '仓库原用例' : '仓库原测试'),
      ...(options.includePresentation !== false ? { presentation } : {}),
    }
  }

  return { projectUseCase, sourceUrl, reference }
}

async function resolveRepositoryDfxConfig(root: string, explicit?: QualityConfig['dfx']): Promise<QualityConfig['dfx'] | undefined> {
  if (explicit) return explicit
  const configPath = projectPath(root, '.agents/teams/quality.json')
  let raw: string
  try {
    raw = await readFile(configPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return qualityConfig(JSON.parse(raw)).dfx
}

async function dfxCapabilities(options: CatalogOptions, { projectUseCase, sourceUrl }: Awaited<ReturnType<typeof caseProjection>>) {
  const { root } = options
  const result: { capability: QualityCapability; concernKey: string }[] = []
  const dfxConfig = await resolveRepositoryDfxConfig(root, options.dfx)
  if (!dfxConfig) {
    const defaultDfxPath = projectPath(root, 'engineering/testing/project-testing/dfx-catalog.json')
    if (await fileExists(defaultDfxPath)) {
      throw new Error('dfx-catalog.json exists without DFX configuration; pass --config or configure dfx in .agents/teams/quality.json')
    }
    return result
  }
  const dfxCatalogPath = projectPath(root, dfxConfig.catalog)
  const rawDfx = await readFile(dfxCatalogPath, 'utf8')
  const dfxCatalog = JSON.parse(rawDfx) as DfxCatalogDeclaration
  if (dfxCatalog) {
    if (dfxCatalog.schemaVersion !== 1 || !Array.isArray(dfxCatalog.dimensions) || !Array.isArray(dfxCatalog.cases)) {
      throw new Error('Invalid DFX catalog: ' + dfxCatalogPath)
    }
    const casesByDim = new Map<string, DfxCaseDeclaration[]>()
    for (const item of dfxCatalog.cases) {
      if (!dfxCatalog.dimensions.some(dim => dim.key === item.dimension) || !item.group?.trim()) {
        throw new Error(`DFX case "${item.id}" requires a registered dimension and a group`)
      }
      const keys = new Set(item.budgets.map(b => b.key))
      if (!keys.size || keys.size !== item.budgets.length || item.budgets.some(b => !b.key.trim() || !b.label.trim())) {
        throw new Error(`Invalid or duplicate budget in DFX case "${item.id}"`)
      }
      const list = casesByDim.get(item.dimension) ?? []
      list.push({ ...item, stages: readDfxStages(item.stages, item.id) })
      casesByDim.set(item.dimension, list)
    }
    for (const dim of dfxCatalog.dimensions) {
      const dimCases = casesByDim.get(dim.key) ?? []
      if (!dimCases.length) continue
      const dimAssets = new Set<string>()
      const dimUseCases: QualityUseCase[] = []
      for (const dfxCase of dimCases) {
        for (const asset of dfxCase.assets) {
          if (!await fileExists(projectPath(root, asset))) {
            throw new Error(`dfx-catalog.json case "${dfxCase.id}" references missing asset: ${asset}`)
          }
          dimAssets.add(asset)
        }
        if (!await fileExists(projectPath(root, dfxCase.sourcePath))) {
          throw new Error(`dfx-catalog.json case "${dfxCase.id}" references missing sourcePath: ${dfxCase.sourcePath}`)
        }
        const tags = checkedDfxTags(dfxCase.tags, `DFX case "${dfxCase.id}"`)
        const relatedUseCases = checkedRelatedUseCases(dfxCase.relatedUseCases, `DFX case "${dfxCase.id}"`)
        dimUseCases.push(await projectUseCase(dfxCase.id, dfxCase.group, dfxCase.sourcePath, dfxCase, {
          maxAgeMinutes: dfxConfig.maxAgeMinutes,
          kind: 'dfx', dfxDimension: dfxCase.group, rerunCommand: dfxCase.rerunCommand,
          ...(tags ? { tags } : {}),
          ...(relatedUseCases ? { relatedUseCases } : {}),
          measurement: dfxCase.measurement.map(({ label, value }) => ({ label, value })),
          budgets: dfxCase.budgets.map(displayBudget),
        }))
      }
      const key = `dfx-${dim.key}`
      const sortedAssets = [...dimAssets].sort()
      const capability: QualityCapability = {
        key,
        title: `DFX · ${dim.title}`,
        method: dim.method,
        owners: [],
        scope: dim.scope,
        conditions: dim.conditions,
        limits: dim.limits,
        assets: sortedAssets,
        stages: dim.stages,
        useCases: dimUseCases,
        entry: { command: dimCases[0]!.rerunCommand },
        maintenance: sortedAssets.slice(0, 8).map(asset => ({ title: asset, url: sourceUrl(asset) })),
      }
      result.push({ capability, concernKey: dim.concernKey })
    }
  }
  return result
}

export async function exportDfxCatalog(options: CatalogOptions): Promise<CatalogInput> {
  if (!options.dfx) throw new Error('DFX catalog configuration required')
  const rows = await dfxCapabilities(options, await caseProjection(options))
  if (!rows.length) throw new Error('Empty DFX catalog')
  const { sourceId, repository, revision } = options
  return checkedCatalog({ schemaVersion: 2, sourceId, repository, revision, capabilities: rows.map(row => row.capability) })
}

export async function exportRepositoryQuality(options: CatalogOptions): Promise<{ catalog: CatalogInput; map: QualityMapInput }> {
  const root = resolve(options.root)
  const definition = JSON.parse(await readFile(resolve(root, 'engineering/testing/project-testing/quality-map.json'), 'utf8')) as Definition
  const blueprintRelPath = options.blueprintPath ?? definition.blueprintPath
  let blueprintFullPath: string | null = null
  let blueprint: ProjectBlueprintInput | null = null
  if (blueprintRelPath !== null) {
    blueprintFullPath = resolve(root, blueprintRelPath)
    if (!blueprintRelPath || isAbsolute(blueprintRelPath) || relative(root, blueprintFullPath).split(sep)[0] === '..') {
      throw new Error('blueprintPath must be a repository-relative YAML or JSON path')
    }
    blueprint = await loadBlueprintFile(blueprintFullPath, {
      sourceId: options.sourceId,
      repository: options.repository,
      revision: options.revision,
      sourcePath: blueprintRelPath.split(sep).join('/'),
    })
  }
  const registry = JSON.parse(await readFile(resolve(root, 'engineering/testing/test-targets.json'), 'utf8')) as Record<string, unknown>
  const suites = JSON.parse(await readFile(resolve(root, 'engineering/testing/test-suites.json'), 'utf8')) as Record<string, string[]>
  const tiers = JSON.parse(await readFile(resolve(root, 'engineering/testing/project-testing/component-tiers.json'), 'utf8')) as ComponentTiersConfig

  const discovered = new Set<string>()
  for await (const path of glob('{business,framework,operations,observability,engineering,console}/tests/{unit,integration,system}/**/*.test.ts', { cwd: root })) {
    discovered.add(path.split(sep).join('/'))
  }
  for (const candidate of [...Object.keys(registry), ...Object.values(suites).flat()]) {
    const normalized = candidate.split(sep).join('/')
    if (normalized.endsWith('.test.ts') && !discovered.has(normalized) && await fileExists(resolve(root, normalized))) {
      discovered.add(normalized)
    }
  }
  const allTestFiles = [...discovered].sort()
  const filesToClassify = [
    ...new Set([
      ...allTestFiles,
      ...tiers.standaloneE2e.map(item => item.path).filter(p => p.endsWith('.test.ts')),
    ]),
  ].sort()
  const classifications = await classifyTestFiles(root, filesToClassify)

  const systemSuite = new Set(suites.system ?? [])
  const deploymentSuite = new Set(suites.deployment ?? [])
  const stageTitles = new Map((definition.stages ?? []).map(s => [s.key, s.title]))
  const projection = await caseProjection(options)
  const { projectUseCase, sourceUrl, reference } = projection

  const parentKeys = new Set((blueprint?.domains ?? []).map(domain => domain.parentKey).filter((key): key is string => Boolean(key)))
  const dimensions: QualityMapInput['dimensions'] = (blueprint?.layers ?? []).map(layer => ({ key: layer.key, title: layer.title }))
  const concerns: ConcernDefinition[] = (blueprint?.domains ?? []).map(domain =>
    deriveConcernFromDomain(
      domain,
      parentKeys.has(domain.key),
      definition.extraTestPrefixes?.[domain.key] ?? [],
      sourceUrl,
    ),
  )

  const concernsByKey = new Map<string, ConcernDefinition>(concerns.map(c => [c.key, c]))
  const areaConcernByName = new Map<string, ConcernDefinition>()
  for (const concern of concerns) {
    if (concern.useCaseArea) areaConcernByName.set(concern.useCaseArea, concern)
  }
  if (blueprint !== null) {
    for (const [area, concernKey] of Object.entries(definition.areaToConcernKey ?? {})) {
      const target = concernsByKey.get(concernKey)
      if (!target) {
        throw new Error(`quality-map.json areaToConcernKey["${area}"] references unknown blueprint domain "${concernKey}"`)
      }
      areaConcernByName.set(area, target)
    }
    for (const [standaloneId, concernKey] of Object.entries(definition.standaloneConcernOverrides ?? {})) {
      if (!concernsByKey.has(concernKey)) {
        throw new Error(`quality-map.json standaloneConcernOverrides["${standaloneId}"] references unknown blueprint domain "${concernKey}"`)
      }
    }
  }

  const dir = definition.caseRoot
  const caseRoot = dir === null ? null : resolve(root, dir)
  if (dir !== null && (!dir || isAbsolute(dir) || relative(root, caseRoot!).split(sep)[0] === '..')) {
    throw new Error('caseRoot must be a repository-relative directory')
  }
  if (caseRoot !== null && blueprintFullPath === null) {
    throw new Error('caseRoot requires blueprintPath')
  }

  interface ProjectedUseCase {
    domain: string
    useCase: QualityUseCase
  }

  async function projectCase(
    runner: 'windows' | 'linux',
    { id, path, domain, playbook }: { id: string; path: string; domain: string; playbook: QualityCaseDefinition },
  ): Promise<ProjectedUseCase> {
    const parts = relative(caseRoot!, path).split(sep)
    if (parts.length < 2) throw new Error(`Use case must belong to a blueprint domain directory: ${path}`)
    const concern = concernsByKey.get(domain) ?? areaConcernByName.get(parts[0])
    const groupTitle = concern ? concern.title : parts[0]
    const rerunCommand = runner === 'windows'
      ? `node --import tsx business/tests/e2e/runner/launch.ts --channel main --usecases ${id}`
      : `node --import tsx business/tests/e2e/runner/codex-runner.ts --usecases ${id}`
    return {
      domain: concern ? concern.key : domain,
      useCase: await projectUseCase(id, groupTitle, relative(root, path).split(sep).join('/'), playbook, {
        kind: 'business', rerunCommand,
      }),
    }
  }

  const windowsCases = caseRoot === null ? [] : await Promise.all(listUseCaseCatalogSync(caseRoot, blueprintFullPath!).map(item => projectCase('windows', item)))
  const linuxCases = caseRoot === null ? [] : await Promise.all(listCodexUseCaseCatalogSync(caseRoot, blueprintFullPath!).map(item => projectCase('linux', item)))

  const capabilities: QualityCapability[] = []
  const links: CoverageLink[] = []
  const claimedPaths = new Set<string>()
  const standalonePaths = new Set(tiers.standaloneE2e.map(item => item.path))

  for (const special of definition.specialCapabilities ?? []) {
    const assets = allTestFiles.filter(path => special.paths.some(p => matchesPrefix(path, p))).sort()
    if (!assets.length) throw new Error(`Declared capability has no repository assets: ${special.key}`)
    for (const asset of assets) claimedPaths.add(asset)
    const stages = [...new Set(assets.map(asset => classifications[asset]?.stage ?? 'dev-gate'))]
    capabilities.push({
      key: special.key,
      title: special.title,
      method: special.method,
      owners: [],
      scope: special.scope,
      conditions: special.conditions,
      limits: special.limits,
      assets,
      stages,
      entry: { command: special.command },
      maintenance: special.paths.map(path => ({ title: path, url: sourceUrl(path) })),
      ...(special.architectureRules
        ? { architectureRules: await Promise.all(special.architectureRules.map(rule => reference(rule.path, rule.title))) }
        : {}),
    })
    if (blueprint !== null) {
      links.push({
        concernKey: special.concernKey,
        capability: { sourceId: options.sourceId, key: special.key },
        scope: special.scope,
        limits: special.limits,
        basis: 'declared',
      })
    }
  }

  const linuxRunnerPath = 'business/tests/e2e/runner/codex-runner.ts'
  const addE2eRunnerGroups = (runner: 'windows' | 'linux', items: ProjectedUseCase[]) => {
    const byDomain = new Map<string, QualityUseCase[]>()
    for (const item of items) {
      const list = byDomain.get(item.domain) ?? []
      list.push(item.useCase)
      byDomain.set(item.domain, list)
    }
    for (const [domain, useCases] of [...byDomain.entries()].sort((a, b) => a[0].localeCompare(b[0], 'en'))) {
      const concern = concernsByKey.get(domain) ?? areaConcernByName.get(domain)
      const domainLabel = concern ? concern.title : domain
      const areaSlug = concern ? concern.key : `unclassified-${slug(domain)}`
      const key = `e2e-${areaSlug}-${runner}`
      const runnerLabel = runner === 'windows' ? 'Windows 业务 E2E' : 'Linux Codex 业务 E2E'
      const ids = useCases.map(u => u.id)
      const command = runner === 'windows'
        ? `node --import tsx business/tests/e2e/runner/launch.ts --channel main --usecases ${ids.join(',')}`
        : `node --import tsx business/tests/e2e/runner/codex-runner.ts --usecases ${ids.join(',')}`
      const conditions = runner === 'windows'
        ? ['hw-sg-1 编排入口', '独立内网实机环境与 Windows 桌面池']
        : ['Linux 节点池（hw-linux-1..8）与原系统运行配置']
      const limits = ['需独立实机环境执行，不纳入 PR 自动门禁；未执行场景不推导为通过。']
      capabilities.push({
        key,
        title: `${domainLabel} · ${runnerLabel}`,
        method: 'e2e',
        owners: [],
        scope: `${domainLabel}领域的 ${useCases.length} 条${runnerLabel}剧本。`,
        conditions,
        limits,
        assets: ids.map(id => `e2e:${id}`),
        stages: ['real-env-acceptance'],
        useCases,
        entry: { command },
        maintenance: [
          { title: `${dir}/${domain}`, url: sourceUrl(`${dir}/${domain}`) },
          ...(runner === 'linux' ? [{ title: linuxRunnerPath, url: sourceUrl(linuxRunnerPath) }] : []),
        ],
      })
      if (concern) {
        links.push({
          concernKey: concern.key,
          capability: { sourceId: options.sourceId, key },
          scope: `${domainLabel}领域的${runnerLabel}验收剧本。`,
          limits,
          basis: 'declared',
        })
      }
    }
  }
  addE2eRunnerGroups('windows', windowsCases)
  addE2eRunnerGroups('linux', linuxCases)

  const businessCaseIds = new Set([...windowsCases, ...linuxCases].map(item => item.useCase.id))
  for (const { capability, concernKey } of await dfxCapabilities(options, projection)) {
    const concern = concernsByKey.get(concernKey)
    if (blueprint !== null && !concern) throw new Error(`DFX dimension "${capability.key}" references unknown blueprint domain "${concernKey}"`)
    if (caseRoot !== null) {
      for (const uc of capability.useCases ?? []) {
        const caseRefs = Array.isArray(uc.presentation?.relatedUseCases) ? uc.presentation.relatedUseCases : []
        for (const refId of caseRefs) {
          if (typeof refId === 'string' && !businessCaseIds.has(refId)) {
            throw new Error(`DFX case "${uc.id}" references unknown business use case "${refId}"`)
          }
        }
        const budgets = Array.isArray(uc.presentation?.budgets) ? uc.presentation.budgets : []
        for (const budget of budgets) {
          if (!budget || typeof budget !== 'object' || Array.isArray(budget)) continue
          const budgetRefs = Array.isArray((budget as Record<string, unknown>).relatedUseCases)
            ? (budget as Record<string, unknown>).relatedUseCases as unknown[]
            : []
          for (const refId of budgetRefs) {
            if (typeof refId === 'string' && !businessCaseIds.has(refId)) {
              throw new Error(`DFX budget "${uc.id}:${String((budget as Record<string, unknown>).key)}" references unknown business use case "${refId}"`)
            }
          }
        }
      }
    }
    capabilities.push(capability)
    if (concern) {
      links.push({
        concernKey: concern.key, capability: { sourceId: options.sourceId, key: capability.key },
        scope: capability.scope, limits: capability.limits, basis: 'declared',
      })
    }
  }

  const standaloneGroups = new Map<string, { area: string; concern: ConcernDefinition | undefined; stage: string; entries: StandaloneE2eEntry[] }>()
  for (const entry of tiers.standaloneE2e) {
    const stage = entry.path.endsWith('.test.ts')
      ? (classifications[entry.path]?.stage ?? 'dev-gate')
      : 'real-env-acceptance'
    const overrideKey = definition.standaloneConcernOverrides?.[entry.id]
    const concern = overrideKey
      ? concernsByKey.get(overrideKey)
      : (concernsByKey.get(entry.area) ?? areaConcernByName.get(entry.area))
    const displayArea = concern ? stripParens(concern.title) : entry.area
    const groupKey = `${concern?.key ?? entry.area}::${stage}`
    let group = standaloneGroups.get(groupKey)
    if (!group) {
      group = { area: displayArea, concern, stage, entries: [] }
      standaloneGroups.set(groupKey, group)
    }
    group.entries.push(entry)
    if (entry.path.endsWith('.test.ts')) claimedPaths.add(entry.path)
  }
  const sortedStandaloneGroups = [...standaloneGroups.values()].sort(
    (a, b) => a.area.localeCompare(b.area, 'zh-CN') || a.stage.localeCompare(b.stage, 'en'),
  )
  for (const { area, concern, stage, entries } of sortedStandaloneGroups) {
    const areaSlug = concern ? concern.key : `unclassified-${slug(area)}`
    const key = stage === 'real-env-acceptance'
      ? `e2e-${areaSlug}-standalone`
      : `e2e-${areaSlug}-standalone-${stage}`
    const stageTitle = stageTitles.get(stage) ?? stage
    const title = stage === 'real-env-acceptance'
      ? `${area} · 独立专项 E2E`
      : `${area} · 独立专项 E2E（${stageTitle}）`
    const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path, 'en'))
    const conditions = stage === 'real-env-acceptance'
      ? ['独立专项运行环境（详见各脚本及 component-tiers.json）']
      : defaultConditions('e2e', stage)
    const limits = ['独立专项 E2E 需按各脚本前置环境执行；单个脚本通过不代表领域全部场景已验证。']
    capabilities.push({
      key,
      title,
      method: 'e2e',
      owners: [],
      scope: sorted.map(e => e.title).join('；'),
      conditions,
      limits,
      assets: sorted.map(e => e.path),
      stages: [stage],
      entry: { command: sorted[0].command },
      maintenance: sorted.map(e => ({ title: e.path, url: sourceUrl(e.path) })),
    })
    if (concern) {
      links.push({
        concernKey: concern.key,
        capability: { sourceId: options.sourceId, key },
        scope: `${area}独立专项 E2E（${sorted.map(e => e.title).join('、')}）。`,
        limits,
        basis: 'declared',
      })
    }
  }

  const matchableConcerns = concerns.filter(c => c.matchPrefixes.length > 0)
  interface Bucket { concern: ConcernDefinition | null; method: string; stage: string; assets: string[] }
  const buckets = new Map<string, Bucket>()

  for (const path of allTestFiles) {
    if (claimedPaths.has(path)) continue
    const info = classifications[path] ?? { stage: 'dev-gate', usesBrowser: false, isCapacity: false }
    const method = deriveMethod(path, info, systemSuite, standalonePaths)
    const concern = matchableConcerns.find(c => c.matchPrefixes!.some(prefix => matchesPrefix(path, prefix))) ?? null
    const bucketKey = `${concern?.key ?? '__unclassified__'}::${method}::${info.stage}`
    let bucket = buckets.get(bucketKey)
    if (!bucket) {
      bucket = { concern, method, stage: info.stage, assets: [] }
      buckets.set(bucketKey, bucket)
    }
    bucket.assets.push(path)
  }

  for (const bucket of buckets.values()) {
    const assets = bucket.assets.sort()
    const methodTitle = METHOD_LABELS[bucket.method] ?? bucket.method
    const stageTitle = stageTitles.get(bucket.stage) ?? bucket.stage
    const baseName = bucket.concern ? stripParens(bucket.concern.title) : '待归类测试'
    const key = bucket.concern
      ? `${bucket.concern.key}-${bucket.method}-${bucket.stage}`
      : `unclassified-${bucket.method}-${bucket.stage}`
    const dirs = [...new Set(assets.map(asset => asset.split('/').slice(0, 4).join('/')))].sort()
    const scope = bucket.concern
      ? `${baseName}的${methodTitle}（${stageTitle}，共 ${assets.length} 个测试文件）。`
      : `尚未匹配到显式领域规则的${methodTitle}（${stageTitle}，共 ${assets.length} 个测试文件）。`
    const limits = bucket.concern
      ? ['入口命令展示代表性单文件或套件命令，全部文件请按资产列表或 test_scope.py 必要计划执行。']
      : [`新增测试路径尚未在 ${blueprintRelPath ?? '蓝图'} 或 quality-map.json 配置归属规则，自动展示在待归类行以防静默遗漏。`]

    capabilities.push({
      key,
      title: `${baseName} · ${methodTitle}（${stageTitle}）`,
      method: bucket.method,
      owners: [],
      scope,
      conditions: defaultConditions(bucket.method, bucket.stage),
      limits,
      assets,
      stages: [bucket.stage],
      entry: { command: defaultCommand(assets, bucket.method, bucket.stage, systemSuite, deploymentSuite) },
      maintenance: dirs.slice(0, 8).map(d => ({ title: d, url: sourceUrl(d) })),
    })
    if (bucket.concern) {
      links.push({
        concernKey: bucket.concern.key,
        capability: { sourceId: options.sourceId, key },
        scope,
        limits,
        basis: 'observed',
      })
    }
  }

  const catalog = checkedCatalog({
    schemaVersion: 2,
    sourceId: options.sourceId,
    repository: options.repository,
    revision: options.revision,
    capabilities,
  })
  const map = checkedMap({
    schemaVersion: 2,
    sourceId: options.sourceId,
    revision: options.revision,
    ...(definition.methodColumns ? { methodColumns: definition.methodColumns } : {}),
    ...(definition.stages ? { stages: definition.stages } : {}),
    dimensions,
    concerns: concerns.map(c => ({
      key: c.key,
      dimensionKey: c.dimensionKey,
      ...(c.parentKey ? { parentKey: c.parentKey } : {}),
      title: c.title,
      ...(c.expectation ? { expectation: c.expectation } : {}),
      owners: c.owners,
      references: c.references,
    })),
    links,
  })
  return { catalog, map }
}

export async function exportRepositoryCatalog(options: CatalogOptions): Promise<CatalogInput> {
  return (await exportRepositoryQuality(options)).catalog
}
