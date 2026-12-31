// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, seedSequence, insertOnce, replayRow, arrayValues, clockSql, tableName, rowLock, jsonField } from './portable.js'
import { randomUUID } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { typeConfigurationBasis, verifyConfigurationBasis } from './task-kernel-configuration.js'
import type { KernelAccess, KernelCommand, KernelInput, NodeRow, RequestRow, ResultRef, TaskRow, Tx } from './task-kernel-common.js'
import { bad, change, checkExpected, contributor, currentNodes, isTaskManager, loadNode, loadTask, mutable, nodeDto, nodeOwner, sequence, taskDto, taskManager } from './task-kernel-common.js'
import { taskRestartSelection, requireTaskAnalysisFlow, checkedTaskFlow, type DeliverableWaiver, type TaskNodeProjection, type TaskPolicySnapshot } from '../../contracts/task-kernel.js'
import { canonical, completionChecks, isAdditive, loadFlow, normalizeFlow, requireDownstreamImpact, requireExplicitRichFields } from './task-kernel-flow.js'
import { verifyDeliverablesForCompletion } from './task-kernel-handoff.js'
import { assessApplicability, readyProof, requireDecidedApplicability } from './task-kernel-applicability.js'
import type { PreparedTemplate } from './task-kernel-template.js'
import { hasTaskExecutionRecords, type PreparedTypeChange } from './task-kernel-type.js'

const json = (value: unknown) => JSON.stringify(value)
const normalizedRelatedDomains = (primaryDomain: string | null, relatedDomains: readonly string[]): string[] =>
  primaryDomain ? relatedDomains.filter(key => key !== primaryDomain) : [...relatedDomains]
const decisionId = () => randomUUID()
async function recordDecision(tx: Tx, task: TaskRow, kind: string, subject: string, body: unknown, node?: NodeRow): Promise<string> {
  const id=decisionId()
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_decisions')}(task_id,id,kind,node_id,round_id,cycle,body,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [task.id,id,kind,node?.node_id ?? null,node?.round_id ?? null,task.cycle,json(body),subject])
  return id
}
function checkAssignable(node: NodeRow) {
  if (!node.active || node.state==='completed' || node.state==='not-applicable') return bad(409,'revision-conflict','cannot assign a retired or decided node')
}

async function assignNode(tx: Tx, task: TaskRow, node: NodeRow, subject: string, ownerId: string | null, reason: string) {
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET owner_id=$3,revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id,ownerId])
  const id=await recordDecision(tx,task,'assignment',subject,{previousOwnerId:node.owner_id,ownerId,reason},node)
  return id
}

