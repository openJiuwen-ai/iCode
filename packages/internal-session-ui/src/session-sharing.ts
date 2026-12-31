// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isValidSessionSnapshotFormat } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import type { SessionExportMetadata } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
export { isValidSessionSnapshotFormat }

export const SESSION_BLOCK_BYTES = 1024 * 1024
export const SESSION_PAGE_BYTES = 256 * 1024
export const SESSION_PAGE_CHILDREN = 256
export const SESSION_TREE_DEPTH = 16
export interface PersonalSessionScope { kind: 'personal-session'; sessionSpaceId: string }
export interface ProjectSessionScope { kind: 'project-session'; projectId: string }
export const PROJECT_SESSION_OWNER = 'data-platform-server:project'
export const isProjectSessionScope = (scope: SessionStorageScope): scope is ProjectSessionScope => 'kind' in scope && scope.kind === 'project-session'
export const isPersonalSessionScope = (scope: SessionStorageScope): scope is PersonalSessionScope => 'kind' in scope && scope.kind === 'personal-session'
export type SessionStorageScope = PersonalSessionScope | ProjectSessionScope
export interface SessionObjectRef { sha256: string; sizeBytes: number; kind: 'chunk' | 'page' }
export interface SessionManifestPage { schema: 'shared-session.page.v1'; level: number; children: SessionObjectRef[] }
export type SessionSelection = 'entire-session'
export interface SessionSourceIdentity { instanceId: string; nativeSessionId: string; workspaceId: string; adapterId: string }
export interface SessionExportDescriptor {
  mode: 'full-stream'; format: string; checkpoint: string; branchId: string
  selection: SessionSelection; complete: true
  native?: SessionExportMetadata
  content?: { sha256: string; sizeBytes: number }
  source?: { cwd: string; deviceId: string }
}
export interface SharedSnapshotRef {
  provider: 'data-platform-server'; snapshotId: string; bindingId: string; scopeRevision: number
  streamId: string; sourceRevision: number; root: SessionObjectRef; descriptor: SessionExportDescriptor
}
export interface DerivedSessionIdentity { adapterId: string; instanceId: string; nativeSessionId: string }
export interface SessionLineageChild extends DerivedSessionIdentity {
  nodeId: string
  sessionId?: string
  parentSourceRevision?: number
  requestId: string | null
  origin: 'import' | 'stream-register'
  recordedAt: string
}
export interface SessionLineageParent { sessionId?: string; textVersion?: string; snapshotId: string; streamId: string; sourceRevision: number }
export interface SharedSessionContext<S extends SessionStorageScope = SessionStorageScope> { scope: S; bindingId: string; scopeRevision: number }
export type SessionStorageContext = SharedSessionContext<SessionStorageScope>
export type ProjectSessionContext = SharedSessionContext<ProjectSessionScope>
export type PersonalSessionContext = SharedSessionContext<PersonalSessionScope>
export interface ProjectSessionTaskMeta {
  taskTitle?: string
  displayKey?: string
  nodeTitle?: string
  primaryDomain?: string | null
  relatedDomains?: string[]
}
export interface ProjectSessionTaskLinkRef {
  taskUpdatedAt?: string
  referenceId: string
  taskId?: string
  nodeId?: string
  linkId?: string
  label: string
  taskTitle?: string
  displayKey?: string
  nodeTitle?: string
  primaryDomain?: string | null
  relatedDomains?: string[]
  createdBy: string
  createdAt: string
}
export interface ProjectSessionEntry extends SharedBinding<ProjectSessionScope> {
  sessionId: string
  identity: SessionSourceIdentity
  title: string
  syncedAt?: string
  claimedAt?: string
  taskRefs?: ProjectSessionTaskLinkRef[]
  childCount?: number
  hasTextIndex?: boolean
  textVersion?: string
  textSyncedAt?: string
  canContinue?: boolean
  turnCount?: number
  cwd?: string
  latestPreview?: string
  touchedFiles?: string[]
  meaningful?: boolean
  domainKey?: string | null
  relatedDomainKeys?: string[]
  attributionSource?: 'explicit' | 'repo-path' | 'member-domain' | 'project-fallback' | 'task-inherited'
}
export interface ProjectSessionTextTurn {
  turnId: string
  turnNumber: number
  role: 'user' | 'assistant' | 'system'
  content: string
  phase: 'progress' | 'final' | 'unknown'
  progressCount?: number
  progressCursor?: string
  touchedFiles?: string[]
  redacted?: boolean
  createdAt?: string
}
export interface ProjectSessionTextPage {
  sourceRevision: number
  version: string
  turns: ProjectSessionTextTurn[]
  nextCursor?: string
  truncated?: boolean
  nextFromTurn?: number | null
}
export interface ProjectSessionTextUpdate {
  version: string
  baseVersion: string | null
  offset: number
  messages: Array<{
    turnId: string
    turnNumber: number
    role: 'user' | 'assistant'
    phase?: ProjectSessionTextTurn['phase']
    content: string
    createdAt: string
    touchedFiles?: string[]
    redacted?: boolean
  }>
  final: boolean
}
export interface ProjectSessionPage { sessions: ProjectSessionEntry[]; next?: string }
export interface ProjectSessionReference {
  kind: 'derived' | 'task-link'
  sessionId?: string
  title?: string
  contributorId?: string
  label?: string
  taskId?: string
  nodeId?: string
  linkId?: string
  createdAt?: string
  references: ProjectSessionReference[]
}
export interface ProjectSessionReferences { sessionId: string; title?: string; references: ProjectSessionReference[]; revocable: boolean }
export interface SharedPublication<S extends SessionStorageScope = SessionStorageScope> extends SharedSessionContext<S> {
  publicationId: string; streamId: string; sourceRevision: number; root: SessionObjectRef
  state: 'pending' | 'ready'; snapshotRef?: SharedSnapshotRef
}
export interface SharedBinding<S extends SessionStorageScope = SessionStorageScope> extends SharedSessionContext<S> {
  streamId: string; ownerId: string; selection: SessionSelection
  latestReadySnapshotRef?: SharedSnapshotRef; pendingPublication?: SharedPublication<S>
}
export interface SharedSessionReceipt { operationId: string; state: 'committed'; result: unknown }
type Mutation<S extends SessionStorageScope> = SharedSessionContext<S> & { operationId: string }
export type SharedSessionCommand<S extends SessionStorageScope = SessionStorageScope> =
  | (Mutation<S> & { action: 'shared-session.source.register'; streamId: string; title?: string; identity: SessionSourceIdentity; continuedFrom?: SharedSnapshotRef })
  | (Mutation<S> & { action: 'shared-session.bind'; streamId: string; selection: SessionSelection; expectedScopeRevision: number })
  | (Mutation<S> & { action: 'shared-session.snapshot.prepare'; streamId: string; sourceRevision: number; root: SessionObjectRef; descriptor: SessionExportDescriptor })
  | (SharedSessionContext<S> & { action: 'shared-session.object.prepare'; publicationId: string; object: SessionObjectRef })
  | (SharedSessionContext<S> & { action: 'shared-session.object.verify'; publicationId: string; object: SessionObjectRef })
  | (Mutation<S> & { action: 'shared-session.snapshot.finalize'; publicationId: string })
  | (SharedSessionContext<S> & { action: 'shared-session.snapshot.status'; publicationId: string })
  | (SharedSessionContext<S> & { action: 'shared-session.binding.get' })
  | (SharedSessionContext<S> & { action: 'shared-session.snapshot.get'; snapshotId: string })
  | (SharedSessionContext<S> & { action: 'shared-session.manifest.page.get'; snapshotId: string; path: string[] })
  | (SharedSessionContext<S> & { action: 'shared-session.operation.get'; operationId: string })
  | (Mutation<S> & { action: 'shared-session.derivation.record'; child: DerivedSessionIdentity; requestId: string } & (
    | { parentSnapshotId: string; parentTextVersion?: never }
    | { parentTextVersion: string; parentSnapshotId?: never }
  ))
  | (SharedSessionContext<S> & { action: 'shared-session.lineage.children.get'; snapshotId: string; after?: string; limit?: number })
  | (SharedSessionContext<S> & { action: 'shared-session.lineage.origin.get'; child: DerivedSessionIdentity })
