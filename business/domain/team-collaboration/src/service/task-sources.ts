// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, replayRow, tableName, rowLock } from './portable.js'
import { createHash } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedObservation, checkedCurrentSource, observationDigestPayload, sourceIdentityKey, type SourceObservation } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { checkedTaskSourceCommand, type TaskSourceCommand, type TaskSourceLink, type TaskSourceSummary, type TaskSourcePage, type TaskSourceReceipt, type TaskSourceCurrent, type TaskSourceScope } from '../../contracts/task-sources.js'
import type { TaskKernelService } from './task-kernel.js'
import { change, sequence, projectAccess } from './task-kernel-common.js'

export const taskSourcesMigration = {version:'0018_task_sources',statements:[
  `CREATE TABLE task_kernel_source_links (project_id text NOT NULL,task_id text NOT NULL REFERENCES task_kernel_tasks(id),link_id text NOT NULL,document jsonb NOT NULL,PRIMARY KEY(task_id,link_id))`,
  `CREATE INDEX task_kernel_source_links_project ON task_kernel_source_links(project_id,task_id,link_id)`
]} as const
const fail = (status:number,code:string,message:string):never => {throw Object.assign(new Error(message),{status,code})}
type Mutation = Extract<TaskSourceCommand,{operationId:string}>
interface Access {contractVersion:number;subject:string;access:string;task:{projectId:string;taskId:string;requirementRevision:number}}
export class TaskSourcesService {
  constructor(
    private readonly database:PluginDatabase,
    private readonly tasks:Pick<TaskKernelService,'call'>,
    private readonly hasPeerPlugin?:(componentId:string)=>boolean,
  ) {}
  private async authorize(scope:TaskSourceScope,subject:string,peer:CallBusinessPlugin):Promise<void> {
    const value=await this.tasks.call({contractVersion:1,action:'task.view.get',scope},subject,peer) as Access
    if(value?.contractVersion!==1||value.subject!==subject||value.access!=='member'||value.task?.projectId!==scope.projectId||value.task.taskId!==scope.taskId)return fail(403,'permission-denied','Source sharing is limited to current Task project members')
  }
  private observation(raw:unknown):SourceObservation {
    let value:SourceObservation
    try{value=checkedObservation(raw)}catch{return fail(502,'dependency-invalid','Source provider returned an invalid fixed observation')}
    if(createHash('sha256').update(observationDigestPayload(value)).digest('hex')!==value.digest)return fail(502,'dependency-invalid','Source observation digest does not match its fixed content')
    return value
  }
  private async prior(command:Mutation,subject:string):Promise<TaskSourceReceipt|undefined> {
    const row=(await replayRow<{same:boolean;receipt:TaskSourceReceipt}>(this.database, `SELECT request,receipt FROM ${tableName(this.database,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
    if(row&&!row.same)return fail(409,'operation-conflict','Operation ID already identifies other Task work')
    return row?.receipt
  }
  private async load(scope:TaskSourceScope,linkId:string):Promise<TaskSourceLink> {
    const row=(await runSql<{document:TaskSourceLink}>(this.database, `SELECT document FROM ${tableName(this.database,'task_kernel_source_links')} WHERE project_id=$1 AND task_id=$2 AND link_id=$3`, [scope.projectId,scope.taskId,linkId])).rows[0]
    if(!row)return fail(404,'not-found','Fixed Task source link does not exist')
    const link=row.document
    if(link.linkId!==linkId||link.scope?.projectId!==scope.projectId||link.scope.taskId!==scope.taskId||!['attached','detached'].includes(link.state))throw new Error('Invalid persisted Task source scope')
    const observation=this.observation(link.observation)
    if(observation.sharing.projectId!==scope.projectId||observation.sharing.authorizedBy!==link.adoptedBy)throw new Error('Invalid persisted Task source authorization')
    return link
  }
  async call(raw:unknown,subject:string,peer:CallBusinessPlugin):Promise<TaskSourceReceipt|TaskSourcePage|TaskSourceCurrent|{contractVersion:1;source:TaskSourceLink}> {
    let command:TaskSourceCommand
    try{command=checkedTaskSourceCommand(raw)}catch(error){return fail(400,'invalid-input',error instanceof Error?error.message:'Invalid Task source command')}
    await this.authorize(command.scope,subject,peer)
    const {teamId}=await projectAccess(peer,subject,command.scope.projectId)
    if(command.action==='task.source.list')return this.list(command,subject,peer)
    if(command.action==='task.source.get'||command.action==='task.source.current') {
      const source=await this.load(command.scope,command.input.linkId)
      if(command.action==='task.source.get'){await this.authorize(command.scope,subject,peer);return {contractVersion:1,source}}
      if(this.hasPeerPlugin&&!this.hasPeerPlugin('enterprise-connections-server'))return fail(503,'dependency-unavailable','enterprise-connections-server is not available')
      let current
      const rawCurrent=await peer('enterprise-connections-server',{contractVersion:2,teamId,action:'source.current',projectId:command.scope.projectId,connectionId:command.input.connectionId,sourceRef:source.observation.sourceRef})
      try{const value=checkedCurrentSource(rawCurrent);current={sourceRef:value.sourceRef,externalVersion:value.externalVersion,checkedAt:value.checkedAt,evidence:value.evidence}}catch{return fail(502,'dependency-invalid','Source provider returned invalid current state')}
      if(sourceIdentityKey(current.sourceRef)!==sourceIdentityKey(source.observation.sourceRef))return fail(502,'dependency-invalid','Source current identity changed')
      await this.authorize(command.scope,subject,peer)
      return {contractVersion:1,linkId:source.linkId,adoptedDigest:source.observation.digest,current}
    }
    const prior=await this.prior(command,subject)
    if(prior)return prior
    let observation:SourceObservation|undefined
    if(command.action==='task.source.attach') {
      if(this.hasPeerPlugin&&!this.hasPeerPlugin('enterprise-connections-server'))return fail(503,'dependency-unavailable','enterprise-connections-server is not available')
      const operationId='task-source:'+createHash('sha256').update(JSON.stringify([subject,command.operationId])).digest('hex')
      try {
        observation=this.observation(await peer('enterprise-connections-server',{contractVersion:2,teamId,action:'source.observe',projectId:command.scope.projectId,connectionId:command.input.connectionId,sourceRef:command.input.sourceRef,shareScope:command.input.shareScope,operationId}))
      } catch(error) {
        await this.authorize(command.scope,subject,peer)
        const committed=await this.database.transaction(async tx=>{
          await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-kernel-operation',subject,command.operationId])])
          return (await replayRow<{same:boolean;receipt:TaskSourceReceipt}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
        })
        if(committed){if(!committed.same)return fail(409,'operation-conflict','Operation ID already identifies other Task work');return committed.receipt}
        throw error
      }
      if(sourceIdentityKey(observation.sourceRef)!==sourceIdentityKey(command.input.sourceRef)||observation.sharing.projectId!==command.scope.projectId||observation.sharing.authorizedBy!==subject||observation.sharing.scope!==command.input.shareScope)return fail(502,'dependency-invalid','Source observation does not match its explicit sharing authorization')
    }
    await this.authorize(command.scope,subject,peer)
    return this.database.transaction(async tx=>{
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-kernel-operation',subject,command.operationId])])
      const prior=(await replayRow<{same:boolean;receipt:TaskSourceReceipt}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
      if(prior){if(!prior.same)return fail(409,'operation-conflict','Operation ID already identifies other Task work');return prior.receipt}
      const task=(await runSql<{requirement_revision:number}>(tx, `SELECT requirement_revision FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND id=$2${rowLock(tx,'UPDATE')}`, [command.scope.projectId,command.scope.taskId])).rows[0]
      if(!task)return fail(404,'not-found','Task does not exist in the selected project')
      const stored=(await runSql<{document:TaskSourceLink}>(tx, `SELECT document FROM ${tableName(tx,'task_kernel_source_links')} WHERE project_id=$1 AND task_id=$2 AND link_id=$3${rowLock(tx,'UPDATE')}`, [command.scope.projectId,command.scope.taskId,command.input.linkId])).rows[0]
      const now=new Date().toISOString()
      let effect:TaskSourceReceipt['effect']
      if(command.action==='task.source.attach') {
        if(stored)return fail(409,'source-link-exists','A source link is immutable; use its original operation or a new link ID')
        const document:TaskSourceLink={linkId:command.input.linkId,scope:command.scope,state:'attached',adoptedScope:command.input.adoptedScope,reason:command.input.reason,requirementRevision:task.requirement_revision,adoptedBy:subject,adoptedAt:now,observation:observation!,detached:null}
        await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_source_links')}(project_id,task_id,link_id,document) VALUES($1,$2,$3,$4)`, [command.scope.projectId,command.scope.taskId,command.input.linkId,JSON.stringify(document)])
        effect='attached'
      }else{
        if(!stored)return fail(404,'not-found','Fixed Task source link does not exist')
        if(stored.document.scope?.projectId!==command.scope.projectId||stored.document.scope.taskId!==command.scope.taskId||stored.document.linkId!==command.input.linkId||!['attached','detached'].includes(stored.document.state))throw new Error('Invalid persisted Task source scope')
        effect=stored.document.state==='detached'?'unchanged':'detached'
        if(effect==='detached')await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_source_links')} SET document=$4 WHERE project_id=$1 AND task_id=$2 AND link_id=$3`, [command.scope.projectId,command.scope.taskId,command.input.linkId,JSON.stringify({...stored.document,state:'detached',detached:{by:subject,at:now,reason:command.input.reason}})])
      }
      let seq:number|null=null
      if(effect!=='unchanged'){seq=await sequence(tx,command.scope.taskId,'member');await change(tx,command.scope.taskId,seq,command.action,{linkId:command.input.linkId},subject,'member')}
      const receipt:TaskSourceReceipt={contractVersion:1,operationId:command.operationId,state:'committed',linkId:command.input.linkId,effect,changeSequence:seq}
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject,command.operationId,command.scope.projectId,command.scope.taskId,JSON.stringify(command),JSON.stringify(receipt)])
      return receipt
    })
  }
  private async list(command:Extract<TaskSourceCommand,{action:'task.source.list'}>,subject:string,peer:CallBusinessPlugin):Promise<TaskSourcePage> {
    let after=''
    if(command.input.cursor) {
      let cursor:unknown
      try{cursor=JSON.parse(Buffer.from(command.input.cursor,'base64url').toString('utf8'))}catch{return fail(400,'invalid-input','Invalid Task source cursor')}
      if(!Array.isArray(cursor)||cursor.length!==5||cursor[0]!==1||cursor[1]!==command.scope.projectId||cursor[2]!==command.scope.taskId||cursor[3]!==subject||typeof cursor[4]!=='string'||cursor[4].length>128||!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(cursor[4]))return fail(400,'invalid-input','Task source cursor scope or account changed')
      after=cursor[4]
    }
    const rows=(await runSql<{link_id:string;document:TaskSourceSummary}>(this.database, `SELECT link_id,${this.database.dialect==='postgres' ? "document #- '{observation,evidence,text}'" : "json_remove(document,'$.observation.evidence.text')"} AS document FROM ${tableName(this.database,'task_kernel_source_links')} WHERE project_id=$1 AND task_id=$2 AND link_id${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''}>$3${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''} ORDER BY link_id${this.database.dialect==='postgres' ? ' COLLATE "C"' : ''} LIMIT $4`, [command.scope.projectId,command.scope.taskId,after,command.input.limit+1])).rows
    for(const row of rows)if(row.document.linkId!==row.link_id||row.document.scope?.projectId!==command.scope.projectId||row.document.scope.taskId!==command.scope.taskId||row.document.observation?.sharing.projectId!==command.scope.projectId||row.document.observation.sharing.scope!=='project-members')throw new Error('Invalid persisted Task source index')
    await this.authorize(command.scope,subject,peer)
    const sources=rows.slice(0,command.input.limit).map(row=>row.document),hasMore=rows.length>command.input.limit
    return {contractVersion:1,sources,hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify([1,command.scope.projectId,command.scope.taskId,subject,sources.at(-1)!.linkId])).toString('base64url'):null}
  }
}
