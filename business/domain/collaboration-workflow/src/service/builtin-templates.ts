// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PublishedTemplate, WorkflowDefinition } from '../contract.js'
import { validateHistoricalBuiltinSource } from '../shared/validate.js'
import { initialTaskTemplates, initialTaskTemplateVersions } from './default-task-templates.js'

const definitions: WorkflowDefinition[] = [
  definition('builtin.direct', '直接处理', 'work', '处理任务', '直接完成需求，必要时依据实际工作追加节点和依赖。'),
  definition('builtin.staged', '分步推进', 'analysis', '分析与拆解', '先分析需求与输入，按分析结果拆分有先后依赖的工作步骤；明确每一步的输入、成果和完成条件，不按人数拆分。'),
  definition('builtin.parallel', '并行协作', 'analysis', '分析与拆解', '先分析需求与输入，按可独立交付的成果划分并行分支；明确分支依赖和汇合验证，避免按人数拆分。'),
]
function definition(id: string, title: string, nodeId: string, nodeTitle: string, guidance: string): WorkflowDefinition {
  const standard = { id: `${id}.${nodeId}`, version: '1.0.0', purpose: nodeTitle, roles: { responsible: ['任务负责人'], participants: [], confirmers: [] }, inputs: {}, outputs: {}, configuration: {}, guidance: [guidance], completion: ['提交可核对的成果'], confirmation: [], display: { icon: 'work', fields: [] } }
  return { schemaVersion: 1, id, title, taskTypes: ['default'], standards: [standard], nodes: [{ id: nodeId, title: nodeTitle, standard: { id: standard.id, version: standard.version }, configuration: {}, join: 'all', inputs: {} }], edges: [] }
}
const records = definitions.map(definition => {
  const source = `export default defineWorkflow(${JSON.stringify(definition, null, 2)});\n`
  const result = validateHistoricalBuiltinSource(source)
  if (!result.valid) throw new Error(`Invalid built-in workflow ${definition.id}: ${JSON.stringify(result.diagnostics)}`)
  return { source, manifest: result.manifest }
})
export const isBuiltinId = (id: string) => id.startsWith('builtin.')
function legacyBuiltinTemplates(teamId: string, projectId: string): PublishedTemplate[] {
  return records.map(({ source, manifest }) => ({ contractVersion: 1, teamId, projectId, template: { id: manifest.id, version: '1.0.0' }, revision: 1, source, manifest, publishedBy: 'builtin', publishedAt: '2026-11-04T00:00:00.000Z', builtin: true }))
}

export function builtinTemplate(teamId: string, projectId: string, id: string, version: string): PublishedTemplate | undefined {
  const existing = legacyBuiltinTemplates(teamId, projectId).find(item => item.template.id === id && item.template.version === version)
  if (existing) return existing
  const initial = initialTaskTemplateVersions.find(item => item.manifest.id === id && item.version === version)
  return initial && { contractVersion: 1, teamId, projectId, template: { id, version }, revision: initial.revision, source: initial.source, manifest: initial.manifest, publishedBy: 'builtin', publishedAt: initial.version === '3.0.0' ? '2026-12-02T00:00:00.000Z' : initial.version === '2.1.0' ? '2026-11-26T00:00:00.000Z' : initial.version === '2.0.0' ? '2026-11-18T00:00:00.000Z' : initial.revision === 1 ? '2026-11-06T00:00:00.000Z' : '2026-11-07T00:00:00.000Z', builtin: true }
}

export function builtinTemplates(teamId: string, projectId: string): PublishedTemplate[] {
  return initialTaskTemplates.map(item => builtinTemplate(teamId, projectId, item.manifest.id, item.version)!)
}

export function builtinSharedTemplates(teamId: string, projectId: string): PublishedTemplate[] {
  return builtinTemplates(teamId, projectId)
}

export function builtinDirectoryTemplates(teamId: string, projectId: string): PublishedTemplate[] {
  return initialTaskTemplateVersions.map(item => builtinTemplate(teamId, projectId, item.manifest.id, item.version)!)
}
