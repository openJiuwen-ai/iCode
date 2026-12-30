// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientLogDownloadUrl, OperationKind, OperationState } from '../../../../operations/applications/contracts/operations.js'
import type { SessionController } from '../shell/session.js'

export interface OperationBatch {
  id: string
  createdAt: string
  kind: OperationKind
  accepted: Array<{ nodeId: string; operationId: string }>
  rejected: Array<{ nodeId: string; reason: string }>
}

export interface CreateOperationBatch {
  requestId: string
  selection: { nodeIds: string[] } | { groupId: string }
  kind: OperationKind
}

export interface OperationsApi {
  list(signal?: AbortSignal): Promise<OperationState[]>
  batches(signal?: AbortSignal): Promise<OperationBatch[]>
  create(input: CreateOperationBatch, signal?: AbortSignal): Promise<OperationBatch>
  logDownloadUrl(operationId: string, signal?: AbortSignal): Promise<ClientLogDownloadUrl>
}

export const operationKinds: OperationKind[] = ['diagnose', 'collect-logs', 'refresh-state', 'flush-telemetry', 'restart-core']
const readableOperationKinds: readonly OperationKind[] = [...operationKinds, 'collect-remote-logs']
const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const validOperation = (value: unknown): value is OperationState => hasObject(value)
  && isText(value.id) && isText(value.nodeId) && isText(value.createdAt) && readableOperationKinds.includes(value.kind as OperationKind)
  && (value.endpointId === undefined || isText(value.endpointId))
  && ['pending', 'succeeded', 'failed', 'indeterminate'].includes(String(value.status))
const validBatch = (value: unknown): value is OperationBatch => hasObject(value)
  && isText(value.id) && isText(value.createdAt) && operationKinds.includes(value.kind as OperationKind)
  && Array.isArray(value.accepted) && value.accepted.every(item => hasObject(item) && isText(item.nodeId) && isText(item.operationId))
  && Array.isArray(value.rejected) && value.rejected.every(item => hasObject(item) && isText(item.nodeId) && isText(item.reason))

export const newOperationRequestId = () => crypto.randomUUID()

export function createOperationsApi(session: Pick<SessionController, 'request'>): OperationsApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  const write = <T>(path: string, body: unknown, signal?: AbortSignal) => session.request<T>(path, {
    method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}),
  })
  return {
    async list(signal) {
      const value = await read<unknown>('/api/operations', signal)
      if (!Array.isArray(value) || !value.every(validOperation)) throw new Error('invalid operations')
      return value
    },
    async batches(signal) {
      const value = await read<unknown>('/api/operation-batches', signal)
      if (!Array.isArray(value) || !value.every(validBatch)) throw new Error('invalid operation batches')
      return value
    },
    async create(input, signal) {
      const value = await write<unknown>('/api/operation-batches', input, signal)
      if (!validBatch(value)) throw new Error('invalid operation batch')
      return value
    },
    async logDownloadUrl(operationId, signal) {
      const value = await write<unknown>(`/api/operations/${encodeURIComponent(operationId)}/log-download-url`, {}, signal)
      if (!hasObject(value) || !isText(value.downloadUrl) || !isText(value.expiresAt) || !isText(value.operationId) || !isText(value.nodeId) || !isText(value.sha256) || typeof value.sizeBytes !== 'number') {
        throw new Error('invalid client log download url')
      }
      return value as unknown as ClientLogDownloadUrl
    },
  }
}
