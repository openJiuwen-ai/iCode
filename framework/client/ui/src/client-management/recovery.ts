// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserObservation } from '../contracts/browser-observation.js'
import type { PlatformState } from '../../../updates/contracts/recovery-view.js'

export async function restartCoreRecovery(observation: Pick<BrowserObservation, 'tracedJson'>): Promise<{ forced?: boolean }> {
  const { response, value } = await observation.tracedJson<any>('ui.recovery.restart', '/api/recovery/restart-core', { method: 'POST', signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(value?.error ?? `重启失败 (${response.status})`)
  return value
}

export interface CoreRecoveryObservation {
  platform: PlatformState
  availability: 'available' | 'unavailable' | 'unknown'
  confirmed: boolean
  error: string
}

export class RecoveryReadError extends Error {
  constructor(message: string, readonly terminal: boolean) { super(message) }
}

const DAEMON_STATE_TIMEOUT_MS = 5_000

export async function readCoreRecovery(
  observation: Pick<BrowserObservation, 'tracedJson'>,
  signal?: AbortSignal,
  options?: { quietWhenOk?: boolean },
): Promise<CoreRecoveryObservation> {
  const { response, value } = await observation.tracedJson<any>('ui.refresh.daemon', '/api/daemon-state', {
    cache: 'no-store',
    headers: { accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(DAEMON_STATE_TIMEOUT_MS)]) : AbortSignal.timeout(DAEMON_STATE_TIMEOUT_MS),
    ...(options?.quietWhenOk ? { quietWhenOk: true } : {}),
  })
  if (!response.ok) throw new RecoveryReadError(value?.error ?? `救援服务请求失败 (${response.status})`, response.status === 401 || response.status === 403)
  if (!value?.platform || typeof value.platform.currentVersion !== 'string') throw new RecoveryReadError('救援状态格式错误', true)
  const liveness = value.liveness?.state
  if (value.liveness !== undefined && (!value.liveness || !['running', 'degraded', 'unresponsive', 'stopped'].includes(liveness))
    || value.status !== undefined && !['running', 'stopped'].includes(value.status)
    || value.liveness?.error !== undefined && typeof value.liveness.error !== 'string'
    || value.coreStartup?.error !== undefined && typeof value.coreStartup.error !== 'string') throw new RecoveryReadError('Core 活性状态格式错误', true)
  const available = liveness === 'running' && value.status === 'running'
  const unavailable = !available && (liveness === 'unresponsive' || liveness === 'stopped' || value.coreStartup?.stage === 'failed')
  return { platform: value.platform,
    availability: unavailable ? 'unavailable' : available ? 'available' : 'unknown',
    confirmed: liveness === 'unresponsive' || value.coreStartup?.stage === 'failed' || value.restart?.exhausted === true,
    error: unavailable ? value.liveness?.error || value.coreStartup?.error || (liveness === 'unresponsive' ? 'Core 未响应守护进程的活性检查。' : 'Core 尚未运行或尚未就绪。') : '',
  }
}
