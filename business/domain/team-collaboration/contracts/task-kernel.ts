// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  EXTERNAL_RECORDS_ERROR_CODES,
  checkedExternalSourceFacets,
  isValidIsoCalendarDate,
  type ExternalSourceFacet,
  type ExternalSourceFacetTone,
} from '@icode-teams/plugin-sdk/host'
import type { TaskRef } from './contract.js'
export type { TaskRef } from './contract.js'
export type TaskPriority = 'p0' | 'p1' | 'p2' | 'p3'
export type TaskSourceFacet = ExternalSourceFacet
export interface TaskExternalSourceProjection {
  providerId: string
  providerName: string
  kind: string
  externalKey: string
  identityKey: string
  url: string
  externalState?: string
  externalStateTone?: ExternalSourceFacetTone
  facets: TaskSourceFacet[]
  observedAt: string
}
export interface SourceMappingHints {
  priority?: TaskPriority
  deliveryDate?: string
  labels?: string[]
  typeKey?: string
}
export type TaskJson = null | boolean | number | string | TaskJson[] | { [key: string]: TaskJson }
export interface TaskWorkflowField { type: 'string' | 'number' | 'boolean' | 'object' | 'array'; required: boolean; description: string; resourceType?: { id: string; version: string; digest: string } }
export interface NodeDeliverableSpec {
  key: string
  name: string
  kind: 'material'
  required: boolean
  waivable?: boolean
  description: string
}
export interface DeliverableWaiver {
  key: string
  reason: string
}
export interface UpstreamResultSummary {
  nodeId: string
  nodeTitle: string
  roundId: string
  relation: 'explicit-input' | 'direct' | 'ancestor'
  resultId: string
  version: 1
  actorId: string
  createdAt: string
  summary: string
  summaryTruncated?: boolean
}
export interface UpstreamMaterialSummary {
  materialId: string
  version: number
  name: string
  kind: 'file' | 'url' | 'reference'
  deliverableKey?: string
  sourcePath?: string
  source?: import('./task-materials.js').TaskMaterialSource
  nodeId: string
  nodeTitle: string
  resultId?: string
  sizeBytes?: number
  contentType?: string
}
export interface TaskWorkflowStandard {
  nodeType?: 'task-analysis'
  id: string; version: string; purpose: string; roles: { responsible: string[]; participants: string[]; confirmers: string[] }
  inputs: Record<string, TaskWorkflowField>; outputs: Record<string, TaskWorkflowField>; deliverables?: NodeDeliverableSpec[]; configuration: Record<string, TaskWorkflowField>
  guidance: string[]; completion: string[]; confirmation: string[]; display: { icon: string; fields: string[] }
}
export interface TaskWorkflowNode {
  id: string; title: string; standard: { id: string; version: string }; configuration: Record<string, TaskJson>; join: 'all' | 'any'
  inputs: Record<string, { kind: 'task'; field: string } | { kind: 'node'; nodeId: string; output: string } | { kind: 'resource'; resourceId: string; version: number; digest: string; type: { id: string; version: string; digest: string }; sections: string[] }>
}
export interface TaskWorkflowManifest {
  schemaVersion: 1; id: string; title: string; taskTypes: string[]; standards: TaskWorkflowStandard[]; nodes: TaskWorkflowNode[]
  edges: Array<{ id: string; from: string; to: string; kind: 'dependency' | 'information' | 'conditional' | 'rework'; label: string; condition?: { nodeId: string; output: string; equals: TaskJson } }>
  source: { language: 'collaboration-ts-v1'; sha256: string }; manifestSha256: string
}
export interface NodeRef extends TaskRef { nodeId: string }
export interface NodeRoundRef extends NodeRef { roundId: string }
export interface TaskAnalysisConfirmation { flowRevision: number }
export interface TaskResultRef { resultId: string; version: 1 }
export type TaskImpact = 'keep' | 'recheck' | 'new-round'
export interface TaskNodeDescription { nodeType?: 'task-analysis'; instructions?: string; inputs?: string; outputs?: string; deliverables?: NodeDeliverableSpec[]; completion?: string; confirmation?: string }
export interface TaskFlowNode extends TaskNodeDescription { nodeId: string; title: string; required: boolean; ownerId: string | null; impact: TaskImpact; join: 'all' | 'any' }
export interface TaskFlowChangeNode extends TaskNodeDescription { nodeId: string; title: string; required: boolean; ownerId: string | null; impact: TaskImpact; join?: 'all' | 'any' }
export interface TaskFlowDraftNode extends TaskNodeDescription { nodeId: string; title: string; required: boolean; ownerId?: string | null; impact?: 'keep'; join?: 'all' | 'any' }
export type TaskFlowEdgeInput = { id?: string; from: string; to: string; label?: string } & (
  | { kind: 'dependency' | 'information'; condition?: never }
  | { kind: 'conditional' | 'rework'; condition: { nodeId: string; output: string; equals: TaskJson } }
)
export type TaskFlowEdge = TaskFlowEdgeInput & { id: string }
export interface TaskFlowDraft { nodes: TaskFlowDraftNode[]; edges: TaskFlowEdgeInput[] }
export interface TaskFlowDefinition { nodes: TaskFlowChangeNode[]; edges: TaskFlowEdgeInput[] }
export type TaskTemplateRef = { id: string; manifestSha256: string; nodeMapping: Array<{ templateNodeId: string; nodeId: string }> } & ({ kind?: never; version: string } | { kind: 'shared'; version: string } | { kind: 'project'; version: string } | { kind: 'draft-snapshot'; snapshotId: string })
export interface TaskImpactSelection { nodeId: string; impact: TaskImpact }
export interface TaskNodeBasis { nodeId: string; nodeRevision: number; roundId: string }
export interface TaskConditionAssessment {
  edgeId: string; sourceRoundId: string; sourceNodeRevision: number; sourceDecisionId: string
  declaredValue?: TaskJson
}
export interface TaskPrerequisiteBasis { edgeId: string; roundId: string; nodeRevision: number; decisionId: string | null }
export type TaskRequirementSnapshot = { revision: number; reason: string } & ({ origin: 'source-sync'; goal?: string; scope?: string; completionCriteria?: string } | { origin?: never; goal: string; scope: string; completionCriteria: string })
export interface TaskFlowSnapshot { revision: number; nodes: TaskFlowNode[]; edges: TaskFlowEdge[]; reason: string; templateRef?: TaskTemplateRef }
export interface TaskTemplateSnapshot { templateRef: TaskTemplateRef; source: string; manifest: TaskWorkflowManifest; trialBasis?: TaskTrialBasis }
export interface TaskTypeConfiguration {
  teamId: string; projectRevision: number; source: 'project' | 'builtin' | 'project-template'
  type: { typeId: string; typeRevision: number; name: string; description: string; ownerId: string; template: { id: string; version: string; manifestSha256: string } }
}
export interface TaskTypeConfigurationBasis { projectRevision: number; source: 'project' | 'builtin' | 'project-template'; typeRevision: number; template: { id: string; version: string; manifestSha256: string } }
export interface TaskDefaultTemplateChange { expectedNodes: TaskNodeBasis[]; expectedChangeSequence: number; confirmRetirement?: boolean }
export interface TaskTypeChangeInput { typeKey: string; reason: string; configuration?: TaskTypeConfigurationBasis; defaultTemplate?: TaskDefaultTemplateChange }
export interface TaskTypePreview {
  contractVersion: 1; subject: string; access: 'member'; taskId: string; taskRevision: number; typeKey: string; typeName: string
  configuration: TaskTypeConfigurationBasis; defaultTemplate: TaskDefaultTemplateChange; hasExecutionRecords: boolean
  retiringNodes: TaskNodeProjection[]; flow: TaskFlowDefinition; templateRef: TaskTemplateRef
}
export interface TaskPolicySnapshot {
  revision: number; id: 'default-single-node-v1'
  configuration?: TaskTypeConfiguration
  rules: { nodeOwnerOrBusinessOwnerDirect: true; memberContribute: true; assignment: 'member'; memberFlow: 'add-only'; businessOwnerTaskDecision: true; requiredResult: true;
    dependency: 'declared-join'; conditional: 'owner-attested'; rework: 'manual' }
}

