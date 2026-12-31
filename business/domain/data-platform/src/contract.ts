// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DownloadAccess, UploadAccess } from '@icode-teams/plugin-sdk/host/object-storage'

export type DesignStatus = '已具备' | '已具备但能力有限' | '待建' | '待确认' | '已决定'

export type Availability = 'available' | 'unavailable' | 'unconfigured' | 'not-implemented'

export type DependencyCategory = 'framework' | 'plugin' | 'local-source' | 'service' | 'build'

export interface DependencyEntry {
  id: string
  name: string
  category: DependencyCategory
  provider: string
  contract: string
  missingBehavior: string
  required: boolean
  designStatus: DesignStatus
  availability: Availability
  detail?: string
}

export type UnitKind = 'session' | 'snapshot' | 'event_batch' | 'session-archive' | 'session-rollback' | 'workspace_state' | 'agent_config' | 'side_question'

export type UnitState = 'prepared' | 'sending' | 'acknowledged' | 'failed' | 'conflict' | 'dropped'

export type UnitChannel = 'session' | 'evidence'

export interface UnitRow {
  unitId: string
  kind: UnitKind
  channel?: UnitChannel
  state: UnitState
  idempotencyKey: string
  sequence: number
  sessionId?: string
  payloadBytes: number
  payloadSha256: string
  blobRefs: string[]
  attempts: number
  createdAt: string
  lastError?: string
  nextAttemptAt?: string
  droppedReason?: string
}

export interface QueueCounts {
  prepared: number
  sending: number
  acknowledged: number
  failed: number
  conflict: number
  dropped: number
  pendingBytes: number
}

export interface WorkBinding {
  hubOriginDigest?: string
  organizationRef?: string
  projectRef?: string
  requirementRef?: string
  clientVersion: string
  components: Array<{ componentId: string; version: string }>
}

export interface ConsentState {
  enabled: boolean
  decidedAt?: string
  noticeAcknowledgedAt?: string
  bindingState: 'bound' | 'unbound'
  binding?: WorkBinding
}

export type CollectionState = 'unconfigured' | 'ready'
export type AuthState = 'ready' | 'required' | 'plugin-missing' | 'not-configured'
export type ServerState = 'ready' | 'unavailable' | 'plugin-missing'
export type StorageState = 'ok' | 'corrupt'
export type LockState = 'held' | 'deferred' | 'unsupported'

export interface CollectionConfig {
  sessionsRoot?: string
  icodeConfigRoot?: string
  codexSessionsRoot?: string
  codexConfigRoot?: string
  autoCollectSince?: string
}

export type HookState = 'installed' | 'missing' | 'drifted' | 'disabled' | 'unconfigured' | 'unwritable' | 'unsupported'

export interface HookStatus {
  icode: {
    state: HookState
    detail?: string
    file?: string
    entries?: number
    expected?: number
    backup?: string
  }
}

export type HookEntryState = 'installed' | 'missing' | 'drifted' | 'conflict' | 'disabled' | 'unregistered' | 'stale'

export type HookBindingReasonCode = 'repository-undeclared' | 'repository-vanished' | 'binding-changed' | 'provider-unavailable'

export type HookBindingState = 'healthy' | 'undeclared' | 'vanished' | 'unsupported' | 'unknown'

export type HookClearCredential =
  | { via: 'remove'; target: Record<string, unknown>; expectedRevision: string }
  | { via: 'discard'; repo: string; kind: string }
  | { via: 'discard'; configRoot: string }

export interface HookEntryReport {
  registrationId: string
  label: string
  tool: string
  state: HookEntryState
  target?: string
  repository?: string
  enabled?: boolean
  detail?: string
  reasonCode?: HookBindingReasonCode
  repair?: { target: Record<string, unknown>; expectedRevision: string }
  clear?: HookClearCredential
}

export interface HookRepositoryReport {
  root: string
  declared: boolean
  binding?: { state: HookBindingState; reason?: string }
}

export interface HookDeliveryConflict {
  registrationId: string
  nativeId: string
  reason: 'unowned' | 'duplicate' | 'foreign' | 'drifted'
  fields: string[]
}

export interface HookInspection {
  conflict?: { source: string; entries: HookDeliveryConflict[]; repairRevision?: string }
  state: 'healthy' | 'attention' | 'disabled' | 'unavailable'
  detail?: string
  icodeBound?: boolean
  entries: HookEntryReport[]
  repositories: HookRepositoryReport[]
}

export interface HookExecutionRow {
  sessionId?: string
  source?: string
  id: string
  registrationId: string
  event: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled'
  startedAt: string
  endedAt?: string
  detail?: string
}

export interface HookExecutionsResult {
  executions: HookExecutionRow[]
  total: number
}

export interface RepositoryAddResult {
  repository: string
  repositories: string[]
  hooks: HookInspection
}

export interface RepositoryRemoveResult {
  repository: string
  repositories: string[]
  removed: number
  hooks: HookInspection
}

export interface HookRepairResult {
  repaired: boolean
  hooks: HookInspection
}

export interface HookDiscardResult {
  discarded: string[]
  retired: string[]
  hooks: HookInspection
}

export type JournalState =
  | { state: 'unsupported'; reason: string }
  | { state: 'counted'; inbox: number; claimed: number; failed: number; overflow: number; unsupportedKinds: number }

export interface CursorStatus {
  sessions: number
  lastSequence: number
  gaps: number
  unparsed: number
  resets: number
}

