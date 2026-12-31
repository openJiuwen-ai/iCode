// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { upgradeRunning, needsInstallationCheck, type ChrysUpgradeOperation } from '../../shared/chrys.js'
import { upgradeOutcome, upgradePreparation } from '../upgrade-messages.js'

type Summary = { title: string; detail: string; tone: 'info' | 'warning' | 'success' | 'danger' }

export function upgradeSummary(op: ChrysUpgradeOperation, syncing: boolean, error?: string): Summary {
  const { result, step, control } = op
  if (syncing) return { title: error ? '版本信息待刷新' : '正在同步版本信息', detail: '', tone: error ? 'warning' : 'info' }
  if (control?.state === 'running') {
    const title = control.kind === 'terminate' ? '正在退出会话' : control.kind === 'cancel' ? '正在取消升级' : '正在检查安装状态'
    return { title, detail: '', tone: 'info' }
  }
  if (needsInstallationCheck(op)) return op.abandonedAt
    ? { ...upgradeOutcome(op), tone: 'warning' }
    : { title: '安装需要处理', detail: '暂时无法确认 iCode 能否正常启动，请先检查安装状态。', tone: 'warning' }
  if (result === 'rolled-back') return { title: '升级未完成，已恢复原版本', detail: '实际版本 ' + (op.actualVersion ?? op.fromVersion ?? '待核对') + '。', tone: 'warning' }
  if (result === 'failed') {
    if (op.installationEffect === 'target-verified') return { title: '目标版本已安装', detail: '后续配置未完成，请查看原因。', tone: 'warning' }
    return { title: '升级失败', detail: upgradeOutcome(op).title, tone: 'danger' }
  }
  if (result === 'cancelled') return { title: '升级已取消', detail: '本次未替换安装，可以重新升级。', tone: 'info' }
  if (result === 'completed') {
    const { title, detail } = upgradeOutcome(op)
    return { title, detail: detail || '实际版本及启动验证通过。', tone: detail ? 'warning' : 'success' }
  }
  const wait = upgradePreparation(op)
  if (wait) return wait.count
    ? { title: '升级等待退出', detail: wait.title + '，' + wait.detail, tone: 'warning' }
    : { title: wait.title, detail: wait.detail, tone: 'info' }
  if (step === 'download') return { title: '下载与校验', detail: '正在下载并校验安装包。', tone: 'info' }
  if (step === 'install' || step === 'remove') return { title: '正在安装', detail: '正在替换安装，完成后核对实际版本和启动。', tone: 'info' }
  if (step === 'verify') return { title: '核对版本与启动', detail: '正在确认实际版本及启动结果。', tone: 'info' }
  if (step === 'restore') return { title: '正在恢复原版本', detail: '本次升级未完成，正在恢复原安装。', tone: 'warning' }
  return { title: '准备升级', detail: '正在准备安装包。', tone: 'info' }
}

export function upgradePresentation(op: ChrysUpgradeOperation, active?: boolean, syncing = false, error?: string, installing = false) {
  const { result } = op
  const progress = result ? undefined : op.step
  const recorded = op.failedStep ?? progress ?? op.issue?.step
  const installed = result === 'completed' || op.installationEffect === 'target-verified' && op.issue?.code === 'command-environment'
  const step = installed ? 4 : recorded === 'wait' ? 1 : recorded === 'verify' ? 3
    : recorded === 'install' || recorded === 'remove' || recorded === 'restore' ? 2 : 0
  const state = !recorded || recorded === 'prepare' || result === 'cancelled' ? 'pending'
    : upgradeRunning(op) && progress !== 'restore' ? 'active' : 'failed'
  const ordinary = syncing || upgradeRunning(op) && progress !== 'wait' && progress !== 'restore'
  const wait = upgradePreparation(op)
  const refreshing = syncing || Boolean(active && op.state === 'finished')
  let view: Summary
  if (ordinary || refreshing || op.control?.state === 'running') view = upgradeSummary(op, refreshing, error)
  else if (wait) view = { title: wait.title, detail: wait.count ? '' : wait.detail, tone: 'info' }
  else {
    const { title, detail, danger } = upgradeOutcome(op)
    view = { title: (installing || op.previousMethod === 'none') && title === '上次升级未完成' ? '上次安装未完成' : title, detail, tone: danger || result === 'failed' && op.installationEffect === 'unchanged' ? 'danger' : result === 'completed' && !detail ? 'success' : result === 'cancelled' ? 'info' : 'warning' }
  }
  return { ...view, ordinary, step, waitingForSessions: Boolean(wait && wait.count), steps: upgradeSteps(step, state) }
}

export function upgradeSteps(step: number, state: 'active' | 'failed' | 'pending' = 'pending') {
  return ['下载与校验', '等待退出', '安装', '核对版本与启动'].map((label, i) => ({
    label, state: i < step ? 'completed' as const : i === step ? state : 'pending' as const,
  }))
}
