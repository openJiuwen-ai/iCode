// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientUpdateResult } from '../../../../../operations/applications/deployment/contracts/client-update.js'

type Device = ClientUpdateResult['devices'][number]

export const clientUpdateDeviceLabels: Record<Device['status'], string> = {
  preview: '待推送', pending: '等待下载', preparing: '下载校验中', prepared: '已推送 · 待重启', applying: '重启生效中',
  applied: '已生效', 'rolled-back': '已回退到原版本', failed: '失败', cancelled: '已取消',
  superseded: '已被新目标替换', 'already-target': '已是目标版本', rejected: '不可推送',
}

export const clientUpdateOutcomeLabels: Record<ClientUpdateResult['outcome'], string> = {
  preview: '待授权', pending: '等待下载', prepared: '推送已完成', partial: '部分完成，需核对', failed: '推送失败', superseded: '目标已被新推送替换',
}

export const formatTime = (value: string | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '—'

export function staleReportText(report: NonNullable<Device['staleReport']>): string {
  const detail = [clientUpdateDeviceLabels[report.phase], report.error, formatTime(report.receivedAt)].filter(Boolean).join(' · ')
  return `已被新目标替换后的迟到报告：${detail}`
}

export interface ClientUpdateSummary {
  devices: number
  waiting: number
  awaitingRestart: number
  applying: number
  applied: number
  alreadyTarget: number
  superseded: number
  failed: number
}

export function clientUpdateSummary(update: Pick<ClientUpdateResult, 'devices'>): ClientUpdateSummary {
  const failed = new Set(update.devices.filter(device => device.status !== 'superseded'
    && (['failed', 'rolled-back', 'cancelled', 'rejected'].includes(device.status) || Boolean(device.error))))
  const count = (status: Device['status']) => update.devices.filter(device => device.status === status && !failed.has(device)).length
  return {
    devices: update.devices.length,
    waiting: count('preview') + count('pending') + count('preparing'),
    awaitingRestart: count('prepared'),
    applying: count('applying'),
    applied: count('applied'),
    alreadyTarget: count('already-target'),
    superseded: count('superseded'),
    failed: failed.size,
  }
}

export function clientUpdateProgress(update: Pick<ClientUpdateResult, 'devices'>): string {
  const summary = clientUpdateSummary(update)
  const parts = [`共 ${summary.devices} 台`]
  if (summary.waiting) parts.push(`待处理 ${summary.waiting} 台`)
  if (summary.awaitingRestart) parts.push(`已推送待重启 ${summary.awaitingRestart} 台`)
  if (summary.applying) parts.push(`重启生效中 ${summary.applying} 台`)
  if (summary.applied) parts.push(`已生效 ${summary.applied} 台`)
  if (summary.alreadyTarget) parts.push(`已是目标版本 ${summary.alreadyTarget} 台`)
  if (summary.superseded) parts.push(`已被新目标替换 ${summary.superseded} 台`)
  if (summary.failed) parts.push(`失败、回退、取消或不可推送 ${summary.failed} 台`)
  return `推送进度：${parts.join('，')}。`
}
