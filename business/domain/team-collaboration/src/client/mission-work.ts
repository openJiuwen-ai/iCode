// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MissionLaunchCommand } from '../../contracts/work.js'
import { createHash } from 'node:crypto'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { Mission, MissionCommand, MissionWork, MissionWorkAttempt } from '../../contracts/mission.js'
import type { WorkContext, WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { workAuthority, workServiceBinding, requireReceiptAuthority } from './work-authority.js'
const normalize=(value:unknown):unknown=>Array.isArray(value)?value.map(normalize):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().filter(k=>(value as any)[k]!==undefined).map(k=>[k,normalize((value as any)[k])])):value
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(normalize(value))??'null').digest('hex')
export const isMissionLaunch=(value:unknown):value is MissionLaunchCommand=>!!value&&typeof value==='object'&&typeof (value as any).action==='string'&&(value as any).action.startsWith('mission.launch.')
export async function missionLaunch(input:MissionLaunchCommand,call:CallClientPlugin,forward:(c:MissionCommand)=>Promise<unknown>,serviceBinding:string|undefined){
  const allowed=input.action==='mission.launch.instances'?['action','projectId','missionId']:input.action==='mission.launch.prepare'?['action','projectId','missionId','workId','requestId','intent','expectedRevision','directory','owner','configuration','mode']:['action','projectId','missionId','workId','requestId']
  if(Object.keys(input).some(k=>!allowed.includes(k)))throw new Error('Unknown Mission launch fields')
  const overview=await forward({action:'mission.overview',projectId:input.projectId,missionId:input.missionId}) as {subject:string;mission:Mission}
  const authority=workAuthority(overview.subject,workServiceBinding(serviceBinding))
  if(input.action==='mission.launch.instances')return call('agent-management',{action:'work.instances'})
  if(!['mission.launch.prepare','mission.launch.start','mission.launch.get','mission.launch.reconcile'].includes(input.action))throw new Error('Unknown Mission launch operation')
  let work=(await forward({action:'mission.work.get',projectId:input.projectId,missionId:input.missionId,workId:input.workId}) as {work:MissionWork|null}).work
  const objects=[{type:'mission',id:input.missionId},{type:'work',id:input.workId}]
  const verify=(receipt:WorkLaunchReceipt)=>{
    requireReceiptAuthority(receipt,authority)
    if(receipt.requestId!==input.requestId||receipt.intent.projectId!==input.projectId||receipt.intent.business.componentId!=='team-collaboration'||hash(receipt.intent.business.objects)!==hash(objects)||receipt.intent.business.purpose!=='mission-work')throw new Error('Mission launch receipt belongs to different work')
    const indexed=work?.attempts.find(a=>a.requestId===receipt.requestId);if(indexed&&indexed.requestDigest!==receipt.requestSha256)throw new Error('Mission request digest changed')
    return receipt
  }
  const record=async(receipt:WorkLaunchReceipt,intent:string)=>{
    const attempt:MissionWorkAttempt={requestId:receipt.requestId,requestDigest:receipt.requestSha256,localReference:receipt.localReference,mode:receipt.intent.mode,launch:receipt.launch,association:receipt.association,observedAt:receipt.updatedAt}
    if(hash(work?.attempts.find(a=>a.requestId===attempt.requestId))===hash(attempt))return
    const saved=await forward({action:'mission.work.record',projectId:input.projectId,missionId:input.missionId,workId:input.workId,operationId:'work-'+hash([attempt,work?.revision??0]),expectedRevision:work?.revision??0,intent,attempt}) as {result:{work:MissionWork}}
    work=saved.result.work
  }
  let receipt:WorkLaunchReceipt
  if(input.action==='mission.launch.prepare'){
    const previous=work?.attempts.find(a=>a.requestId===input.requestId)
    if(previous){
      const saved=verify(await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:input.requestId}) as WorkLaunchReceipt)
      if(hash([saved.intent.owner,saved.intent.directory,saved.intent.configuration,saved.intent.mode,saved.intent.supplement])!==hash([input.owner,input.directory,input.configuration,input.mode,input.intent]))throw new Error('Mission request launch configuration changed')
      return {receipt:saved,work,state:'read'}
    }
    if((work?.revision??0)!==input.expectedRevision)throw new Error('Mission work revision changed')
    const latest=work?.attempts.at(-1)
    if(latest&&latest.requestId!==input.requestId&&(latest.launch==='unknown'||latest.launch==='not-started'||latest.launch==='confirmed'&&latest.association.status!=='saved'))throw new Error('Reconcile the original Mission work request before another preparation')
    let context:WorkContext={summary:`Mission ${input.missionId}; personal work ${input.workId}. ${overview.mission.goal}. Read current business changes while preserving these fixed source versions.`,sources:overview.mission.sources.map(source=>({componentId:source.provider,kind:source.kind,id:source.id,revision:{kind:'object-revision',value:source.digest}})),basis:[],guidance:[],skills:[],reads:['mission-overview','mission-work'].map(commandId=>({componentId:'team-collaboration',commandId,values:{input:JSON.stringify({projectId:input.projectId,missionId:input.missionId})}})),returns:[]}
    if(input.mode.kind==='continue'){
      const mode=input.mode
      if(mode.associationId!==input.workId||!work?.attempts.some(a=>a.requestId===mode.receiptId&&a.launch==='confirmed'&&a.association.status==='saved'))throw new Error('Mission continuation requires its original confirmed work')
      const original=await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:mode.receiptId}) as WorkLaunchReceipt
      requireReceiptAuthority(original,authority)
      if(original.requestId!==mode.receiptId||work!.attempts.find(a=>a.requestId===mode.receiptId)!.requestDigest!==original.requestSha256||original.intent.business.componentId!=='team-collaboration'||original.intent.business.purpose!=='mission-work'||!original.native||original.launch!=='confirmed'||original.association.id!==input.workId||hash(original.intent.business.objects)!==hash(objects)||hash([original.intent.owner,original.intent.directory,original.intent.configuration])!==hash([input.owner,input.directory,input.configuration]))throw new Error('Original Mission native session or configuration is unavailable')
      context=original.context
    }
    const intent:WorkLaunchIntent={contractVersion:1,requestId:input.requestId,projectId:input.projectId,business:{componentId:'team-collaboration',objects,purpose:'mission-work'},directory:input.directory,owner:input.owner,configuration:input.configuration,mode:input.mode,supplement:input.intent}
    receipt=verify(await call('agent-management',{action:'work.prepare',expectedAuthority:authority,intent,context}) as WorkLaunchReceipt)
    await record(receipt,input.intent)
    return {receipt,work,state:receipt.preparation==='blocked'?'blocked':'prepared'}
  }
  if(!work?.attempts.some(a=>a.requestId===input.requestId))throw new Error('Mission launch must have a durable original work attempt')
  receipt=verify(await call('agent-management',{action:'work.get',expectedAuthority:authority,requestId:input.requestId}) as WorkLaunchReceipt)
  if(input.action==='mission.launch.start'&&receipt.launch==='not-started'){
    await record({...receipt,launch:'unknown'},work.intent)
    receipt=verify(await call('agent-management',{action:'work.start',expectedAuthority:authority,requestId:input.requestId}) as WorkLaunchReceipt)
  }else if(input.action==='mission.launch.reconcile')receipt=verify(await call('agent-management',{action:'work.reconcile',expectedAuthority:authority,requestId:input.requestId}) as WorkLaunchReceipt)
  await record(receipt,work!.intent)
  return {receipt,work,state:receipt.launch==='confirmed'&&receipt.association.status==='saved'?'associated':receipt.launch}
}
