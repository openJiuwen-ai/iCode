// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionController } from '../shell/session.js'

export const committedComponents = [
  { value: 'team-groups-server', label: '群组' },
  { value: 'account-access-server', label: '账号' },
] as const

export type CommittedComponentId = typeof committedComponents[number]['value']

export interface CommittedRecord {
  id: string
  operationId: string
  action: string
  detailAction?: string
  actorId: string
  version: string
  committedAt: string
  groupId?: string
  nodeId?: string
  memberId?: string
  targetUserId?: string
}

export interface CommittedEvidenceRecord {
  traceId: string
  name: string
  status: 'ok' | 'error'
  componentId: string
  version: string
  endedAt: string
  operationId?: string
  error?: { message: string }
}

export interface ObservationStorageState {
  queued: number
  dropped: number
  saveFailures: number
  restoreFailures: number
  evidenceGap?: boolean
  lastReceivedAt?: string | null
  lastSavedAt?: string | null
}

export type CommittedEvidence =
  | { available: true; records: CommittedEvidenceRecord[]; total: number; missing: boolean; truncated: boolean }
  | { available: false; reason: 'storage-unavailable'; records: [] }

export interface CommittedOperationsDetail {
  componentId: CommittedComponentId
  commits: { records: CommittedRecord[]; total: number } | null
  evidence: CommittedEvidence
  observationStorage: ObservationStorageState
  observedAt: string
}

export interface CommittedOperationsApi {
  read(componentId: CommittedComponentId, signal?: AbortSignal): Promise<CommittedOperationsDetail>
}

const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const optionalText = (value: unknown) => value === undefined || isText(value)
const optionalTime = (value: unknown) => value === undefined || value === null || typeof value === 'string'
const commit = (value: unknown): value is CommittedRecord => hasObject(value)
  && isText(value.id) && isText(value.operationId) && isText(value.action) && isText(value.actorId)
  && isText(value.version) && isText(value.committedAt)
  && optionalText(value.detailAction) && optionalText(value.groupId) && optionalText(value.nodeId)
  && optionalText(value.memberId) && optionalText(value.targetUserId)
const evidenceRecord = (value: unknown): value is CommittedEvidenceRecord => hasObject(value)
  && isText(value.traceId) && isText(value.name) && (value.status === 'ok' || value.status === 'error')
  && isText(value.componentId) && isText(value.version) && isText(value.endedAt)
  && optionalText(value.operationId)
  && (value.error === undefined || (hasObject(value.error) && isText(value.error.message)))
const storage = (value: unknown): value is ObservationStorageState => hasObject(value)
  && isCount(value.queued) && isCount(value.dropped) && isCount(value.saveFailures) && isCount(value.restoreFailures)
  && (value.evidenceGap === undefined || typeof value.evidenceGap === 'boolean')
  && optionalTime(value.lastReceivedAt) && optionalTime(value.lastSavedAt)
const evidence = (value: unknown): value is CommittedEvidence => hasObject(value)
  && (value.available === true
    ? isCount(value.total) && typeof value.missing === 'boolean' && typeof value.truncated === 'boolean'
      && Array.isArray(value.records) && value.records.every(evidenceRecord)
    : value.available === false && value.reason === 'storage-unavailable'
      && Array.isArray(value.records) && value.records.length === 0)
const detail = (value: unknown, componentId: CommittedComponentId): value is CommittedOperationsDetail => hasObject(value)
  && value.componentId === componentId && storage(value.observationStorage) && evidence(value.evidence)
  && isText(value.observedAt) && Number.isFinite(Date.parse(value.observedAt))
  && (value.commits === null || (hasObject(value.commits) && isCount(value.commits.total)
    && Array.isArray(value.commits.records) && value.commits.records.every(commit)
    && (value.commits.total as number) >= value.commits.records.length))

export function createCommittedOperationsApi(session: Pick<SessionController, 'request'>): CommittedOperationsApi {
  return {
    async read(componentId, signal) {
      const query = new URLSearchParams({ source: 'committed', componentId }).toString()
      const value = await session.request<unknown>(`/api/agent/operations?${query}`, signal ? { signal } : undefined)
      if (!detail(value, componentId)) throw new Error('invalid committed operations')
      return value
    },
  }
}
