// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError,type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { checkWorkInvocationAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { executeTaskKernelCli,type TaskKernelCliInput } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { ddl as workflowDdl } from '../../../domain/collaboration-workflow/src/service/store.js'
import { ProjectTemplateStore } from '../../../domain/collaboration-workflow/src/service/project-templates.js'
import { builtinTemplate } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { builtinSkillGuidance } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { configuredTaskFixture } from './configured-task-fixture.js'
import { startTeamCollabDatabase } from './team-collaboration-fixture.js'
import { loadPackedReleaseGuidance } from './release-guidance-pack.js'

export const collaborationQueryScenarios = [
  {key:'current-status',prompt:'当前任务什么状态？',businessCalls:1},
  {key:'describe-task',prompt:'找一下负责支付网关幂等和重试的任务，读它的摘要。',businessCalls:2},
  {key:'yesterday-progress',prompt:'找昨天 Member A 说的接口变更。',businessCalls:2,exception:'One member resolution, then one filtered content list; reuse that identity for later queries.'},
] as const

export async function taskQueryFixture() {
  const db=await startTeamCollabDatabase(),carrier=observedTestContext('collaboration-query'),root=await mkdtemp(join(tmpdir(),'collaboration-query-'))
  const gateway=new PluginObjectStorageGateway({schemaVersion:1,stores:{local:{provider:'fs',root:join(root,'objects'),basePrefix:'query/'}},bindings:{'team-collaboration-server':{store:'local',permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60}}})
  const server=createServer((request,response)=>{
    void gateway.transfer(request,response,new URL(request.url!, 'http://localhost')).catch(error=>{if(!response.destroyed){response.writeHead(error.status ?? 500);response.end()}})
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  gateway.setTransferOrigin(()=>`http://127.0.0.1:${(server.address() as {port:number}).port}`)
  const target=await gateway.provision('team-collaboration-server',{permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60})
  let sequence=0,revoked=false,authorityMismatch=false,projectReadFailure=false,publicRead=false
  const storageCall=async <T>(method:string,input:unknown):Promise<T>=>{const r=await target.handle(++sequence,method,[input]);if(!r.ok)throw new ObjectStorageError(r.error.code,r.error.message);return r.value as T}
  const objectStorage:PluginObjectStorage={limits:target.limits,createUploadAccess:i=>storageCall('storage.createUploadAccess',i),createDownloadAccess:i=>storageCall('storage.createDownloadAccess',i),stat:i=>storageCall('storage.stat',i),delete:i=>storageCall('storage.delete',i)}
  Object.assign(globalThis,{BUNDLE_VERSION:'1.0.0',TASK_DELIVERY_GUIDANCE:await builtinSkillGuidance('teams-collaboration'),RELEASE_TRACKING_GUIDANCE_BUNDLE:await loadPackedReleaseGuidance('1.0.0')})
  const {default:setup}=await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context,{database:db.database,dataDir:root,objectStorage})
  const service=carrier.context.get('team-collaboration-server') as {call(input:unknown,principal:{subject:string},peer:unknown):Promise<unknown>}
  const projectId='query-'+randomUUID(),teamId='query-team-'+randomUUID(),configured=await configuredTaskFixture(db.database,teamId)
  for(const statement of workflowDdl)await db.database.query(statement)
  const templates=new ProjectTemplateStore(db.database)
  const peerCalls:string[]=[]
  const sessionReferences = new Map<string, { referenceId: string; projectId: string; sessionId: string; taskId: string; nodeId: string | null; roundId: string | null; linkId: string; createdBy: string; createdAt: string; removedAt?: string }>()
  const peer=(subject:string)=>async(component:string,raw:unknown):Promise<unknown>=>{
    const c=raw as {action:string;projectId:string;memberIds?:string[];userIds?:string[];template:{id:string;version:string};[key:string]:any}
    peerCalls.push(c.action)
    if(component==='session-management-server' && c.action==='project-session.get')return {scope:{kind:'project-session',projectId:c.projectId},sessionId:c.sessionId,title:'Existing project session',ownerId:'source-author',identity:{adapterId:'agent-adapter-icode',instanceId:'source-device',nativeSessionId:'native-source',workspaceId:'source-workspace'}}
    if(component==='session-management-server' && c.action==='project-session.references.for-task') {
      if (typeof c.linkId === 'string') {
        const hit = sessionReferences.get(c.linkId)
        return { projectId: c.projectId, taskId: c.taskId, references: hit && (c.includeRemoved || !hit.removedAt) ? [hit] : [] }
      }
      const refs = [...sessionReferences.values()].filter(r => r.projectId === c.projectId && r.taskId === c.taskId && !r.removedAt)
      return { projectId: c.projectId, taskId: c.taskId, references: refs }
    }
    if(component==='session-management-server' && c.action==='project-session.reference.add') {
      const linkId = typeof c.linkId === 'string' ? c.linkId : c.referenceId
      const existing = sessionReferences.get(linkId)
      if (existing) {
        if (existing.projectId !== c.projectId || existing.taskId !== (c.taskId ?? '') || existing.nodeId !== (c.nodeId ?? null)) {
          throw Object.assign(new Error('session association belongs to another task scope'), { status: 409 })
        }
        if (existing.removedAt || existing.sessionId !== c.sessionId || existing.roundId !== (c.roundId ?? null)) {
          throw Object.assign(new Error('session association identity changed'), { status: 409 })
        }
        return { referenceId: existing.referenceId, outcome: 'existing', sessionId: existing.sessionId, roundId: existing.roundId, linkId, createdAt: existing.createdAt }
      }
      const createdAt = new Date().toISOString()
      const rec = { referenceId: c.referenceId, projectId: c.projectId, sessionId: c.sessionId, taskId: c.taskId ?? '', nodeId: c.nodeId ?? null, roundId: c.roundId ?? null, linkId, createdBy: c.createdBy ?? subject, createdAt }
      sessionReferences.set(linkId, rec)
      return { referenceId: c.referenceId, outcome: 'registered', sessionId: rec.sessionId, roundId: rec.roundId, linkId, createdAt }
    }
    if(component==='session-management-server' && c.action==='project-session.reference.remove') {
      if (typeof c.linkId === 'string') {
        const existing = sessionReferences.get(c.linkId)
        if (!existing) throw Object.assign(new Error('project session association not found'), { status: 404 })
        if (existing.projectId !== c.projectId || existing.taskId !== (c.taskId ?? '') || existing.nodeId !== (c.nodeId ?? null)) {
          throw Object.assign(new Error('session association belongs to another task scope'), { status: 409 })
        }
        existing.removedAt = new Date().toISOString()
        return { referenceId: existing.referenceId, sessionId: existing.sessionId, roundId: existing.roundId, linkId: existing.linkId, createdAt: existing.createdAt, outcome: 'removed' }
      }
      for (const r of sessionReferences.values()) { if (r.referenceId === c.referenceId) r.removedAt = new Date().toISOString() }
      return { referenceId: c.referenceId, outcome: 'removed' }
    }
    if(component==='session-management-server' && c.action==='project-session.reference.update-task-meta')return {projectId:c.projectId,taskId:c.taskId,updatedCount:0}
    if(component==='project-management-server'&&c.action==='project.access.resolve') {
      if(revoked)throw Object.assign(new Error('Project access revoked'),{status:403})
      return publicRead
        ? {contractVersion:1,subject,projectId:authorityMismatch?'wrong-project':c.projectId,teamId,projectRevision:1,membershipRevision:0,businessOwnerId:'owner',visibility:'public',access:'public',rolesRevision:0,roleIds:[],capabilities:[],permissions:{read:true,contribute:false,manage:false,loadContext:false}}
        : {contractVersion:1,subject,projectId:authorityMismatch?'wrong-project':c.projectId,teamId,projectRevision:1,membershipRevision:1,businessOwnerId:'owner',visibility:'team',access:'member',rolesRevision:0,roleIds:subject==='owner'?['owner']:['member'],capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='owner',loadContext:true}}
    }
    if(component==='project-management-server'&&c.action==='project.get') {
      if(projectReadFailure){projectReadFailure=false;throw Object.assign(new Error('Injected project provider failure'),{status:503})}
      return {subject,project:{projectId:c.projectId,name:'Query project'}}
    }
    if(component==='project-management-server'&&c.action==='project.members.check')return {contractVersion:1,subject,projectId:c.projectId,projectRevision:1,membershipRevision:1,members:c.memberIds!.map(userId=>({userId,eligible:true}))}
    if(component==='project-blueprint-server'&&c.action==='project.blueprint.get')return {contractVersion:1,subject,projectId:c.projectId,blueprint:null,permissions:{read:true,publish:false}}
    if(component==='account-access-server'&&c.action==='lookup-employees')return c.userIds!.slice().reverse().map(id=>({id,username:id==='member-a'?'Member A':id==='owner'?'查询验证 Owner':id}))
    if(component==='collaboration-workflow-server'&&c.action==='shared.template.read'){const item=builtinTemplate(teamId,c.projectId??projectId,c.template.id,c.template.version);return item?{contractVersion:1,template:c.template,revision:item.revision,ownerId:'builtin',source:item.source,manifest:item.manifest,publishedAt:item.publishedAt}:configured.peer(c)}
    if(component==='collaboration-workflow-server'&&c.action==='project.template.list'){const result=await templates.list(c.projectId,subject);return {...result,templates:[...result.templates,...configured.peer(c).templates]}}
    if(component==='collaboration-workflow-server'&&c.action==='project.template.read')return (raw as any).templateId.startsWith('fixture.')?configured.peer(c):templates.read(c.projectId,subject,(raw as any).templateId,(raw as any).revision)
    if(component==='collaboration-workflow-server'&&c.action==='definition.validate')return configured.peer(c)
    throw new Error(`Unexpected query fixture dependency ${component}:${c.action}`)
  }
  const calls:unknown[]=[],identity={contractVersion:1 as const,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}
  const invoke=(command:unknown,subject='owner')=>service.call(command,{subject},peer(subject))
  const cli=(input:TaskKernelCliInput)=>executeTaskKernelCli(input,async(command,invocation)=>{if(invocation)checkWorkInvocationAuthority(invocation,identity);calls.push(command);return invoke(command)})
  return {projectId,teamId,configured,database:db.database,carrier,invoke,cli,peer,calls,peerCalls,identity,
    setSessionReferenceCreatedAt(taskId: string, createdAt: string) {
      for (const ref of sessionReferences.values()) { if (ref.taskId === taskId) ref.createdAt = createdAt }
    },
    failProjectReadOnce(){projectReadFailure=true},
    setPublic(value=true){publicRead=value},
    revoke(value=true){revoked=value},mismatch(value=true){authorityMismatch=value},
    async close(){await carrier.context.fiber.dispose();await gateway.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await db.close();await rm(root,{recursive:true,force:true})}}
}
