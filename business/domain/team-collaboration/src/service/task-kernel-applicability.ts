// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, insertOnce, replayRow, tableName } from './portable.js'
import type { KernelInput, NodeRow, ResultRef, TaskRow, Tx } from './task-kernel-common.js'
import { bad, currentNodes } from './task-kernel-common.js'
import { canonical, loadFlow, requireReady, type DependencyCheck } from './task-kernel-flow.js'

export interface SourceFact { nodeId:string; roundId:string; nodeRevision:number; state:'completed'|'not-applicable'|'pending'; decisionId:string|null; resultRefs:ResultRef[] }
export interface ApplicabilitySource { edgeId:string; kind:'dependency'|'conditional'; predecessor:SourceFact; conditionSource?:SourceFact; output?:string; declaredValue?:unknown; matches?:boolean; state:'met'|'inactive'|'pending' }
export interface ApplicabilityBody { verdict:'applicable'|'not-applicable'; verification:'owner-attested'; reason:string; requirementRevision:number; flowRevision:number; policyRevision:number; sources:ApplicabilitySource[]; dependencyChecks:DependencyCheck[] }

export function currentApplicability(task: TaskRow, body: ApplicabilityBody): boolean {
  return body.verification === 'owner-attested' && body.requirementRevision === task.requirement_revision
    && body.flowRevision === task.flow_revision && body.policyRevision === task.policy_revision && Array.isArray(body.sources)
}

async function readApplicability(tx: Tx, task: TaskRow, node: NodeRow): Promise<{ id: string; body: ApplicabilityBody }> {
  const id = node.applicability_decision_id
  if (!id) return bad(422,'confirmation-required','an explicit business owner applicability decision is required')
  const row = (await runSql<{active:boolean;body:ApplicabilityBody}>(tx, `SELECT active,body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2 AND node_id=$3 AND round_id=$4 AND kind='node-applicability'`, [task.id,id,node.node_id,node.round_id])).rows[0]
  if (!row?.active || !currentApplicability(task, row.body)) return bad(409,'basis-changed','applicability decision is no longer current')
  return { id, body: row.body }
}

export async function requireDecidedApplicability(tx: Tx, task: TaskRow, node: NodeRow): Promise<void> {
  if (node.state === 'not-applicable') {
    if (!node.decision_id || node.decision_id !== node.applicability_decision_id) return bad(409,'basis-changed','source inapplicability decision is no longer current')
  } else if (!node.applicability_decision_id) return
  const { body } = await readApplicability(tx, task, node)
  const expected = node.state === 'not-applicable' ? 'not-applicable' : 'applicable'
  if (body.verdict !== expected) return bad(409,'basis-changed','applicability verdict does not match the node state')
}

