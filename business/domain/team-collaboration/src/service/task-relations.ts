// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, jsonField, mutationLock, insertOnce, replayRow, arrayValues, tableName, rowLock } from './portable.js'
import { createHash } from 'node:crypto'
import { containsTerms, queryTerms } from './task-query.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { TaskKernelService } from './task-kernel.js'
import { change, sequence } from './task-kernel-common.js'
import { checkedTaskRelationCommand, type TaskRelation, type TaskRelationCommand, type TaskRelationPage, type TaskRelationReceipt, type TaskRelationScope } from '../../contracts/task-relations.js'

export const taskRelationsMigration = { version: '0017_task_relations', statements: [
  `CREATE TABLE task_kernel_relations (project_id text NOT NULL,left_task_id text NOT NULL REFERENCES task_kernel_tasks(id),right_task_id text NOT NULL REFERENCES task_kernel_tasks(id),created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(project_id,left_task_id,right_task_id),CHECK((left_task_id COLLATE "C") < (right_task_id COLLATE "C")))`,
  `CREATE INDEX task_kernel_relations_right ON task_kernel_relations(project_id,right_task_id,left_task_id)`
] } as const
const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(message),{status,code}) }
interface View { contractVersion:number;subject:string;access:string;task:{projectId:string;taskId:string;title:string;status:TaskRelation['status']} }
interface RelationRow { related_task_id:string;created_by:string;created_at:Date;description_summary:string }
export class TaskRelationsService {
  constructor(private readonly database:PluginDatabase,private readonly tasks:Pick<TaskKernelService,'call'>) {}
  private async authorize(scope:TaskRelationScope,subject:string,peer:CallBusinessPlugin,write:boolean):Promise<View> {
    const value=await this.tasks.call({contractVersion:1,action:'task.view.get',scope},subject,peer) as View
    if(value.contractVersion!==1||value.subject!==subject||value.task?.projectId!==scope.projectId||value.task.taskId!==scope.taskId||!['member','public'].includes(value.access)||write&&value.access!=='member'||typeof value.task.title!=='string'||!['not-started','in-progress','completed','cancelled'].includes(value.task.status))return fail(403,'permission-denied','Current Task access is required at both relation endpoints')
    return value
  }
  async call(raw:unknown,subject:string,peer:CallBusinessPlugin):Promise<TaskRelationReceipt|TaskRelationPage> {
    let command:TaskRelationCommand
    try{command=checkedTaskRelationCommand(raw)}catch(error){return fail(400,'invalid-input',error instanceof Error?error.message:'Invalid Task relation command')}
    const write=command.action!=='task.relation.list'
    await this.authorize(command.scope,subject,peer,write)
    if(command.action==='task.relation.list')return this.list(command,subject,peer)
    await this.authorize({projectId:command.scope.projectId,taskId:command.input.relatedTaskId},subject,peer,true)
    const taskIds=[command.scope.taskId,command.input.relatedTaskId].sort()
    return this.database.transaction(async tx=>{
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-kernel-operation',subject,command.operationId])])
      const prior=(await replayRow<{same:boolean;receipt:TaskRelationReceipt}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
      if(prior){if(!prior.same)return fail(409,'operation-conflict','Operation ID already identifies other Task work');return prior.receipt}
      const locked=await runSql(tx, `SELECT id FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND id IN (${arrayValues(tx,'$2')}) ORDER BY id${tx.dialect==='postgres' ? ' COLLATE "C"' : ''}${rowLock(tx,'UPDATE')}`, [command.scope.projectId,taskIds])
      if(locked.rowCount!==2)return fail(404,'not-found','Both related Tasks must belong to this project')
      const heads=await runSql(tx, `SELECT task_id FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id IN (${arrayValues(tx,'$1')}) ORDER BY task_id${tx.dialect==='postgres' ? ' COLLATE "C"' : ''}${rowLock(tx,'UPDATE')}`, [taskIds])
      if(heads.rowCount!==2)throw new Error('Related Task change heads are incomplete')
      const params=[command.scope.projectId,...taskIds]
      const mutated=command.action==='task.relation.add'
        ? await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_kernel_relations')}(project_id,left_task_id,right_task_id,created_by) VALUES($1,$2,$3,$4)${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [...params,subject])
        : await runSql(tx, `DELETE FROM ${tableName(tx,'task_kernel_relations')} WHERE project_id=$1 AND left_task_id=$2 AND right_task_id=$3`, params)
      const changed=mutated.rowCount===1,changeSequences:TaskRelationReceipt['changeSequences']=[]
      if(changed)for(const taskId of taskIds){const seq=await sequence(tx,taskId);await change(tx,taskId,seq,command.action,{relationChanged:true},subject);changeSequences.push({taskId,sequence:seq})}
      const receipt:TaskRelationReceipt={contractVersion:1,operationId:command.operationId,state:'committed',relatedTaskId:command.input.relatedTaskId,effect:changed?command.action==='task.relation.add'?'added':'removed':'unchanged',changeSequences}
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject,command.operationId,command.scope.projectId,command.scope.taskId,JSON.stringify(command),JSON.stringify(receipt)])
      return receipt
    })
  }
  private async list(command:Extract<TaskRelationCommand,{action:'task.relation.list'}>,subject:string,peer:CallBusinessPlugin):Promise<TaskRelationPage> {
    let after=''
    const filter=createHash('sha256').update(JSON.stringify([subject,command.input.query ?? null,command.input.status ?? null,command.input.createdBy ?? null])).digest('hex')
    if(command.input.cursor){
      let cursor:unknown
      try{cursor=JSON.parse(Buffer.from(command.input.cursor,'base64url').toString('utf8'))}catch{return fail(400,'invalid-input','Invalid Task relation cursor')}
      if(!Array.isArray(cursor)||cursor.length!==5||cursor[0]!==1||cursor[1]!==command.scope.projectId||cursor[2]!==command.scope.taskId||cursor[4]!==filter||typeof cursor[3]!=='string'||cursor[3].length>128||!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(cursor[3]))return fail(400,'invalid-input','Task relation cursor scope changed')
      after=cursor[3]
    }
    const rows=(await runSql<RelationRow>(this.database, `SELECT relations.*,substr(concat_ws(' ',${jsonField(this.database,'v.body','goal')},${jsonField(this.database,'v.body','scope')}),1,320) AS description_summary FROM (
      SELECT right_task_id AS related_task_id,created_by,created_at FROM ${tableName(this.database,'task_kernel_relations')} WHERE project_id=$1 AND left_task_id=$2
      UNION ALL SELECT left_task_id AS related_task_id,created_by,created_at FROM ${tableName(this.database,'task_kernel_relations')} WHERE project_id=$1 AND right_task_id=$2
      ) relations JOIN ${tableName(this.database,'task_kernel_tasks')} t ON t.id=relations.related_task_id AND t.project_id=$1
      LEFT JOIN ${tableName(this.database,'task_kernel_versions')} v ON v.task_id=t.id AND v.kind='requirement' AND v.revision=t.requirement_revision
      WHERE related_task_id${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''} > $3${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''} AND ${containsTerms(`concat_ws(' ',t.title,t.id,${jsonField(this.database,'v.body','goal')},${jsonField(this.database,'v.body','scope')})`,5,this.database)}
        AND ($6${this.database.dialect==='postgres' ? '::text' : ''} IS NULL OR t.status=$6) AND ($7${this.database.dialect==='postgres' ? '::text' : ''} IS NULL OR relations.created_by=$7)
      ORDER BY related_task_id${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''} LIMIT $4`, [command.scope.projectId,command.scope.taskId,after,command.input.limit+1,queryTerms(command.input.query),command.input.status ?? null,command.input.createdBy ?? null])).rows
    const page=rows.slice(0,command.input.limit),relations:TaskRelation[]=[]
    for(const item of rows){
      const value=await this.authorize({projectId:command.scope.projectId,taskId:item.related_task_id},subject,peer,false)
      if(relations.length<command.input.limit)relations.push({relatedTaskId:item.related_task_id,title:value.task.title,descriptionSummary:item.description_summary,status:value.task.status,createdBy:item.created_by,createdAt:new Date(item.created_at).toISOString()})
    }
    await this.authorize(command.scope,subject,peer,false)
    const hasMore=rows.length>command.input.limit,last=page.at(-1)
    return {contractVersion:1,relations,hasMore,nextCursor:hasMore&&last?Buffer.from(JSON.stringify([1,command.scope.projectId,command.scope.taskId,last.related_task_id,filter])).toString('base64url'):null}
  }
}
