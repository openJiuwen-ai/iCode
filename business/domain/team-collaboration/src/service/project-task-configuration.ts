// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from './portable.js'
import { createHash } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ProjectTemplateSummary } from '../../../collaboration-workflow/contracts/contract.js'
import { checkedProjectTemplateDirectory } from '../../../collaboration-workflow/contracts/project-directory.js'
import { bad } from './task-kernel-common.js'
import { canonical } from './task-kernel-flow.js'
import { workflowPeer } from './task-kernel-template.js'

export async function projectTemplateDirectory(peer: CallBusinessPlugin, projectId: string, teamId: string, includeDeleted = false, hasPeerPlugin?: (componentId: string) => boolean): Promise<ProjectTemplateSummary[]> {
  return checkedProjectTemplateDirectory(await workflowPeer(peer, { action: 'project.template.list', projectId, teamId, ...(includeDeleted ? { includeDeleted: true } : {}) }, hasPeerPlugin), projectId)
}
export const catalogDigest = (templates: ProjectTemplateSummary[]) => createHash('sha256').update(canonical(templates.map(({ id, latestRevision, manifestSha256, isDefault, deletedAt }) => ({ id, latestRevision, manifestSha256, isDefault, deletedAt })).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0))).digest('hex')

export async function projectTemplateAdoption(database: PluginDatabase, projectId: string) {
  const application = (await runSql<{revision:number}>(database, `SELECT revision FROM ${tableName(database,'task_configuration_applications')} WHERE scope_kind='project' AND scope_id=$1 AND NOT inherited`, [projectId])).rows[0]
  const adoption = (await runSql<{legacy_revision:number}>(database, `SELECT legacy_revision FROM ${tableName(database,'task_configuration_project_adoptions')} WHERE project_id=$1`, [projectId])).rows[0]
  return { legacyRevision: application?.revision ?? 0, migrationRequired: !!application && adoption?.legacy_revision !== application.revision }
}
export async function requireProjectTemplateAdoption(database: PluginDatabase, projectId: string) {
  if ((await projectTemplateAdoption(database, projectId)).migrationRequired) return bad(409, 'configuration-migration-required', '项目保存过旧任务配置；请在项目设置 → 任务配置核对项目模板后明确采用。已有任务不受影响。')
}

export async function projectTemplateConfiguration(peer:CallBusinessPlugin,projectId:string,teamId:string,hasPeerPlugin?:(componentId:string)=>boolean) {
  const result=await workflowPeer(peer,{action:'project.template.list',projectId,teamId},hasPeerPlugin) as {permissions?:{manage?:unknown}}
  const templates=checkedProjectTemplateDirectory(result,projectId)
  if(typeof result.permissions?.manage!=='boolean')return bad(502,'dependency-invalid','invalid project template permissions')
  return {templates,manage:result.permissions.manage}
}

export function projectTemplateClassification(typeKey:string,purpose:string,source:string|null|undefined,reference:{kind?:string;id:string}|null):boolean {
  return purpose==='ordinary'&&(source==='project-template'||reference?.kind==='project'||reference?.kind==='shared'&&/^builtin\.task\.(default|feature|bug)$/.test(reference.id)&&['default','feature','bug'].includes(typeKey))
}
