// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'

export type HookChannel = CallClientPlugin
const MANAGER = 'hook-management'
export const ICODE_TOOL = 'chrys'

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export type HookTarget = Record<string, unknown>
export interface IcodeHookTargets {
  icode?: HookTarget
  icodeDeclared?: HookTarget
}

export interface IcodeRootProbe {
  usable: boolean
  state: 'healthy' | 'vanished' | 'unreadable'
  reason?: string
}

export interface CheckedBinding {
  repo?: string
  kind?: string
  configRoot?: string
  state: 'healthy' | 'undeclared' | 'vanished' | 'unsupported' | 'unknown'
  reason?: string
  revision: string
}

const BINDING_STATES: readonly CheckedBinding['state'][] = ['healthy', 'undeclared', 'vanished', 'unsupported', 'unknown']
const ICODE_ROOT_STATES: readonly IcodeRootProbe['state'][] = ['healthy', 'vanished', 'unreadable']
const REVISION = /^[a-f0-9]{64}$/

export async function listHookTargets(call: HookChannel, tools: readonly string[]): Promise<HookTarget[]> {
  const response = await call(MANAGER, { action: 'hook.targets.list' })
  if (!isRecord(response) || !Array.isArray(response.targets)) throw new Error('hook-management 返回的绑定清单非法')
  if (response.failures !== undefined) {
    if (!Array.isArray(response.failures)) throw new Error('hook-management 返回的探测失败清单非法')
    for (const failure of response.failures) {
      if (!isRecord(failure) || typeof failure.message !== 'string'
        || (failure.tool !== undefined && (typeof failure.tool !== 'string' || !failure.tool.trim()))) {
        throw new Error('hook-management 返回的探测失败项非法')
      }
      if (!failure.tool || tools.includes(failure.tool)) {
        throw new Error(`Hook 绑定探测失败（${failure.tool ?? '未知工具'}）：${failure.message}`)
      }
    }
  }
  return response.targets.map(view => {
    if (!isRecord(view) || !isRecord(view.target)) throw new Error('hook-management 返回的绑定项非法')
    return view.target
  })
}

export function icodeTargets(targets: HookTarget[]): IcodeHookTargets {
  const icode = targets.find(target => target.tool === ICODE_TOOL)
  const icodeDeclared = targets.find(target => target.tool === ICODE_TOOL && target.version === 'declared')
  return { ...(icode === undefined ? {} : { icode }), ...(icodeDeclared === undefined ? {} : { icodeDeclared }) }
}

export interface HookTargetsCache<T> {
  read(call: HookChannel, options?: { refresh?: boolean }): Promise<T>
  invalidate(): void
}

export const HOOK_TARGETS_CACHE_MS = 10_000

export function createHookTargetsCache<T>(
  load: (call: HookChannel) => Promise<T>,
  ttlMs = HOOK_TARGETS_CACHE_MS,
  now = Date.now,
): HookTargetsCache<T> {
  let cached: { at: number; value: T } | undefined
  let inFlight: Promise<T> | undefined

  return {
    async read(call, options) {
      if (options?.refresh !== true && cached !== undefined && now() - cached.at < ttlMs) return cached.value
      if (inFlight !== undefined) return await inFlight
      cached = undefined
      const pending = load(call)
      inFlight = pending
      try {
        const value = await pending
        if (inFlight === pending) cached = { at: now(), value }
        return value
      } finally {
        if (inFlight === pending) inFlight = undefined
      }
    },
    invalidate() {
      inFlight = undefined
      cached = undefined
    },
  }
}

export async function probeIcodeTarget(call: HookChannel, configRoot: string): Promise<IcodeRootProbe> {
  const response = await call(MANAGER, { action: 'hook.targets.probe', tool: ICODE_TOOL, configRoot })
  if (!isRecord(response) || typeof response.usable !== 'boolean'
    || !ICODE_ROOT_STATES.includes(response.state as IcodeRootProbe['state'])
    || (response.reason !== undefined && typeof response.reason !== 'string')) {
    throw new Error('hook-management 返回的目录预检结论非法')
  }
  return {
    usable: response.usable,
    state: response.state as IcodeRootProbe['state'],
    ...(response.reason === undefined ? {} : { reason: response.reason }),
  }
}

export interface OwnedRegistration {
  registrationId: string
  owner: string
  revision: string
  state?: string
  enabled?: boolean
}

interface RegistrationListing {
  registrations: OwnedRegistration[]
  source?: string
}

export async function listRegistrations(call: HookChannel, target: HookTarget): Promise<RegistrationListing> {
  const response = await call(MANAGER, { action: 'hooks.list', target })
  if (!isRecord(response) || !Array.isArray(response.registrations)) throw new Error('hook-management 返回的登记清单非法')
  return {
    registrations: response.registrations as OwnedRegistration[],
    ...(typeof response.source === 'string' ? { source: response.source } : {}),
  }
}

export async function forgetOwnedHook(call: HookChannel, input: { registrationId: string; target: HookTarget; expectedRevision: string }): Promise<void> {
  await call(MANAGER, { action: 'hooks.remove', target: input.target, registrationId: input.registrationId, expectedRevision: input.expectedRevision })
}

