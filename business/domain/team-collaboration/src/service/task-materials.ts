// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, trialMaterial, mutationLock, returnWrite, replayRow, arrayValues, clockSql, tableName, rowLock, jsonField } from './portable.js'
import { createHash, randomUUID } from 'node:crypto'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import type { ContentObjectDescriptor, ContentUploadObjectDescriptor } from '@icode-teams/plugin-sdk/host/content-stream'
import type { TaskKernelService } from './task-kernel.js'
import { change, projectAccess, sequence } from './task-kernel-common.js'
import { canonical } from './task-kernel-flow.js'
import { containsTerms, queryTerms } from './task-query.js'
import { checkedTaskMaterialCommand, checkedTaskMaterialReference, type TaskMaterial, type TaskMaterialCommand, type TaskMaterialLink, type TaskMaterialReceipt, type TaskMaterialReference, type TaskMaterialScope, type TaskMaterialList } from '../../contracts/task-materials.js'

export const taskMaterialsMigration = { version: '0016_task_materials', statements: [
  `CREATE TABLE task_kernel_material_versions (task_id text NOT NULL REFERENCES task_kernel_tasks(id),material_id text NOT NULL,version integer NOT NULL CHECK(version>0),body jsonb NOT NULL,state text NOT NULL CHECK(state IN ('upload-pending','ready','published')),object_key text,change_tag text,created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),published_at timestamptz,PRIMARY KEY(task_id,material_id,version))`,
  `CREATE TABLE task_kernel_material_links (task_id text NOT NULL,link_id text NOT NULL,material_id text NOT NULL,version integer NOT NULL,node_id text NOT NULL,round_id text NOT NULL,result_id text,created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(task_id,link_id),FOREIGN KEY(task_id,material_id,version) REFERENCES task_kernel_material_versions(task_id,material_id,version),FOREIGN KEY(task_id,node_id,round_id) REFERENCES task_kernel_rounds(task_id,node_id,round_id))`,
  `CREATE INDEX task_kernel_material_public_page ON task_kernel_material_versions(task_id,material_id,version) WHERE state='published'`,
  `CREATE INDEX task_kernel_material_node_links ON task_kernel_material_links(task_id,node_id,material_id,version)`
] } as const
export const taskMaterialsCurrentMigration = { version: '0030_task_material_current_links', statements: [
  'ALTER TABLE task_kernel_material_links ADD COLUMN is_current boolean NOT NULL DEFAULT false',
  `WITH unambiguous AS (
    SELECT task_id,node_id,round_id,result_id,deliverable_key,material_id,min(link_id) AS link_id
    FROM task_kernel_material_links
    GROUP BY task_id,node_id,round_id,result_id,deliverable_key,material_id HAVING count(DISTINCT version)=1
  ) UPDATE task_kernel_material_links l SET is_current=true FROM unambiguous u WHERE l.task_id=u.task_id AND l.link_id=u.link_id`,
  `CREATE UNIQUE INDEX task_kernel_material_current_unique ON task_kernel_material_links
    (task_id,node_id,round_id,result_id,deliverable_key,material_id) NULLS NOT DISTINCT WHERE is_current`,
] } as const
export const taskMaterialsDeliverableMigration = { version: '0028_task_material_deliverables', statements: [
  `ALTER TABLE task_kernel_material_links ADD COLUMN IF NOT EXISTS deliverable_key text`,
  `CREATE INDEX IF NOT EXISTS task_kernel_material_deliverable_idx ON task_kernel_material_links(task_id,node_id,round_id,deliverable_key) WHERE deliverable_key IS NOT NULL`,
] } as const
export const taskMaterialsRemovalMigration = { version: '0032_task_material_removal', statements: [
  `ALTER TABLE task_kernel_material_versions ADD COLUMN IF NOT EXISTS removed_at timestamptz`,
  `ALTER TABLE task_kernel_material_versions ADD COLUMN IF NOT EXISTS removed_by text`,
  `CREATE INDEX IF NOT EXISTS task_kernel_material_active_page ON task_kernel_material_versions(task_id,material_id,version) WHERE state='published' AND removed_at IS NULL`,
] } as const
const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(message),{status,code}) }
type Query = PluginDatabaseTransaction
interface Row { task_id:string;material_id:string;version:number;body:TaskMaterial;state:TaskMaterial['state'];object_key:string|null;change_tag:string|null;created_by:string;created_at:Date;published_at:Date|null;removed_at:Date|null;removed_by:string|null }
interface LinkRow { link_id:string;material_id:string;version:number;node_id:string;round_id:string;result_id:string|null;deliverable_key:string|null;is_current:boolean;created_by:string;created_at:Date }
const material = (r:Row):TaskMaterial => ({...r.body,state:r.state,createdBy:r.created_by,createdAt:new Date(r.created_at).toISOString(),...(r.published_at?{publishedAt:new Date(r.published_at).toISOString()}:{}),...(r.removed_at?{removedAt:new Date(r.removed_at).toISOString()}:{}),...(r.removed_by?{removedBy:r.removed_by}:{})})
const link = (r:LinkRow):TaskMaterialLink => ({linkId:r.link_id,materialId:r.material_id,version:r.version,nodeId:r.node_id,roundId:r.round_id,current:r.is_current,...(r.result_id?{resultId:r.result_id,resultVersion:1 as const}:{}),...(r.deliverable_key?{deliverableKey:r.deliverable_key}:{}),createdBy:r.created_by,createdAt:new Date(r.created_at).toISOString()})
const key = (scope:TaskMaterialScope,id:string,version:number) => `task-materials/${createHash('sha256').update(JSON.stringify([scope.projectId,scope.taskId,id,version])).digest('hex')}-${randomUUID()}`
async function row(db:Query,scope:TaskMaterialScope,id:string,version:number,lock=false):Promise<Row> {
  const r=(await runSql<Row>(db, `SELECT m.* FROM ${tableName(db,'task_kernel_material_versions')} m JOIN ${tableName(db,'task_kernel_tasks')} t ON t.id=m.task_id WHERE t.project_id=$1 AND t.id=$2 AND m.material_id=$3 AND m.version=$4${lock?rowLock(db,'UPDATE','m'):''}`, [scope.projectId,scope.taskId,id,version])).rows[0]
  return r??fail(404,'not-found','Task material version not found')
}
export class TaskMaterialsService {
  constructor(private readonly database:PluginDatabase,private readonly storage:PluginObjectStorage,private readonly tasks:Pick<TaskKernelService,'call'>) {}
  private async authorize(scope:TaskMaterialScope,subject:string,peer:CallBusinessPlugin,write:boolean) {
    const view=await this.tasks.call({contractVersion:1,action:'task.view.get',scope},subject,peer) as {contractVersion:number;subject:string;access:string;task:{projectId:string;taskId:string;ownerId:string|null}}
    if(view.contractVersion!==1||view.subject!==subject||view.task?.projectId!==scope.projectId||view.task.taskId!==scope.taskId||write&&view.access!=='member')return fail(403,'permission-denied','Current Task membership is required')
    return view
  }
  private capabilities() {
    if(this.storage.limits.capabilities?.matchChangeTagDownload!==true||!['upload','download','stat'].every(p=>this.storage.limits.permissions.includes(p as 'upload'|'download'|'stat')))return fail(422,'unsupported-capability','Task files require conditional download and upload/download/stat storage')
  }
  private async verify(r:Row) {
    this.capabilities()
    if(r.body.kind!=='file'||!r.body.file||!r.object_key)return fail(400,'invalid-input','Only an uploaded file can be completed')
    const stat=await this.storage.stat({key:r.object_key})
    if(!stat.found||stat.sizeBytes!==r.body.file.sizeBytes||typeof stat.changeTag!=='string'||!stat.changeTag||stat.changeTag.length>1024||Buffer.byteLength(stat.changeTag)>1024||/[\p{Cc}\p{Cs}]/u.test(stat.changeTag)||stat.contentType!==undefined&&stat.contentType!==r.body.file.contentType)return fail(409,'content-missing','Uploaded Task file is absent or has different metadata')
    if(r.change_tag&&r.change_tag!==stat.changeTag)return fail(409,'content-changed','A completed Task material was replaced')
    return stat.changeTag
  }
  async call(raw:unknown,subject:string,peer:CallBusinessPlugin):Promise<unknown> {
    let c:TaskMaterialCommand
    try{c=checkedTaskMaterialCommand(raw)}catch(error){return fail(400,'invalid-input',error instanceof Error?error.message:'Invalid Task material command')}
    const write='operationId'in c,access=await this.authorize(c.scope,subject,peer,write)
    if(c.action==='task.material.list')return this.list(c,subject,peer)
    if(c.action==='task.material.get') {
      const value=await row(this.database,c.scope,c.input.materialId,c.input.version)
      if(value.removed_at)return fail(404,'not-found','Task material version not found')
      if(value.state!=='published'&&(access.access!=='member'||value.created_by!==subject&&access.task.ownerId!==subject))return fail(404,'not-found','Published Task material not found')
      return {contractVersion:1,material:material(value),links:(await runSql<LinkRow>(this.database, `SELECT * FROM ${tableName(this.database,'task_kernel_material_links')} WHERE task_id=$1 AND material_id=$2 AND version=$3 ORDER BY link_id LIMIT 33`, [c.scope.taskId,c.input.materialId,c.input.version])).rows.map(link)}
    }
    const command=c as Extract<TaskMaterialCommand,{operationId:string}>
    const prior=(await replayRow<{same:boolean;receipt:TaskMaterialReceipt}>(this.database, `SELECT request,receipt FROM ${tableName(this.database,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
    if(prior){if(!prior.same)return fail(409,'operation-conflict','Operation ID already identifies different Task work');return this.result(command,prior.receipt,subject,peer)}
    let verifiedTag:string|undefined,referencedTarget:TaskMaterialReference|undefined
    if(command.action==='task.material.complete') {
      const value=await row(this.database,c.scope,command.input.materialId,command.input.version)
      if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot be modified')
      if(value.created_by!==subject&&access.task.ownerId!==subject)return fail(403,'permission-denied','Uploader or current Task owner is required')
      verifiedTag=await this.verify(value)
    }
    if(command.action==='task.material.publish') {
      const value=await row(this.database,c.scope,command.input.materialId,command.input.version)
      if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot be modified')
      if(value.body.reference){await this.published(value.body.reference,subject,peer);referencedTarget=value.body.reference}
      if(value.body.kind==='file') {
        if(!value.object_key||!value.change_tag)return fail(409,'content-missing','File bytes have not been verified')
        const stat=await this.storage.stat({key:value.object_key})
        if(!stat.found||stat.changeTag!==value.change_tag||stat.sizeBytes!==value.body.file?.sizeBytes)return fail(409,'content-changed','Verified Task material changed before publication')
      }
    }
    if(command.action==='task.material.reference'&&command.input.kind==='reference') {
      if(command.input.reference.scope.projectId!==c.scope.projectId)return fail(400,'scope-mismatch','A Task material reference must stay in the same project')
      await this.published(command.input.reference,subject,peer)
      referencedTarget=command.input.reference
    }
    await this.authorize(command.scope,subject,peer,true)
    const canManageProject = command.action === 'task.material.remove'
      ? (await projectAccess(peer,subject,command.scope.projectId)).permissions.manage
      : false
    const receipt=await this.database.transaction(async tx=>{
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-kernel-operation',subject,command.operationId])])
      const old=(await replayRow<{same:boolean;receipt:TaskMaterialReceipt}>(tx, `SELECT request,receipt FROM ${tableName(tx,'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject,command.operationId,JSON.stringify(command)])).rows[0]
      if(old){if(!old.same)return fail(409,'operation-conflict','Operation ID already identifies different Task work');return old.receipt}
      const lockTaskIds=referencedTarget&&referencedTarget.scope.taskId!==command.scope.taskId?[command.scope.taskId,referencedTarget.scope.taskId]:[command.scope.taskId]
      const lockedTasks=(await runSql<{id:string;owner_id:string|null;status:string}>(tx, `SELECT id,owner_id,status FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND id IN (${arrayValues(tx,'$2')}) ORDER BY id${tx.dialect==='postgres' ? ' COLLATE "C"' : ''}${rowLock(tx,'UPDATE')}`, [command.scope.projectId,lockTaskIds])).rows
      const task=lockedTasks.find(item=>item.id===command.scope.taskId)
      if(!task)return fail(404,'not-found','Task no longer exists')
      if(referencedTarget) {
        const target=await row(tx,referencedTarget.scope,referencedTarget.materialId,referencedTarget.version,true)
        if(target.state!=='published'||target.removed_at)return fail(404,'not-found','Published Task material not found')
      }
      let value:Row,association:TaskMaterialLink|undefined,changeSequence:number|undefined
      if(command.action==='task.material.prepare'||command.action==='task.material.reference') {
        const previous=(await runSql<Row>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND material_id=$2 ORDER BY version DESC LIMIT 1`, [command.scope.taskId,command.input.materialId])).rows[0]
        if(previous&&previous.created_by!==subject&&task.owner_id!==subject)return fail(403,'permission-denied','Material author or current Task owner is required to append a version')
        const file=command.action==='task.material.prepare'
        if(file)this.capabilities()
        const input=command.input,base={materialId:input.materialId,version:input.version,name:input.name,createdBy:subject,createdAt:new Date().toISOString()}
        const body:TaskMaterial=command.action==='task.material.prepare'
          ? {...base,kind:'file',state:'upload-pending',file:{contentType:command.input.contentType,sizeBytes:command.input.sizeBytes,sha256:command.input.sha256},...(command.input.sourcePath?{sourcePath:command.input.sourcePath,source:command.input.source}:{})}
          : {...base,kind:command.input.kind,state:'ready',...(command.input.kind==='url'?{url:command.input.url}:{reference:command.input.reference})}
        if (previous && input.version <= previous.version) {
          value=await row(tx,command.scope,input.materialId,input.version)
          if(value.removed_at)return fail(409,'revision-conflict','Removed material version cannot be reused')
          const descriptor = (item: TaskMaterial) => ({kind:item.kind,name:item.name,file:item.file,sourcePath:item.sourcePath,source:item.source,url:item.url,reference:item.reference})
          if (canonical(descriptor(value.body)) !== canonical(descriptor(body))) return fail(409,'revision-conflict','Existing material version has different immutable content or provenance')
        } else {
          if(input.version!==(previous?previous.version+1:1))return fail(409,'revision-conflict','Material version must append exactly to its immutable series')
          value=(await returnWrite<Row>(tx, `INSERT INTO ${tableName(tx,'task_kernel_material_versions')}(task_id,material_id,version,body,state,object_key,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [command.scope.taskId,input.materialId,input.version,JSON.stringify(body),body.state,file?key(command.scope,input.materialId,input.version):null,subject], `SELECT * FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND material_id=$2 AND version=$3`)).rows[0]!
        }
      }else{
        value=await row(tx,command.scope,command.input.materialId,command.input.version,command.action==='task.material.remove')
        if(command.action==='task.material.remove') {
          if(value.created_by!==subject&&task.owner_id!==subject&&!canManageProject)return fail(403,'permission-denied','Material author, task owner or business owner is required')
          if(['completed','cancelled'].includes(task.status))return fail(409,'revision-conflict','Completed or cancelled tasks cannot remove materials')
          if(value.state!=='published')return fail(409,'revision-conflict','Only published materials can be removed')
          if(!value.removed_at) {
            if((await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_material_links')} WHERE task_id=$1 AND material_id=$2 AND version=$3 LIMIT 1`, [command.scope.taskId,value.material_id,value.version])).rowCount)return fail(409,'revision-conflict','Material linked to a task node or result cannot be removed')
            if((await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_material_versions')} m JOIN ${tableName(tx,'task_kernel_tasks')} t ON t.id=m.task_id WHERE t.project_id=$1 AND m.removed_at IS NULL AND ${jsonField(tx,'m.body','kind')}='reference' AND ${jsonField(tx,'m.body','reference.scope.projectId')}=$1 AND ${jsonField(tx,'m.body','reference.scope.taskId')}=$2 AND ${jsonField(tx,'m.body','reference.materialId')}=$3 AND ${jsonField(tx,'m.body','reference.version')}=$4${tx.dialect==='postgres' ? '::text' : ''} LIMIT 1`, [command.scope.projectId,command.scope.taskId,value.material_id,tx.dialect==='sqlite' ? value.version : String(value.version)])).rowCount)return fail(409,'revision-conflict','Material referenced by another task material cannot be removed')
            if((await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_versions')} v JOIN ${tableName(tx,'task_kernel_tasks')} t ON t.id=v.task_id WHERE t.project_id=$1 AND t.purpose='template-trial' AND v.kind='template' AND (${trialMaterial(tx,'files')} OR ${trialMaterial(tx,'materialFiles')}) LIMIT 1`, [command.scope.projectId,command.scope.taskId,value.material_id,String(value.version)])).rowCount)return fail(409,'revision-conflict','Material pinned by a template trial cannot be removed')
            value=(await returnWrite<Row>(tx, `UPDATE ${tableName(tx,'task_kernel_material_versions')} SET removed_at=${clockSql(tx)},removed_by=$4 WHERE task_id=$1 AND material_id=$2 AND version=$3${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [command.scope.taskId,value.material_id,value.version,subject], `SELECT * FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND material_id=$2 AND version=$3`)).rows[0]!
            changeSequence=await sequence(tx,command.scope.taskId)
            await change(tx,command.scope.taskId,changeSequence,'material-removed',{materialId:value.material_id,version:value.version},subject)
          }
        }else if(command.action==='task.material.complete') {
          if(value.created_by!==subject&&task.owner_id!==subject)return fail(403,'permission-denied','Material author or current Task owner is required')
          if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot be modified')
          if(value.state==='upload-pending')value=(await returnWrite<Row>(tx, `UPDATE ${tableName(tx,'task_kernel_material_versions')} SET state='ready',change_tag=$4 WHERE task_id=$1 AND material_id=$2 AND version=$3${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [command.scope.taskId,value.material_id,value.version,verifiedTag], `SELECT * FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND material_id=$2 AND version=$3`)).rows[0]!
          else if(value.change_tag!==verifiedTag)return fail(409,'content-changed','Completed material no longer matches its verification')
        }else if(command.action==='task.material.publish') {
          if(value.created_by!==subject&&task.owner_id!==subject)return fail(403,'permission-denied','Material author or current Task owner is required')
          if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot be modified')
          if(value.state==='upload-pending')return fail(409,'content-missing','Verify all file bytes before publication')
          if(value.state!=='published') {
            value=(await returnWrite<Row>(tx, `UPDATE ${tableName(tx,'task_kernel_material_versions')} SET state='published',published_at=${clockSql(tx)} WHERE task_id=$1 AND material_id=$2 AND version=$3${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [command.scope.taskId,value.material_id,value.version], `SELECT * FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND material_id=$2 AND version=$3`)).rows[0]!
            changeSequence=await sequence(tx,command.scope.taskId)
            await change(tx,command.scope.taskId,changeSequence,'material-published',{materialId:value.material_id,version:value.version},subject)
          }
        }else{
          if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot be associated')
          if(value.state!=='published')return fail(409,'content-missing','Only a published material can be associated')
          const input=command.input
          const target=(await runSql<{state:string;active:boolean;round_id:string}>(tx, `SELECT r.state,n.active,n.round_id FROM ${tableName(tx,'task_kernel_rounds')} r JOIN ${tableName(tx,'task_kernel_nodes')} n ON n.task_id=r.task_id AND n.node_id=r.node_id WHERE r.task_id=$1 AND r.node_id=$2 AND r.round_id=$3`, [command.scope.taskId,input.nodeId,input.roundId])).rows[0]
          if(!target)return fail(404,'scope-mismatch','Material target node and round must belong to this Task')
          if(input.resultId&&!(await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind='result' AND id=$2 AND node_id=$3 AND round_id=$4`, [command.scope.taskId,input.resultId,input.nodeId,input.roundId])).rows[0])return fail(404,'scope-mismatch','Result must belong to the same Task node and round')
          const context=[command.scope.taskId,input.nodeId,input.roundId,input.resultId??null,input.deliverableKey??null,value.material_id]
          const existing=(await runSql<LinkRow>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_material_links')} WHERE task_id=$1 AND node_id=$2 AND round_id=$3 AND result_id ${tx.dialect==='mysql' ? '<=>' : 'IS NOT DISTINCT FROM'} $4 AND deliverable_key ${tx.dialect==='mysql' ? '<=>' : 'IS NOT DISTINCT FROM'} $5 AND material_id=$6 ORDER BY is_current DESC,(link_id ${tx.dialect==='mysql' ? '<=>' : 'IS NOT DISTINCT FROM'} $7) DESC,link_id LIMIT 1`, [...context,input.expectedLinkId??null])).rows
          const current=existing.find(item=>item.is_current)
          if (current?.version===value.version) {
            association=link(current)
          } else {
          if (['completed','cancelled'].includes(task.status) || !target.active || target.round_id!==input.roundId || !['pending','in-progress'].includes(target.state)) return fail(409,'revision-conflict','A decided or historical node round cannot change its current materials')
          if (existing.length) {
            const expected=current ?? existing.find(item=>item.link_id===input.expectedLinkId)
            if (!expected || expected.link_id!==input.expectedLinkId) return fail(409,'revision-conflict','Material association changed or needs selection; pass its current expectedLinkId')
            if (value.created_by!==subject && task.owner_id!==subject) return fail(403,'permission-denied','Material author or current Task owner is required to replace a submission')
            if (current && value.version<current.version) return fail(409,'revision-conflict','Current material version cannot move backwards')
          } else if (input.expectedLinkId!==undefined) return fail(409,'revision-conflict','Expected material association does not exist')
          const count=(await runSql<{count:string|number}>(tx, `SELECT count(*) AS count FROM ${tableName(tx,'task_kernel_material_links')} WHERE task_id=$1 AND material_id=$2 AND version=$3`, [command.scope.taskId,value.material_id,value.version])).rows[0]
          if(Number(count.count)>=32)return fail(422,'capacity-exceeded','One material version supports at most 32 associations')
          if((await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_kernel_material_links')} WHERE task_id=$1 AND link_id=$2`, [command.scope.taskId,input.linkId])).rowCount)return fail(409,'revision-conflict','Material link identity already exists')
          if (current) await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_material_links')} SET is_current=false WHERE task_id=$1 AND link_id=$2`, [command.scope.taskId,current.link_id])
          association=link((await returnWrite<LinkRow>(tx, `INSERT INTO ${tableName(tx,'task_kernel_material_links')}(task_id,link_id,material_id,version,node_id,round_id,result_id,deliverable_key,created_by,is_current) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true)${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [command.scope.taskId,input.linkId,value.material_id,value.version,input.nodeId,input.roundId,input.resultId??null,input.deliverableKey??null,subject], `SELECT * FROM ${tableName(tx,'task_kernel_material_links')} WHERE task_id=$1 AND link_id=$2`)).rows[0]!)
          await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_nodes')} SET revision=revision+1 WHERE task_id=$1 AND node_id=$2`, [command.scope.taskId,input.nodeId])
          changeSequence=await sequence(tx,command.scope.taskId)
          await change(tx,command.scope.taskId,changeSequence,'material-linked',{linkId:association.linkId,materialId:value.material_id,version:value.version,nodeId:input.nodeId,roundId:input.roundId,...(input.resultId?{resultId:input.resultId,resultVersion:1}:{}),...(input.deliverableKey?{deliverableKey:input.deliverableKey}:{})},subject)
          }
        }
      }
      const result:TaskMaterialReceipt={contractVersion:1,operationId:command.operationId,material:material(value),...(association?{link:association}:{}),...(changeSequence?{changeSequence}:{})}
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject,command.operationId,command.scope.projectId,command.scope.taskId,JSON.stringify(command),JSON.stringify(result)])
      return result
    })
    return this.result(command,receipt,subject,peer)
  }
  private async result(command:Extract<TaskMaterialCommand,{operationId:string}>,receipt:TaskMaterialReceipt,subject:string,peer:CallBusinessPlugin) {
    await this.authorize(command.scope,subject,peer,true)
    if(command.action!=='task.material.prepare')return receipt
    const value=await row(this.database,command.scope,command.input.materialId,command.input.version)
    return {contractVersion:1,receipt,material:material(value)}
  }
  private async published(reference:TaskMaterialReference,subject:string,peer:CallBusinessPlugin):Promise<Row> {
    await this.authorize(reference.scope,subject,peer,false)
    const value=await row(this.database,reference.scope,reference.materialId,reference.version)
    if(value.state!=='published'||value.removed_at)return fail(404,'not-found','Published Task material not found')
    return value
  }
  async uploadDescriptor(raw:unknown,subject:string,peer:CallBusinessPlugin):Promise<ContentUploadObjectDescriptor> {
    let reference:TaskMaterialReference
    try{reference=checkedTaskMaterialReference(raw)}catch{return fail(400,'invalid-input','Invalid Task material upload reference')}
    const access=await this.authorize(reference.scope,subject,peer,true)
    const value=await row(this.database,reference.scope,reference.materialId,reference.version)
    if(value.removed_at)return fail(409,'revision-conflict','Removed Task material cannot accept uploads')
    if(value.created_by!==subject&&access.task.ownerId!==subject)return fail(403,'permission-denied','Material author or current Task owner is required to upload')
    if(value.state!=='upload-pending'||value.body.kind!=='file'||!value.body.file||!value.object_key)return fail(409,'revision-conflict','Only the exact pending file version accepts upload bytes')
    this.capabilities()
    return {kind:'upload',key:value.object_key,...value.body.file,condition:this.storage.limits.capabilities?.createOnlyUpload===true?'create-only':'none'}
  }
  async resolve(raw:unknown,subject:string,peer:CallBusinessPlugin):Promise<ContentObjectDescriptor> {
    let reference=checkedTaskMaterialReference(raw);const seen=new Set<string>()
    for(let depth=0;depth<8;depth++) {
      const id=JSON.stringify(reference);if(seen.has(id))return fail(409,'invalid-reference','Circular material reference');seen.add(id)
      const value=await this.published(reference,subject,peer)
      if(value.body.kind==='url')return fail(422,'unsupported-capability','External URLs retain their source permissions and are not proxied')
      if(value.body.kind==='reference'){reference=value.body.reference!;continue}
      this.capabilities()
      if(!value.change_tag||!value.object_key||!value.body.file)return fail(409,'content-missing','Material has no verified object')
      const info=await this.storage.stat({key:value.object_key})
      if(!info.found||info.changeTag!==value.change_tag||info.sizeBytes!==value.body.file.sizeBytes)return fail(409,'content-changed','Published material was removed or changed')
      return {kind:'object',key:value.object_key,changeTag:value.change_tag,...value.body.file,fileName:value.body.name}
    }
    return fail(422,'capacity-exceeded','Material reference chain exceeds eight versions')
  }
  private async list(c:Extract<TaskMaterialCommand,{action:'task.material.list'}>,subject:string,peer:CallBusinessPlugin):Promise<TaskMaterialList> {
    let after=['',0] as [string,number]
    const filter=createHash('sha256').update(JSON.stringify([subject,c.input.nodeId ?? null,c.input.query ?? null,c.input.kind ?? null,c.input.createdBy ?? null])).digest('hex')
    if(c.input.cursor){let cursor;try{cursor=JSON.parse(Buffer.from(c.input.cursor,'base64url').toString('utf8'))}catch{return fail(400,'invalid-input','Invalid material cursor')};if(!Array.isArray(cursor)||cursor.length!==5||cursor[0]!==c.scope.projectId||cursor[1]!==c.scope.taskId||cursor[2]!==filter||typeof cursor[3]!=='string'||!Number.isSafeInteger(cursor[4])||cursor[4]<0)return fail(400,'invalid-input','Material cursor scope or filter changed');after=[cursor[3],cursor[4]]}
    const rows=(await runSql<Row>(this.database, `SELECT m.* FROM ${tableName(this.database,'task_kernel_material_versions')} m WHERE task_id=$1 AND state='published' AND removed_at IS NULL AND (material_id,version)>($2,$3)
      AND ($5${this.database.dialect==='postgres' ? '::text' : ''} IS NULL OR EXISTS (SELECT 1 FROM ${tableName(this.database,'task_kernel_material_links')} l WHERE l.task_id=m.task_id AND l.material_id=m.material_id AND l.version=m.version AND l.node_id=$5))
      AND ${containsTerms(`concat_ws(' ',${jsonField(this.database,'m.body','name')},${jsonField(this.database,'m.body','url')})`,6,this.database)}
      AND ($7${this.database.dialect==='postgres' ? '::text' : ''} IS NULL OR ${jsonField(this.database,'m.body','kind')}=$7) AND ($8${this.database.dialect==='postgres' ? '::text' : ''} IS NULL OR m.created_by=$8)
      ORDER BY material_id,version LIMIT $4`, [c.scope.taskId,...after,c.input.limit+1,c.input.nodeId ?? null,queryTerms(c.input.query),c.input.kind ?? null,c.input.createdBy ?? null])).rows
    const page=rows.slice(0,c.input.limit),links:TaskMaterialLink[]=[]
    for(const r of page)links.push(...(await runSql<LinkRow>(this.database, `SELECT * FROM ${tableName(this.database,'task_kernel_material_links')} WHERE task_id=$1 AND material_id=$2 AND version=$3 ORDER BY link_id LIMIT 33`, [r.task_id,r.material_id,r.version])).rows.map(link))
    await this.authorize(c.scope,subject,peer,false)
    const last=page.at(-1),hasMore=rows.length>c.input.limit
    return {contractVersion:1,materials:page.map(material),links,nextCursor:hasMore&&last?Buffer.from(JSON.stringify([c.scope.projectId,c.scope.taskId,filter,last.material_id,last.version])).toString('base64url'):null,hasMore}
  }
}
