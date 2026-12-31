// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { builtinSkillGuidance } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError, type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { startTeamCollabDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'
import { normalizeFlow } from '../../../domain/team-collaboration/src/service/task-kernel-flow.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'

flowTest('owner attests exact branch evidence and explicitly marks inactive nodes without fabricating completion', {category:'business',timeout:120000}, async(flow,t)=>{
  const fixture=await startTeamCollabDatabase(), carrier=observedTestContext('task-applicability')
  const directory=await mkdtemp(join(tmpdir(),'task-rich-storage-'))
  const gateway=new PluginObjectStorageGateway({schemaVersion:1,stores:{local:{provider:'fs',root:join(directory,'objects'),basePrefix:'task-rich/'}},bindings:{'team-collaboration-server':{store:'local',permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60}}})
  t.after(async()=>{await carrier.context.fiber.dispose();await gateway.close();await fixture.close();await rm(directory,{recursive:true,force:true})})
  const target=await gateway.provision('team-collaboration-server',{permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60})
  let sequence=0
  const storageCall=async <T>(method:string,input:unknown):Promise<T>=>{const result=await target.handle(++sequence,method,[input]);if(result.ok===false)throw new ObjectStorageError(result.error.code,result.error.message);return result.value as T}
  const objectStorage:PluginObjectStorage={limits:target.limits,createUploadAccess:input=>storageCall('storage.createUploadAccess',input),createDownloadAccess:input=>storageCall('storage.createDownloadAccess',input),stat:input=>storageCall('storage.stat',input),delete:input=>storageCall('storage.delete',input)}
  Object.assign(globalThis,{BUNDLE_VERSION:'1.0.0',TASK_DELIVERY_GUIDANCE:await builtinSkillGuidance('teams-collaboration'),RELEASE_TRACKING_GUIDANCE_BUNDLE:await loadPackedReleaseGuidance('1.0.0')})
  const {default:setup}=await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context,{database:fixture.database,dataDir:directory,objectStorage})
  const service=carrier.context.get('team-collaboration-server') as {call(input:unknown,principal:unknown,peer:unknown):Promise<unknown>}
  const projectId='conditions-project',taskId=randomUUID(),scope={projectId,taskId}, node=(nodeId:string)=>({...scope,nodeId})
  const testTeam=`conditions-${taskId}`, templates=new Map<string, any>(), digest='a'.repeat(64)
  const peer=(subject:string)=>async(component:string,raw:unknown)=>{
    const input=raw as {action:string;memberIds?:string[];userIds?:string[]}
    if (component==='account-access-server' && input.action==='lookup-employees') return input.userIds!.map(id=>({id,username:id}))
    if (component==='project-management-server' && input.action==='project.access.resolve') return {contractVersion:1,subject,projectId,projectRevision:1,teamId:testTeam,membershipRevision:1,businessOwnerId:'owner',visibility:'team',access:'member',rolesRevision:0,roleIds:subject==='owner'?['owner']:['member'],capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='owner',loadContext:true}}
    if (component==='project-management-server' && input.action==='project.members.check') return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:input.memberIds!.map(userId=>({userId,eligible:true}))}
    if (component==='project-blueprint-server' && input.action==='project.blueprint.get') return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if (component==='collaboration-workflow-server' && input.action==='project.template.read') {const value=templates.get((raw as any).templateId);return {...value,id:(raw as any).templateId,projectId:(raw as any).projectId,revision:1,deletedAt:null}}
    if (component==='collaboration-workflow-server' && input.action==='project.template.list') return {contractVersion:1,projectId:(raw as any).projectId,templates:[...templates.entries()].map(([id,value])=>({projectId:(raw as any).projectId,id,title:value.manifest.title,latestRevision:1,manifestSha256:digest,isDefault:false,deletedAt:null,updatedBy:'owner',updatedAt:'2026-01-01T00:00:00Z'}))}
    if (component==='collaboration-workflow-server' && input.action==='shared.template.read') return templates.get((raw as any).template.id)
    if (component==='collaboration-workflow-server' && input.action==='definition.validate') return {valid:true,diagnostics:[],manifest:(raw as any).manifest}
    throw new Error('unexpected provider action')
  }
  const invoke=async <T>(action:string,target:Record<string,string>,extra:Record<string,unknown>,terminal:'ok'|'error',inspect:(a:Assertions,run:()=>Promise<T>)=>Promise<void>,subject='owner')=>{
    const taskInput=extra.input as any
    if (action==='task.create' && taskInput?.flow && !taskInput.templateRef) {
      const id=`conditions.${target.taskId}`, document=normalizeFlow(taskInput.flow.nodes,taskInput.flow.edges)
      const standard={id:'standard',version:'1.0.0',purpose:'work',roles:{responsible:[],participants:[],confirmers:[]},inputs:{},outputs:{},configuration:{},guidance:[],completion:[],confirmation:[],display:{icon:'',fields:[]}}
      const manifest={schemaVersion:1,id,title:'Conditions',taskTypes:['default'],standards:[standard],nodes:document.nodes.map(n=>({id:n.nodeId,title:n.title,standard:{id:'standard',version:'1.0.0'},configuration:{},join:n.join,inputs:{}})),edges:document.edges,source:{language:'collaboration-ts-v1',sha256:digest},manifestSha256:digest}
      templates.set(id,{contractVersion:1,template:{id,version:'1.0.0'},revision:1,ownerId:'owner',source:'fixture source',manifest,publishedAt:'2026-01-01T00:00:00Z'})
      extra={...extra,input:{...taskInput,templateRef:{kind:'project',id,version:'1',manifestSha256:digest,nodeMapping:document.nodes.map(n=>({templateNodeId:n.nodeId,nodeId:n.nodeId}))}}}
    }
    const command={contractVersion:1,action,scope:target,...extra}
    await observedOperation(flow,()=>carrier.records,{name:`collab.task.${action}`,componentId:'team-collaboration-server',terminal},async(a:Assertions)=>inspect(a,()=>service.call(command,{subject},peer(subject)) as Promise<T>))
  }
  const nodes=['source','gate','target','other-target','propagate','hold'].map(nodeId=>({nodeId,title:nodeId,required:true,ownerId:'owner'}))
  const edges=[{id:'source-gate',from:'source',to:'gate',kind:'dependency'},{id:'gate-target',from:'gate',to:'target',kind:'conditional',condition:{nodeId:'gate',output:'status',equals:'yes'}},{id:'gate-other',from:'gate',to:'other-target',kind:'conditional',condition:{nodeId:'gate',output:'status',equals:'no'}},{id:'other-propagate',from:'other-target',to:'propagate',kind:'dependency'}]
  await invoke('task.create',scope,{operationId:`create-${taskId}`,input:{title:'Condition',goal:'Goal',completionCriteria:'Review',flow:{nodes,edges}}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.status,'not-started')})
  let view:any, initialCursor=''
  const refresh=()=>invoke('task.view.get',scope,{},'ok',async(a:Assertions,run)=>{view=await run();a.equal(view.task.taskId,taskId)})
  await invoke('task.view.get',scope,{},'ok',async(a:Assertions,run)=>{view=await run();initialCursor=view.snapshotCursor;a.equal(view.nodes.length,6)})
  const current=(id:string)=>view.nodes.find((item:any)=>item.nodeId===id), expected=(id:string)=>({taskRevision:view.task.revision,nodeRevision:current(id).revision,roundId:current(id).round.roundId})
  const finish=async(id:string)=>{
    await invoke('result.submit',node(id),{operationId:`result-${id}-${taskId}`,input:{resultId:`result-${id}`,roundId:current(id).round.roundId,text:`Result ${id}`,requirementRevision:view.task.requirementRevision,flowRevision:view.task.flowRevision}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
    await invoke('node.complete',node(id),{operationId:`complete-${id}-${taskId}`,expected:expected(id),input:{resultRefs:[{resultId:`result-${id}`,version:1}],reason:'Reviewed',...(id==='hold'?{taskGoalAchieved:true}:{})}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'completed')})
    await refresh()
  }
  await finish('source');await finish('gate')
  await invoke('node.start',node('target'),{operationId:`start-before-${taskId}`,expected:expected('target'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='confirmation-required')})
  const prerequisite=(edgeId:string,sourceId:string)=>({edgeId,roundId:current(sourceId).round.roundId,nodeRevision:current(sourceId).revision,decisionId:current(sourceId).round.decisionId ?? current(sourceId).round.applicabilityDecisionId})
  const assessment=(edgeId:string,value:unknown)=>({edgeId,sourceRoundId:current('gate').round.roundId,sourceNodeRevision:current('gate').revision,sourceDecisionId:current('gate').round.decisionId,declaredValue:value})
  const decision=(id:string,verdict:'applicable'|'not-applicable',edgeId:string,value:unknown)=>({decisionId:id,verdict,reason:'Owner judgment on the submitted result',prerequisites:[prerequisite(edgeId,'gate')],assessments:[assessment(edgeId,value)]})
  await invoke('node.applicability.decide',node('target'),{operationId:`unauthorized-${taskId}`,expected:expected('target'),input:decision('unauthorized','applicable','gate-target','yes')},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===403)},'member')
  const stale=decision('stale','applicable','gate-target','yes');stale.prerequisites[0].nodeRevision++
  await invoke('node.applicability.decide',node('target'),{operationId:`stale-${taskId}`,expected:expected('target'),input:stale},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='basis-changed')})
  const original={operationId:`applicable-${taskId}`,expected:expected('target'),input:decision('applicable','applicable','gate-target','yes')}
  let receipt:unknown
  await invoke('node.applicability.decide',node('target'),original,'ok',async(a:Assertions,run)=>{receipt=await run();a.equal((receipt as any).data.node.round.applicabilityDecisionId,'applicable');a.equal((receipt as any).data.node.round.state,'pending')})
  await invoke('node.applicability.decide',node('target'),original,'ok',async(a:Assertions,run)=>{a.deepEqual(await run(),receipt)})
  await invoke('task.decisions.list',scope,{input:{limit:100}},'ok',async(a:Assertions,run)=>{const items=(await run() as any).items;a.equal(items.filter((item:any)=>item.id==='applicable').length,1)})
  await refresh()
  const basis=()=>view.nodes.map((item:any)=>({nodeId:item.nodeId,nodeRevision:item.revision,roundId:item.round.roundId}))
  await invoke('task.requirements.apply',scope,{operationId:`requirements-${taskId}`,expected:{taskRevision:view.task.revision},input:{goal:'Changed',completionCriteria:'Review',reason:'New basis',expectedNodes:basis(),impacts:[{nodeId:'source',impact:'keep'},{nodeId:'gate',impact:'keep'}]}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.requirementRevision,2)})
  await refresh()
  await invoke('node.start',node('target'),{operationId:`invalidated-start-${taskId}`,expected:expected('target'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='confirmation-required')})
  await invoke('node.applicability.decide',node('target'),{operationId:`applicable-again-${taskId}`,expected:expected('target'),input:decision('applicable-again','applicable','gate-target','yes')},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.applicabilityDecisionId,'applicable-again')})
  await refresh()
  await invoke('task.flow.apply',scope,{operationId:`flow-change-${taskId}`,expected:{taskRevision:view.task.revision},input:{nodes:view.flow.nodes,edges:view.flow.edges,reason:'Review flow',expectedNodes:basis()}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.flowRevision,2)})
  await refresh()
  await invoke('node.start',node('target'),{operationId:`flow-invalidated-${taskId}`,expected:expected('target'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='confirmation-required')})
  await invoke('node.applicability.decide',node('target'),{operationId:`applicable-final-${taskId}`,expected:expected('target'),input:decision('applicable-final','applicable','gate-target','yes')},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.applicabilityDecisionId,'applicable-final')})
  await refresh();await finish('target')
  await invoke('task.decision.get',scope,{input:{decisionId:current('target').round.decisionId}},'ok',async(a:Assertions,run)=>{const body=(await run() as any).decision.body;a.equal(body.applicabilityDecisionId,'applicable-final');a.equal(body.dependencyChecks[0].sourceNodeId,'gate')})
  await invoke('task.decision.get',scope,{input:{decisionId:'applicable-final'}},'ok',async(a:Assertions,run)=>{const body=(await run() as any).decision.body;a.equal(body.verification,'owner-attested');a.equal(body.sources[0].predecessor.nodeId,'gate');a.equal(body.sources[0].conditionSource.nodeId,'gate');a.deepEqual(body.sources[0].conditionSource.resultRefs,[{resultId:'result-gate',version:1}]);a.equal(body.sources[0].declaredValue,'yes')})
  await invoke('node.applicability.decide',node('other-target'),{operationId:`conflict-${taskId}`,expected:expected('other-target'),input:decision('conflict','not-applicable','gate-other','no')},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='basis-changed')})
  await invoke('node.applicability.decide',node('other-target'),{operationId:`na-${taskId}`,expected:expected('other-target'),input:decision('na-other','not-applicable','gate-other','yes')},'ok',async(a:Assertions,run)=>{const receipt=await run() as any;a.equal(receipt.data.node.round.state,'not-applicable');a.equal(receipt.data.node.round.decisionId,null);a.equal(receipt.data.node.round.applicabilityDecisionId,'na-other')})
  await refresh()
  await invoke('node.complete',node('other-target'),{operationId:`bad-complete-${taskId}`,expected:expected('other-target'),input:{resultRefs:[{resultId:'result-source',version:1}],reason:'Must not complete'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===409)})
  await invoke('node.applicability.decide',node('propagate'),{operationId:`na-propagate-${taskId}`,expected:expected('propagate'),input:{decisionId:'na-propagate',verdict:'not-applicable',reason:'All sources explicitly inactive',prerequisites:[prerequisite('other-propagate','other-target')],assessments:[]}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'not-applicable')})
  await refresh()
  await invoke('node.reopen',node('source'),{operationId:`bad-reopen-${taskId}`,expected:expected('source'),input:{reason:'Redo source'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  const keep=view.nodes.filter((item:any)=>['completed','not-applicable'].includes(item.round.state)).map((item:any)=>({nodeId:item.nodeId,impact:'keep'}))
  await invoke('task.requirements.apply',scope,{operationId:`bad-requirements-${taskId}`,expected:{taskRevision:view.task.revision},input:{goal:'Changed again',completionCriteria:'Review',reason:'Must review inactive nodes',expectedNodes:basis(),impacts:keep}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  await finish('hold')
  await invoke('task.decision.get',scope,{input:{decisionId:view.task.activeDecisionId}},'ok',async(a:Assertions,run)=>{const body=(await run() as any).decision.body;a.equal(body.nodeDecisions.find((item:any)=>item.nodeId==='other-target').state,'not-applicable');a.equal(body.nodeDecisions.find((item:any)=>item.nodeId==='propagate').decisionId,'na-propagate')})
  await invoke('task.changes.list',scope,{input:{cursor:initialCursor,limit:200}},'ok',async(a:Assertions,run)=>{const changes=(await run() as any).changes;a.equal(changes.filter((item:any)=>item.kind==='node.applicability.decide').length,5);a.ok(changes.some((item:any)=>item.reference.nodeId==='propagate'))})
  const raceId=randomUUID(), raceScope={projectId,taskId:raceId}, raceNode=(nodeId:string)=>({...raceScope,nodeId})
  await invoke('task.create',raceScope,{operationId:`race-create-${raceId}`,input:{title:'Concurrent basis',goal:'Exercise source rework',completionCriteria:'Review',flow:{nodes:[{nodeId:'source',title:'Source',required:true,ownerId:'owner'},{nodeId:'target',title:'Target',required:true,ownerId:'owner'},{nodeId:'hold',title:'Hold',required:true,ownerId:'owner'}],edges:[{id:'race-edge',from:'source',to:'target',kind:'conditional',condition:{nodeId:'source',output:'status',equals:'yes'}}]}}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  let raceView:any
  await invoke('task.view.get',raceScope,{},'ok',async(a:Assertions,run)=>{raceView=await run();a.equal(raceView.nodes.length,3)})
  const raceCurrent=(id:string)=>raceView.nodes.find((item:any)=>item.nodeId===id), raceExpected=(id:string)=>({taskRevision:raceView.task.revision,nodeRevision:raceCurrent(id).revision,roundId:raceCurrent(id).round.roundId})
  await invoke('result.submit',raceNode('source'),{operationId:`race-result-${raceId}`,input:{resultId:'race-result',roundId:raceCurrent('source').round.roundId,text:'Source result',requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('node.complete',raceNode('source'),{operationId:`race-complete-${raceId}`,expected:raceExpected('source'),input:{resultRefs:[{resultId:'race-result',version:1}],reason:'Reviewed'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'completed')})
  await invoke('task.view.get',raceScope,{},'ok',async(a:Assertions,run)=>{
    raceView=await run()
    const source=raceCurrent('source'), target=raceCurrent('target')
    const decide={contractVersion:1,action:'node.applicability.decide',scope:raceNode('target'),operationId:`race-decide-${raceId}`,expected:raceExpected('target'),input:{decisionId:'race-applicability',verdict:'applicable',reason:'Owner decision',prerequisites:[{edgeId:'race-edge',roundId:source.round.roundId,nodeRevision:source.revision,decisionId:source.round.decisionId}],assessments:[{edgeId:'race-edge',sourceRoundId:source.round.roundId,sourceNodeRevision:source.revision,sourceDecisionId:source.round.decisionId,declaredValue:'yes'}]}}
    const reopen={contractVersion:1,action:'node.reopen',scope:raceNode('source'),operationId:`race-reopen-${raceId}`,expected:raceExpected('source'),input:{reason:'Concurrent rework'}}
    const [decisionResult,reopenResult]=await Promise.allSettled([service.call(decide,{subject:'owner'},peer('owner')),service.call(reopen,{subject:'owner'},peer('owner'))])
    a.equal(reopenResult.status,'fulfilled')
    if (decisionResult.status==='rejected') a.equal((decisionResult.reason as {code?:string}).code,'basis-changed')
    a.equal(target.round.state,'pending')
  })
  await invoke('task.view.get',raceScope,{},'ok',async(a:Assertions,run)=>{raceView=await run();a.equal(raceCurrent('source').round.state,'pending');a.equal(raceCurrent('target').round.applicabilityDecisionId,null)})
  await invoke('node.start',raceNode('target'),{operationId:`race-start-${raceId}`,expected:raceExpected('target'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='confirmation-required')})
})