export interface TaskProjection extends TaskRef {
  displayTypeName?: string; typeNameSource?: 'project-template' | 'snapshot'; classificationSource?: 'project-template';
  displayKey: string; title: string; purpose: 'ordinary' | 'template-trial'; typeKey: string; typeName: string; templateRef: TaskTemplateRef | null; ownerId: string | null; revision: number; requirementRevision: number; flowRevision: number; policyRevision: number
  cycle: number; status: 'not-started' | 'in-progress' | 'completed' | 'cancelled'; started: boolean
  priority?: TaskPriority | null; deliveryDate?: string | null; labels?: string[]; primaryDomain?: string | null; relatedDomains?: string[]; externalSource?: TaskExternalSourceProjection | null
  activeDecisionId: string | null; sourceHistory?: boolean; hasSynchronizedSource?: boolean; createdBy: string; createdAt: string; updatedAt: string
}
export interface TaskListSummary {
  activeRequiredNodeCount: number
  completedRequiredNodeCount: number
  notApplicableRequiredNodeCount: number
  resultCount: number
}
export interface TaskListItem extends TaskProjection {
  personalWork?: TaskPersonalWork
  summary: TaskListSummary
  activeNodeOwnerIds?: string[]
  descriptionSummary?: string
  match?: 'exact-title' | 'exact-key' | 'keywords'
  readSequence: number
}
export interface TaskPersonalAction {
  kind: 'review' | 'confirm' | 'rework' | 'start' | 'continue' | 'assess'
  nodeId?: string
  nodeTitle?: string
}
export interface TaskPersonalWork {
  actions: TaskPersonalAction[]
  waiting: 'upstream' | 'members' | 'none'
}
export interface TaskPerson { id: string; username: string | null; displayName?: string; employeeNumber?: string; department?: string }
export interface TaskListPage { contractVersion: 1; tasks: TaskListItem[]; nextCursor: string | null; hasMore: boolean; people?: TaskPerson[]; facetsSummary?: TaskFacetsSummary }
export interface TaskFacetsSummaryProvider {
  providerId: string
  providerName: string
  count: number
  columns: Array<{ key: string; label: string; kind: TaskSourceFacet['kind']; filterable: boolean; showInList: boolean; values: string[] }>
}
export interface TaskFacetsSummary {
  contractVersion: 1
  labels: string[]
  providers: TaskFacetsSummaryProvider[]
}
export interface TaskOverviewSummary {
  contractVersion: 1
  total: number
  byStatus: {
    inProgress: number
    notStarted: number
    completed: number
    cancelled: number
  }
  risks: {
    overdue: number
    dueThisWeek: number
    unassigned: number
  }
}
export type TaskSortBy = 'default' | 'priority' | 'deliveryDate' | 'updatedAt' | 'createdAt' | 'displayKey'
export type TaskDeliveryDateState = 'overdue' | 'today' | 'this-week' | 'unscheduled'
export type TaskListView = 'active' | 'done'
export interface TaskListFilterInput {
  purpose?: 'ordinary' | 'template-trial'
  templateId?: string
  query?: string
  status?: TaskProjection['status']
  statuses?: Array<TaskProjection['status']>
  ownerId?: string
  ownerIds?: Array<string | 'unassigned'>
  participantId?: string
  includePersonalWork?: true
  priorities?: Array<TaskPriority | 'none'>
  typeKeys?: string[]
  labels?: string[]
  labelMatch?: 'any' | 'all'
  domainKeys?: string[]
  deliveryDateState?: TaskDeliveryDateState
  deliveryDateFrom?: string
  deliveryDateTo?: string
  today?: string
  sourceProviderId?: string
  sourceFacets?: Array<{ key: string; value: string }>
  includeSourceHistory?: boolean
  triageOnly?: boolean
  view?: TaskListView
  sortBy?: TaskSortBy
  sortDir?: 'asc' | 'desc'
  includeFacets?: boolean
}
export interface NodeRoundProjection {
  roundId: string; roundNo: number; cycle: number; state: 'pending' | 'in-progress' | 'recheck' | 'completed' | 'not-applicable'; decisionId: string | null; applicabilityDecisionId: string | null
}
export interface TaskNodeProjection {
  nodeId: string; title: string; ownerId: string | null; required: boolean; active: boolean; revision: number; round: NodeRoundProjection
}
export interface TaskView {
  contractVersion: 1; subject: string; access: 'member' | 'public'; task: TaskProjection; nodes: TaskNodeProjection[]
  summary: TaskListSummary
  requirement: TaskRequirementSnapshot; flow: TaskFlowSnapshot; policy: TaskPolicySnapshot; snapshotCursor: string; readSequence: number
  people?: TaskPerson[]
}
export interface TaskWorkDetails {
  permissions: { contribute: boolean; manage: boolean; loadContext: boolean; nodeDecision: boolean | null }
  recentProgress: Array<{ id: string; nodeId: string | null; roundId: string | null; text: string; actorId: string; requirementRevision: number | null; flowRevision: number | null; createdAt: string }>
  progressHasMore: boolean
  sourceLinks: string[]; sourceLinksHaveMore: boolean
  materials: Array<{ materialId: string; version: number }>; materialsHaveMore: boolean
  upstreamResults?: UpstreamResultSummary[]
  upstreamResultsHaveMore?: boolean
  upstreamMaterials?: UpstreamMaterialSummary[]
  upstreamMaterialsHaveMore?: boolean
  conditions: string
}
export interface TaskKernelContext extends TaskView { work: TaskWorkDetails }
export interface TaskStatusSummary {
  contractVersion: 1; subject: string; access: 'member'
  task: Pick<TaskProjection,'projectId'|'taskId'|'title'|'displayKey'|'typeKey'|'typeName'|'displayTypeName'|'typeNameSource'|'ownerId'|'status'|'priority'|'deliveryDate'|'labels'|'primaryDomain'|'relatedDomains'|'externalSource'|'revision'|'requirementRevision'|'flowRevision'|'updatedAt'> & {descriptionSummary?:string}
  nodes: TaskNodeProjection[]; nodesHaveMore: boolean
  recentProgress: Array<TaskWorkDetails['recentProgress'][number] & { textTruncated?: true }>; progressHasMore: boolean; permissions: TaskWorkDetails['permissions']; readSequence: number
  people: TaskPerson[]
}
export interface TaskNodeContext {
  contractVersion: 1; subject: string; access: 'member'; task: TaskProjection; node: TaskNodeProjection; requirement: TaskRequirementSnapshot
  flow: TaskFlowSnapshot; policy: TaskPolicySnapshot
  templateNode: { templateRef: TaskTemplateRef; node: TaskWorkflowNode; standard: TaskWorkflowStandard } | null
  trialBasis?: TaskTrialBasis
  work: TaskWorkDetails
  readSequence: number
}
export interface TaskTemplateRead { contractVersion: 1; subject: string; access: 'member'; template: TaskTemplateSnapshot; readSequence: number }
export interface TaskParts { contractVersion: 1; subject: string; access: 'member' | 'public'; task: TaskProjection; nodes: TaskNodeProjection[]; readSequence: number }
export interface TaskNodePage extends TaskParts { nextCursor: string | null; hasMore: boolean }
export const taskWriteNotStarted = 'task-write-not-started:'
export function isTaskWriteNotStarted(value: unknown): boolean {
  const error = value as { status?: unknown; message?: unknown } | null
  return error?.status === 429 && typeof error.message === 'string' && error.message.includes(taskWriteNotStarted)
}
export interface TaskChangesPage {
  contractVersion: 1; subject: string; access: 'member' | 'public'; changes: Array<{ sequence: number; kind: string; reference: unknown }>
  nextCursor: string; hasMore: boolean; readSequence: number
}
export interface TaskReceipt {
  contractVersion: 1; subject: string; access: 'member'; operationId: string; state: 'committed'; changeSequence: number
  data: { task: TaskProjection; node?: TaskNodeProjection; nodes?: TaskNodeProjection[]; reference: unknown }
}

