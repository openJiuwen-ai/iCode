// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkContext, WorkLaunchIntent } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export interface InputRef { sourceId: string; inputId: string; digest: string }
export interface CandidateRef { candidateId: string; revision: number }
export interface ConclusionRef { candidateId: string; version: number }
export interface FormalTaskRef { componentId: string; projectId: string; taskId: string }

export interface SourceRecord {
  sourceId: string; projectId: string; revision: number; label: string
  kind: string; locator: string
  readerSubjects: string[]; createdBy: string; createdAt: string
}

export interface InputRecord {
  ref: InputRef; projectId: string; sourceRevision: number; externalId: string; externalVersion: string
  title: string; text: string; originUrl?: string; recordedBy: string; recordedAt: string
  provenance?: { batchId: string; snapshotDigest: string; messageId: string }
}

export interface DiscussionProgress {
  revision: number; summary: string; questions: string[]; nextSteps: string[]; suggestions: string; responsibility: string; recordedBy: string; recordedAt: string
}

export interface DiscussionRecord {
  discussionId: string; projectId: string; revision: number; inputs: InputRef[]; background: string; expectedOutput: string
  progress?: DiscussionProgress[]; candidate?: CandidateRef; status: 'discussing' | 'concluded'; conclusion?: ConclusionRef; createdBy: string; createdAt: string
}

export interface ConclusionBody { title: string; goal: string; scope: string; acceptance: string[]; openQuestions: string[]; taskType: string }

export interface ConclusionRecord {
  ref: ConclusionRef; projectId: string; discussionId: string; inputs: InputRef[]; body: ConclusionBody; submittedBy: string; submittedAt: string
}

export interface FormationRecord {
  operationId: string; revision: number; candidate: CandidateRef; inputs: InputRef[]; conclusion: ConclusionRef; state: 'reserved' | 'linked'; task?: FormalTaskRef; reservedBy: string
}

export interface LegacyTaskFact {
  taskId: string; category: 'A' | 'B'; candidateId: string; teamId: string; requirementVersion: string
  status: 'awaiting-claim' | 'claimed' | 'executing' | 'awaiting-acceptance' | 'done' | 'cancelled' | 'blocked'; statusVersion: number
  assignee?: string; claimedAt?: string
  issue?: { state: 'external-creating' | 'outcome-unknown' | 'linked'; repository?: string; issueNumber?: number; checkedAt?: string }
  deliveryEvidence?: string[]; acceptance?: { decidedBy: string; outcome: 'done' | 'rework'; decidedAt: string; note?: string }
  handovers?: Array<{ from: string; to: string; note?: string; at: string }>; createdAt: string; updatedAt: string
}

export interface LegacyCandidateFact {
  candidateId: string; batchId: string; source: { channel: string; chatId: string }
  title: string; goal?: string; scope?: string; acceptanceSuggestions?: string[]; evidence: Array<{ batchId: string; messageId: string }>
  openQuestions?: string[]; extractionRevision: string; suggestedCategory?: 'A' | 'B'
  status: 'candidate' | 'pending-clarification' | 'rejected' | 'confirmed'
  confirmation?: { decidedBy: string; category: 'A' | 'B'; decidedAt: string; taskId?: string }; rejection?: { decidedBy: string; decidedAt: string; reason: string }; createdAt: string; updatedAt: string
}

export interface LegacySourceFact {
  sourceKey: string; channel: string; chatId: string; tenantName?: string; teamId: string; timeZone: string
  confirmers: string[]; acceptors: string[]; categoryARepos: string[]; otherAppMessages: 'include' | 'exclude'; disabled?: true
}

export interface LegacyMigrationSnapshot {
  provider: string; task: LegacyTaskFact; candidate: LegacyCandidateFact; source: LegacySourceFact
  batch: { batchId: string; snapshotDigest: string; policyVersion: string; businessDate: string }
  authority: { subject: string; policy: 'legacy-team-member-and-source-confirmer'; checkedAt: string }
}

export interface LegacyMigrationRecord {
  operationId: string; projectId: string; legacyTaskId: string; migrationRevision: number; state: 'reserved' | 'linked'
  snapshotDigest: string; snapshot: LegacyMigrationSnapshot; reservedBy: string; reservedAt: string
  reserveParameterDigest: string; linkParameterDigest?: string; task?: FormalTaskRef
}

export interface IntakeReceipt<T = unknown> { contractVersion: 1; operationId: string; replayed: boolean; result: T }

export interface IntakeContext {
  contractVersion: 1; subject: string; discussion: DiscussionRecord; inputs: InputRecord[]; sources: SourceRecord[]
  guidance: { id: 'teams-collaboration'; componentId: string }; workContext: WorkContext
  callback: { componentId: string; action: 'collaboration.discussion.submit'; discussionId: string; expectedRevision: number }
}

export interface DiscussionWorkBasis {
  contractVersion: 1; projectId: string; discussionId: string; discussionRevision: number
  inputs: InputRef[]; background: string; expectedOutput: string
  guidance: { id: string; componentId: string }; workContext: WorkContext
}

export interface DiscussionWorkAttempt {
  requestId: string; previousRequestId?: string; basisDigest: string; basis: DiscussionWorkBasis
  reservationDigest: string
  state: 'reserved' | 'associated'; createdAt: string; reportedAt?: string
}

export interface DiscussionWorkAssociation {
  associationId: string; projectId: string; discussionId: string; revision: number; createdBy: string
  clientNodeId?: string; originRequestId: string; latestRequestId: string
  provenance: 'client-reported-local-association'; attempts: DiscussionWorkAttempt[]; createdAt: string
}

export type IntakeWorkClientCommand =
  | { action: 'discussion.work.instances'; projectId: string; discussionId: string }
  | { action: 'discussion.work.list'; projectId: string; discussionId: string }
  | { action: 'discussion.work.prepare'; projectId: string; discussionId: string; requestId: string; expectedRevision: number
      owner: WorkLaunchIntent['owner']; directory: WorkLaunchIntent['directory']; configuration: WorkLaunchIntent['configuration'] }
  | { action: 'discussion.work.continue'; projectId: string; discussionId: string; requestId: string; expectedRevision: number; associationId: string; expectedAssociationRevision: number }
  | { action: 'discussion.work.start' | 'discussion.work.get' | 'discussion.work.reconcile' | 'discussion.work.associate'
      projectId: string; discussionId: string; requestId: string; associationId: string }

export interface ExternalIntakeInputGetCommand {
  contractVersion: 1
  projectId: string
  action: 'collaboration.input.get'
  input: InputRef
}
