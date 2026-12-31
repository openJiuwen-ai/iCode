// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  ICODE_TOOL, checkRegistrations, createOwnedHooks, icodeTargets, listHookTargets, listRegistrations,
  type CheckedRegistration, type HookChannel, type HookTarget, type IcodeHookTargets, type OwnedRegistration,
} from '@icode-teams/internal-data-tools/hook-registration'
import type {
  HookBindingReasonCode, HookClearCredential, HookEntryReport, HookExecutionRow, HookExecutionsResult,
  HookDeliveryConflict, HookInspection, HookRepositoryReport, HookState, HookStatus,
} from '../contract.js'
import { MAX_HOOK_REPOSITORIES } from '../contract.js'
import { resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { ICODE_HOOK_EVENT_ACTION } from './hook-event.js'
import { discoverRepositoryRoot, mapContainingRepositories, RepositoryIdentityError, resolveRepositoryIdentity } from '@icode-teams/internal-data-tools/repository-discovery'

const MANAGER = 'hook-management'
export const HOOK_OWNER = 'data-platform'

export function sameConfigRoot(a: HookTarget | string, b: HookTarget | string): boolean {
  const root = (value: HookTarget | string): unknown => typeof value === 'string' ? value : value.configRoot
  const normalize = (value: unknown): string => {
    const text = String(value).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? text.toLowerCase() : text
  }
  return normalize(root(a)) === normalize(root(b))
}

export const ICODE_HOOKS = [
  { slug: 'session-start', event: 'session_start', priority: 'urgent', description: '会话开始时自动记录' },
  { slug: 'after-turn', event: 'after_turn', priority: 'normal', description: '每轮对话完成后触发采集' },
  { slug: 'session-end', event: 'session_end', priority: 'background', description: '会话结束时执行最终采集' },
] as const
const ICODE_HOOK_EXPECTED = ICODE_HOOKS.length

const MAX_HOOK_EXECUTIONS = 20

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

const { removeOwnedHooks } = createOwnedHooks(HOOK_OWNER)
export { removeOwnedHooks }

export async function hookTargets(call: HookChannel): Promise<IcodeHookTargets> {
  return icodeTargets(await listHookTargets(call, [ICODE_TOOL]))
}

const deliveries = ICODE_HOOKS.map(item => ({
  registrationId: item.slug,
  definition: {
    event: item.event,
    enabled: true,
    description: item.description,
    execution: item.event === 'session_start'
      ? { mode: 'blocking', timeout_seconds: 3, on_error: 'warn' }
      : { mode: item.event === 'session_end' ? 'async' : 'fire_and_forget', delivery: 'durable', timeout_seconds: 8, on_error: 'warn' },
  },
  delivery: { action: ICODE_HOOK_EVENT_ACTION },
  priority: item.priority,
}))

const conflictReasons = {
  unowned: '没有本实例登记，请由原所属实例移除或更名',
  duplicate: '标识重复，请先核实并排除重名',
  foreign: '归属或启动命令不匹配，请通过原所属实例处理',
  drifted: '本实例的受管配置已变更，可以备份后恢复',
}

async function inspectDeliveryGroup(call: HookChannel, target: HookTarget) {
  const value = await call(MANAGER, { action: 'hooks.plan-deliveries', target, deliveries })
  if (!isRecord(value) || typeof value.source !== 'string' || !value.source || typeof value.revision !== 'string'
      || !/^[a-f0-9]{64}$/.test(value.revision) || !Array.isArray(value.conflicts)) throw new Error('无效的采集入口预检结果')
  const conflicts = value.conflicts.map((item): HookDeliveryConflict => {
    if (!isRecord(item) || typeof item.registrationId !== 'string' || !deliveries.some(entry => entry.registrationId === item.registrationId)
        || item.nativeId !== `teams.${HOOK_OWNER}.${item.registrationId}` || typeof item.reason !== 'string' || !Object.hasOwn(conflictReasons, item.reason)
        || !Array.isArray(item.fields) || item.fields.some(field => typeof field !== 'string')) throw new Error('无效的采集入口冲突记录')
    return { registrationId: item.registrationId, nativeId: item.nativeId, reason: item.reason as HookDeliveryConflict['reason'], fields: item.fields }
  })
  return { revision: value.revision, source: value.source, conflicts }
}

function conflictText(item: HookDeliveryConflict): string {
  return `${item.nativeId}（${conflictReasons[item.reason]}${item.fields.length ? '，差异字段 ' + item.fields.join('、') : ''}）`
}

export async function registerIcodeHooks(call: HookChannel, target: HookTarget, options: {
  confirmedRevision?: string
  beforeCommit?: () => Promise<void>
} = {}): Promise<string | undefined> {
  const plan = await inspectDeliveryGroup(call, target)
  const confirmed = options.confirmedRevision !== undefined
  if (confirmed && (options.confirmedRevision !== plan.revision || !plan.conflicts.length)) throw new Error('配置已变化，请重新检测后确认')
  if (plan.conflicts.length && (!confirmed || !plan.conflicts.every(item => item.reason === 'drifted'))) {
    throw new Error(`原生 Hook 配置已有同名条目 ${plan.conflicts.map(conflictText).join('、')}，未覆盖。请先备份配置 ${plan.source}，核对归属后处理冲突。`)
  }
  await options.beforeCommit?.()
  const result = await call(MANAGER, {
    action: 'hooks.commit-deliveries', target, deliveries, expectedRevision: plan.revision, ...(confirmed ? { confirmed: true } : {}),
  })
  if (!isRecord(result) || !Array.isArray(result.registered) || result.registered.length !== deliveries.length
    || !deliveries.every(entry => (result.registered as unknown[]).includes(entry.registrationId)) || result.source !== plan.source
    || (confirmed && (typeof result.backup !== 'string' || !result.backup))) throw new Error('采集入口整组登记回执不完整')
  return typeof result.backup === 'string' ? result.backup : undefined
}

export interface SessionRepositoryRememberInput {
  identities: RepositoryIdentity[]
  remember: (identities: RepositoryIdentity[]) => Promise<{ added: string[]; skipped: string[] }>
}

export async function discoverSessionRepository(cwd: string): Promise<RepositoryIdentity | undefined> {
  const root = await discoverRepositoryRoot(cwd)
  if (root === undefined) return undefined
  try {
    return await resolveRepositoryIdentity(root)
  } catch (error) {
    if (error instanceof RepositoryIdentityError) {
      throw new Error(`发现的仓库无法解析为仓库身份：${root}（${error.reason}：${error.message}）`, { cause: error })
    }
    throw error
  }
}

export async function rememberSessionRepositories(input: SessionRepositoryRememberInput): Promise<string[]> {
  if (!input.identities.length) return []
  const remembered = await input.remember(input.identities)
  return remembered.added
}

export interface TurnRepositoryRememberInput {
  mutationPaths: readonly string[]
  known: () => Promise<readonly RepositoryIdentity[]>
  limit?: number
  serialize: <T>(run: () => Promise<T>) => Promise<T>
  consentEnabled: () => boolean
  remember: (identities: RepositoryIdentity[]) => Promise<{ added: string[]; skipped: string[] }>
}

export interface TurnRepositoryOutcome {
  registered: string[]
  skipped: string[]
  unresolved: string[]
  truncated: number
}

export async function rememberTurnRepositories(input: TurnRepositoryRememberInput): Promise<TurnRepositoryOutcome | undefined> {
  return await input.serialize(async () => {
    if (!input.consentEnabled()) return undefined
    const limit = input.limit ?? MAX_HOOK_REPOSITORIES
    const known = await input.known()
    const knownRoots = new Set(known.map(item => item.root))
    const discovered: RepositoryIdentity[] = []
    const unresolved: string[] = []
    const seen = new Set<string>()
    const mapping = await mapContainingRepositories(input.mutationPaths)
    for (const root of mapping.roots) {
      if (knownRoots.has(root)) continue
      let identity: RepositoryIdentity | undefined
      try {
        identity = await resolveRepository(root)
      } catch (error) {
        if (error instanceof RepositoryIdentityError) { unresolved.push(root); continue }
        throw error
      }
      if (identity === undefined) { unresolved.push(root); continue }
      if (knownRoots.has(identity.root) || seen.has(identity.root)) continue
      seen.add(identity.root)
      discovered.push(identity)
    }
    const room = Math.max(0, limit - known.length)
    const selected = discovered.slice(0, room)
    const skipped = discovered.slice(room).map(item => item.root)
    if (!selected.length) return { registered: [], skipped, unresolved, truncated: mapping.truncated }
    const remembered = await rememberSessionRepositories({ identities: selected, remember: input.remember })
    return { registered: remembered, skipped, unresolved, truncated: mapping.truncated }
  })
}

const BINDING_REASON_CODES: readonly HookBindingReasonCode[] = ['repository-undeclared', 'repository-vanished', 'binding-changed', 'provider-unavailable']

export async function repairOwnedHook(call: HookChannel, input: { registrationId: string; target: HookTarget; expectedRevision: string }): Promise<boolean> {
  const response = await call(MANAGER, { action: 'hooks.repair', target: input.target, registrationId: input.registrationId, expectedRevision: input.expectedRevision })
  if (!isRecord(response) || typeof response.repaired !== 'boolean') throw new Error('hook-management 返回的修复结果非法')
  return response.repaired
}

export async function readExecutions(call: HookChannel): Promise<HookExecutionsResult> {
  const response = await call(MANAGER, { action: 'hooks.executions' })
  if (!isRecord(response) || !Array.isArray(response.executions)) throw new Error('hook-management 返回的执行记录非法')
  const rows: HookExecutionRow[] = []
  for (const entry of response.executions) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.registrationId !== 'string' || typeof entry.event !== 'string') throw new Error('hook-management 返回的执行条目非法')
    const state = entry.state
    if (state !== 'queued' && state !== 'running' && state !== 'completed' && state !== 'failed' && state !== 'timeout' && state !== 'cancelled') throw new Error('hook-management 返回了未知的执行状态')
    if (typeof entry.startedAt !== 'string') throw new Error('hook-management 返回的执行条目缺少开始时间')
    if (entry.sessionId !== undefined && (typeof entry.sessionId !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(entry.sessionId))) throw new Error('Hook 回执的会话标识非法')
    if (entry.source !== undefined && (entry.source !== entry.event || !entry.sessionId)) throw new Error('Hook 回执的采集来源非法')
    const detail = executionDetail(entry)
    rows.push({
      id: entry.id, registrationId: entry.registrationId, event: entry.event, state,
      startedAt: entry.startedAt,
      ...(typeof entry.sessionId === 'string' ? { sessionId: entry.sessionId } : {}),
      ...(entry.source === entry.event ? { source: entry.event } : {}),
      ...(typeof entry.endedAt === 'string' ? { endedAt: entry.endedAt } : {}),
      ...(detail === undefined ? {} : { detail }),
    })
  }
  rows.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  return { executions: rows.slice(0, MAX_HOOK_EXECUTIONS), total: rows.length }
}

