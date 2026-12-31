// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationCatalog } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedApplicationRecordRequest, checkedResourceApplyResult, type AccountCleanup, type CascadeUnappliedEntry, type CascadeUnapplyStep, type LocalApplyResult, type RemoveCascadeResult } from '../shared/local-resource-contract.js'
import type { localResourceLibrary } from './local.js'

export async function applyLocalResource(
  command: { localId: string; expectedRevision: string; owner: { adapterId: string; instanceId: string; environment: 'local' }; applicationRecord?: unknown },
  nativeCommand: Record<string, unknown>,
  local: ReturnType<typeof localResourceLibrary>,
  call: CallClientPlugin,
): Promise<LocalApplyResult> {
  const record = command.applicationRecord === undefined ? undefined : checkedApplicationRecordRequest(command.applicationRecord)
  if (record) {
    const inventory = await local.readInventory()
    const version = inventory.acquired.find(item => item.localId === command.localId)?.version
      ?? inventory.subscriptions.find(item => item.localId === command.localId)?.remoteVersion
      ?? inventory.published.find(item => item.localId === command.localId)?.version
    if (version !== record.version || inventory.catalog.revision !== command.expectedRevision) throw new Error('资源版本或目录已变化，请重新读取后应用')
  }
  const result = checkedResourceApplyResult(await call('agent-management', { ...nativeCommand, ...(record ? { expectedTarget: record.target } : {}) }))
  if ('overwrite' in result || !record) return result
  try {
    if (result.target !== record.target) throw new Error('目标已应用，但返回目标与版本登记请求不一致，请核对实际状态')
    await local.recordApplied({ localId: command.localId, version: record.version, target: result.target, nativeId: result.nativeId, ...(result.mcpBindingId ? { mcpBindingId: result.mcpBindingId } : {}), appliedRevision: result.appliedRevision })
    return { ...result, applicationRecord: { status: 'recorded' } }
  } catch (error) {
    return { ...result, applicationRecord: { status: 'failed', message: error instanceof Error ? error.message : String(error) } }
  }
}

export const maxCascadeSteps = 128
function checkedCascadeSteps(raw: unknown): CascadeUnapplyStep[] {
  if (!Array.isArray(raw) || raw.length > maxCascadeSteps) throw new Error('无效级联取消应用列表')
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('无效级联取消应用项')
    const entry = item as Record<string, unknown>
    const allowed = new Set(['target', 'nativeId', 'mcpBindingId', 'expectedPlanKey', 'owner', 'allowUnreachable', 'confirmModified', 'confirmHandover'])
    for (const key of Object.keys(entry)) {
      if (!allowed.has(key)) throw new Error(`级联取消应用项包含不支持字段: ${key}`)
    }
    if (typeof entry.target !== 'string' || !entry.target || typeof entry.nativeId !== 'string' || !entry.nativeId) {
      throw new Error('级联取消应用项缺少有效 target 或 nativeId')
    }
    if (entry.mcpBindingId !== undefined && (typeof entry.mcpBindingId !== 'string' || !entry.mcpBindingId)) throw new Error('无效 MCP 应用标识')
    if (entry.expectedPlanKey !== undefined && (typeof entry.expectedPlanKey !== 'string' || !entry.expectedPlanKey)) {
      throw new Error('无效级联取消应用计划键')
    }
    if (entry.allowUnreachable !== undefined && entry.allowUnreachable !== true) {
      throw new Error('allowUnreachable 必须为 true')
    }
    if (entry.confirmHandover !== undefined && entry.confirmHandover !== true) throw new Error('confirmHandover 必须为 true')
    if (entry.confirmModified !== undefined && entry.confirmModified !== true) {
      throw new Error('confirmModified 必须为 true')
    }
    let owner: CascadeUnapplyStep['owner']
    if (entry.owner !== undefined) {
      if (!entry.owner || typeof entry.owner !== 'object' || Array.isArray(entry.owner)) throw new Error('无效应用目标归属')
      const o = entry.owner as Record<string, unknown>
      if (typeof o.adapterId !== 'string' || !o.adapterId || typeof o.instanceId !== 'string' || !o.instanceId || o.environment !== 'local') {
        throw new Error('无效应用目标归属')
      }
      owner = { adapterId: o.adapterId, instanceId: o.instanceId, environment: 'local' }
    }
    return {
      target: entry.target,
      nativeId: entry.nativeId,
      ...(entry.mcpBindingId !== undefined ? { mcpBindingId: entry.mcpBindingId } : {}),
      ...(entry.expectedPlanKey !== undefined ? { expectedPlanKey: entry.expectedPlanKey } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(entry.allowUnreachable === true ? { allowUnreachable: true } : {}),
      ...(entry.confirmHandover === true ? { confirmHandover: true } : {}),
      ...(entry.confirmModified === true ? { confirmModified: true } : {}),
    }
  })
}

