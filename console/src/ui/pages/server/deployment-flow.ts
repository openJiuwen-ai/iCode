// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentStatus } from '../../../../../operations/applications/deployment/contracts/deployment-history.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../../operations/applications/deployment/contracts/deployment-records.js'

export type StartPolicy = 'independent' | 'manual'
export interface StartAttempt {
  requestId: string
  policy: StartPolicy
  createdBy: string
  catalogRevision: string
  expectedPlanId?: string
}
export interface DeploymentRecord { preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }
export type ReconciledDeployment =
  | { kind: 'accepted'; detailId: string }
  | { kind: 'unresolved' }
  | { kind: 'invalid'; reason: string }

const deploymentIdPattern = /^[a-f0-9]{64}$/
const validInstant = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))

export interface StoredStartAttempt { attempt: StartAttempt; conflict?: string }

export function encodeStartAttempt(attempt: StartAttempt, conflict = ''): string {
  return JSON.stringify({ attempt, ...(conflict ? { conflict } : {}) })
}

export function decodeStartAttempt(raw: string): StoredStartAttempt {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Error('保存的部署恢复信息不是有效 JSON') }
  if (!value || typeof value !== 'object') throw new Error('保存的部署恢复信息无效')
  const stored = value as { attempt?: unknown; conflict?: unknown }
  if (!stored.attempt || typeof stored.attempt !== 'object' || stored.conflict !== undefined && typeof stored.conflict !== 'string') {
    throw new Error('保存的部署恢复信息无效')
  }
  const attempt = stored.attempt as Record<string, unknown>
  if (typeof attempt.requestId !== 'string' || !deploymentIdPattern.test(attempt.requestId)
    || typeof attempt.catalogRevision !== 'string' || !deploymentIdPattern.test(attempt.catalogRevision)
    || typeof attempt.createdBy !== 'string' || !attempt.createdBy.trim()
    || attempt.policy !== 'independent' && attempt.policy !== 'manual'
    || attempt.expectedPlanId !== undefined && (typeof attempt.expectedPlanId !== 'string' || !deploymentIdPattern.test(attempt.expectedPlanId))) {
    throw new Error('保存的部署恢复信息缺少有效的请求身份、创建人、目录或执行方式')
  }
  return {
    attempt: {
      requestId: attempt.requestId, policy: attempt.policy, createdBy: attempt.createdBy, catalogRevision: attempt.catalogRevision,
      ...(typeof attempt.expectedPlanId === 'string' ? { expectedPlanId: attempt.expectedPlanId } : {}),
    },
    ...(stored.conflict ? { conflict: stored.conflict } : {}),
  }
}

export function deploymentDetailId(id: string, record: DeploymentRecord): string {
  return record.execution?.plan.id ?? record.preview?.childPlanId ?? id
}
const errorStatus = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

export function classifyStartError(error: unknown): 'authentication' | 'rejected' | 'conflict' | 'unknown' {
  const status = errorStatus(error)
  if (status === 401) return 'authentication'
  if (status === 409) return 'conflict'
  if (status === 400 || status === 403 || status === 404) return 'rejected'
  return 'unknown'
}

export function validateStartResult(result: StoredDeploymentPreview, attempt: StartAttempt):
  { accepted: true; childPlanId?: string } | { accepted: false; reason: string } {
  if (result.id !== attempt.requestId) return { accepted: false, reason: '服务端返回了不同的部署请求' }
  if (result.createdBy !== attempt.createdBy || result.catalogRevision !== attempt.catalogRevision) {
    return { accepted: false, reason: '服务端返回的部署创建人或目录与本次请求不一致' }
  }
  if (!validInstant(result.authorizedAt)) return { accepted: false, reason: '响应缺少有效授权时间' }
  if (result.switchPolicy !== attempt.policy) return { accepted: false, reason: '响应中的执行方式与本次提交不一致' }
  if (!Array.isArray(result.hostTargets) || !Array.isArray(result.desiredTargets) || !result.selection
    || !Array.isArray(result.selection.targets) || !Array.isArray(result.selection.nodeIds)) {
    return { accepted: false, reason: '授权响应缺少完整的部署选择和目标' }
  }
  if (result.error || result.withdrawnAt || result.supersededBy || result.blockingReasons?.length) {
    return { accepted: false, reason: '授权响应同时包含终止或阻塞状态' }
  }
  if (result.childPlanId && (!deploymentIdPattern.test(result.childPlanId)
    || attempt.expectedPlanId && result.childPlanId !== attempt.expectedPlanId || !attempt.expectedPlanId)) {
    return { accepted: false, reason: '响应包含无效或不属于本次冻结计划的执行任务 ID' }
  }
  return { accepted: true, ...(result.childPlanId ? { childPlanId: result.childPlanId } : {}) }
}