async function sourceFact(tx:Tx,task:TaskRow,source:NodeRow):Promise<SourceFact> {
  const base={nodeId:source.node_id,roundId:source.round_id,nodeRevision:source.revision}
  if (source.state!=='completed' && source.state!=='not-applicable') return {...base,state:'pending',decisionId:null,resultRefs:[]}
  if (!source.decision_id) return bad(409,'basis-changed','source has no active decision')
  await requireDecidedApplicability(tx,task,source)
  if (source.state==='not-applicable') return {...base,state:'not-applicable',decisionId:source.decision_id,resultRefs:[]}
  const row=(await runSql<{active:boolean;body:{resultRefs?:ResultRef[]}}>(tx, `SELECT active,body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2 AND node_id=$3 AND round_id=$4 AND kind='node-complete'`, [task.id,source.decision_id,source.node_id,source.round_id])).rows[0]
  if (!row?.active) return bad(409,'basis-changed','source decision is not active')
  if (!Array.isArray(row.body.resultRefs) || !row.body.resultRefs.length) throw new Error('invalid source completion evidence')
  return {...base,state:'completed',decisionId:source.decision_id,resultRefs:row.body.resultRefs}
}
export async function assessApplicability(tx:Tx,task:TaskRow,node:NodeRow,input:KernelInput,subject:string):Promise<ApplicabilityBody> {
  const flow=await loadFlow(tx,task.id,task.flow_revision), definition=flow.nodes.find(item=>item.nodeId===node.node_id)
  if (!definition || !['all','any'].includes(definition.join!)) throw new Error('invalid node join in task flow snapshot')
  const incoming=flow.edges.filter(edge=>edge.to===node.node_id && (edge.kind==='dependency' || edge.kind==='conditional'))
  if (!incoming.length) return bad(422,'conditions-unmet','node has no conditional or inapplicable source to assess')
  const conditional=incoming.filter(edge=>edge.kind==='conditional'), assessments=new Map(input.assessments.map(item=>[item.edgeId,item])), prerequisites=new Map(input.prerequisites.map(item=>[item.edgeId,item]))
  if (assessments.size!==conditional.length || conditional.some(edge=>!edge.id || !assessments.has(edge.id))) return bad(422,'conditions-unmet','all conditional edges require a fixed assessment')
  if (prerequisites.size!==incoming.length || incoming.some(edge=>!edge.id || !prerequisites.has(edge.id))) return bad(422,'conditions-unmet','every incoming edge requires its exact predecessor basis')
  const nodes=await currentNodes(tx,task.id), byId=new Map(nodes.map(item=>[item.node_id,item])), sources:ApplicabilitySource[]=[], checks:DependencyCheck[]=[]
  for (const edge of incoming) {
    if (!edge.id) throw new Error('invalid edge identity')
    const predecessor=byId.get(edge.from), expected=prerequisites.get(edge.id)!
    if (!predecessor) throw new Error('flow prerequisite is not an active node')
    if (expected.roundId!==predecessor.round_id || expected.nodeRevision!==predecessor.revision || expected.decisionId!==predecessor.decision_id) return bad(409,'basis-changed','edge predecessor changed; reassess it')
    const pred=await sourceFact(tx,task,predecessor)
    const entry:ApplicabilitySource={edgeId:edge.id,kind:edge.kind as 'dependency'|'conditional',predecessor:pred,state:pred.state==='completed'?'met':pred.state==='not-applicable'?'inactive':'pending'}
    if (edge.kind==='conditional') {
      if (!edge.condition) throw new Error('invalid saved conditional edge')
      const conditionNode=byId.get(edge.condition.nodeId), assessment=assessments.get(edge.id)!
      if (!conditionNode) throw new Error('conditional source is not an active node')
      if (assessment.sourceRoundId!==conditionNode.round_id || assessment.sourceNodeRevision!==conditionNode.revision || assessment.sourceDecisionId!==conditionNode.decision_id) return bad(409,'basis-changed','conditional source changed; reassess it')
      const fact=await sourceFact(tx,task,conditionNode), hasValue=Object.hasOwn(assessment,'declaredValue')
      if (fact.state==='pending') return bad(422,'conditions-unmet','conditional source is not yet decided')
      if (fact.state==='not-applicable' && hasValue || fact.state==='completed' && !hasValue) return bad(422,'conditions-unmet','a completed source needs a declared value; an inapplicable source has no value')
      entry.conditionSource=fact;entry.output=edge.condition.output
      if (hasValue) {
        const declared=JSON.stringify(assessment.declaredValue)
        if (declared===undefined) return bad(400,'invalid-input','invalid declared value')
        await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_kernel_condition_declarations')}(task_id,source_decision_id,output_name,declared_value,actor_id) VALUES($1,$2,$3,$4,$5)${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [task.id,fact.decisionId,edge.condition.output,declared,subject])
        const previous=(await replayRow<{same:boolean}>(tx, `SELECT declared_value FROM ${tableName(tx,'task_kernel_condition_declarations')} WHERE task_id=$1 AND source_decision_id=$2 AND output_name=$3`, [task.id,fact.decisionId,edge.condition.output,declared])).rows[0]
        if (!previous?.same) return bad(409,'basis-changed','source output already has a conflicting declared value')
        entry.declaredValue=assessment.declaredValue;entry.matches=canonical(assessment.declaredValue)===canonical(edge.condition.equals)
        if (!entry.matches) entry.state='inactive'
      } else {
        entry.matches=false
        if (pred.state!=='not-applicable') return bad(422,'conditions-unmet','inapplicable condition source with a live predecessor requires flow rearrangement')
        entry.state='inactive'
      }
    }
    if (entry.state==='met') checks.push({edgeId:edge.id,sourceNodeId:pred.nodeId,sourceRoundId:pred.roundId,sourceNodeRevision:pred.nodeRevision,sourceDecisionId:pred.decisionId!})
    sources.push(entry)
  }
  if (!conditional.length && !sources.some(item=>item.predecessor.state==='not-applicable')) return bad(422,'conditions-unmet','node has no conditional or explicitly inapplicable source')
  if (input.verdict==='not-applicable') {
    if (sources.some(item=>item.state!=='inactive')) return bad(422,'conditions-unmet','every possible incoming branch must be explicitly inactive')
  } else if (definition.join==='all') {
    if (sources.some(item=>item.state!=='met')) return bad(422,'conditions-unmet','mixed all-join conditions require explicit flow rearrangement')
  } else if (!checks.length) return bad(422,'conditions-unmet','any-join requires at least one active completed prerequisite')
  return {verdict:input.verdict,verification:'owner-attested',reason:input.reason,requirementRevision:task.requirement_revision,flowRevision:task.flow_revision,policyRevision:task.policy_revision,sources,dependencyChecks:checks}
}