async function insertRequest(tx: Tx, task: TaskRow, id: string, kind: string, subject: string, body: KernelInput, node?: NodeRow) {
  const previous=await runSql(tx, `SELECT id FROM ${tableName(tx,'task_kernel_requests')} WHERE task_id=$1 AND id=$2`, [task.id,id])
  if (previous.rowCount) return bad(409,'revision-conflict','request identity already exists')
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_requests')}(task_id,id,kind,node_id,round_id,task_revision,node_revision,body,actor_id,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')`, [task.id,id,kind,node?.node_id ?? null,node?.round_id ?? null,task.revision,node?.revision ?? null,json(body),subject])
}
async function request(tx: Tx, task: TaskRow, id: string): Promise<RequestRow> {
  const row=(await runSql<RequestRow>(tx, `SELECT id,kind,node_id,round_id,task_revision,node_revision,body,actor_id,status FROM ${tableName(tx,'task_kernel_requests')} WHERE task_id=$1 AND id=$2${rowLock(tx,'UPDATE')}`, [task.id,id])).rows[0]
  if (!row) return bad(404,'not-found','request not found')
  if (row.status!=='pending') return bad(409,'revision-conflict','request is already decided')
  return row
}
async function checkResults(tx: Tx, task: TaskRow, node: NodeRow, refs: ResultRef[]): Promise<void> {
  if (!refs?.length) return bad(422,'conditions-unmet','at least one exact result is required')
  for (const ref of refs) {
    const row=(await runSql<{node_id:string;round_id:string}>(tx, `SELECT node_id,round_id FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind=$2 AND id=$3`, [task.id,'result',ref.resultId])).rows[0]
    if (!row || ref.version!==1 || row.node_id!==node.node_id || row.round_id!==node.round_id) return bad(422,'conditions-unmet','result does not belong to this node and round')
  }
}
async function markStarted(tx: Tx, task: TaskRow) {
  if (!task.started || task.status==='not-started') {
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET started=true,status='in-progress',updated_at=${clockSql(tx)} WHERE id=$1`, [task.id])
    task.started=true; task.status='in-progress'
  }
}
async function recomputeCompletion(tx: Tx, task: TaskRow, subject: string, triggeredBy: string, taskGoalAchieved?: boolean) {
  const nodes=await currentNodes(tx,task.id)
  const required=nodes.filter(node=>node.required)
  if (!required.length) return bad(422,'conditions-unmet','flow must contain at least one required node')
  if (required.every(node=>(node.state==='completed' || node.state==='not-applicable') && node.decision_id)) {
    for (const node of required) await requireDecidedApplicability(tx,task,node)
    const requirement=(await runSql<{body:{goal?:unknown;completionCriteria?:unknown}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='requirement' AND revision=$2`, [task.id,task.requirement_revision])).rows[0]?.body
    if (typeof requirement?.goal !== 'string' || !requirement.goal.trim() || typeof requirement.completionCriteria !== 'string' || !requirement.completionCriteria.trim()) return bad(422,'conditions-unmet','task goal and completion criteria must be specified before completion')
    const policy = (await runSql<{body:{configuration?:unknown}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='policy' AND revision=$2`, [task.id, task.policy_revision])).rows[0]?.body
    if (!policy) throw new Error('task policy snapshot missing')
    const configured = Object.hasOwn(policy, 'configuration')
    if (configured && (!policy.configuration || typeof policy.configuration !== 'object' || Array.isArray(policy.configuration))) throw new Error('invalid task configuration snapshot')
    const requiresGoalConfirmation = configured || Boolean(task.template_ref)
    if (requiresGoalConfirmation && taskGoalAchieved !== true) return bad(422, 'conditions-unmet', 'confirm the whole task goal is achieved before completing the final required node; otherwise expand the remaining work')
    const id=await recordDecision(tx,task,'task-complete',subject,{cycle:task.cycle,requirementRevision:task.requirement_revision,flowRevision:task.flow_revision,policyRevision:task.policy_revision,nodeDecisions:required.map(n=>({nodeId:n.node_id,roundId:n.round_id,state:n.state,decisionId:n.decision_id})),triggeredBy,...(requiresGoalConfirmation ? {taskGoalAchieved:true} : {})})
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET status='completed',started=true,revision=revision+1,active_decision_id=$2,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,id])
    task.status='completed'; task.started=true; task.revision++; task.active_decision_id=id
  }
}
async function nodeStart(tx: Tx, task: TaskRow, node: NodeRow) {
  mutable(task)
  if (!node.active || node.state!=='pending') return bad(409,'revision-conflict','node is not awaiting start')
  await readyProof(tx,task,node)
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET state='in-progress' WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [task.id,node.node_id,node.round_id])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id])
  await markStarted(tx,task)
}
async function checkAnalysisCompletion(tx: Tx, task: TaskRow, node: NodeRow, confirmation?: { flowRevision: number }) {
  const flow = await loadFlow(tx, task.id, task.flow_revision)
  if (flow.nodes.find(item => item.nodeId === node.node_id)?.nodeType !== 'task-analysis') {
    if (confirmation) return bad(400, 'invalid-input', 'analysis confirmation belongs only to task-analysis nodes')
    return
  }
  if (!confirmation) return bad(422, 'conditions-unmet', '完成任务分析前须显式确认当前后续流程；如需细化，先修订任务流程再确认其 flowRevision。')
  if (confirmation.flowRevision !== task.flow_revision) return bad(409, 'revision-conflict', '后续流程已变化，请重新核对并确认当前 flowRevision。')
  requireTaskAnalysisFlow(flow)
  const requirement = (await runSql<{body:{goal?:string;scope?:string;completionCriteria?:string}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='requirement' AND revision=$2`, [task.id, task.requirement_revision])).rows[0]?.body
  if (!requirement?.goal?.trim() || !requirement.scope?.trim() || !requirement.completionCriteria?.trim()) return bad(422, 'conditions-unmet', '完成任务分析前须明确任务目标、范围和完成标准；已有结论可直接沿用。')
}
async function nodeComplete(tx: Tx, task: TaskRow, node: NodeRow, subject: string, refs: ResultRef[], reason: string, requestId?: string, taskGoalAchieved?: boolean, analysisConfirmation?: { flowRevision: number }, waivedDeliverables?: DeliverableWaiver[]) {
  mutable(task)
  if (!node.active || node.state==='completed' || node.state==='not-applicable') return bad(409,'revision-conflict','node is not open')
  await checkAnalysisCompletion(tx,task,node,analysisConfirmation)
  const {dependencyChecks,applicabilityDecisionId}=await readyProof(tx,task,node)
  await checkResults(tx,task,node,refs)
  const flow=await loadFlow(tx,task.id,task.flow_revision)
  const {adoptedMaterials,waivedDeliverables:effectiveWaivers}=await verifyDeliverablesForCompletion(tx,task,node,flow,refs,waivedDeliverables,true)
  const id=await recordDecision(tx,task,'node-complete',subject,{resultRefs:refs,reason,...(analysisConfirmation ? {analysisConfirmation} : {}),adoptedMaterials,...(effectiveWaivers.length ? {waivedDeliverables:effectiveWaivers} : {}),requestId:requestId ?? null,taskRevision:task.revision,nodeRevision:node.revision,requirementRevision:task.requirement_revision,flowRevision:task.flow_revision,policyRevision:task.policy_revision,dependencyChecks,applicabilityDecisionId},node)
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET state='completed',decision_id=$4 WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [task.id,node.node_id,node.round_id,id])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id])
  await markStarted(tx,task)
  await recomputeCompletion(tx,task,subject,id,taskGoalAchieved)
  return id
}
async function newRound(tx: Tx, task: TaskRow, node: NodeRow, cycle: number, reason: string): Promise<string> {
  const id=randomUUID()
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_rounds')}(task_id,node_id,round_id,round_no,cycle,state,reason) VALUES($1,$2,$3,$4,$5,'pending',$6)`, [task.id,node.node_id,id,node.round_no+1,cycle,reason])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET round_id=$3,revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id,id])
  return id
}
async function invalidateDependentOpenAssessments(tx:Tx,task:TaskRow,affected:Set<string>,subject:string):Promise<string[]> {
  const nodes=await currentNodes(tx,task.id), invalidated:string[]=[]
  for (const candidate of nodes) {
    if (affected.has(candidate.node_id) || !candidate.applicability_decision_id || candidate.state==='completed' || candidate.state==='not-applicable') continue
    const row=(await runSql<{body:{sources:Array<{predecessor:{nodeId:string;state:string};conditionSource?:{nodeId:string;state:string}}>}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2 AND kind='node-applicability' AND active`, [task.id,candidate.applicability_decision_id])).rows[0]
    if (!row || !Array.isArray(row.body.sources)) throw new Error('invalid open applicability evidence')
    if (!row.body.sources.some(source=>[source.predecessor,source.conditionSource].some(fact=>fact && fact.state!=='pending' && affected.has(fact.nodeId)))) continue
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_decisions')} SET active=false WHERE task_id=$1 AND id=$2 AND kind='node-applicability'`, [task.id,candidate.applicability_decision_id])
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET applicability_decision_id=NULL WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [task.id,candidate.node_id,candidate.round_id])
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,candidate.node_id])
    await recordDecision(tx,task,'applicability-invalidated',subject,{priorDecisionId:candidate.applicability_decision_id,reason:'source-decision-changed',sourceNodeIds:[...affected].sort()},candidate)
    invalidated.push(candidate.node_id)
  }
  return invalidated
}
async function nodeReopen(tx: Tx, task: TaskRow, node: NodeRow, subject: string, reason: string) {
  mutable(task)
  if (!node.active || node.state!=='completed') return bad(409,'revision-conflict','only a completed active node can be reopened')
  await requireDownstreamImpact(tx,task.id,await loadFlow(tx,task.id,task.flow_revision),await currentNodes(tx,task.id),new Set([node.node_id]))
  const invalidated=await invalidateDependentOpenAssessments(tx,task,new Set([node.node_id]),subject)
  const roundId=await newRound(tx,task,node,task.cycle,reason)
  await recordDecision(tx,task,'node-reopen',subject,{reason,previousRoundId:node.round_id,roundId},node)
  await markStarted(tx,task)
  return invalidated
}
async function cancelTask(tx: Tx, task: TaskRow, subject: string, reason: string, requestId?: string) {
  mutable(task)
  const id=await recordDecision(tx,task,'task-cancel',subject,{reason,requestId:requestId ?? null,requirementRevision:task.requirement_revision,flowRevision:task.flow_revision,policyRevision:task.policy_revision})
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET status='cancelled',revision=revision+1,active_decision_id=$2,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,id])
  task.status='cancelled';task.revision++;task.active_decision_id=id
}
async function reopenTask(tx: Tx, task: TaskRow, subject: string, reason: string, nodeIds: string[], requestId?: string) {
  if (task.status!=='cancelled' && task.status!=='completed') return bad(409,'revision-conflict','only a cancelled or completed task can be reopened')
  const nodes:NodeRow[]=[]
  for (const id of [...nodeIds].sort()) { const n=await loadNode(tx,task.id,id); if (!n.active) return bad(409,'revision-conflict','cannot reopen a retired node'); nodes.push(n) }
  await requireDownstreamImpact(tx,task.id,await loadFlow(tx,task.id,task.flow_revision),await currentNodes(tx,task.id),new Set(nodeIds))
  const invalidated=await invalidateDependentOpenAssessments(tx,task,new Set(nodeIds),subject)
  const cycle=task.cycle+1
  const rounds=[]
  for (const n of nodes) rounds.push({nodeId:n.node_id,previousRoundId:n.round_id,roundId:await newRound(tx,task,n,cycle,reason)})
  const previousDecisionId=task.active_decision_id
  task.cycle=cycle
  const id=await recordDecision(tx,task,'task-reopen',subject,{reason,requestId:requestId ?? null,previousDecisionId,rounds})
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET status='in-progress',started=true,cycle=$2,revision=revision+1,active_decision_id=$3,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,cycle,id])
  task.status='in-progress';task.started=true;task.revision++;task.active_decision_id=id
  return invalidated
}
async function checkNodeBasis(tx: Tx, task: TaskRow, input: KernelInput): Promise<NodeRow[]> {
  const nodes=await currentNodes(tx,task.id), expected=new Map(input.expectedNodes.map(item=>[item.nodeId,item]))
  if (expected.size!==nodes.length || nodes.some(node=>{
    const prior=expected.get(node.node_id)
    return !prior || prior.nodeRevision!==node.revision || prior.roundId!==node.round_id
  })) return bad(409,'revision-conflict','current nodes or rounds changed; review the change again')
  return nodes
}
function checkImpactSelection(nodes: NodeRow[], impacts?: KernelInput['impacts']) {
  const list=impacts ?? []
  const chosen=new Map(list.map(item=>[item.nodeId,item.impact]))
  const completed=nodes.filter(node=>node.state==='completed' || node.state==='not-applicable')
  const completedIds=new Set(completed.map(node=>node.node_id))
  const missing=completed.filter(node=>!chosen.has(node.node_id)).map(node=>node.node_id)
  if (missing.length) return bad(422,'conditions-unmet',`impact is required for every completed/not-applicable current node (missing: ${missing.join(', ')})`)
  const unexpected=list.filter(item=>!completedIds.has(item.nodeId)).map(item=>item.nodeId)
  if (unexpected.length) return bad(422,'conditions-unmet',completed.length
    ? `impacts must only include completed/not-applicable current nodes (unexpected non-completed node(s): ${unexpected.join(', ')})`
    : `impacts must be omitted or [] when no current node is completed/not-applicable (unexpected node(s): ${unexpected.join(', ')})`)
  return {chosen,completed}
}
async function applyImpacts(tx: Tx, task: TaskRow, nodes: NodeRow[], impacts: KernelInput['impacts'] | undefined, subject: string, reason: string, target: unknown) {
  const {chosen,completed}=checkImpactSelection(nodes,impacts)
  for (const node of completed) {
    const impact=chosen.get(node.node_id)!
    if (node.applicability_decision_id && impact==='keep') return bad(422,'conditions-unmet','conditional applicability requires a new assessment after requirements or flow changes')
    if (impact==='recheck') {
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_decisions')} SET active=false WHERE task_id=$1 AND id IN (${arrayValues(tx,'$2')})`, [task.id,[node.decision_id,node.applicability_decision_id].filter(Boolean)])
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET state='recheck',decision_id=NULL,applicability_decision_id=NULL,previous_state=NULL WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [task.id,node.node_id,node.round_id])
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id])
    } else if (impact==='new-round') await newRound(tx,task,node,task.cycle,reason)
    await recordDecision(tx,task,'impact',subject,{impact,reason,priorDecisionId:node.decision_id,target},node)
  }
}
async function invalidateOpenAssessments(tx:Tx,task:TaskRow,nodes:NodeRow[],subject:string,target:unknown) {
  for (const node of nodes) if (node.applicability_decision_id && node.state!=='completed' && node.state!=='not-applicable') {
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_decisions')} SET active=false WHERE task_id=$1 AND id=$2 AND kind='node-applicability'`, [task.id,node.applicability_decision_id])
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET applicability_decision_id=NULL WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [task.id,node.node_id,node.round_id])
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id])
    await recordDecision(tx,task,'applicability-invalidated',subject,{priorDecisionId:node.applicability_decision_id,target},node)
  }
}
async function requirementsApply(tx: Tx, task: TaskRow, input: KernelInput, subject: string) {
  mutable(task)
  const revision=task.requirement_revision+1
  const nodes=await checkNodeBasis(tx,task,input)
  await requireDownstreamImpact(tx,task.id,await loadFlow(tx,task.id,task.flow_revision),nodes,new Set((input.impacts ?? []).filter(impact=>impact.impact!=='keep').map(impact=>impact.nodeId)))
  await applyImpacts(tx,task,nodes,input.impacts,subject,input.reason,{kind:'requirement',revision})
  await invalidateOpenAssessments(tx,task,nodes,subject,{kind:'requirement',revision})
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,'requirement',$2,$3,$4)`, [task.id,revision,json({revision,goal:input.goal,scope:input.scope ?? '',completionCriteria:input.completionCriteria,reason:input.reason}),subject])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET requirement_revision=$2,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,revision])
  task.requirement_revision=revision;task.revision++
}
async function flowApply(tx: Tx, task: TaskRow, input: KernelInput, subject: string, access: KernelAccess, taskGoalAchieved?: boolean, template?: PreparedTemplate) {
  mutable(task)
  const old=await checkNodeBasis(tx,task,input), oldFlow=await loadFlow(tx,task.id,task.flow_revision)
  requireExplicitRichFields(oldFlow,input.nodes)
  const graph=normalizeFlow(input.nodes,input.edges)
  try { checkedTaskFlow(graph,'change') } catch { return bad(400,'invalid-input','invalid task flow') }
  const analysis = oldFlow.nodes.find(item => item.nodeType === 'task-analysis')
  if (template) {
    if (graph.nodes.some(item => item.nodeType === 'task-analysis')) {
      try { requireTaskAnalysisFlow(graph) } catch (error) { return bad(422,'conditions-unmet',String(error)) }
    }
  } else if (analysis) {
    try { requireTaskAnalysisFlow(graph) } catch (error) { return bad(422,'conditions-unmet',String(error)) }
    if (graph.nodes.find(item => item.nodeType === 'task-analysis')?.nodeId !== analysis.nodeId) return bad(422,'conditions-unmet','任务分析节点不能删除或替换；保留其身份及历史。')
  } else if (graph.nodes.some(item => item.nodeType === 'task-analysis')) return bad(422,'conditions-unmet','历史任务保留已固定合同；本次流程编辑不能转换任务分析合同。')
  const next=new Map(graph.nodes.map(n=>[n.nodeId,n])), oldById=new Map(old.map(n=>[n.node_id,n]))
  if (!isTaskManager(access,subject,task) && !isAdditive(oldFlow,graph,old)) return bad(403,'permission-denied','flow changes outside additive rule require a proposal')
  const revision=task.flow_revision+1
  const templateRef=template?.reference ?? oldFlow.templateRef
  const targetFlow={revision,nodes:graph.nodes,edges:graph.edges,reason:input.reason,...(templateRef ? {templateRef} : {})}
  const retained=old.filter(node=>next.has(node.node_id))
  const resetting=new Set(retained.filter(node=>(node.state==='completed' || node.state==='not-applicable') && next.get(node.node_id)!.impact!=='keep').map(node=>node.node_id))
  await requireDownstreamImpact(tx,task.id,targetFlow,retained,resetting)
  for (const node of retained) if (node.state==='completed' && next.get(node.node_id)!.impact==='keep') {
    const incoming=graph.edges.filter(edge=>edge.to===node.node_id && (edge.kind==='dependency' || edge.kind==='conditional'))
    const checks=await completionChecks(tx,task.id,node), byEdge=new Map(checks.map(check=>[check.edgeId,check]))
    const valid=(edge:typeof incoming[number])=>{const check=byEdge.get(edge.id!),source=oldById.get(edge.from);return edge.kind==='dependency' && !!check && check.sourceNodeId===edge.from && source?.state==='completed' && !resetting.has(edge.from) && source.round_id===check.sourceRoundId && source.decision_id===check.sourceDecisionId}
    const join=next.get(node.node_id)!.join
    if (incoming.length && (join==='any' ? !incoming.some(valid) : incoming.some(edge=>!valid(edge)))) return bad(422,'conditions-unmet','completed node needs an explicit new prerequisite assessment')
  }
  for (const node of old) {
    const v=next.get(node.node_id)
    if (!v) {
      await recordDecision(tx,task,'flow-retire',subject,{reason:input.reason,previousFlowRevision:task.flow_revision,flowRevision:revision,priorDecisionId:node.decision_id},node)
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET active=false,revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id]); continue
    }
    if (node.state==='completed' || node.state==='not-applicable') await applyImpacts(tx,task,[node],[{nodeId:node.node_id,impact:v.impact}],subject,input.reason,{kind:'flow',revision})
    else if (v.impact!=='keep') return bad(422,'conditions-unmet','unfinished node has no completion decision to review')
    if (v.title!==node.title || v.required!==node.required || v.ownerId!==node.owner_id) await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET title=$3,required=$4,owner_id=$5,revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [task.id,node.node_id,v.title,v.required,v.ownerId])
  }
  await invalidateOpenAssessments(tx,task,old,subject,{kind:'flow',revision})
  for (const node of graph.nodes) if (!oldById.has(node.nodeId)) {
    const exists=await runSql(tx, `SELECT node_id FROM ${tableName(tx,'task_kernel_nodes')} WHERE task_id=$1 AND node_id=$2`, [task.id,node.nodeId])
    if (exists.rowCount) return bad(409,'revision-conflict','retired node identity cannot be reused')
    const round=randomUUID()
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_nodes')}(task_id,node_id,title,owner_id,required,active,revision,round_id) VALUES($1,$2,$3,$4,$5,true,1,$6)`, [task.id,node.nodeId,node.title,node.ownerId,node.required,round])
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_rounds')}(task_id,node_id,round_id,round_no,cycle,state,reason) VALUES($1,$2,$3,1,$4,'pending',$5)`, [task.id,node.nodeId,round,task.cycle,input.reason])
  }
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,'flow',$2,$3,$4)`, [task.id,revision,json(targetFlow),subject])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET flow_revision=$2,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,revision])
  task.flow_revision=revision;task.revision++
  await recomputeCompletion(tx,task,subject,'flow-change',taskGoalAchieved)
}

async function checkTypeTemplateChange(tx: Tx, task: TaskRow, input: KernelInput, prepared: PreparedTypeChange, proposalSequenceOffset = 0) {
  if (prepared.taskRevision !== task.revision || prepared.flowRevision !== task.flow_revision) return bad(409,'revision-conflict','task changed during type preparation')
  if (!input.defaultTemplate) return
  if (!prepared.template) throw new Error('type change template preparation missing')
  const nodes=await checkNodeBasis(tx,task,{expectedNodes:input.defaultTemplate.expectedNodes} as KernelInput)
  const expectedSequence=input.defaultTemplate.expectedChangeSequence+proposalSequenceOffset
  const row=(await runSql<{sequence:string}>(tx, `SELECT sequence FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`, [task.id])).rows[0]
  if (Number(row?.sequence)!==expectedSequence) return bad(409,'revision-conflict','task records changed; preview the flow change again')
  if (await hasTaskExecutionRecords(tx,task,nodes) && input.defaultTemplate.confirmRetirement!==true) return bad(422,'confirmation-required','review and confirm retiring the existing nodes; their records and history will be retained')
  await requireDownstreamImpact(tx,task.id,await loadFlow(tx,task.id,task.flow_revision),nodes,new Set(nodes.map(node=>node.node_id)))
  return expectedSequence
}

async function typeChangeApply(tx: Tx, task: TaskRow, input: KernelInput, subject: string, access: KernelAccess, prepared: PreparedTypeChange | undefined, proposalSequenceOffset = 0) {
  taskManager(access,subject,task);mutable(task)
  if (task.purpose!=='ordinary') return bad(422,'conditions-unmet','template trials retain their fixed task type')
  if (!prepared || prepared.configuration.type.typeId!==input.typeKey) throw new Error('type change configuration preparation missing')
  const expectedSequence=await checkTypeTemplateChange(tx,task,input,prepared,proposalSequenceOffset)
  const prior=(await runSql<{body:TaskPolicySnapshot}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='policy' AND revision=$2`, [task.id,task.policy_revision])).rows[0]?.body
  if (!prior || prior.revision!==task.policy_revision) throw new Error('invalid current task policy snapshot')
  const before={typeKey:task.type_key,typeName:task.type_name,policyRevision:task.policy_revision,flowRevision:task.flow_revision}
  const revision=task.policy_revision+1
  await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,'policy',$2,$3,$4)`, [task.id,revision,json({...prior,revision,configuration:prepared.configuration}),subject])
  await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET type_key=$2,type_name=$3,policy_revision=$4,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [task.id,input.typeKey,prepared.configuration.type.name,revision])
  task.type_key=input.typeKey!;task.type_name=prepared.configuration.type.name;task.classification_source='project-template';task.policy_revision=revision;task.revision++
  if (input.defaultTemplate) {
    const template=prepared.template!, templateRevision=task.flow_revision+1
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,'template',$2,$3,$4)`, [task.id,templateRevision,json({templateRef:template.reference,source:template.source,manifest:template.manifest}),subject])
    await flowApply(tx,task,{nodes:template.nodes,edges:template.edges,expectedNodes:input.defaultTemplate.expectedNodes,reason:input.reason} as KernelInput,subject,access,undefined,template)
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET adopted_template_revision=$2 WHERE id=$1`, [task.id,templateRevision])
    task.adopted_template_revision=templateRevision
  }
  const id=await recordDecision(tx,task,'task-type-change',subject,{reason:input.reason,before,after:{typeKey:task.type_key,typeName:task.type_name,policyRevision:task.policy_revision,flowRevision:task.flow_revision},defaultTemplateApplied:!!input.defaultTemplate,...(prepared.template ? {templateRef:prepared.template.reference} : {})})
  return {reference:{taskId:task.id,decisionId:id,requiresFullView:true,defaultTemplateApplied:!!input.defaultTemplate},expectedSequence}
}

async function verifyTrialRestart(tx: Tx, projectId: string, taskId: string, input: KernelInput, template?: PreparedTemplate) {
  const restart = input.trialBasis?.restart
  const files = input.trialBasis?.files ?? [], textFiles = input.trialBasis?.materialFiles ?? [], allFiles = [...files, ...textFiles]
  if (allFiles.some(file => file.reference.scope.projectId !== projectId) || new Set(allFiles.map(file => JSON.stringify(file.reference))).size !== allFiles.length) return bad(400, 'invalid-input', 'trial file scope or identity is invalid')
  if (!restart) { if (allFiles.some(file => file.reference.scope.taskId !== taskId)) return bad(400, 'invalid-input', 'new trial files must belong to the trial'); return }
  if (restart.sourceTaskId === taskId || !template || template.reference.kind !== 'draft-snapshot') return bad(400, 'invalid-input', 'restart requires a new trial snapshot')
  const source = (await runSql<TaskRow>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND id=$2${rowLock(tx,'SHARE')}`, [projectId, restart.sourceTaskId])).rows[0]
  if (!source || source.purpose !== 'template-trial' || source.flow_revision !== restart.sourceFlowRevision || source.requirement_revision !== restart.sourceRequirementRevision) return bad(409, 'basis-changed', 'source trial or revision changed')
  const rows = await runSql<{kind:string;body:any}>(tx, `SELECT kind,body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND ((kind='flow' AND revision=$2) OR (kind='requirement' AND revision=$3) OR (kind='template' AND revision=1))`, [source.id, source.flow_revision, source.requirement_revision])
  const flow = rows.rows.find(row => row.kind === 'flow')?.body, priorTemplate = rows.rows.find(row => row.kind === 'template')?.body, requirement = rows.rows.find(row => row.kind === 'requirement')?.body
  if (!flow || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges) || !requirement || !priorTemplate?.manifest || priorTemplate.manifest.id !== template.manifest.id) return bad(409, 'basis-changed', 'source trial snapshot is incomplete')
  if (!flow.nodes.some((node: {nodeId:string}) => node.nodeId === restart.sourceNodeId)) return bad(409, 'basis-changed', 'source node is not present')
  const materialCount = Array.isArray(priorTemplate.trialBasis?.materials) ? priorTemplate.trialBasis.materials.length : 0
  const priorFiles = Array.isArray(priorTemplate.trialBasis?.files) ? priorTemplate.trialBasis.files : []
  const priorTextFiles = Array.isArray(priorTemplate.trialBasis?.materialFiles) ? priorTemplate.trialBasis.materialFiles : []
  if (new Set(restart.adoptedInputs).size !== restart.adoptedInputs.length || restart.adoptedInputs.some(key => key !== 'requirement' && !(/^material-[0-9]+$/.test(key) && Number(key.slice(9)) < materialCount) && !(/^file-[0-9]+$/.test(key) && Number(key.slice(5)) < priorFiles.length) && !(/^material-file-[0-9]+$/.test(key) && Number(key.slice(14)) < priorTextFiles.length))) return bad(400, 'invalid-input', 'adopted input does not belong to the source trial')
  const adoptedFiles = restart.adoptedInputs.filter(key => key.startsWith('file-')).map(key => canonical(priorFiles[Number(key.slice(5))]))
  const referencedFiles = files.filter(file => file.reference.scope.taskId !== taskId).map(file => canonical(file))
  const adoptedTextFiles = restart.adoptedInputs.filter(key => key.startsWith('material-file-')).map(key => canonical(priorTextFiles[Number(key.slice(14))]))
  const referencedTextFiles = textFiles.filter(file => file.reference.scope.taskId !== taskId).map(file => canonical(file))
  if (adoptedTextFiles.length !== referencedTextFiles.length || adoptedTextFiles.some(file => !referencedTextFiles.includes(file))) return bad(409, 'basis-changed', 'adopted trial text differs from the source snapshot')
  if (adoptedFiles.length !== referencedFiles.length || adoptedFiles.some(file => !referencedFiles.includes(file))) return bad(409, 'basis-changed', 'adopted trial files differ from the source snapshot')
  const predecessors = new Set<string>(flow.edges.filter((edge: {to:string;kind:string}) => edge.to === restart.sourceNodeId && ['dependency','conditional'].includes(edge.kind)).map((edge: {from:string}) => edge.from))
  const resultNodes = new Set<string>(), resultIds = new Set<string>()
  for (const result of restart.adoptedResults) {
    if (!predecessors.has(result.nodeId) || resultIds.has(result.resultId)) return bad(400, 'invalid-input', 'adopted result is not a distinct prerequisite result')
    const found = await runSql<{round_id:string}>(tx, `SELECT round_id FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND node_id=$2 AND kind='result' AND id=$3`, [source.id, result.nodeId, result.resultId])
    if (!found.rows.length) return bad(409, 'basis-changed', 'adopted result no longer matches the source node')
    const current = (await runSql<{state:string;round_id:string;body:{resultRefs?:ResultRef[]}}>(tx, `SELECT r.state,n.round_id,d.body FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id JOIN ${tableName(tx,'task_kernel_decisions')} d ON d.task_id=n.task_id AND d.id=r.decision_id WHERE n.task_id=$1 AND n.node_id=$2 AND n.active AND d.active AND d.kind='node-complete'`, [source.id,result.nodeId])).rows[0]
    const evidence = found.rows[0]
    if (!current || current.state !== 'completed' || evidence?.round_id !== current.round_id || !current.body.resultRefs?.some(ref => ref.resultId === result.resultId && ref.version === result.version)) return bad(422,'conditions-unmet','重跑前置成果必须由当前有效完成决定明确采用；未完成或失效成果不能满足前置条件。')
    resultNodes.add(result.nodeId); resultIds.add(result.resultId)
  }
  const sourceNode = flow.nodes.find((node: {nodeId:string}) => node.nodeId === restart.sourceNodeId)
  if (predecessors.size && (sourceNode.join === 'any' ? !resultNodes.size : [...predecessors].some(nodeId => !resultNodes.has(nodeId)))) return bad(422, 'conditions-unmet', 'required prerequisites need explicitly adopted results')
  const prerequisiteProof = await readyProof(tx, source, await loadNode(tx, source.id, restart.sourceNodeId))
  if ([...resultNodes].some(nodeId => !prerequisiteProof.dependencyChecks.some(check => check.sourceNodeId === nodeId))) return bad(422,'conditions-unmet','采用的前置成果必须属于当前适用性判断中有效的前置分支。')
  let selection: ReturnType<typeof taskRestartSelection>
  try { selection = taskRestartSelection(flow, restart.sourceNodeId) } catch (error) { return bad(422,'conditions-unmet',error instanceof Error ? error.message : String(error)) }
  const actualIds = new Set(template.nodes.map(node => node.nodeId))
  if (actualIds.size !== selection.nodeIds.size || [...selection.nodeIds].some(id => !actualIds.has(id))) return bad(409, 'basis-changed', 'restart nodes differ from the source flow')
  const edges = (items: Array<{id?:string;from:string;to:string;kind:string;label?:string;condition?:unknown}>) => items.map(edge => canonical(edge)).sort()
  if (json(edges(selection.edges)) !== json(edges(template.edges))) return bad(409, 'basis-changed', 'restart edges differ from the source flow')
}