export interface StatusProjection {
  inventoryVersion?: string
  componentId: string
  version: string
  capture: CollectionState
  collection: CollectionConfig & {
    observedSessions: number
    observedRepositories: number
    captureFailures: number
  }
  auth: AuthState
  server: ServerState
  remoteEndpoint?: string
  drain: 'trigger-only' | 'scheduled'
  storage: StorageState
  corruption?: string
  lock: LockState
  consent: ConsentState
  queue: QueueCounts
  channels?: Record<UnitChannel, QueueCounts>
  tasks?: TaskQueueStatus
  overflow: number
  journal: JournalState
  hooks: HookStatus
  cursor: CursorStatus
  workspace: WorkspaceCaptureStatus
  sync: SyncStatus
  lastSuccessAt?: string
  lastError?: string
  backoff?: { until: string; reason: string; attempt: number }
  dependencies: DependencyEntry[]
}

export interface WorkspaceCaptureStatus {
  captured: number
  omitted: number
  failures: number
  lastCapturedAt?: string
}

export interface SessionRow {
  sessionId: string
  title?: string
  turns: number
  messages: number
  totalTokens: number
  contentHash?: string
  capturedAt: string
  capture: 'ok' | 'failed'
  failure?: string
  bodyState?: BodyState
  bodyCheckedAt?: string
}

export interface EventRow {
  sessionId: string
  sequence: number
  eventType: string
  turnId?: string
  toolName?: string
  durationMs?: number
  at: string
  coverage: 'event' | 'gap'
}

export interface StatsRow {
  bucket: string
  sessions: number
  turns: number
  events: number
  gaps: number
  unparsed: number
}

export interface SessionPage {
  items: SessionRow[]
  nextCursor?: string
}

export type LocalSyncState = 'unreported' | 'in-sync' | 'out-of-sync' | 'unknown'

export interface SessionSource {
  key: string
  storageKey: string
  agentTool: string
  name: string
  canSync: boolean
}

export interface ManagedSessionRow {
  sourceWatermark?: string
  nativePendingSince?: number
  uploadTask?: { state: TaskState | 'waiting'; reason?: string }
  sessionId: string
  directory?: string
  startedAt?: string
  startedAtSource?: 'message' | 'meta' | 'file'
  updatedAt: string
  updatedAtSource: 'meta' | 'file' | 'adapter'
  fileModifiedAt?: string
  turns?: number
  messages?: number
  totalTokens?: number
  sizeBytes?: number
  contentHash?: string
  modelId?: string
  sourceFormat?: string
  parentSessionId?: string
  conflict?: boolean
  excerpt: string
  excerptSource: 'title' | 'first-user-message' | 'none'
  contentSummary?: string
  workingDirectory?: string
  textSync?: LocalSyncState
  textSyncDetail?: string
  textObservedAt?: string
  sync: LocalSyncState
  syncDetail?: string
  remoteObservedAt?: string
}

export interface LocalSessionRow extends ManagedSessionRow {
  directory: string
  startedAt: string
  startedAtSource: 'message' | 'meta' | 'file'
  updatedAtSource: 'meta' | 'file'
  fileModifiedAt: string
  turns: number
  messages: number
  totalTokens: number
  sizeBytes: number
  contentHash: string
}

export interface OpenFolderResult {
  sessionId: string
  directory: string
}

export interface LocalSessionCursor {
  updatedMs: number
  directory: string
}

export interface LocalSessionsResult {
  source?: SessionSource
  nextCursor?: string
  sessionsRoot?: string
  rootSource?: 'configured' | 'detected' | 'explicit'
  rootError?: string
  probed: string[]
  sessions: ManagedSessionRow[]
  failures: { directory: string; reason: string }[]
  complete: boolean
  cursor?: LocalSessionCursor
  progress: { delivered: number; total: number }
  scannedAt: string
  cached?: boolean
  verification: { state: 'ready' } | { state: 'unavailable'; reason: string }
}

export interface SessionSyncRow {
  sourceConflict?: boolean
  agentTool?: string
  title?: string
  createdAt?: string
  modelId?: string
  sourceFormat?: string
  parentSessionId?: string
  sessionId: string
  exists: boolean
  synchronized: boolean
  contentHash?: string
  observedAt?: string
  turns?: number
  messages?: number
  totalTokens?: number
}

export interface SessionVerifyResult {
  items: SessionSyncRow[]
}

export interface LocalSyncResult {
  outcome: 'uploaded' | 'partial' | 'blocked' | 'nothing-pending' | 'unavailable'
  attempted: string[]
  queued?: string[]
  synced: string[]
  missing: string[]
  failed: { sessionId: string; reason: string }[]
  remaining: number
  pendingUnits: number
  lastError?: string
  blockedBy?: string
}

export interface SyncTriggerResult {
  outcome: 'synced' | 'running' | 'blocked' | 'partial' | 'drained'
  pendingUnits?: number
  nativeVerification?: NativeVerification
  uploaded: number
  pending: number
  running: boolean
  lastSyncedAt?: string
  lastError?: string
  blockedBy?: string
}

export interface SyncStatus {
  running: boolean
  lastTriggerAt?: string
  lastTriggerSource?: 'hook' | 'ui' | 'manual'
  lastSyncedAt?: string
  pendingSessions: number
  pendingTasks?: number
  lastCompleteUploadAt?: string
}

