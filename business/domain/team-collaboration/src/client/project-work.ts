// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedProjectWorkSelection, type ProjectWork, type ProjectWorkCommand, type ProjectWorkContext, type ProjectWorkLaunchCommand } from '../../contracts/work.js'
import type { WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { requireReceiptAuthority, workAuthority, workServiceBinding } from './work-authority.js'
import { taskAssistantSessionScope } from '../shared/assistant-scope.js'
import { hasSessionManagementPlugin } from './task-session.js'
const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().filter(k=>(v as any)[k]!==undefined).map(k=>[k,canonical((v as any)[k])])):v
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex')
export async function projectWorkLaunch(c:ProjectWorkLaunchCommand,call:CallClientPlugin,forward:(c:ProjectWorkCommand)=>Promise<unknown>,config:Pick<ClientPluginConfig,'businessUrl'|'device'|'components'>){
  const serviceBinding=workServiceBinding(config.businessUrl),bindingDigest=hash(serviceBinding),clientNodeId=config.device?.nodeId
  const keys=c.action==='project.launch.instances'?['action','projectId','selection']:c.action==='project.launch.prepare'?['action','projectId','workId','requestId','selection','purpose','expectedRevision','owner','directory','configuration','mode']:['action','projectId','workId','requestId']
  if(Object.keys(c).some(k=>!keys.includes(k)))throw new Error('Unknown project launch field')
  if(c.action==='project.launch.instances'){
    await forward({action:'project.work.context',projectId:c.projectId,selection:checkedProjectWorkSelection(c.selection)})
    return call('agent-management',{action:'work.instances'})
  }
  if(typeof c.requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.requestId))throw new Error('Invalid launch request')
  let work:ProjectWork
  if(c.action==='project.launch.prepare'&&c.expectedRevision===0){
    checkedProjectWorkSelection(c.selection)
    const reserved=await forward({action:'project.work.reserve',projectId:c.projectId,workId:c.workId,operationId:`reserve:${c.workId}`,expectedRevision:0,requestId:c.requestId,purpose:c.purpose,selection:c.selection,bindingDigest,...(clientNodeId?{clientNodeId}:{})}) as {result:ProjectWork}
    work=reserved.result
  }
  const found=await forward({action:'project.work.get',projectId:c.projectId,workId:c.workId}) as ProjectWorkContext&{work:ProjectWork}
  work=found.work;const material:ProjectWorkContext=found
  const authority=workAuthority(material.subject,serviceBinding)
  if(work.actorId!==authority.subject||work.bindingDigest!==bindingDigest||work.clientNodeId!==clientNodeId)throw new Error('Project work service, account or device binding changed')
  const business={componentId:'team-collaboration',purpose:'project-stage',objects:[{type:'project-work',id:c.workId}]}
  const verify=(value:unknown)=>{
    const receipt=value as WorkLaunchReceipt
    requireReceiptAuthority(receipt,authority)
    if(receipt.requestId!==c.requestId||receipt.intent.projectId!==c.projectId||hash(receipt.intent.business)!==hash(business)||receipt.localReference.clientNodeId!==clientNodeId)throw new Error('Project launch receipt scope mismatch')
    const prior=work.attempts.find(a=>a.requestId===c.requestId)
    if(prior&&prior.requestDigest!==receipt.requestSha256)throw new Error('Project launch request digest mismatch')
    return receipt
  }
  const observe=async(receipt:WorkLaunchReceipt)=>{
    const attempt={requestId:receipt.requestId,requestDigest:receipt.requestSha256,localReference:receipt.localReference,mode:receipt.intent.mode,launch:receipt.launch,association:receipt.association,observedAt:receipt.updatedAt}
    const previous=work.attempts.find(a=>a.requestId===c.requestId)
    if(previous && hash({...previous,observedAt:attempt.observedAt})===hash(attempt))return
    const reply=await forward({action:'project.work.observe',projectId:c.projectId,workId:c.workId,operationId:`observe:${hash([work.revision,attempt])}`,expectedRevision:work.revision,attempt,bindingDigest,...(clientNodeId?{clientNodeId}:{})}) as {result:ProjectWork}
    work=reply.result
  }
  let receipt:WorkLaunchReceipt
  if(c.action==='project.launch.prepare'){
    if(hash(c.selection)!==hash(work.selection)||c.purpose!==work.purpose)throw new Error('Selection differs from the fixed project work basis; explicitly start a new work')
    const prior=work.attempts.find(a=>a.requestId===c.requestId)
    if(prior){
      let saved=verify(await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:c.requestId}))
      if(hash([saved.intent.owner,saved.intent.directory,saved.intent.configuration,saved.intent.mode])!==hash([c.owner,c.directory,c.configuration,c.mode]))throw new Error('Project request already identifies a different launch intent')
      if(saved.preparation==='blocked'&&saved.launch==='not-started'){
        saved=verify(await call('agent-management',{action:'work.prepare',expectedAuthority:authority,intent:saved.intent,context:saved.context}))
        await observe(saved)
      }
      return {receipt:saved,projectWork:work,state:'read'}
    }
    const latest=work.attempts.at(-1)
    if(latest&&(latest.launch==='unknown'||latest.launch==='confirmed'&&latest.association.status!=='saved'))throw new Error('Reconcile and finish the original project work request before preparing another attempt')
    if(latest?.launch==='not-started'){
      const previous=await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:latest.requestId}) as WorkLaunchReceipt
      requireReceiptAuthority(previous,authority)
      if(c.mode.kind!=='new'||previous.requestId!==latest.requestId||previous.requestSha256!==latest.requestDigest||hash(previous.intent.business)!==hash(business)||previous.launch!=='not-started'||previous.preparation!=='blocked')throw new Error('Reconcile and finish the original project work request before preparing another attempt')
    }
    if(!work.attempts.length&&work.reservedRequestId!==c.requestId)throw new Error('Repair the original reserved project request before another preparation')
    if(c.expectedRevision!==0&&c.expectedRevision!==work.revision)throw new Error('Project work revision changed')
    let original:WorkLaunchReceipt|undefined
    if(c.mode.kind==='continue'){
      const previous=c.mode
      if(previous.associationId!==work.workId||!work.attempts.some(a=>a.requestId===previous.receiptId&&a.launch==='confirmed'&&a.association.status==='saved'))throw new Error('Original confirmed project work is required')
      original=await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:previous.receiptId}) as WorkLaunchReceipt
      requireReceiptAuthority(original,authority)
      if(original.requestId!==previous.receiptId||work.attempts.find(a=>a.requestId===previous.receiptId)!.requestDigest!==original.requestSha256||original.association.id!==work.workId||!original.native||original.launch!=='confirmed'||hash(original.intent.business)!==hash(business))throw new Error('Original native project session is unavailable')
      if(hash(c.owner)!==hash(original.intent.owner)||hash(c.directory)!==hash(original.intent.directory)||hash(c.configuration)!==hash(original.intent.configuration))throw new Error('Continuation changed native instance, directory or configuration')
    }else if(c.mode.kind!=='new')throw new Error('Invalid project launch mode')
    const intent:WorkLaunchIntent={contractVersion:1,requestId:c.requestId,projectId:c.projectId,business,owner:c.owner,directory:c.directory,configuration:c.configuration,mode:c.mode}
    const taskManagement = work.selection.assistantScene === 'task-management'
    const context = original ? { ...original.context, guidance: material.context.guidance } : (taskManagement ? { ...material.context,
      summary: material.context.summary+'\n\n本次场景：项目任务管理。使用 teams-collaboration，按需读取 references/task-management.md。',
      details: 'This session is scoped to the project. No task or node was selected. Use task.list to find existing tasks as needed, and let the user choose which task to work on. Create tasks only when the user supplies a clear goal. Configuration reads are dependencies and do not grant configuration writes.',
      reads: material.context.reads.filter(ref=>ref.componentId==='team-collaboration'&&['unified-task-read','project-work-read'].includes(ref.commandId)),
      cliCapability: taskAssistantSessionScope({}),
    } : material.context)
    receipt=verify(await call('agent-management',{action:'work.prepare',expectedAuthority:authority,intent,context}) as WorkLaunchReceipt)
    if(hash(receipt.intent)!==hash(intent))throw new Error('Project launch intent conflict')
    await observe(receipt)
    return {receipt,projectWork:work,state:'prepared'}
  }
  if(!work.attempts.some(a=>a.requestId===c.requestId))throw new Error('Project launch attempt is not indexed; repair original preparation')
  receipt=verify(await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:c.requestId}))
  if(c.action==='project.launch.get')return {receipt,projectWork:work,state:'read'}
  if(c.action==='project.launch.start'){
    if(work.attempts.at(-1)?.requestId!==c.requestId)throw new Error('Project launch attempt is superseded')
    if(receipt.launch==='not-started')await observe({...receipt,launch:'unknown'})
    receipt=verify(await call('agent-management',{action:'work.start',expectedAuthority:authority,requestId:c.requestId}))
  }else if(c.action==='project.launch.abandon')receipt=verify(await call('agent-management',{action:'work.abandon',expectedAuthority:authority,requestId:c.requestId}))
  else if(c.action==='project.launch.reconcile'||c.action==='project.launch.review')receipt=verify(await call('agent-management',{action:'work.reconcile',expectedAuthority:authority,requestId:c.requestId,...(c.action==='project.launch.review'?{review:true}:{})}))
  else throw new Error('Unknown project launch action')
  try{
    if(receipt.launch==='confirmed'&&receipt.native&&hasSessionManagementPlugin(config.components)){
      await call('session-management',{action:'project-session.assign',projectId:c.projectId,sessionId:receipt.native.sessionId,nativeOwner:receipt.intent.owner,expectedIdentity:{contractVersion:1,subject:authority.subject,serviceBindingId:'sha256:'+createHash('sha256').update(serviceBinding).digest('hex')}})
    }
    if(receipt.launch==='confirmed'&&receipt.native&&receipt.association.status!=='saved')receipt=verify(await call('agent-management',{action:'work.association',expectedAuthority:authority,requestId:c.requestId,association:{status:'saved',id:work.workId}}))
    await observe(receipt)
    return {receipt,projectWork:work,state:'observed'}
  }catch(error){return {receipt,projectWork:work,state:'partial',diagnostic:error instanceof Error?error.message:String(error)}}
}