type ProjectScope = { projectId: string }
type TaskScope = TaskRef
type NodeScope = NodeRef
type NodeExpected = { taskRevision: number; nodeRevision: number; roundId: string }
type TaskExpected = { taskRevision: number }
type Read<A extends string, S, I = undefined> = { contractVersion: 1; action: A; scope: S } & (I extends undefined ? { input?: never } : { input: I })
type Write<A extends string, S, I, E = undefined> = { contractVersion: 1; action: A; scope: S; operationId: string; input: I } & (E extends undefined ? { expected?: never } : { expected: E })
type PageInput = { limit: number; cursor?: string }
export interface TaskHistoryFilter { query?: string; actorId?: string; nodeId?: string; createdFrom?: string; createdBefore?: string; order?: 'newest' | 'oldest' }
export interface TaskReadTarget { taskId: string; nodeId?: string }
type RequirementInput = { goal: string; scope?: string; completionCriteria: string; reason: string; expectedNodes: TaskNodeBasis[]; impacts?: TaskImpactSelection[] }
type FlowInput = TaskFlowDefinition & { reason: string; expectedNodes: TaskNodeBasis[] }
export interface TaskTrialRestart { sourceTaskId: string; sourceNodeId: string; sourceFlowRevision: number; sourceRequirementRevision: number; adoptedInputs: string[]; adoptedResults: Array<{ nodeId: string; resultId: string; version: 1 }> }
export interface TaskTrialFile { reference: { kind: 'task-material'; scope: { projectId: string; taskId: string }; materialId: string; version: number }; name: string; contentType: string; sizeBytes: number; sha256: string }
export function checkedTaskTrialFile(raw: unknown, group: 'files' | 'materialFiles'): TaskTrialFile {
  const file = object(raw), reference = object(file.reference), fileScope = object(reference.scope)
  shape(file, ['reference', 'name', 'contentType', 'sizeBytes', 'sha256'])
  shape(reference, ['kind', 'scope', 'materialId', 'version'])
  shape(fileScope, ['projectId', 'taskId'])
  if (reference.kind !== 'task-material') invalid()
  id(fileScope.projectId)
  id(fileScope.taskId)
  id(reference.materialId)
  revision(reference.version)
  text(file.name, 255)
  if (/[/\\]/.test(String(file.name))) invalid()
  text(file.contentType, 128)
  if (group === 'materialFiles' && (file.contentType !== 'text/plain' || Number(file.sizeBytes) > 8000)) invalid()
  if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(String(file.contentType)) || !Number.isSafeInteger(file.sizeBytes) || Number(file.sizeBytes) < 0 || Number(file.sizeBytes) > 20 * 1024 * 1024 || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) invalid()
  return raw as TaskTrialFile
}
export interface TaskTrialBasis { restart?: TaskTrialRestart; participantIds: string[]; materials: string[]; materialFiles?: TaskTrialFile[]; files?: TaskTrialFile[]; directory: { bindingId: string; expectedRevision: number; selectionRevision: number } | null }
type TaskCreateInput = { trialBasis?: TaskTrialBasis; title: string; goal: string; scope?: string; completionCriteria: string; purpose?: 'ordinary' | 'template-trial'; typeKey?: string; templateId?: string; templateRef?: TaskTemplateRef; ownerId?: string; priority?: TaskPriority | null; deliveryDate?: string | null; labels?: string[]; primaryDomain?: string | null; relatedDomains?: string[] } & (
  | { nodeId: string; nodeTitle: string; ownerId?: string; flow?: never }
  | { flow: TaskFlowDraft; nodeId?: never; nodeTitle?: never }
  | { nodeId?: never; nodeTitle?: never; flow?: never; ownerId?: string }
)
export interface TaskAttributesUpdateInput {
  priority?: TaskPriority | null
  deliveryDate?: string | null
  labels?: string[]
  primaryDomain?: string | null
  relatedDomains?: string[]
}
export interface TaskExternalImportInput {
  title: string
  externalSource: TaskExternalSourceProjection
  mappingHints?: SourceMappingHints
  priority?: TaskPriority | null
  deliveryDate?: string | null
  labels?: string[]
  templateId?: string
  typeKey?: string
  ownerId?: string | null
}
type Decision = 'accept' | 'reject'

export type TaskKernelCommand =
  | Read<'task.list', ProjectScope, PageInput & TaskListFilterInput>
  | Read<'task.facets.summary', ProjectScope>
  | Read<'task.overview.summary', ProjectScope, { today?: string }>
  | Read<'operation.get', ProjectScope, { operationId: string }>
  | Read<'task.view.get' | 'task.summary.get' | 'task.context.get' | 'task.template.get', TaskScope>
  | Read<'task.type.preview', TaskScope, { typeKey: string }>
  | Read<'task.flow.get' | 'task.requirements.get', TaskScope, { revision?: number }>
  | Read<'task.parts.get', TaskScope, { nodeIds: string[] }>
  | Read<'task.requests.list', TaskScope, PageInput & TaskHistoryFilter & { kind?: string; status?: 'pending' | 'accepted' | 'rejected' }>
  | Read<'task.decisions.list', TaskScope, PageInput & TaskHistoryFilter & { kind?: string; active?: boolean }>
  | Read<'task.request.get', TaskScope, { requestId: string }>
  | Read<'task.decision.get', TaskScope, { decisionId: string }>
  | Read<'task.changes.list', TaskScope, { cursor: string; limit: number }>
  | Read<'content.list', TaskScope, PageInput & TaskHistoryFilter & { kind: 'progress' | 'result' }>
  | Read<'content.get', TaskScope, { kind: 'progress' | 'result'; id: string; version?: 1 }>
  | Read<'node.get', NodeScope, { roundId?: string }>
  | Read<'node.list', TaskScope, PageInput & { query?: string; ownerId?: string; state?: NodeRoundProjection['state'] }>
  | Read<'node.context.get', NodeScope>
  | Write<'task.create', TaskScope, TaskCreateInput>
  | Write<'task.attributes.update', TaskScope, TaskAttributesUpdateInput, TaskExpected>
  | Write<'task.external.import', ProjectScope, TaskExternalImportInput>
  | Write<'task.owner.transfer', TaskScope, { ownerId: string; reason: string }, TaskExpected>
  | Write<'task.nodes.assign', TaskScope, { ownerId: string | null; reason: string; expectedNodes: TaskNodeBasis[] }, TaskExpected>
  | Write<'node.assign', NodeScope, { ownerId: string | null; reason: string }, NodeExpected>
  | Write<'node.start', NodeScope, Record<string, never>, NodeExpected>
  | Write<'node.reopen', NodeScope, { reason: string }, NodeExpected>
  | Write<'node.complete', NodeScope, { resultRefs: TaskResultRef[]; reason: string; taskGoalAchieved?: boolean; analysisConfirmation?: TaskAnalysisConfirmation; waivedDeliverables?: DeliverableWaiver[] }, NodeExpected>
  | Write<'node.applicability.decide', NodeScope, { decisionId: string; verdict: 'applicable' | 'not-applicable'; reason: string; prerequisites: TaskPrerequisiteBasis[]; assessments: TaskConditionAssessment[]; taskGoalAchieved?: boolean }, NodeExpected>
  | Write<'progress.append', NodeScope, { entryId: string; roundId: string; text: string; requirementRevision: number; flowRevision: number }>
  | Write<'result.submit', NodeScope, { resultId: string; roundId: string; text: string; requirementRevision: number; flowRevision: number }>
  | Write<'node.action.request', NodeScope, { requestId: string; kind: 'start' | 'complete' | 'reopen'; resultRefs?: TaskResultRef[]; reason: string; taskGoalAchieved?: boolean; analysisConfirmation?: TaskAnalysisConfirmation }, NodeExpected>
  | Write<'node.action.decide', NodeScope, { requestId: string; decision: Decision; reason: string; taskGoalAchieved?: boolean; analysisConfirmation?: TaskAnalysisConfirmation; waivedDeliverables?: DeliverableWaiver[] }, NodeExpected>
  | Write<'task.cancel', TaskScope, { reason: string }, TaskExpected>
  | Write<'task.reopen', TaskScope, { reason: string; nodeIds: string[] }, TaskExpected>
  | Write<'task.action.request', TaskScope, { requestId: string; kind: 'cancel' | 'reopen'; reason: string; nodeIds?: string[] }, TaskExpected>
  | Write<'task.action.decide', TaskScope, { requestId: string; decision: Decision; reason: string }, TaskExpected>
  | Write<'task.requirements.apply', TaskScope, RequirementInput, TaskExpected>
  | Write<'task.requirements.propose', TaskScope, RequirementInput & { proposalId: string }, TaskExpected>
  | Write<'task.flow.apply', TaskScope, FlowInput & { taskGoalAchieved?: boolean }, TaskExpected>
  | Write<'task.flow.propose', TaskScope, FlowInput & { proposalId: string }, TaskExpected>
  | Write<'task.type.change', TaskScope, TaskTypeChangeInput, TaskExpected>
  | Write<'task.type.propose', TaskScope, TaskTypeChangeInput & { proposalId: string }, TaskExpected>
  | Write<'task.change.decide', TaskScope, { proposalId: string; decision: Decision; reason: string; taskGoalAchieved?: boolean }, TaskExpected>

