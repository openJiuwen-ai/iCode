// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, replayRow, clockSql, tableName } from './portable.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedTaskConfigurationCommand, checkedTaskConfigurationEffective } from '../../contracts/task-configuration.js'
import { bad, projectAccess } from './task-kernel-common.js'
import { TaskConfigurationStore } from './task-configuration-store.js'
import { canManageProjectTemplates } from '../../../collaboration-workflow/contracts/project-directory.js'
import { catalogDigest, projectTemplateAdoption, projectTemplateDirectory, projectTemplateConfiguration } from './project-task-configuration.js'

export class TaskConfigurationService {
  constructor(
    private readonly database: PluginDatabase,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {}
  async effective(value: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    let command
    try { command = checkedTaskConfigurationEffective(value) } catch { return bad(400, 'invalid-input', 'invalid task configuration command') }
    const access = await projectAccess(peer, subject, command.projectId)
    if (access.access === 'public') return { contractVersion:1, projectId:command.projectId, teamId:access.teamId, permissions:{manage:false}, model:'project-templates', templates:[], defaultTemplateId:null, entries:[], source:'project-template', projectRevision:0 }
    const {templates,manage}=await projectTemplateConfiguration(peer,command.projectId,access.teamId,this.hasPeerPlugin)
    const adoption = await projectTemplateAdoption(this.database, command.projectId)
    return { contractVersion:1, projectId:command.projectId, teamId:access.teamId, permissions:{manage}, model:'project-templates', templates, defaultTemplateId:templates.find(item=>item.isDefault)?.id ?? null, catalogDigest:catalogDigest(templates), ...adoption,
      source:'project-template', projectRevision:0,
      entries:templates.map(item=>({typeId:item.id,typeRevision:item.latestRevision,name:item.title,description:item.category ?? '',ownerId:access.businessOwnerId,templateTitle:item.title,template:{id:item.id,version:String(item.latestRevision),manifestSha256:item.manifestSha256}})) }
  }
  async call(value: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    let command
    try { command = checkedTaskConfigurationCommand(value) } catch { return bad(400, 'invalid-input', 'invalid task configuration command') }
    const projectId = command.scope.projectId
    if (!projectId) return bad(422, 'project-required', '任务模板归属项目；请使用 business workflow list --project <projectId>。')
    const access = await projectAccess(peer, subject, projectId)
    if (access.teamId !== command.scope.teamId || access.access !== 'member') return bad(403, 'permission-denied', 'project membership required')
    if (command.action === 'task.configuration.application.get') return {contractVersion:1, application:await new TaskConfigurationStore(this.database).application('project',projectId), retired:true}
    if (command.action !== 'task.configuration.project.adopt') return bad(422, 'configuration-retired', '任务类型和应用配置已退出；请直接管理本项目模板。历史应用仅可读取。')
    if (!await canManageProjectTemplates(peer,access,subject)) return bad(403, 'permission-denied', 'project business owner required')
    const committed = (await replayRow<{same:boolean;receipt:unknown}>(this.database, `SELECT request,receipt FROM ${tableName(this.database,'task_configuration_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
    if (committed) { if (!committed.same) return bad(409,'operation-conflict','operation ID was used for another adoption'); return committed.receipt }
    const templates = await projectTemplateDirectory(peer, projectId, access.teamId, false, this.hasPeerPlugin)
    if (catalogDigest(templates) !== command.input.catalogDigest) return bad(409, 'basis-changed', 'project template directory changed; review it again')
    return this.database.transaction(async tx => {
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-configuration-operation',subject,command.operationId])])
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-configuration-scope', `project:${projectId}`])])
      const prior = (await replayRow<{same:boolean;receipt:unknown}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_configuration_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
      if (prior) { if (!prior.same) return bad(409,'operation-conflict','operation ID was used for another adoption'); return prior.receipt }
      const application = (await runSql<{revision:number}>(tx, `SELECT revision FROM ${tableName(tx,'task_configuration_applications')} WHERE scope_kind='project' AND scope_id=$1 AND NOT inherited`, [projectId])).rows[0]
      if ((application?.revision ?? 0) !== command.input.expectedRevision) return bad(409,'basis-changed','legacy configuration changed')
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_project_adoptions')}(project_id,legacy_revision,catalog_digest,actor_id,operation_id) VALUES($1,$2,$3,$4,$5) ${tx.dialect==='mysql' ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT(project_id) DO UPDATE SET'} legacy_revision=$2,catalog_digest=$3,actor_id=$4,operation_id=$5,adopted_at=${clockSql(tx)}`, [projectId,command.input.expectedRevision,command.input.catalogDigest,subject,command.operationId])
      const receipt = {contractVersion:1,projectId,legacyRevision:command.input.expectedRevision,catalogDigest:command.input.catalogDigest,adopted:true}
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_configuration_operations')}(actor_id,operation_id,request,receipt) VALUES($1,$2,$3,$4)`, [subject,command.operationId,JSON.stringify(command),JSON.stringify(receipt)])
      return receipt
    })
  }
}