export interface SharedContentReference<S extends SessionStorageScope = SessionStorageScope> extends SharedSessionContext<S> { snapshotId: string; path: string[] }
export const SHARED_SESSION_READ_ACTIONS = ['shared-session.binding.get', 'shared-session.snapshot.get', 'shared-session.manifest.page.get', 'shared-session.snapshot.status', 'shared-session.operation.get'] as const
export const SHARED_SESSION_WRITE_ACTIONS = ['shared-session.source.register', 'shared-session.bind', 'shared-session.snapshot.prepare', 'shared-session.object.prepare', 'shared-session.object.verify', 'shared-session.snapshot.finalize'] as const
export const SHARED_SESSION_LINEAGE_ACTIONS = ['shared-session.derivation.record', 'shared-session.lineage.children.get', 'shared-session.lineage.origin.get'] as const
export const PROJECT_SESSION_READ_ACTIONS = ['shared-session.binding.get', 'shared-session.snapshot.get', 'shared-session.manifest.page.get', 'shared-session.content.resolve', 'shared-session.lineage.children.get', 'shared-session.lineage.origin.get'] as const
export const PROJECT_SESSION_POINTER_WRITE_ACTIONS = ['shared-session.derivation.record'] as const
export const PROJECT_SESSION_ACTIONS = [
  'project-session.list',
  'project-session.query',
  'project-session.get',
  'project-session.text.read',
  'project-session.domain.set',
  'project-session.domain.stats',
  'project-session.versions.list',
  'project-session.children.get',
  'project-session.claim',
  'project-session.revoke',
  'project-session.references.get',
  'project-session.references.for-task',
  'project-session.reference.add',
  'project-session.reference.remove',
  'project-session.reference.update-task-meta',
  'project-session.pending-task-link.register',
  'project-session.task-links.batch',
] as const
export const PERSONAL_SESSION_ACTIONS = [
  'personal-session.get',
  'personal-session.text.read',
] as const
export const SHARED_SESSION_ACTIONS = [...PROJECT_SESSION_ACTIONS, ...PERSONAL_SESSION_ACTIONS, ...SHARED_SESSION_READ_ACTIONS, ...SHARED_SESSION_WRITE_ACTIONS, ...SHARED_SESSION_LINEAGE_ACTIONS, 'shared-session.index.upsert', 'shared-session.content.resolve', 'shared-session.content.upload.resolve'] as const
export type SharedSessionErrorCode = 'invalid-input' | 'permission-denied' | 'not-found' | 'revision-conflict' | 'operation-conflict' | 'unsupported-capability' | 'content-missing' | 'digest-mismatch' | 'publication-pending' | 'capacity-exceeded'
export class SharedSessionError extends Error {
  readonly code: SharedSessionErrorCode
  readonly status: number
  constructor(code: SharedSessionErrorCode, message: string, status: number = 409) {
    super(`${code}: ${message}`)
    this.name = 'SharedSessionError'
    this.code = code
    this.status = status
  }
}

