// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { confirmedUpdateResult } from './update-status.js'
import type { BrowserObservation } from '../contracts/browser-observation.js'
import type { PlatformUpdateState } from '../../../../shared/installation-contracts/platform-update-state.js'

export type UpdateRestartStage = 'submitting' | 'restarting' | 'reconnecting' | 'verifying' | 'reloading'

export async function requestUpdateRestart(targetId: string, observation: Pick<BrowserObservation, 'tracedJson'>): Promise<void> {
  const { response, value } = await observation.tracedJson<{ accepted?: boolean; targetId?: string; error?: string }>('ui.updates.restart', '/api/updates/restart', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetId }), signal: AbortSignal.timeout(40_000),
  })
  if (response.status !== 202 || value?.accepted !== true || value.targetId !== targetId) throw new Error(value?.error ?? '重启请求尚未确认，请查看客户端状态。')
}

export async function requestUpdateRetry(targetId: string, observation: Pick<BrowserObservation, 'tracedJson'>): Promise<{ retried: true; targetId?: string; revision?: number }> {
  const { response, value } = await observation.tracedJson<{ retried?: boolean; targetId?: string; revision?: number; error?: string }>('ui.updates.retry', '/api/updates/retry', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetId }), signal: AbortSignal.timeout(40_000),
  })
  if (!response.ok || value?.retried !== true) throw new Error(value?.error ?? `重试更新失败 (${response.status})`)
  return { retried: true, targetId: value.targetId, revision: value.revision }
}

export async function waitForRestartResult(targetId: string, onState: (updates: PlatformUpdateState) => void,
  observation: Pick<BrowserObservation, 'tracedJson'>, onStage?: (stage: UpdateRestartStage) => void): Promise<void> {
  const deadline = Date.now() + 120_000
  let lastError: unknown
  let sawDowntime = false
  let stage: UpdateRestartStage = 'restarting'
  const reportStage = (next: UpdateRestartStage) => {
    if (next === stage) return
    stage = next
    onStage?.(next)
  }
  while (Date.now() < deadline) {
    let updates: PlatformUpdateState | undefined
    let businessReady: boolean | undefined
    let httpStatus: number | undefined
    try {
      const { response, value } = await observation.tracedJson<{ updates?: PlatformUpdateState; businessReady?: boolean; error?: string }>(
        'ui.updates.result', '/api/local-state', { signal: AbortSignal.timeout(3_000) },
      )
      httpStatus = response.status
      if (!response.ok) throw new Error(value?.error ?? `更新状态读取失败 (${response.status})`)
      updates = value?.updates
      businessReady = value?.businessReady
    } catch (error) {
      lastError = error
      sawDowntime = true
      if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) reportStage('verifying')
      else reportStage('reconnecting')
    }
    if (updates) {
      const target = updates.restartTarget
      const execution = updates.execution?.planId === targetId ? updates.execution : undefined
      const matched = target?.id === targetId
      if (target && !matched && !execution) throw new Error('升级目标已变化，请查看当前客户端状态。')
      if (matched || execution) onState(updates)
      if (execution?.status === 'completed' || matched && target.phase === 'applied') {
        if (businessReady === false) {
          reportStage('verifying')
        } else {
          reportStage('reloading')
          return
        }
      }
      if (execution?.status === 'failed' || matched && (target.phase === 'failed' || target.phase === 'prepared' && target.error)) {
        throw new Error((matched ? target.error : undefined) ?? '客户端更新失败，请查看客户端状态。')
      }
      if (sawDowntime) reportStage('verifying')
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('重启结果尚未确认，请重新打开页面查看状态。', { cause: lastError })
}

export async function applyConfirmedUpdate(confirmedPlanId: string, onState: (updates: PlatformUpdateState | undefined) => void, observation: Pick<BrowserObservation, 'tracedJson'>, onAccepted?: () => void, onStage?: (stage: UpdateRestartStage) => void): Promise<{ complete?: boolean; error?: string }> {
  const { tracedJson } = observation
  const { response, value } = await tracedJson<any>('ui.updates.confirm', '/api/updates/apply-ready', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId: confirmedPlanId }), signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(value?.error ?? `更新未受理 (${response.status})`)
  onAccepted?.()
  const deadline = Date.now() + 60_000
  let lastError: unknown
  let sawDowntime = false
  let stage: UpdateRestartStage = 'restarting'
  const reportStage = (next: UpdateRestartStage) => {
    if (next === stage) return
    stage = next
    onStage?.(next)
  }
  while (Date.now() < deadline) {
    let httpStatus: number | undefined
    try {
      const { response: checked, value: current } = await tracedJson<any>('ui.updates.result', '/api/local-state', { signal: AbortSignal.timeout(3000) })
      httpStatus = checked.status
      if (!checked.ok) throw new Error(current?.error ?? `更新状态读取失败 (${checked.status})`)
      const { response: receiptResponse, value: receipt } = await tracedJson<any>('ui.updates.execution', `/api/updates/plans/${confirmedPlanId}`, { signal: AbortSignal.timeout(3000) })
      httpStatus = receiptResponse.status
      if (!receiptResponse.ok) throw new Error(receipt?.error ?? `更新结果读取失败 (${receiptResponse.status})`)
      const result = confirmedUpdateResult(confirmedPlanId, receipt, current.components)
      onState(current.updates)
      if (result.error) return { error: result.error }
      if (result.complete) {
        reportStage('reloading')
        return { complete: true }
      }
      if (sawDowntime) reportStage('verifying')
    } catch (cause) {
      lastError = cause
      sawDowntime = true
      if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) reportStage('verifying')
      else reportStage('reconnecting')
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error('更新结果尚未确认，请重新打开页面查看状态', { cause: lastError })
}
