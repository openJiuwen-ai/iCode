// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'
export interface WorkHistoryEntry {
  kind: 'work' | 'context'
  requestId: string
  projectId: string
  taskId?: string
  nodeId?: string
  associationId?: string
  workId?: string
  successfulAt?: string
  ready: boolean
  owner: SessionOwner
  native?: { sessionId: string; cwd: string }
}