const sessionCliCodes = {
  'invalid-input': 'invalid-input',
  'permission-denied': 'permission-denied',
  'not-found': 'not-found',
  'content-missing': 'not-found',
  'revision-conflict': 'revision-conflict',
  'operation-conflict': 'revision-conflict',
  'digest-mismatch': 'revision-conflict',
  'unsupported-capability': 'unsupported',
  'publication-pending': 'unsupported',
  'capacity-exceeded': 'unsupported',
} as const satisfies Record<SharedSessionErrorCode, string>

export function sharedSessionCliError(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'SharedSessionError') return
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && Object.hasOwn(sessionCliCodes, code)) {
    return { status: 'rejected' as const, error: { code: sessionCliCodes[code as SharedSessionErrorCode], message: error.message } }
  }
}

export interface SessionSourceSnapshot {
  streamId: string
  sourceRevision: number
  root: SessionObjectRef
  descriptor: SessionExportDescriptor
}

export interface MaterializedSessionSnapshot {
  state: 'ready'
  requestId: string
  snapshot: { path: string; metadata: SessionExportMetadata }
  source: { snapshotId: string; streamId: string; contributorId: string; deviceId: string; cwd: string }
  snapshotRef: SharedSnapshotRef
}
export interface SessionMaterializeRequest {
  action: 'shared-session.materialize'
  expectedIdentity?: { contractVersion: 1; subject: string; serviceBindingId: string }
  requestId: string
  snapshotRef: SharedSnapshotRef
  context: SessionStorageContext
}
export type SessionMaterializeResult = MaterializedSessionSnapshot | { state: 'preparing'; requestId: string; bytes: number; chunks: number }

export interface SessionSnapshotLocator extends SessionSourceSnapshot { context: SessionStorageContext }

export function forkMode(input: { mode?: unknown; textVersion?: unknown; snapshotId?: unknown }): 'qa' | 'native' {
  const valid = (id: unknown) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)
  if (input.mode === 'qa' && input.snapshotId === undefined && (input.textVersion === undefined || valid(input.textVersion))) return 'qa'
  if ((input.mode === 'native' || input.mode === undefined) && valid(input.snapshotId) && input.textVersion === undefined) return 'native'
  throw Object.assign(new Error('Choose qa with an optional textVersion or native with a fixed snapshotId'), { status: 400 })
}

