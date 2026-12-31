// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { QualityCaseDefinition, QualityUseCaseStage, QualityUseCaseStep } from './project-testing/contracts/index.js'

export type Role = 'owner' | 'member' | 'viewer'
export type CapabilityTag = 'interactive-desktop' | 'web-cli'

export interface ClientSlots {
  windows: number
  linux: number
  linuxHeadless?: boolean
  distinctAccounts?: boolean
  emptyResourceLibrary?: boolean
  requiredClientComponents?: readonly string[]
  requiredServerComponents?: readonly string[]
}

export interface McpStageMetadata {
  id: string
  page?: string
  mode: 'agent' | 'ui'
  actor?: 'owner' | 'member' | 'agent'
  stepIds: readonly string[]
  visibleStepIds?: readonly string[]
}

export interface UseCaseModelOverrides {
  execution?: string
  businessReview?: string
  uxReview?: string
}

export interface UseCaseMilestone {
  id: string
  title: string
  Given: string
  When: string
  Then: string
  instructions?: string
  captureThemes?: boolean
  verifyNativeTerminal?: boolean
  notes?: string
}

export interface UseCasePlaybook {
  id: string
  title: string
  components: string[]
  skeleton?: boolean
  priority: 'P0' | 'P1'
  capabilities: CapabilityTag[]
  actors: Role[]
  clientSlots?: ClientSlots
  clients?: number
  secondaryGoldenRepo?: boolean
  forbidClientCliWriteBypass?: boolean
  execTimeoutSec?: number
  preconditions: string[]
  milestones: UseCaseMilestone[]
  oracle: string
  models?: UseCaseModelOverrides
  executionHints?: string
}

export const ELASTIC_USE_CASE_SCOPES: Readonly<Record<string, { domain: string; label: string }>> = {
  pm: { domain: 'area-collaboration', label: '项目管理' },
  tc: { domain: 'area-collaboration', label: '任务协作' },
  cfg: { domain: 'area-collaboration', label: '协作流模板' },
  env: { domain: 'area-collaboration', label: '项目环境' },
  pt: { domain: 'area-collaboration', label: '质量交付' },
  agt: { domain: 'area-agent-runtime', label: 'Agent 管理与运行' },
  hook: { domain: 'area-agent-runtime', label: 'Hook 管理' },
  wf: { domain: 'area-agent-runtime', label: '工作流编排' },
  rhc: { domain: 'area-agent-runtime', label: '远端无头设备' },
  res: { domain: 'area-knowledge', label: '共享资源与市场' },
  data: { domain: 'area-data-platform', label: '数据平台与会话' },
  ins: { domain: 'area-data-platform', label: '洞察视图' },
  ec: { domain: 'area-enterprise-connections', label: '企业连接' },
  cron: { domain: 'area-custom-extensions', label: '定时任务' },
  eval: { domain: 'area-talent', label: '评测与能力' },
  ast: { domain: 'area-teams-assistant', label: 'Teams 助手' },
  ug: { domain: 'area-teams-assistant', label: '使用指南' },
  id: { domain: 'fnd-identity', label: '账号与身份' },
  tm: { domain: 'fnd-team-groups', label: '团队组织与权限' },
}

export const ELASTIC_DFX_SCOPES: Readonly<Record<string, { title: string }>> = {
  perf: { title: '性能' },
  rel: { title: '可靠性' },
  sec: { title: '安全' },
}

const ELASTIC_CASE_ID_RE = /^(uc|dfx)-([a-z]{2,4})-(\d{2,})-([a-z0-9]+(?:-[a-z0-9]+)*)$/

export interface ParsedElasticCaseId {
  type: 'uc' | 'dfx'
  scope: string
  seq: string
  seqNumber: number
  prefix: string
  slug: string
}

export function parseElasticCaseId(id: string): ParsedElasticCaseId {
  const match = ELASTIC_CASE_ID_RE.exec(id)
  if (!match) {
    throw new Error(`Invalid elastic case ID "${id}": expected <type>-<scope>-<seq>-<slug> (lowercase, e.g. uc-tc-01-icode-delivery or dfx-perf-01-client-idle-budget)`)
  }
  const type = match[1] as 'uc' | 'dfx'
  const scope = match[2]!
  const seq = match[3]!
  const slug = match[4]!
  const seqNumber = Number(seq)
  if (!Number.isSafeInteger(seqNumber) || seqNumber < 1) {
    throw new Error(`Invalid sequence number "${seq}" in elastic case ID "${id}": must start from 01`)
  }
  const expectedSeq = seqNumber < 100 ? String(seqNumber).padStart(2, '0') : String(seqNumber)
  if (seq !== expectedSeq) {
    throw new Error(`Invalid sequence formatting "${seq}" in elastic case ID "${id}": expected "${expectedSeq}" (no 3-digit padded ranges)`)
  }
  if (type === 'uc' && !Object.hasOwn(ELASTIC_USE_CASE_SCOPES, scope)) {
    throw new Error(`Unregistered business use case scope "${scope}" in "${id}". Registered scopes: ${Object.keys(ELASTIC_USE_CASE_SCOPES).join(', ')}`)
  }
  if (type === 'dfx' && !Object.hasOwn(ELASTIC_DFX_SCOPES, scope)) {
    throw new Error(`Unregistered DFX scope "${scope}" in "${id}". Registered scopes: ${Object.keys(ELASTIC_DFX_SCOPES).join(', ')}`)
  }
  return {
    type,
    scope,
    seq,
    seqNumber,
    prefix: `${type}-${scope}-${seq}`,
    slug,
  }
}

export const codexLinuxUseCases = [
  'uc-agt-06-codex-session-sync',
  'uc-agt-07-codex-session-launch',
  'uc-agt-08-codex-session-share',
  'uc-agt-09-codex-headless-linux',
  'uc-pm-05-codex-domain-memory-bridge',
  'uc-tc-14-codex-repo-delivery',
] as const