export interface EventPage {
  items: EventRow[]
  nextCursor?: string
  truncated: boolean
}

export interface StatsPage {
  items: StatsRow[]
  from: string
  to: string
}

export interface EnqueueRequest {
  kind: UnitKind
  idempotencyKey: string
  sessionId?: string
  payload: string
  channel?: UnitChannel
  blobs?: Array<{ sha256: string; bytes: Uint8Array }>
  fileBlobs?: Array<{ sha256: string; path: string; sizeBytes: number }>
  createdAt: string
}

export type CaptureOutcome =
  | { outcome: 'captured'; units: EnqueueRequest[]; sessions: number; repositories: number }
  | { outcome: 'unconfigured'; reason: string }
  | { outcome: 'unavailable'; reason: string; dependency: string }

export interface UploadOutcome {
  outcome: 'uploaded' | 'partial' | 'nothing-pending' | 'blocked' | 'unavailable'
  acknowledged: string[]
  retry: { unitId: string; reason: string }[]
  terminal: { unitId: string; state: 'failed' | 'conflict'; reason: string }[]
  pending: number
  lastError?: string
  blockedBy?: string
}

export interface FlushResult {
  outcome: 'running' | 'uploaded' | 'partial' | 'nothing-pending' | 'blocked' | 'unavailable'
  uploaded: number
  pending: number
  budgetMs: number
  lastError?: string
  blockedBy?: string
}

export interface QueuePage {
  items: UnitRow[]
  counts: QueueCounts
  limit: number
  lock: LockState
}

export interface QueueMutationResult {
  changed: number
  counts: QueueCounts
  missing: string[]
}

export type TaskCategory = 'session' | 'other' | 'workspace'
export type TaskState = 'queued' | 'running' | 'blocked' | 'failed'
export type TaskRejectionCode = 'queue_full' | 'storage_full' | 'queue_unavailable' | 'queue_invalid'
export type TaskDiscardReason = 'max_retries_exceeded' | 'non_retriable_failure'

export interface TaskCheckpointView {
  stage: string
  cursor: string
}

export interface TaskBudgetView {
  currentMs: number
  stepMs: number
  retries: number
  maxRetries: number
}

export interface TaskStatsView {
  executedMs: number
  interruptions: number
  retries: number
}

export interface TaskView {
  source?: string
  retryTimes?: string[]
  id: string
  category: TaskCategory
  subject: string
  state: TaskState | 'waiting' | 'completed'
  stage: string
  cursor: string
  budget: TaskBudgetView
  stats: TaskStatsView
  createdAt: string
  updatedAt: string
  lastFailure?: string
  blockedBy?: string
  blockedSince?: string
  targetSha?: string
  discardReason?: TaskDiscardReason
}

export interface TaskQueueStatus {
  categories: Record<TaskCategory, { queued: number; running: number; blocked: number; failed: number; limit: number; waiting?: number }>
  rejections: { date: string; byCode: Record<TaskRejectionCode, number>; total: number }
  discards: { byReason: Record<TaskDiscardReason, number>; total: number }
  repoUnknown?: number
  rejectedThisSession?: number
  discardedThisSession?: number
  staleAdmissionsThisSession?: number
}

export interface TasksPage {
  items: TaskView[]
  limit: number
  status: TaskQueueStatus
}

export interface TaskMutationResult {
  changed: number
  status: TaskQueueStatus
  missing: string[]
}

export interface ConsentHooks {
  outcome: 'registered' | 'removed' | 'failed'
  status?: HookStatus
  error?: string
}

export interface ConsentResult {
  consent: ConsentState
  hooks: ConsentHooks
}

export interface CollectionResult {
  hooks?: ConsentHooks
  collection: CollectionConfig
  repositories: string[]
}

export interface HooksResult {
  hooks: HookStatus
}

export interface DiagnosticsResult {
  componentId: string
  version: string
  dataDir: string
  dependencies: DependencyEntry[]
  queue: QueueCounts
  storage: StorageState
  lock: LockState
  journal: JournalState
  hooks: HookStatus
  cursor: CursorStatus
  workspace: WorkspaceCaptureStatus
  collection: CollectionConfig & { observedSessions: number; observedRepositories: number; captureFailures: number }
  corruption?: string
  evidence: { lastSuccessAt?: string; lastError?: string; dropped: number; failed: number; conflict: number }
}

export const SESSION_ARCHIVE_SCHEMA = 'session-archive/1.0'
export const SESSION_ROLLBACK_SCHEMA = 'session-rollback/1.0'
export const CODE_CHANGE_SCHEMA = 'code-change/1.0'
export const SESSION_SUPERSEDED_SCHEMA = 'session-superseded/1.0'

export interface SessionArchiveBlobRef {
  source?: import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator
  ref?: import('@icode-teams/internal-session-ui/session-sharing').SharedSnapshotRef
  sha256: string
  size: number
}

export interface SessionArchiveCodeChangeRef extends SessionArchiveBlobRef {
  fileCount: number
}

export interface SessionArchivePayload {
  schema: typeof SESSION_ARCHIVE_SCHEMA
  sessionId: string
  generation: number
  branchId: string
  turn: number
  snapshot: SessionArchiveBlobRef
  codeChange: SessionArchiveCodeChangeRef
  capturedAt: string
}

