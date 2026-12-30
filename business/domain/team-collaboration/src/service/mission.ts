// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, jsonField, taskInVersion, mutationLock, insertOnce, arrayValues, tableName, rowLock } from './portable.js'
import type { ReleaseVersion } from '../../contracts/releases.js'
import type { Context } from '@deepseek-ai/cordis'
import type { IntakeContext, ConclusionRecord } from '@icode-teams/plugin-sdk/foundation/intake-collaboration'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { conflict, digestOf, now, taskSummary, contextView, currentBasis } from './delivery/model.js'
import type { DeliveryTask, InputReference, PublishedReference, TaskNodeDefinition, BusinessGuidance } from '../../contracts/contract.js'
import { checkedMissionCommand, type Mission, type MissionCommand, type MissionResource, type MissionWork, type MissionTypeDefinition, type ResourceVersion, type ResourceSection } from '../../contracts/mission.js'
import { fail } from './store.js'

interface Providers {projectAccess(projectId:string):Promise<{canManage:boolean}>;validateInputs(projectId:string,inputs:InputReference[]):Promise<void>;validateMembers(projectId:string,userIds:string[]):Promise<void>;discussion?(projectId:string,discussionId:string):Promise<IntakeContext>;conclusion?(projectId:string,ref:{candidateId:string;version:number}):Promise<ConclusionRecord>}
type Tx = PluginDatabaseTransaction
interface VersionBody { summary: string; sections: ResourceSection[]; basedOn: ResourceVersion[]; type: PublishedReference }
interface Cursor { projectId: string; missionId?: string; action: string; nodeId?: string; filterDigest?:string; after: string }
const encode = (v: Cursor) => Buffer.from(JSON.stringify(v)).toString('base64url')
function after(command: Exclude<Extract<MissionCommand,{limit:number}>,{action:'mission.discussion.tasks'}>, initial: string, requiredDigest?:string): string {
  if(!command.cursor)return initial
  let v:Cursor
  try {v=JSON.parse(Buffer.from(command.cursor,'base64url').toString('utf8'))}catch{return fail(400,'invalid Mission cursor')}
  const identity={...(requiredDigest?{filterDigest:requiredDigest}:{}),...(command.action==='mission.search'?{filterDigest:digestOf({query:command.query,resources:command.resources})}:{}),projectId:command.projectId,action:command.action,...('missionId'in command?{missionId:command.missionId}:{}),...('nodeId'in command&&command.nodeId?{nodeId:command.nodeId}:{})}
  if(!v || Object.keys(v).some(k=>!['projectId','missionId','action','nodeId','after','filterDigest'].includes(k)) || digestOf(Object.fromEntries(Object.entries(v).filter(([k])=>k!=='after')))!==digestOf(identity) || typeof v.after!=='string')fail(400,'cursor scope changed')
  return v.after
}
const cursor=(command: Exclude<Extract<MissionCommand,{limit:number}>,{action:'mission.discussion.tasks'}>, value:string,requiredDigest?:string)=>encode({...(requiredDigest?{filterDigest:requiredDigest}:{}),...(command.action==='mission.search'?{filterDigest:digestOf({query:command.query,resources:command.resources})}:{}),projectId:command.projectId,action:command.action,...('missionId'in command?{missionId:command.missionId}:{}),...('nodeId'in command&&command.nodeId?{nodeId:command.nodeId}:{}),after:value})
export async function ensureDeliveryMission(client: Tx, task: DeliveryTask): Promise<void> {
  const mission:Mission={missionId:task.taskId,projectId:task.projectId,revision:1,title:task.agreement.title,goal:task.agreement.goal,ownerId:task.agreement.ownerId,participantIds:task.agreement.participantIds,lifecycle:'open',sources:task.inputs.filter(x=>x.provider!=='team-collaboration'),origin:'delivery-v1',createdAt:task.createdAt}
  await insertOnce(client, `INSERT INTO ${tableName(client,'missions')}(id,project_id,revision,mission) VALUES($1,$2,1,$3)${client.dialect==='mysql' ? '' : ' ON CONFLICT(id) DO NOTHING'}`, [task.taskId,task.projectId,JSON.stringify(mission)])
  const current=await runSql<{mission:Mission}>(client, `SELECT mission FROM ${tableName(client,'missions')} WHERE id=$1 AND project_id=$2${rowLock(client,'UPDATE')}`, [task.taskId,task.projectId])
  const m=current.rows[0]?.mission??fail(404,'Mission not found in project')
  const next={...m,title:task.agreement.title,goal:task.agreement.goal,ownerId:task.agreement.ownerId,participantIds:task.agreement.participantIds,...(task.agreement.dueAt?{dueAt:task.agreement.dueAt}:{})}
  if(!task.agreement.dueAt)delete next.dueAt
  if(digestOf(m)!==digestOf(next)){next.revision++;await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [next.missionId,next.revision,JSON.stringify(next)])}
}
export async function missionChange(client: Tx, missionId:string, kind:string, reference:unknown, actorId:string) {
  await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', ['mission-changes/'+missionId])
  await runSql(client, `INSERT INTO ${tableName(client,'mission_changes')}(mission_id,kind,reference,actor_id) VALUES($1,$2,$3,$4)`, [missionId,kind,JSON.stringify(reference),actorId])
}
export async function validateMissionResources(client:Tx,missionId:string,inputs:InputReference[],outputs:Record<string,ResourceVersion>={},expected:Record<string,{type:PublishedReference;required:boolean}>={},bindings:TaskNodeDefinition['inputBindings']=[]) {
  const refs=[...inputs.filter(i=>i.provider==='team-collaboration'&&i.kind==='resource-version').map(i=>({resourceId:i.id,version:Number(i.revision),digest:i.digest})),...Object.values(outputs),...bindings.filter(b=>b.kind==='resource').map(b=>b.resource!)]
  for(const ref of refs){
    const r=await runSql<{digest:string;body:VersionBody}>(client, `SELECT v.digest,v.body FROM ${tableName(client,'mission_resource_versions')} v JOIN ${tableName(client,'mission_resources')} r ON r.id=v.resource_id WHERE r.mission_id=$1 AND v.resource_id=$2 AND v.version=$3`, [missionId,ref.resourceId,ref.version])
    const row=r.rows[0]??fail(404,'resource version not found in Mission')
    if(row.digest!==ref.digest)fail(409,'fixed resource version digest mismatch')
    for(const binding of bindings)if(binding.kind==='resource'&&binding.resource?.resourceId===ref.resourceId&&binding.resource.version===ref.version){
      if(!binding.resourceType||digestOf(binding.resourceType)!==digestOf(row.body.type))fail(422,'resource input type differs from the node standard')
      if(binding.sectionIds?.some(id=>!row.body.sections.some(section=>section.id===id)))fail(422,'required resource input section does not exist')
    }
    for(const [name,out] of Object.entries(outputs))if(out.resourceId===ref.resourceId&&out.version===ref.version&&(!expected[name]||digestOf(expected[name].type)!==digestOf(row.body.type)))fail(422,'resource output type differs from the adopted node standard')
  }
}
export class MissionService {
  constructor(private readonly database: PluginDatabase,private readonly guidance:BusinessGuidance){}
  private async load(client:Tx,projectId:string,missionId:string,providers:Providers,lock=false):Promise<Mission>{
    const r=await runSql<{mission:Mission}>(client, `SELECT mission FROM ${tableName(client,'missions')} WHERE id=$1 AND project_id=$2${lock?rowLock(client,'UPDATE'):''}`, [missionId,projectId])
    const m=r.rows[0]?.mission??fail(404,'Mission not found in project')
    if(m.missionId!==missionId||m.projectId!==projectId)fail(500,'invalid persisted Mission identity')
    await providers.validateInputs(projectId,m.sources)
    const history=await runSql<{delivery:DeliveryTask}>(client, `SELECT delivery FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2`, [missionId,projectId])
    if(history.rows[0]?.delivery)await providers.validateInputs(projectId,history.rows[0].delivery.inputHistory.flatMap(h=>h.inputs))
    return m
  }
  private async contributor(client:Tx,mission:Mission,actorId:string):Promise<void>{
    if(actorId===mission.ownerId||mission.participantIds.includes(actorId))return
    const r=await runSql<{delivery:DeliveryTask}>(client, `SELECT delivery FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2`, [mission.missionId,mission.projectId])
    const task=r.rows[0]?.delivery
    if(task&&(task.agreement.ownerId===actorId||task.agreement.participantIds.includes(actorId)||task.nodes.some(node=>node.status!=='retired'&&node.participantIds.includes(actorId))))return
    fail(403,'Mission participation is required')
  }
  private async type(client:Tx,projectId:string,reference:PublishedReference,kind?:'mission'|'resource'):Promise<MissionTypeDefinition>{
    if(reference.provider!=='team-collaboration'||!['mission-type','resource-type'].includes(reference.kind)||kind&&reference.kind!==kind+'-type')fail(400,'unsupported Mission definition reference')
    const r=await runSql<{definition:MissionTypeDefinition;digest:string}>(client, `SELECT definition,digest FROM ${tableName(client,'mission_types')} WHERE project_id=$1 AND kind=$2 AND id=$3 AND version=$4`, [projectId,reference.kind.replace('-type',''),reference.id,reference.version])
    const row=r.rows[0]??fail(404,'definition version not found')
    if(row.digest!==reference.digest)fail(409,'definition digest mismatch')
    return row.definition
  }
  private async version(client:Tx,missionId:string,ref:ResourceVersion):Promise<VersionBody>{
    const r=await runSql<{digest:string;body:VersionBody}>(client, `SELECT v.digest,v.body FROM ${tableName(client,'mission_resource_versions')} v JOIN ${tableName(client,'mission_resources')} r ON r.id=v.resource_id WHERE r.mission_id=$1 AND v.resource_id=$2 AND v.version=$3`, [missionId,ref.resourceId,ref.version])
    const row=r.rows[0]??fail(404,'resource version not found in Mission')
    if(row.digest!==ref.digest)fail(409,'resource version digest mismatch')
    return row.body
  }
  private async write(command:MissionCommand&{operationId:string},actorId:string,body:(client:Tx)=>Promise<unknown>){
    return this.database.transaction(async client=>{
      await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['mission-operation',actorId,command.projectId,command.operationId])])
      const r=await runSql<{digest:string;result:unknown}>(client, `SELECT digest,result FROM ${tableName(client,'mission_operations')} WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3`, [actorId,command.projectId,command.operationId])
      const digest=digestOf(command)
      if(r.rows[0]){if(r.rows[0].digest!==digest)fail(409,'operationId has different Mission content');return r.rows[0].result}
      const value=await body(client)
      const result={contractVersion:1,operationId:command.operationId,state:'succeeded',result:value}
      await runSql(client, `INSERT INTO ${tableName(client,'mission_operations')}(actor_id,project_id,operation_id,digest,result) VALUES($1,$2,$3,$4,$5)`, [actorId,command.projectId,command.operationId,digest,JSON.stringify(result)])
      return result
    })
  }
  async call(raw:unknown,actorId:string,providers:Providers):Promise<unknown>{
    let command:MissionCommand
    try{command=checkedMissionCommand(raw)}catch(error){return fail(400,error instanceof Error?error.message:'invalid Mission command')}
    const c=command, access=await providers.projectAccess(c.projectId)
    if(c.action==='mission.operation.get'){
      const row=await runSql<{result:any}>(this.database, `SELECT result FROM ${tableName(this.database,'mission_operations')} WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3`, [actorId,c.projectId,c.operationId])
      const result=row.rows[0]?.result??fail(404,'Mission operation has no committed receipt')
      if(result.result?.missionId)await this.load(this.database,c.projectId,result.result.missionId,providers)
      return result
    }
    if(c.action==='mission.type.get')return {definition:await this.type(this.database,c.projectId,c.reference)}
    if(c.action==='mission.type.publish'){
      if(!access.canManage)fail(403,'project management permission is required to publish definitions')
      return this.write(c,actorId,async client=>{
        const d=c.definition,digest=digestOf(d)
        const reference:PublishedReference={provider:'team-collaboration',kind:d.kind+'-type',id:d.id,version:d.version,digest}
        await insertOnce(client, `INSERT INTO ${tableName(client,'mission_types')}(project_id,kind,id,version,digest,definition) VALUES($1,$2,$3,$4,$5,$6)${client.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [c.projectId,d.kind,d.id,d.version,digest,JSON.stringify(d)])
        await this.type(client,c.projectId,reference,d.kind)
        return {reference}
      })
    }
    if(c.action==='mission.discussion.ensure')return fail(409,'Discussion is independent; explicitly adopt a fixed conclusion with mission.discussion.adopt')
    if(c.action==='mission.discussion.tasks'){
      if(!providers.discussion)fail(503,'Discussion provider unavailable')
      await providers.discussion!(c.projectId,c.discussionId)
      const rows=await runSql<{source_id:string;mission_id:string;snapshot:unknown;digest:string}>(this.database, `SELECT source_id,mission_id,${adoptionSummary(this.database)} AS snapshot,digest FROM ${tableName(this.database,'mission_origins')} WHERE project_id=$1 AND provider='requirement-intake-server' AND kind='discussion-adoption' AND ${jsonField(this.database,'snapshot','discussion.discussionId')}=$2 AND source_id>$3 ORDER BY source_id LIMIT $4`, [c.projectId,c.discussionId,c.after??'',c.limit+1])
      const items=[]
      for(const row of rows.rows.slice(0,c.limit)){const m=await this.load(this.database,c.projectId,row.mission_id,providers);items.push({adoptionId:row.source_id,mission:{...m,...(m.progress?{progress:m.progress.slice(-1)}:{})},snapshot:row.snapshot,metadata:'adoption-summary',origin:{provider:'requirement-intake-server',kind:'discussion-adoption',id:row.source_id,revision:1,digest:row.digest},digest:row.digest})}
      return {items,...(rows.rows.length>c.limit?{nextAfter:rows.rows[c.limit-1].source_id}:{}),complete:rows.rows.length<=c.limit}
    }
    if(c.action==='mission.discussion.adopt'){
      if(!access.canManage)fail(403,'Project management permission is required to adopt a discussion')
      if(!providers.discussion||!providers.conclusion)fail(503,'Discussion and conclusion providers are required')
      const source=await providers.discussion!(c.projectId,c.discussionId),conclusion=await providers.conclusion!(c.projectId,c.conclusion)
      if(source.subject!==actorId||source.discussion.projectId!==c.projectId||source.discussion.discussionId!==c.discussionId||conclusion.projectId!==c.projectId||conclusion.discussionId!==c.discussionId||digestOf(conclusion.ref)!==digestOf(c.conclusion))fail(502,'Discussion adoption source identity mismatch')
      const replay=await runSql<{digest:string;result:any}>(this.database, `SELECT digest,result FROM ${tableName(this.database,'mission_operations')} WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3`, [actorId,c.projectId,c.operationId])
      if(replay.rows[0]){if(replay.rows[0].digest!==digestOf(c))fail(409,'operationId has different Mission content');await this.load(this.database,c.projectId,c.missionId,providers);return replay.rows[0].result}
      conflict(source.discussion.revision,c.expectedRevision,'discussion')
      const refs:InputReference[]=[]
      for(const input of conclusion.inputs){
        const record=source.inputs.find(i=>digestOf(i.ref)===digestOf(input))??fail(409,'Adopted conclusion inputs differ from the discussion basis')
        refs.push({provider:'requirement-intake',kind:'input',id:input.inputId,revision:record.externalVersion,digest:input.digest,scope:{sourceId:input.sourceId}})
      }
      await providers.validateInputs(c.projectId,refs)
      await providers.validateMembers(c.projectId,[c.ownerId,...c.participantIds])
      return this.write(c,actorId,async client=>{
        await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['mission-adoption',c.projectId,c.adoptionId])])
        const used=await runSql(client, `SELECT 1 FROM ${tableName(client,'mission_origins')} WHERE project_id=$1 AND provider=$2 AND kind=$3 AND source_id=$4`, [c.projectId,'requirement-intake-server','discussion-adoption',c.adoptionId])
        if(used.rowCount)fail(409,'Adoption identity already exists; reconcile the original operation')
        let m:Mission
        if(c.expectedMissionRevision===0){
          m={missionId:c.missionId,projectId:c.projectId,revision:1,title:c.title,goal:conclusion.body.goal,ownerId:c.ownerId,participantIds:c.participantIds,sources:refs,lifecycle:'open',origin:'mission',createdAt:now()}
          const inserted=await insertOnce(client, `INSERT INTO ${tableName(client,'missions')}(id,project_id,revision,mission) VALUES($1,$2,1,$3)${client.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [m.missionId,m.projectId,JSON.stringify(m)])
          if(!inserted.rowCount)fail(409,'Mission already exists; explicitly associate its current revision')
        }else{
          m=await this.load(client,c.projectId,c.missionId,providers,true);conflict(m.revision,c.expectedMissionRevision,'Mission')
          if(m.ownerId!==c.ownerId||digestOf(m.participantIds)!==digestOf(c.participantIds))fail(409,'Existing Mission responsibility differs; change its plan explicitly')
          m.sources=[...new Map([...m.sources,...refs].map(ref=>[digestOf(ref),ref])).values()]
          if(m.sources.length>128)fail(422,'Mission source capacity exceeded')
          m.revision++
          await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [m.missionId,m.revision,JSON.stringify(m)])
        }
        const snapshot={discussion:source.discussion,conclusion,adoptedScope:c.adoptedScope,decision:c.decision,decidedBy:actorId,adoptedAt:now(),approval:'explicit-mission-adoption',deliveryAgreement:'not-confirmed'}
        const digest=digestOf(snapshot)
        await runSql(client, `INSERT INTO ${tableName(client,'mission_origins')}(project_id,provider,kind,source_id,mission_id,revision,digest,snapshot) VALUES($1,$2,$3,$4,$5,1,$6,$7)`, [c.projectId,'requirement-intake-server','discussion-adoption',c.adoptionId,m.missionId,digest,JSON.stringify(snapshot)])
        await runSql(client, `INSERT INTO ${tableName(client,'mission_origin_versions')}(mission_id,provider,kind,source_id,revision,digest,snapshot) VALUES($1,$2,$3,$4,1,$5,$6)`, [m.missionId,'requirement-intake-server','discussion-adoption',c.adoptionId,digest,JSON.stringify(snapshot)])
        await missionChange(client,m.missionId,'discussion-adopted',{adoptionId:c.adoptionId,discussionId:c.discussionId,conclusion:c.conclusion,adoptedScope:c.adoptedScope,digest},actorId)
        return {missionId:m.missionId,mission:m,discussion:{id:c.discussionId,revision:c.expectedRevision,digest},approval:'mission-adopted',deliveryAgreement:'not-confirmed'}
      })
    }
    if(c.action==='mission.create'){
      if(!access.canManage)fail(403,'project management permission is required to create a Mission')
      await providers.validateInputs(c.projectId,c.sources)
      await providers.validateMembers(c.projectId,[c.ownerId,...c.participantIds])
      return this.write(c,actorId,async client=>{
        if(c.type)await this.type(client,c.projectId,c.type,'mission')
        const m:Mission={missionId:c.missionId,projectId:c.projectId,revision:1,title:c.title,goal:c.goal,ownerId:c.ownerId,participantIds:c.participantIds,sources:c.sources,lifecycle:'open',origin:'mission',createdAt:now(),...(c.type?{type:c.type}:{})}
        const r=await insertOnce(client, `INSERT INTO ${tableName(client,'missions')}(id,project_id,revision,mission) VALUES($1,$2,1,$3)${client.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [m.missionId,m.projectId,JSON.stringify(m)])
        if(!r.rowCount)fail(409,'Mission identity already exists; query its original operation')
        await missionChange(client,m.missionId,'created',{missionId:m.missionId},actorId)
        return m
      })
    }
    if(c.action==='mission.list'){
      const filterDigest=c.versionId||c.withoutVersion?digestOf({...(c.versionId?{versionId:c.versionId}:{}),withoutVersion:c.withoutVersion??false}):undefined
      const key=after(c,'00000000-0000-0000-0000-000000000000',filterDigest)
      if(!/^[a-f0-9-]{36}$/.test(key))fail(400,'invalid Mission cursor key')
      if(c.versionId){const version=await runSql(this.database, `SELECT 1 FROM ${tableName(this.database,'release_versions')} WHERE project_id=$1 AND version_id=$2`, [c.projectId,c.versionId]);if(!version.rowCount)fail(404,'Planning version not found in project')}
      const inVersion=`EXISTS(SELECT 1 FROM ${tableName(this.database,'release_versions')} v WHERE v.project_id=m.project_id AND ($4${this.database.dialect==='postgres'?'::text':''} IS NULL OR v.version_id=$4) AND ${taskInVersion(this.database,'v.body','m.id',false)})`
      const predicate=c.versionId?` AND ${inVersion}`:c.withoutVersion?` AND NOT ${inVersion}`:''
      const r=await runSql<{id:string;mission:Mission}>(this.database, `SELECT m.id,m.mission FROM ${tableName(this.database,'missions')} m WHERE m.project_id=$1 AND m.id>$2${predicate} ORDER BY m.id LIMIT $3`, [c.projectId,key,c.limit+1,...(predicate?[c.versionId??null]:[])])
      const rows=r.rows.slice(0,c.limit)
      for(const row of rows)await this.load(this.database,c.projectId,row.id,providers)
      return {items:rows.map(r=>({...r.mission,...(r.mission.progress?{progress:r.mission.progress.slice(-1)}:{})})),complete:r.rows.length<=c.limit,nextCursor:r.rows.length>c.limit?cursor(c,rows.at(-1)!.id,filterDigest):null}
    }
    const mission=await this.load(this.database,c.projectId,c.missionId,providers)
    const contribute=()=>this.contributor(this.database,mission,actorId)
    if(c.action==='mission.progress.add'){
      if(!access.canManage)await contribute()
      return this.write(c,actorId,async client=>{
        const current=await this.load(client,c.projectId,c.missionId,providers,true);conflict(current.revision,c.expectedRevision,'Mission')
        if((current.progress?.length??0)>=128)fail(413,'Mission progress history is full')
        const progress={summary:c.summary,questions:c.questions,nextSteps:c.nextSteps,recordedBy:actorId,recordedAt:now()}
        current.progress=[...(current.progress??[]),progress];current.revision++
        await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [current.missionId,current.revision,JSON.stringify(current)])
        await missionChange(client,current.missionId,'mission-progress',progress,actorId)
        return current
      })
    }
    if(c.action==='mission.plan.set'){
      if(!access.canManage&&mission.ownerId!==actorId)fail(403,'Mission planning requires its owner or project manager')
      await providers.validateMembers(c.projectId,[c.ownerId,...c.participantIds])
      return this.write(c,actorId,async client=>{
        const current=await this.load(client,c.projectId,c.missionId,providers,true);conflict(current.revision,c.expectedRevision,'Mission')
        const delivery=await runSql(client, `SELECT 1 FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2 AND delivery IS NOT NULL`, [c.missionId,c.projectId])
        if(delivery.rowCount)fail(409,'Mission has a delivery agreement; update responsibility through delivery.agreement.update')
        current.ownerId=c.ownerId;current.participantIds=c.participantIds
        if(c.dueAt===null)delete current.dueAt;else current.dueAt=c.dueAt
        current.revision++
        await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [current.missionId,current.revision,JSON.stringify(current)])
        await missionChange(client,current.missionId,'plan-updated',{ownerId:c.ownerId,participantIds:c.participantIds,dueAt:c.dueAt,reason:c.reason},actorId)
        return current
      })
    }
    if(c.action==='mission.required'){
      const r=await runSql<{delivery:DeliveryTask}>(this.database, `SELECT delivery FROM ${tableName(this.database,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId])
      const task=r.rows[0]?.delivery??fail(409,'Mission has no confirmed workflow')
      const adopted=c.adoptionId?task.adoptions.find(a=>a.adoptionId===c.adoptionId&&a.nodeId===c.nodeId)??fail(404,'adoption not found in work'):undefined
      const basis=adopted?.basis??currentBasis(task,c.nodeId),basisDigest=digestOf(basis)
      const key=after(c,'0',basisDigest);if(!/^\d{1,10}$/.test(key))fail(400,'invalid required-input cursor')
      const start=Number(key),items=basis.inputs.slice(start,start+c.limit).map(input=>({input,reason:adopted?'explicit-adoption':'current-proposal',...(input.provider==='team-collaboration'&&input.kind==='result'?{resources:task.results.find(result=>result.resultId===input.id)?.draft.resources??{}}:{})}))
      const complete=start+items.length>=basis.inputs.length
      return {items,complete,nextCursor:complete?null:cursor(c,String(start+items.length),basisDigest),basisDigest,total:basis.inputs.length,agreementRevision:basis.agreementRevision,workflowRevision:basis.workflowRevision,specification:basis.specification,...(adopted?{adoptionId:adopted.adoptionId}:{}),adoption:'not-changed'}
    }
    if(c.action==='mission.releases'){
      const key=after(c,'')
      const r=await runSql<{version_id:string;body:ReleaseVersion}>(this.database, `SELECT version_id,body FROM ${tableName(this.database,'release_versions')} WHERE project_id=$1 AND version_id>$2 AND ${taskInVersion(this.database,'body','$3')} ORDER BY version_id LIMIT $4`, [c.projectId,key,c.missionId,c.limit+1])
      const rows=r.rows.slice(0,c.limit)
      return {items:rows.map(({body})=>({versionId:body.versionId,revision:body.revision,label:body.plan.label,releases:body.releases.filter(release=>release.plan.features.some(f=>f.tasks.some(t=>t.taskId===c.missionId))).map(release=>({releaseId:release.releaseId,pin:release.missions?.find(m=>m.missionId===c.missionId)??null,pinning:release.missionPinning??'legacy-unpinned',featureIds:release.plan.features.filter(f=>f.tasks.some(t=>t.taskId===c.missionId)).map(f=>f.featureId)}))})),complete:r.rows.length<=c.limit,nextCursor:r.rows.length>c.limit?cursor(c,rows.at(-1)!.version_id):null}
    }
    if(c.action==='mission.search'){
      const key=after(c,'0');if(!/^\d{1,10}$/.test(key))fail(400,'invalid search cursor')
      const matches=[]
      for(const ref of c.resources){const body=await this.version(this.database,c.missionId,ref);for(const section of body.sections){const offset=section.content.toLocaleLowerCase().indexOf(c.query.toLocaleLowerCase());if(offset>=0)matches.push({resource:ref,sectionId:section.id,excerpt:section.content.slice(Math.max(0,offset-80),offset+240),selection:'keyword-discovery',approval:'follow-submission-and-confirmation-relations'})}}
      const start=Number(key),items=matches.slice(start,start+c.limit),complete=start+items.length>=matches.length
      return {items,complete,nextCursor:complete?null:cursor(c,String(start+items.length)),coverage:{resourceVersions:c.resources,unsearchedVersions:'outside-explicit-scope'}}
    }
    if(c.action==='mission.work.get'){
      await contribute()
      const r=await runSql<{body:MissionWork}>(this.database, `SELECT body FROM ${tableName(this.database,'mission_work')} WHERE work_id=$1 AND mission_id=$2 AND actor_id=$3`, [c.workId,c.missionId,actorId])
      return {subject:actorId,work:r.rows[0]?.body??null}
    }
    if(c.action==='mission.works'){
      const key=after(c,'00000000-0000-0000-0000-000000000000');if(!/^[a-f0-9-]{36}$/.test(key))fail(400,'invalid work cursor')
      const r=await runSql<{work_id:string;body:MissionWork}>(this.database, `SELECT work_id,body FROM ${tableName(this.database,'mission_work')} WHERE mission_id=$1 AND work_id>$2 ORDER BY work_id LIMIT $3`, [c.missionId,key,c.limit+1]);const items=r.rows.slice(0,c.limit)
      return {items:items.map(r=>({workId:r.work_id,actorId:r.body.actorId,intent:r.body.intent,revision:r.body.revision,attemptCount:r.body.attempts.length,localHandleVisibility:r.body.actorId===actorId?'self':'private'})),complete:r.rows.length<=c.limit,nextCursor:r.rows.length>c.limit?cursor(c,items.at(-1)!.work_id):null}
    }
    if(c.action==='mission.work.record'){
      await contribute()
      return this.write(c,actorId,async client=>{
        await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [c.workId])
        const r=await runSql<{body:MissionWork}>(client, `SELECT body FROM ${tableName(client,'mission_work')} WHERE work_id=$1${rowLock(client,'UPDATE')}`, [c.workId])
        let work=r.rows[0]?.body
        if(work&&(work.missionId!==c.missionId||work.actorId!==actorId||work.projectId!==c.projectId||work.intent!==c.intent))fail(409,'work identity is already bound')
        if(c.attempt.association.status==='saved'&&(c.attempt.association.id!==c.workId||c.attempt.launch!=='confirmed'))fail(409,'saved work association must confirm this work identity')
        conflict(work?.revision??0,c.expectedRevision,'work')
        if(!work){if(c.attempt.mode.kind!=='new')fail(409,'continuation needs its original work');work={workId:c.workId,missionId:c.missionId,projectId:c.projectId,actorId,revision:0,intent:c.intent,attempts:[]}}
        const old=work.attempts.find(a=>a.requestId===c.attempt.requestId)
        if(old){
          if(old.requestDigest!==c.attempt.requestDigest||digestOf(old.mode)!==digestOf(c.attempt.mode)||digestOf(old.localReference)!==digestOf(c.attempt.localReference))fail(409,'work attempt identity changed')
          if(Date.parse(c.attempt.observedAt)<Date.parse(old.observedAt))fail(409,'late work observation')
          if(old.launch==='confirmed'&&c.attempt.launch!=='confirmed'||old.launch==='failed'&&c.attempt.launch!=='failed')fail(409,'terminal work observation cannot regress')
          if(old.association.status==='saved'&&digestOf(old.association)!==digestOf(c.attempt.association))fail(409,'saved work association cannot change')
          Object.assign(old,c.attempt)
        }else{
          if(work.attempts.length>=100)fail(422,'work attempt history is full')
          if(c.attempt.mode.kind==='continue'){const mode=c.attempt.mode;if(mode.associationId!==work.workId||!work.attempts.some(a=>a.requestId===mode.receiptId&&a.launch==='confirmed'&&a.association.status==='saved'))fail(409,'continuation must preserve the confirmed original association')}
          const indexed=await runSql(client, `SELECT 1 FROM ${tableName(client,'mission_work_requests')} WHERE project_id=$1 AND actor_id=$2 AND request_id=$3`, [c.projectId,actorId,c.attempt.requestId]);if(indexed.rowCount)fail(409,'request already belongs to a work')
          work.attempts.push(c.attempt)
        }
        work.revision++
        await runSql(client, `INSERT INTO ${tableName(client,'mission_work')}(work_id,mission_id,actor_id,revision,body) VALUES($1,$2,$3,$4,$5) ${client.dialect==='mysql' ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT(work_id) DO UPDATE SET'} revision=${client.dialect==='mysql' ? 'VALUES(revision)' : 'EXCLUDED.revision'},body=${client.dialect==='mysql' ? 'VALUES(body)' : 'EXCLUDED.body'}`, [c.workId,c.missionId,actorId,work.revision,JSON.stringify(work)])
        if(!old)await runSql(client, `INSERT INTO ${tableName(client,'mission_work_requests')}(project_id,actor_id,request_id,work_id) VALUES($1,$2,$3,$4)`, [c.projectId,actorId,c.attempt.requestId,c.workId])
        await missionChange(client,c.missionId,'work-recorded',{workId:c.workId,requestId:c.attempt.requestId,launch:c.attempt.launch},actorId)
        return {missionId:c.missionId,work,evidence:'client-reported-local-handle'}
      })
    }
    if(c.action==='mission.resource.save'){
      await contribute()
      return this.write(c,actorId,async client=>{
        await mutationLock(client, 'SELECT pg_advisory_xact_lock(hashtext($1))', [c.resourceId])
        const d=await this.type(client,c.projectId,c.type,'resource')
        const sections=c.sections.map(s=>s.id)
        if(d.requiredSections.some(id=>!sections.includes(id))||sections.some(id=>!d.sections.includes(id)))fail(422,'resource sections do not satisfy the exact type definition')
        for(const ref of c.basedOn)await this.version(client,c.missionId,ref)
        if(c.nodeId){const task=await runSql<{delivery:DeliveryTask}>(client, `SELECT delivery FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId]);if(!task.rows[0]?.delivery?.nodes.some(n=>n.nodeId===c.nodeId&&n.status!=='retired'))fail(404,'node not in Mission delivery')}
        const prior=await runSql<{resource:MissionResource}>(client, `SELECT resource FROM ${tableName(client,'mission_resources')} WHERE id=$1${rowLock(client,'UPDATE')}`, [c.resourceId])
        const old=prior.rows[0]?.resource
        if(old&&old.missionId!==c.missionId)fail(409,'resource belongs to another Mission')
        conflict(old?.revision??0,c.expectedRevision,'resource')
        if(old&&(digestOf(old.type)!==digestOf(c.type)||old.nodeId!==c.nodeId))fail(409,'resource type and work scope are stable')
        const body:VersionBody={summary:c.summary,sections:c.sections,basedOn:c.basedOn,type:c.type}
        const version=(old?.revision??0)+1, ref={resourceId:c.resourceId,version,digest:digestOf(body)}
        const resource:MissionResource={resourceId:c.resourceId,missionId:c.missionId,revision:version,title:c.title,type:c.type,...(c.nodeId?{nodeId:c.nodeId}:{}),draft:ref,summary:c.summary,sections:c.sections.map(s=>({id:s.id,title:s.title,bytes:Buffer.byteLength(s.content)}))}
        if(old)await runSql(client, `UPDATE ${tableName(client,'mission_resources')} SET revision=$2,resource=$3 WHERE id=$1`, [c.resourceId,version,JSON.stringify(resource)])
        else await runSql(client, `INSERT INTO ${tableName(client,'mission_resources')}(id,mission_id,revision,resource) VALUES($1,$2,$3,$4)`, [c.resourceId,c.missionId,version,JSON.stringify(resource)])
        await runSql(client, `INSERT INTO ${tableName(client,'mission_resource_versions')}(resource_id,version,digest,body,actor_id) VALUES($1,$2,$3,$4,$5)`, [c.resourceId,version,ref.digest,JSON.stringify(body),actorId])
        await missionChange(client,c.missionId,'resource-saved',{resource:ref,basedOn:c.basedOn,...(c.nodeId?{nodeId:c.nodeId}:{})},actorId)
        return {missionId:c.missionId,resource}
      })
    }
    if(c.action==='mission.resource.get'){
      const body=await this.version(this.database,c.missionId,c.resource)
      if(c.sectionIds?.some(id=>!body.sections.some(s=>s.id===id)))fail(404,'section not found in fixed resource version')
      const selected=body.sections.filter(s=>!c.sectionIds||c.sectionIds.includes(s.id))
      return {resource:c.resource,summary:body.summary,type:body.type,sections:selected,complete:selected.length===body.sections.length,notReturned:body.sections.filter(s=>!selected.includes(s)).map(s=>s.id),reading:'returned',adoption:'not-recorded'}
    }
    if(c.action==='mission.origin.get'){
      const o=c.origin
      const r=await runSql<{digest:string;snapshot:unknown}>(this.database, `SELECT digest,snapshot FROM ${tableName(this.database,'mission_origin_versions')} WHERE mission_id=$1 AND provider=$2 AND kind=$3 AND source_id=$4 AND revision=$5`, [c.missionId,o.provider,o.kind,o.id,o.revision])
      const row=r.rows[0]??fail(404,'origin evidence version not found')
      if(row.digest!==o.digest)fail(409,'origin evidence digest mismatch')
      return {origin:o,snapshot:row.snapshot,approval:o.kind==='discussion-adoption'?'mission-adopted':'source-evidence-only',deliveryAdoption:'not-recorded'}
    }
    if(c.action==='mission.origins'){
      const key=after(c,'')
      const rows=await runSql<{origin_key:string;provider:string;kind:string;source_id:string;revision:number;digest:string}>(this.database, `SELECT concat(provider,'/',kind,'/',source_id) AS origin_key,provider,kind,source_id,revision,digest FROM ${tableName(this.database,'mission_origins')} WHERE mission_id=$1 AND concat(provider,'/',kind,'/',source_id)>$2 ORDER BY origin_key LIMIT $3`, [c.missionId,key,c.limit+1])
      const items=rows.rows.slice(0,c.limit)
      return {items:items.map(o=>({provider:o.provider,kind:o.kind,id:o.source_id,revision:o.revision,digest:o.digest})),complete:rows.rows.length<=c.limit,nextCursor:rows.rows.length>c.limit?cursor(c,items.at(-1)!.origin_key):null,approval:'source-evidence-only'}
    }
    if(c.action==='mission.resources'){
      const key=after(c,'00000000-0000-0000-0000-000000000000');if(!/^[a-f0-9-]{36}$/.test(key))fail(400,'invalid resource cursor key')
      const r=await runSql<{id:string;resource:MissionResource}>(this.database, `SELECT id,resource FROM ${tableName(this.database,'mission_resources')} WHERE mission_id=$1 AND id>$2${c.nodeId?` AND ${jsonField(this.database,'resource','nodeId')}=$4`:''} ORDER BY id LIMIT $3`, [c.missionId,key,c.limit+1,...(c.nodeId?[c.nodeId]:[])])
      const rows=r.rows.slice(0,c.limit)
      return {items:rows.map(r=>r.resource),complete:r.rows.length<=c.limit,nextCursor:r.rows.length>c.limit?cursor(c,rows.at(-1)!.id):null,metadata:'live',content:'explicit-immutable-versions'}
    }
    if(c.action==='mission.changes'||c.action==='mission.relations'){
      const key=after(c,'0');if(!/^\d{1,20}$/.test(key))fail(400,'invalid change cursor key')
      let related:string[]|undefined
      if(c.nodeId){
        const r=await runSql<{delivery:DeliveryTask}>(this.database, `SELECT delivery FROM ${tableName(this.database,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId])
        const task=r.rows[0]?.delivery
        if(!task?.nodes.some(node=>node.nodeId===c.nodeId))fail(404,'work node not found in Mission')
        const connected=new Set([c.nodeId]),edges=task.workflowHistory.flatMap(h=>h.workflow.edges)
        let changed=true
        while(changed){changed=false;for(const edge of edges)if(connected.has(edge.from)||connected.has(edge.to)){const before=connected.size;connected.add(edge.from);connected.add(edge.to);changed||=connected.size!==before}}
        related=[...connected]
      }
      const rows=await runSql<{seq:string|number;kind:string;reference:unknown;actor_id:string;created_at:string}>(this.database, `SELECT seq,kind,reference,actor_id,created_at FROM ${tableName(this.database,'mission_changes')} WHERE mission_id=$1 AND seq>$2${related?` AND (${jsonField(this.database,'reference','nodeId')} IS NULL OR ${jsonField(this.database,'reference','nodeId')} IN (${arrayValues(this.database,'$4')}))`:''} ORDER BY seq LIMIT $3`, [c.missionId,key,c.limit+1,...(related?[related]:[])])
      const items=rows.rows.slice(0,c.limit).map(row=>({...row,seq:String(row.seq)}))
      return {items,complete:rows.rows.length<=c.limit,nextCursor:rows.rows.length>c.limit?cursor(c,items.at(-1)!.seq):null,changeCursor:cursor(c,items.at(-1)?.seq??key),relationAuthority:'recorded-business-operations',scope:related?{relatedNodeIds:related,includesMissionChanges:true}:{missionId:c.missionId}}
    }
    if(c.action==='mission.type.set'){
      if(actorId!==mission.ownerId&&!access.canManage)fail(403,'Mission owner permission is required')
      return this.write(c,actorId,async client=>{
        const m=await this.load(client,c.projectId,c.missionId,providers,true);conflict(m.revision,c.expectedRevision,'Mission')
        if(m.lifecycle!=='open')fail(409,'reopen the Mission explicitly before changing its type')
        await this.type(client,c.projectId,c.type,'mission');m.type=c.type;m.revision++
        await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [m.missionId,m.revision,JSON.stringify(m)])
        await missionChange(client,m.missionId,'type-selected',{type:c.type,reason:c.reason},actorId)
        return m
      })
    }
    if(c.action==='mission.lifecycle.set'){
      if(actorId!==mission.ownerId&&!access.canManage)fail(403,'Mission owner permission is required')
      return this.write(c,actorId,async client=>{
        const m=await this.load(client,c.projectId,c.missionId,providers,true);conflict(m.revision,c.expectedRevision,'Mission')
        if(c.lifecycle==='closed'&&m.type){const d=await this.type(client,c.projectId,m.type,'mission');if(d.completion?.release||d.completion?.observation){
          const current=await runSql<{delivery:DeliveryTask}>(client, `SELECT delivery FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId])
          const delivery=current.rows[0]?.delivery
          if(!delivery||taskSummary(delivery).status!=='confirmed')fail(422,'current Mission delivery must be confirmed before closing a released Mission')
          const accepted=digestOf(taskSummary(delivery).confirmedResultIds!.slice().sort())
          const versions=await runSql<{body:ReleaseVersion}>(client, `SELECT body FROM ${tableName(client,'release_versions')} WHERE project_id=$1`, [c.projectId])
          const linked=versions.rows.flatMap(({body})=>body.releases.filter(r=>r.missionPinning==='fixed'&&r.missions?.some(pin=>pin.missionId===c.missionId&&pin.acceptance==='confirmed'&&digestOf(pin.submissionIds.slice().sort())===accepted)).map(release=>({body,release})))
          if(!linked.length)fail(422,'a published fixed Mission delivery is required')
          if(d.completion.observation&&!linked.some(({body,release})=>body.confirmations.some(confirmation=>confirmation.releaseId===release.releaseId&&confirmation.dimension==='behavior'&&confirmation.conclusion==='confirmed'&&release.plan.features.some(f=>f.featureId===confirmation.featureId&&f.tasks.some(t=>t.taskId===c.missionId)))))fail(422,'feature behavior confirmation is required; upgrade rate does not confirm behavior')
        }if(d.completion?.delivery){const t=await runSql<{delivery:DeliveryTask}>(client, `SELECT delivery FROM ${tableName(client,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId]);if(!t.rows[0]?.delivery||taskSummary(t.rows[0].delivery).status!=='confirmed')fail(422,'Mission delivery is not confirmed')}}
        m.revision++;m.lifecycle=c.lifecycle
        await runSql(client, `UPDATE ${tableName(client,'missions')} SET revision=$2,mission=$3 WHERE id=$1`, [m.missionId,m.revision,JSON.stringify(m)])
        await missionChange(client,m.missionId,'lifecycle',{lifecycle:c.lifecycle,reason:c.reason},actorId)
        return m
      })
    }
    const delivery=await runSql<{delivery:DeliveryTask}>(this.database, `SELECT delivery FROM ${tableName(this.database,'tasks')} WHERE id=$1 AND project_id=$2`, [c.missionId,c.projectId])
    const task=delivery.rows[0]?.delivery
    if(c.action==='mission.work'&&c.nodeId){
      if(!task)fail(409,'Mission has no confirmed delivery workflow')
      const view=contextView(task,c.nodeId,actorId),basis=currentBasis(task,c.nodeId)
      const adoption=task.adoptions.filter(a=>a.nodeId===c.nodeId&&a.actorId===actorId).at(-1)
      return {missionId:c.missionId,node:view.node,definition:{title:view.definition.title,purpose:view.definition.purpose,specification:view.definition.specification},agreement:{revision:task.agreement.revision,title:task.agreement.title},required:{action:'mission.required',nodeId:c.nodeId,total:basis.inputs.length,basisDigest:digestOf(basis)},adoption:adoption?{adoptionId:adoption.adoptionId,revision:adoption.revision,basisDigest:digestOf(adoption.basis)}:null,allowedActions:view.allowedActions,resourceBodies:'not-loaded',resultBodies:'explicit-result.get'}
    }
    const work=task?{summary:taskSummary(task),latestProgress:task.contributions.filter(c=>c.kind==='progress').at(-1)?.text.slice(0,800)??null,questions:task.contributions.filter(c=>c.kind==='question').slice(-5).map(c=>c.text.slice(0,320)),nodes:task.nodes.map(n=>({nodeId:n.nodeId,status:n.status,round:n.round})),agreement:{revision:task.agreement.revision},workflow:{revision:task.workflow.revision,publication:task.workflow.publication}}:null
    const latest=await runSql<{seq:string|number}>(this.database, `SELECT COALESCE(MAX(seq),0) AS seq FROM ${tableName(this.database,'mission_changes')} WHERE mission_id=$1`, [c.missionId])
    const changesAfter=String(latest.rows[0].seq)
    return {contractVersion:1,subject:actorId,mission,delivery:work,guidance:c.action==='mission.work'?this.guidance:{id:this.guidance.id,componentId:this.guidance.componentId,read:{action:'mission.work',projectId:c.projectId,missionId:c.missionId}},views:['mission.overview','mission.work','mission.resources','mission.relations','mission.resource.get','mission.changes'],changesAfter,changeCursor:encode({projectId:c.projectId,missionId:c.missionId,action:'mission.changes',after:changesAfter}),resourceBodies:'not-loaded',...(c.nodeId?{nodeId:c.nodeId}:{}),formalAgreement:task?'confirmed':'not-confirmed'}
  }
}

export function registerMissionModule(ctx:Context,database:PluginDatabase,guidance:BusinessGuidance){
  const service=new MissionService(database,guidance)
  return {call:(value:unknown,actorId:string,providers:Providers)=>ctx.observe.run('collab.mission.call',{componentId:'team-collaboration-server',action:String((value as {action?:unknown})?.action)},async operation=>{
    const result=await service.call(value,actorId,providers)
    operation.result({outcome:'completed'})
    return result
  })}
}

function adoptionSummary(db: PluginDatabase) {
  if (db.dialect==='postgres') return `jsonb_build_object('discussion',jsonb_build_object('discussionId',snapshot->'discussion'->>'discussionId','revision',snapshot->'discussion'->'revision'),'conclusion',jsonb_build_object('ref',snapshot->'conclusion'->'ref','inputs',snapshot->'conclusion'->'inputs'),'adoptedScopeSummary',left(snapshot->>'adoptedScope',320),'decisionSummary',left(snapshot->>'decision',240))`
  const value = (path:string) => `json_extract(snapshot,'$.${path}')`
  return `json_object(
    'discussion',json_object('discussionId',${value('discussion.discussionId')},'revision',${value('discussion.revision')}),
    'conclusion',json_object('ref',${value('conclusion.ref')},'inputs',${value('conclusion.inputs')}),
    'adoptedScopeSummary',substr(${jsonField(db,'snapshot','adoptedScope')},1,320),
    'decisionSummary',substr(${jsonField(db,'snapshot','decision')},1,240))`
}
