// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  DerivedSessionIdentity,
  PersonalSessionEntry,
  PersonalSessionForkInput,
  PersonalSessionForkReceipt,
  PersonalSessionInspectResult,
  PersonalSessionPresenceResult,
  PersonalSessionResumeResult,
  PersonalSessionScope,
  ProjectSessionContext,
  ProjectSessionEntry,
  ProjectSessionForkInput,
  ProjectSessionForkReceipt,
  ProjectSessionPage,
  ProjectSessionReference,
  ProjectSessionReferences,
  ProjectSessionScope,
  ProjectSessionTaskLinkRef,
  ProjectSessionTaskMeta,
  ProjectSessionTextPage,
  ProjectSessionTextTurn,
  ProjectSessionTextUpdate,
  SessionLineageChild,
  SessionLineageParent,
  SessionSourceIdentity,
  SessionStorageContext,
  SessionStorageScope,
  SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'

export type {
  DerivedSessionIdentity,
  PersonalSessionEntry,
  PersonalSessionForkInput,
  PersonalSessionForkReceipt,
  PersonalSessionInspectResult,
  PersonalSessionPresenceResult,
  PersonalSessionResumeResult,
  PersonalSessionScope,
  ProjectSessionContext,
  ProjectSessionEntry,
  ProjectSessionForkInput,
  ProjectSessionForkReceipt,
  ProjectSessionPage,
  ProjectSessionReference,
  ProjectSessionReferences,
  ProjectSessionScope,
  ProjectSessionTaskLinkRef,
  ProjectSessionTaskMeta,
  ProjectSessionTextPage,
  ProjectSessionTextTurn,
  ProjectSessionTextUpdate,
  SessionLineageChild,
  SessionLineageParent,
  SessionSourceIdentity,
  SessionStorageContext,
  SessionStorageScope,
  SharedSnapshotRef,
}

export const SESSION_MANAGEMENT_COMPONENT_ID = 'session-management'
export const SESSION_MANAGEMENT_SERVER_COMPONENT_ID = 'session-management-server'

export const SESSION_MANAGEMENT_SERVER_ACTIONS = [
  'shared-session.index.upsert',
  'shared-session.derivation.record',
  'shared-session.lineage.children.get',
  'shared-session.lineage.origin.get',
  'shared-session.snapshot.get',
  'shared-session.transfer.authorize',
  'shared-session.binding.get',
  'shared-session.operation.get',
  'project-session.list',
  'project-session.query',
  'project-session.get',
  'project-session.text.read',
  'project-session.domain.set',
  'project-session.domain.stats',
  'project-session.versions.list',
  'project-session.children.get',
  'project-session.claim',
  'project-session.revoke',
  'project-session.snapshot.grant',
  'project-session.references.get',
  'project-session.references.for-task',
  'project-session.reference.add',
  'project-session.reference.remove',
  'project-session.reference.update-task-meta',
  'project-session.pending-task-link.register',
  'project-session.task-links.batch',
  'personal-session.derivations',
  'personal-session.get',
  'personal-session.text.read',
] as const

export type SessionManagementServerAction = typeof SESSION_MANAGEMENT_SERVER_ACTIONS[number]

export interface SharedSessionTransferGrant {
  grantId: string
  snapshotId: string
  streamId: string
  expiresAt: string
}

export interface SharedSessionSnapshotGetResult {
  snapshotRef: SharedSnapshotRef
  contributorId?: string
  transferGrant: {
    grantId: string
    expiresAt: string
  }
}

export interface SharedSessionTransferAuthorizeInput extends SessionStorageContext {
  action: 'shared-session.transfer.authorize'
  snapshotId: string
}

export interface ProjectSessionSnapshotGrantInput {
  action: 'project-session.snapshot.grant'
  streamId: string
  snapshotId: string
  captureKey?: string
  explicitProjectId?: string
}

export interface ProjectSessionSnapshotGrantResult {
  granted: boolean
  streamId: string
  snapshotId: string
  bindingId?: string
  sourceRevision?: number
}

export interface SharedSessionDerivationRecordInput extends SessionStorageContext {
  action: 'shared-session.derivation.record'
  operationId: string
  child: DerivedSessionIdentity
  requestId?: string | null
  origin?: 'import' | 'stream-register'
  parentSnapshotId?: string
  parentTextVersion?: string
}
