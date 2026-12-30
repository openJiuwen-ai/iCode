// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationResult } from '../../../framework/shared/installation-contracts/operation-result.js'
import type { UploadAccess } from '../../../framework/shared/plugin-contracts/object-storage.js'

export type { ConfigDesired, ConfigReport } from '../../../framework/shared/plugin-contracts/configuration-state.js'

export type OperationKind = 'refresh-state' | 'flush-telemetry' | 'update-component' | 'rollback-component' | 'restart-core' | 'diagnose' | 'collect-logs' | 'collect-remote-logs'

export interface Operation {
  id: string
  nodeId: string
  kind: OperationKind
  endpointId?: string
  componentId?: string
  version?: string
  createdAt: string
}

export interface OperationState extends Operation {
  status: 'pending' | OperationResult['status']
  completedAt?: string
  reportedAt?: string
  result?: Record<string, string | number | boolean>
  error?: string
}

export type ClientLogUploadTicket = UploadAccess

export interface ClientLogDownloadUrl {
  operationId: string
  nodeId: string
  endpointId?: string
  downloadUrl: string
  expiresAt: string
  contentType: string
  sizeBytes: number
  sha256: string
  sources?: string
  truncated?: boolean
}

export type { OperationResult } from '../../../framework/shared/installation-contracts/operation-result.js'