export function createOwnedHooks(owner: string) {
  async function ownedRegistration(call: HookChannel, target: HookTarget, registrationId: string): Promise<OwnedRegistration | undefined> {
    return (await listRegistrations(call, target)).registrations
      .find(item => item.owner === owner && item.registrationId === registrationId)
  }

  async function upsertOwnedHook(call: HookChannel, target: HookTarget, registrationId: string, body: Record<string, unknown>): Promise<void> {
    const existing = await ownedRegistration(call, target, registrationId)
    if (existing) await call(MANAGER, { action: 'hooks.update', target, registrationId, expectedRevision: existing.revision, ...body })
    else await call(MANAGER, { action: 'hooks.register', target, registrationId, ...body })
  }

  async function removeOwnedHookIds(call: HookChannel, target: HookTarget, ids: Iterable<string>): Promise<number> {
    let removed = 0
    for (const registrationId of ids) {
      const current = await ownedRegistration(call, target, registrationId)
      if (!current) continue
      await forgetOwnedHook(call, { target, registrationId, expectedRevision: current.revision })
      removed += 1
    }
    return removed
  }

  async function removeOwnedHooks(call: HookChannel, targets: HookTarget[], options: { except?: readonly string[] } = {}): Promise<number> {
    const keep = new Set(options.except ?? [])
    let removed = 0
    for (const target of targets) {
      const ids = (await listRegistrations(call, target)).registrations
        .filter(entry => entry.owner === owner && !keep.has(entry.registrationId))
        .map(entry => entry.registrationId)
      removed += await removeOwnedHookIds(call, target, ids)
    }
    return removed
  }

  return { upsertOwnedHook, removeOwnedHookIds, removeOwnedHooks }
}

async function readHookBindings(call: HookChannel, tool: string, filter: HookTarget): Promise<CheckedBinding[]> {
  const response = await call(MANAGER, { action: 'hooks.bindings', tool, ...filter })
  if (!isRecord(response) || !Array.isArray(response.bindings)) throw new Error('hook-management 返回的绑定判定非法')
  return response.bindings.map((entry: unknown) => {
    if (!isRecord(entry) || entry.tool !== tool) throw new Error(`hook-management 返回了非 ${tool === ICODE_TOOL ? 'iCode' : 'git'} 的绑定条目`)
    let target: Pick<CheckedBinding, 'configRoot' | 'repo' | 'kind'>
    if (tool === ICODE_TOOL) {
      if (typeof entry.configRoot !== 'string' || !entry.configRoot) throw new Error('hook-management 返回的绑定条目缺少配置目录')
      target = { configRoot: entry.configRoot }
    } else {
      if (typeof entry.repo !== 'string' || !entry.repo || typeof entry.kind !== 'string' || !entry.kind) throw new Error('hook-management 返回的绑定条目缺少仓库或种类')
      target = { repo: entry.repo, kind: entry.kind }
    }
    if (!BINDING_STATES.includes(entry.state as CheckedBinding['state'])) throw new Error('hook-management 返回了未知的绑定判定')
    if (typeof entry.revision !== 'string' || !REVISION.test(entry.revision)) throw new Error('hook-management 返回的绑定修订非法')
    return {
      ...target,
      state: entry.state as CheckedBinding['state'],
      revision: entry.revision,
      ...(typeof entry.reason === 'string' && entry.reason ? { reason: entry.reason } : {}),
    }
  })
}

export function readBindings(call: HookChannel, { repo, kind }: { repo?: string; kind?: string } = {}): Promise<CheckedBinding[]> {
  return readHookBindings(call, 'git', { repo, kind })
}

export function readIcodeBinding(call: HookChannel, configRoot?: string): Promise<CheckedBinding[]> {
  return readHookBindings(call, ICODE_TOOL, configRoot === undefined ? {} : { configRoot })
}

export async function discardOwnedBinding(call: HookChannel, input: { repo: string; kind: string } | { configRoot: string }): Promise<{ discarded: string[]; retired: string[] }> {
  const icode = 'configRoot' in input
  const rows = icode ? await readIcodeBinding(call, input.configRoot) : await readBindings(call, input)
  const binding = icode
    ? rows[0]
    : rows.find(item => item.repo === input.repo && item.kind === input.kind)
  if (!binding) throw new Error(`该绑定下没有本插件的登记（可能已被清理）：${icode ? input.configRoot : `${input.repo} · ${input.kind}`}`)
  const response = await call(MANAGER, icode
    ? { action: 'hooks.discard', tool: ICODE_TOOL, configRoot: input.configRoot, expectedRevision: binding.revision }
    : { action: 'hooks.discard', tool: 'git', repo: input.repo, kind: input.kind, expectedRevision: binding.revision })
  if (!isRecord(response) || !Array.isArray(response.discarded)) throw new Error('hook-management 返回的清理结果非法')
  const retired = response.retired
  if (retired !== undefined && (!Array.isArray(retired) || retired.some(item => typeof item !== 'string'))) throw new Error('hook-management 返回的清理结果非法')
  return {
    discarded: response.discarded.map(entry => {
      if (!isRecord(entry) || typeof entry.registrationId !== 'string') throw new Error('hook-management 返回的清理条目非法')
      return entry.registrationId
    }),
    retired: (retired as string[] | undefined) ?? [],
  }
}

export interface CheckedRegistration {
  registrationId: string
  owner?: string
  state: string
  enabled?: boolean
  revision?: string
  conflict?: string
  reasonCode?: string
  source?: string
  target?: HookTarget
}

export async function checkRegistrations(call: HookChannel): Promise<CheckedRegistration[]> {
  const response = await call(MANAGER, { action: 'hooks.check' })
  if (!isRecord(response) || !Array.isArray(response.registrations)) throw new Error('hook-management 返回的检测结果非法')
  for (const entry of response.registrations) {
    if (!isRecord(entry) || typeof entry.registrationId !== 'string' || typeof entry.state !== 'string') throw new Error('hook-management 返回的检测条目非法')
  }
  return response.registrations as unknown as CheckedRegistration[]
}
