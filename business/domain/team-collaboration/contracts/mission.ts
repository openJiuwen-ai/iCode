// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InputReference, PublishedReference, ResourceVersion } from './contract.js'
import { checkedInput, checkedPublication, checkedResourceVersion } from './commands.js'

export interface MissionProgress { summary: string; questions: string[]; nextSteps: string[]; recordedBy: string; recordedAt: string }
export interface Mission {
  missionId: string; projectId: string; revision: number; title: string; goal: string
  ownerId: string; participantIds: string[]; dueAt?: string; lifecycle: 'open' | 'closed'
  progress?: MissionProgress[]; type?: PublishedReference; sources: InputReference[]; createdAt: string
  origin: 'mission' | 'delivery-v1'
}
export type {ResourceVersion} from './contract.js'
export interface ResourceSection { id: string; title: string; content: string }
export interface MissionResource {
  resourceId: string; missionId: string; revision: number; title: string; type: PublishedReference; nodeId?: string
  draft: ResourceVersion; summary: string; sections: Array<{ id: string; title: string; bytes: number }>
}
export interface MissionTypeDefinition {
  kind: 'mission' | 'resource'; id: string; version: string; title: string
  sections: string[]; requiredSections: string[]; instructions: string[]
  completion?: { delivery: boolean; release: boolean; observation: boolean }
}
export interface MissionWorkAttempt { requestId:string; requestDigest:string; localReference:{requestId:string;clientNodeId?:string}; mode:{kind:'new'}|{kind:'continue';receiptId:string;associationId:string}; launch:'not-started'|'unknown'|'confirmed'|'failed'; association:{status:'not-recorded'|'saved'|'failed';id?:string}; observedAt:string }
export interface MissionWork { workId:string; missionId:string; projectId:string; actorId:string; revision:number; intent:string; attempts:MissionWorkAttempt[] }
interface Scope { projectId: string; missionId: string }
interface Write { operationId: string }
interface Page { limit: number; cursor?: string }
export type MissionCommand =
  | ({ action: 'mission.create'; projectId: string; missionId: string; title: string; goal: string; ownerId: string; participantIds: string[]; sources: InputReference[]; type?: PublishedReference } & Write)
  | ({ action: 'mission.discussion.tasks'; projectId: string; discussionId: string; limit: number; after?: string })
  | ({ action: 'mission.discussion.adopt'; projectId: string; discussionId: string; expectedRevision: number; missionId: string; expectedMissionRevision: number; adoptionId: string; conclusion: { candidateId: string; version: number }; title: string; adoptedScope: string; decision: string; ownerId: string; participantIds: string[] } & Write)
  | ({ action: 'mission.progress.add'; expectedRevision: number; summary: string; questions: string[]; nextSteps: string[] } & Scope & Write)
  | ({ action: 'mission.plan.set'; expectedRevision: number; ownerId: string; participantIds: string[]; dueAt: string | null; reason: string } & Scope & Write)
  | ({ action: 'mission.discussion.ensure'; projectId: string; discussionId: string; expectedRevision: number } & Write)
  | ({action:'mission.work.record';workId:string;expectedRevision:number;intent:string;attempt:MissionWorkAttempt} & Scope & Write)
  | ({action:'mission.work.get';workId:string} & Scope)
  | ({action:'mission.works'} & Scope & Page)
  | ({ action: 'mission.origins' } & Scope & Page)
  | ({action:'mission.origin.get';origin:{provider:string;kind:string;id:string;revision:number;digest:string}} & Scope)
  | ({ action: 'mission.list'; projectId: string; versionId?: string; withoutVersion?: boolean } & Page)
  | ({ action: 'mission.overview' | 'mission.work'; nodeId?: string } & Scope)
  | ({ action: 'mission.resources' | 'mission.relations' | 'mission.changes' | 'mission.releases'; nodeId?: string } & Scope & Page)
  | ({action:'mission.required';nodeId:string;adoptionId?:string} & Scope & Page)
  | ({action:'mission.search';query:string;resources:ResourceVersion[]} & Scope & Page)
  | ({ action: 'mission.resource.get'; resource: ResourceVersion; sectionIds?: string[] } & Scope)
  | ({ action: 'mission.resource.save'; resourceId: string; expectedRevision: number; title: string; type: PublishedReference; nodeId?: string; summary: string; sections: ResourceSection[]; basedOn: ResourceVersion[] } & Scope & Write)
  | ({action:'mission.type.set';expectedRevision:number;type:PublishedReference;reason:string} & Scope & Write)
  | ({ action: 'mission.lifecycle.set'; expectedRevision: number; lifecycle: 'open' | 'closed'; reason: string } & Scope & Write)
  | ({ action: 'mission.type.publish'; projectId: string; definition: MissionTypeDefinition } & Write)
  | { action: 'mission.type.get'; projectId: string; reference: PublishedReference }
  | { action: 'mission.operation.get'; projectId: string; operationId: string }