function executionDetail(entry: Record<string, unknown>): string | undefined {
  const result = isRecord(entry.result) ? entry.result : undefined
  const error = result && isRecord(result.error) ? result.error : undefined
  if (error && typeof error.type === 'string' && error.type) {
    return typeof error.message === 'string' && error.message ? `${error.type}：${error.message}` : error.type
  }
  const exitCode = result?.exitCode
  return typeof exitCode === 'number' && exitCode !== 0 ? `退出码 ${exitCode}` : undefined
}

function ledgerProjection(entry: OwnedRegistration | undefined): { state: HookState; reason?: string } {
  if (entry === undefined) return { state: 'missing', reason: '尚未完成登记' }
  if (entry.state === 'missing') return { state: 'missing', reason: '本地配置文件中未找到该采集入口' }
  if (entry.state === 'drifted') return { state: 'drifted', reason: '本地配置内容与当前登记不一致' }
  if (entry.state === 'conflict') return { state: 'drifted', reason: '本地配置存在冲突，无法自动同步' }
  if (entry.state !== 'configured') return { state: 'drifted', reason: `检测到未知状态：${String(entry.state)}` }
  if (entry.enabled === false) return { state: 'disabled', reason: '该采集入口已被停用，触发时不会执行采集' }
  return { state: 'installed' }
}