export async function writeTaskKernel(db: PluginDatabase, c: KernelCommand, subject: string, access: KernelAccess, template?: PreparedTemplate, typeChange?: PreparedTypeChange): Promise<unknown> {
  contributor(access)
  const operationId=c.operationId!, input=c.input!, projectId=c.scope.projectId
  let taskId=c.scope.taskId ?? ''
  return db.transaction(async tx => {
    await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [json(['task-kernel-operation',subject,operationId])])
    const prior=(await replayRow<{same:boolean;receipt:unknown}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,operationId,json(c)])).rows[0]
    if (prior) { if (!prior.same) return bad(409,'operation-conflict','operationId was used for a different command'); return prior.receipt }
    if (typeChange) await verifyConfigurationBasis(tx,db,projectId,typeChange)
    let task:TaskRow
    let externalImportEffect: 'created' | 'existing' | undefined
    if (c.action==='task.create') {
      if (template?.configuration) await verifyConfigurationBasis(tx, db, projectId, template)
      await verifyTrialRestart(tx, projectId, taskId, input, template)
      const initPrimaryDomain = input.primaryDomain ?? null
      const initRelatedDomains = normalizedRelatedDomains(initPrimaryDomain, input.relatedDomains ?? [])
      const insert=await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_kernel_tasks')}(id,project_id,display_key,title,owner_id,purpose,type_key,type_name,template_ref,revision,requirement_revision,flow_revision,cycle,status,started,priority,delivery_date,labels,primary_domain,related_domains,created_by)
        VALUES($1,$2,$1,$3,$4,$5,$6,$7,$8,1,1,1,1,'not-started',false,$10,$11,$12,$13,$14,$9)${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [taskId,projectId,input.title,input.ownerId ?? subject,input.purpose ?? 'ordinary',template?.reference.kind === 'project' ? template.reference.id : input.typeKey ?? 'default',template?.configuration?.type.name ?? template?.templateTitle ?? (input.typeKey ?? '普通任务'),template ? json(template.reference) : null,subject,input.priority ?? null,input.deliveryDate ?? null,input.labels ?? [],initPrimaryDomain,json(initRelatedDomains)])
      if (!insert.rowCount) return bad(409,'revision-conflict','task identity already exists')
      await seedSequence(tx,taskId)
      const graph=template ? {nodes:template.nodes,edges:template.edges} : input.flow ? normalizeFlow(input.flow.nodes,input.flow.edges) : normalizeFlow([{nodeId:input.nodeId,title:input.nodeTitle,required:true,ownerId:input.ownerId ?? null,impact:'keep'}],[])
      try { checkedTaskFlow(graph,'create') } catch { return bad(400,'invalid-input','invalid initial task flow') }
      for (const item of graph.nodes) {
        const roundId=randomUUID()
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_nodes')}(task_id,node_id,title,owner_id,required,active,revision,round_id) VALUES($1,$2,$3,$4,$5,true,1,$6)`, [taskId,item.nodeId,item.title,item.ownerId,item.required,roundId])
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_rounds')}(task_id,node_id,round_id,round_no,cycle,state,reason) VALUES($1,$2,$3,1,1,'pending','initial')`, [taskId,item.nodeId,roundId])
      }
      const snapshots:Array<readonly [string,unknown]>=[['requirement',{revision:1,goal:input.goal,scope:input.scope ?? '',completionCriteria:input.completionCriteria,reason:'initial'}],['flow',{revision:1,nodes:graph.nodes,edges:graph.edges,reason:'initial',...(template ? {templateRef:template.reference} : {})}],['policy',{revision:1,id:'default-single-node-v1',rules:{nodeOwnerOrBusinessOwnerDirect:true,memberContribute:true,assignment:'member',memberFlow:'add-only',businessOwnerTaskDecision:true,requiredResult:true,dependency:'declared-join',conditional:'owner-attested',rework:'manual'},...(template?.configuration ? {configuration:template.configuration} : {})}]]
      if (template) snapshots.push(['template',{templateRef:template.reference,source:template.source,manifest:template.manifest,...(input.trialBasis ? { trialBasis: input.trialBasis } : {})}])
      for (const [kind,body] of snapshots) await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,$2,1,$3,$4)`, [taskId,kind,json(body),subject])
      task=await loadTask(tx,projectId,taskId,true)
    } else if (c.action==='task.external.import') {
      const ext = input.externalSource!
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [json(['task-external-import',projectId,ext.identityKey])])
      const existing = (await runSql<{ id: string }>(tx, `SELECT id FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND ${jsonField(tx,'external_source','identityKey')}=$2${rowLock(tx,'UPDATE')}`, [projectId, ext.identityKey])).rows[0]
      if (existing) {
        taskId = existing.id
        task = await loadTask(tx, projectId, taskId, true)
        const headRow = (await runSql<{ sequence: string }>(tx, `SELECT sequence FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`, [taskId])).rows[0]
        const seq = Number(headRow?.sequence ?? 0)
        const receipt = { contractVersion: 1, subject, access: 'member', operationId, state: 'committed', changeSequence: seq, data: { task: taskDto(task), reference: { taskId, effect: 'existing' } } }
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject, operationId, projectId, taskId, json(c), json(receipt)])
        return receipt
      }
      if (!template?.configuration) return bad(409,'basis-changed','external import task configuration was not prepared')
      await verifyConfigurationBasis(tx, db, projectId, template)
      taskId = randomUUID()
      const initPriority = input.priority !== undefined ? input.priority : (input.mappingHints?.priority ?? null)
      const initDeliveryDate = input.deliveryDate !== undefined ? input.deliveryDate : (input.mappingHints?.deliveryDate ?? null)
      const initLabels = input.labels !== undefined ? input.labels : (input.mappingHints?.labels ?? [])
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_tasks')}(id,project_id,display_key,title,owner_id,purpose,type_key,type_name,template_ref,revision,requirement_revision,flow_revision,cycle,status,started,priority,delivery_date,labels,external_source,created_by,source_history,source_sync)
        VALUES($1,$2,$1,$3,$4,'ordinary',$5,$6,$7,1,1,1,1,'not-started',false,$8,$9,$10,$11,$12,false,true)`, [
        taskId, projectId, input.title, input.ownerId ?? null, template.reference.id, template.configuration.type.name, json(template.reference),
        initPriority, initDeliveryDate, initLabels, json(ext), subject,
      ])
      await seedSequence(tx,taskId)
      for (const item of template.nodes) {
        const roundId = randomUUID()
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_nodes')}(task_id,node_id,title,owner_id,required,active,revision,round_id) VALUES($1,$2,$3,$4,$5,true,1,$6)`, [taskId,item.nodeId,item.title,item.ownerId,item.required,roundId])
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_rounds')}(task_id,node_id,round_id,round_no,cycle,state,reason) VALUES($1,$2,$3,1,1,'pending','external-import')`, [taskId,item.nodeId,roundId])
      }
      const snapshots:Array<readonly [string,unknown]>=[
        ['requirement',{revision:1,origin:'source-sync',reason:'external-import'}],
        ['flow',{revision:1,nodes:template.nodes,edges:template.edges,reason:'external-import',templateRef:template.reference}],
        ['policy',{revision:1,id:'default-single-node-v1',rules:{nodeOwnerOrBusinessOwnerDirect:true,memberContribute:true,assignment:'member',memberFlow:'add-only',businessOwnerTaskDecision:true,requiredResult:true,dependency:'declared-join',conditional:'owner-attested',rework:'manual'},configuration:template.configuration}],
        ['template',{templateRef:template.reference,source:template.source,manifest:template.manifest}],
      ]
      for (const [kind,body] of snapshots) await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,$2,1,$3,$4)`, [taskId,kind,json(body),subject])
      task = await loadTask(tx, projectId, taskId, true)
      externalImportEffect = 'created'
    } else if (['progress.append','result.submit'].includes(c.action)) {
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET source_history=false WHERE project_id=$1 AND id=$2 AND source_history=true`, [projectId,taskId])
      task=await loadTask(tx,projectId,taskId,'share')
    } else task=await loadTask(tx,projectId,taskId,true)
    let ref:Record<string,unknown>={taskId}, node:NodeRow | undefined, receiptNodes:TaskNodeProjection[] | undefined, reopenedNodeIds:string[] | undefined
    let preserveSourceHistory=c.action==='task.owner.transfer' || c.action==='task.attributes.update' || c.action==='task.type.propose' || !!typeChange && !typeChange.template
    let expectedTypeSequence:number | undefined
    let pendingContent: {id:string;kind:string;nodeId:string;roundId:string;body:string;requirementRevision:number;flowRevision:number} | undefined
    if (c.scope.nodeId) node=await loadNode(tx,taskId,c.scope.nodeId)
    if (c.expected) checkExpected(task,c.expected,node)
    switch (c.action) {
      case 'task.create':
        ref={taskId};break
      case 'task.external.import':
        ref={taskId,effect:externalImportEffect ?? 'created'};break
      case 'task.attributes.update': {
        const touchesExecutionAttributes = Object.hasOwn(input, 'priority') || Object.hasOwn(input, 'deliveryDate')
        const touchesClassificationAttributes = Object.hasOwn(input, 'primaryDomain') || Object.hasOwn(input, 'relatedDomains') || Object.hasOwn(input, 'labels')
        if (task.status === 'cancelled' || (task.status === 'completed' && (touchesExecutionAttributes || !touchesClassificationAttributes))) {
          mutable(task)
        }
        const nextPriority = Object.hasOwn(input, 'priority') ? (input.priority ?? null) : task.priority
        const nextDeliveryDate = Object.hasOwn(input, 'deliveryDate') ? (input.deliveryDate ?? null) : task.delivery_date
        const nextLabels = Object.hasOwn(input, 'labels') ? (input.labels ?? []) : task.labels
        const nextPrimaryDomain = Object.hasOwn(input, 'primaryDomain') ? (input.primaryDomain ?? null) : task.primary_domain
        const baseRelated = Object.hasOwn(input, 'relatedDomains') ? (input.relatedDomains ?? []) : (Array.isArray(task.related_domains) ? task.related_domains : [])
        const nextRelatedDomains = normalizedRelatedDomains(nextPrimaryDomain, baseRelated)
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET priority=$2,delivery_date=$3,labels=$4,primary_domain=$5,related_domains=$6,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [taskId,nextPriority,nextDeliveryDate,nextLabels,nextPrimaryDomain,json(nextRelatedDomains)])
        ref={taskId};break
      }
      case 'task.owner.transfer': {
        taskManager(access,subject,task)
        mutable(task)
        if (task.owner_id===input.ownerId) return bad(409,'revision-conflict','member is already the task owner')
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET owner_id=$2,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [taskId,input.ownerId])
        const id=await recordDecision(tx,task,'task-owner-transfer',subject,{previousOwnerId:task.owner_id,ownerId:input.ownerId,reason:input.reason})
        ref={taskId,decisionId:id};break
      }
      case 'task.nodes.assign': {
        mutable(task)
        const nodes = await currentNodes(tx,taskId)
        const byId = new Map(nodes.map(item=>[item.node_id,item]))
        const selected = input.expectedNodes.map(basis=>{
          const item=byId.get(basis.nodeId)
          if (!item) return bad(409,'revision-conflict','selected node is no longer active')
          checkExpected(task,{taskRevision:c.expected!.taskRevision,...basis},item)
          checkAssignable(item)
          return item
        })
        for (const item of selected) await assignNode(tx,task,item,subject,input.ownerId!,input.reason)
        receiptNodes=selected.map(item=>nodeDto({...item,owner_id:input.ownerId!,revision:item.revision+1}))
        ref={taskId,requiresFullView:true,affectedNodeCount:selected.length};break
      }
      case 'node.assign': {
        mutable(task)
        checkAssignable(node!)
        const id=await assignNode(tx,task,node!,subject,input.ownerId!,input.reason)
        ref={taskId,nodeId:node!.node_id,decisionId:id};break
      }
      case 'node.start':
        nodeOwner(access,subject,node!,task);await nodeStart(tx,task,node!);ref={taskId,nodeId:node!.node_id};break
      case 'node.reopen': {
        nodeOwner(access,subject,node!,task)
        const invalidated=await nodeReopen(tx,task,node!,subject,input.reason)
        ref={taskId,nodeId:node!.node_id,requiresFullView:true,affectedNodeCount:invalidated.length};break
      }
      case 'node.complete': {
        nodeOwner(access,subject,node!,task)
        const id=await nodeComplete(tx,task,node!,subject,input.resultRefs,input.reason,undefined,input.taskGoalAchieved,input.analysisConfirmation,input.waivedDeliverables)
        ref={taskId,nodeId:node!.node_id,decisionId:id};break
      }
      case 'node.applicability.decide': {
        taskManager(access,subject,task);mutable(task)
        if (input.verdict==='not-applicable' && (await loadFlow(tx,taskId,task.flow_revision)).nodes.find(item=>item.nodeId===node!.node_id)?.nodeType==='task-analysis') return bad(422,'conditions-unmet','任务分析必须明确完成，不能标记为不适用')
        if (!node!.active || node!.state==='completed') return bad(409,'revision-conflict','only an active unfinished node may be assessed')
        const duplicate=await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2`, [taskId,input.decisionId])
        if (duplicate.rowCount) return bad(409,'revision-conflict','decision identity already exists')
        let invalidated:string[]=[]
        if (node!.state==='not-applicable') {
          await requireDownstreamImpact(tx,taskId,await loadFlow(tx,taskId,task.flow_revision),await currentNodes(tx,taskId),new Set([node!.node_id]))
          invalidated=await invalidateDependentOpenAssessments(tx,task,new Set([node!.node_id]),subject)
        }
        const assessment=await assessApplicability(tx,task,node!,input,subject)
        const assessmentBody=json(assessment)
        if (Buffer.byteLength(assessmentBody)>4*1024*1024-8192) return bad(422,'capacity-exceeded','applicability evidence exceeds the host RPC envelope')
        if (node!.applicability_decision_id) await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_decisions')} SET active=false WHERE task_id=$1 AND id=$2`, [taskId,node!.applicability_decision_id])
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_decisions')}(task_id,id,kind,node_id,round_id,cycle,body,actor_id) VALUES($1,$2,'node-applicability',$3,$4,$5,$6,$7)`, [taskId,input.decisionId,node!.node_id,node!.round_id,task.cycle,assessmentBody,subject])
        if (input.verdict==='not-applicable') {
          const previous=node!.state==='not-applicable'?node!.previous_state:node!.state
          if (!previous || !['pending','in-progress','recheck'].includes(previous)) throw new Error('invalid prior node state')
          await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET state='not-applicable',decision_id=$4,applicability_decision_id=$4,previous_state=$5 WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [taskId,node!.node_id,node!.round_id,input.decisionId,previous])
        } else {
          const state=node!.state==='not-applicable'?node!.previous_state:node!.state
          if (!state || !['pending','in-progress','recheck'].includes(state)) throw new Error('invalid prior node state')
          await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_rounds')} SET state=$4,decision_id=NULL,applicability_decision_id=$5,previous_state=NULL WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [taskId,node!.node_id,node!.round_id,state,input.decisionId])
        }
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [taskId,node!.node_id])
        if (input.verdict==='not-applicable') await recomputeCompletion(tx,task,subject,input.decisionId,input.taskGoalAchieved)
        ref={taskId,nodeId:node!.node_id,decisionId:input.decisionId,requiresFullView:true,affectedNodeCount:invalidated.length};break
      }
      case 'progress.append': case 'result.submit': {
        const kind=c.action==='progress.append'?'progress':'result', id=kind==='progress'?input.entryId:input.resultId
        const round=(await runSql(tx, `SELECT round_id FROM ${tableName(tx,'task_kernel_rounds')} WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [taskId,node!.node_id,input.roundId])).rowCount
        if (!round) return bad(404,'not-found','node round not found')
        const versions=await runSql(tx, `SELECT kind FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND ((kind=$2 AND revision=$3) OR (kind=$4 AND revision=$5))`, [taskId,'requirement',input.requirementRevision,'flow',input.flowRevision])
        if (versions.rowCount!==2) return bad(404,'not-found','work basis version not found')
        const previous=await runSql(tx, `SELECT id FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind=$2 AND id=$3`, [taskId,kind,id])
        if (previous.rowCount) return bad(409,'revision-conflict','content identity already exists')
        pendingContent={id,kind,nodeId:node!.node_id,roundId:input.roundId,body:json({text:input.text}),requirementRevision:input.requirementRevision,flowRevision:input.flowRevision}
        ref={taskId,nodeId:node!.node_id,roundId:input.roundId,kind,id,version:1};break
      }
      case 'node.action.request': {
        mutable(task)
        if (!node!.active) return bad(409,'revision-conflict','node is retired')
        if (input.kind==='complete') {
          if (node!.state==='completed' || node!.state==='not-applicable') return bad(409,'revision-conflict','node is already decided')
          await checkResults(tx,task,node!,input.resultRefs)
          await checkAnalysisCompletion(tx,task,node!,input.analysisConfirmation)
          await verifyDeliverablesForCompletion(tx,task,node!,await loadFlow(tx,task.id,task.flow_revision),input.resultRefs,undefined,false)
        }
        if (input.kind==='start' && node!.state!=='pending' || input.kind==='reopen' && node!.state!=='completed') return bad(409,'revision-conflict','node state changed')
        await insertRequest(tx,task,input.requestId,'node-'+input.kind,subject,input,node)
        ref={taskId,nodeId:node!.node_id,requestId:input.requestId};break
      }
      case 'node.action.decide': {
        nodeOwner(access,subject,node!,task)
        const req=await request(tx,task,input.requestId)
        if (!req.kind.startsWith('node-') || req.node_id!==node!.node_id || input.decision==='accept' && (req.round_id!==node!.round_id || req.node_revision!==node!.revision || req.task_revision!==task.revision)) return bad(409,'revision-conflict','request is stale')
        let invalidated:string[]=[]
        if (input.decision==='accept') {
          if (req.kind==='node-start') await nodeStart(tx,task,node!)
          else if (req.kind==='node-reopen') invalidated=await nodeReopen(tx,task,node!,subject,req.body.reason)
          else if (req.kind==='node-complete') await nodeComplete(tx,task,node!,subject,req.body.resultRefs,input.reason,req.id,input.taskGoalAchieved,input.analysisConfirmation,input.waivedDeliverables)
          else return bad(400,'invalid-input','unsupported node request')
        }
        const id=await recordDecision(tx,task,'request-decision',subject,{requestId:req.id,decision:input.decision,reason:input.reason},node)
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_requests')} SET status=$3 WHERE task_id=$1 AND id=$2`, [taskId,req.id,input.decision==='accept'?'accepted':'rejected'])
        ref={taskId,nodeId:node!.node_id,requestId:req.id,decisionId:id,requiresFullView:true,affectedNodeCount:invalidated.length};break
      }
      case 'task.cancel': taskManager(access,subject,task);await cancelTask(tx,task,subject,input.reason);break
      case 'task.reopen': {
        taskManager(access,subject,task)
        const invalidated=await reopenTask(tx,task,subject,input.reason,input.nodeIds)
        reopenedNodeIds=input.nodeIds
        ref={taskId,requiresFullView:true,affectedNodeCount:invalidated.length};break
      }
      case 'task.action.request': {
        if (input.kind==='cancel') mutable(task)
        else if (task.status!=='completed' && task.status!=='cancelled') return bad(409,'revision-conflict','task is not closed')
        await insertRequest(tx,task,input.requestId,'task-'+input.kind,subject,input)
        ref={taskId,requestId:input.requestId};break
      }
      case 'task.action.decide': {
        taskManager(access,subject,task)
        const req=await request(tx,task,input.requestId)
        if (!['task-cancel','task-reopen'].includes(req.kind) || input.decision==='accept' && req.task_revision!==task.revision) return bad(409,'revision-conflict','request is stale')
        let invalidated:string[]=[]
        if (input.decision==='accept') {
          if (req.kind==='task-cancel') await cancelTask(tx,task,subject,req.body.reason,req.id)
          else { invalidated=await reopenTask(tx,task,subject,req.body.reason,req.body.nodeIds,req.id); reopenedNodeIds=req.body.nodeIds }
        }
        const id=await recordDecision(tx,task,'request-decision',subject,{requestId:req.id,decision:input.decision,reason:input.reason})
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_requests')} SET status=$3 WHERE task_id=$1 AND id=$2`, [taskId,req.id,input.decision==='accept'?'accepted':'rejected'])
        ref={taskId,requestId:req.id,decisionId:id,requiresFullView:true,affectedNodeCount:invalidated.length};break
      }
      case 'task.requirements.apply': taskManager(access,subject,task);await requirementsApply(tx,task,input,subject);break
      case 'task.flow.apply': await flowApply(tx,task,input,subject,access,input.taskGoalAchieved);break
      case 'task.type.change': {
        const applied=await typeChangeApply(tx,task,input,subject,access,typeChange)
        ref=applied.reference;expectedTypeSequence=applied.expectedSequence;break
      }
      case 'task.type.propose': {
        mutable(task)
        if (!typeChange) throw new Error('type proposal configuration preparation missing')
        expectedTypeSequence=await checkTypeTemplateChange(tx,task,input,typeChange)
        await insertRequest(tx,task,input.proposalId,'type',subject,{...input,configuration:typeConfigurationBasis(typeChange.configuration),typeConfiguration:typeChange.configuration,...(typeChange.template ? {flow:{nodes:typeChange.template.nodes,edges:typeChange.template.edges}} : {})})
        ref={taskId,proposalId:input.proposalId};break
      }
      case 'task.requirements.propose': case 'task.flow.propose': {
        mutable(task)
        const basis=await checkNodeBasis(tx,task,input)
        if (c.action==='task.requirements.propose') checkImpactSelection(basis,input.impacts)
        else if (!input.nodes.some(n=>n.required)) return bad(422,'conditions-unmet','flow must have a required node')
        await insertRequest(tx,task,input.proposalId,c.action==='task.requirements.propose'?'requirements':'flow',subject,input)
        ref={taskId,proposalId:input.proposalId};break
      }
      case 'task.change.decide': {
        taskManager(access,subject,task)
        const req=await request(tx,task,input.proposalId)
        if (!['requirements','flow','type'].includes(req.kind) || input.decision==='accept' && req.task_revision!==task.revision) return bad(409,'revision-conflict','proposal is stale')
        if (req.kind==='type' && input.decision==='reject') preserveSourceHistory=true
        if (input.decision==='accept') {
          if (req.kind==='requirements') await requirementsApply(tx,task,req.body,subject)
          else if (req.kind==='flow') await flowApply(tx,task,req.body,subject,access,input.taskGoalAchieved)
          else {
            const applied=await typeChangeApply(tx,task,req.body,subject,access,typeChange,1)
            ref={...applied.reference,proposalId:req.id};expectedTypeSequence=applied.expectedSequence
          }
        }
        const id=await recordDecision(tx,task,'proposal-decision',subject,{proposalId:req.id,decision:input.decision,reason:input.reason})
        await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_requests')} SET status=$3 WHERE task_id=$1 AND id=$2`, [taskId,req.id,input.decision==='accept'?'accepted':'rejected'])
        ref={...ref,taskId,proposalId:req.id,decisionId:id};break
      }
      default: return bad(400,'invalid-input','unsupported write action')
    }
    if (c.action!=='task.create' && c.action!=='task.external.import' && task.source_history && !preserveSourceHistory) await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET source_history=false WHERE id=$1`, [taskId])
    const seq=await sequence(tx,taskId,'public',expectedTypeSequence)
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_requests')} SET created_sequence=$2 WHERE task_id=$1 AND created_sequence=0`, [taskId,seq])
    await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_decisions')} SET created_sequence=$2 WHERE task_id=$1 AND created_sequence=0`, [taskId,seq])
    if (pendingContent) await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_content')}(task_id,id,kind,node_id,round_id,body,actor_id,requirement_revision,flow_revision,change_sequence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [taskId,pendingContent.id,pendingContent.kind,pendingContent.nodeId,pendingContent.roundId,pendingContent.body,subject,pendingContent.requirementRevision,pendingContent.flowRevision,seq])
    await change(tx,taskId,seq,c.action,ref,subject)
    task=await loadTask(tx,projectId,taskId)
    if (c.scope.nodeId) node=await loadNode(tx,taskId,c.scope.nodeId)
    const reopenedNodes=reopenedNodeIds ? (await currentNodes(tx,taskId)).filter(item=>reopenedNodeIds.includes(item.node_id)).map(nodeDto) : undefined
    if(reopenedNodes && reopenedNodes.length!==reopenedNodeIds!.length)throw new Error('Reopened node receipt is incomplete')
    const nodes=receiptNodes ?? reopenedNodes
    const receipt={contractVersion:1,subject,access:'member',operationId,state:'committed',changeSequence:seq,data:{task:taskDto(task),...(node?{node:nodeDto(node)}:{}),...(nodes?{nodes}:{}),reference:ref}}
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject,operationId,projectId,taskId,json(c),json(receipt)])
    return receipt
  })
}