const actions = new Set([
  'task.list', 'task.facets.summary', 'task.overview.summary', 'operation.get', 'task.view.get', 'task.summary.get', 'task.context.get', 'task.template.get', 'task.flow.get', 'task.requirements.get', 'task.parts.get', 'task.changes.list', 'task.requests.list', 'task.decisions.list', 'task.request.get', 'task.decision.get',
  'content.list', 'content.get', 'node.get', 'node.list', 'node.context.get', 'task.create', 'task.attributes.update', 'task.external.import', 'task.owner.transfer', 'task.nodes.assign', 'node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide',
  'progress.append', 'result.submit', 'node.action.request', 'node.action.decide', 'task.cancel', 'task.reopen',
  'task.action.request', 'task.action.decide', 'task.requirements.apply', 'task.requirements.propose', 'task.flow.apply',
  'task.flow.propose', 'task.change.decide', 'task.type.preview', 'task.type.change', 'task.type.propose',
])
const writes = new Set([
  'task.create', 'task.attributes.update', 'task.external.import', 'task.owner.transfer', 'task.nodes.assign', 'node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'progress.append', 'result.submit', 'node.action.request',
  'node.action.decide', 'task.cancel', 'task.reopen', 'task.action.request', 'task.action.decide', 'task.requirements.apply',
  'task.requirements.propose', 'task.flow.apply', 'task.flow.propose', 'task.change.decide', 'task.type.change', 'task.type.propose',
])
const nodeScope = new Set(['node.get', 'node.context.get', 'node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'progress.append', 'result.submit', 'node.action.request', 'node.action.decide'])
const projectScope = new Set(['task.list', 'task.facets.summary', 'task.overview.summary', 'operation.get', 'task.external.import'])
const nodeExpected = new Set(['node.assign', 'node.start', 'node.reopen', 'node.complete', 'node.applicability.decide', 'node.action.request', 'node.action.decide'])
const taskExpected = new Set(['task.attributes.update', 'task.owner.transfer', 'task.nodes.assign', 'task.cancel', 'task.reopen', 'task.action.request', 'task.action.decide', 'task.requirements.apply', 'task.requirements.propose', 'task.flow.apply', 'task.flow.propose', 'task.change.decide', 'task.type.change', 'task.type.propose'])
const noInput = new Set(['task.facets.summary', 'task.view.get', 'task.summary.get', 'task.context.get', 'task.template.get', 'node.context.get'])

export function isTaskKernelCommand(value: unknown): value is TaskKernelCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const command = value as Record<string, unknown>
  return typeof command.action === 'string' && actions.has(command.action) && ('scope' in command || command.contractVersion === 1)
}

const invalid = (): never => { throw new Error('invalid task command') }
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
function shape(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) invalid()
}
function id(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) invalid()
}
function text(value: unknown, max: number): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) invalid()
}
function optionalText(value: unknown, max: number): void {
  if (value !== undefined && (typeof value !== 'string' || value.length > max || value.includes('\0'))) invalid()
}
function workflowId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)) invalid()
}
function revision(value: unknown): asserts value is number { if (!Number.isSafeInteger(value) || (value as number) < 1) invalid() }
function limit(value: unknown): void { if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 200) invalid() }
function cursor(value: unknown): void { if (typeof value !== 'string' || !value || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) invalid() }
function historyFilter(input: Record<string, unknown>): void {
  if (input.query !== undefined) text(input.query, 240)
  for (const field of ['actorId', 'nodeId']) if (input[field] !== undefined) id(input[field])
  for (const field of ['createdFrom', 'createdBefore']) if (input[field] !== undefined) {
    const value = input[field]
    if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) invalid()
  }
  if (input.createdFrom && input.createdBefore && Date.parse(input.createdFrom as string) >= Date.parse(input.createdBefore as string)) invalid()
  if (input.order !== undefined && input.order !== 'newest' && input.order !== 'oldest') invalid()
}
export function checkedTaskReadTarget(value: unknown): TaskReadTarget {
  const target = object(value); shape(target, ['taskId'], ['nodeId']); id(target.taskId)
  if (target.nodeId !== undefined) id(target.nodeId)
  return target as unknown as TaskReadTarget
}
function ids(value: unknown, min = 0): void {
  if (!Array.isArray(value) || value.length < min || value.length > 64) return invalid()
  value.forEach(id)
  if (new Set(value).size !== value.length) invalid()
}
function impact(value: unknown): void { if (value !== 'keep' && value !== 'recheck' && value !== 'new-round') invalid() }
function impacts(value: unknown): void {
  if (!Array.isArray(value) || value.length > 64) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw); shape(item, ['nodeId', 'impact']); id(item.nodeId); impact(item.impact)
    if (seen.has(item.nodeId)) invalid(); seen.add(item.nodeId)
  }
}
function nodeBasis(value: unknown): void {
  if (!Array.isArray(value) || !value.length || value.length > 64) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw); shape(item, ['nodeId', 'nodeRevision', 'roundId']); id(item.nodeId); revision(item.nodeRevision); id(item.roundId)
    if (seen.has(item.nodeId)) invalid(); seen.add(item.nodeId)
  }
}
function resultRefs(value: unknown): void {
  if (!Array.isArray(value) || !value.length || value.length > 32) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const ref = object(raw); shape(ref, ['resultId', 'version']); id(ref.resultId)
    if (ref.version !== 1 || seen.has(ref.resultId)) invalid(); seen.add(ref.resultId)
  }
}
function decision(value: unknown): void { if (value !== 'accept' && value !== 'reject') invalid() }
function kind(value: unknown): void { if (value !== 'progress' && value !== 'result') invalid() }

function assessments(value: unknown): void {
  if (!Array.isArray(value) || value.length > 256) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw); shape(item, ['edgeId', 'sourceRoundId', 'sourceNodeRevision', 'sourceDecisionId'], ['declaredValue'])
    id(item.edgeId); id(item.sourceRoundId); revision(item.sourceNodeRevision); id(item.sourceDecisionId)
    if (seen.has(item.edgeId)) invalid(); seen.add(item.edgeId)
    if (Object.hasOwn(item, 'declaredValue')) checkedJson(item.declaredValue)
  }
}
function prerequisites(value: unknown): void {
  if (!Array.isArray(value) || value.length > 256) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw); shape(item, ['edgeId', 'roundId', 'nodeRevision', 'decisionId'])
    id(item.edgeId); id(item.roundId); revision(item.nodeRevision); if (item.decisionId !== null) id(item.decisionId)
    if (seen.has(item.edgeId)) invalid(); seen.add(item.edgeId)
  }
}

function checkedJson(value: unknown): void {
  let count = 0
  const ancestors = new Set<object>()
  const visit = (item: unknown, depth: number): void => {
    if (++count > 256 || depth > 8) invalid()
    if (item === null || typeof item === 'boolean') return
    if (typeof item === 'string') { if (item.includes('\0')) invalid(); return }
    if (typeof item === 'number') { if (!Number.isFinite(item)) invalid(); return }
    if (typeof item !== 'object') return invalid()
    if (ancestors.has(item as object)) return invalid()
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return invalid()
    ancestors.add(item as object)
    if (Array.isArray(item)) item.forEach(value => visit(value, depth + 1))
    else for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (!key || key.length > 128 || key.includes('\0')) invalid()
      visit(value, depth + 1)
    }
    ancestors.delete(item as object)
  }
  visit(value, 0)
  try { if (new TextEncoder().encode(JSON.stringify(value)).length > 8 * 1024) invalid() } catch { invalid() }
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value)
}

