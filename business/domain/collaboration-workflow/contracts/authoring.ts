// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkflowManifest, VersionRef } from './contract.js'
import type { WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export interface WorkflowAuthoringBasis {
  source: string
  manifest: WorkflowManifest
  expectedRevision: number
  template?: VersionRef & { sourceSha256: string; manifestSha256: string }
}
export interface WorkflowDraft {
  revision: number
  source: string
  manifest: WorkflowManifest
  operationId: string
  savedAt: string
}
export interface WorkflowAuthoring {
  contractVersion: 1
  projectId: string
  teamId: string
  requestId: string
  createdBy: string
  createdAt: string
  instruction: string
  basis: WorkflowAuthoringBasis
  basisSha256: string
  draft: WorkflowDraft | null
}
export type WorkflowAuthoringCommand =
  | { action: 'authoring.reserve'; projectId: string; teamId: string; requestId: string; instruction: string; basis: WorkflowAuthoringBasis }
  | { action: 'authoring.get'; projectId: string; teamId: string; requestId: string }
  | { action: 'authoring.list'; projectId: string; teamId: string; templateId: string }
  | { action: 'draft.save'; projectId: string; teamId: string; requestId: string; expectedDraftRevision: number; operationId: string; source: string; manifest: WorkflowManifest }
export type WorkflowAuthoringWorkCommand =
  | { action: 'authoring.work.options'; projectId: string; teamId: string }
  | { action: 'authoring.work.prepare'; projectId: string; teamId: string; requestId: string; instruction: string; basis: WorkflowAuthoringBasis; directory: WorkLaunchIntent['directory']; owner: WorkLaunchIntent['owner']; configuration: WorkLaunchIntent['configuration'] }
  | { action: 'authoring.work.start' | 'authoring.work.get' | 'authoring.work.reconcile'; projectId: string; teamId: string; requestId: string }
export interface WorkflowAuthoringWorkResult { authoring: WorkflowAuthoring; receipt: WorkLaunchReceipt }

export function checkedAuthoringCommand(raw: unknown): WorkflowAuthoringCommand {
  const value = object(raw)
  const common = ['action', 'projectId', 'teamId']
  identifier(value.projectId); identifier(value.teamId)
  if (value.action === 'authoring.list') { fields(value, [...common, 'templateId']); identifier(value.templateId); return value as unknown as WorkflowAuthoringCommand }
  identifier(value.requestId)
  if (value.action === 'authoring.reserve') {
    fields(value, [...common, 'requestId', 'instruction', 'basis']); text(value.instruction, 8000)
    checkedWorkflowAuthoringBasis(value.basis)
  } else if (value.action === 'authoring.get') fields(value, [...common, 'requestId'])
  else if (value.action === 'draft.save') {
    fields(value, [...common, 'requestId', 'expectedDraftRevision', 'operationId', 'source', 'manifest'])
    revision(value.expectedDraftRevision); identifier(value.operationId); source(value.source); object(value.manifest)
  } else throw new Error('unsupported workflow authoring action')
  return value as unknown as WorkflowAuthoringCommand
}
export function checkedWorkflowAuthoringBasis(value: unknown): WorkflowAuthoringBasis {
  const basis = object(value); fields(basis, ['source', 'manifest', 'expectedRevision'], ['template'])
  source(basis.source); revision(basis.expectedRevision); object(basis.manifest)
  if (basis.template !== undefined) {
    const fixed = object(basis.template); fields(fixed, ['id', 'version', 'sourceSha256', 'manifestSha256'])
    identifier(fixed.id)
    if (typeof fixed.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(fixed.version)) throw new Error('invalid fixed template version')
    digest(fixed.sourceSha256); digest(fixed.manifestSha256)
  }
  return basis as WorkflowAuthoringBasis
}
export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('workflow authoring object required')
  return value as Record<string, any>
}
export function fields(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new Error('invalid workflow authoring fields')
}
export function identifier(value: unknown) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error('invalid workflow authoring identifier') }
function revision(value: unknown) { if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('invalid workflow authoring revision') }
function text(value: unknown, maximum: number) { if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > maximum) throw new Error('invalid workflow authoring text') }
function source(value: unknown) { text(value, 262144) }
function digest(value: unknown) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('invalid workflow authoring digest') }

export interface SharedAuthoringBasis extends WorkflowAuthoringBasis { kind:'shared' }
export interface SharedWorkflowAuthoring extends WorkflowAuthoring { basis:SharedAuthoringBasis }
export type SharedAuthoringCommand =
  | { action:'shared.authoring.reserve'; projectId:string; teamId:string; requestId:string; instruction:string; basis:SharedAuthoringBasis }
  | { action:'shared.authoring.get'; projectId:string; teamId:string; requestId:string }
  | { action:'shared.authoring.list'; projectId:string; teamId:string; templateId:string }
  | { action:'shared.draft.save'; projectId:string; teamId:string; requestId:string; expectedDraftRevision:number; operationId:string; source:string; manifest:WorkflowDraft['manifest'] }
export type SharedAuthoringWorkCommand =
  | { action:'shared.authoring.work.options'; projectId:string; teamId:string }
  | (Omit<Extract<WorkflowAuthoringWorkCommand,{action:'authoring.work.prepare'}>,'action'|'basis'> & {action:'shared.authoring.work.prepare';basis:SharedAuthoringBasis})
  | {action:'shared.authoring.work.start'|'shared.authoring.work.get'|'shared.authoring.work.reconcile';projectId:string;teamId:string;requestId:string}

export function checkedSharedAuthoringCommand(raw:unknown):SharedAuthoringCommand {
  const value=object(raw)
  if(!['shared.authoring.reserve','shared.authoring.get','shared.authoring.list','shared.draft.save'].includes(value.action))throw new Error('invalid shared authoring action')
  const projected:Record<string,unknown>={...value,action:value.action.slice('shared.'.length)}
  if(value.action==='shared.authoring.reserve') {
    const basis=object(value.basis)
    if(basis.kind!=='shared')throw new Error('shared authoring requires its own definition basis')
    const definition={...basis};delete definition.kind
    projected.basis=definition
  }
  checkedAuthoringCommand(projected)
  return value as unknown as SharedAuthoringCommand
}