export interface SessionRollbackPayload {
  schema: typeof SESSION_ROLLBACK_SCHEMA
  rollbackId: string
  sessionId: string
  occurredAt: string
  fromTurn: number
  toTurn: number
  oldBranchId?: string
  newBranchId?: string
  supersededFromSequence?: number
  supersededToSequence?: number
  superseded: SessionArchiveBlobRef
  codeChange: SessionArchiveCodeChangeRef
}

export interface SessionArchiveManifestFinal {
  sessionSnapshot: SessionArchiveBlobRef
  codeChange: SessionArchiveCodeChangeRef
  capturedAt: string
}

export interface SessionArchiveManifestRollback {
  rollbackId: string
  occurredAt: string
  fromTurn: number
  toTurn: number
  oldBranchId?: string
  newBranchId?: string
  supersededFromSequence?: number
  supersededToSequence?: number
  superseded: SessionArchiveBlobRef
  codeChange: SessionArchiveCodeChangeRef
}

export interface SessionArchiveManifest {
  schema: typeof SESSION_ARCHIVE_SCHEMA
  tenant: string
  sessionId: string
  generation: number
  branchId: string
  turn: number
  updatedAt: string
  final?: SessionArchiveManifestFinal
  rollbacks: SessionArchiveManifestRollback[]
}

export interface SessionArchivePutResult {
  outcome: 'stored' | 'duplicate'
  sessionId: string
  generation: number
  archivedAt: string
}

export interface SessionRollbackPutResult {
  outcome: 'stored' | 'duplicate'
  sessionId: string
  rollbackId: string
  rollbacks: number
}

export type SessionArchiveGetResult = SessionArchiveManifest


export interface DataPlatformObjectRef {
  sha256: string
  sizeBytes: number
}

export interface ObjectBeginItem extends DataPlatformObjectRef {
  channel?: string
}

export type ObjectBeginItemResult =
  | { sha256: string; status: 'stored' }
  | { sha256: string; status: 'ticket'; uploadId: string; ticket: UploadAccess; expiresAt: string }

export interface ObjectBeginResult {
  items: ObjectBeginItemResult[]
}

export interface ObjectVerifyItem {
  uploadId: string
  sha256: string
  etag?: string
}

export type ObjectVerifyItemResult =
  | { sha256: string; status: 'verified'; sizeBytes: number; changeTag: string }
  | { sha256: string; status: 'missing' }
  | { sha256: string; status: 'mismatch'; expectedSize: number; actualSize?: number; expectedEtag?: string; actualEtag?: string }
  | { sha256: string; status: 'unknown' }

export interface ObjectVerifyResult {
  items: ObjectVerifyItemResult[]
}

export interface ObjectAbortResult {
  items: Array<{ uploadId: string; status: 'aborted' | 'unknown' }>
}

export type BodyObjectRole = 'snapshot' | 'eventPayload' | 'codeChange' | 'superseded' | 'workspaceState'

export type BodyObjectState = 'consistent' | 'missing' | 'mismatch' | 'registry-divergent'

export interface BodyObjectReport {
  partial?: boolean
  role: BodyObjectRole
  sha256: string
  sizeBytes: number
  etag: string | null
  state: BodyObjectState
  detail?: string
}

export type BodyState = 'consistent' | 'missing' | 'degraded' | 'divergent'

export interface BodyStatusResult {
  bodyState: BodyState
  partial?: boolean
  checked: number
  total: number
  objects: BodyObjectReport[]
}

export interface BodyAuditSessionReport {
  sessionId: string
  bodyState: BodyState
  partial?: boolean
  checked: number
  total: number
  bodyCheckedAt: string
}

export interface BodyAuditResult {
  items: BodyAuditSessionReport[]
}

export type BodyDownloadResult = {
  ticket: DownloadAccess
  expiresAt: string
} | { kind: 'session-snapshot'; snapshotRef: import('@icode-teams/internal-session-ui/session-sharing').SharedSnapshotRef }

export type DataPlatformObjectCommand =
  | { action: 'object.begin'; objects: ObjectBeginItem[] }
  | { action: 'object.verify'; items: ObjectVerifyItem[] }
  | { action: 'object.abort'; uploadIds: string[] }
  | { action: 'body.status'; sessionId: string; maxObjects?: number }
  | { action: 'body.audit'; limit?: number }
  | { action: 'body.download'; sessionId: string; role?: BodyObjectRole; sha256?: string; repositoryIdentity?: string }

export const MAX_OBJECT_BYTES = 256 * 1024 * 1024
export const TICKET_TTL_SECONDS = 300
export const PENDING_TTL_SECONDS = 600
export const OBJECT_BATCH_LIMIT = 8
export const BODY_STATUS_DEFAULT_OBJECTS = 32
export const MAX_PENDING_OBJECTS_PER_USER = 64

export type DataPlatformArchiveCommand =
  | ({ action: 'session.archive.put' } & SessionArchivePayload)
  | ({ action: 'session.rollback.put' } & SessionRollbackPayload)
  | { action: 'session.archive.get'; sessionId: string }


export interface WorkspaceStateRow {
  sessionId: string
  repositoryIdentity: string
  headSha?: string
  headTreeSha?: string
  branch?: string
  detached: boolean
  remoteKind: string
  stagedEntries: number
  worktreeEntries: number
  untrackedEntries: number
  omittedCount: number
  complete: boolean
  sessionStartedAt?: string
  capturedAt?: string
  captureDurationMs?: number
  ignored?: { count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> }
  body: { sha256: string; sizeBytes: number; etag: string | null; state: string }
}