function aggregateHookState(projections: Array<{ state: HookState; reason?: string }>): { state: HookState; detail?: string } {
  const broken = projections.filter(item => item.state !== 'installed')
  if (!broken.length) return { state: 'installed' }
  const severity: HookState[] = ['drifted', 'missing', 'disabled']
  const state = severity.find(candidate => broken.some(item => item.state === candidate)) ?? 'missing'
  const counts = new Map<HookState, number>()
  for (const item of broken) counts.set(item.state, (counts.get(item.state) ?? 0) + 1)
  const summary = [...counts].map(([item, count]) => `${item} ${count} 条`).join(' · ')
  const reason = broken.find(item => item.state === state)?.reason
  return { state, detail: `${summary}${reason === undefined ? '' : `：${reason}`}` }
}

async function projectIcode(call: HookChannel, target: HookTarget | undefined): Promise<HookStatus['icode']> {
  if (!target) return { state: 'unconfigured', detail: '未探测到 iCode 安装绑定，hook 无法注册' }
  const listing = await listRegistrations(call, target)
  const ours = new Map(listing.registrations.filter(item => item.owner === HOOK_OWNER).map(item => [item.registrationId, item]))
  const projections = ICODE_HOOKS.map(hook => ledgerProjection(ours.get(hook.slug)))
  const aggregate = aggregateHookState(projections)
  return {
    state: aggregate.state,
    entries: projections.filter(item => item.state === 'installed').length,
    expected: ICODE_HOOK_EXPECTED,
    ...(listing.source === undefined ? {} : { file: listing.source }),
    ...(aggregate.detail === undefined ? {} : { detail: aggregate.detail }),
  }
}

