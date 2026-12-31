// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CommittedOperationsDetail, CommittedRecord } from '../../data/committed-operations.js'

export const commitActionLabels: Record<string, string> = {
  register: '注册账号', login: '登录并建立会话', refresh: '刷新会话', logout: '撤销会话',
  'issue-device-claim': '签发设备绑定凭证', create: '创建群组', update: '更新群组', delete: '删除群组',
  'add-member': '直接添加成员', 'remove-member': '移除成员', 'leave-group': '退出群组', 'set-member-role': '调整成员角色',
  'set-capability': '设置能力开关', 'invite-member': '发出邀请', 'accept-invite': '接受邀请', 'decline-invite': '拒绝邀请',
  'request-join': '申请加入', 'approve-join': '批准申请', 'reject-join': '拒绝申请', 'cancel-pending': '撤回待处理',
}

export const commitsIdleText = '读取服务端已保存的业务结果，查看执行人、影响目标和相关证据。'
export const commitsLoadingText = '正在读取已提交结果…'
export const commitsSwitchedText = '业务已切换，请读取该业务的提交记录。'
export const commitsFailureText = (error: string) => `提交记录读取失败：${error}。当前结果未知，请稍后重新读取。`
export const commitsMissingHistoryText = '当前业务存储未记录提交历史，不能据此判断没有执行过操作。'

export type CommitsStatus = 'idle' | 'loading' | 'ready' | 'failed'

export interface CommitsState {
  status: CommitsStatus
  switched: boolean
  detail?: CommittedOperationsDetail
  error?: string
}

export type CommitsAction =
  | { type: 'switch' }
  | { type: 'read' }
  | { type: 'loaded'; detail: CommittedOperationsDetail }
  | { type: 'failed'; error: string }

export const initialCommitsState: CommitsState = { status: 'idle', switched: false }

export function commitsReducer(state: CommitsState, action: CommitsAction): CommitsState {
  switch (action.type) {
    case 'switch': return { status: 'idle', switched: true }
    case 'read': return { status: 'loading', switched: state.switched }
    case 'loaded': return { status: 'ready', switched: state.switched, detail: action.detail }
    case 'failed': return { status: 'failed', switched: state.switched, error: action.error }
  }
}

export interface CommitEvidenceView {
  key: string
  name: string
  status: string
  component: string
  endedAt: string
  traceId: string
  error?: string
}

export interface CommitView {
  key: string
  actionLabel: string
  committedAt: string
  targetLabel: string
  target: string
  targetDevice?: string
  memberId?: string
  actorId: string
  version: string
  operationId: string
  receiptId: string
  evidence: CommitEvidenceView[]
  evidenceNote: string
}

export interface CommitsNotice {
  key: 'evidence-unavailable' | 'storage' | 'startup'
  level: 'error' | 'info'
  text: string
}

export interface CommitsView {
  notices: CommitsNotice[]
  summary?: string
  missingHistory?: string
  commits: CommitView[]
}

const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value
const actionLabel = (record: CommittedRecord) => commitActionLabels[record.detailAction ?? record.action] ?? (record.detailAction ?? record.action)

export function commitsView(detail: CommittedOperationsDetail): CommitsView {
  const storage = detail.observationStorage
  const notices: CommitsNotice[] = []
  if (detail.evidence.available === false) {
    notices.push({ key: 'evidence-unavailable', level: 'error', text: '观测存储不可用，无法读取关联证据。下方业务提交凭证仍有效。' })
  }
  notices.push({
    key: 'storage', level: 'info',
    text: `读取时间 ${formatTime(detail.observedAt)} · 观测积压 ${storage.queued} · 丢弃 ${storage.dropped} · 保存失败 ${storage.saveFailures} · 恢复失败 ${storage.restoreFailures}${storage.evidenceGap ? ' · 采集存在缺口' : ''}`,
  })
  notices.push({
    key: 'startup', level: 'info',
    text: `本次启动全局观测 · 最近接收 ${storage.lastReceivedAt ? formatTime(storage.lastReceivedAt) : '尚未收到'}`
      + ` · 最近保存 ${storage.lastSavedAt ? formatTime(storage.lastSavedAt) : '尚未保存'}；历史记录恢复不代表本次收到上报。`,
  })
  if (detail.commits === null) return { notices, missingHistory: commitsMissingHistoryText, commits: [] }
  const records = detail.evidence.available ? detail.evidence.records : []
  const truncated = detail.evidence.available && detail.evidence.truncated
  const commits = [...detail.commits.records].reverse().map(record => {
    const matched = records.filter(entry => Boolean(entry.operationId) && entry.operationId === record.operationId)
    return {
      key: record.id,
      actionLabel: actionLabel(record),
      committedAt: formatTime(record.committedAt),
      targetLabel: record.groupId ? '影响群组' : '影响账号',
      target: record.groupId ?? record.targetUserId ?? record.actorId,
      ...(record.nodeId ? { targetDevice: record.nodeId } : {}),
      ...(record.memberId ? { memberId: record.memberId } : {}),
      actorId: record.actorId,
      version: record.version,
      operationId: record.operationId,
      receiptId: record.id,
      evidence: matched.map(entry => ({
        key: `${entry.traceId}/${entry.name}`,
        name: entry.name,
        status: entry.status,
        component: `${entry.componentId} @ ${entry.version}`,
        endedAt: formatTime(entry.endedAt),
        traceId: entry.traceId,
        ...(entry.error ? { error: entry.error.message } : {}),
      })),
      evidenceNote: matched.length
        ? `当前窗口内 ${matched.length} 条关联证据${truncated ? '；证据窗口已截断，未展示全部记录' : ''}。观测记录不改变已提交结果。`
        : `当前证据窗口没有匹配记录${truncated ? '（窗口已截断）' : ''}；业务提交已确认，执行过程证据不足。`
          + '请保留操作 ID 并检查采集状态，不要仅因缺少 Trace 重复执行。',
    }
  })
  return {
    notices,
    summary: `最近 ${detail.commits.records.length} 条 / 共 ${detail.commits.total} 条已提交操作。`
      + '这里只展示成功提交的结果；失败尝试和未完成请求需核对操作证据。',
    commits,
  }
}
