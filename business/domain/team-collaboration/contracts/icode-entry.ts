// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
export interface ICodeEntryScope { projectId: string; taskId?: string; nodeId?: string }
export interface ICodeEntryCommand {
  action: 'icode.entry.open' | 'icode.entry.check' | 'icode.entry.status'
  waitForUpdate?: true
  scope: ICodeEntryScope
  operationId: string
  mode: 'default' | 'new'
  previewProof?: string
  sourceRequestId?: string
}
export interface ICodeEntryPreviewCommand { action: 'icode.entry.preview'; scope: ICodeEntryScope; part?: 'new' | 'recent'; sourceRequestId?: string }
export interface ICodeRecentSessionsCommand { action: 'icode.entry.recent'; projectId: string }
export interface ICodeRecentSession {
  scope: ICodeEntryScope
  requestId: string
  title: string
  taskTitle?: string
  nodeTitle?: string
  successfulAt?: string
  available: boolean
  reason?: string
}
export interface ICodeEntryOption {
  available: boolean; proof: string; reason?: string; setup?: 'directory' | 'agent'
  sourceRequestId?: string; bindingProof?: string
  owner?: SessionOwner
  cwd?: string; instanceName?: string; roleName?: string; modelName?: string
  session?: { title: string; successfulAt?: string; state: 'open' | 'restorable' | 'unknown' }
}
interface ICodeEntryPreviewBasis {
  projectName: string; taskTitle?: string; taskKey?: string; nodeTitle?: string
  pendingOperation?: ICodeEntryCommand
  manualGuidance?: string
}
export interface ICodeEntryNewPreview extends ICodeEntryPreviewBasis {
  newSession: ICodeEntryOption
  unresolvedOperations?: ICodeEntryCommand[]
}
export interface ICodeEntryRecentPreview extends ICodeEntryPreviewBasis {
  recent: ICodeEntryOption & { exists: boolean }
}
export interface ICodeEntryPreview extends ICodeEntryNewPreview, ICodeEntryRecentPreview {}
export interface ICodeEntryResult {
  status: 'opened' | 'pending' | 'attention' | 'setup'
  message: string
  instanceName?: string
  setup?: 'directory' | 'agent'
  requestId?: string
  sessionId?: string
  recovery?: 'retry' | 'verify' | 'retry-open'
  reason?: 'preview-changed' | 'request-ended'
  disposition?: 'waiting_user' | 'unknown' | 'failed'
  manualRequired?: true
  waitingUser?: true
  context?: 'not-refreshed'
}

export interface ICodeAssociatedSessionsCommand { action: 'icode.entry.sessions'; scope: ICodeEntryScope; offset?: number }
export interface ICodeAssociatedSession { requestId: string; title: string; successfulAt?: string; available: boolean; reason?: string }
export interface ICodeAssociatedSessions { sessions: ICodeAssociatedSession[]; hasMore: boolean; nextOffset?: number }