export function startRetryAvailability(attempt: StartAttempt, status: DeploymentStatus, record: DeploymentRecord, currentUserId: string):
  { enabled: true } | { enabled: false; reason: string } {
  const reconciliation = reconcileDeployment(attempt, status, record)
  if (reconciliation.kind === 'invalid') return { enabled: false, reason: reconciliation.reason }
  if (reconciliation.kind === 'accepted') return { enabled: false, reason: '部署请求已经受理' }
  const current = status.preview
  const preview = record.preview
  if (!current || !preview) return { enabled: false, reason: '部署请求关联不一致或已不可见' }
  if (preview.createdBy !== current.createdBy || current.createdBy !== currentUserId) {
    return { enabled: false, reason: '只有部署请求创建人可以重试' }
  }
  if (current.error || current.withdrawnAt || current.supersededBy
    || preview.error || preview.withdrawnAt || preview.supersededBy || preview.blockingReasons?.length) {
    return { enabled: false, reason: '部署请求已终止或存在阻塞原因' }
  }
  if (preview.switchPolicy && preview.switchPolicy !== attempt.policy) return { enabled: false, reason: '原部署执行方式已变化' }
  return { enabled: true }
}

export function reconcileDeployment(attempt: StartAttempt, status: DeploymentStatus, record: DeploymentRecord): ReconciledDeployment {
  const current = status.preview
  const preview = record.preview
  if (!current || !preview || current.id !== attempt.requestId || preview.id !== attempt.requestId
    || current.createdBy !== attempt.createdBy || preview.createdBy !== attempt.createdBy
    || preview.catalogRevision !== attempt.catalogRevision) {
    return { kind: 'invalid', reason: '对账记录与原部署请求的 ID、创建人或目录不一致' }
  }
  const previews = [current, preview]
  if (previews.some(item => item.childPlanId && !deploymentIdPattern.test(item.childPlanId))) {
    return { kind: 'invalid', reason: '对账记录包含无效或非本次冻结计划的执行任务 ID' }
  }
  if (current.childPlanId && preview.childPlanId && current.childPlanId !== preview.childPlanId) {
    return { kind: 'invalid', reason: '两次对账读取的执行任务关联不一致' }
  }
  const executions = [status.execution, record.execution].filter(item => item !== null)
  if (executions.some(item => !deploymentIdPattern.test(item.requestId) || !deploymentIdPattern.test(item.plan.id)
    || item.requestId !== attempt.requestId || item.plan.createdBy !== attempt.createdBy)) {
    return { kind: 'invalid', reason: '对账执行记录不属于原部署请求或冻结计划' }
  }
  if (record.execution && record.execution.plan.catalogRevision !== attempt.catalogRevision) {
    return { kind: 'invalid', reason: '对账执行计划的目录与原部署请求不一致' }
  }
  if (status.execution && record.execution && status.execution.plan.id !== record.execution.plan.id) {
    return { kind: 'invalid', reason: '两次对账读取的执行计划不一致' }
  }
  const childPlanId = current.childPlanId ?? preview.childPlanId
  const executionId = status.execution?.plan.id ?? record.execution?.plan.id
  if (childPlanId && executionId && childPlanId !== executionId) {
    return { kind: 'invalid', reason: '执行任务与预览中的 childPlanId 不一致' }
  }
  const authorizedAt = current.authorizedAt ?? preview.authorizedAt
  if (current.authorizedAt && preview.authorizedAt && current.authorizedAt !== preview.authorizedAt) {
    return { kind: 'invalid', reason: '两次对账读取的授权时间不一致' }
  }
  if (childPlanId && !authorizedAt && !executionId) return { kind: 'invalid', reason: '孤立 childPlanId 不能证明部署已受理' }
  if (authorizedAt && !validInstant(authorizedAt)) return { kind: 'invalid', reason: '对账记录包含无效授权时间' }
  if (executionId || authorizedAt) return { kind: 'accepted', detailId: executionId ?? childPlanId ?? attempt.requestId }
  return { kind: 'unresolved' }
}
