// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from './portable.js'
import { createHash } from 'node:crypto'
import type { FlowEdge, FlowNode as RichFlowNode, NodeRow, TemplateReference, Tx } from './task-kernel-common.js'
import { bad, currentNodes } from './task-kernel-common.js'

export interface FlowDocument { revision: number; nodes: RichFlowNode[]; edges: FlowEdge[]; reason: string; templateRef?: TemplateReference }
export interface DependencyCheck { edgeId:string; sourceNodeId:string; sourceRoundId:string; sourceNodeRevision:number; sourceDecisionId:string }
const richFields=['instructions','inputs','outputs','completion','confirmation'] as const
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']'
  if (value && typeof value==='object') return '{'+Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}'
  return JSON.stringify(value)
}
export function normalizeFlow(nodes: Array<Partial<RichFlowNode> & Pick<RichFlowNode,'nodeId'|'title'|'required'>>, edges: FlowEdge[]): {nodes:RichFlowNode[];edges:FlowEdge[]} {
  const normalizedNodes=nodes.map(node=>({nodeId:node.nodeId,title:node.title,...(node.nodeType ? {nodeType:node.nodeType} : {}),required:node.required,ownerId:node.ownerId ?? null,impact:node.impact ?? 'keep',join:node.join ?? 'all',...Object.fromEntries(richFields.map(field=>[field,node[field] ?? ''])),...(node.deliverables !== undefined ? {deliverables:node.deliverables} : {})})) as RichFlowNode[]
  const normalizedEdges=edges.map(edge=>({...edge,id:edge.id ?? 'edge-'+createHash('sha256').update(canonical({from:edge.from,to:edge.to,kind:edge.kind,...(edge.condition?{condition:edge.condition}:{})})).digest('hex')}))
  if (new Set(normalizedEdges.map(edge=>edge.id)).size!==normalizedEdges.length) return bad(400,'invalid-input','flow edge identity is not unique')
  return {nodes:normalizedNodes,edges:normalizedEdges}
}
export async function loadFlow(tx: Tx, taskId: string, revision: number): Promise<FlowDocument> {
  const row=(await runSql<{body:FlowDocument}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='flow' AND revision=$2`, [taskId,revision])).rows[0]
  if (!row || !Array.isArray(row.body.nodes) || !Array.isArray(row.body.edges) || row.body.revision!==revision) throw new Error('invalid task flow snapshot')
  return row.body
}
export async function requireReady(tx: Tx, taskId: string, revision: number, nodeId: string): Promise<DependencyCheck[]> {
  const flow=await loadFlow(tx,taskId,revision), incoming=flow.edges.filter(edge=>edge.to===nodeId)
  const definition=flow.nodes.find(node=>node.nodeId===nodeId)
  if (!definition || !['all','any'].includes(definition.join!)) throw new Error('invalid node join in task flow snapshot')
  const prerequisites=incoming.filter(edge=>edge.kind==='dependency' || edge.kind==='conditional')
  if (!prerequisites.length) return []
  const nodes=await currentNodes(tx,taskId), byId=new Map(nodes.map(node=>[node.node_id,node]))
  const dependencies=prerequisites.filter(edge=>edge.kind==='dependency')
  const complete=dependencies.filter(edge=>byId.get(edge.from)?.state==='completed' && byId.get(edge.from)?.decision_id)
  const evidence=(selected:FlowEdge[]):DependencyCheck[]=>selected.map(edge=>{const source=byId.get(edge.from)!;if (!edge.id || !source.decision_id) throw new Error('invalid dependency evidence');return {edgeId:edge.id,sourceNodeId:source.node_id,sourceRoundId:source.round_id,sourceNodeRevision:source.revision,sourceDecisionId:source.decision_id}})
  if (definition.join==='any' && complete.length>0) return evidence([...complete].sort((a,b)=>a.id!.localeCompare(b.id!)))
  if (prerequisites.some(edge=>edge.kind==='conditional')) return bad(503,'unsupported','conditional input needs an explicit decision on a verified source')
  if (definition.join==='all' && complete.length===dependencies.length) return evidence(dependencies)
  return bad(422,'conditions-unmet',definition.join==='any'?'at least one dependency node must be completed first':'dependency nodes must be completed first')
}
export async function requireDownstreamImpact(tx: Tx, taskId:string, flow: FlowDocument, nodes: NodeRow[], affected: Set<string>): Promise<void> {
  const out=new Map<string,string[]>()
  for (const edge of flow.edges) if (edge.kind==='dependency' || edge.kind==='conditional') {
    out.set(edge.from,[...out.get(edge.from) ?? [],edge.to])
    if (edge.kind==='conditional' && edge.condition && edge.condition.nodeId!==edge.from) out.set(edge.condition.nodeId,[...out.get(edge.condition.nodeId) ?? [],edge.to])
  }
  const byId=new Map(nodes.map(node=>[node.node_id,node])), visited=new Set<string>(), pending=[...affected]
  while (pending.length) {
    const id=pending.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    for (const target of out.get(id) ?? []) {
      if (affected.has(target)) { pending.push(target);continue }
      const completed=byId.get(target)
      if (!completed || completed.state!=='completed' && completed.state!=='not-applicable') continue
      const activeEdges=new Set(flow.edges.filter(edge=>edge.to===target && (edge.kind==='dependency' || edge.kind==='conditional')).map(edge=>edge.id))
      if (completed.state==='completed') {
        const checks=await completionChecks(tx,taskId,completed)
        if (checks.some(check=>activeEdges.has(check.edgeId) && affected.has(check.sourceNodeId))) return bad(422,'conditions-unmet','completed downstream nodes require explicit impact or reopening')
      }
      if (completed.applicability_decision_id) {
        const row=(await runSql<{body:{sources:Array<{edgeId:string;predecessor:{nodeId:string;state:string};conditionSource?:{nodeId:string;state:string}}>}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2 AND kind='node-applicability'`, [taskId,completed.applicability_decision_id])).rows[0]
        if (!row || !Array.isArray(row.body.sources)) throw new Error('invalid applicability evidence')
        if (row.body.sources.some(source=>activeEdges.has(source.edgeId) && [source.predecessor,source.conditionSource].some(fact=>fact && fact.state!=='pending' && affected.has(fact.nodeId)))) return bad(422,'conditions-unmet','decided downstream nodes require explicit impact or reopening')
      } else if (completed.state==='not-applicable') throw new Error('not-applicable node has no decision')
    }
  }
}
export async function completionChecks(tx:Tx,taskId:string,node:NodeRow):Promise<DependencyCheck[]> {
  const row=(await runSql<{body:{dependencyChecks?:DependencyCheck[]}}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2 AND kind='node-complete'`, [taskId,node.decision_id])).rows[0]
  if (!row || !Array.isArray(row.body.dependencyChecks) || row.body.dependencyChecks.some(check=>!check.edgeId || !check.sourceNodeId || !check.sourceRoundId || !check.sourceDecisionId || !Number.isSafeInteger(check.sourceNodeRevision))) throw new Error('invalid completion dependency evidence')
  return row.body.dependencyChecks
}
export function isAdditive(old: FlowDocument, candidate: {nodes:RichFlowNode[];edges:FlowEdge[]}, current: NodeRow[]): boolean {
  const previous=new Map(old.nodes.map(node=>[node.nodeId,node])), next=new Map(candidate.nodes.map(node=>[node.nodeId,node]))
  for (const currentNode of current) {
    const before=previous.get(currentNode.node_id), after=next.get(currentNode.node_id)
    if (!before || !after || currentNode.title!==after.title || currentNode.owner_id!==after.ownerId || currentNode.required!==after.required || before.join!==after.join || before.nodeType!==after.nodeType || after.impact!=='keep') return false
    for (const field of richFields) if ((before[field] ?? '')!==(after[field] ?? '')) return false
    if (canonical(before.deliverables ?? []) !== canonical(after.deliverables ?? [])) return false
  }
  const nodeIds=new Set(current.map(node=>node.node_id)), oldEdges=new Set(old.edges.map(edge=>canonical(edge))), newEdges=new Set(candidate.edges.map(edge=>canonical(edge)))
  if ([...oldEdges].some(edge=>!newEdges.has(edge))) return false
  for (const edge of candidate.edges) if (!oldEdges.has(canonical(edge)) && nodeIds.has(edge.to)) return false
  return true
}
export function requireExplicitRichFields(old: FlowDocument, candidate: Array<Partial<RichFlowNode> & Pick<RichFlowNode,'nodeId'>>): void {
  const previous=new Map(old.nodes.map(node=>[node.nodeId,node]))
  for (const node of candidate) {
    const before=previous.get(node.nodeId)
    if (!before) continue
    if (before.join==='any' && node.join===undefined) return bad(400,'invalid-input','existing any join must be retained or explicitly changed')
    for (const field of richFields) if ((before[field] ?? '')!=='' && node[field]===undefined) return bad(400,'invalid-input',`existing ${field} must be retained or explicitly cleared`)
    if (before.deliverables?.length && node.deliverables===undefined) return bad(400,'invalid-input','existing deliverables must be retained or explicitly cleared')
  }
}
