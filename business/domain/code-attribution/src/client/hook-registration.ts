// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import {
  ICODE_TOOL, checkRegistrations, createOwnedHooks, discardOwnedBinding, forgetOwnedHook,
  icodeTargets, listHookTargets, readBindings, type CheckedBinding, type CheckedRegistration,
  type HookChannel, type HookTarget, type IcodeHookTargets,
} from '@icode-teams/internal-data-tools/hook-registration'
import { isRepository } from '@icode-teams/internal-data-tools/repository-discovery'
import type {
  AttributionHookEntryReport, AttributionHookInspection, AttributionHookRepositoryReport,
  AttributionMode, HookBindingReasonCode, HookEntryState, HookExecutionRow, HookExecutionsResult,
} from '../contract.js'
import { GIT_COMMIT_ACTION } from './git-settlement.js'

const MANAGER = 'hook-management'
export const HOOK_OWNER = 'code-attribution'

const GIT_HOOK_KINDS = ['post-commit'] as const
type GitHookKind = typeof GIT_HOOK_KINDS[number]
const BINDING_REASON_CODES: readonly HookBindingReasonCode[] = ['repository-undeclared', 'repository-vanished', 'binding-changed', 'provider-unavailable']
const DEFAULT_HOOK_EXECUTIONS_LIMIT = 20

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function normalizeRepositoryRoot(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

export interface HookTargets extends IcodeHookTargets {
  git: HookTarget[]
}

export const { upsertOwnedHook, removeOwnedHookIds, removeOwnedHooks } = createOwnedHooks(HOOK_OWNER)

export async function hookTargets(call: HookChannel): Promise<HookTargets> {
  const targets = await listHookTargets(call, [ICODE_TOOL, 'git'])
  const git = targets.filter(target => target.tool === 'git' && GIT_HOOK_KINDS.includes(target.kind as GitHookKind))
  return { ...icodeTargets(targets), git }
}

export async function declarableRepositories(roots: string[]): Promise<string[]> {
  const usable: string[] = []
  for (const root of roots) if (await isRepository(root)) usable.push(root)
  return usable
}

export async function declareGitRepositories(call: HookChannel, repositories: string[]): Promise<string[]> {
  const response = await call(MANAGER, {
    action: 'hook.targets.declare',
    tool: 'git',
    repositories: await declarableRepositories(repositories),
  })
  if (!isRecord(response) || !Array.isArray(response.repositories) || response.repositories.some(item => typeof item !== 'string')) {
    throw new Error('hook-management 返回的仓库声明非法')
  }
  return response.repositories as string[]
}

export function gitRegistrationId(repo: string, kind: string): string {
  return `git-${createHash('sha256').update(repo).digest('hex').slice(0, 16)}-${kind}`
}

export function gitNativeId(registrationId: string): string {
  return `teams.${HOOK_OWNER}.${registrationId}`
}

export async function registerGitHooks(call: HookChannel, targets: HookTarget[]): Promise<number> {
  let installed = 0
  for (const target of targets) {
    const kind = target.kind as GitHookKind
    await upsertOwnedHook(call, target, gitRegistrationId(String(target.repo), kind), {
      definition: {},
      delivery: { action: GIT_COMMIT_ACTION },
      priority: 'normal',
    })
    installed += 1
  }
  return installed
}

export async function cleanupUnlistedGitBindings(call: HookChannel, targets: HookTarget[]): Promise<{ removed: number; failures: string[] }> {
  const listed = new Set(targets.map(target => `${String(target.repo)}\0${String(target.kind)}`))
  const bindings = await readBindings(call)
  const checked = await checkRegistrations(call)
  let removed = 0
  const failures: string[] = []
  for (const binding of bindings) {
    if (typeof binding.repo !== 'string' || typeof binding.kind !== 'string') continue
    if (listed.has(`${binding.repo}\0${binding.kind}`)) continue
    if (binding.state === 'unsupported' || binding.state === 'unknown') {
      failures.push(`git Hook binding ${binding.repo} · ${binding.kind} cannot be cleaned (${binding.state}): ${binding.reason ?? 'resolve it through its provider'}`)
      continue
    }
    try {
      if (binding.state === 'healthy') {
        const registrationId = gitRegistrationId(binding.repo, binding.kind)
        const entry = checked.find(item => item.registrationId === registrationId && (item.owner === undefined || item.owner === HOOK_OWNER))
        if (!entry || entry.target === undefined || typeof entry.revision !== 'string') {
          failures.push(`git Hook binding ${binding.repo} · ${binding.kind} has no document revision to remove`)
          continue
        }
        await forgetOwnedHook(call, { registrationId, target: entry.target, expectedRevision: entry.revision })
        removed += 1
      } else {
        removed += (await discardOwnedBinding(call, { repo: binding.repo, kind: binding.kind })).discarded.length
      }
    } catch (error) {
      failures.push(`git Hook binding ${binding.repo} · ${binding.kind} could not be cleaned: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { removed, failures }
}

function bindingReasonCode(value: unknown): HookBindingReasonCode | undefined {
  return BINDING_REASON_CODES.includes(value as HookBindingReasonCode) ? value as HookBindingReasonCode : undefined
}

function repositoryRows(
  roots: readonly string[],
  declared: ReadonlySet<string>,
  bindingByRepo: ReadonlyMap<string, CheckedBinding> = new Map(),
): AttributionHookRepositoryReport[] {
  return roots.map(root => {
    const key = normalizeRepositoryRoot(root)
    const binding = bindingByRepo.get(key)
    return {
      root,
      declared: declared.has(key),
      ...(binding === undefined ? {} : {
        binding: {
          state: binding.state,
          ...(binding.reason === undefined ? {} : { reason: binding.reason }),
        },
      }),
    }
  })
}

function entryReport(input: {
  registrationId: string
  repository: string
  declared: boolean
  reported: CheckedRegistration | undefined
  binding: CheckedBinding | undefined
}): AttributionHookEntryReport {
  const { registrationId, repository, declared, reported, binding } = input
  const nativeId = gitNativeId(registrationId)
  const label = `${repository} · post-commit`
  if (!reported) {
    const detail = !declared
      ? (binding?.reason ?? '仓库尚未在 hook-writer-git 中声明，请点击「安装 / 修复 Hook」')
      : '尚未登记 Git post-commit Hook，请点击「安装 / 修复 Hook」'
    return {
      id: registrationId,
      registrationId,
      nativeId,
      tool: 'git',
      kind: 'post-commit',
      label,
      repository,
      state: 'unregistered',
      status: 'unregistered',
      detail,
    }
  }
  const code = bindingReasonCode(reported.reasonCode)
  const base = {
    id: registrationId,
    registrationId,
    nativeId,
    tool: 'git' as const,
    kind: 'post-commit' as const,
    label,
    repository,
    ...(reported.source === undefined ? {} : { target: reported.source }),
    ...(typeof reported.enabled === 'boolean' ? { enabled: reported.enabled } : {}),
    ...(code === undefined ? {} : { reasonCode: code }),
    ...(typeof reported.revision === 'string' ? { revision: reported.revision } : {}),
  }
  let state: HookEntryState
  let detail: string | undefined
  if (reported.state === 'configured') {
    if (reported.enabled === false) {
      state = 'disabled'
      detail = '该 Git post-commit Hook 已被停用'
    } else {
      state = 'installed'
    }
  } else if (reported.state === 'missing') {
    state = 'missing'
    detail = '本地 .git/hooks/post-commit 中未找到受管块'
  } else if (reported.state === 'drifted') {
    state = 'drifted'
    detail = '本地 .git/hooks/post-commit 内容与当前登记不一致'
  } else {
    state = 'conflict'
    detail = reported.conflict ?? '本地配置存在冲突，无法自动同步'
  }
  return {
    ...base,
    state,
    status: state,
    ...(detail === undefined ? {} : { detail }),
  }
}

export interface GitHookInspectionInput {
  mode: AttributionMode
  consentEnabled: boolean
  knownRoots: string[]
  loadTargets?: () => Promise<HookTargets>
}

export async function inspectGitHooks(call: HookChannel | undefined, input: GitHookInspectionInput): Promise<AttributionHookInspection> {
  if (input.mode !== 'teams') {
    return {
      state: 'disabled',
      mode: input.mode,
      consentEnabled: input.consentEnabled,
      detail: '当前使用本机 Git AI 归因，不启用 Teams Git post-commit Hook',
      entries: [],
      registrations: [],
      repositories: repositoryRows(input.knownRoots, new Set()),
    }
  }
  if (!input.consentEnabled) {
    return {
      state: 'disabled',
      mode: input.mode,
      consentEnabled: false,
      detail: '采集授权未开启：开启采集授权后才会登记 Git post-commit Hook',
      entries: [],
      registrations: [],
      repositories: repositoryRows(input.knownRoots, new Set()),
    }
  }
  if (!call) {
    return {
      state: 'unavailable',
      mode: input.mode,
      consentEnabled: true,
      detail: 'hook-management 不可用，无法检测 Git post-commit Hook',
      entries: [],
      registrations: [],
      repositories: repositoryRows(input.knownRoots, new Set()),
    }
  }
  let targets: HookTargets
  let checked: CheckedRegistration[]
  let bindings: CheckedBinding[]
  try {
    targets = input.loadTargets === undefined ? await hookTargets(call) : await input.loadTargets()
    checked = await checkRegistrations(call)
    bindings = await readBindings(call)
  } catch (error) {
    return {
      state: 'unavailable',
      mode: input.mode,
      consentEnabled: true,
      detail: error instanceof Error ? error.message : String(error),
      entries: [],
      registrations: [],
      repositories: repositoryRows(input.knownRoots, new Set()),
    }
  }
  const declaredRoots = new Set(targets.git.map(target => normalizeRepositoryRoot(String(target.repo))))
  const bindingByRepo = new Map<string, CheckedBinding>()
  for (const binding of bindings) {
    if (typeof binding.repo !== 'string') continue
    const key = normalizeRepositoryRoot(binding.repo)
    if (!bindingByRepo.has(key) || binding.kind === 'post-commit') bindingByRepo.set(key, binding)
  }
  const gitChecked = checked.filter(entry =>
    (entry.owner === undefined || entry.owner === HOOK_OWNER)
    && (entry.target?.tool === 'git' || entry.registrationId.startsWith('git-')),
  )
  const checkedById = new Map(gitChecked.map(entry => [entry.registrationId, entry]))
  const checkedByRepo = new Map<string, CheckedRegistration>()
  for (const entry of gitChecked) {
    if (entry.target?.tool === 'git' && typeof entry.target.repo === 'string' && entry.target.kind === 'post-commit') {
      checkedByRepo.set(normalizeRepositoryRoot(entry.target.repo), entry)
    }
  }
  const candidateRepos: string[] = []
  const seenRepos = new Set<string>()
  for (const root of [...input.knownRoots, ...targets.git.map(target => String(target.repo))]) {
    const key = normalizeRepositoryRoot(root)
    if (seenRepos.has(key)) continue
    seenRepos.add(key)
    candidateRepos.push(root)
  }
  const entries: AttributionHookEntryReport[] = []
  const expectedIds = new Set<string>()
  for (const repo of candidateRepos) {
    const registrationId = gitRegistrationId(repo, 'post-commit')
    const key = normalizeRepositoryRoot(repo)
    const reported = checkedById.get(registrationId) ?? checkedByRepo.get(key)
    const effectiveId = reported?.registrationId ?? registrationId
    expectedIds.add(effectiveId)
    entries.push(entryReport({
      registrationId: effectiveId,
      repository: repo,
      declared: declaredRoots.has(key),
      reported,
      binding: bindingByRepo.get(key),
    }))
  }
  for (const entry of gitChecked) {
    if (expectedIds.has(entry.registrationId)) continue
    const code = bindingReasonCode(entry.reasonCode)
    const repository = entry.target?.tool === 'git' && typeof entry.target.repo === 'string' ? entry.target.repo : undefined
    entries.push({
      id: entry.registrationId,
      registrationId: entry.registrationId,
      nativeId: gitNativeId(entry.registrationId),
      tool: 'git',
      kind: 'post-commit',
      label: repository === undefined ? entry.registrationId : `${repository} · post-commit`,
      state: 'stale',
      status: 'stale',
      detail: code === 'repository-undeclared' || code === 'repository-vanished'
        ? '该仓库路径已取消声明或失效，可重新同步或移除 Hook'
        : '该 Git Hook 登记已不在当前已知仓库范围内',
      ...(repository === undefined ? {} : { repository }),
      ...(entry.source === undefined ? {} : { target: entry.source }),
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      ...(code === undefined ? {} : { reasonCode: code }),
      ...(typeof entry.revision === 'string' ? { revision: entry.revision } : {}),
    })
  }
  const repositories = repositoryRows(input.knownRoots, declaredRoots, bindingByRepo)
  const broken = entries.filter(entry => entry.state !== 'installed').length
  const undeclared = repositories.filter(repository => !repository.declared).length
  const reasons = [
    ...(broken ? [`${broken} 条 Git post-commit Hook 待处理`] : []),
    ...(undeclared ? [`${undeclared} 个仓库尚未声明 Git Hook`] : []),
  ]
  return {
    state: reasons.length ? 'attention' : 'healthy',
    mode: input.mode,
    consentEnabled: true,
    ...(reasons.length ? { detail: reasons.join('；') } : {}),
    entries,
    registrations: entries,
    repositories,
  }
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

export async function readHookExecutions(call: HookChannel, limit = DEFAULT_HOOK_EXECUTIONS_LIMIT): Promise<HookExecutionsResult> {
  const response = await call(MANAGER, { action: 'hooks.executions' })
  if (!isRecord(response) || !Array.isArray(response.executions)) throw new Error('hook-management 返回的执行记录非法')
  const rows: HookExecutionRow[] = []
  for (const entry of response.executions) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.registrationId !== 'string' || typeof entry.event !== 'string') {
      throw new Error('hook-management 返回的执行条目非法')
    }
    const state = entry.state
    if (state !== 'queued' && state !== 'running' && state !== 'completed' && state !== 'failed' && state !== 'timeout' && state !== 'cancelled') {
      throw new Error('hook-management 返回了未知的执行状态')
    }
    if (typeof entry.startedAt !== 'string') throw new Error('hook-management 返回的执行条目缺少开始时间')
    if (entry.event !== 'post-commit') continue
    const detail = executionDetail(entry)
    rows.push({
      id: entry.id,
      registrationId: entry.registrationId,
      event: entry.event,
      state,
      startedAt: entry.startedAt,
      ...(typeof entry.endedAt === 'string' ? { endedAt: entry.endedAt } : {}),
      ...(detail === undefined ? {} : { detail }),
    })
  }
  rows.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  return { executions: rows.slice(0, limit), total: rows.length }
}
