// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { Pool } from 'pg'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { PluginObjectStorage, UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { CallBusinessPlugin, CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { taskDomainBindingMigration, taskKernelMigration, taskManagementV1Migration, taskTypeChangeMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { taskConfigurationMigration } from '../../../domain/team-collaboration/src/service/task-configuration-migration.js'
import { configuredTaskFixture } from './configured-task-fixture.js'
import { taskSyncItemMigration } from '../../../domain/team-collaboration/src/service/task-sync-item.js'
import { TaskMaterialsService, taskMaterialsCurrentMigration, taskMaterialsDeliverableMigration, taskMaterialsMigration, taskMaterialsRemovalMigration } from '../../../domain/team-collaboration/src/service/task-materials.js'
import { taskMaterialMaxBytes, type TaskMaterial } from '../../../domain/team-collaboration/contracts/task-materials.js'

export const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
export async function fixture(options: { createOnlyUpload?: boolean; matchChangeTagDownload?: boolean } = {}) {
  const createOnlyUpload = options.createOnlyUpload ?? true
  const matchChangeTagDownload = options.matchChangeTagDownload ?? true
  const schema='task_materials_'+randomUUID().replaceAll('-',''),admin=new Pool({connectionString:testPgOptions().url,max:1})
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool=new Pool({connectionString:testPgOptions().url,max:2,options:`-c search_path=${schema},public`,connectionTimeoutMillis:5000})
  let failOperation:string|undefined
  const database:PluginDatabase={ dialect: 'postgres', schema,
    async query<Row>(sql:string,params?:unknown[]){const result=await pool.query(sql,params);return {rows:result.rows as Row[],rowCount:result.rowCount}},
    async transaction<T>(body:(tx:PluginDatabaseTransaction)=>Promise<T>){
      const client=await pool.connect()
      try{await client.query('BEGIN');const value=await body({ dialect: 'postgres', schema,async query<Row>(sql:string,params?:unknown[]){if(sql.startsWith('INSERT INTO task_kernel_operations')&&params?.[1]===failOperation)throw new Error('injected receipt write failure');const r=await client.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}}});await client.query('COMMIT');return value}
      catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    }
  }
  for(const sql of [...taskKernelMigration.statements,...taskConfigurationMigration.statements,...taskTypeChangeMigration.statements,...taskManagementV1Migration.statements,...taskDomainBindingMigration.statements,...taskMaterialsMigration.statements,...taskMaterialsDeliverableMigration.statements,...taskMaterialsCurrentMigration.statements,...taskMaterialsRemovalMigration.statements,...taskSyncItemMigration.statements])await database.query(sql)
  const configuration=await configuredTaskFixture(database,'team')
  const objects=new Map<string,{bytes:Buffer;tag:string;contentType:string}>(),tickets=new Map<string,{key:string;method:'GET'|'PUT';tag?:string;contentType?:string;contentMd5Base64?:string;createOnly?:boolean}>()
  let onRead:(()=>void)|undefined,onStat:(()=>void)|undefined,reads=0,writes=0
  const server=createServer(async(req,res)=>{
    const ticket=tickets.get(req.url??'')
    if(!ticket||ticket.method!==req.method){res.writeHead(403).end();return}
    if(req.method==='PUT'){
      if(ticket.createOnly&&objects.has(ticket.key)){res.writeHead(412).end();return}
      const parts:Buffer[]=[];for await(const part of req)parts.push(part)
      const body=Buffer.concat(parts)
      if(ticket.contentMd5Base64!==undefined&&(req.headers['content-md5']!==ticket.contentMd5Base64||createHash('md5').update(body).digest('base64')!==ticket.contentMd5Base64)){res.writeHead(400).end();return}
      objects.set(ticket.key,{bytes:body,tag:randomUUID(),contentType:ticket.contentType!});writes++;res.writeHead(201).end();return
    }
    const value=objects.get(ticket.key)
    if(!value||value.tag!==ticket.tag){res.writeHead(412).end();return}
    reads++;onRead?.();res.writeHead(200,{'content-length':value.bytes.length,'content-type':value.contentType})
    for(let offset=0;offset<value.bytes.length;offset+=65536)res.write(value.bytes.subarray(offset,offset+65536))
    res.end()
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw new Error('No fixture address')
  const ticket=(value:{key:string;method:'GET'|'PUT';tag?:string;contentType?:string;contentMd5Base64?:string;createOnly?:boolean})=>{const path='/'+randomUUID();tickets.set(path,value);return `http://127.0.0.1:${address.port}${path}`}
  const storage:PluginObjectStorage={
    limits:{permissions:['upload','download','stat'],maxAccessTtlSeconds:60,maxUploadBytes:taskMaterialMaxBytes,capabilities:{createOnlyUpload,matchChangeTagDownload}},
    async createUploadAccess(input){
      if(input.condition?.kind==='create-only'&&!createOnlyUpload)throw Object.assign(new Error('Storage provider does not support create-only uploads'),{code:'UNSUPPORTED'})
      return {key:input.key,url:ticket({key:input.key,method:'PUT',contentType:input.contentType,contentMd5Base64:input.contentMd5Base64,createOnly:input.condition?.kind==='create-only'}),method:'PUT',body:{kind:'raw'},headers:{'content-type':input.contentType,...(input.contentMd5Base64?{'content-md5':input.contentMd5Base64}:{})},successStatuses:[201],condition:input.condition,expiresAt:new Date(Date.now()+60000).toISOString()}
    },
    async createDownloadAccess(input){
      if(input.condition?.kind==='match-change-tag'&&!matchChangeTagDownload)throw Object.assign(new Error('Storage provider does not support change-tag-bound downloads'),{code:'UNSUPPORTED'})
      return {key:input.key,url:ticket({key:input.key,method:'GET',tag:input.condition?.changeTag}),method:'GET',headers:{},successStatuses:[200],condition:input.condition,expiresAt:new Date(Date.now()+60000).toISOString()}
    },
    async stat({key}){onStat?.();const value=objects.get(key);return value?{found:true,sizeBytes:value.bytes.length,changeTag:value.tag,contentType:value.contentType}:{found:false}},
    async delete(){throw new Error('Fixture deletion is not granted')}
  }
  const members=new Set(['owner','member','other']),kernel=new TaskKernelService(database),service=new TaskMaterialsService(database,storage,kernel)
  const peer=(subject:string):CallBusinessPlugin=>async(component,raw)=>{
    if(component==='account-access-server'){const c=raw as {action:string;userIds?:string[]};if(c.action==='lookup-employees')return c.userIds!.map(id=>({id,username:id}))}
    if(component==='collaboration-workflow-server')return configuration.peer(raw)
    if(component==='project-blueprint-server'){const c=raw as {action:string;projectId:string};if(c.action==='project.blueprint.get')return {contractVersion:1,subject,projectId:c.projectId,blueprint:null,permissions:{read:true,publish:false}}}
    if(component!=='project-management-server')throw new Error('Unexpected peer')
    const c=raw as {action:string;projectId:string;memberIds?:string[]}
    if(c.action==='project.members.check')return {contractVersion:1,subject,projectId:c.projectId,projectRevision:1,membershipRevision:1,members:c.memberIds!.map(userId=>({userId,eligible:members.has(userId)}))}
    if(c.action!=='project.access.resolve')throw new Error('Unexpected authorization action')
    const member=members.has(subject)
    return {contractVersion:1,subject,projectId:c.projectId,teamId:'team',projectRevision:1,membershipRevision:member?1:0,businessOwnerId:'owner',visibility:'public',access:member?'member':'public',rolesRevision:0,roleIds:!member?[]:subject==='owner'?['owner']:['member'],capabilities:!member?[]:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:member,manage:member&&subject==='owner',loadContext:member}}
  }
  const scope={projectId:'project',taskId:randomUUID()}
  try {
    await kernel.call({contractVersion:1,action:'task.create',scope,operationId:randomUUID(),input:configuration.prepare(scope.taskId,{title:'Task materials',goal:'Explicit evidence',completionCriteria:'Verified body',nodeId:'node',nodeTitle:'Delivery',ownerId:'member'})},'owner',peer('owner'))
  } catch (error) {
    await new Promise<void>((resolve,reject)=>server.close(cause=>cause?reject(cause):resolve()))
    await pool.end();await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end()
    throw error
  }
  const view=await kernel.call({contractVersion:1,action:'task.view.get',scope},'owner',peer('owner')) as {nodes:Array<{nodeId:string;round:{roundId:string}}>}
  const node=view.nodes[0]!,root=await mkdtemp(join(tmpdir(),'teams-task-material-')),carrier=observedTestContext('task-materials-test')
  const call=(action:string,input:object,subject='member',operationId:string=randomUUID())=>service.call({contractVersion:1,action,scope,input,...(['task.material.list','task.material.get'].includes(action)?{}:{operationId})},subject,peer(subject))
  const prepare=async(id:string,bytes:Buffer,digest=sha(bytes))=>await call('task.material.prepare',{materialId:id,version:1,name:id+'.bin',contentType:'application/octet-stream',sizeBytes:bytes.length,sha256:digest}) as {contractVersion:number;material:TaskMaterial}
  const put=async(access:UploadAccess,bytes:Buffer)=>new Promise<number>((resolve,reject)=>{const req=request(access.url,{method:'PUT',headers:access.headers},res=>{res.resume();res.once('end',()=>resolve(res.statusCode!))});req.once('error',reject);req.end(bytes)})
  const uploadViaHost=async(materialId:string,version:number,bytes:Buffer,subject='member')=>{
    const descriptor=await service.uploadDescriptor({kind:'task-material',scope,materialId,version},subject,peer(subject))
    const condition=descriptor.condition==='none'?undefined:{kind:'create-only' as const}
    const access=await storage.createUploadAccess({key:descriptor.key,sizeBytes:descriptor.sizeBytes,contentType:descriptor.contentType,expiresInSeconds:60,...(condition?{condition}:{})})
    const status=await put(access,bytes)
    return {descriptor,status}
  }
  const downloads=new Map<string,string>()
  const contentPlugin=(subject='member'):CallClientPlugin=>async(componentId,raw)=>{
    if(componentId!=='account-access')throw new Error('Unexpected client plugin target')
    const input=raw as Record<string,unknown>
    const identity={contractVersion:1 as const,subject,serviceBindingId:'sha256:'+'a'.repeat(64)}
    if(input.action==='request-identity')return identity
    if(input.action==='content.transfer.upload'){
      if(input.componentId!=='team-collaboration-server')throw new Error('Unexpected upload target')
      const descriptor=await service.uploadDescriptor(input.reference,subject,peer(subject))
      const bytes=await readFile(String(input.path))
      if(bytes.length!==descriptor.sizeBytes||sha(bytes)!==descriptor.sha256)throw Object.assign(new Error('content-changed'),{status:409})
      const contentMd5Base64=createHash('md5').update(bytes).digest('base64')
      const condition=descriptor.condition==='none'?undefined:{kind:'create-only' as const}
      const access=await storage.createUploadAccess({key:descriptor.key,sizeBytes:descriptor.sizeBytes,contentType:descriptor.contentType,expiresInSeconds:60,contentMd5Base64,...(condition?{condition}:{})})
      const status=await put(access,bytes)
      if(status===409||status===412)throw Object.assign(new Error('content upload failed (409)'),{status:409,code:'object-exists'})
      if(!access.successStatuses.includes(status))throw Object.assign(new Error(`content upload failed (${status})`),{status})
      return {uploaded:true,mode:'direct',sizeBytes:bytes.length,sha256:descriptor.sha256,contentMd5Base64}
    }
    if(input.action==='content.transfer.download'){
      if(input.componentId!=='team-collaboration-server')throw new Error('Unexpected download target')
      const descriptor=await service.resolve(input.reference,subject,peer(subject))
      const access=await storage.createDownloadAccess({key:descriptor.key,expiresInSeconds:60,condition:{kind:'match-change-tag',changeTag:descriptor.changeTag!}})
      const response=await fetch(access.url,{method:'GET',headers:access.headers})
      if(!access.successStatuses.includes(response.status))throw Object.assign(new Error(`content download failed (${response.status})`),{status:response.status})
      const bytes=Buffer.from(await response.arrayBuffer())
      if(bytes.length!==descriptor.sizeBytes||sha(bytes)!==descriptor.sha256)throw Object.assign(new Error('content does not match the selected version'),{status:409})
      const downloadId=randomUUID(),path=join(root,`${downloadId}.bin`)
      await writeFile(path,bytes)
      downloads.set(downloadId,path)
      return {downloadId,mode:'direct',path,sizeBytes:bytes.length,sha256:descriptor.sha256}
    }
    if(input.action==='content.release'){
      const path=downloads.get(String(input.downloadId))
      if(path){downloads.delete(String(input.downloadId));await rm(path,{force:true})}
      return {released:true}
    }
    throw new Error('Unexpected account-access action')
  }
  return {root,carrier,pool,database,objects,members,kernel,service,configuration,scope,node,peer,call,prepare,put,uploadViaHost,contentPlugin,storage,
    stats:()=>({reads,writes}),onRead:(fn?:()=>void)=>{onRead=fn},onStat:(fn?:()=>void)=>{onStat=fn},failReceipt:(id?:string)=>{failOperation=id},
    async close(){await carrier.context.fiber.dispose();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await pool.end();await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();await rm(root,{recursive:true,force:true})}
  }
}