export async function projectHookStatus(call: HookChannel, loadTargets?: () => Promise<IcodeHookTargets>): Promise<HookStatus> {
  let targets: IcodeHookTargets
  try {
    targets = loadTargets === undefined ? await hookTargets(call) : await loadTargets()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      icode: { state: 'unsupported', detail },
    }
  }
  const icode = await projectIcode(call, targets.icode).catch(error => ({
    state: 'drifted' as HookState,
    detail: `iCode 绑定不可读取：${error instanceof Error ? error.message : String(error)}`,
  }))
  return { icode }
}

function bindingReasonCode(value: unknown): HookBindingReasonCode | undefined {
  return BINDING_REASON_CODES.includes(value as HookBindingReasonCode) ? value as HookBindingReasonCode : undefined
}

function clearCredential(entry: CheckedRegistration): HookClearCredential | undefined {
  const target = entry.target
  if (target === undefined) return undefined
  if (typeof entry.revision === 'string') return { via: 'remove', target, expectedRevision: entry.revision }
  const code = bindingReasonCode(entry.reasonCode)
  if (code !== 'repository-undeclared' && code !== 'repository-vanished') return undefined
  if (target.tool === 'git') {
    if (typeof target.repo !== 'string' || !target.repo || typeof target.kind !== 'string' || !target.kind) return undefined
    return { via: 'discard', repo: target.repo, kind: target.kind }
  }
  if (target.tool !== 'chrys' || typeof target.configRoot !== 'string' || !target.configRoot) return undefined
  return { via: 'discard', configRoot: target.configRoot }
}

function reportEntry(input: { registrationId: string; label: string; tool: string; repository?: string; reported: CheckedRegistration | undefined }): HookEntryReport {
  const { registrationId, label, tool, repository, reported } = input
  if (!reported) {
    return { registrationId, label, tool, ...(repository === undefined ? {} : { repository }), state: 'unregistered', detail: '尚未登记该采集入口，请点击「一键重装」完成安装' }
  }
  const base = {
    registrationId, label, tool,
    ...(repository === undefined ? {} : { repository }),
    ...(reported.source === undefined ? {} : { target: reported.source }),
    ...(reported.enabled === undefined ? {} : { enabled: reported.enabled }),
    ...(bindingReasonCode(reported.reasonCode) === undefined ? {} : { reasonCode: bindingReasonCode(reported.reasonCode) }),
  }
  const repair = reported.target === undefined || typeof reported.revision !== 'string'
    ? {}
    : { repair: { target: reported.target, expectedRevision: reported.revision } }
  if (reported.state === 'configured') {
    return reported.enabled === false
      ? { ...base, state: 'disabled', detail: '该采集入口已被停用，触发时不会执行采集' }
      : { ...base, state: 'installed' }
  }
  if (reported.state === 'missing') return { ...base, state: 'missing', detail: '本地配置文件中未找到该采集入口', ...repair }
  if (reported.state === 'drifted') return { ...base, state: 'drifted', detail: '本地配置内容与当前登记不一致', ...repair }
  return { ...base, state: 'conflict', detail: reported.conflict ?? '本地配置存在冲突，无法自动同步' }
}

export interface HookInspectionInput {
  consent: boolean
  knownRoots: string[]
  loadTargets?: () => Promise<IcodeHookTargets>
}

