// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, replayRow, arrayValues, tableName, jsonField } from './portable.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { TaskReleaseSummary } from '../../contracts/releases.js'
import { checkedTaskKernelCommand } from '../../contracts/task-kernel.js'
import type { KernelCommand, KernelInput, TaskRow } from './task-kernel-common.js'
import { bad, checkMembers, checkTaskDomains, contributor, projectAccess } from './task-kernel-common.js'
import { readTaskKernel } from './task-kernel-read.js'
import { writeTaskKernel } from './task-kernel-write.js'
import type { PreparedTemplate } from './task-kernel-template.js'
import { prepareConfiguredTemplate, prepareTrialTemplate } from './task-kernel-configuration.js'
import { prepareTypeChange, taskTypePreview, type PreparedTypeChange } from './task-kernel-type.js'
import type { EmployeeDirectoryUser } from '@icode-teams/plugin-sdk/foundation/identity'
import type { TaskListPage, TaskPerson, TaskStatusSummary, TaskView } from '../../contracts/task-kernel.js'
import { TaskRequestAdmission } from './task-kernel-admission.js'
import { projectTemplateClassification, projectTemplateDirectory } from './project-task-configuration.js'
import { createHash } from 'node:crypto'

export class TaskKernelService {
  private readonly requests = new TaskRequestAdmission()
  private readonly inFlightWrites = new Map<string, { digest: string; promise: Promise<unknown> }>()
  constructor(
    private readonly database: PluginDatabase,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {}
  async call(raw: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    let checked
    try { checked=checkedTaskKernelCommand(raw) } catch { return bad(400,'invalid-input','invalid task command') }
    const c=checked as unknown as KernelCommand
    if (!c.operationId) return this.requests.run(() => this.authorized(c, subject, peer),'read')
    const key = JSON.stringify([subject,c.operationId])
    const digest = createHash('sha256').update(JSON.stringify(c, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))) : item)).digest('hex')
    const pending = this.inFlightWrites.get(key)
    if (pending) {
      if (pending.digest !== digest) return bad(409,'operation-conflict','operationId is in flight with a different command')
      const result = await pending.promise
      return this.requests.run(async()=>{contributor(await projectAccess(peer,subject,c.scope.projectId));return result},'read')
    }
    const promise = this.requests.run(() => this.authorized(c, subject, peer)).finally(()=>this.inFlightWrites.delete(key))
    this.inFlightWrites.set(key,{digest,promise})
    return promise
  }
  private async authorized(c: KernelCommand, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    const access=await projectAccess(peer,subject,c.scope.projectId)
    if (c.action==='task.type.preview') return taskTypePreview(this.database,peer,access,c.scope.projectId,c.scope.taskId!,subject,c.input!.typeKey!,this.hasPeerPlugin)
    if (!c.operationId) {
      const result=await readTaskKernel(this.database,c,subject,access)
      if (access.access === 'member' && ['task.list','task.view.get','task.context.get','task.parts.get','node.context.get','task.summary.get'].includes(c.action)) {
        const tasks = c.action === 'task.list' ? (result as TaskListPage).tasks : [(result as TaskView).task]
        const eligible = (task:TaskView['task']) => c.action==='task.summary.get' ? task.typeNameSource==='project-template' : projectTemplateClassification(task.typeKey,task.purpose,task.classificationSource,task.templateRef)
        if (tasks.some(eligible)) {
          const templates = await projectTemplateDirectory(peer,c.scope.projectId,access.teamId,true,this.hasPeerPlugin)
          for (const task of tasks) {
            const current = eligible(task) ? templates.find(item=>item.id===task.typeKey) : undefined
            if (eligible(task) && !current) return bad(409,'basis-changed','project template classification is missing; historical task snapshots remain readable through task.template.get')
            task.displayTypeName = current ? `${current.title}${current.deletedAt === null ? '' : '（已删除）'}` : task.typeName
            task.typeNameSource = current ? 'project-template' : 'snapshot'
          }
        }
      }
      if(c.action==='task.summary.get'){
        const summary=result as TaskStatusSummary
        const ids=[...new Set([summary.task.ownerId,...summary.nodes.map(node=>node.ownerId),...summary.recentProgress.map(entry=>entry.actorId)].filter((id):id is string=>Boolean(id)))]
        return {...summary,people:await this.resolvePeople(ids,subject,c.scope.projectId,peer)}
      }
      if(c.action==='task.view.get' && access.access==='member' && access.permissions.loadContext){
        const view=result as TaskView
        const rows=(await runSql<{id:string}>(this.database, `SELECT DISTINCT id FROM (
          SELECT actor_id AS id FROM ${tableName(this.database,'task_kernel_content')} WHERE task_id=$1
          UNION SELECT actor_id FROM ${tableName(this.database,'task_kernel_requests')} WHERE task_id=$1
          UNION SELECT actor_id FROM ${tableName(this.database,'task_kernel_decisions')} WHERE task_id=$1
          UNION SELECT actor_id FROM ${tableName(this.database,'task_kernel_versions')} WHERE task_id=$1
          UNION SELECT ${jsonField(this.database,'body','previousOwnerId')} FROM ${tableName(this.database,'task_kernel_decisions')} WHERE task_id=$1 AND kind IN ('assignment','task-owner-transfer')
          UNION SELECT ${jsonField(this.database,'body','ownerId')} FROM ${tableName(this.database,'task_kernel_decisions')} WHERE task_id=$1 AND kind IN ('assignment','task-owner-transfer')
        ) actors WHERE id IS NOT NULL AND id<>'' ORDER BY id LIMIT 200`, [c.scope.taskId!])).rows
        const ids=[...new Set([view.task.ownerId,view.task.createdBy,...view.nodes.map(node=>node.ownerId),...rows.map(row=>row.id)].filter((id):id is string=>Boolean(id)))].slice(0,200)
        return {...view,people:await this.resolvePeople(ids,subject,c.scope.projectId,peer)}
      }
      if(c.action==='task.list' && access.access==='member' && access.permissions.loadContext){
        const page=result as TaskListPage
        const ids=[...new Set(page.tasks.flatMap(task=>[task.ownerId,...(task.activeNodeOwnerIds ?? [])]).filter((id):id is string=>Boolean(id)))].slice(0,200)
        return {...page,people:await this.resolvePeople(ids,subject,c.scope.projectId,peer)}
      }
      return result
    }
    contributor(access)
    const prior=(await replayRow<{same:boolean;receipt:unknown}>(this.database, `SELECT request,receipt FROM ${tableName(this.database,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,c.operationId,JSON.stringify(c)])).rows[0]
    if (prior) { if (!prior.same) return bad(409,'operation-conflict','operationId was used for a different command'); return prior.receipt }
    const input=c.input!
    let template:PreparedTemplate | undefined
    let typeChange:PreparedTypeChange | undefined
    try {
      if (c.action==='task.create') {
        template = input.purpose === 'template-trial'
          ? await prepareTrialTemplate(this.database,peer,access,c.scope.projectId,input,this.hasPeerPlugin)
          : await prepareConfiguredTemplate(this.database,peer,access,c.scope.projectId,c.operationId,subject,input,{ hasPeerPlugin: this.hasPeerPlugin })
      } else if (c.action==='task.external.import') {
        const existingImport = (await runSql<{ id: string }>(this.database, `SELECT id FROM ${tableName(this.database,'task_kernel_tasks')} WHERE project_id=$1 AND ${jsonField(this.database,'external_source','identityKey')}=$2 LIMIT 1`, [c.scope.projectId, input.externalSource!.identityKey])).rows[0]
        if (!existingImport) {
          template = await prepareConfiguredTemplate(
            this.database, peer, access, c.scope.projectId, c.operationId, subject,
            { ...input, ownerId: input.ownerId ?? null } as KernelInput,
            { hintTypeKey: input.mappingHints?.typeKey, hasPeerPlugin: this.hasPeerPlugin },
          )
        }
      }
      if (c.action==='task.type.change' || c.action==='task.type.propose') typeChange=await prepareTypeChange(this.database,peer,access,c.scope.projectId,c.scope.taskId!,subject,input,this.hasPeerPlugin)
      const memberIds:string[]=[]
      if (c.action==='task.create' || c.action==='task.external.import' || c.action==='node.assign' || c.action==='task.owner.transfer' || c.action==='task.nodes.assign') { if (input.ownerId) memberIds.push(input.ownerId) }
      if (c.action==='task.create' && input.trialBasis) memberIds.push(...input.trialBasis.participantIds)
      if (c.action==='task.create' && input.flow) for (const node of input.flow.nodes) if (node.ownerId) memberIds.push(node.ownerId)
      if (c.action==='task.flow.apply' || c.action==='task.flow.propose') for (const node of input.nodes) if (node.ownerId) memberIds.push(node.ownerId)
      if (c.action==='task.change.decide' && input.decision==='accept') {
        const proposal=(await runSql<{kind:string;body:KernelInput}>(this.database, `SELECT r.kind,r.body FROM ${tableName(this.database,'task_kernel_requests')} r JOIN ${tableName(this.database,'task_kernel_tasks')} t ON t.id=r.task_id WHERE t.project_id=$1 AND t.id=$2 AND r.id=$3`, [c.scope.projectId,c.scope.taskId,input.proposalId])).rows[0]
        if (!proposal) return bad(404,'not-found','proposal not found')
        if (proposal.kind==='flow') for (const node of proposal.body.nodes) if (node.ownerId) memberIds.push(node.ownerId)
        if (proposal.kind==='type') typeChange=await prepareTypeChange(this.database,peer,access,c.scope.projectId,c.scope.taskId!,subject,proposal.body,this.hasPeerPlugin)
      }
      if (typeChange?.template) for (const node of typeChange.template.nodes) if (node.ownerId) memberIds.push(node.ownerId)
      await checkMembers(peer,c.scope.projectId,subject,[...new Set(memberIds)])
      if (c.action==='task.create' || c.action==='task.attributes.update') {
        await checkTaskDomains(peer, c.scope.projectId, c.action, input, this.hasPeerPlugin)
      }
    } catch (error) {
      const committed=await this.database.transaction(async tx => {
        await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['task-kernel-operation',subject,c.operationId])])
        return (await replayRow<{same:boolean;receipt:unknown}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,c.operationId,JSON.stringify(c)])).rows[0]
      })
      if (committed) { if (!committed.same) return bad(409,'operation-conflict','operationId was used for a different command'); return committed.receipt }
      throw error
    }
    return writeTaskKernel(this.database,c,subject,access,template,typeChange)
  }

  private async resolvePeople(ids: string[], subject: string, projectId: string, peer: CallBusinessPlugin): Promise<TaskPerson[]> {
    const users=ids.length ? await peer('account-access-server',{action:'lookup-employees',userIds:ids}) as EmployeeDirectoryUser[] : []
    const profileText=(value:unknown,max:number):string|undefined=>{if(value===undefined||value==='')return undefined;if(typeof value!=='string'||!value.trim()||value!==value.trim()||value.length>max)throw new Error('Invalid task owner directory response');return value}
    if(!Array.isArray(users)||users.length>ids.length||new Set(users.map(user=>user?.id)).size!==users.length||users.some(user=>!user||!ids.includes(user.id)||typeof user.username!=='string'||!user.username||user.username.length>128))throw new Error('Invalid task owner directory response')
    const current=await projectAccess(peer,subject,projectId)
    if(!current.permissions.loadContext)return bad(403,'permission-denied','project member context access is required')
    return ids.map(id=>{const user=users.find(user=>user.id===id);if(!user)return {id,username:null};const displayName=profileText(user.displayName,128),employeeNumber=profileText(user.employeeNumber,128),department=profileText(user.department,256);return {id,username:user.username,...(displayName?{displayName}:{}),...(employeeNumber?{employeeNumber}:{}),...(department?{department}:{})}})
  }

  async taskSummaries(projectId: string, taskIds: string[], subject: string, peer: CallBusinessPlugin): Promise<TaskReleaseSummary[]> {
    return this.requests.run(()=>this.readTaskSummaries(projectId,taskIds,subject,peer),'read')
  }
  private async readTaskSummaries(projectId: string, taskIds: string[], subject: string, peer: CallBusinessPlugin): Promise<TaskReleaseSummary[]> {
    const access=await projectAccess(peer,subject,projectId)
    if (taskIds.length>128 || new Set(taskIds).size!==taskIds.length) return bad(400,'invalid-input','invalid task summary selection')
    if (!taskIds.length) return []
    const rows=(await runSql<TaskRow>(this.database, `SELECT * FROM ${tableName(this.database,'task_kernel_tasks')} WHERE project_id=$1 AND id IN (${arrayValues(this.database,'$2')}) ORDER BY id`, [projectId,taskIds])).rows
    if (rows.length!==taskIds.length || access.access==='public' && rows.some(row=>row.purpose==='template-trial')) return bad(404,'not-found','task not found')
    const output:TaskReleaseSummary[]=[]
    for (const row of rows) {
      if (!row.owner_id) return bad(422,'conditions-unmet','task has no assigned owner for release tracking')
      const results=(await runSql<{id:string}>(this.database, `SELECT id FROM ${tableName(this.database,'task_kernel_content')} WHERE task_id=$1 AND kind='result' ORDER BY change_sequence LIMIT 129`, [row.id])).rows
      if (results.length>128) return bad(422,'capacity-exceeded','task has too many results for a release summary')
      output.push({projectId,taskId:row.id,revision:row.revision,title:row.title,status:row.status,ownerId:row.owner_id,resultIds:results.map(value=>value.id)})
    }
    return output
  }
}
