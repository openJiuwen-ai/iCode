// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { PlatformUpdateExecution, PlatformUpdateState } from '../../../../shared/installation-contracts/platform-update-state.js'

export function confirmedUpdateResult(planId: string, execution: PlatformUpdateExecution | undefined,
  components: readonly Pick<ComponentState, 'id' | 'version' | 'health'>[] | undefined): { complete: boolean; error?: string } {
  if (!execution || !components) return { complete: false }
  if (execution.planId !== planId) return { complete: false, error: '更新结果与确认计划不符。' }
  if (execution.status === 'failed') return { complete: false, error: execution.items.filter(item => item.phase === 'failed')
    .map(item => item.error ?? `${item.componentId} 更新失败`).join('；') || '更新失败' }
  return { complete: execution.status === 'completed' && execution.items.length > 0
    && execution.items.every(item => item.phase === 'completed' && components.some(component => component.id === item.componentId && component.health === 'healthy')) }
}

export function savedUpdateErrors(updates: PlatformUpdateState | undefined): string {
  return updates?.items.filter(item => item.phase === 'failed' || item.phase === 'applying' && item.error)
    .map(item => `${item.componentId} ${item.version}：${item.error ?? '更新失败'}`).join('；') ?? ''
}

export function resumableUpdatePlan(updates: PlatformUpdateState | undefined): string | undefined {
  const execution = updates?.execution
  if (execution?.status !== 'applying') return undefined
  const core = execution.items.find(item => item.componentId === 'client-core')
  const daemon = execution.items.find(item => item.componentId === 'client-daemon')
  return core?.phase === 'applying' && core.error && (daemon?.phase !== 'applying' || daemon.error) ? execution.planId : undefined
}