export function checkedTaskFlow(value: unknown, mode: 'create'): TaskFlowDraft
export function checkedTaskFlow(value: unknown, mode: 'change'): TaskFlowDefinition
export function checkedTaskFlow(value: unknown, mode: 'create' | 'change'): TaskFlowDraft | TaskFlowDefinition {
  const graph = object(value); shape(graph, ['nodes', 'edges'])
  if (!Array.isArray(graph.nodes) || !graph.nodes.length || graph.nodes.length > 64 || !Array.isArray(graph.edges) || graph.edges.length > 256) return invalid()
  try { if (new TextEncoder().encode(JSON.stringify(graph)).length > 48 * 1024) invalid() } catch { invalid() }
  const nodeIds = new Set<string>()
  let requiredCount = 0
  const descriptions = ['instructions', 'inputs', 'outputs', 'completion', 'confirmation', 'join', 'deliverables']
  for (const raw of graph.nodes) {
    const node = object(raw)
    shape(node, ['nodeId', 'title', 'required', ...(mode === 'change' ? ['ownerId', 'impact'] : [])], ['nodeType', ...descriptions, ...(mode === 'create' ? ['ownerId', 'impact'] : [])])
    id(node.nodeId); text(node.title, 240)
    if (node.nodeType !== undefined && node.nodeType !== 'task-analysis') invalid()
    if (typeof node.required !== 'boolean') invalid()
    if (node.required) requiredCount++
    if (node.ownerId !== undefined && node.ownerId !== null) id(node.ownerId)
    if (mode === 'change') impact(node.impact)
    else if (node.impact !== undefined && node.impact !== 'keep') invalid()
    descriptions.filter(key => key !== 'join' && key !== 'deliverables').forEach(key => optionalText(node[key], 2048))
    if (node.deliverables !== undefined) deliverables(node.deliverables)
    if (node.join !== undefined && node.join !== 'all' && node.join !== 'any') invalid()
    if (nodeIds.has(node.nodeId)) invalid(); nodeIds.add(node.nodeId)
  }
  if (!requiredCount) invalid()
  const edgeIds = new Set<string>(), semantic = new Set<string>()
  const outgoing = new Map([...nodeIds].map(nodeId => [nodeId, [] as string[]]))
  const incoming = new Map([...nodeIds].map(nodeId => [nodeId, 0]))
  const reworks: Array<{ from: string; to: string }> = []
  for (const raw of graph.edges) {
    const edge = object(raw); shape(edge, ['from', 'to', 'kind'], ['id', 'label', 'condition'])
    id(edge.from); id(edge.to)
    if (edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) invalid()
    if (edge.id !== undefined) { id(edge.id); if (edgeIds.has(edge.id)) invalid(); edgeIds.add(edge.id) }
    optionalText(edge.label, 512)
    if (!['dependency', 'information', 'conditional', 'rework'].includes(String(edge.kind))) invalid()
    const conditional = edge.kind === 'conditional' || edge.kind === 'rework'
    if (conditional) {
      const condition = object(edge.condition); shape(condition, ['nodeId', 'output', 'equals'])
      id(condition.nodeId); workflowId(condition.output); if (condition.nodeId !== edge.from) invalid()
      checkedJson(condition.equals)
    } else if (edge.condition !== undefined) invalid()
    const key = canonicalJson({ from: edge.from, to: edge.to, kind: edge.kind, ...(conditional ? { condition: edge.condition } : {}) })
    if (semantic.has(key)) invalid(); semantic.add(key)
    if (edge.kind === 'dependency' || edge.kind === 'conditional') {
      outgoing.get(edge.from)!.push(edge.to); incoming.set(edge.to, incoming.get(edge.to)! + 1)
    } else if (edge.kind === 'rework') reworks.push({ from: edge.from, to: edge.to })
  }
  const queue = [...incoming].filter(([, n]) => n === 0).map(([key]) => key)
  let visited = 0
  while (queue.length) {
    const from = queue.shift()!; visited++
    for (const to of outgoing.get(from)!) { const count = incoming.get(to)! - 1; incoming.set(to, count); if (!count) queue.push(to) }
  }
  if (visited !== nodeIds.size) invalid()
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>(), queue = [from]
    while (queue.length) { const nodeId = queue.shift()!; if (nodeId === target) return true; if (seen.has(nodeId)) continue; seen.add(nodeId); queue.push(...outgoing.get(nodeId)!) }
    return false
  }
  for (const edge of reworks) if (!reaches(edge.to, edge.from)) invalid()
  return graph as unknown as TaskFlowDraft | TaskFlowDefinition
}

function templateRef(value: unknown, flow: TaskFlowDraft): void {
  const ref = object(value); workflowId(ref.id)
  if (ref.kind === 'draft-snapshot') { shape(ref, ['kind', 'id', 'snapshotId', 'manifestSha256', 'nodeMapping']); id(ref.snapshotId) }
  else if (ref.kind === 'project') { shape(ref, ['kind', 'id', 'version', 'manifestSha256', 'nodeMapping']); if (typeof ref.version !== 'string' || ref.version.length > 32 || !/^[1-9]\d*$/.test(ref.version)) invalid() }
  else { shape(ref, ref.kind === 'shared' ? ['kind', 'id', 'version', 'manifestSha256', 'nodeMapping'] : ['id', 'version', 'manifestSha256', 'nodeMapping']); if (typeof ref.version !== 'string' || ref.version.length > 128 || !/^\d+\.\d+\.\d+$/.test(ref.version)) invalid() }
  if (typeof ref.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.manifestSha256)
    || !Array.isArray(ref.nodeMapping) || !ref.nodeMapping.length || ref.nodeMapping.length > 64) invalid()
  const sources = new Set<string>(), targets = new Set<string>()
  for (const raw of ref.nodeMapping as unknown[]) {
    const mapping = object(raw); shape(mapping, ['templateNodeId', 'nodeId']); workflowId(mapping.templateNodeId); id(mapping.nodeId)
    if (sources.has(mapping.templateNodeId) || targets.has(mapping.nodeId)) invalid()
    sources.add(mapping.templateNodeId); targets.add(mapping.nodeId)
  }
  if (targets.size !== flow.nodes.length || flow.nodes.some(node => !targets.has(node.nodeId))) invalid()
}

function checkPriority(value: unknown, allowNull = false): void {
  if (allowNull && value === null) return
  if (value !== 'p0' && value !== 'p1' && value !== 'p2' && value !== 'p3') invalid()
}
function checkDeliveryDate(value: unknown, allowNull = false): void {
  if (allowNull && value === null) return
  if (typeof value !== 'string' || !isValidIsoCalendarDate(value)) invalid()
}
function checkLabels(value: unknown): void {
  if (!Array.isArray(value) || value.length > 20) return invalid()
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item !== item.trim() || item.length > 40 || [...item].some(ch => ch.charCodeAt(0) < 32)) invalid()
    if (seen.has(item)) invalid()
    seen.add(item)
  }
}
function checkPrimaryDomain(value: unknown): void {
  if (value === null) return
  id(value)
}
function checkDomainKeys(value: unknown, max: number, min = 0): void {
  if (!Array.isArray(value) || value.length < min || value.length > max) return invalid()
  const seen = new Set<string>()
  for (const item of value) {
    id(item)
    if (seen.has(item)) invalid()
    seen.add(item)
  }
}

const EXTERNAL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const EXTERNAL_TONES = new Set<string>(['neutral', 'info', 'warning', 'error', 'success'])

function safeHttpUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 2048 || [...trimmed].some(ch => ch.charCodeAt(0) < 32) || !URL.canParse(trimmed)) return ''
  const parsed = new URL(trimmed)
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : ''
}

export function checkedSourceMappingHints(raw: unknown): SourceMappingHints {
  const row = object(raw)
  shape(row, [], ['priority', 'deliveryDate', 'labels', 'typeKey'])
  const output: SourceMappingHints = {}
  if (row.priority !== undefined) { checkPriority(row.priority); output.priority = row.priority as TaskPriority }
  if (row.deliveryDate !== undefined) { checkDeliveryDate(row.deliveryDate); output.deliveryDate = row.deliveryDate as string }
  if (row.labels !== undefined) { checkLabels(row.labels); output.labels = [...(row.labels as string[])] }
  if (row.typeKey !== undefined) {
    if (typeof row.typeKey !== 'string' || !EXTERNAL_KEY_RE.test(row.typeKey.trim())) invalid()
    output.typeKey = (row.typeKey as string).trim()
  }
  return output
}

export function checkedTaskExternalSourceProjection(raw: unknown): TaskExternalSourceProjection {
  const row = object(raw)
  shape(row, ['providerId', 'providerName', 'kind', 'externalKey', 'identityKey', 'url', 'facets', 'observedAt'], ['externalState', 'externalStateTone'])
  const reqStr = (field: string, max: number) => {
    const val = typeof row[field] === 'string' ? (row[field] as string).trim() : ''
    if (!val || val.length > max || [...val].some(ch => ch.charCodeAt(0) < 32)) invalid()
    return val
  }
  const providerId = reqStr('providerId', 64)
  if (!EXTERNAL_KEY_RE.test(providerId)) invalid()
  const providerName = reqStr('providerName', 64)
  const kind = reqStr('kind', 64)
  const externalKey = reqStr('externalKey', 128)
  const identityKey = reqStr('identityKey', 512)
  const url = safeHttpUrl(row.url)
  if (!url) invalid()
  const observedAt = reqStr('observedAt', 64)
  if (!Number.isFinite(Date.parse(observedAt))) invalid()
  let externalState: string | undefined
  if (row.externalState !== undefined) {
    const rawState = row.externalState
    if (typeof rawState !== 'string' || rawState.length > 64 || [...rawState].some(ch => ch.charCodeAt(0) < 32)) return invalid()
    externalState = rawState.trim() || undefined
  }
  let externalStateTone: ExternalSourceFacetTone | undefined
  if (row.externalStateTone !== undefined) {
    if (typeof row.externalStateTone !== 'string' || !EXTERNAL_TONES.has(row.externalStateTone)) invalid()
    externalStateTone = row.externalStateTone as ExternalSourceFacetTone
  }
  let facets: TaskSourceFacet[]
  try {
    facets = checkedExternalSourceFacets(row.facets, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 400)
  } catch {
    return invalid()
  }
  return {
    providerId,
    providerName,
    kind,
    externalKey,
    identityKey,
    url,
    ...(externalState ? { externalState } : {}),
    ...(externalStateTone ? { externalStateTone } : {}),
    facets,
    observedAt,
  }
}

