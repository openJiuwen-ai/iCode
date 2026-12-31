// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, returnWrite, tableName, rowLock, jsonField } from './portable.js'
import type { PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { BLUEPRINT_OTHER_DOMAIN_KEY, hasProjectCapability, isProjectCapabilityKey, type ProjectAccess, type ProjectBlueprintRead } from '@icode-teams/plugin-sdk/foundation/workspace'

const BLUEPRINT_OTHER_DOMAIN_LABEL = '其他' as const
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { fail } from './store.js'
import type { DeliverableWaiver, NodeDeliverableSpec, SourceMappingHints, TaskDefaultTemplateChange, TaskDeliveryDateState, TaskExternalSourceProjection, TaskListView, TaskPriority, TaskSortBy, TaskTemplateRef, TaskTrialBasis, TaskTypeConfiguration, TaskTypeConfigurationBasis } from '../../contracts/task-kernel.js'

export type Tx = PluginDatabaseTransaction
export type KernelAccess = ProjectAccess
export interface KernelScope { projectId: string; taskId?: string; nodeId?: string }
export interface KernelExpected { taskRevision: number; nodeRevision?: number; roundId?: string }
export interface ResultRef { resultId: string; version: number }
export type Impact = 'keep' | 'recheck' | 'new-round'
export interface FlowCondition { nodeId:string; output:string; equals:unknown }
export interface FlowEdge { id?:string; from:string; to:string; kind:'dependency'|'information'|'conditional'|'rework'; label?:string; condition?:FlowCondition }
export interface FlowNode { nodeType?: 'task-analysis'; nodeId:string; title:string; required:boolean; ownerId:string|null; impact:'keep'|'recheck'|'new-round'; join?:'all'|'any'; instructions?:string; inputs?:string; outputs?:string; deliverables?:NodeDeliverableSpec[]; completion?:string; confirmation?:string }
export interface NodeBasis { nodeId: string; nodeRevision: number; roundId: string }
export interface ConditionAssessment { edgeId:string; sourceRoundId:string; sourceNodeRevision:number; sourceDecisionId:string; declaredValue?:unknown }
export interface PrerequisiteBasis { edgeId:string; roundId:string; nodeRevision:number; decisionId:string|null }
export type TemplateReference = TaskTemplateRef
export interface KernelInput {
  participantId?: string
  includePersonalWork?: true
  title: string; goal: string; scope?: string; completionCriteria: string; nodeId: string; nodeTitle: string; ownerId?: string | null
  purpose?: 'ordinary' | 'template-trial'; trialBasis?: TaskTrialBasis; templateId?: string; typeKey?: string; templateRef?: TemplateReference; flow?: {nodes:FlowNode[];edges:FlowEdge[]}
  configuration?: TaskTypeConfigurationBasis; defaultTemplate?: TaskDefaultTemplateChange
  typeConfiguration?: TaskTypeConfiguration
  text: string; entryId: string; resultId: string; roundId: string; requirementRevision: number; flowRevision: number
  resultRefs: ResultRef[]; reason: string; requestId: string; decisionId: string; proposalId: string; kind: string; decision: 'accept' | 'reject'; verdict:'applicable'|'not-applicable'; assessments:ConditionAssessment[]; prerequisites:PrerequisiteBasis[]
  taskGoalAchieved?: boolean
  analysisConfirmation?: { flowRevision: number }
  waivedDeliverables?: DeliverableWaiver[]
  nodeIds: string[]; nodes: FlowNode[]; edges: FlowEdge[]; expectedNodes: NodeBasis[]; impacts: Array<{ nodeId: string; impact: Impact }>
  limit: number; cursor?: string; id: string; version?: number; revision?: number
  query?: string; status?: string; statuses?: string[]; ownerIds?: string[]; priorities?: Array<TaskPriority | 'none'>; typeKeys?: string[]; labels?: string[]; labelMatch?: 'any' | 'all'; domainKeys?: string[]
  deliveryDateState?: TaskDeliveryDateState; deliveryDateFrom?: string; deliveryDateTo?: string; today?: string
  sourceProviderId?: string; sourceFacets?: Array<{ key: string; value: string }>; includeSourceHistory?: boolean; triageOnly?: boolean; view?: TaskListView
  sortBy?: TaskSortBy; sortDir?: 'asc' | 'desc'; includeFacets?: boolean
  priority?: TaskPriority | null; deliveryDate?: string | null; primaryDomain?: string | null; relatedDomains?: string[]; externalSource?: TaskExternalSourceProjection; mappingHints?: SourceMappingHints
  state?: string; actorId?: string; createdFrom?: string; createdBefore?: string; order?: 'newest' | 'oldest'; active?: boolean
}
export interface KernelCommand { contractVersion: 1; action: string; scope: KernelScope; expected?: KernelExpected; input?: KernelInput; operationId?: string }
export interface TaskRow { classification_source?: string | null; id: string; project_id: string; display_key: string | null; title: string; owner_id: string | null; purpose:'ordinary'|'template-trial'; type_key:string; type_name:string; template_ref:TemplateReference|null; revision: number; requirement_revision: number; flow_revision: number; policy_revision: number; adopted_template_revision: number; cycle: number; status: 'not-started' | 'in-progress' | 'completed' | 'cancelled'; started: boolean; priority: TaskPriority | null; delivery_date: string | null; labels: string[]; primary_domain: string | null; related_domains: string[]; external_source: TaskExternalSourceProjection | null; source_history: boolean; source_sync: boolean; active_decision_id: string | null; created_by: string; created_at: Date; updated_at: Date }
export interface NodeRow { task_id: string; node_id: string; title: string; owner_id: string | null; required: boolean; active: boolean; revision: number; round_id: string; round_no: number; cycle: number; state: 'pending' | 'in-progress' | 'recheck' | 'completed' | 'not-applicable'; decision_id: string | null; applicability_decision_id:string|null; previous_state:'pending'|'in-progress'|'recheck'|null }
export interface RequestRow { id: string; kind: string; node_id: string | null; round_id: string | null; task_revision: number; node_revision: number | null; body: KernelInput; actor_id: string; status: 'pending' | 'accepted' | 'rejected' }
export const bad = (status: number, code: string, message: string): never => fail(status, message, code)

export async function projectAccess(peer: CallBusinessPlugin, subject: string, projectId: string): Promise<KernelAccess> {
  const value = await peer('project-management-server', { action: 'project.access.resolve', projectId }) as KernelAccess
  if (!value || value.contractVersion !== 1 || value.subject !== subject || value.projectId !== projectId || !Number.isSafeInteger(value.projectRevision) || value.projectRevision<1
    || !Number.isSafeInteger(value.membershipRevision) || value.membershipRevision<0 || typeof value.teamId!=='string' || !value.teamId || !['team','public'].includes(value.visibility)
    || !['member','public'].includes(value.access) || !value.permissions || value.permissions.read !== true
    || typeof value.permissions.contribute !== 'boolean' || typeof value.permissions.manage !== 'boolean' || typeof value.permissions.loadContext !== 'boolean'
    || !Number.isSafeInteger(value.rolesRevision) || value.rolesRevision<0 || !Array.isArray(value.capabilities) || !value.capabilities.every(isProjectCapabilityKey)
    || typeof value.businessOwnerId !== 'string' || !value.businessOwnerId
    || value.access === 'public' && (value.visibility!=='public' || value.membershipRevision!==0 || value.capabilities.length>0 || value.permissions.contribute || value.permissions.manage || value.permissions.loadContext)
    || value.access === 'member' && (!value.permissions.contribute || !value.permissions.loadContext || value.permissions.manage !== value.capabilities.includes('project.manage'))) return bad(503, 'dependency-unavailable', 'invalid project access response')
  return value
}
export async function checkMembers(peer: CallBusinessPlugin, projectId: string, subject: string, memberIds: string[]): Promise<void> {
  if (!memberIds.length) return
  const value = await peer('project-management-server', { action: 'project.members.check', projectId, memberIds }) as { contractVersion: number; subject: string; projectId: string; projectRevision:number; membershipRevision:number; members: Array<{userId:string;eligible:boolean}> }
  if (!value || value.contractVersion !== 1 || value.subject !== subject || value.projectId !== projectId || !Number.isSafeInteger(value.projectRevision) || value.projectRevision<1 || !Number.isSafeInteger(value.membershipRevision) || value.membershipRevision<0 || !Array.isArray(value.members)
    || value.members.length !== memberIds.length || value.members.some((member, i) => member.userId !== memberIds[i] || typeof member.eligible !== 'boolean')) return bad(503, 'dependency-unavailable', 'invalid project member response')
  if (value.members.some(member => !member.eligible)) return bad(400, 'invalid-input', 'assigned owner must be a current project member')
}
export async function checkTaskDomains(
  peer: CallBusinessPlugin,
  projectId: string,
  action: 'task.create' | 'task.attributes.update',
  input: Pick<KernelInput, 'purpose' | 'primaryDomain' | 'relatedDomains'>,
  hasPeerPlugin?: (componentId: string) => boolean,
): Promise<void> {
  if (action === 'task.create' && input.purpose === 'template-trial') return
  if (action === 'task.attributes.update' && !Object.hasOwn(input, 'primaryDomain') && !Object.hasOwn(input, 'relatedDomains')) return
  if (hasPeerPlugin && !hasPeerPlugin('project-blueprint-server')) return
  const value = await peer('project-blueprint-server', { action: 'project.blueprint.get', projectId }) as ProjectBlueprintRead | null
  if (
    !value
    || value.contractVersion !== 1
    || value.projectId !== projectId
    || (value.blueprint !== null && (typeof value.blueprint !== 'object' || !Array.isArray(value.blueprint.domains)))
  ) {
    return bad(503, 'dependency-unavailable', 'invalid project blueprint response')
  }
  const topLevel = value.blueprint
    ? value.blueprint.domains.filter(domain => !domain.parentKey)
    : []
  if (topLevel.length === 0) return

  const validRelated = new Set(topLevel.map(domain => domain.key))
  const validPrimary = new Set([...validRelated, BLUEPRINT_OTHER_DOMAIN_KEY])
  const sample = topLevel.slice(0, 30).map(domain => `${domain.key}(${domain.title})`).join('、')
  const hint = `可选顶层域：${sample}${topLevel.length > 30 ? ' 等' : ''}；无匹配项请填 "${BLUEPRINT_OTHER_DOMAIN_KEY}"（${BLUEPRINT_OTHER_DOMAIN_LABEL}）。`

  if (action === 'task.create') {
    if (!input.primaryDomain) {
      return bad(400, 'invalid-input', `项目已配置业务蓝图，创建任务必须指定 primaryDomain。${hint}`)
    }
    if (!validPrimary.has(input.primaryDomain)) {
      return bad(400, 'invalid-input', `primaryDomain "${input.primaryDomain}" 不在当前项目蓝图的顶层领域中。${hint}`)
    }
  } else if (Object.hasOwn(input, 'primaryDomain')) {
    if (!input.primaryDomain) {
      return bad(400, 'invalid-input', `项目已配置业务蓝图，primaryDomain 不能为空；无匹配项请填 "${BLUEPRINT_OTHER_DOMAIN_KEY}"（${BLUEPRINT_OTHER_DOMAIN_LABEL}）。${hint}`)
    }
    if (!validPrimary.has(input.primaryDomain)) {
      return bad(400, 'invalid-input', `primaryDomain "${input.primaryDomain}" 不在当前项目蓝图的顶层领域中。${hint}`)
    }
  }

  if (Object.hasOwn(input, 'relatedDomains') && input.relatedDomains?.length) {
    for (const domainKey of input.relatedDomains) {
      if (!validRelated.has(domainKey)) {
        return bad(400, 'invalid-input', `relatedDomains 中的 "${domainKey}" 不在当前项目蓝图的顶层领域中。${hint}`)
      }
    }
  }
}
export async function loadTask(tx: Tx, projectId: string, taskId: string, lock: boolean | 'share' = false): Promise<TaskRow> {
  const row = (await runSql<TaskRow>(tx, `SELECT t.*,(SELECT ${jsonField(tx,'body','configuration.source')} FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=t.id AND kind='policy' AND revision=t.policy_revision) AS classification_source FROM ${tableName(tx,'task_kernel_tasks')} t WHERE project_id=$1 AND id=$2${lock === 'share' ? rowLock(tx,'SHARE','t') : lock ? rowLock(tx,'UPDATE','t') : ''}`, [projectId, taskId])).rows[0]
  return row ?? bad(404, 'not-found', 'task not found')
}
export async function loadNode(tx: Tx, taskId: string, nodeId: string): Promise<NodeRow> {
  const row = (await runSql<NodeRow>(tx, `SELECT n.*,r.round_no,r.cycle,r.state,r.decision_id,r.applicability_decision_id,r.previous_state FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id WHERE n.task_id=$1 AND n.node_id=$2`, [taskId,nodeId])).rows[0]
  return row ?? bad(404, 'not-found', 'node not found')
}
export function checkExpected(task: TaskRow, expected: KernelExpected | undefined, node?: NodeRow) {
  if (!expected || expected.taskRevision !== task.revision || node && (expected.nodeRevision !== node.revision || expected.roundId !== node.round_id)) return bad(409, 'revision-conflict', 'task or node has changed')
}
export function mutable(task: TaskRow) {
  if (task.status === 'cancelled' || task.status === 'completed') return bad(409, 'revision-conflict', 'explicitly reopen the task before changing its state or requirements')
}
export function manager(access: KernelAccess) { if (!hasProjectCapability(access, 'task.manage')) bad(403, 'permission-denied', 'task.manage capability is required') }
export function contributor(access: KernelAccess) { if (!hasProjectCapability(access, 'task.use')) bad(403, 'permission-denied', 'current project membership is required') }
export function isTaskManager(access: KernelAccess, subject: string, task: Pick<TaskRow, 'owner_id'>): boolean {
  return hasProjectCapability(access, 'task.use') && (hasProjectCapability(access, 'task.manage') || (typeof task.owner_id === 'string' && task.owner_id === subject))
}
export function taskManager(access: KernelAccess, subject: string, task: Pick<TaskRow, 'owner_id'>) {
  contributor(access)
  if (!isTaskManager(access, subject, task)) bad(403, 'permission-denied', 'task owner or task.manage holder is required')
}
export function nodeOwner(access: KernelAccess, subject: string, node: NodeRow, task?: Pick<TaskRow, 'owner_id'>) {
  contributor(access)
  if (!hasProjectCapability(access, 'task.manage') && node.owner_id !== subject && !(task != null && typeof task.owner_id === 'string' && task.owner_id === subject)) bad(403, 'permission-denied', 'node owner, task owner or task.manage holder is required')
}
export const time = (d: Date | string) => new Date(d).toISOString()
export const taskDto = (r: TaskRow) => { if (typeof r.type_name !== 'string' || !r.type_name.trim()) throw new Error('invalid persisted task type name'); return ({ projectId:r.project_id, taskId:r.id, displayKey:r.id, title:r.title, ownerId:r.owner_id, purpose:r.purpose, typeKey:r.type_key, typeName:r.type_name, ...(r.classification_source === 'project-template' ? {classificationSource:'project-template' as const} : {}), templateRef:r.template_ref, revision:r.revision,
  requirementRevision:r.requirement_revision, flowRevision:r.flow_revision, policyRevision:r.policy_revision, cycle:r.cycle, status:r.status, started:r.started,
  priority:r.priority ?? null, deliveryDate:r.delivery_date ?? null, labels:Array.isArray(r.labels) ? r.labels : [], primaryDomain:r.primary_domain ?? null, relatedDomains:Array.isArray(r.related_domains) ? r.related_domains : [], ...(r.external_source ? { externalSource:r.external_source } : {}),
  activeDecisionId:r.active_decision_id, ...(r.source_sync ? { sourceHistory:r.source_history && !r.started, hasSynchronizedSource:true } : {}), createdBy:r.created_by, createdAt:time(r.created_at), updatedAt:time(r.updated_at) }) }
export const nodeDto = (r: NodeRow) => ({ nodeId:r.node_id,title:r.title,ownerId:r.owner_id,required:r.required,active:r.active,revision:r.revision,
  round:{roundId:r.round_id,roundNo:r.round_no,cycle:r.cycle,state:r.state,decisionId:r.state==='not-applicable'?null:r.decision_id,applicabilityDecisionId:r.applicability_decision_id} })
export async function currentNodes(tx: Tx, taskId: string): Promise<NodeRow[]> {
  return (await runSql<NodeRow>(tx, `SELECT n.*,r.round_no,r.cycle,r.state,r.decision_id,r.applicability_decision_id,r.previous_state FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id WHERE n.task_id=$1 AND n.active ORDER BY n.node_id`, [taskId])).rows
}
export async function sequence(tx: Tx, taskId: string, visibility: 'public' | 'member' = 'public', expectedSequence?: number): Promise<number> {
  const row = (await returnWrite<{sequence:string}>(tx, `UPDATE ${tableName(tx,'task_kernel_change_heads')} SET sequence=sequence+1,public_sequence=public_sequence+$2 WHERE task_id=$1${expectedSequence===undefined?'':' AND sequence=$3'}${tx.dialect==='mysql' ? '' : ' RETURNING sequence'}`, [taskId,visibility==='public'?1:0,...(expectedSequence===undefined?[]:[expectedSequence])], `SELECT * FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`)).rows[0]
  if (!row && expectedSequence!==undefined) return bad(409,'revision-conflict','task records changed; preview the flow change again')
  const value = Number(row?.sequence)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid task change sequence')
  return value
}
export async function change(tx: Tx, taskId: string, seq: number, kind: string, ref: unknown, subject: string, visibility: 'public' | 'member' = 'public'): Promise<void> {
  const reference=JSON.stringify(ref)
  if (typeof reference!=='string' || Buffer.byteLength(reference)>16384) return bad(422,'capacity-exceeded','task change reference exceeds its bound')
  const result=await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_changes')}(task_id,sequence,kind,reference,actor_id,visibility,public_sequence) SELECT $1,$2,$3,$4,$5,$6,CASE WHEN $6='public' THEN public_sequence ELSE NULL END FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1 AND sequence=$2`, [taskId,seq,kind,reference,subject,visibility])
  if (result.rowCount!==1) throw new Error('task change sequence does not match locked head')
}