const object = (v: unknown): Record<string, any> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid Mission object'); return v as Record<string, any> }
const fields = (v: Record<string, any>, required: string[], optional: string[] = []) => { if (required.some(k => v[k] === undefined) || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) throw new Error('Invalid Mission fields') }
const text = (v: unknown, max = 4000): string => { if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0')) throw new Error('Invalid Mission text'); return v }
const id = (v: unknown): string => { const s = text(v, 128); if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(s)) throw new Error('Invalid Mission id'); return s }
const uuid = (v: unknown): string => { const s=id(v); if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s)) throw new Error('Mission identity must be a UUID'); return s }
const number = (v: unknown, zero = false): number => { if (!Number.isSafeInteger(v) || Number(v) < (zero ? 0 : 1)) throw new Error('Invalid Mission revision'); return Number(v) }
const list = <T>(v: unknown, check: (v: any) => T, max = 128): T[] => { if (!Array.isArray(v) || v.length > max) throw new Error('Invalid Mission list'); return v.map(check) }
const distinct = (values: string[]): string[] => { if (new Set(values).size !== values.length) throw new Error('Duplicate Mission identity'); return values }
export { checkedResourceVersion } from './commands.js'
export const isMissionCommand = (v: unknown): boolean => !!v && typeof v === 'object' && typeof (v as any).action === 'string' && (v as any).action.startsWith('mission.')
export function checkedMissionCommand(raw: unknown): MissionCommand {
  const v=object(raw), action=id(v.action), projectId=id(v.projectId)
  const scope=()=>({projectId,missionId:uuid(v.missionId)})
  const write=()=>({operationId:id(v.operationId)})
  const node=()=>v.nodeId===undefined?{}:{nodeId:id(v.nodeId)}
  const page=()=>{const limit=number(v.limit);if(limit>100)throw new Error('Mission page limit exceeds 100');return {limit,...(v.cursor===undefined?{}:{cursor:text(v.cursor,2048)})}}
  let result: MissionCommand
  switch(action) {
    case 'mission.create': fields(v,['action','projectId','missionId','operationId','title','goal','ownerId','participantIds','sources'],['type']); result={action,...scope(),...write(),title:text(v.title,240),goal:text(v.goal),ownerId:id(v.ownerId),participantIds:distinct(list(v.participantIds,id)),sources:list(v.sources,checkedInput),...(v.type===undefined?{}:{type:checkedPublication(v.type)})};break
    case 'mission.work.get':fields(v,['action','projectId','missionId','workId']);result={action,...scope(),workId:uuid(v.workId)};break
    case 'mission.works':fields(v,['action','projectId','missionId','limit'],['cursor']);result={action,...scope(),...page()};break
    case 'mission.work.record': {
      fields(v,['action','projectId','missionId','workId','operationId','expectedRevision','intent','attempt'])
      const a=object(v.attempt);fields(a,['requestId','requestDigest','localReference','mode','launch','association','observedAt'])
      const local=object(a.localReference);fields(local,['requestId'],['clientNodeId']);id(local.requestId);if(local.clientNodeId!==undefined)id(local.clientNodeId)
      const mode=object(a.mode);if(mode.kind==='new')fields(mode,['kind']);else if(mode.kind==='continue'){fields(mode,['kind','receiptId','associationId']);id(mode.receiptId);uuid(mode.associationId)}else throw new Error('Invalid work mode')
      const association=object(a.association);fields(association,['status'],['id']);if(!['not-recorded','saved','failed'].includes(association.status))throw new Error('Invalid association');if(association.status==='saved')uuid(association.id)
      if(!['not-started','unknown','confirmed','failed'].includes(a.launch)||!Number.isFinite(Date.parse(a.observedAt))||!/^\d{4}-/.test(a.observedAt)||!/^[a-f0-9]{64}$/.test(a.requestDigest)||local.requestId!==a.requestId)throw new Error('Invalid work observation')
      result={action,...scope(),...write(),workId:uuid(v.workId),expectedRevision:number(v.expectedRevision,true),intent:text(v.intent,1000),attempt:{requestId:id(a.requestId),requestDigest:a.requestDigest,localReference:local as any,mode:mode as any,launch:a.launch,association:association as any,observedAt:text(a.observedAt,64)}};break
    }
    case 'mission.discussion.tasks':fields(v,['action','projectId','discussionId','limit'],['after']);result={action,projectId,discussionId:id(v.discussionId),limit:number(v.limit),...(v.after===undefined?{}:{after:id(v.after)})};if(result.limit>20)throw new Error('Discussion task page exceeds 20');break
    case 'mission.discussion.adopt':{
      fields(v,['action','projectId','discussionId','operationId','expectedRevision','missionId','expectedMissionRevision','adoptionId','conclusion','title','adoptedScope','decision','ownerId','participantIds'])
      const conclusion=object(v.conclusion);fields(conclusion,['candidateId','version'])
      result={action,...scope(),...write(),discussionId:id(v.discussionId),expectedRevision:number(v.expectedRevision),expectedMissionRevision:number(v.expectedMissionRevision,true),adoptionId:uuid(v.adoptionId),conclusion:{candidateId:id(conclusion.candidateId),version:number(conclusion.version)},title:text(v.title,240),adoptedScope:text(v.adoptedScope,8000),decision:text(v.decision,4000),ownerId:id(v.ownerId),participantIds:distinct(list(v.participantIds,id))};break
    }
    case 'mission.progress.add':fields(v,['action','projectId','missionId','operationId','expectedRevision','summary','questions','nextSteps']);result={action,...scope(),...write(),expectedRevision:number(v.expectedRevision),summary:text(v.summary,8000),questions:list(v.questions,x=>text(x,2000),64),nextSteps:list(v.nextSteps,x=>text(x,2000),64)};break
    case 'mission.plan.set':fields(v,['action','projectId','missionId','operationId','expectedRevision','ownerId','participantIds','dueAt','reason']);if(v.dueAt!==null&&(typeof v.dueAt!=='string'||!Number.isFinite(Date.parse(v.dueAt))))throw new Error('Invalid Mission schedule');result={action,...scope(),...write(),expectedRevision:number(v.expectedRevision),ownerId:id(v.ownerId),participantIds:distinct(list(v.participantIds,id)),dueAt:v.dueAt,reason:text(v.reason)};break
    case 'mission.discussion.ensure':fields(v,['action','projectId','discussionId','operationId','expectedRevision']);result={action,projectId,...write(),discussionId:id(v.discussionId),expectedRevision:number(v.expectedRevision)};break
    case 'mission.origin.get':{
      fields(v,['action','projectId','missionId','origin']);const o=object(v.origin);fields(o,['provider','kind','id','revision','digest']);if(!/^[a-f0-9]{64}$/.test(o.digest))throw new Error('Invalid origin digest')
      result={action,...scope(),origin:{provider:id(o.provider),kind:id(o.kind),id:id(o.id),revision:number(o.revision),digest:o.digest}};break
    }
    case 'mission.origins':fields(v,['action','projectId','missionId','limit'],['cursor']);result={action,...scope(),...page()};break
    case 'mission.list': fields(v,['action','projectId','limit'],['cursor','versionId','withoutVersion']);if(v.withoutVersion!==undefined&&typeof v.withoutVersion!=='boolean'||v.versionId!==undefined&&v.withoutVersion===true)throw new Error('Invalid Mission planning filter');result={action,projectId,...page(),...(v.versionId===undefined?{}:{versionId:id(v.versionId)}),...(v.withoutVersion===undefined?{}:{withoutVersion:v.withoutVersion})};break
    case 'mission.overview':case 'mission.work':fields(v,['action','projectId','missionId'],['nodeId']);result={action,...scope(),...node()};break
    case 'mission.resources':case 'mission.relations':case 'mission.changes':case 'mission.releases':fields(v,['action','projectId','missionId','limit'],['cursor','nodeId']);result={action,...scope(),...page(),...node()};break
    case 'mission.required':fields(v,['action','projectId','missionId','nodeId','limit'],['cursor','adoptionId']);result={action,...scope(),...page(),nodeId:id(v.nodeId),...(v.adoptionId?{adoptionId:uuid(v.adoptionId)}:{})};break
    case 'mission.search':fields(v,['action','projectId','missionId','query','resources','limit'],['cursor']);result={action,...scope(),...page(),query:text(v.query,256),resources:list(v.resources,checkedResourceVersion,16)};break
    case 'mission.resource.get':fields(v,['action','projectId','missionId','resource'],['sectionIds']);result={action,...scope(),resource:checkedResourceVersion(v.resource),...(v.sectionIds===undefined?{}:{sectionIds:distinct(list(v.sectionIds,id,64))})};break
    case 'mission.resource.save':fields(v,['action','projectId','missionId','operationId','resourceId','expectedRevision','title','type','summary','sections','basedOn'],['nodeId']);result={action,...scope(),...write(),...node(),resourceId:uuid(v.resourceId),expectedRevision:number(v.expectedRevision,true),title:text(v.title,240),type:checkedPublication(v.type),summary:text(v.summary,2000),basedOn:list(v.basedOn,checkedResourceVersion),sections:list(v.sections,s=>{const x=object(s);fields(x,['id','title','content']);return {id:id(x.id),title:text(x.title,240),content:text(x.content,64000)}},64)};distinct(result.sections.map(s=>s.id));break
    case 'mission.type.set':fields(v,['action','projectId','missionId','operationId','expectedRevision','type','reason']);result={action,...scope(),...write(),expectedRevision:number(v.expectedRevision),type:checkedPublication(v.type),reason:text(v.reason)};break
    case 'mission.lifecycle.set':fields(v,['action','projectId','missionId','operationId','expectedRevision','lifecycle','reason']);if(!['open','closed'].includes(v.lifecycle))throw new Error('Invalid lifecycle');result={action,...scope(),...write(),expectedRevision:number(v.expectedRevision),lifecycle:v.lifecycle,reason:text(v.reason)};break
    case 'mission.type.get':fields(v,['action','projectId','reference']);result={action,projectId,reference:checkedPublication(v.reference)};break
    case 'mission.type.publish': {
      fields(v,['action','projectId','operationId','definition']);const d=object(v.definition);fields(d,['kind','id','version','title','sections','requiredSections','instructions'],['completion']);if(!['mission','resource'].includes(d.kind))throw new Error('Invalid definition kind')
      const definition: MissionTypeDefinition={kind:d.kind,id:id(d.id),version:id(d.version),title:text(d.title,240),sections:distinct(list(d.sections,id,64)),requiredSections:distinct(list(d.requiredSections,id,64)),instructions:list(d.instructions,x=>text(x),64)}
      if(definition.requiredSections.some(s=>!definition.sections.includes(s)))throw new Error('Required section is undeclared')
      if(d.completion!==undefined){const c=object(d.completion);fields(c,['delivery','release','observation']);if(Object.values(c).some(x=>typeof x!=='boolean')||d.kind!=='mission')throw new Error('Invalid completion policy');definition.completion={delivery:c.delivery,release:c.release,observation:c.observation}}
      result={action,projectId,...write(),definition};break
    }
    case 'mission.operation.get':fields(v,['action','projectId','operationId']);result={action,projectId,...write()};break
    default:throw new Error('Unknown Mission action')
  }
  if(JSON.stringify(result).length>128000)throw new Error('Mission command exceeds its bound')
  return result
}
