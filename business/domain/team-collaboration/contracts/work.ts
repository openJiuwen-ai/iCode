// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseAssociationTarget } from './releases.js'
import type { WorkContext, WorkLaunchIntent } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export type CollaborationWorkSelection =
  | { kind: 'task-node'; projectId: string; taskId: string; nodeId: string }
  | { kind: 'release'; projectId: string; versionId: string; jobKind: ReleaseAssociationTarget['jobKind']; featureId?: string; releaseId?: string }
export type CollaborationWorkCommand =
  | CollaborationWorkAssociationCommand
  | { action: 'collaboration.work.instances'; selection: CollaborationWorkSelection }
  | { action: 'collaboration.work.prepare'; selection: CollaborationWorkSelection; requestId: string; directory: WorkLaunchIntent['directory']; owner: WorkLaunchIntent['owner']; configuration: WorkLaunchIntent['configuration']; mode: WorkLaunchIntent['mode']; supplement?: string; association?: { associationId: string; expectedRevision: number } }
  | { action: 'collaboration.work.start' | 'collaboration.work.get' | 'collaboration.work.reconcile'; selection: CollaborationWorkSelection; requestId: string; associationId?: string }

export type CollaborationWorkAssociationCommand =
  | { action: 'collaboration.work.attach'; selection: Extract<CollaborationWorkSelection, { kind: 'task-node' }>; requestId: string; operationId: string }
  | { action: 'collaboration.work.attach' | 'collaboration.work.association-reconcile'; selection: Extract<CollaborationWorkSelection, { kind: 'release' }>; requestId: string; operationId: string; associationId: string; expectedRevision: number; reportId?: string }

export type MissionLaunchCommand =
  | {action:'mission.launch.instances';projectId:string;missionId:string}
  | {action:'mission.launch.prepare';projectId:string;missionId:string;workId:string;requestId:string;intent:string;expectedRevision:number;directory:WorkLaunchIntent['directory'];owner:WorkLaunchIntent['owner'];configuration:WorkLaunchIntent['configuration'];mode:WorkLaunchIntent['mode']}
  | {action:'mission.launch.start'|'mission.launch.get'|'mission.launch.reconcile';projectId:string;missionId:string;workId:string;requestId:string}

export interface ProjectWorkInput { sourceId:string;inputId:string;digest:string }
import { checkedMissionCommand, type MissionWorkAttempt } from './mission.js'

export const projectWorkStages = ['content','inputs','discussions','versions','delivery','release'] as const
export type ProjectWorkStage = typeof projectWorkStages[number]
export interface ProjectWorkSelection { assistantScene?: 'task-management'; stage: ProjectWorkStage; inputs: ProjectWorkInput[]; sourceIds: string[]; objects?: ProjectWorkLink[] }
export type ProjectWorkLink = { kind: 'discussion' | 'mission' | 'task'; id: string; revision: number }
export interface ProjectWork {
  provenance: 'client-reported-local-handle'; workId: string; projectId: string; actorId: string; revision: number; purpose: string
  selection: ProjectWorkSelection; links: ProjectWorkLink[]; continuation: string; attempts: MissionWorkAttempt[]
  reservedRequestId: string; bindingDigest: string; clientNodeId?: string; createdAt: string; updatedAt: string
}
interface Scope { projectId: string }
interface WorkScope extends Scope { workId: string }
interface Write { operationId: string; expectedRevision: number }
export type ProjectWorkCommand =
  | (Scope & { action: 'project.work.list'; after?: string; limit: number })
  | (WorkScope & { action: 'project.work.get' })
  | (Scope & { action: 'project.work.context'; selection: ProjectWorkSelection })
  | (WorkScope & Write & { action: 'project.work.reserve'; selection: ProjectWorkSelection; purpose: string; requestId: string; bindingDigest: string; clientNodeId?: string })
  | (WorkScope & Write & { action: 'project.work.update'; links: ProjectWorkLink[]; continuation: string })
  | (WorkScope & Write & { action: 'project.work.observe'; attempt: MissionWorkAttempt; bindingDigest: string; clientNodeId?: string })
export type ProjectWorkLaunchCommand =
  | (Scope & { action: 'project.launch.instances'; selection: ProjectWorkSelection })
  | (WorkScope & { action: 'project.launch.prepare'; requestId: string; selection: ProjectWorkSelection; purpose: string; expectedRevision: number; owner: WorkLaunchIntent['owner']; directory: WorkLaunchIntent['directory']; configuration: WorkLaunchIntent['configuration']; mode: WorkLaunchIntent['mode'] })
  | (WorkScope & { action: 'project.launch.get' | 'project.launch.start' | 'project.launch.reconcile' | 'project.launch.review' | 'project.launch.abandon'; requestId: string })
