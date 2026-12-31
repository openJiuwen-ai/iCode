// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { DraftTrialSnapshot, ProjectTemplateRevision, PublishedTemplate, ValidationResult } from '../../../collaboration-workflow/contracts/contract.js'
import type { SharedTemplateVersion } from '../../../collaboration-workflow/contracts/shared-templates.js'
import type { TaskTypeConfiguration } from '../../contracts/task-kernel.js'
import type { FlowEdge, FlowNode as RichFlowNode, KernelAccess, KernelInput, TemplateReference } from './task-kernel-common.js'
import { bad } from './task-kernel-common.js'
import { canonical, normalizeFlow } from './task-kernel-flow.js'

export type { ProjectTemplateRevision }
export interface PreparedTemplate { reference:TemplateReference; source:string; manifest:PublishedTemplate['manifest']; nodes:RichFlowNode[]; edges:FlowEdge[]; templateTitle?:string; configuration?: TaskTypeConfiguration }
export async function workflowPeer(peer:CallBusinessPlugin, command:unknown, hasPeerPlugin?:(componentId:string)=>boolean):Promise<unknown> {
  if (hasPeerPlugin && !hasPeerPlugin('collaboration-workflow-server')) {
    return bad(503,'dependency-unavailable','published workflow provider is unavailable')
  }
  try { return await peer('collaboration-workflow-server',command) }
  catch (error) {
    if ((error as {code?:unknown})?.code==='INCOMPATIBLE_DEPENDENCY') return bad(503,'dependency-unavailable','published workflow provider is unavailable')
    throw error
  }
}
export async function prepareTemplate(peer:CallBusinessPlugin, access:KernelAccess, projectId:string, input:KernelInput, hasPeerPlugin?:(componentId:string)=>boolean):Promise<PreparedTemplate | undefined> {
  const ref=input.templateRef
  if (!ref) {
    if (input.purpose==='template-trial') return bad(400,'invalid-input','template trial requires a published template')
    return undefined
  }
  let published: PublishedTemplate | DraftTrialSnapshot | SharedTemplateVersion | ProjectTemplateRevision
  if (ref.kind === 'draft-snapshot') {
    if (input.purpose !== 'template-trial' || access.access !== 'member') return bad(403,'permission-denied','draft snapshot is restricted to member template trials')
    const snapshot=await workflowPeer(peer,{action:'trial.snapshot.read',projectId,teamId:access.teamId,snapshotId:ref.snapshotId},hasPeerPlugin) as DraftTrialSnapshot
    if (!snapshot || snapshot.snapshotId!==ref.snapshotId || snapshot.manifest?.id!==ref.id) return bad(409,'basis-changed','draft snapshot does not match the requested reference')
    published=snapshot
  } else if (ref.kind === 'shared') {
    const version=await workflowPeer(peer,{action:'shared.template.read',scope:{teamId:access.teamId,projectId},template:{id:ref.id,version:ref.version}},hasPeerPlugin) as SharedTemplateVersion
    if (!version || version.template?.id!==ref.id || version.template.version!==ref.version) return bad(409,'basis-changed','shared template version does not match the requested reference')
    published=version
  } else if (ref.kind === 'project') {
    const revNum = Number(ref.version)
    if (!Number.isSafeInteger(revNum) || revNum < 1) return bad(400,'invalid-input','invalid project template revision')
    const version=await workflowPeer(peer,{action:'project.template.read',projectId,teamId:access.teamId,templateId:ref.id,revision:revNum},hasPeerPlugin) as ProjectTemplateRevision
    if (!version || version.projectId!==projectId || version.id!==ref.id || version.revision!==revNum) return bad(409,'basis-changed','project template revision does not match the requested reference')
    if (version.deletedAt!==null) return bad(409,'template-deleted','project template has been deleted and cannot be used for new tasks')
    published=version
  } else {
    const version=await workflowPeer(peer,{action:'template.read',projectId,teamId:access.teamId,template:{id:ref.id,version:ref.version}},hasPeerPlugin) as PublishedTemplate
    if (!version || version.template?.id!==ref.id || version.template.version!==ref.version) return bad(409,'basis-changed','published version does not match the requested reference')
    published=version
  }
  if (published.contractVersion!==1
    || ref.kind === 'project' && (!('projectId' in published) || published.projectId!==projectId)
    || ref.kind !== 'shared' && ref.kind !== 'project' && (!('projectId' in published) || published.projectId!==projectId || !('teamId' in published) || published.teamId!==access.teamId)
    || published.manifest?.manifestSha256!==ref.manifestSha256 || typeof published.source!=='string') return bad(409,'basis-changed','template snapshot does not match the requested fixed basis')
  if (Buffer.byteLength(JSON.stringify({source:published.source,manifest:published.manifest,reference:ref}))>4*1024*1024-8192) return bad(422,'capacity-exceeded','template snapshot exceeds the bounded task budget')
  const validation=await workflowPeer(peer,{action:'definition.validate',source:published.source,manifest:published.manifest},hasPeerPlugin) as ValidationResult
  if (validation?.valid === false && validation.diagnostics.some(item => item.code === 'TASK_ANALYSIS_REQUIRED')) return bad(422,'configuration-required','模板不满足当前任务分析合同；请在项目设置 → 任务配置发布含 task-analysis 首节点的新模板修订，或显式选择有效修订。')
  if (!validation || validation.valid!==true || validation.manifest?.manifestSha256!==ref.manifestSha256 || canonical(validation.manifest)!==canonical(published.manifest)) return bad(409,'basis-changed','published template source and manifest do not match')
  const manifest=published.manifest, mapping=new Map(ref.nodeMapping.map(item=>[item.templateNodeId,item.nodeId]))
  if (ref.kind === undefined && !manifest.taskTypes.includes(input.typeKey ?? 'default')) return bad(503,'unsupported','published template does not support this task type')
  if (mapping.size!==manifest.nodes.length || new Set(ref.nodeMapping.map(item=>item.nodeId)).size!==manifest.nodes.length || manifest.nodes.some(node=>!mapping.has(node.id))) return bad(400,'invalid-input','template node mapping must cover each node exactly once')
  const candidates=input.flow?.nodes
  if (!candidates || candidates.length!==manifest.nodes.length) return bad(400,'invalid-input','template adoption requires the complete mapped task flow')
  const byId=new Map(candidates.map(node=>[node.nodeId,node])), standards=new Map(manifest.standards.map(standard=>[`${standard.id}@${standard.version}`,standard]))
  const nodes:RichFlowNode[]=[]
  for (const sourceNode of manifest.nodes) {
    const id=mapping.get(sourceNode.id)!, candidate=byId.get(id), standard=standards.get(`${sourceNode.standard.id}@${sourceNode.standard.version}`)
    if (!candidate || !standard || candidate.title!==sourceNode.title || !candidate.required) return bad(409,'basis-changed','task nodes differ from the published template')
    if (candidate.join!==undefined && candidate.join!==sourceNode.join) return bad(409,'basis-changed','task node join differs from the published template')
    const fields={instructions:standard.guidance.join('\n'),inputs:canonical(standard.inputs),outputs:canonical(standard.outputs),completion:standard.completion.join('\n'),confirmation:standard.confirmation.join('\n')}
    for (const [key,value] of Object.entries(fields)) {
      const supplied=candidate[key as keyof typeof fields]
      if (supplied!==undefined && supplied!==value) return bad(409,'basis-changed','task node description differs from the published template')
    }
    if (candidate.nodeType !== undefined && candidate.nodeType !== standard.nodeType) return bad(409,'basis-changed','task node type differs from the published template')
    if (candidate.deliverables !== undefined && canonical(candidate.deliverables) !== canonical(standard.deliverables ?? [])) return bad(409,'basis-changed','task node deliverables differ from the published template')
    nodes.push({...candidate,...(standard.nodeType ? {nodeType:standard.nodeType} : {}),...(standard.deliverables?.length ? {deliverables:standard.deliverables} : {}),join:sourceNode.join,ownerId:candidate.ownerId ?? null,impact:'keep'})
  }
  const edges:FlowEdge[]=manifest.edges.map(edge=>({id:edge.id,from:mapping.get(edge.from)!,to:mapping.get(edge.to)!,kind:edge.kind,...(edge.label === undefined ? {} : {label:edge.label}),...(edge.condition?{condition:{...edge.condition,nodeId:mapping.get(edge.condition.nodeId)!}}:{})}))
  const expected=normalizeFlow(nodes,edges)
  const actual=normalizeFlow(nodes,input.flow!.edges)
  const sorted=(items:FlowEdge[])=>[...items].sort((a,b)=>a.id!.localeCompare(b.id!))
  if (canonical(sorted(expected.edges))!==canonical(sorted(actual.edges))) return bad(409,'basis-changed','task edges differ from the published template')
  return {reference:ref,source:published.source,manifest,nodes:expected.nodes,edges:expected.edges}
}