export function checkedTaskKernelCommand(value: unknown): TaskKernelCommand {
  const v = object(value)
  try { if (new TextEncoder().encode(JSON.stringify(v)).length > 60 * 1024) invalid() } catch { invalid() }
  if (v.contractVersion !== 1 || typeof v.action !== 'string' || !actions.has(v.action)) return invalid()
  const action = v.action
  const required = ['contractVersion', 'action', 'scope', ...(writes.has(action) ? ['operationId'] : []), ...(nodeExpected.has(action) || taskExpected.has(action) ? ['expected'] : []), ...(!noInput.has(action) ? ['input'] : [])]
  shape(v, required)
  if (writes.has(action)) id(v.operationId)
  const scope = object(v.scope)
  shape(scope, projectScope.has(action) ? ['projectId'] : nodeScope.has(action) ? ['projectId', 'taskId', 'nodeId'] : ['projectId', 'taskId'])
  Object.values(scope).forEach(id)
  if (nodeExpected.has(action) || taskExpected.has(action)) {
    const expected = object(v.expected)
    shape(expected, nodeExpected.has(action) ? ['taskRevision', 'nodeRevision', 'roundId'] : ['taskRevision'])
    revision(expected.taskRevision)
    if (nodeExpected.has(action)) { revision(expected.nodeRevision); id(expected.roundId) }
  }
  if (noInput.has(action)) return v as TaskKernelCommand
  const input = object(v.input)
  switch (action) {
    case 'task.overview.summary':
      shape(input, [], ['today'])
      if (input.today !== undefined) checkDeliveryDate(input.today)
      break
    case 'task.list':
      shape(input, ['limit'], ['cursor', 'purpose', 'templateId', 'query', 'status', 'statuses', 'ownerId', 'ownerIds', 'participantId', 'includePersonalWork', 'priorities', 'typeKeys', 'labels', 'labelMatch', 'domainKeys', 'deliveryDateState', 'deliveryDateFrom', 'deliveryDateTo', 'today', 'sourceProviderId', 'sourceFacets', 'includeSourceHistory', 'triageOnly', 'view', 'sortBy', 'sortDir', 'includeFacets']); limit(input.limit); if (input.cursor !== undefined) cursor(input.cursor)
      if (input.includePersonalWork !== undefined && (input.includePersonalWork !== true || Number(input.limit) > 20 || input.participantId === undefined)) invalid()
      if (input.participantId !== undefined) id(input.participantId)
      if (input.purpose !== undefined && input.purpose !== 'ordinary' && input.purpose !== 'template-trial') invalid(); if (input.templateId !== undefined) { text(input.templateId, 128); if (input.purpose !== 'template-trial') invalid() }
      if (input.query !== undefined) text(input.query, 240); if (input.ownerId !== undefined) id(input.ownerId); if (input.status !== undefined && !['not-started', 'in-progress', 'completed', 'cancelled'].includes(String(input.status))) invalid()
      if (input.statuses !== undefined) { if (!Array.isArray(input.statuses) || !input.statuses.length || input.statuses.length > 4 || new Set(input.statuses).size !== input.statuses.length || input.statuses.some(s => !['not-started', 'in-progress', 'completed', 'cancelled'].includes(String(s)))) invalid() }
      if (input.ownerIds !== undefined) { if (!Array.isArray(input.ownerIds) || !input.ownerIds.length || input.ownerIds.length > 32 || new Set(input.ownerIds).size !== input.ownerIds.length) invalid(); for (const o of input.ownerIds as unknown[]) if (o !== 'unassigned') id(o) }
      if (input.priorities !== undefined) { if (!Array.isArray(input.priorities) || !input.priorities.length || input.priorities.length > 5 || new Set(input.priorities).size !== input.priorities.length || input.priorities.some(p => !['p0', 'p1', 'p2', 'p3', 'none'].includes(String(p)))) invalid() }
      if (input.typeKeys !== undefined) { if (!Array.isArray(input.typeKeys) || !input.typeKeys.length || input.typeKeys.length > 32 || new Set(input.typeKeys).size !== input.typeKeys.length) invalid(); (input.typeKeys as unknown[]).forEach(id) }
      if (input.labels !== undefined) { checkLabels(input.labels); if (!(input.labels as unknown[]).length) invalid() }
      if (input.labelMatch !== undefined && input.labelMatch !== 'any' && input.labelMatch !== 'all') invalid()
      if (input.domainKeys !== undefined) checkDomainKeys(input.domainKeys, 32, 1)
      if (input.deliveryDateState !== undefined && !['overdue', 'today', 'this-week', 'unscheduled'].includes(String(input.deliveryDateState))) invalid()
      if (input.deliveryDateFrom !== undefined) checkDeliveryDate(input.deliveryDateFrom)
      if (input.deliveryDateTo !== undefined) checkDeliveryDate(input.deliveryDateTo)
      if (input.deliveryDateFrom && input.deliveryDateTo && String(input.deliveryDateFrom) > String(input.deliveryDateTo)) invalid()
      if (input.today !== undefined) checkDeliveryDate(input.today)
      if (input.sourceProviderId !== undefined) id(input.sourceProviderId)
      if (input.sourceFacets !== undefined) {
        if (!Array.isArray(input.sourceFacets) || !input.sourceFacets.length || input.sourceFacets.length > 5) invalid()
        for (const raw of input.sourceFacets as unknown[]) {
          const item = object(raw); shape(item, ['key', 'value']); id(item.key); text(item.value, 256)
        }
      }
      if (input.includeSourceHistory !== undefined && typeof input.includeSourceHistory !== 'boolean') invalid()
      if (input.triageOnly !== undefined && typeof input.triageOnly !== 'boolean') invalid()
      if (input.view !== undefined && input.view !== 'active' && input.view !== 'done') invalid()
      if (input.sortBy !== undefined && !['default', 'priority', 'deliveryDate', 'updatedAt', 'createdAt', 'displayKey'].includes(String(input.sortBy))) invalid()
      if (input.sortDir !== undefined && input.sortDir !== 'asc' && input.sortDir !== 'desc') invalid()
      if (input.includeFacets !== undefined && typeof input.includeFacets !== 'boolean') invalid()
      break
    case 'node.list':
      shape(input, ['limit'], ['cursor', 'query', 'ownerId', 'state']); limit(input.limit); if (input.cursor !== undefined) cursor(input.cursor)
      if (input.query !== undefined) text(input.query, 240); if (input.ownerId !== undefined) id(input.ownerId); if (input.state !== undefined && !['pending', 'in-progress', 'recheck', 'completed', 'not-applicable'].includes(String(input.state))) invalid(); break
    case 'task.requests.list': case 'task.decisions.list':
      shape(input, ['limit'], ['cursor', 'query', 'actorId', 'nodeId', 'createdFrom', 'createdBefore', 'order', 'kind', ...(action === 'task.requests.list' ? ['status'] : ['active'])]); limit(input.limit); if (input.cursor !== undefined) cursor(input.cursor)
      historyFilter(input); if (input.kind !== undefined) text(input.kind, 80)
      if (input.status !== undefined && !['pending', 'accepted', 'rejected'].includes(String(input.status)) || input.active !== undefined && typeof input.active !== 'boolean') invalid(); break
    case 'task.request.get':
      shape(input, ['requestId']); id(input.requestId); break
    case 'task.decision.get':
      shape(input, ['decisionId']); id(input.decisionId); break
    case 'operation.get':
      shape(input, ['operationId']); id(input.operationId); break
    case 'task.flow.get': case 'task.requirements.get':
      shape(input, [], ['revision']); if (input.revision !== undefined) revision(input.revision); break
    case 'task.type.preview':
      shape(input, ['typeKey']); id(input.typeKey); break
    case 'task.type.change': case 'task.type.propose': {
      shape(input, ['typeKey', 'reason', ...(action === 'task.type.propose' ? ['proposalId'] : [])], ['configuration', 'defaultTemplate'])
      id(input.typeKey); text(input.reason, 2000); if (action === 'task.type.propose') id(input.proposalId)
      if (input.configuration !== undefined) {
        const basis = object(input.configuration); shape(basis, ['projectRevision', 'source', 'typeRevision', 'template'])
        if (!Number.isSafeInteger(basis.projectRevision) || Number(basis.projectRevision) < 0 || !['project', 'builtin', 'project-template'].includes(String(basis.source))) invalid()
        revision(basis.typeRevision)
        const fixed = object(basis.template); shape(fixed, ['id', 'version', 'manifestSha256']); workflowId(fixed.id)
        if (typeof fixed.version !== 'string' || fixed.version.length > 128 || !(basis.source === 'project-template' ? /^[1-9]\d*$/.test(fixed.version) : /^\d+\.\d+\.\d+$/.test(fixed.version)) || typeof fixed.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fixed.manifestSha256)) invalid()
      }
      if (input.defaultTemplate !== undefined) {
        if (input.configuration === undefined) invalid()
        const change = object(input.defaultTemplate); shape(change, ['expectedNodes', 'expectedChangeSequence'], ['confirmRetirement']); nodeBasis(change.expectedNodes)
        if (!Number.isSafeInteger(change.expectedChangeSequence) || Number(change.expectedChangeSequence) < 0 || change.confirmRetirement !== undefined && typeof change.confirmRetirement !== 'boolean') invalid()
      }
      break
    }
    case 'node.get':
      shape(input, [], ['roundId']); if (input.roundId !== undefined) id(input.roundId); break
    case 'task.parts.get':
      shape(input, ['nodeIds']); ids(input.nodeIds, 1); break
    case 'task.changes.list':
      shape(input, ['cursor', 'limit']); cursor(input.cursor); limit(input.limit); break
    case 'content.list':
      shape(input, ['kind', 'limit'], ['cursor', 'query', 'actorId', 'nodeId', 'createdFrom', 'createdBefore', 'order']); kind(input.kind); limit(input.limit); if (input.cursor !== undefined) cursor(input.cursor); historyFilter(input); break
    case 'content.get':
      shape(input, ['kind', 'id'], ['version']); kind(input.kind); id(input.id); if (input.version !== undefined && input.version !== 1) invalid(); break
    case 'task.create': {
      shape(input, ['title', 'goal', 'completionCriteria'], ['scope', 'purpose', 'typeKey', 'templateId', 'templateRef', 'trialBasis', 'flow', 'nodeId', 'nodeTitle', 'ownerId', 'priority', 'deliveryDate', 'labels', 'primaryDomain', 'relatedDomains'])
      text(input.title, 240); text(input.goal, 8000); text(input.completionCriteria, 8000); optionalText(input.scope, 8000)
      if (input.priority !== undefined) checkPriority(input.priority, true)
      if (input.deliveryDate !== undefined) checkDeliveryDate(input.deliveryDate, true)
      if (input.labels !== undefined) checkLabels(input.labels)
      if (input.primaryDomain !== undefined) checkPrimaryDomain(input.primaryDomain)
      if (input.relatedDomains !== undefined) checkDomainKeys(input.relatedDomains, 16, 0)
      if (input.purpose !== undefined && input.purpose !== 'ordinary' && input.purpose !== 'template-trial') invalid()
      if (input.typeKey !== undefined) id(input.typeKey)
      if (input.templateId !== undefined) {
        workflowId(input.templateId)
        if (input.templateRef !== undefined || input.flow !== undefined || input.nodeId !== undefined || input.nodeTitle !== undefined || input.purpose === 'template-trial') invalid()
      }
      if (input.ownerId !== undefined) id(input.ownerId)
      if (input.flow !== undefined) {
        if (input.nodeId !== undefined || input.nodeTitle !== undefined) invalid()
        const flow = checkedTaskFlow(input.flow, 'create')
        if (input.templateRef !== undefined) { templateRef(input.templateRef, flow); if (object(input.templateRef).kind === 'draft-snapshot' && input.purpose !== 'template-trial') invalid() }
      } else {
        if (input.templateRef !== undefined || input.purpose === 'template-trial') invalid()
        if (input.nodeId !== undefined || input.nodeTitle !== undefined) { id(input.nodeId); text(input.nodeTitle, 240) }
        if (input.ownerId !== undefined) id(input.ownerId)
      }
      if (input.purpose === 'template-trial') {
        if (input.templateRef === undefined || input.trialBasis === undefined) invalid()
        const basis = object(input.trialBasis); shape(basis, ['participantIds', 'materials', 'directory'], ['restart', 'files', 'materialFiles']); ids(basis.participantIds, 1); if (input.flow !== undefined && (object(input.flow).nodes as Array<Record<string, unknown>>).some(node => node.ownerId && !(basis.participantIds as string[]).includes(String(node.ownerId)))) invalid()
        if (!Array.isArray(basis.materials) || basis.materials.length > 20) invalid(); for (const item of basis.materials as unknown[]) text(item, 2000)
        for (const group of ['files', 'materialFiles'] as const) if (basis[group] !== undefined) {
          if (!Array.isArray(basis[group]) || (basis[group] as unknown[]).length > 20) invalid()
          for (const raw of basis[group] as unknown[]) checkedTaskTrialFile(raw, group)
        }
        if ((basis.materials as unknown[]).length + (Array.isArray(basis.materialFiles) ? basis.materialFiles.length : 0) > 20) invalid()
        if (basis.restart !== undefined) { const restart = object(basis.restart); shape(restart, ['sourceTaskId', 'sourceNodeId', 'sourceFlowRevision', 'sourceRequirementRevision', 'adoptedInputs', 'adoptedResults']); id(restart.sourceTaskId); id(restart.sourceNodeId); revision(restart.sourceFlowRevision); revision(restart.sourceRequirementRevision); ids(restart.adoptedInputs, 1); if (!Array.isArray(restart.adoptedResults) || restart.adoptedResults.length > 128) invalid(); for (const raw of restart.adoptedResults as unknown[]) { const result = object(raw); shape(result, ['nodeId', 'resultId', 'version']); id(result.nodeId); id(result.resultId); if (result.version !== 1) invalid() } }
        if (basis.directory !== null) { const directory = object(basis.directory); shape(directory, ['bindingId', 'expectedRevision', 'selectionRevision']); id(directory.bindingId); revision(directory.expectedRevision); if (!Number.isSafeInteger(directory.selectionRevision) || Number(directory.selectionRevision) < 0) invalid() }
      } else if (input.trialBasis !== undefined) invalid()
      break
    }
    case 'task.attributes.update': {
      shape(input, [], ['priority', 'deliveryDate', 'labels', 'primaryDomain', 'relatedDomains'])
      if (!Object.keys(input).length) invalid()
      if (Object.hasOwn(input, 'priority')) checkPriority(input.priority, true)
      if (Object.hasOwn(input, 'deliveryDate')) checkDeliveryDate(input.deliveryDate, true)
      if (Object.hasOwn(input, 'labels')) checkLabels(input.labels)
      if (Object.hasOwn(input, 'primaryDomain')) checkPrimaryDomain(input.primaryDomain)
      if (Object.hasOwn(input, 'relatedDomains')) checkDomainKeys(input.relatedDomains, 16, 0)
      break
    }
    case 'task.external.import': {
      shape(input, ['title', 'externalSource'], ['mappingHints', 'priority', 'deliveryDate', 'labels', 'templateId', 'typeKey', 'ownerId'])
      text(input.title, 240)
      checkedTaskExternalSourceProjection(input.externalSource)
      if (input.mappingHints !== undefined) checkedSourceMappingHints(input.mappingHints)
      if (Object.hasOwn(input, 'priority')) checkPriority(input.priority, true)
      if (Object.hasOwn(input, 'deliveryDate')) checkDeliveryDate(input.deliveryDate, true)
      if (Object.hasOwn(input, 'labels')) checkLabels(input.labels)
      if (input.templateId !== undefined) workflowId(input.templateId)
      if (input.typeKey !== undefined) id(input.typeKey)
      if (input.ownerId !== undefined && input.ownerId !== null) id(input.ownerId)
      break
    }
    case 'task.owner.transfer':
      shape(input, ['ownerId', 'reason']); id(input.ownerId); text(input.reason, 2000); break
    case 'task.nodes.assign':
      shape(input, ['ownerId', 'reason', 'expectedNodes']); if (input.ownerId !== null) id(input.ownerId); text(input.reason, 2000); nodeBasis(input.expectedNodes); break
    case 'node.assign':
      shape(input, ['ownerId', 'reason']); if (input.ownerId !== null) id(input.ownerId); text(input.reason, 2000); break
    case 'node.start':
      shape(input, []); break
    case 'node.complete':
      analysisConfirmation(input.analysisConfirmation);
      if (input.waivedDeliverables !== undefined) waivedDeliverables(input.waivedDeliverables)
      shape(input, ['resultRefs', 'reason'], ['taskGoalAchieved', 'analysisConfirmation', 'waivedDeliverables']); resultRefs(input.resultRefs); text(input.reason, 2000); if (input.taskGoalAchieved !== undefined && typeof input.taskGoalAchieved !== 'boolean') invalid(); break
    case 'node.applicability.decide':
      shape(input, ['decisionId', 'verdict', 'reason', 'prerequisites', 'assessments'], ['taskGoalAchieved']); id(input.decisionId); text(input.reason, 2000)
      if (input.taskGoalAchieved !== undefined && typeof input.taskGoalAchieved !== 'boolean') invalid()
      if (input.verdict !== 'applicable' && input.verdict !== 'not-applicable') invalid()
      prerequisites(input.prerequisites); assessments(input.assessments); break
    case 'progress.append': case 'result.submit':
      shape(input, [action === 'progress.append' ? 'entryId' : 'resultId', 'roundId', 'text', 'requirementRevision', 'flowRevision'])
      id(action === 'progress.append' ? input.entryId : input.resultId); id(input.roundId); text(input.text, 16000); revision(input.requirementRevision); revision(input.flowRevision); break
    case 'node.action.request':
      analysisConfirmation(input.analysisConfirmation);
      if (input.analysisConfirmation !== undefined && input.kind !== 'complete') invalid();
      shape(input, ['requestId', 'kind', 'reason'], ['resultRefs', 'taskGoalAchieved', 'analysisConfirmation']); id(input.requestId); text(input.reason, 2000)
      if (input.taskGoalAchieved !== undefined && (input.kind !== 'complete' || typeof input.taskGoalAchieved !== 'boolean')) invalid()
      if (input.kind === 'complete') resultRefs(input.resultRefs)
      else if (!['start', 'reopen'].includes(String(input.kind)) || input.resultRefs !== undefined) invalid()
      break
    case 'node.action.decide': case 'task.action.decide':
      analysisConfirmation(input.analysisConfirmation);
      if (action === 'node.action.decide' && input.waivedDeliverables !== undefined) waivedDeliverables(input.waivedDeliverables)
      shape(input, ['requestId', 'decision', 'reason'], action === 'node.action.decide' ? ['taskGoalAchieved', 'analysisConfirmation', 'waivedDeliverables'] : []); id(input.requestId); decision(input.decision); text(input.reason, 2000); if (input.taskGoalAchieved !== undefined && typeof input.taskGoalAchieved !== 'boolean') invalid(); break
    case 'task.cancel': case 'node.reopen':
      shape(input, ['reason']); text(input.reason, 2000); break
    case 'task.reopen':
      shape(input, ['reason', 'nodeIds']); text(input.reason, 2000); ids(input.nodeIds, 1); break
    case 'task.action.request':
      shape(input, ['requestId', 'kind', 'reason'], ['nodeIds']); id(input.requestId); text(input.reason, 2000)
      if (input.kind === 'reopen') ids(input.nodeIds, 1)
      else if (input.kind !== 'cancel' || input.nodeIds !== undefined) invalid()
      break
    case 'task.requirements.apply': case 'task.requirements.propose':
      shape(input, ['goal', 'completionCriteria', 'reason', 'expectedNodes', ...(action.endsWith('.propose') ? ['proposalId'] : [])], ['scope', 'impacts'])
      text(input.goal, 8000); optionalText(input.scope, 8000); text(input.completionCriteria, 8000); text(input.reason, 2000); nodeBasis(input.expectedNodes); if (input.impacts !== undefined) impacts(input.impacts); if (action.endsWith('.propose')) id(input.proposalId); break
    case 'task.flow.apply': case 'task.flow.propose': {
      shape(input, ['nodes', 'edges', 'reason', 'expectedNodes', ...(action.endsWith('.propose') ? ['proposalId'] : [])], action === 'task.flow.apply' ? ['taskGoalAchieved'] : []); text(input.reason, 2000); nodeBasis(input.expectedNodes)
      if (input.taskGoalAchieved !== undefined && typeof input.taskGoalAchieved !== 'boolean') invalid()
      if (action.endsWith('.propose')) id(input.proposalId)
      checkedTaskFlow({ nodes: input.nodes, edges: input.edges }, 'change')
      break
    }
    case 'task.change.decide':
      shape(input, ['proposalId', 'decision', 'reason'], ['taskGoalAchieved']); id(input.proposalId); decision(input.decision); text(input.reason, 2000); if (input.taskGoalAchieved !== undefined && typeof input.taskGoalAchieved !== 'boolean') invalid(); break
    default: return invalid()
  }
  return v as TaskKernelCommand
}

