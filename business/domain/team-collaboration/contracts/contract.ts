// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const DELIVERY_CONTRACT_VERSION = 1 as const
export type Revision = number
export interface ResourceVersion { resourceId:string;version:number;digest:string }
export interface TaskRef { projectId: string; taskId: string }
export interface TaskNodeRef extends TaskRef { nodeId: string }
export interface PublishedReference { provider: string; kind: string; id: string; version: string; digest: string }
export interface InputReference { provider: string; kind: string; id: string; revision: string; digest: string; scope?: { sourceId: string } }
export interface DeliveryAgreement {
  revision: Revision
  title: string
  taskType: string
  goal: string
  scope: string
  acceptanceCriteria: string[]
  ownerId: string
  participantIds: string[]
  confirmerIds: string[]
  dueAt?: string
}
export interface TaskWorkflowSnapshot {
  revision: Revision
  publication: PublishedReference
  digest: string
  nodes: TaskNodeDefinition[]
  source?: { language: string; text: string; digest: string }
  providerDocument?: unknown
  edges: Array<{ id?: string; from: string; to: string; kind: 'dependency' | 'conditional' | 'rework' | 'information'; label?: string; condition?: { nodeId: string; output: string; equals: unknown } }>
}
export interface TaskNodeDefinition {
  nodeId: string
  title: string
  purpose: string
  specification: PublishedReference
  join?: 'all' | 'any'
  inputBindings?: Array<{ name: string; required: boolean; kind: 'task' | 'node' | 'resource'; field: string; nodeId?: string; resource?: ResourceVersion; resourceType?: PublishedReference; sectionIds?: string[] }>
  outputFields?: Record<string, 'string' | 'number' | 'boolean' | 'object' | 'array'>
  outputResources?: Record<string, { type: PublishedReference; required: boolean }>
  requiredInputIds: string[]
  requiredOutputFields: string[]
  instructions: string[]
  inputDescriptions?: Record<string, string>
  outputDescriptions?: Record<string, string>
  configuration?: Record<string, DeliveryJson>
  guidance?: string[]
  completionCriteria?: string[]
  confirmationCriteria?: string[]
}
export interface WorkBasis {
  agreementRevision: Revision
  workflowRevision: Revision
  specification: PublishedReference
  inputs: InputReference[]
}
export interface AdoptionRecord {
  adoptionId: string
  nodeId: string
  actorId: string
  revision: Revision
  basis: WorkBasis
  createdAt: string
}
export interface Contribution {
  contributionId: string
  nodeId: string
  actorId: string
  adoptionId: string
  kind: 'progress' | 'question'
  text: string
  resultIds: string[]
  createdAt: string
}
export interface UploadedArtifact {
  kind: 'upload'
  artifactId: string
  nodeId: string
  actorId: string
  name: string
  contentType: string
  sizeBytes: number
  digest: string
  digestSource: 'uploader'
  uploadCondition: 'create-only' | 'content-stream'
  state: 'upload-pending' | 'uploaded'
  changeTag?: string
  createdAt: string
}
export interface ReferencedArtifact {
  kind: 'reference'
  artifactId: string
  nodeId: string
  actorId: string
  name: string
  reference: PublishedReference
  verifiedAt: string
  createdAt: string
}
export type DeliveryArtifact = UploadedArtifact | ReferencedArtifact
export type DeliveryJson = string | number | boolean | null | DeliveryJson[] | { [key: string]: DeliveryJson }
export interface ResultDraft {
  resources?: Record<string, ResourceVersion>
  summary: string
  fields: Record<string, DeliveryJson>
  artifactIds: string[]
  remainingIssues: string[]
}
export interface ConfirmationRecord {
  confirmationId: string
  actorId: string
  resultId: string
  resultVersion: number
  outcome: 'confirmed' | 'changes-requested'
  comment: string
  createdAt: string
}
export interface DeliveryResult {
  resultId: string
  nodeId: string
  actorId: string
  version: number
  revision: Revision
  adoptionId: string
  basis: WorkBasis
  draft: ResultDraft
  status: 'submitted' | 'confirmed' | 'changes-requested'
  confirmations: ConfirmationRecord[]
  createdAt: string
}
export interface TaskNodeRecord {
  nodeId: string
  participantIds: string[]
  confirmerIds: string[]
  assignmentMode: 'task-default' | 'explicit'
  revision: Revision
  status: 'ready' | 'waiting' | 'in-progress' | 'awaiting-confirmation' | 'confirmed' | 'rework' | 'retired' | 'not-required'
  round: number
  currentResultId?: string
}
export interface WorkflowRevisionRecord {
  workflow: TaskWorkflowSnapshot
  actorId: string
  reason: string
  affectedNodeIds: string[]
  createdAt: string
}
export interface TaskChangeRecord {
  changeId: string
  actorId: string
  action: string
  reason: string
  createdAt: string
  agreementRevision: number
  workflowRevision: number
  inputRevision: number
}
export interface TaskSessionAttempt {
  requestId: string
  requestDigest: string
  materialsDigest: string
  localReference: { requestId: string; clientNodeId?: string }
  mode: { kind: 'new' } | { kind: 'continue'; receiptId: string; associationId: string }
  agreementRevision: number
  workflowRevision: number
  launch: 'not-started' | 'unknown' | 'confirmed' | 'failed'
  launchAssociation: 'not-recorded' | 'saved' | 'failed'
  observedAt: string
  evidence: 'client-reported'
  createdAt: string
}
export interface TaskSessionReport {
  reportId: string
  requestId: string
  requestDigest: string
  materialsDigest: string
  launch: TaskSessionAttempt['launch']
  launchAssociation: TaskSessionAttempt['launchAssociation']
  observedAt: string
  createdAt: string
  evidence: 'client-reported'
}
export interface TaskSessionAssociation {
  associationId: string
  actorId: string
  nodeId: string
  attempts: TaskSessionAttempt[]
  reports: TaskSessionReport[]
  createdAt: string
}
export interface DeliveryTask extends TaskRef {
  contractVersion: 1
  revision: Revision
  origin?: { provider: string; kind: 'candidate' | 'legacy-task'; id: string; snapshotDigest: string }
  agreement: DeliveryAgreement
  agreementHistory: DeliveryAgreement[]
  workflow: TaskWorkflowSnapshot
  workflowHistory: WorkflowRevisionRecord[]
  inputs: InputReference[]
  inputRevision: Revision
  inputHistory: Array<{ revision: number; inputs: InputReference[]; actorId: string; reason: string; createdAt: string }>
  assignments: Array<{ nodeId: string; nodeRevision: number; participantIds: string[]; confirmerIds: string[]; mode: 'task-default' | 'explicit'; actorId: string; createdAt: string }>
  nodes: TaskNodeRecord[]
  adoptions: AdoptionRecord[]
  contributions: Contribution[]
  changes: TaskChangeRecord[]
  artifacts: DeliveryArtifact[]
  results: DeliveryResult[]
  sessions: TaskSessionAssociation[]
  createdAt: string
  updatedAt: string
}
export interface TaskSummary extends TaskRef {
  revision: Revision
  title: string
  ownerId: string
  dueAt?: string
  status: 'not-started' | 'in-progress' | 'awaiting-confirmation' | 'confirmed'
  nodeCounts: { total: number; confirmed: number; awaitingConfirmation: number }
  resultIds: string[]
  confirmedResultIds?: string[]
}
export interface DeliveryDiagnostic { code: string; path: string; message: string }
export interface ResultValidation { submittable: boolean; diagnostics: DeliveryDiagnostic[]; basisChanges: string[] }
export interface BusinessGuidance { id: string; componentId: string }
export interface TaskContext extends TaskRef {
  guidance: BusinessGuidance
  contractVersion: 1
  task: TaskSummary
  agreement: DeliveryAgreement
  workflowRevision: Revision
  node: TaskNodeRecord
  definition: TaskNodeDefinition
  inputs: InputReference[]
  inputRevision: Revision
  adoptions: AdoptionRecord[]
  contributions: Contribution[]
  results: DeliveryResult[]
  artifacts: DeliveryArtifact[]
  currentBasis: WorkBasis
  basisChanges: string[]
  missingInputs: string[]
  allowedActions: string[]
}
export interface OperationReceipt {
  contractVersion: 1
  operationId: string
  action: string
  projectId: string
  taskId?: string
  state: 'succeeded' | 'failed' | 'partial' | 'outcome-unknown'
  result: unknown
  createdAt: string
}
export interface DeliveryWorkMaterial extends TaskNodeRef {
  contractVersion: 1
  authority: { subject: string }
  guidance: BusinessGuidance
  adoptedBasis: { adoptionId: string; revision: number; basis: WorkBasis } | null
  summary: string
  contextAction: { action: 'context.get'; projectId: string; taskId: string; nodeId: string }
  agreementRevision: Revision
  workflowRevision: Revision
  currentBasis: WorkBasis
  resultActions: ['result.validate', 'result.submit', 'operation.get']
}
