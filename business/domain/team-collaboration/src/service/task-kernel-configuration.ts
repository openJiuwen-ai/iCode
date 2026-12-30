// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, tableName } from './portable.js'
import { createHash } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { TaskTypeConfiguration, TaskTypeConfigurationBasis } from '../../contracts/task-kernel.js'
import type { FlowEdge, FlowNode, KernelAccess, KernelInput, TemplateReference, Tx } from './task-kernel-common.js'
import { bad } from './task-kernel-common.js'
import { projectTemplateDirectory, requireProjectTemplateAdoption } from './project-task-configuration.js'
import { prepareTemplate, workflowPeer, type PreparedTemplate, type ProjectTemplateRevision } from './task-kernel-template.js'

export async function prepareTypeConfiguration(database: PluginDatabase, peer: CallBusinessPlugin, access: KernelAccess, projectId: string, templateId: string, hasPeerPlugin?: (componentId: string) => boolean): Promise<TaskTypeConfiguration> {
  await requireProjectTemplateAdoption(database, projectId)
  const revision = await workflowPeer(peer, {action:'project.template.read',projectId,teamId:access.teamId,templateId}, hasPeerPlugin) as ProjectTemplateRevision
  if (!revision || revision.contractVersion !== 1 || revision.projectId !== projectId || revision.id !== templateId || !Number.isSafeInteger(revision.revision) || revision.revision < 1 || !revision.manifest?.manifestSha256) return bad(409,'basis-changed','invalid project template revision')
  if (revision.deletedAt !== null) return bad(409,'template-deleted','project template is deleted')
  return { teamId:access.teamId, projectRevision:0, source:'project-template', type:{typeId:revision.id,typeRevision:revision.revision,name:revision.title,description:revision.category ?? '',ownerId:access.businessOwnerId,template:{id:revision.id,version:String(revision.revision),manifestSha256:revision.manifest.manifestSha256}} }
}
export const typeConfigurationBasis = (configuration: TaskTypeConfiguration): TaskTypeConfigurationBasis => ({ projectRevision: configuration.projectRevision, source: configuration.source, typeRevision: configuration.type.typeRevision, template: configuration.type.template })

export async function prepareTrialTemplate(_database: PluginDatabase, peer: CallBusinessPlugin, access: KernelAccess, projectId: string, input: KernelInput, hasPeerPlugin?: (componentId: string) => boolean): Promise<PreparedTemplate> {
  const prepared = await prepareTemplate(peer, access, projectId, input, hasPeerPlugin)
  if (!prepared) return bad(400,'invalid-input','template trial requires a fixed template')
  return {...prepared,templateTitle:prepared.manifest.title}
}

