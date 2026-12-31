// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BuiltinSkillPin } from '../../../../../framework/shared/plugin-contracts/builtin-skills.js'
import type { SessionOwner } from './native-session.js'
import type { BusinessCliCapability } from './cli-scope.js'

export interface WorkLaunchPlan {
  builtinSkills?: BuiltinSkillPin[]
  contractVersion: 1
  cwd: string
  mode: 'new' | 'resume'
  sessionId?: string
  configuration: { role?: string; model?: string }
  configurationProof?: { roleFingerprint: string; modelFingerprint: string }
  invocationContext: string
  cliCommand?: string
  contextPackage?: true
  bootstrap?: true
  requiresUserAgentsSkills?: true
  sharedSkillRoot?: string
}

export interface WorkLaunchIntent {
  contractVersion: 1
  requestId: string
  projectId: string
  business: { componentId: string; objects: Array<{ type: string; id: string }>; purpose: string }
  supplement?: string
  directory: { bindingId: string; expectedRevision: number }
  owner: SessionOwner
  configuration: { role?: string; model?: string }
  mode: { kind: 'new' } | { kind: 'continue'; receiptId: string; associationId: string }
}

export interface WorkReference {
  componentId: string
  kind: string
  id: string
  revision: { kind: 'object-revision' | 'published-version'; value: string | number }
  sha256?: string
}

export interface WorkCommandReference {
  componentId: string
  commandId: string
  values: Record<string, string | number | boolean>
}

export type WorkSkillRequirement = {
  name?: string
  required: boolean
  requestedBy: WorkReference
} & (
  | { source: 'shared'; resourceId: string; version: string; sha256: string }
  | { source: 'repository'; repositoryId: string; relativePath: string; sha256: string }
)

export interface WorkContext {
  cliCapability?: BusinessCliCapability
  summary: string
  details?: string
  sources: WorkReference[]
  basis: WorkReference[]
  guidance: Array<WorkReference | { componentId: string; kind: string; id: string }>
  reads: WorkCommandReference[]
  returns: WorkCommandReference[]
  skills: WorkSkillRequirement[]
}

export interface WorkSkillPreparation {
  requested: WorkSkillRequirement
  acquisition: 'obtained' | 'unavailable' | 'not-checked'
  discovery: 'verified' | 'unavailable' | 'unverified' | 'shadowed'
  acquired?: { name: string; source: string; entrySha256: string; packageSha256: string }
  actual?: { name: string; source: string; sha256: string; version?: string; packageSha256?: string }
  reading: 'unverified' | 'reported-read'
  diagnostic?: WorkLaunchDiagnostic
}

export interface WorkNativeSessionReference extends SessionOwner {
  sessionId: string
  cwd: string
}

export interface WorkLaunchDiagnostic {
  code:
    | 'directory-invalid' | 'binding-revision-conflict' | 'instance-unavailable'
    | 'skill-unavailable' | 'skill-shadowed' | 'skill-unverified' | 'basis-changed'
    | 'request-conflict' | 'unsupported' | 'native-failed' | 'result-unknown'
    | 'association-failed' | 'session-mismatch' | 'permission-denied'
  message: string
  resource?: string
  severity?: 'info' | 'error'
}