export async function validateApplicability(tx:Tx,task:TaskRow,node:NodeRow):Promise<{id:string;body:ApplicabilityBody}> {
  const decision = await readApplicability(tx, task, node)
  const nodes=await currentNodes(tx,task.id), byId=new Map(nodes.map(item=>[item.node_id,item]))
  for (const source of decision.body.sources) for (const fact of [source.predecessor,source.conditionSource].filter((item):item is SourceFact=>!!item)) {
    if (fact.state==='pending') continue
    const current=byId.get(fact.nodeId)
    if (!current || current.round_id!==fact.roundId || current.revision!==fact.nodeRevision || current.state!==fact.state || current.decision_id!==fact.decisionId) return bad(409,'basis-changed','applicability source has changed')
    await sourceFact(tx,task,current)
  }
  return decision
}

export async function readyProof(tx:Tx,task:TaskRow,node:NodeRow):Promise<{dependencyChecks:DependencyCheck[];applicabilityDecisionId:string|null}> {
  const flow=await loadFlow(tx,task.id,task.flow_revision), incoming=flow.edges.filter(edge=>edge.to===node.node_id && (edge.kind==='dependency' || edge.kind==='conditional'))
  const nodes=await currentNodes(tx,task.id), byId=new Map(nodes.map(item=>[item.node_id,item]))
  const needsOwner=incoming.some(edge=>edge.kind==='conditional' || byId.get(edge.from)?.state==='not-applicable')
  if (needsOwner || node.applicability_decision_id) {
    const decision=await validateApplicability(tx,task,node)
    if (decision.body.verdict!=='applicable') return bad(422,'conditions-unmet','node was explicitly determined not applicable')
    return {dependencyChecks:decision.body.dependencyChecks,applicabilityDecisionId:decision.id}
  }
  const dependencyChecks = await requireReady(tx,task.id,task.flow_revision,node.node_id)
  for (const check of dependencyChecks) await requireDecidedApplicability(tx,task,byId.get(check.sourceNodeId)!)
  return {dependencyChecks,applicabilityDecisionId:null}
}