export async function prepareConfiguredTemplate(database: PluginDatabase, peer: CallBusinessPlugin, access: KernelAccess, projectId: string, operationId: string, subject: string, input: KernelInput, options?: { hintTypeKey?: string; hasPeerPlugin?: (componentId: string) => boolean }): Promise<PreparedTemplate> {
  await requireProjectTemplateAdoption(database, projectId)
  if (input.templateRef) {
    if (input.templateRef.kind !== 'project') return bad(400,'invalid-input','ordinary tasks require a project template; import shared definitions into the project first')
    if (input.typeKey && input.typeKey !== input.templateRef.id) return bad(400,'invalid-input','task classification must match the selected project template')
    const prepared = await prepareTemplate(peer,access,projectId,input,options?.hasPeerPlugin)
    if (!prepared) throw new Error('project template preparation returned no result')
    return {...prepared,templateTitle:prepared.manifest.title,configuration:{teamId:access.teamId,projectRevision:0,source:'project-template',type:{typeId:prepared.reference.id,typeRevision:Number(input.templateRef.version),name:prepared.manifest.title,description:'',ownerId:access.businessOwnerId,template:{id:prepared.reference.id,version:input.templateRef.version,manifestSha256:prepared.reference.manifestSha256}}}}
  }
  if (input.flow || input.nodeId || input.nodeTitle) return bad(400,'invalid-input','initial task flow is provided by the selected project template')
  if (input.templateId && input.typeKey && input.templateId !== input.typeKey) return bad(400,'invalid-input','conflicting template selection')
  const directory = await projectTemplateDirectory(peer,projectId,access.teamId,true,options?.hasPeerPlugin)
  const explicitTemplateId = input.templateId ?? input.typeKey
  const hintTemplateId = !explicitTemplateId && options?.hintTypeKey
    ? directory.find(item => item.id === options.hintTypeKey && item.deletedAt === null)?.id
    : undefined
  const templateId = explicitTemplateId ?? hintTemplateId ?? directory.find(item=>item.isDefault && item.deletedAt === null)?.id
  if (!templateId) return bad(422,'configuration-required','项目尚未设置默认任务模板，请选择项目模板或设置默认项。')
  const selected = directory.find(item=>item.id === templateId)
  if (!selected) return bad(404,'not-found','project template not found')
  if (selected.deletedAt !== null) return bad(409,'template-deleted','project template is deleted')
  const revision = await workflowPeer(peer,{action:'project.template.read',projectId,teamId:access.teamId,templateId,revision:selected.latestRevision},options?.hasPeerPlugin) as ProjectTemplateRevision
  if (!revision || revision.contractVersion !== 1 || revision.projectId !== projectId || revision.id !== templateId || revision.revision !== selected.latestRevision || revision.manifest?.manifestSha256 !== selected.manifestSha256 || !Array.isArray(revision.manifest.nodes) || revision.manifest.nodes.length < 1 || revision.manifest.nodes.length > 64 || !Array.isArray(revision.manifest.edges)) return bad(409,'basis-changed','project template directory and revision differ')
  if (revision.deletedAt !== null) return bad(409,'template-deleted','project template is deleted')
  const mapping = revision.manifest.nodes.map(node => ({ templateNodeId: node.id, nodeId: `node-${createHash('sha256').update(JSON.stringify([projectId, operationId, node.id])).digest('hex').slice(0, 32)}` }))
  const ids = new Map(mapping.map(item => [item.templateNodeId, item.nodeId]))
  const nodes: FlowNode[] = revision.manifest.nodes.map(node => ({ nodeId: ids.get(node.id)!, title: node.title, required: true, ownerId: input.ownerId === undefined ? subject : input.ownerId, impact: 'keep', join: node.join }))
  const edges: FlowEdge[] = revision.manifest.edges.map(edge => ({ id: edge.id, from: ids.get(edge.from)!, to: ids.get(edge.to)!, kind: edge.kind, ...(edge.label === undefined ? {} : { label: edge.label }), ...(edge.condition ? { condition: { ...edge.condition, nodeId: ids.get(edge.condition.nodeId)! } } : {}) }))
  const reference: TemplateReference = { kind: 'project', id: revision.id, version: String(revision.revision), manifestSha256: revision.manifest.manifestSha256, nodeMapping: mapping }
  const result = await prepareTemplate(peer, access, projectId, { ...input, templateRef: reference, flow: { nodes, edges } }, options?.hasPeerPlugin)
  if (!result) throw new Error('project template preparation returned no result')
  return { ...result, templateTitle: revision.title, configuration: {teamId:access.teamId,projectRevision:0,source:'project-template',type:{typeId:revision.id,typeRevision:revision.revision,name:revision.title,description:revision.category ?? '',ownerId:access.businessOwnerId,template:{id:revision.id,version:String(revision.revision),manifestSha256:revision.manifest.manifestSha256}}} }
}

export async function verifyConfigurationBasis(tx: Tx, _database: PluginDatabase, projectId: string, prepared: { configuration?: TaskTypeConfiguration }): Promise<void> {
  if (prepared.configuration?.source !== 'project-template') return bad(409,'configuration-retired','任务配置已退出；请重新预览当前项目模板。')
  await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-configuration-scope', `project:${projectId}`])])
  const row = (await runSql<{required:boolean}>(tx, `SELECT EXISTS(SELECT 1 FROM ${tableName(tx,'task_configuration_applications')} a LEFT JOIN ${tableName(tx,'task_configuration_project_adoptions')} p ON p.project_id=a.scope_id WHERE a.scope_kind='project' AND a.scope_id=$1 AND NOT a.inherited AND (p.legacy_revision IS NULL OR p.legacy_revision<>a.revision)) AS required`, [projectId])).rows[0]
  if (row?.required !== false) return bad(409,'configuration-migration-required','请先明确采用项目模板。')
}