export interface ProjectWorkContext { contractVersion: 1; subject: string; context: WorkContext; guidance: { id: string; componentId: string } }
const obj = (v: unknown): Record<string, any> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid project work object'); return v as Record<string, any> }
const only = (v: Record<string, any>, keys: string[]) => { if (Object.keys(v).some(k => !keys.includes(k))) throw new Error('Unknown project work field') }
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
const rev = (v: unknown, min = 1) => Number.isSafeInteger(v) && Number(v) >= min
const text = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && !v.includes('\0')
export function checkedProjectWorkSelection(v: unknown): ProjectWorkSelection {
  const s = obj(v); only(s, ['stage','inputs','sourceIds','objects','assistantScene'])
  if (s.assistantScene !== undefined && s.assistantScene !== 'task-management') throw new Error('Invalid project assistant scene')
  if (!projectWorkStages.includes(s.stage) || !Array.isArray(s.inputs) || s.inputs.length > 100 || !Array.isArray(s.sourceIds) || s.sourceIds.length > 100 || !s.sourceIds.every(id)) throw new Error('Invalid project work selection')
  if(s.objects!==undefined){if(!Array.isArray(s.objects)||s.objects.length>100)throw new Error('Invalid selected work objects');for(const raw of s.objects){const o=obj(raw);only(o,['kind','id','revision']);if(!['discussion','mission','task'].includes(o.kind)||!id(o.id)||!rev(o.revision))throw new Error('Invalid selected work object')}}
  for (const i of s.inputs) { const ref = obj(i); only(ref, ['sourceId','inputId','digest']); if (!id(ref.sourceId) || !id(ref.inputId) || !/^[a-f0-9]{64}$/.test(ref.digest)) throw new Error('Invalid fixed input') }
  if (new Set(s.inputs.map((i: ProjectWorkInput) => i.inputId)).size !== s.inputs.length || new Set(s.sourceIds).size !== s.sourceIds.length) throw new Error('Duplicate project selection')
  return s as unknown as ProjectWorkSelection
}
export const isProjectWorkCommand = (v: unknown): boolean => !!v && typeof v === 'object' && typeof (v as any).action === 'string' && (v as any).action.startsWith('project.work.')
export const isProjectWorkLaunch = (v: unknown): v is ProjectWorkLaunchCommand => !!v && typeof v === 'object' && typeof (v as any).action === 'string' && (v as any).action.startsWith('project.launch.')
export function checkedProjectWorkCommand(value: unknown): ProjectWorkCommand {
  const v = obj(value), keys = ['action','projectId']; let valid = id(v.projectId)
  if (v.action === 'project.work.list') { keys.push('after','limit'); valid &&= rev(v.limit) && v.limit <= 20 && (v.after === undefined || id(v.after)) }
  else if (v.action === 'project.work.context') { keys.push('selection'); checkedProjectWorkSelection(v.selection) }
  else {
    keys.push('workId'); valid &&= id(v.workId) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.workId)
    if (v.action !== 'project.work.get') {
      keys.push('operationId','expectedRevision'); valid &&= id(v.operationId) && rev(v.expectedRevision, v.action === 'project.work.reserve' ? 0 : 1)
      if (v.action === 'project.work.reserve') { keys.push('selection','purpose','requestId','bindingDigest','clientNodeId'); valid &&= id(v.requestId); checkedProjectWorkSelection(v.selection); valid &&= text(v.purpose, 1000) && v.purpose.trim().length > 0 }
      else if (v.action === 'project.work.update') {
        keys.push('links','continuation'); valid &&= text(v.continuation, 8000) && Array.isArray(v.links) && v.links.length <= 100
        for (const l of v.links ?? []) { const link = obj(l); only(link, ['kind','id','revision']); valid &&= ['discussion','mission','task'].includes(link.kind) && id(link.id) && rev(link.revision) }
      } else if (v.action === 'project.work.observe') {
        keys.push('attempt','bindingDigest','clientNodeId')
        checkedMissionCommand({action:'mission.work.record',projectId:v.projectId,missionId:v.workId,workId:v.workId,operationId:v.operationId,expectedRevision:v.expectedRevision,intent:'project work',attempt:v.attempt})
      } else throw new Error('Unknown project work action')
      if ('bindingDigest' in v) valid &&= typeof v.bindingDigest === 'string' && /^[a-f0-9]{64}$/.test(v.bindingDigest) && (v.clientNodeId === undefined || id(v.clientNodeId))
      else if (v.action !== 'project.work.update') valid = false
    }
  }
  only(v, keys)
  if (!valid || JSON.stringify(v).length > 128000) throw new Error('Invalid project work command')
  return v as ProjectWorkCommand
}