export const V2_STANDARD_PAGES = [
  'personal-workbench',
  'agent-management',
  'agent-sessions',
  'projects',
  'project-repos',
  'task-collaboration',
  'project-blueprint',
  'project-quality',
  'project-environments',
  'insights',
  'task-config',
  'team-settings',
  'enterprise-connections',
  'my-resources',
  'resource-plaza',
  'my-publications',
  'scheduled-tasks',
  'evaluation',
  'teams-assistant',
  'account-profile',
  'cli-reference',
] as const

export type V2StandardPageId = typeof V2_STANDARD_PAGES[number]

export const V2_PAGE_PRIMARY_DOMAIN: Readonly<Record<Exclude<V2StandardPageId, 'cli-reference'>, string>> = {
  'personal-workbench': 'area-collaboration',
  'agent-management': 'area-agent-runtime',
  'agent-sessions': 'area-data-platform',
  projects: 'area-collaboration',
  'project-repos': 'area-collaboration',
  'task-collaboration': 'area-collaboration',
  'project-blueprint': 'area-collaboration',
  'project-quality': 'area-collaboration',
  'project-environments': 'area-collaboration',
  insights: 'area-data-platform',
  'task-config': 'area-collaboration',
  'team-settings': 'fnd-team-groups',
  'enterprise-connections': 'area-enterprise-connections',
  'my-resources': 'area-knowledge',
  'resource-plaza': 'area-knowledge',
  'my-publications': 'area-knowledge',
  'scheduled-tasks': 'area-custom-extensions',
  evaluation: 'area-talent',
  'teams-assistant': 'area-teams-assistant',
  'account-profile': 'fnd-identity',
}

export type V2StageMode = 'agent' | 'ui'
export type V2StageAgentEntry = 'from-page' | 'workspace'
export type V2StageActor = Role | 'agent'

export interface UseCaseV2Step extends QualityUseCaseStep {
  guideVisible?: boolean
  guideAction?: string
  guideExpect?: string
}

export interface UseCaseV2Stage extends QualityUseCaseStage {
  guideTitle?: string
  guideGoal?: string
  page?: V2StandardPageId
  mode: V2StageMode
  entry?: V2StageAgentEntry
  actor: V2StageActor
  steps: UseCaseV2Step[]
  instructions?: string
  captureThemes?: boolean
  verifyNativeTerminal?: boolean
  notes?: string
}

export interface UseCaseV2Playbook extends QualityCaseDefinition {
  id: string
  domain: string
  components: string[]
  skeleton?: boolean
  manualOnly?: boolean
  manualReason?: string
  priority: 'P0' | 'P1'
  capabilities: CapabilityTag[]
  actors: Role[]
  clients?: number
  clientSlots?: ClientSlots
  secondaryGoldenRepo?: boolean
  forbidClientCliWriteBypass?: boolean
  execTimeoutSec?: number
  preconditions: string[]
  stages: UseCaseV2Stage[]
  oracle: string
  models?: UseCaseModelOverrides
  executionHints?: string
}

export interface CodexUseCaseV2Playbook extends QualityCaseDefinition {
  id: string
  domain: string
  components: string[]
  priority: 'P0' | 'P1'
  capabilities: CapabilityTag[]
  actors: string[]
  preconditions: string[]
  stages: UseCaseV2Stage[]
  executionHints?: string
}

export interface ExecutionUseCasePlaybook extends UseCasePlaybook {
  summary: string
  domain: string
  stages: UseCaseV2Stage[]
  stagesMetadata: McpStageMetadata[]
}

export interface CodexUseCasePlaybook extends CodexUseCaseV2Playbook {
  milestones: UseCaseMilestone[]
}

export interface UseCaseV2CatalogEntry<T = UseCaseV2Playbook> {
  id: string
  path: string
  area: string
  domain: string
  playbook: T
  rawYaml: string
}

export interface UnifiedUseCaseCatalogEntry {
  id: string
  path: string
  area: string
  domain: string
  runner: 'windows' | 'linux'
  playbook: {
    id: string
    title: string
    summary: string
    domain: string
    components: string[]
    skeleton?: boolean
    actors: string[]
    stages: UseCaseV2Stage[]
    milestones: UseCaseMilestone[]
  }
  rawYaml: string
}