export interface WorkspaceStatesPage {
  items: WorkspaceStateRow[]
  sessionId: string
}

export const LOCAL_SESSIONS_VERIFY_PENDING_REASON = 'local-verify-pending' as const
export const LOCAL_SESSIONS_CACHE_EMPTY_REASON = 'local-inventory-cache-empty' as const

export interface NativeVerification {
  checkedAt: string
  synchronized: number
  unreported: number
  changed: number
  unknown: number
}

export interface LocalInventorySyncResult {
  nativeVerification?: NativeVerification
  syncedAt: string
  sources: number
  sessions: number
  queued: number
  failures: Array<{ source: string; reason: string }>
  verification: { state: 'ready' } | { state: 'unavailable'; reason: string }
}

export type DataPlatformCommand =
  | { action: 'status'; refresh?: boolean }
  | { action: 'flush'; budgetMs?: number }
  | { action: 'queue.list'; state?: UnitState; limit?: number }
  | { action: 'queue.retry'; unitIds?: string[] }
  | { action: 'queue.discard'; unitIds: string[]; reason: string }
  | { action: 'consent.set'; enabled: boolean }
  | { action: 'consent.acknowledgeNotice' }
  | { action: 'collection.configure'; sessionsRoot?: string | null; icodeConfigRoot?: string | null; codexSessionsRoot?: string | null; codexConfigRoot?: string | null; repositoryPath?: string | null }
  | { action: 'hooks.install'; confirmedRevision?: string }
  | { action: 'hooks.remove' }
  | { action: 'hooks.inspect'; refresh?: boolean }
  | { action: 'hooks.repair'; registrationId: string; target: Record<string, unknown>; expectedRevision: string }
  | { action: 'hooks.forget'; registrationId: string; target: Record<string, unknown>; expectedRevision: string }
  | { action: 'hooks.discard'; repo: string; kind: string }
  | { action: 'hooks.discard'; configRoot: string }
  | { action: 'hooks.repository.add'; path: string }
  | { action: 'hooks.repository.remove'; path: string }
  | { action: 'hooks.executions' }
  | { action: 'report.sessions'; pageCursor?: string; limit?: number }
  | { action: 'report.events'; sessionId: string; pageCursor?: string; limit?: number; eventType?: string }
  | { action: 'report.bodyStatus'; sessionId: string }
  | { action: 'report.stats'; from: string; to: string }
  | { action: 'collection.detect'; root?: string }
  | { action: 'local.sources'; cached?: boolean }
  | { action: 'local.inventory.sync' }
  | { action: 'local.sessions'; sourceKey?: string; cursor?: string; inspectId?: string; root?: string; limit?: number; after?: LocalSessionCursor; refresh?: boolean; verify?: boolean; cached?: boolean }
  | { action: 'local.sync'; layer?: 'native' | 'text'; sourceKey?: string; sessionIds?: string[]; root?: string; budgetMs?: number; background?: boolean; source?: 'manual' | 'auto' }
  | { action: 'local.openFolder'; sessionId: string; root?: string }
  | { action: 'sync.trigger'; sessionId?: string; source?: 'hook' | 'ui' | 'manual' }
  | { action: 'tasks.list'; category?: TaskCategory; limit?: number; includeWaiting?: boolean; sessionView?: 'ongoing' | 'recent' }
  | { action: 'tasks.retry'; category?: TaskCategory; subject?: string }
  | { action: 'diagnostics' }

export const UNIT_STATES: readonly UnitState[] = ['prepared', 'sending', 'acknowledged', 'failed', 'conflict', 'dropped']

export const MAX_PAGE_LIMIT = 200
export const MAX_FLUSH_BUDGET_MS = 20_000
export const SYNC_BUDGET_MS = 5_000
export const STARTUP_HOOKS_ENSURE_DELAY_MS = 30_000
export const MAX_PATH_LENGTH = 1024
export const MAX_LOCAL_SESSIONS = 200
export const MAX_LOCAL_SYNC_BATCH = 10
export const MAX_UNIT_ATTEMPTS = 12
export const MAX_EVIDENCE_UNIT_ATTEMPTS = 6
export const BACKOFF_BASE_MS = 2_000
export const BACKOFF_CAP_MS = 300_000
export const EVIDENCE_BACKOFF_BASE_MS = 30_000
export const EVIDENCE_BACKOFF_CAP_MS = 900_000


export const MAX_HOOK_REPOSITORIES = 50
export const WORKSPACE_FILE_MAX_BYTES = 4 * 1024 * 1024
export const WORKSPACE_TOTAL_MAX_BYTES = 32 * 1024 * 1024
export const WORKSPACE_ENTRY_MAX = 10_000
export const WORKSPACE_ORIGIN_MAX_SESSIONS = 128
export const WORKSPACE_ORIGIN_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const WORKSPACE_IGNORED_MAX = 200
export const WORKSPACE_IGNORED_MAX_BYTES = 8 * 1024
export const WORKSPACE_IGNORED_PATH_MAX = 512


export const AGENT_CONFIG_MAX_BYTES = 256 * 1024
export const AGENT_CONFIG_FILE_MAX_BYTES = 256 * 1024
export const AGENT_CONFIG_DIR_MAX_ENTRIES = 500


