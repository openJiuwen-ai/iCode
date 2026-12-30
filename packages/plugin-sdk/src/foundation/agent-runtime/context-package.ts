// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'
import type { BusinessCliCapability } from './cli-scope.js'
import { checkedPreparationPresentation, type WorkflowPreparationPresentation } from './preparation-presentation.js'

export interface ContextPackageManifest {
  preparationPresentation?: WorkflowPreparationPresentation
  cliCapability?: BusinessCliCapability
  contractVersion: 1
  packageId: string
  version: string
  continuedFrom?: { streamId: string; sourceRevision: number; checkpoint: string }
  inlineContext: { version: string; value: Record<string, unknown> }
  materials: Array<{ id: string; version: string; sha256: string; bytes: number; mediaType: string; required: boolean; reference: Record<string, unknown> }>
}
export interface ContextResumeAvailability {
  status: 'already-open'
  requestId: string
  context: 'not-refreshed'
  native: { sessionId: string; cwd: string }
  focus: 'focused' | 'manual'
  message: string
}
export interface ContextPackageReceipt {
  successfulAt?: string
  contractVersion: 1
  requestId: string
  authority: { subject: string; serviceBinding: string; deviceId: string }
  manifestSha256: string
  manifest: ContextPackageManifest
  preparation: 'preparing' | 'prepared' | 'failed'
  context: 'not-loaded' | 'awaiting-read' | 'unknown' | 'loaded' | 'inherited' | 'unsupported' | 'failed'
  start: 'not-started' | 'unknown' | 'started' | 'failed'
  association: { status: 'not-linked' } | { status: 'linked'; id: string }
  directory: string
  owner: SessionOwner
  native?: { sessionId: string; cwd: string }
  nativePreparation?: { stage: 'create-unknown' | 'created' | 'send-unknown' | 'attention' | 'prepared' | 'open-unknown' | 'opened'; diagnostic?: string }
  nativeReview?: { status: 'opened' }
  loadingEvidence?: 'native-context-ack' | 'business-cli-read-confirmation'
  mechanism?: 'native' | 'business-cli'
  handoff?: { kind?: 'terminal-requested' | 'manual-required'; message: string; instructions?: string }
  diagnostic?: string
  diagnosticCode?: 'basis-changed'
  updatedAt: string
}
export type ContextPackageEntry = {
  componentId: string
  requestId: string
  source: { sessionId: string; cwd: string; owner: SessionOwner }
} & (
  | { operation: 'bind' }
  | { operation: 'read'; materialId: string; acknowledgedToken?: string }
  | { operation: 'confirm' }
)
export type ContextPackagePlan = {
  owner: SessionOwner
  configuration: { role?: string; model?: string }
  manifest: ContextPackageManifest
} & (
  | { projectId: string; sessionShareId?: never; businessContextId?: never; directory: { bindingId: string; expectedRevision: number; kind?: never } }
  | { sessionShareId: string; projectId?: never; businessContextId?: never; directory: { kind: 'local'; bindingId: string; expectedRevision: number; repositoryId?: never } }
  | { businessContextId: string; projectId?: never; sessionShareId?: never; directory: { kind: 'local'; bindingId: string; expectedRevision: number; repositoryId?: never } }
)
export type ContextPackageCommand = {
  action: 'context.prepare'; requestId: string; expectedAuthority: { subject: string; serviceBinding: string }; plan: ContextPackagePlan; resume?: { sessionId: string; cwd: string }; directOpen?: true
} | {
  action: 'context.load'; requestId: string; expectedAuthority: { subject: string; serviceBinding: string }
} | {
  action: 'context.get'; requestId: string; expectedAuthority: { subject: string; serviceBinding: string }; review?: true
} | {
  action: 'context.link'; requestId: string; expectedAuthority: { subject: string; serviceBinding: string }; associationId: string
}
export interface ContextLoadObservation {
  requestId: string
  manifestSha256: string
  context: 'not-loaded' | 'unknown' | 'loaded' | 'inherited' | 'failed'
  start: 'not-started' | 'unknown' | 'started' | 'failed'
  native?: { sessionId: string; cwd: string }
  nativePreparation?: ContextPackageReceipt['nativePreparation']
  nativeReview?: ContextPackageReceipt['nativeReview']
  evidence?: { kind: 'native-context-ack'; packageSha256: string }
  handoff?: { kind?: 'terminal-requested' | 'manual-required'; message: string; instructions?: string }
  diagnostic?: string
  diagnosticCode?: 'basis-changed'
}
export const contextPackageLimits = { maxManifestBytes: 262144, maxMaterials: 513, maxBytes: 536870912 + 32768, maxChunkBytes: 262144 } as const

export function checkWorkflowPreparationPlan(plan: ContextPackagePlan, componentId: string): void {
  if (plan.manifest.preparationPresentation === undefined) return
  const presentation = checkedPreparationPresentation(plan.manifest.preparationPresentation)
  const context = plan.manifest.inlineContext.value.businessContext as { target?: { scene?: string; templateId?: string } } | undefined
  const target = context?.target, capability = plan.manifest.cliCapability
  const shared = target?.scene === 'shared-template'
  if (componentId !== 'collaboration-workflow' || !plan.businessContextId || !target?.templateId
    || !['shared-template', 'project-template'].includes(target.scene ?? '')
    || capability?.capability !== `collaboration-workflow.${shared ? 'shared' : 'project'}-authoring`
    || capability.guidance.skill !== 'teams-configuration' || !capability.guidance.topics.includes('workflow-authoring')
    || !capability.commands.some(command => command.componentId === componentId && command.commandId === (shared ? 'shared-authoring-read' : 'authoring-read'))
    || presentation.readOnly === capability.commands.some(command => command.componentId === componentId && command.commandId === (shared ? 'shared-draft-save' : 'draft-save'))) throw new Error('Workflow presentation differs from its authorized configuration scene')
  const matches = plan.manifest.materials.filter(material => material.id === presentation.materialId)
  const material = matches[0], reference = material?.reference
  if (matches.length !== 1 || !material.required || material.mediaType !== 'application/json'
    || !reference || Object.keys(reference).sort().join(',') !== 'businessContextId,kind,requestId,templateId'
    || reference.kind !== 'configuration-workflow-overview' || reference.businessContextId !== plan.businessContextId
    || reference.requestId !== plan.manifest.packageId || reference.templateId !== target.templateId) throw new Error('Workflow presentation material differs from its fixed request')
}
