// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DraftTrialSnapshot, FieldSpec, NodeStandard, PublishedTemplate, WorkflowDefinition, WorkflowManifest } from '../../../contracts/contract.js'
import type { ExperienceWorkflow } from '@icode-teams/plugin-sdk/ui/workspace'
import type { TaskTrialBasis } from '@icode-teams/internal-collab-ui/experience-trial-contract'
import { builtinTemplateDisplayTitle } from '../template-names.js'

export { builtinTemplateDisplayTitle }

const lines = (value: string) => value.split('\n').map(line => line.trim()).filter(Boolean)
const formatFields = (value: Record<string, FieldSpec>) => Object.keys(value).length ? JSON.stringify(value, null, 2) : ''
const fields = (value: string, label: string): Record<string, FieldSpec> => {
  let parsed: unknown
  try { parsed = JSON.parse(value.trim() || '{}') } catch { throw new Error(`${label}必须是字段定义 JSON`) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label}必须是字段定义对象`)
  return parsed as Record<string, FieldSpec>
}
export const workflowSource = (definition: WorkflowDefinition) => `export default defineWorkflow(${JSON.stringify(definition, null, 2)});\n`
export function definitionOf(manifest: WorkflowManifest): WorkflowDefinition {
  return structuredClone(Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'source' && key !== 'manifestSha256'))) as unknown as WorkflowDefinition
}
export function newWorkflow(id: string): WorkflowDefinition {
  const standard: NodeStandard = { id: `${id}.work`, version: '1.0.0', nodeType: 'task-analysis', purpose: '任务分析', roles: { responsible: ['任务负责人'], participants: [], confirmers: [] }, inputs: {}, outputs: {}, configuration: {}, guidance: ['明确目标、范围和完成标准，确认或细化当前任务的后续流程；沿用已有结论，不重复询问。'], completion: ['提交分析结论并显式确认后续流程修订'], confirmation: [], display: { icon: 'work', fields: [] } }
  return { schemaVersion: 1, id, title: '新任务流模板', taskTypes: ['default'], standards: [standard], nodes: [{ id: 'work', title: '任务分析', standard: { id: standard.id, version: standard.version }, configuration: {}, join: 'all', inputs: {} }], edges: [] }
}
export function copyBuiltinWorkflow(original: WorkflowDefinition, id: string): WorkflowDefinition {
  const result = structuredClone(original)
  const identifiers = new Map(result.standards.map((standard, index) => [standard.id, `${id}.standard-${index + 1}`]))
  result.id = id
  const baseTitle = builtinTemplateDisplayTitle(original.id, original.title)
  const title = Array.from(baseTitle).reduce((value, character) => value.length + character.length <= 115 ? value + character : value, '')
  result.title = `${title} · 副本`
  result.standards = result.standards.map(standard => ({ ...standard, id: identifiers.get(standard.id)! }))
  result.nodes = result.nodes.map(node => ({ ...node, standard: { ...node.standard, id: identifiers.get(node.standard.id)! } }))
  return result
}
export function workflowExperience(definition: WorkflowDefinition, version: string): ExperienceWorkflow {
  return { id: definition.id, version, title: definition.title, description: '', taskTypes: [...definition.taskTypes], nodes: definition.nodes.map(node => {
    const standard = definition.standards.find(s => s.id === node.standard.id && s.version === node.standard.version)
    if (!standard) throw new Error(`节点 ${node.id} 的固定标准缺失`)
    return { id: node.id, title: node.title, nodeType:standard.nodeType, join:node.join, role: standard.roles.responsible.join('、'), instructions: standard.guidance.join('\n'), inputs: formatFields(standard.inputs), outputs: formatFields(standard.outputs), completion: standard.completion.join('\n'), confirmation: standard.confirmation.join('\n'), ...(standard.deliverables?.length ? { deliverables: structuredClone(standard.deliverables) } : {}) }
  }), edges: definition.edges.map(edge => structuredClone(edge)) }
}
export function workflowDefinition(base: WorkflowDefinition, value: ExperienceWorkflow): WorkflowDefinition {
  const standards = [...structuredClone(base.standards)]
  const nodes = value.nodes.map(node => {
    const previous = base.nodes.find(item => item.id === node.id)
    const original = previous && base.standards.find(item => item.id === previous.standard.id && item.version === previous.standard.version)
    const standard: NodeStandard = { ...(original ?? newWorkflow(`${base.id}.${node.id}`.slice(0, 116)).standards[0]!), purpose: original?.purpose ?? node.title, roles: { ...(original?.roles ?? { participants: [], confirmers: [] }), responsible: node.role.split(/[、,，]/).map(s => s.trim()).filter(Boolean) }, inputs: fields(node.inputs ?? '{}', '输入'), outputs: fields(node.outputs ?? '{}', '输出'), guidance: lines(node.instructions), completion: lines(node.completion ?? ''), confirmation: lines(node.confirmation ?? ''), ...(!original && node.deliverables?.length ? { deliverables: structuredClone(node.deliverables) } : {}) }
    if (!original && node.nodeType !== 'task-analysis') delete standard.nodeType
    if (original && JSON.stringify(standard) !== JSON.stringify(original)) {
      const version = original.version.split('.').map(Number); version[2]++; standard.version = version.join('.')
      if (base.nodes.filter(item => item.standard.id === original.id && item.standard.version === original.version).length > 1) standard.id = `${base.id}.${node.id}`.slice(0, 128)
    }
    const existing = standards.find(item => item.id === standard.id && item.version === standard.version)
    if (!existing) standards.push(standard)
    else if (JSON.stringify(existing) !== JSON.stringify(standard)) throw new Error(`标准 ${standard.id}@${standard.version} 已存在不同定义，请在完整定义中更新版本`)
    return { ...(previous ?? { configuration: {}, join: 'all' as const, inputs: {} }), id: node.id, title: node.title, join:node.join??previous?.join??'all', standard: { id: standard.id, version: standard.version } }
  })
  const edges = value.edges.map((edge, index) => ({ ...edge, id: (edge as { id?: string }).id ?? `edge-${index + 1}`, label: (edge as { label?: string }).label ?? ({ dependency: '前置工作', information: '参考信息', conditional: '条件依赖', rework: '返工' })[edge.kind] }))
  return { ...structuredClone(base), title: value.title, taskTypes: [...value.taskTypes], nodes, edges, standards }
}
export function assertPublished(value: unknown, projectId: string, teamId: string): PublishedTemplate {
  const result = value as PublishedTemplate
  if (!result || result.contractVersion !== 1 || result.projectId !== projectId || result.teamId !== teamId || !result.template?.id || !/^\d+\.\d+\.\d+$/.test(result.template.version) || !Number.isSafeInteger(result.revision) || result.revision < 1 || !result.manifest?.source?.sha256 || !result.manifest.manifestSha256 || result.manifest.id !== result.template.id || typeof result.source !== 'string') throw new Error('固定模板响应与项目范围不一致')
  return result
}
export function canonicalWorkflowField(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalWorkflowField).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => `${JSON.stringify(key)}:${canonicalWorkflowField(entry)}`).join(',')}}`
  return JSON.stringify(value)
}
export const taskTypeKey = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
export function trialCreateInput(published: PublishedTemplate | Pick<DraftTrialSnapshot, 'snapshotId' | 'manifest'>, title: string, requirement: string, completionCriteria: string, actorId: string, typeKey = published.manifest.taskTypes[0], trialBasis: TaskTrialBasis = { participantIds: [actorId], materials: [], directory: null }, shared = false) {
  if (!typeKey || !taskTypeKey(typeKey) || !shared && !published.manifest.taskTypes.includes(typeKey)) throw new Error('请选择可用的任务类型')
  const nodes = published.manifest.nodes.map(node => ({ nodeId: node.id, title: node.title, required: true, ownerId: actorId, join: node.join }))
  const reference = 'snapshotId' in published ? { kind: 'draft-snapshot' as const, id: published.manifest.id, snapshotId: published.snapshotId } : shared ? { kind: 'shared' as const, id: published.template.id, version: published.template.version } : { id: published.template.id, version: published.template.version }
  return { title, goal: requirement, completionCriteria, typeKey, purpose: 'template-trial' as const, trialBasis, templateRef: { ...reference, manifestSha256: published.manifest.manifestSha256, nodeMapping: nodes.map(n => ({ templateNodeId: n.nodeId, nodeId: n.nodeId })) }, flow: { nodes, edges: structuredClone(published.manifest.edges) } }
}