export interface WorkLaunchReceipt {
  successfulAt?: string
  builtinSkills?: Array<BuiltinSkillPin & { discovery: 'verified'; reading: 'unverified' }>
  contractVersion: 1
  requestId: string
  authority: WorkLaunchAuthority
  localReference: { requestId: string; clientNodeId?: string }
  intent: WorkLaunchIntent
  context: WorkContext
  requestSha256: string
  createdAt: string
  updatedAt: string
  preparation: 'blocked' | 'ready' | 'verification-required'
  directory?: { bindingId: string; revision: number; root: string; bindingState?: 'unchanged' | 'changed' | 'missing'; currentRevision?: number }
  skills: WorkSkillPreparation[]
  handoff?: { kind: 'terminal-requested' | 'manual-required'; message: string; instructions?: string }
  launch: 'not-started' | 'unknown' | 'confirmed' | 'failed'
  native?: WorkNativeSessionReference
  nativePreparation?: { stage: 'create-unknown' | 'created' | 'send-unknown' | 'attention' | 'prepared' | 'open-unknown' | 'opened'; diagnostic?: string }
  nativeReview?: { status: 'opened' }
  recovery?: { status: 'available' | 'missing'; sessionId: string; checkedAt: string }
  unexpectedNative?: WorkNativeSessionReference
  materials: {
    sha256: string
    delivery: 'not-staged' | 'unknown' | 'composer-staged' | 'hook-entry-returned'
    stagedAt?: string
    submitted: 'unverified'
    read: 'unverified'
    adopted: 'unverified'
    composerCurrent: 'unverified'
  }
  instance?: { entry: string; target: string; configRoot: string; version?: string; runtimeBindingDigest?: string }
  preparedConfiguration?: { roleId: string; modelProfileId: string }
  configuration?: { roleId: string; roleName: string; modelProfileId: string; roleFingerprint: string; modelFingerprint: string }
  association: { status: 'not-recorded' | 'saved' | 'failed'; id?: string }
  hook?: { status: 'ready' | 'unavailable'; mechanism: 'native-hooks'; observedAt?: string; promptReturnedAt?: string; sessionPersisted: 'unverified' }
  diagnostics: WorkLaunchDiagnostic[]
}

export interface WorkLaunchAuthority { subject: string; serviceBinding: string }
export type WorkLaunchCommand = { expectedAuthority: WorkLaunchAuthority } & (
  | { action: 'work.prepare'; intent: WorkLaunchIntent; context: WorkContext }
  | { action: 'work.start' | 'work.get' | 'work.abandon'; requestId: string }
  | { action: 'work.reconcile'; requestId: string; review?: true }
  | { action: 'work.association'; requestId: string; association: WorkLaunchReceipt['association'] }
)

export interface WorkLaunchInstance {
  owner: SessionOwner
  name: string
  selected?: boolean
  version?: string
  disabledReason?: string
  capability: { status: 'supported' | 'unsupported' | 'unavailable'; reason?: string; nativePreparation?: boolean; analysis?: boolean }
}
export interface WorkLaunchInstances { contractVersion: 1; instances: WorkLaunchInstance[] }
export type WorkLaunchPreview = WorkLaunchAvailablePreview | {available:false;reason:string;cwd?:string;title?:string;state?:'open'|'restorable'}
export interface WorkLaunchAvailablePreview {
  available?: true
  cwd?: string; title?: string; state?: 'open' | 'restorable'
  configuration: { role: string; model: string }; configurationRevision: string
  roleName: string; modelName: string; instanceName: string; instanceRevision: string
}
export type WorkLaunchFacadeCommand = WorkLaunchCommand | { action: 'work.instances' } | { action: 'work.defaults'; owner: SessionOwner }

export type WorkSharedSkillsCapability =
  | { status: 'available'; root: string }
  | { status: 'unavailable'; reason: string }

export interface WorkSkillApplication {
  instanceId: string
  configRoot: string
  directory: string
  installationDigest: string
  sharedRoot: string
}

export interface PrepareWorkSkillRequest {
  action: 'skill.prepare'
  contractVersion: 2
  resourceId: string
  version: string
  sha256: string
  target: { instanceId: string; configRoot: string; agentsRoot: string }
}

export interface PreparedWorkSkill {
  contractVersion: 2
  subject: string
  resourceId: string
  version: string
  packageSha256: string
  application?: WorkSkillApplication
  sharedVerification: {
    status: 'matched' | 'missing' | 'version-mismatch' | 'local-modified' | 'unmanaged-conflict' | 'corrupt'
    syncable: boolean
    message?: string
  }
  name: string
  sourceDirectory: string
  contentSha256: string
  files: Array<{ path: string; sha256: string; executable: boolean }>
}

export interface WorkSkillPin {
  name: string
  directory: string
  contentSha256: string
  required: boolean
  source: 'shared' | 'repository'
  files: Array<{ path: string; sha256: string; executable: boolean }>
  origin: { repositoryId: string; relativePath: string } | { resourceId: string; version: string; packageSha256: string; installationDigest: string }
}