const validPages = new Set<string>(V2_STANDARD_PAGES)
const validCapabilities = new Set<CapabilityTag>(['interactive-desktop', 'web-cli'])
const validRoles = new Set<Role>(['owner', 'member', 'viewer'])
const validStageActors = new Set<V2StageActor>(['owner', 'member', 'viewer', 'agent'])
const idPattern = /^[a-z0-9][a-z0-9-]{1,63}$/
export const defaultDomainsDir = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'business/tests/e2e/domains')
export const defaultBlueprintPath = resolve(fileURLToPath(new URL('../..', import.meta.url)), '.agents/teams/blueprint.yaml')

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field} in v2 Use Case playbook`)
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, field: string, maxLen = 500): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen || value.includes('\0')) {
    throw new Error(`Invalid ${field} in v2 Use Case playbook`)
  }
  return value.trim()
}

function chineseText(input: unknown, field: string, max = 800): string {
  const value = asString(input, field, max)
  if (!/\p{Script=Han}/u.test(value)) {
    throw new Error(`Expected Chinese description in ${field}`)
  }
  return value
}

export function loadBlueprintDomainKeysSync(blueprintPath = defaultBlueprintPath): Set<string> {
  if (!existsSync(blueprintPath)) {
    throw new Error(`Blueprint file not found: ${blueprintPath}`)
  }
  const parsed = parseYaml(readFileSync(blueprintPath, 'utf8')) as { domains?: Array<{ key?: unknown }> }
  if (!parsed || !Array.isArray(parsed.domains) || !parsed.domains.length) {
    throw new Error(`Invalid blueprint domains in ${blueprintPath}`)
  }
  const keys = new Set<string>()
  for (const domain of parsed.domains) {
    if (typeof domain?.key === 'string' && domain.key.trim()) {
      keys.add(domain.key.trim())
    }
  }
  return keys
}

function readComponents(value: unknown, id: string): string[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`v2 Use Case ${id} must declare a non-empty components array`)
  }
  const seen = new Set<string>()
  return value.map((item, idx) => {
    const componentId = asString(item, `${id} / components[${idx}]`, 64)
    if (!idPattern.test(componentId) || seen.has(componentId)) {
      throw new Error(`Invalid or duplicate component ID "${componentId}" in ${id}`)
    }
    seen.add(componentId)
    return componentId
  })
}

function readSteps(value: unknown, id: string, stageId: string, description: typeof asString): UseCaseV2Step[] {
  if (!Array.isArray(value) || !value.length || value.length > 24) {
    throw new Error(`v2 Use Case ${id} / ${stageId} must declare 1 to 24 steps`)
  }
  const seen = new Set<string>()
  return value.map((item, idx) => {
    const row = asRecord(item, `${id} / ${stageId} / steps[${idx}]`)
    const stepId = asString(row.id, `${id} / ${stageId} / steps[${idx}].id`, 64)
    if (!idPattern.test(stepId) || seen.has(stepId)) {
      throw new Error(`Invalid or duplicate step id "${stepId}" in ${id} / ${stageId}`)
    }
    seen.add(stepId)
    const action = description(row.action, `${id} / ${stageId} / ${stepId} / action`, 600)
    const expect = description(row.expect, `${id} / ${stageId} / ${stepId} / expect`, 600)
    let capture: boolean | undefined
    if (row.capture !== undefined) {
      if (typeof row.capture !== 'boolean') {
        throw new Error(`Invalid capture boolean in ${id} / ${stageId} / ${stepId}`)
      }
      capture = row.capture
    }
    if (row.guideVisible !== undefined && row.guide_visible !== undefined) {
      throw new Error(`Duplicate guideVisible / guide_visible in ${id} / ${stageId} / ${stepId}`)
    }
    const rawGuideVisible = row.guideVisible ?? row.guide_visible
    let guideVisible: boolean | undefined
    if (rawGuideVisible !== undefined) {
      if (typeof rawGuideVisible !== 'boolean') {
        throw new Error(`Invalid guideVisible boolean in ${id} / ${stageId} / ${stepId}`)
      }
      guideVisible = rawGuideVisible
    }
    if (row.guideAction !== undefined && row.guide_action !== undefined) {
      throw new Error(`Duplicate guideAction / guide_action in ${id} / ${stageId} / ${stepId}`)
    }
    const rawGuideAction = row.guideAction ?? row.guide_action
    const guideAction = rawGuideAction === undefined
      ? undefined
      : description(rawGuideAction, `${id} / ${stageId} / ${stepId} / guideAction`, 600)
    if (row.guideExpect !== undefined && row.guide_expect !== undefined) {
      throw new Error(`Duplicate guideExpect / guide_expect in ${id} / ${stageId} / ${stepId}`)
    }
    const rawGuideExpect = row.guideExpect ?? row.guide_expect
    const guideExpect = rawGuideExpect === undefined
      ? undefined
      : description(rawGuideExpect, `${id} / ${stageId} / ${stepId} / guideExpect`, 600)
    return {
      id: stepId,
      action,
      expect,
      ...(capture !== undefined ? { capture } : {}),
      ...(guideVisible !== undefined ? { guideVisible } : {}),
      ...(guideAction ? { guideAction } : {}),
      ...(guideExpect ? { guideExpect } : {}),
    }
  })
}

function readStageDefinitions(value: unknown, id: string, description: typeof asString) {
  if (!Array.isArray(value) || !value.length || value.length > 16) {
    throw new Error(`v2 Use Case ${id} must declare 1 to 16 stages`)
  }
  const seen = new Set<string>()
  return value.map((item, idx) => {
    const row = asRecord(item, `${id} / stages[${idx}]`)
    const stageId = asString(row.id, `${id} / stages[${idx}].id`, 64)
    if (!idPattern.test(stageId) || seen.has(stageId)) {
      throw new Error(`Invalid or duplicate stage id "${stageId}" in ${id}`)
    }
    seen.add(stageId)
    if (row.Given !== undefined || row.When !== undefined || row.Then !== undefined) {
      throw new Error(`v2 Use Case ${id} / ${stageId} must not use legacy Given/When/Then fields`)
    }
    const title = description(row.title, `${id} / ${stageId} / title`, 200)
    const goal = description(row.goal, `${id} / ${stageId} / goal`, 600)
    let cli: string[] | undefined
    if (row.cli !== undefined) {
      if (!Array.isArray(row.cli) || !row.cli.length) {
        throw new Error(`Invalid cli array in ${id} / ${stageId}`)
      }
      cli = row.cli.map((cmd, cIdx) => asString(cmd, `${id} / ${stageId} / cli[${cIdx}]`, 200))
    }
    const steps = readSteps(row.steps, id, stageId, description)
    return { row, stageId, title, goal, cli, steps }
  })
}

export function readDfxStages(value: unknown, id: string): QualityUseCaseStage[] {
  return readStageDefinitions(value, id, asString).map(({ row, stageId, title, goal, cli, steps }) => {
    const mode = row.mode === undefined ? 'automated' : row.mode
    if (mode !== 'automated' && mode !== 'ui' && mode !== 'agent') throw new Error(`Invalid DFX stage mode in ${id} / ${stageId}`)
    const page = row.page === undefined ? undefined : asString(row.page, `${id} / ${stageId} / page`, 64)
    return { id: stageId, title, goal, mode, ...(page ? { page } : {}), ...(cli ? { cli } : {}), steps }
  })
}

function readStages(value: unknown, id: string): UseCaseV2Stage[] {
  return readStageDefinitions(value, id, chineseText).map(({ row, stageId, title, goal, cli, steps }) => {
    if (row.guideTitle !== undefined && row.guide_title !== undefined) {
      throw new Error(`Duplicate guideTitle / guide_title in ${id} / ${stageId}`)
    }
    const rawGuideTitle = row.guideTitle ?? row.guide_title
    const guideTitle = rawGuideTitle === undefined ? undefined : chineseText(rawGuideTitle, `${id} / ${stageId} / guideTitle`, 200)
    if (row.guideGoal !== undefined && row.guide_goal !== undefined) {
      throw new Error(`Duplicate guideGoal / guide_goal in ${id} / ${stageId}`)
    }
    const rawGuideGoal = row.guideGoal ?? row.guide_goal
    const guideGoal = rawGuideGoal === undefined ? undefined : chineseText(rawGuideGoal, `${id} / ${stageId} / guideGoal`, 600)
    let page: V2StandardPageId | undefined
    if (row.page !== undefined) {
      const rawPage = asString(row.page, `${id} / ${stageId} / page`, 64)
      if (!validPages.has(rawPage)) {
        throw new Error(`Unknown standard page "${rawPage}" in ${id} / ${stageId}`)
      }
      page = rawPage as V2StandardPageId
    }
    const mode = asString(row.mode, `${id} / ${stageId} / mode`, 16)
    if (mode !== 'agent' && mode !== 'ui') {
      throw new Error(`Invalid stage mode "${mode}" in ${id} / ${stageId} (expected agent | ui)`)
    }
    let entry: V2StageAgentEntry | undefined
    if (row.entry !== undefined) {
      const rawEntry = asString(row.entry, `${id} / ${stageId} / entry`, 24)
      if (rawEntry !== 'from-page' && rawEntry !== 'workspace') {
        throw new Error(`Invalid stage entry "${rawEntry}" in ${id} / ${stageId} (expected from-page | workspace)`)
      }
      entry = rawEntry
    }
    const actor = asString(row.actor, `${id} / ${stageId} / actor`, 32) as V2StageActor
    if (!validStageActors.has(actor)) {
      throw new Error(`Invalid stage actor "${actor}" in ${id} / ${stageId}`)
    }
    const skill = row.skill === undefined ? undefined : asString(row.skill, `${id} / ${stageId} / skill`, 96)
    const prompt = row.prompt === undefined ? undefined : chineseText(row.prompt, `${id} / ${stageId} / prompt`, 800)
    if (row.guidePrompt !== undefined || row.guide_prompt !== undefined) {
      throw new Error(`Deprecated stage field "guidePrompt" in ${id} / ${stageId}: author a single user-ready Chinese "prompt" instead`)
    }
    if (mode === 'agent' && !prompt) {
      throw new Error(`v2 Use Case ${id} / ${stageId} with mode="agent" must provide a Chinese prompt`)
    }
    const instructions = row.instructions === undefined ? undefined : asString(row.instructions, `${id} / ${stageId} / instructions`, 800)
    const captureThemes = row.capture_themes === true || row.captureThemes === true
    const verifyNativeTerminal = row.verify_native_terminal === true || row.verifyNativeTerminal === true
    const teardown = row.teardown === true
    const notes = row.notes === undefined ? undefined : asString(row.notes, `${id} / ${stageId} / notes`, 600)
    return {
      id: stageId,
      title,
      goal,
      ...(guideTitle ? { guideTitle } : {}),
      ...(guideGoal ? { guideGoal } : {}),
      ...(page ? { page } : {}),
      mode,
      ...(entry ? { entry } : {}),
      actor,
      ...(skill ? { skill } : {}),
      ...(prompt ? { prompt } : {}),
      ...(cli ? { cli } : {}),
      steps,
      ...(instructions ? { instructions } : {}),
      ...(captureThemes ? { captureThemes: true } : {}),
      ...(verifyNativeTerminal ? { verifyNativeTerminal: true } : {}),
      ...(teardown ? { teardown: true } : {}),
      ...(notes ? { notes } : {}),
    }
  })
}

function assertStageActorsDeclared(
  id: string,
  declaredActors: readonly string[],
  stages: readonly UseCaseV2Stage[],
): void {
  const allowed = new Set(declaredActors)
  for (const stage of stages) {
    if (stage.actor !== 'agent' && !allowed.has(stage.actor)) {
      throw new Error(
        `v2 Use Case ${id} / ${stage.id} declares stage actor "${stage.actor}" which is missing from top-level actors [${declaredActors.join(', ')}]`,
      )
    }
  }
}

export function parseUseCaseV2Playbook(
  yamlText: string,
  options?: { knownDomains?: ReadonlySet<string> },
): UseCaseV2Playbook {
  const raw = asRecord(parseYaml(yamlText), 'root')
  if (raw.milestones !== undefined) {
    throw new Error('v2 Use Case playbook must use stages instead of legacy milestones')
  }
  const id = asString(raw.id, 'id', 64)
  if (!idPattern.test(id)) throw new Error(`Invalid v2 Use Case id: ${id}`)
  const title = chineseText(raw.title, `${id} / title`, 200)
  const summary = chineseText(raw.summary, `${id} / summary`, 600)
  const domain = asString(raw.domain, `${id} / domain`, 64)
  if (!idPattern.test(domain)) throw new Error(`Invalid domain "${domain}" in ${id}`)
  if (options?.knownDomains && !options.knownDomains.has(domain)) {
    throw new Error(`Unknown blueprint domain "${domain}" in ${id}`)
  }
  const components = readComponents(raw.components, id)
  const priority = raw.priority
  if (priority !== 'P0' && priority !== 'P1') throw new Error(`Invalid priority for ${id}`)
  if (!Array.isArray(raw.capabilities) || !raw.capabilities.length) {
    throw new Error(`v2 Use Case ${id} must declare capabilities`)
  }
  const capabilities = raw.capabilities.map(item => {
    const cap = asString(item, `${id} / capabilities[]`, 64) as CapabilityTag
    if (!validCapabilities.has(cap)) throw new Error(`Unknown capability ${cap} in ${id}`)
    return cap
  })
  if (!Array.isArray(raw.actors) || !raw.actors.length) {
    throw new Error(`v2 Use Case ${id} must declare actors`)
  }
  const actors = raw.actors.map(item => {
    const actor = asString(item, `${id} / actors[]`, 32) as Role
    if (!validRoles.has(actor)) throw new Error(`Unknown actor ${actor} in ${id}`)
    return actor
  })
  const preconditions = Array.isArray(raw.preconditions)
    ? raw.preconditions.map(item => asString(item, `${id} / preconditions[]`, 120))
    : []
  const stages = readStages(raw.stages, id)
  assertStageActorsDeclared(id, actors, stages)
  const oracle = asString(raw.oracle, `${id} / oracle`, 200)
  if (oracle.includes('..') || !/^oracles\/[a-z0-9-]+\.ts$/.test(oracle)) {
    throw new Error(`Invalid oracle reference in ${id}: ${oracle}`)
  }

  let skeleton: boolean | undefined
  if (raw.skeleton !== undefined) {
    if (typeof raw.skeleton !== 'boolean') throw new Error(`Invalid skeleton flag in ${id}`)
    skeleton = raw.skeleton
  }
  let clients: number | undefined
  if (raw.clients !== undefined) {
    if (raw.clients !== 1 && raw.clients !== 2) throw new Error(`Invalid clients count in ${id}`)
    clients = raw.clients
  }
  let clientSlots: UseCasePlaybook['clientSlots']
  if (raw.client_slots !== undefined) {
    const slots = asRecord(raw.client_slots, `${id} / client_slots`)
    if (![1, 2].includes(Number(slots.windows)) || ![0, 1, 2].includes(Number(slots.linux))
      || typeof slots.windows !== 'number' || typeof slots.linux !== 'number'
      || (clients !== undefined && clients !== slots.windows)) {
      throw new Error(`Invalid client_slots in ${id}`)
    }
    clientSlots = { windows: slots.windows, linux: slots.linux }
    clients = slots.windows
  }
  let secondaryGoldenRepo: boolean | undefined
  if (raw.secondary_golden_repo !== undefined && raw.secondaryGoldenRepo !== undefined) {
    throw new Error(`Duplicate secondary_golden_repo / secondaryGoldenRepo in ${id}`)
  }
  const rawSecondaryGoldenRepo = raw.secondary_golden_repo ?? raw.secondaryGoldenRepo
  if (rawSecondaryGoldenRepo !== undefined) {
    if (typeof rawSecondaryGoldenRepo !== 'boolean') throw new Error(`Invalid secondary_golden_repo in ${id}`)
    secondaryGoldenRepo = rawSecondaryGoldenRepo
  }
  let execTimeoutSec: number | undefined
  if (raw.exec_timeout_sec !== undefined && raw.execTimeoutSec !== undefined) {
    throw new Error(`Duplicate exec_timeout_sec / execTimeoutSec in ${id}`)
  }
  const rawExecTimeoutSec = raw.exec_timeout_sec ?? raw.execTimeoutSec
  if (rawExecTimeoutSec !== undefined) {
    if (typeof rawExecTimeoutSec !== 'number' || !Number.isSafeInteger(rawExecTimeoutSec) || rawExecTimeoutSec < 60 || rawExecTimeoutSec > 2400) {
      throw new Error(`Invalid exec_timeout_sec in ${id}`)
    }
    execTimeoutSec = rawExecTimeoutSec
  }
  let models: UseCaseModelOverrides | undefined
  if (raw.models !== undefined) {
    const m = asRecord(raw.models, `${id} / models`)
    models = {
      ...(m.execution !== undefined ? { execution: asString(m.execution, `${id} / models.execution`, 96) } : {}),
      ...(m.businessReview !== undefined ? { businessReview: asString(m.businessReview, `${id} / models.businessReview`, 96) } : {}),
      ...(m.uxReview !== undefined ? { uxReview: asString(m.uxReview, `${id} / models.uxReview`, 96) } : {}),
    }
  }
  const rawHints = raw.execution_hints ?? raw.executionHints
  const executionHints = rawHints === undefined ? undefined : asString(rawHints, `${id} / execution_hints`, 4000)
  const rawForbidCliWrite = raw.forbid_client_cli_write_bypass ?? raw.forbidClientCliWriteBypass
  let forbidClientCliWriteBypass: boolean | undefined
  if (rawForbidCliWrite !== undefined) {
    if (typeof rawForbidCliWrite !== 'boolean') {
      throw new Error(`Invalid forbid_client_cli_write_bypass in ${id}: expected boolean`)
    }
    forbidClientCliWriteBypass = rawForbidCliWrite
  }
  const rawManualOnly = raw.manual_only ?? raw.manualOnly
  let manualOnly: boolean | undefined
  if (rawManualOnly !== undefined) {
    if (typeof rawManualOnly !== 'boolean') {
      throw new Error(`Invalid manual_only in ${id}: expected boolean`)
    }
    manualOnly = rawManualOnly
  }
  const rawManualReason = raw.manual_reason ?? raw.manualReason
  const manualReason = rawManualReason === undefined ? undefined : asString(rawManualReason, `${id} / manual_reason`, 400)
  if (manualOnly === true && !manualReason) {
    throw new Error(`manual_only: true requires a non-empty manual_reason in ${id}`)
  }

  return {
    id,
    title,
    summary,
    domain,
    components,
    ...(skeleton !== undefined ? { skeleton } : {}),
    ...(manualOnly !== undefined ? { manualOnly } : {}),
    ...(manualReason !== undefined ? { manualReason } : {}),
    priority,
    capabilities,
    actors,
    ...(clients ? { clients } : {}),
    ...(clientSlots ? { clientSlots } : {}),
    ...(secondaryGoldenRepo !== undefined ? { secondaryGoldenRepo } : {}),
    ...(forbidClientCliWriteBypass !== undefined ? { forbidClientCliWriteBypass } : {}),
    ...(execTimeoutSec !== undefined ? { execTimeoutSec } : {}),
    preconditions,
    stages,
    oracle,
    ...(models ? { models } : {}),
    ...(executionHints ? { executionHints } : {}),
  }
}

export function parseCodexUseCaseV2Playbook(
  yamlText: string,
  options?: { knownDomains?: ReadonlySet<string> },
): CodexUseCaseV2Playbook {
  const raw = asRecord(parseYaml(yamlText), 'root')
  if (raw.milestones !== undefined) {
    throw new Error('v2 Codex Use Case playbook must use stages instead of legacy milestones')
  }
  const id = asString(raw.id, 'id', 64)
  const title = chineseText(raw.title, `${id} / title`, 200)
  const summary = chineseText(raw.summary, `${id} / summary`, 600)
  const domain = asString(raw.domain, `${id} / domain`, 64)
  if (!idPattern.test(domain)) throw new Error(`Invalid domain "${domain}" in ${id}`)
  if (options?.knownDomains && !options.knownDomains.has(domain)) {
    throw new Error(`Unknown blueprint domain "${domain}" in ${id}`)
  }
  const components = readComponents(raw.components, id)
  const priority = raw.priority === 'P1' ? 'P1' : raw.priority === 'P0' ? 'P0' : (() => { throw new Error(`Invalid priority for ${id}`) })()
  if (!Array.isArray(raw.capabilities) || !raw.capabilities.length) {
    throw new Error(`v2 Codex Use Case ${id} must declare capabilities`)
  }
  const capabilities = raw.capabilities.map(item => {
    const cap = asString(item, `${id} / capabilities[]`, 64) as CapabilityTag
    if (!validCapabilities.has(cap)) throw new Error(`Unknown capability ${cap} in ${id}`)
    return cap
  })
  if (!Array.isArray(raw.actors) || !raw.actors.length) {
    throw new Error(`v2 Codex Use Case ${id} must declare actors`)
  }
  const actors = raw.actors.map(role => asString(role, `${id} / actors[]`, 32))
  const preconditions = Array.isArray(raw.preconditions)
    ? raw.preconditions.map(item => asString(item, `${id} / preconditions[]`, 120))
    : []
  const stages = readStages(raw.stages, id)
  assertStageActorsDeclared(id, actors, stages)
  const rawHints = raw.execution_hints ?? raw.executionHints
  const executionHints = rawHints === undefined ? undefined : asString(rawHints, `${id} / execution_hints`, 4000)

  return {
    id,
    title,
    summary,
    domain,
    components,
    priority,
    capabilities,
    actors,
    preconditions,
    stages,
    ...(executionHints ? { executionHints } : {}),
  }
}

export function stageToExecutionMilestone(stage: QualityUseCaseStage & Pick<UseCaseV2Stage, 'instructions' | 'captureThemes' | 'verifyNativeTerminal' | 'notes'>): UseCaseMilestone {
  const actions = stage.steps.map(s => `${s.id}: ${s.action}`).join('；')
  const expects = stage.steps.map(s => `${s.id}: ${s.expect}`).join('；')
  return {
    id: stage.id,
    title: stage.title,
    Given: stage.goal,
    When: actions,
    Then: expects,
    ...(stage.instructions ? { instructions: stage.instructions } : {}),
    ...(stage.captureThemes ? { captureThemes: true } : {}),
    ...(stage.verifyNativeTerminal ? { verifyNativeTerminal: true } : {}),
    ...(stage.notes ? { notes: stage.notes } : {}),
  }
}

export function v2StagesToMcpMetadata(stages: readonly UseCaseV2Stage[]): McpStageMetadata[] {
  return stages.map(stage => {
    const visibleStepIds = stage.steps
      .filter(step => step.guideVisible !== false)
      .map(step => step.id)
    return {
      id: stage.id,
      ...(stage.page ? { page: stage.page } : {}),
      mode: stage.mode,
      ...(stage.actor === 'owner' || stage.actor === 'member' || stage.actor === 'agent' ? { actor: stage.actor } : {}),
      stepIds: stage.steps.map(step => step.id),
      ...(visibleStepIds.length > 0 ? { visibleStepIds } : {}),
    }
  })
}

export function v2ToExecutionPlaybook(v2: UseCaseV2Playbook): ExecutionUseCasePlaybook {
  return {
    id: v2.id,
    title: v2.title,
    summary: v2.summary,
    domain: v2.domain,
    components: v2.components,
    ...(v2.skeleton !== undefined ? { skeleton: v2.skeleton } : {}),
    priority: v2.priority,
    capabilities: v2.capabilities,
    actors: v2.actors,
    ...(v2.clients !== undefined ? { clients: v2.clients } : {}),
    ...(v2.clientSlots ? { clientSlots: v2.clientSlots } : {}),
    ...(v2.secondaryGoldenRepo !== undefined ? { secondaryGoldenRepo: v2.secondaryGoldenRepo } : {}),
    ...(v2.forbidClientCliWriteBypass !== undefined ? { forbidClientCliWriteBypass: v2.forbidClientCliWriteBypass } : {}),
    ...(v2.execTimeoutSec !== undefined ? { execTimeoutSec: v2.execTimeoutSec } : {}),
    preconditions: v2.preconditions,
    stages: v2.stages,
    milestones: v2.stages.map(stageToExecutionMilestone),
    oracle: v2.oracle,
    ...(v2.models ? { models: v2.models } : {}),
    ...(v2.executionHints ? { executionHints: v2.executionHints } : {}),
    stagesMetadata: v2StagesToMcpMetadata(v2.stages),
  }
}

export function parseUseCasePlaybook(
  yamlText: string,
  options?: { knownDomains?: ReadonlySet<string> },
): ExecutionUseCasePlaybook {
  return v2ToExecutionPlaybook(parseUseCaseV2Playbook(yamlText, options))
}

export async function loadUseCasePlaybook(
  filePath: string,
): Promise<{ playbook: ExecutionUseCasePlaybook; v2Playbook: UseCaseV2Playbook; rawYaml: string }> {
  const rawYaml = await readFile(resolve(filePath), 'utf8')
  const v2Playbook = parseUseCaseV2Playbook(rawYaml)
  return { playbook: v2ToExecutionPlaybook(v2Playbook), v2Playbook, rawYaml }
}

function readV2Catalog<T extends { id: string; domain: string }>(
  dir: string,
  suffix: '.yaml' | '.codex.yaml' | '.source.yaml',
  parse: (source: string) => T,
): UseCaseV2CatalogEntry<T>[] {
  const root = resolve(dir)
  if (!existsSync(root)) {
    throw new Error(`Use Case domains directory not found: ${root}`)
  }
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
  const seen = new Set<string>()
  const cases: UseCaseV2CatalogEntry<T>[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue
    if (entry.name.startsWith('._')) continue
    const kind = entry.name.endsWith('.codex.yaml') ? '.codex.yaml' : entry.name.endsWith('.source.yaml') ? '.source.yaml' : '.yaml'
    if (kind !== suffix) continue
    const path = join(entry.parentPath, entry.name)
    const rawYaml = readFileSync(path, 'utf8')
    const playbook = parse(rawYaml)
    const { id, domain } = playbook
    if (entry.name !== id + suffix || seen.has(id)) {
      throw new Error(`Invalid filename or duplicate v2 Use Case ID: ${path} (${id})`)
    }
    const parts = relative(root, path).split(/[/\\]+/).filter(Boolean)
    if (parts.length < 2) {
      throw new Error(`v2 Use Case must live under a blueprint domain folder: ${path}`)
    }
    const area = parts[0]!
    if (area !== domain) {
      throw new Error(`v2 Use Case ${id} folder "${area}" does not match declared domain "${domain}"`)
    }
    seen.add(id)
    cases.push({ id, path, area, domain, playbook, rawYaml })
  }
  return cases.sort((a, b) => a.id.localeCompare(b.id, 'en'))
}

export function listUseCaseV2CatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  const knownDomains = loadBlueprintDomainKeysSync(blueprintPath)
  return readV2Catalog(dir, '.yaml', src => parseUseCaseV2Playbook(src, { knownDomains }))
}

export function listSourceUseCaseV2CatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  const knownDomains = loadBlueprintDomainKeysSync(blueprintPath)
  return readV2Catalog(dir, '.source.yaml', src => parseCodexUseCaseV2Playbook(src, { knownDomains }))
}

export function listCodexUseCaseV2CatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  const knownDomains = loadBlueprintDomainKeysSync(blueprintPath)
  const cases = readV2Catalog(dir, '.codex.yaml', src => parseCodexUseCaseV2Playbook(src, { knownDomains }))
  if (resolve(dir) === resolve(defaultDomainsDir)) {
    const declared = new Set(cases.map(item => item.id))
    const missing = codexLinuxUseCases.filter(id => !declared.has(id))
    const extra = cases.filter(item => !codexLinuxUseCases.some(id => id === item.id))
    if (missing.length || extra.length) {
      throw new Error(`v2 Codex E2E cases differ from registered IDs: ${[...missing, ...extra.map(i => i.id)].join(', ')}`)
    }
  }
  return cases
}

export function listUseCaseCatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  return listUseCaseV2CatalogSync(dir, blueprintPath).map(entry => ({
    ...entry,
    v2Playbook: entry.playbook,
    playbook: v2ToExecutionPlaybook(entry.playbook),
  }))
}

export function listCodexUseCaseCatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  return listCodexUseCaseV2CatalogSync(dir, blueprintPath).map(entry => ({
    ...entry,
    playbook: {
      ...entry.playbook,
      milestones: entry.playbook.stages.map(stageToExecutionMilestone),
    } satisfies CodexUseCasePlaybook,
  }))
}

export function listAllUseCaseCatalogSync(
  dir = defaultDomainsDir,
  blueprintPath = defaultBlueprintPath,
): UnifiedUseCaseCatalogEntry[] {
  const windowsCases = listUseCaseCatalogSync(dir, blueprintPath).map((entry): UnifiedUseCaseCatalogEntry => ({
    id: entry.id,
    path: entry.path,
    area: entry.area,
    domain: entry.domain,
    runner: 'windows',
    playbook: entry.playbook,
    rawYaml: entry.rawYaml,
  }))
  const linuxCases = listCodexUseCaseCatalogSync(dir, blueprintPath).map((entry): UnifiedUseCaseCatalogEntry => ({
    id: entry.id,
    path: entry.path,
    area: entry.area,
    domain: entry.domain,
    runner: 'linux',
    playbook: entry.playbook,
    rawYaml: entry.rawYaml,
  }))
  const seen = new Set<string>()
  const combined: UnifiedUseCaseCatalogEntry[] = []
  for (const entry of [...windowsCases, ...linuxCases]) {
    if (seen.has(entry.id)) {
      throw new Error(`Duplicate Use Case ID across Windows and Linux catalogs: ${entry.id}`)
    }
    seen.add(entry.id)
    combined.push(entry)
  }
  return combined.sort((a, b) => a.id.localeCompare(b.id, 'en'))
}

export function listDeclaredUseCaseCatalogSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath) {
  const source = listSourceUseCaseV2CatalogSync(dir, blueprintPath).map(entry => ({
    ...entry,
    runner: 'source' as const,
    playbook: { ...entry.playbook, milestones: entry.playbook.stages.map(stageToExecutionMilestone) },
  }))
  const entries = [...listAllUseCaseCatalogSync(dir, blueprintPath), ...source]
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('Duplicate source Use Case ID')
  return entries
}

export function listUseCaseAreasSync(dir = defaultDomainsDir, blueprintPath = defaultBlueprintPath): string[] {
  const areas = new Set<string>()
  for (const entry of listAllUseCaseCatalogSync(dir, blueprintPath)) {
    if (entry.domain) areas.add(entry.domain)
  }
  return [...areas].sort()
}

export async function listAvailableUseCases(dir = defaultDomainsDir): Promise<string[]> {
  return listUseCaseV2CatalogSync(dir).map(entry => entry.id)
}

export function selectUseCaseV2Playbooks(ids: string[], dir = defaultDomainsDir) {
  const byId = new Map(listUseCaseCatalogSync(dir).map(entry => [entry.id, entry]))
  return ids.map(id => {
    const entry = byId.get(id)
    if (!entry) throw new Error(`Unknown Use Case ID: ${id}`)
    return entry
  })
}

export const selectUseCasePlaybooks = selectUseCaseV2Playbooks

export function resolveV2SkeletonUseCases(dir = defaultDomainsDir): string[] {
  const matched = listUseCaseV2CatalogSync(dir)
    .filter(entry => entry.playbook.skeleton === true)
    .map(entry => entry.id)
  if (!matched.length) {
    throw new Error(`No v2 Use Case playbooks marked with skeleton: true in ${resolve(dir)}`)
  }
  return matched
}

export const resolveSkeletonUseCases = resolveV2SkeletonUseCases

export function listManualOnlyUseCases(dir = defaultDomainsDir): Array<{ id: string; reason: string }> {
  return listUseCaseV2CatalogSync(dir)
    .filter(entry => entry.playbook.manualOnly === true)
    .map(entry => ({ id: entry.id, reason: entry.playbook.manualReason ?? '' }))
}

export function resolveBusinessFullUseCases(dir = defaultDomainsDir): string[] {
  const windowsIds = listUseCaseV2CatalogSync(dir)
    .filter(entry => entry.playbook.manualOnly !== true)
    .map(entry => entry.id)
  const linuxIds = listCodexUseCaseV2CatalogSync(dir).map(entry => entry.id)
  return [...windowsIds, ...linuxIds]
}

function selectCatalogByRunner(dir: string, runner: 'windows' | 'linux' | 'all'): UnifiedUseCaseCatalogEntry[] {
  if (runner === 'windows') {
    return listUseCaseCatalogSync(dir).map(entry => ({
      id: entry.id,
      path: entry.path,
      area: entry.area,
      domain: entry.domain,
      runner: 'windows' as const,
      playbook: entry.playbook,
      rawYaml: entry.rawYaml,
    }))
  }
  if (runner === 'linux') {
    return listCodexUseCaseCatalogSync(dir).map(entry => ({
      id: entry.id,
      path: entry.path,
      area: entry.area,
      domain: entry.domain,
      runner: 'linux' as const,
      playbook: entry.playbook,
      rawYaml: entry.rawYaml,
    }))
  }
  return listAllUseCaseCatalogSync(dir)
}

export function resolveV2UseCasesByComponent(
  components: readonly string[],
  dir = defaultDomainsDir,
  options?: { runner?: 'windows' | 'linux' | 'all' },
): string[] {
  if (!components.length) throw new Error('--component requires at least one component ID')
  const normalized: string[] = []
  for (const rawComponent of components) {
    const candidate = rawComponent.trim()
    if (!idPattern.test(candidate)) {
      throw new Error(`Invalid component ID "${rawComponent}"`)
    }
    if (!normalized.includes(candidate)) normalized.push(candidate)
  }
  const wanted = new Set(normalized)
  const matched = selectCatalogByRunner(dir, options?.runner ?? 'all')
    .filter(entry => entry.playbook.components.some(component => wanted.has(component)))
    .map(entry => entry.id)
    .sort((a, b) => a.localeCompare(b, 'en'))
  if (!matched.length) {
    throw new Error(`No Use Case playbooks registered for component(s): ${normalized.join(', ')}`)
  }
  return matched
}

export const resolveUseCasesByComponent = resolveV2UseCasesByComponent

export function resolveV2UseCasesByArea(
  areas: readonly string[],
  dir = defaultDomainsDir,
  options?: { runner?: 'windows' | 'linux' | 'all' },
): string[] {
  if (!areas.length) throw new Error('--area requires at least one area')
  const validAreas = listUseCaseAreasSync(dir)
  const validSet = new Set(validAreas)
  const normalized: string[] = []
  for (const rawArea of areas) {
    const candidate = rawArea.trim()
    if (!candidate || !validSet.has(candidate)) {
      throw new Error(`Unknown Use Case domain/area "${rawArea}". Valid domains: ${validAreas.join(', ')}`)
    }
    if (!normalized.includes(candidate)) normalized.push(candidate)
  }
  const wanted = new Set(normalized)
  const matched = selectCatalogByRunner(dir, options?.runner ?? 'all')
    .filter(entry => wanted.has(entry.domain))
    .map(entry => entry.id)
    .sort((a, b) => a.localeCompare(b, 'en'))
  if (!matched.length) {
    throw new Error(`No Use Case playbooks registered for domain/area(s): ${normalized.join(', ')}`)
  }
  return matched
}

export const resolveUseCasesByArea = resolveV2UseCasesByArea