export function requireTaskAnalysisFlow(flow: {nodes: Array<{nodeId: string; title: string; nodeType?: 'task-analysis'; required: boolean; join?: 'all' | 'any'}>; edges: Array<{from: string; to: string; kind: string}>}): void {
  const analysis = flow.nodes.filter(node => node.nodeType === 'task-analysis')
  const deps = flow.edges.filter(edge => edge.kind === 'dependency' || edge.kind === 'conditional')
  const roots = flow.nodes.filter(node => !deps.some(edge => edge.to === node.nodeId))
  if (analysis.length !== 1 || !analysis[0].required || (analysis[0].join ?? 'all') !== 'all' || roots.length !== 1 || roots[0].nodeId !== analysis[0].nodeId) {
    throw new Error('任务流需要唯一、必需且无前置依赖的 task-analysis 首节点；后续节点通过依赖或条件关系连接。')
  }
}

function deliverables(value: unknown): void {
  if (!Array.isArray(value) || value.length > 32) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw)
    shape(item, ['key', 'name', 'kind', 'required', 'description'], ['waivable'])
    workflowId(item.key); text(item.name, 240); text(item.description, 1000)
    if (item.kind !== 'material' || typeof item.required !== 'boolean' || item.waivable !== undefined && typeof item.waivable !== 'boolean') invalid()
    if (seen.has(item.key)) invalid(); seen.add(item.key)
  }
}
function waivedDeliverables(value: unknown): void {
  if (!Array.isArray(value) || value.length > 32) return invalid()
  const seen = new Set<string>()
  for (const raw of value) {
    const item = object(raw)
    shape(item, ['key', 'reason'])
    workflowId(item.key); text(item.reason, 500)
    if (seen.has(item.key)) invalid(); seen.add(item.key)
  }
}
function analysisConfirmation(value: unknown): void {
  if (value === undefined) return
  const declaration = object(value); shape(declaration, ['flowRevision'])
  if (!Number.isSafeInteger(declaration.flowRevision) || Number(declaration.flowRevision) < 1) invalid()
}