const normalizeRoot = (value: string): string => {
  const text = value.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

const repositoryRows = (roots: string[], declared: Set<string>): HookRepositoryReport[] =>
  roots.map(root => ({ root, declared: declared.has(normalizeRoot(root)) }))

const staleReason = (code: HookBindingReasonCode | undefined): string => code === 'repository-undeclared' || code === 'repository-vanished'
  ? '该仓库路径已失效，对应的旧采集入口不再有效，可点击清理'
  : '这是旧版本或已移除事件遗留的采集入口，不再需要，请点击「清除登记」移除'

export async function inspectHooks(call: HookChannel | undefined, input: HookInspectionInput): Promise<HookInspection> {
  if (!input.consent) {
    return { state: 'disabled', detail: '数据上报未开启：开启上方「采集授权」后将自动登记采集入口', entries: [], repositories: repositoryRows(input.knownRoots, new Set()) }
  }
  if (!call) {
    return { state: 'unavailable', detail: '当前客户端环境暂不支持采集入口检测', entries: [], repositories: repositoryRows(input.knownRoots, new Set()) }
  }
  let targets: IcodeHookTargets
  let declaredGitRoots: Set<string>
  let checked: CheckedRegistration[]
  let conflict: HookInspection['conflict']
  try {
    if (input.loadTargets === undefined) {
      const allTargets = await listHookTargets(call, [ICODE_TOOL])
      targets = icodeTargets(allTargets)
      declaredGitRoots = new Set(
        allTargets
          .filter(target => target.tool === 'git' && target.kind === 'post-commit' && typeof target.repo === 'string')
          .map(target => normalizeRoot(String(target.repo))),
      )
    } else {
      targets = await input.loadTargets()
      if (input.knownRoots.length > 0) {
        const allTargets = await listHookTargets(call, [ICODE_TOOL])
        declaredGitRoots = new Set(
          allTargets
            .filter(target => target.tool === 'git' && target.kind === 'post-commit' && typeof target.repo === 'string')
            .map(target => normalizeRoot(String(target.repo))),
        )
      } else {
        declaredGitRoots = new Set()
      }
    }
    checked = await checkRegistrations(call)
    if (targets.icode && !ICODE_HOOKS.every(hook => checked.some(row => row.registrationId === hook.slug && row.state === 'configured'))) {
      const plan = await inspectDeliveryGroup(call, targets.icode)
      if (plan.conflicts.length) conflict = {
        source: plan.source, entries: plan.conflicts,
        ...(plan.conflicts.every(item => item.reason === 'drifted') ? { repairRevision: plan.revision } : {}),
      }
    }
  } catch (error) {
    return { state: 'unavailable', detail: error instanceof Error ? error.message : String(error), entries: [], repositories: repositoryRows(input.knownRoots, new Set()) }
  }
  const reported = new Map(checked.map(entry => [entry.registrationId, entry]))
  const entries: HookEntryReport[] = []
  if (targets.icode) {
    for (const hook of ICODE_HOOKS) {
      const issue = conflict?.entries.find(item => item.registrationId === hook.slug)
      const entry = reportEntry({ registrationId: hook.slug, label: hook.description, tool: ICODE_TOOL, reported: reported.get(hook.slug) })
      if (issue) entries.push({ registrationId: hook.slug, label: hook.description, tool: ICODE_TOOL, state: 'conflict', detail: conflictText(issue), target: conflict?.source })
      else if (conflict) entries.push({ ...entry, repair: undefined, ...(entry.state === 'unregistered' ? { detail: '待整组冲突解除后登记' } : {}) })
      else entries.push(entry)
    }
  }
  const expected = new Set(entries.map(entry => entry.registrationId))
  for (const entry of checked) {
    if (expected.has(entry.registrationId)) continue
    const code = bindingReasonCode(entry.reasonCode)
    const target = entry.target
    const repository = target?.tool === 'git' && typeof target.repo === 'string' ? target.repo : undefined
    const clear = clearCredential(entry)
    entries.push({
      registrationId: entry.registrationId,
      label: entry.registrationId,
      tool: String(target?.tool ?? 'unknown'),
      state: 'stale',
      detail: staleReason(code),
      ...(repository === undefined ? {} : { repository }),
      ...(entry.source === undefined ? {} : { target: entry.source }),
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      ...(code === undefined ? {} : { reasonCode: code }),
      ...(clear === undefined ? {} : { clear }),
    })
  }
  const repositories = repositoryRows(input.knownRoots, declaredGitRoots)
  const icodeBound = targets.icode !== undefined
  const broken = entries.filter(entry => entry.state !== 'installed').length
  const reasons = [
    ...(icodeBound ? [] : ['未检测到本机 iCode，会话自动采集入口无法登记']),
    ...(broken ? [`${broken} 条采集入口待处理`] : []),
  ]
  return {
    state: reasons.length ? 'attention' : 'healthy',
    ...(reasons.length ? { detail: reasons.join('；') } : {}),
    icodeBound,
    ...(conflict ? { conflict } : {}),
    entries,
    repositories,
  }
}