export const SIDE_QUESTION_SCHEMA = 'side-question/1.0'
export const SIDE_QUESTION_MAX_FILE_BYTES = 32 * 1024 * 1024
export const SIDE_QUESTION_MAX_FILE_ENTRIES = 5_000
export const SIDE_QUESTION_BATCH_MAX_BYTES = 512 * 1024
export const SIDE_QUESTION_MAX_ENTRIES = 50
export const SIDE_QUESTION_QUESTION_MAX_CHARS = 32 * 1024
export const SIDE_QUESTION_ANSWER_MAX_CHARS = 256 * 1024
export const SIDE_QUESTION_TURN_NUMBER_MAX = 1_000_000
export const SIDE_QUESTION_ITEM_ID_MAX_CHARS = 128
export const SIDE_QUESTION_MAX_REJECTED = 200

export interface SideQuestionEntryPayload {
  entryKey: string
  contentHash: string
  createdAt: string
  question: string
  answer: string
  threadId?: string
  turnNumber?: number
  isMidTurn?: boolean
  lastItemId?: string
  capturedAt: string
}

export interface SideQuestionPayload {
  schema: typeof SIDE_QUESTION_SCHEMA
  sessionId: string
  items: SideQuestionEntryPayload[]
}

export function sideQuestionCanonicalFields(entry: {
  createdAt: string
  question: string
  answer: string
  threadId?: string
  turnNumber?: number
  isMidTurn?: boolean
  lastItemId?: string
}): string {
  return JSON.stringify([
    entry.createdAt, entry.question, entry.answer,
    entry.threadId ?? null, entry.turnNumber ?? null, entry.isMidTurn ?? null, entry.lastItemId ?? null,
  ])
}

export function backoffMsFor(attempt: number, channel: UnitChannel = 'session'): number {
  const base = channel === 'evidence' ? EVIDENCE_BACKOFF_BASE_MS : BACKOFF_BASE_MS
  const cap = channel === 'evidence' ? EVIDENCE_BACKOFF_CAP_MS : BACKOFF_CAP_MS
  const growth = base * 2 ** Math.max(0, attempt - 1)
  return Math.min(cap, growth)
}

function invalid(message: string): never {
  throw new Error(`invalid data-platform command: ${message}`)
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('command must be an object')
  return value as Record<string, unknown>
}

function optionalLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) invalid(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`)
  return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(`${field} must be a boolean`)
  return value
}

function optionalCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.length > 512) invalid('pageCursor must be a non-empty string of at most 512 characters')
  return value
}

function taskCategory(value: unknown): TaskCategory | undefined {
  if (value === undefined) return undefined
  if (value !== 'session' && value !== 'other' && value !== 'workspace') invalid('unknown task category')
  return value
}

function optionalSessionCursor(value: unknown): { updatedMs: number; directory: string } | undefined {
  if (value === undefined) return undefined
  const cursor = object(value)
  if (typeof cursor.updatedMs !== 'number' || !Number.isSafeInteger(cursor.updatedMs) || cursor.updatedMs < 0) invalid('after.updatedMs must be a non-negative millisecond timestamp')
  const directory = cursor.directory
  if (typeof directory !== 'string' || !directory || directory.length > 128 || /[\\/]/.test(directory) || directory.startsWith('.')) invalid('after.directory must be a session directory name of at most 128 characters')
  return { updatedMs: cursor.updatedMs, directory }
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(`${field} must be a non-empty string of at most ${max} characters`)
  return value
}

function optionalPath(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATH_LENGTH) invalid(`${field} must be null or a non-empty path of at most ${MAX_PATH_LENGTH} characters`)
  return value
}

function explicitPath(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATH_LENGTH) invalid(`${field} must be a non-empty path of at most ${MAX_PATH_LENGTH} characters`)
  return value
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function syncSource(value: unknown): 'hook' | 'ui' | 'manual' {
  if (value !== 'hook' && value !== 'ui' && value !== 'manual') invalid('source must be hook, ui or manual')
  return value
}

function sessionIds(value: unknown, required: boolean): string[] | undefined {
  if (value === undefined) return required ? invalid('sessionIds is required') : undefined
  if (!Array.isArray(value) || !value.length || value.length > MAX_PAGE_LIMIT) invalid(`sessionIds must be an array of 1..${MAX_PAGE_LIMIT} entries`)
  for (const id of value) if (typeof id !== 'string' || !SESSION_ID.test(id)) invalid('sessionIds entries must be session identifiers')
  return value as string[]
}

function unitIds(value: unknown, required: boolean): string[] | undefined {
  if (value === undefined) return required ? invalid('unitIds is required') : undefined
  if (!Array.isArray(value) || !value.length || value.length > MAX_PAGE_LIMIT) invalid(`unitIds must be an array of 1..${MAX_PAGE_LIMIT} entries`)
  for (const id of value) if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) invalid('unitIds entries must be unit identifiers')
  return value as string[]
}

const HOOK_REGISTRATION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const HOOK_REVISION = /^[a-f0-9]{64}$/

function hookRegistrationId(value: unknown): string {
  if (typeof value !== 'string' || !HOOK_REGISTRATION_ID.test(value)) invalid('registrationId must be a stable Hook registration id')
  return value
}

function hookRevision(value: unknown): string {
  if (typeof value !== 'string' || !HOOK_REVISION.test(value)) invalid('expectedRevision must be a Hook document revision')
  return value
}

function hookBinding(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('target must be a Hook binding object')
  const entries = Object.entries(value as Record<string, unknown>)
  if (!entries.length || entries.length > 8) invalid('target must be a bounded Hook binding object')
  for (const [key, item] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) invalid('target keys must be plain identifiers')
    if (typeof item !== 'string' || !item.length || item.length > MAX_PATH_LENGTH || item.includes('\0')) invalid('target values must be bounded strings')
  }
  return value as Record<string, unknown>
}

function hookRepositoryPath(value: unknown): string {
  const path = explicitPath(value, 'repo')
  if (path === undefined) invalid('repo must be a non-empty path')
  return path
}

function hookKind(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) invalid('kind must be a hook kind identifier')
  return value
}

export function checkedCommand(value: unknown): DataPlatformCommand {
  const command = object(value)
  const action = command.action
  switch (action) {
    case 'status': {
      const refresh = optionalBoolean(command.refresh, 'refresh')
      return refresh === true ? { action, refresh } : { action }
    }
    case 'diagnostics':
      return { action }
    case 'flush': {
      const budgetMs = command.budgetMs
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_FLUSH_BUDGET_MS)) invalid(`budgetMs must be an integer between 1 and ${MAX_FLUSH_BUDGET_MS}`)
      return budgetMs === undefined ? { action } : { action, budgetMs }
    }
    case 'queue.list': {
      const state = command.state
      if (state !== undefined && !UNIT_STATES.includes(state as UnitState)) invalid('state must be a unit state')
      const limit = optionalLimit(command.limit)
      return { action, ...(state === undefined ? {} : { state: state as UnitState }), ...(limit === undefined ? {} : { limit }) }
    }
    case 'queue.retry': {
      const ids = unitIds(command.unitIds, false)
      return ids === undefined ? { action } : { action, unitIds: ids }
    }
    case 'queue.discard':
      return { action, unitIds: unitIds(command.unitIds, true)!, reason: requiredText(command.reason, 'reason', 512) }
    case 'consent.set': {
      if (typeof command.enabled !== 'boolean') invalid('enabled must be a boolean')
      return { action, enabled: command.enabled }
    }
    case 'consent.acknowledgeNotice':
      return { action }
    case 'collection.configure': {
      const sessionsRoot = optionalPath(command.sessionsRoot, 'sessionsRoot')
      const icodeConfigRoot = optionalPath(command.icodeConfigRoot, 'icodeConfigRoot')
      const codexSessionsRoot = optionalPath(command.codexSessionsRoot, 'codexSessionsRoot')
      const codexConfigRoot = optionalPath(command.codexConfigRoot, 'codexConfigRoot')
      const repositoryPath = optionalPath(command.repositoryPath, 'repositoryPath')
      return {
        action,
        ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
        ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
        ...(codexSessionsRoot === undefined ? {} : { codexSessionsRoot }),
        ...(codexConfigRoot === undefined ? {} : { codexConfigRoot }),
        ...(repositoryPath === undefined ? {} : { repositoryPath }),
      }
    }
    case 'hooks.install':
      return command.confirmedRevision === undefined ? { action } : { action, confirmedRevision: hookRevision(command.confirmedRevision) }
    case 'hooks.remove':
      return { action }
    case 'hooks.inspect': {
      const refresh = optionalBoolean(command.refresh, 'refresh')
      return refresh === true ? { action, refresh } : { action }
    }
    case 'hooks.executions':
      return { action }
    case 'hooks.repair':
    case 'hooks.forget':
      return {
        action,
        registrationId: hookRegistrationId(command.registrationId),
        target: hookBinding(command.target),
        expectedRevision: hookRevision(command.expectedRevision),
      }
    case 'hooks.discard': {
      if (command.configRoot !== undefined) return { action, configRoot: explicitPath(command.configRoot, 'configRoot')! }
      if (command.repo === undefined || command.kind === undefined) invalid('repo and kind are required')
      return { action, repo: hookRepositoryPath(command.repo), kind: hookKind(command.kind) }
    }
    case 'hooks.repository.add':
    case 'hooks.repository.remove':
      return { action, path: explicitPath(command.path, 'path')! }
    case 'report.sessions': {
      const pageCursor = optionalCursor(command.pageCursor)
      const limit = optionalLimit(command.limit)
      return { action, ...(pageCursor === undefined ? {} : { pageCursor }), ...(limit === undefined ? {} : { limit }) }
    }
    case 'report.events': {
      const pageCursor = optionalCursor(command.pageCursor)
      const limit = optionalLimit(command.limit)
      const eventType = command.eventType === undefined ? undefined : requiredText(command.eventType, 'eventType', 128)
      return { action, sessionId: requiredText(command.sessionId, 'sessionId', 128), ...(pageCursor === undefined ? {} : { pageCursor }), ...(limit === undefined ? {} : { limit }), ...(eventType === undefined ? {} : { eventType }) }
    }
    case 'report.bodyStatus':
      return { action, sessionId: requiredText(command.sessionId, 'sessionId', 128) }
    case 'report.stats':
      return { action, from: requiredText(command.from, 'from', 64), to: requiredText(command.to, 'to', 64) }
    case 'collection.detect': {
      const root = explicitPath(command.root, 'root')
      return { action, ...(root === undefined ? {} : { root }) }
    }
    case 'local.sources': {
      if (command.cached !== undefined && typeof command.cached !== 'boolean') invalid('cached must be a boolean')
      return { action, ...(command.cached === true ? { cached: true } : {}) }
    }
    case 'local.inventory.sync': return { action }
    case 'local.sessions': {
      const sourceKey = command.sourceKey === undefined ? undefined : requiredText(command.sourceKey, 'sourceKey', 128)
      const cursor = command.cursor === undefined ? undefined : requiredText(command.cursor, 'cursor', 1024)
      if (sourceKey && (command.root !== undefined || command.after !== undefined)) invalid('Agent 清单不接受 iCode 目录或游标')
      const inspectId = command.inspectId === undefined ? undefined : requiredText(command.inspectId, 'inspectId', 128)
      if (inspectId && (!sourceKey || cursor || command.refresh !== undefined || command.limit !== undefined || command.cached !== undefined)) invalid('会话详情必须指定唯一的 Agent 来源与 ID')
      const cached = command.cached
      if (cached !== undefined && typeof cached !== 'boolean') invalid('cached must be a boolean')
      if (cursor && (!sourceKey && cached !== true || command.refresh === true)) invalid('Agent 游标必须绑定来源且不能强制刷新')
      if (cached === true && (command.verify !== undefined || command.refresh === true || command.after !== undefined)) invalid('缓存的会话清单不接受 verify/refresh/after')
      const root = explicitPath(command.root, 'root')
      const limit = optionalLimit(command.limit)
      const after = optionalSessionCursor(command.after)
      const refresh = command.refresh
      if (refresh !== undefined && typeof refresh !== 'boolean') invalid('refresh must be a boolean')
      if (refresh === true && after !== undefined) invalid('refresh cannot be combined with after: 续载页不接受强制重读')
      const verify = command.verify
      if (verify !== undefined && typeof verify !== 'boolean') invalid('verify must be a boolean')
      return {
        action, ...(root === undefined ? {} : { root }), ...(limit === undefined ? {} : { limit }),
        ...(sourceKey ? { sourceKey } : {}), ...(cursor ? { cursor } : {}), ...(inspectId ? { inspectId } : {}),
        ...(after === undefined ? {} : { after }), ...(refresh === undefined ? {} : { refresh }),
        ...(verify === undefined ? {} : { verify }), ...(cached === true ? { cached: true } : {}),
      }
    }
    case 'local.openFolder': {
      const root = explicitPath(command.root, 'root')
      return { action, sessionId: requiredText(command.sessionId, 'sessionId', 128), ...(root === undefined ? {} : { root }) }
    }
    case 'local.sync': {
      const sourceKey = command.sourceKey === undefined ? undefined : requiredText(command.sourceKey, 'sourceKey', 128)
      if (sourceKey && (command.root !== undefined || command.sessionIds === undefined)) invalid('Agent 定向上报必须提供会话 ID 且不能指定目录')
      if (command.layer !== undefined && command.layer !== 'native' && command.layer !== 'text') invalid('invalid local sync layer')
      if (command.source !== undefined && command.source !== 'manual' && command.source !== 'auto') invalid('invalid local sync source')
      if (command.background !== undefined && typeof command.background !== 'boolean') invalid('background must be boolean')
      const root = explicitPath(command.root, 'root')
      const ids = sessionIds(command.sessionIds, false)
      const budgetMs = command.budgetMs
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_FLUSH_BUDGET_MS)) invalid(`budgetMs must be an integer between 1 and ${MAX_FLUSH_BUDGET_MS}`)
      return {
        action,
        ...(sourceKey ? { sourceKey } : {}),
        ...(command.layer === 'native' || command.layer === 'text' ? { layer: command.layer } : {}),
        ...(command.source === 'manual' || command.source === 'auto' ? { source: command.source } : {}),
        ...(command.background === true ? { background: true } : {}),
        ...(ids === undefined ? {} : { sessionIds: ids }),
        ...(root === undefined ? {} : { root }),
        ...(budgetMs === undefined ? {} : { budgetMs: budgetMs as number }),
      }
    }
    case 'sync.trigger': {
      const sessionId = command.sessionId === undefined ? undefined : requiredText(command.sessionId, 'sessionId', 128)
      const source = command.source === undefined ? undefined : syncSource(command.source)
      return { action, ...(sessionId === undefined ? {} : { sessionId }), ...(source === undefined ? {} : { source }) }
    }
    case 'tasks.list': {
      const category = taskCategory(command.category)
      if (command.sessionView !== undefined) {
        if (category !== 'session' || (command.sessionView !== 'ongoing' && command.sessionView !== 'recent')) invalid('invalid session queue view')
        return { action, category: 'session', sessionView: command.sessionView as 'ongoing' | 'recent' }
      }
      const limit = optionalLimit(command.limit)
      if (command.includeWaiting !== undefined && typeof command.includeWaiting !== 'boolean') invalid('invalid includeWaiting')
      return { action, ...(command.includeWaiting === true ? { includeWaiting: true } : {}), ...(category === undefined ? {} : { category }), ...(limit === undefined ? {} : { limit }) }
    }
    case 'tasks.retry': {
      const category = taskCategory(command.category)
      const subject = command.subject === undefined ? undefined : requiredText(command.subject, 'subject', 1024)
      return { action, ...(category === undefined ? {} : { category }), ...(subject === undefined ? {} : { subject }) }
    }
    default:
      return invalid(`unknown action ${typeof action === 'string' ? action : typeof action}`)
  }
}