export function taskRestartSelection(flow: {nodes: Array<{nodeId:string;nodeType?:string;join?:'all'|'any'}>;edges: Array<{id?:string;from:string;to:string;kind:string;label?:string;condition?:unknown}>}, selected: string) {
  const nodeIds = new Set([selected]); let changed = true
  while (changed) { changed = false; for (const edge of flow.edges) if (['dependency','conditional'].includes(edge.kind) && nodeIds.has(edge.from) && !nodeIds.has(edge.to)) { nodeIds.add(edge.to); changed = true } }
  const analysis = flow.nodes.find(node => node.nodeType === 'task-analysis')
  if (analysis) nodeIds.add(analysis.nodeId)
  for (const node of flow.nodes) {
    if (!nodeIds.has(node.nodeId) || node.nodeId === selected) continue
    const prerequisites = flow.edges.filter(edge => edge.to === node.nodeId && ['dependency','conditional'].includes(edge.kind))
    const missing = prerequisites.filter(edge => !nodeIds.has(edge.from))
    const retainedUnconditional = prerequisites.some(edge => nodeIds.has(edge.from) && edge.kind === 'dependency')
    if (missing.length && !(node.join === 'any' && retainedUnconditional)) throw new Error(`重跑无法证明节点 ${node.nodeId} 的前置 ${missing.map(edge => edge.from).join('、')} 满足；请从覆盖这些前置的更早节点（如任务分析）重跑。`)
  }
  const edges = flow.edges.filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to)).map(edge => ({...edge}))
  if (analysis && analysis.nodeId !== selected && !edges.some(edge => edge.from === analysis.nodeId && edge.to === selected && ['dependency','conditional'].includes(edge.kind))) {
    let id = 'analysis-restart', suffix = 0
    while (flow.edges.some(edge => edge.id === id)) id = `analysis-restart-${++suffix}`
    edges.push({id,from:analysis.nodeId,to:selected,kind:'dependency',label:'重跑前确认任务分析'})
  }
  return {nodeIds,edges}
}