export function historyExcerpt(sessionId: string, version: string, page: ProjectSessionTextPage) {
  if (!version || page.version !== version || !page.turns?.length || !Number.isSafeInteger(page.sourceRevision)) throw new Error('Fixed conversation is unavailable')
  const recentMessages = page.turns.map(({ role, phase, content, turnNumber }) => {
    if ((role !== 'user' && role !== 'assistant') || phase === 'progress' || typeof content !== 'string') throw new Error('Invalid conversation excerpt')
    return { role, phase, text: content, turnNumber }
  })
  return { sessionId, textVersion: version, sourceRevision: page.sourceRevision, recentMessages, truncated: !!(page.truncated || page.nextCursor) }
}

export interface ProjectSessionForkInput {
  action: 'project-session.fork.prepare'
  projectId: string
  sessionId: string
  snapshotId?: string
  mode?: 'qa' | 'native'
  textVersion?: string
  requestId: string
  owner: SessionOwner
  directory: { bindingId: string; expectedRevision: number }
  configuration: { role: string; model: string }
}
export type ProjectSessionForkMode = 'native-import' | 'context-package'

export interface ProjectSessionForkReceipt {
  requestId: string
  projectId: string
  sourceSnapshot?: SharedSnapshotRef
  sourceText?: { sessionId: string; version: string }
  directory: ProjectSessionForkInput['directory']
  owner: SessionOwner
  configuration: ProjectSessionForkInput['configuration']
  forkMode?: ProjectSessionForkMode
  cliCommand?: string
  stage: 'materializing' | SessionImportReceipt['stage']
  historyLoaded: boolean
  diagnostic?: string
  handoff?: { message: string; instructions?: string }
  native?: SessionImportReceipt['native']
  nativeImport?: SessionImportReceipt
  projectSessionId?: string
  context?: ProjectSessionContext
  derivation?: unknown
}

export interface PersonalSessionEntry {
  sessionId: string
  streamId: string
  bindingId?: string
  scope?: PersonalSessionScope
  scopeRevision?: number
  title: string
  adapterId: string
  instanceId: string
  nativeSessionId: string
  ownerId: string
  identity: SessionSourceIdentity
  latestReadySnapshotRef?: SharedSnapshotRef
  syncedAt?: string
  hasTextIndex: boolean
  textVersion?: string
  textSyncedAt?: string
  sourceRevision: number
  cwd?: string
  turnCount?: number
  meaningful?: boolean
}

export interface PersonalSessionDirectorySuggestion {
  path: string
  source: 'original' | 'repository'
}

export interface PersonalSessionInspectResult {
  sessionId: string
  title: string
  localResume: {
    available: boolean
    owner?: SessionOwner
    instanceName?: string
    cwd?: string
    reason?: string
  }
  cloud: {
    available: boolean
    snapshot?: SharedSnapshotRef
    hasTextIndex: boolean
    textVersion?: string
    textSyncedAt?: string
    nativeFormat?: string
    sourceCwd?: string
    syncedAt?: string
  }
  instances: Array<{
    owner: SessionOwner
    name: string
    selected?: boolean
    disabledReason?: string
    configuration?: { role: string; model: string; roleLabel?: string; modelLabel?: string }
    nativeFormats?: string[]
  }>
  directories: PersonalSessionDirectorySuggestion[]
}

export type PersonalSessionLocation = 'local' | 'cloud'

export interface PersonalSessionPresenceResult {
  derivedAt?: Record<string, string>
  locations: Record<string, PersonalSessionLocation>
  localCount: number
}

export interface PersonalSessionResumeResult {
  status: string
  message?: string
  instructions?: string
  sessionId: string
  cwd: string
}

export interface PersonalSessionForkInput {
  action: 'personal-session.fork.prepare'
  sessionId: string
  snapshotId?: string
  mode?: 'qa' | 'native'
  textVersion?: string
  requestId: string
  owner: SessionOwner
  directoryPath: string
  configuration: { role: string; model: string }
}

export interface PersonalSessionForkReceipt {
  requestId: string
  sessionId: string
  sourceSnapshot?: SharedSnapshotRef
  sourceText?: { sessionId: string; version: string }
  directory: { kind: 'local'; bindingId: string; expectedRevision: number; root: string }
  owner: SessionOwner
  configuration: PersonalSessionForkInput['configuration']
  forkMode?: ProjectSessionForkMode
  cliCommand?: string
  stage: 'materializing' | SessionImportReceipt['stage']
  historyLoaded: boolean
  diagnostic?: string
  handoff?: { message: string; instructions?: string }
  native?: SessionImportReceipt['native']
  nativeImport?: SessionImportReceipt
  derivation?: unknown
}