export async function removeLocalResourceCascade(
  command: {
    localId: unknown
    expectedRevision: unknown
    expectedResourceRevision: unknown
    applications: unknown
    accountCleanup: unknown
  },
  deps: {
    hasFixedIdentity: boolean
    independentTargets?: boolean
    unapply(step: CascadeUnapplyStep, currentRevision: string, completed: ReadonlySet<number>): Promise<UnapplyResult>
    remove(expectedRevision: string, expectedResourceRevision: string, accountCleanup: AccountCleanup): Promise<ConfigurationCatalog & { warnings?: string[] }>
  },
): Promise<RemoveCascadeResult> {
  if (typeof command.localId !== 'string' || !command.localId) throw new Error('请选择本地资源')
  if (typeof command.expectedRevision !== 'string' || !command.expectedRevision || typeof command.expectedResourceRevision !== 'string' || !command.expectedResourceRevision) {
    throw new Error('无效资源修订')
  }
  const cleanup = command.accountCleanup as AccountCleanup | undefined
  if (!cleanup || typeof cleanup !== 'object' || Array.isArray(cleanup)
    || (cleanup.mode !== 'current-account' && cleanup.mode !== 'skip')
    || (cleanup.mode === 'skip' && (typeof cleanup.reason !== 'string' || !cleanup.reason))) {
    throw new Error('请选择明确的账号记录清理方式')
  }
  if (cleanup.mode === 'current-account' && !deps.hasFixedIdentity) {
    throw new Error('账号记录清理缺少固定身份')
  }
  const applications = checkedCascadeSteps(command.applications)
  let currentRevision = command.expectedRevision
  const unapplied: CascadeUnappliedEntry[] = []
  const notices: string[] = []
  const completed = new Set<number>()
  const blocked: { step: CascadeUnapplyStep; result: Exclude<UnapplyResult, { status: 'completed' }> }[] = []
  const progress = () => ({
    unapplied,
    ...(blocked.length ? { retained: blocked.map(({ step, result }) => ({ target: step.target, nativeId: step.nativeId, result })) } : {}),
    ...(notices.length ? { warnings: notices } : {}),
  })

  for (let index = 0; index < applications.length; index++) {
    const step = applications[index]!
    const remaining = [...blocked.map(row => row.step), ...applications.slice(index)]
    let result: UnapplyResult
    try {
      result = await deps.unapply(step, currentRevision, completed)
    } catch (error) {
      if (!unapplied.length && !blocked.length) throw error
      return {
        removed: false,
        state: 'partial-failure',
        ...progress(),
        remaining,
        currentRevision,
        stage: 'unapply',
        error: error instanceof Error ? error.message : String(error),
        failed: { target: step.target, nativeId: step.nativeId },
      }
    }
    if (!result || typeof result !== 'object' || typeof result.status !== 'string') {
      const error = '取消应用返回无效结果，状态尚未确认'
      if (!unapplied.length && !blocked.length) throw new Error(error)
      return {
        removed: false,
        state: 'partial-failure',
        ...progress(),
        remaining,
        currentRevision,
        stage: 'unapply',
        error,
        failed: { target: step.target, nativeId: step.nativeId },
      }
    }
    if (result.status === 'completed') {
      if (typeof result.revision !== 'string' || !result.revision || result.binding !== 'removed'
        || result.warnings !== undefined && (!Array.isArray(result.warnings) || !result.warnings.every(item => typeof item === 'string' && item))) {
        const error = '取消应用回执不完整，结果尚未确认'
        if (!unapplied.length && !blocked.length) throw new Error(error)
        return {
          removed: false,
          state: 'partial-failure',
          ...progress(),
          remaining,
          currentRevision,
          stage: 'unapply',
          error,
          failed: { target: step.target, nativeId: step.nativeId },
        }
      }
      if (result.warnings) notices.push(...result.warnings)
      completed.add(index)
      currentRevision = result.revision
      unapplied.push({
        target: step.target,
        nativeId: step.nativeId,
        effects: result.effects,
        ...(result.rescued === true ? { rescued: true } : {}),
      })
      continue
    }
    if (deps.independentTargets && result.binding === 'retained') {
      blocked.push({ step, result })
      continue
    }
    if (result.status === 'plan-changed' || result.status === 'confirmation-required') {
      return {
        removed: false,
        state: 'unapply-blocked',
        ...progress(),
        remaining,
        currentRevision,
        blocked: { target: step.target, nativeId: step.nativeId, result },
      }
    }
    return {
      removed: false,
      state: 'partial-failure',
      ...progress(),
      remaining,
      currentRevision,
      stage: 'unapply',
      error: result.message || '取消应用失败',
      failed: { target: step.target, nativeId: step.nativeId, result },
    }
  }

  if (blocked.length) {
    const remaining = blocked.map(row => row.step)
    const { step, result } = blocked.find(row => row.result.status === 'failed') ?? blocked[0]!
    const failure = { target: step.target, nativeId: step.nativeId, result }
    if (result.status === 'failed') return {
      removed: false, state: 'partial-failure', ...progress(), remaining, currentRevision, stage: 'unapply',
      failed: failure, error: result.message,
    }
    return { removed: false, state: 'unapply-blocked', ...progress(), remaining, currentRevision, blocked: failure }
  }

  try {
    const removed = await deps.remove(currentRevision, command.expectedResourceRevision, cleanup)
    const { warnings, ...catalog } = removed
    if (warnings) notices.push(...warnings)
    return {
      removed: true,
      state: 'removed',
      ...progress(),
      currentRevision: catalog.revision ?? currentRevision,
      catalog,
    }
  } catch (error) {
    if (!unapplied.length && !blocked.length) throw error
    return {
      removed: false,
      state: 'partial-failure',
      ...progress(),
      remaining: [],
      currentRevision,
      stage: 'remove',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
