// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const RELEASE_CONTRACT_VERSION = 1 as const
export interface ReleaseGuidanceRef { id: 'teams-collaboration'; componentId: string }
export interface ReleaseGuidance extends ReleaseGuidanceRef {
  delivery: 'business-guidance'; componentId: string; controlTool: ReleaseControlTool
  nativeSkill: { discovery: 'unverified'; reading: 'unverified'; adoption: 'unverified' }
}
export interface TaskRevisionRef { taskId: string; revision: number }
export interface TaskReleaseSummary extends TaskRevisionRef {
  projectId: string; title: string; status: string; ownerId: string
  resultIds: string[]
  confirmedResultIds?: string[]
}
export interface ReleaseFeature {
  featureId: string; title: string; impact: string; ownerId: string; participantIds?: string[]; tasks: TaskRevisionRef[]
}
export interface VersionPlan {
  label: string; goal: string; targetAt: string | null; ownerId: string; participantIds?: string[]
  readiness: 'draft' | 'ready'; preparation: string; features: ReleaseFeature[]
}
export interface ExternalReleaseRef {
  provider: 'control' | 'engineering'; recordId: string; url: string
  environment: string; releasedAt: string; components: Array<{ componentId: string; version: string }>
}
export interface MissionDeliveryPin { missionId: string; taskRevision: number; submissionIds: string[]; acceptance: 'confirmed' | 'not-confirmed'; evidence: 'fixed-delivery-revision' }
export interface PublishedRelease {
  missions?: MissionDeliveryPin[]
  missionPinning?: 'fixed' | 'unavailable'

  releaseId: string; planRevision: number; plan: VersionPlan; fact: ExternalReleaseRef
  recordedBy: string; recordedAt: string; verification: 'actor-reported-reference'
}
export interface UpgradeMapping { componentId: string; version: string; nodeIds: string[] }
export interface UpgradeCounts { matched: number; different: number; unknown: number; missing: number; total: number }
export interface ControlObservation {
  observationId: string; releaseId: string; featureIds: string[]; metric: 'component-version-snapshot'; mapping: UpgradeMapping
  source: { kind: 'control-cli'; context: string; environment: string; cliVersion: string; catalogRevision: string; serverFingerprint: string | null; command: 'clients list'; digest: string | null }
  startedAt: string; collectedAt: string; window: { from: string; to: string }
  state: 'available' | 'no-data' | 'failed' | 'unsupported'
  completeness: 'selected-clients-snapshot' | 'partial' | 'none'
  counts: UpgradeCounts | null; diagnostic: string | null
}
export interface FeatureEvidenceRef { evidenceId: string; version: number }
export interface ManualFeatureEvidence {
  evidenceId: string; version: 1; releaseId: string; featureId: string; kind: 'manual-verification'
  dimension: 'behavior' | 'usage'; statement: string; performedAt: string
  target: { description: string; componentId: string; version: string }
  references: Array<{ provider: string; id: string; revision: string; url: string }>
  recordedBy: string; recordedAt: string
}
export interface FeatureConfirmation {
  confirmationId: string; releaseId: string; featureId: string; observationId: string | null
  dimension: 'upgrade' | 'behavior' | 'usage'; evidenceRefs: FeatureEvidenceRef[]
  conclusion: 'confirmed' | 'needs-follow-up' | 'inconclusive'; note: string
  ownerId: string; at: string
}
export interface ReleaseIssue {
  issueId: string; releaseId: string; featureId: string; observationId: string | null; evidenceRefs: FeatureEvidenceRef[]
  source: { provider: string; id: string; url: string }; note: string
  followUp: TaskRevisionRef | null; recordedBy: string; at: string
}
export interface ReleaseVersion {
  contractVersion: 1; projectId: string; versionId: string; revision: number; plan: VersionPlan
  releases: PublishedRelease[]; observations: Array<ControlObservation & { recordedBy: string; recordedAt: string; verification: 'actor-submitted-cli-observation' }>
  evidence: ManualFeatureEvidence[]; confirmations: FeatureConfirmation[]; issues: ReleaseIssue[]
  createdAt: string; updatedAt: string; createdBy: string
}
interface Location { projectId: string; versionId: string }
interface Mutation extends Location { operationId: string; expectedRevision: number }
export type ReleaseVersionCommand =
  | ({ action: 'release.list'; query?: string; offset?: number; limit?: number } & Pick<Location, 'projectId'>)
  | ({ action: 'release.get' } & Location)
  | ({ action: 'release.context'; featureId?: string; releaseId?: string; expectedVersionRevision?: number; guidance?: ReleaseGuidanceRef } & Location)
  | ({ action: 'release.control-tool'; expectedVersionRevision: number; releaseId: string; featureId: string; observationId: string; context: string; componentId: string; componentVersion: string; nodeIds: string[]; window: { from: string; to: string } } & Location)
  | ({ action: 'release.task-versions'; taskId: string; offset?: number; limit?: number } & Pick<Location, 'projectId'>)
  | ({ action: 'release.history'; offset?: number; limit?: number } & Location)
  | ({ action: 'release.create'; plan: VersionPlan } & Mutation)
  | ({ action: 'release.plan'; plan: VersionPlan } & Mutation)
  | ({ action: 'release.record'; releaseId: string; fact: ExternalReleaseRef } & Mutation)
  | ({ action: 'release.observe'; observation: ControlObservation } & Mutation)
  | ({ action: 'release.evidence'; evidence: Omit<ManualFeatureEvidence, 'version' | 'recordedBy' | 'recordedAt'> } & Mutation)
  | ({ action: 'release.confirm'; confirmation: Omit<FeatureConfirmation, 'ownerId' | 'at'> } & Mutation)
  | ({ action: 'release.issue'; issue: Omit<ReleaseIssue, 'recordedBy' | 'at'> } & Mutation)
