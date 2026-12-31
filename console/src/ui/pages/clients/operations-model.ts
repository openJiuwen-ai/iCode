// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationKind, OperationState } from '../../../../../operations/applications/contracts/operations.js'
import type { OperationBatch } from '../../data/operations.js'

export type OperationRowStatus = 'accepted' | 'pending' | 'succeeded' | 'failed' | 'indeterminate' | 'rejected'
export interface OperationRow {
  nodeId: string
  operationId?: string
  status: OperationRowStatus
  reason?: string
  completedAt?: string
  error?: string
  result?: Record<string, string | number | boolean>
}
export interface OperationCounts {
  accepted: number
  pending: number
  succeeded: number
  failed: number
  indeterminate: number
  rejected: number
}

export const operationKindLabels: Record<OperationKind, string> = {
  diagnose: '诊断', 'collect-logs': '拉取本地日志', 'collect-remote-logs': '拉取无头设备日志', 'refresh-state': '刷新状态', 'flush-telemetry': '刷新 Telemetry', 'restart-core': '重启 Core',
  'update-component': '更新组件', 'rollback-component': '回退组件',
}
export const operationStatusLabels: Record<OperationRowStatus, string> = {
  accepted: '已受理', pending: '等待节点回执', succeeded: '成功', failed: '失败', indeterminate: '结果未知', rejected: '未接受',
}

function indexOperations(operations: OperationState[]): ReadonlyMap<string, OperationState> {
  const byId = new Map<string, OperationState>()
  for (const operation of operations) byId.set(operation.id, operation)
  return byId
}

export function batchRows(batch: OperationBatch, operations: OperationState[]): OperationRow[] {
  return indexedBatchRows(batch, indexOperations(operations))
}

function indexedBatchRows(batch: OperationBatch, byId: ReadonlyMap<string, OperationState>): OperationRow[] {
  const accepted = batch.accepted.map(entry => {
    const operation = byId.get(entry.operationId)
    return { nodeId: entry.nodeId, operationId: entry.operationId, status: (operation?.status ?? 'accepted') as OperationRowStatus,
      ...(operation?.completedAt ? { completedAt: operation.completedAt } : {}), ...(operation?.error ? { error: operation.error } : {}),
      ...(operation?.result ? { result: operation.result } : {}) }
  })
  return [...accepted, ...batch.rejected.map(entry => ({ nodeId: entry.nodeId, status: 'rejected' as const, reason: entry.reason }))]
}

export function operationCounts(rows: OperationRow[]): OperationCounts {
  const counts: OperationCounts = { accepted: 0, pending: 0, succeeded: 0, failed: 0, indeterminate: 0, rejected: 0 }
  for (const row of rows) counts[row.status]++
  return counts
}

export interface OperationHistoryEntry {
  batch: OperationBatch
  rows: OperationRow[]
  counts: OperationCounts
}

export function operationHistory(batches: OperationBatch[], operations: OperationState[]): OperationHistoryEntry[] {
  if (!batches.length) return []
  const byId = indexOperations(operations)
  return [...batches].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(batch => {
      const rows = indexedBatchRows(batch, byId)
      return { batch, rows, counts: operationCounts(rows) }
    })
}

export function operationCountsText(counts: OperationCounts): string {
  const accepted = counts.accepted + counts.pending + counts.succeeded + counts.failed + counts.indeterminate
  const waiting = counts.accepted + counts.pending
  const parts = [`受理 ${accepted}`]
  if (waiting) parts.push(`待处理 ${waiting}`)
  if (counts.succeeded) parts.push(`成功 ${counts.succeeded}`)
  if (counts.failed) parts.push(`失败 ${counts.failed}`)
  if (counts.indeterminate) parts.push(`结果未知 ${counts.indeterminate}`)
  if (counts.rejected) parts.push(`未接受 ${counts.rejected}`)
  return parts.join(' · ')
}

export function operationProgress(entries: ReadonlyArray<Pick<OperationHistoryEntry, 'counts'>>): string {
  const total = entries.reduce<OperationCounts>((sum, entry) => ({
    accepted: sum.accepted + entry.counts.accepted,
    pending: sum.pending + entry.counts.pending,
    succeeded: sum.succeeded + entry.counts.succeeded,
    failed: sum.failed + entry.counts.failed,
    indeterminate: sum.indeterminate + entry.counts.indeterminate,
    rejected: sum.rejected + entry.counts.rejected,
  }), { accepted: 0, pending: 0, succeeded: 0, failed: 0, indeterminate: 0, rejected: 0 })
  const accepted = total.accepted + total.pending + total.succeeded + total.failed + total.indeterminate
  const waiting = total.accepted + total.pending
  if (!accepted && !total.rejected) return '操作进度（全部批次）：暂无操作。'
  const parts = [`受理 ${accepted} 个`]
  if (waiting) parts.push(`待处理 ${waiting} 个`)
  if (total.succeeded) parts.push(`成功 ${total.succeeded} 个`)
  if (total.failed) parts.push(`失败 ${total.failed} 个`)
  if (total.indeterminate) parts.push(`结果未知 ${total.indeterminate} 个`)
  if (total.rejected) parts.push(`未接受 ${total.rejected} 个`)
  return `操作进度（全部批次）：${parts.join('，')}。`
}

export function diagnosticFields(result: Record<string, string | number | boolean> | undefined) {
  if (!result) return []
  return Object.entries(result).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => ({ key, value }))
}
