// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedSnapshotRef, SessionSourceIdentity } from '@icode-teams/internal-session-ui/session-sharing'

export interface SessionScope { projectId: string; taskId: string; nodeId?: string; linkId: string }

export interface TaskSessionLink {
  projectSessionId: string
  scope: SessionScope
  roundId: string | null
  sessionOwnerId: string
  nativeIdentity: SessionSourceIdentity
  title: string
  createdAt: string
  latestReady: { snapshotRef: SharedSnapshotRef; syncedAt: string | null } | null
  latestSnapshot: SharedSnapshotRef | null
  hasTextIndex?: boolean
  canContinue?: boolean
}
export interface TaskSessionPage { sessions: TaskSessionLink[]; nextCursor: string | null }
export type TaskSessionScope = Omit<SessionScope, 'linkId'>