export interface ReleaseView {
  contractVersion: 1; version: ReleaseVersion; taskSummaries: TaskReleaseSummary[]
  featureTracking: Array<{ releaseId: string; featureId: string; upgradeObservationIds: string[]; manualEvidenceRefs: FeatureEvidenceRef[]; featureUsageMetric: { state: 'unsupported'; reason: string } }>
  staleTasks: Array<{ taskId: string; adoptedRevision: number; currentRevision: number; scope: string }>
}
export const RELEASE_ACTIONS = ['release.list', 'release.get', 'release.context', 'release.task-versions', 'release.history', 'release.create', 'release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue', 'release.association.record', 'release.association.get', 'release.association.list', 'release.association.reconcile', 'release.control-tool'] as const
export interface ReleaseWorkMaterial {
  contractVersion: 1; projectId: string; versionId: string; revision: number
  featureId?: string; releaseId?: string; summary: string; guidance: ReleaseGuidanceRef
  contextAction: { action: 'release.context'; projectId: string; versionId: string; featureId?: string; releaseId?: string; expectedVersionRevision: number; guidance: ReleaseGuidanceRef }
  returnActions: ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue']
}

export type ReleaseJobKind = 'plan-version' | 'prepare-release' | 'track-release' | 'verify-feature'
export interface ReleaseAssociationTarget {
  jobKind: ReleaseJobKind
  releaseId?: string; featureId?: string
}
export interface ReleaseAssociationReceipt {
  receiptSubject: string
  requestId: string; requestDigest: string; materialsDigest: string
  localReference: { requestId: string; clientNodeId?: string }
  mode: { kind: 'new' } | { kind: 'continue'; associationId: string; receiptId: string }
  context: { versionRevision: number; guidance: ReleaseGuidanceRef; sha256: string }
  launch: 'not-started' | 'unknown' | 'confirmed' | 'failed'
}
export interface ReleaseSessionAttempt extends ReleaseAssociationReceipt {
  createdAt: string; evidence: 'client-reported'
  snapshot: { version: ReleaseVersion }
}
export interface ReleaseSessionReport {
  reportId: string; requestId: string; requestDigest: string; materialsDigest: string
  launch: ReleaseAssociationReceipt['launch']; createdAt: string; evidence: 'client-reported'
}
export interface ReleaseSessionAssociation {
  contractVersion: 1; projectId: string; versionId: string; associationId: string; revision: number
  actorId: string; clientNodeId?: string; purpose: 'release-tracking'; target: ReleaseAssociationTarget
  attempts: ReleaseSessionAttempt[]; reports: ReleaseSessionReport[]; createdAt: string; updatedAt: string
  verification: { nativeSession: 'unverified'; release: 'unverified'; featureUsage: 'unverified' }
}
interface AssociationLocation extends Location { associationId: string }
export type ReleaseAssociationCommand =
  | ({ action: 'release.association.record'; target: ReleaseAssociationTarget; receipt: ReleaseAssociationReceipt } & AssociationLocation & Mutation)
  | ({ action: 'release.association.get' } & AssociationLocation)
  | ({ action: 'release.association.list'; offset?: number; limit?: number } & Location)
  | ({ action: 'release.association.reconcile'; report: Omit<ReleaseSessionReport, 'createdAt' | 'evidence'> } & AssociationLocation & Mutation)
export type ReleaseCommand = ReleaseVersionCommand | ReleaseAssociationCommand
export function releaseAssociationObjects(versionId: string, target: ReleaseAssociationTarget): Array<{ type: string; id: string }> {
  return [{ type: 'version', id: versionId }, ...(target.featureId ? [{ type: 'feature', id: target.featureId }] : []), ...(target.releaseId ? [{ type: 'release', id: target.releaseId }] : [])]
}

export interface ReleaseContextView extends ReleaseView {
  principal: { subject: string }; guidance: ReleaseGuidance; workMaterial: ReleaseWorkMaterial
  purpose: 'release-tracking'; selection: { versionId: string; revision: number; releaseId: string | null; feature: ReleaseFeature | null }
  guidanceDelivery: 'business-guidance'; nativeSkill: ReleaseGuidance['nativeSkill']
}
export interface ReleaseAssociationResponse extends ReleaseSessionAssociation { principal: { subject: string } }
export interface ReleaseAssociationPage {
  contractVersion: 1; principal: { subject: string }; total: number; offset: number; limit: number
  associations: Array<{ associationId: string; revision: number; target: ReleaseAssociationTarget; updatedAt: string; attemptCount: number; evidence: 'client-reported' }>
}

export interface ReleaseControlTool {
  id: 'release-control-upgrades'; version: string; format: 'node-esm'; sha256: string; source: string
  preparer: { id: 'icode-teams-control'; sha256: string }
}
export interface ReleaseUpgradeQuery {
  observationId: string; releaseId: string; featureIds: string[]; context: string; environment: string
  mapping: UpgradeMapping; window: { from: string; to: string }
}
export interface ReleaseControlToolInput {
  contractVersion: 1; projectId: string; versionId: string; versionRevision: number; query: ReleaseUpgradeQuery
}
export interface ReleaseControlCapsule {
  contractVersion: 1; principal: { subject: string }; tool: ReleaseControlTool; input: ReleaseControlToolInput
  verification: 'client-reported'; saveAction: { action: 'release.observe'; projectId: string; versionId: string }
}
export interface ReleaseControlToolResult extends ReleaseControlToolInput {
  verification: 'client-reported'; observation: ControlObservation
}
