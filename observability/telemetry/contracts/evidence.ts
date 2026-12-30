// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const controlBrowserObservationNodeId = 'control-ui'
export const telemetryInstantMinMs = Date.UTC(2000, 0, 1)
export const telemetryInstantMaxMs = Date.UTC(2100, 0, 1)
export const telemetryInstantInRange = (ms: number) =>
  Number.isFinite(ms) && ms >= telemetryInstantMinMs && ms <= telemetryInstantMaxMs
export const boundedTelemetryInstant = (value: unknown): value is string =>
  typeof value === 'string' && telemetryInstantInRange(Date.parse(value))
export const exactTraceArchives = ['all', 'errors'] as const
export const exactTraceSources = ['hot', ...exactTraceArchives] as const

export function unarchivedImportant(storage: { evictedImportant?: number; archivedImportant?: number; expiredImportant?: number }) {
  const evicted = storage.evictedImportant ?? 0
  const archived = storage.archivedImportant ?? 0
  const expired = storage.expiredImportant ?? 0
  return [archived, expired].every(n => Number.isSafeInteger(n) && n >= 0) && archived + expired <= evicted ? evicted - archived - expired : evicted
}

export const telemetryRecordIdentity = (record: TelemetryRecord) =>
  JSON.stringify([record.nodeId, record.traceId, record.spanId, record.kind ?? 'span', record.name, record.startedAt])

export interface TelemetryRecord {
  kind?: 'span' | 'event' | 'snapshot'
  operationId?: string
  transactionId?: string
  rolloutId?: string
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  startedAt: string
  endedAt: string
  status: 'ok' | 'error'
  nodeId: string
  componentId: string
  version: string
  error?: { type: string; message: string; stack?: string }
  events?: Array<{ name: string; at: string; attributes?: Record<string, string | number | boolean> }>
  breadcrumbs?: string[]
  attributes?: Record<string, string | number | boolean>
}

export interface TelemetryQueryResult {
  records: readonly TelemetryRecord[]
  limit: number
  truncated: boolean
  observedAt: string
  completeness: 'unknown'
  traceCoverage?: TelemetryCompleteness & { sources: typeof exactTraceSources }
}

export interface TelemetryReadWindow {
  since?: string
  until?: string
  status?: 'ok' | 'error'
  traceId?: string
  requestId?: string
  nodeIds?: readonly string[]
  maxBytes?: number
  onTruncated?: (reason: 'count-limit' | 'byte-budget') => void
}

export const clientRequestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export function problemDiagnosisId(value: string): string | undefined {
  const id = value.trim().toLowerCase()
  return clientRequestIdPattern.test(id) || /^[0-9a-f]{32}$/.test(id) ? id : undefined
}

export function matchesClientRequest(record: TelemetryRecord, id: string): boolean {
  const request = record.attributes?.['request.id']
  return record.operationId?.toLowerCase() === id || typeof request === 'string' && request.toLowerCase() === id
}

export interface TelemetryMetricFact {
  key: string
  startedAtMs: number
  error: boolean
  durationMs?: number
  kind?: 'span' | 'event'
  traceId?: string
}

export interface ProcessRuntimeHealth {
  uptimeSec: number
  rssBytes: number
  heapUsedBytes: number
  heapTotalBytes: number
  eventLoopP99Ms: number
}

export interface ObservationArchiveState {
  enabled: boolean
  maxBytes: number
  retentionHours: number
  errorsRetentionHours: number
  compressedBytes: number
  chunkCount: number
  errorChunkCount: number
  bufferedRecords: number
  bufferedBytes: number
  archivedRecords: number
  droppedRecords: number
  prunedChunks: number
  prunedBytes: number
  flushFailures: number
  readFailures: number
  oldestAt: string | null
  allOldestAt: string | null
  newestAt: string | null
  lastFlushedAt: string | null
  lastError: string | null
}

export type ObservationEvidence = { available: true; records: readonly TelemetryRecord[] } | { available: false; reason: 'storage-unavailable'; records: readonly [] }
export interface ObservationRecordReader {
  readonly count: number
  pendingLookupChunks?(window: TelemetryReadWindow): number
  readRecords(predicate?: (record: TelemetryRecord) => boolean, limit?: number): Promise<readonly TelemetryRecord[]>
  readWindow(window: TelemetryReadWindow, predicate?: (record: TelemetryRecord) => boolean, limit?: number,
    visitHotRecord?: (record: TelemetryRecord) => void): Promise<readonly TelemetryRecord[]>
  readServerMetrics?(sinceMs: number, untilMs: number): Promise<{ facts: readonly TelemetryMetricFact[]; latestHotMs?: number }>
  readEvidence(predicate?: (record: TelemetryRecord) => boolean): Promise<ObservationEvidence>
}

export interface TelemetryScope {
  nodeId?: string
  nodeIds?: string[]
  componentId?: string
  version?: string
  traceId?: string
  action?: string
  extensionType?: string
}

export interface TelemetryBucketDuration {
  p50: number
  p95: number
  max: number
}

export interface TelemetryBucket {
  start: string
  end: string
  count: number
  errors: number
  durationMs?: TelemetryBucketDuration
  exemplarTraceId?: string
}

export interface TelemetryCompleteness {
  status: 'retained-records-only'
  reason: string
}

export const telemetryBucketLimit = 500

export interface TelemetryAggregateResult {
  windowStart: string
  windowEnd: string
  bucketWidthMs: number
  generatedAt: string
  dataCutoff: string
  scope: TelemetryScope
  retainedRecords: number
  scannedRecords: number
  total: number
  errors: number
  errorRate: number | null
  denominator: 'records' | 'spans'
  buckets: TelemetryBucket[]
  completeness: TelemetryCompleteness
}

export interface TelemetryExportResult {
  windowStart: string
  windowEnd: string
  generatedAt: string
  timezone: 'UTC'
  scope: TelemetryScope
  limit: number
  total: number
  truncated: boolean
  records: readonly TelemetryRecord[]
  completeness: TelemetryCompleteness
}

export interface EvidenceOperation {
  operationId: string
  nodeId: string
  status: 'completed' | 'failed' | 'recovered' | 'pending-confirmation'
  startedAt: string
  endedAt: string
  traceIds: string[]
  components: Array<{ id: string; version: string }>
  lastSuccess?: Pick<TelemetryRecord, 'name' | 'endedAt' | 'componentId' | 'version'>
  firstFailure?: Pick<TelemetryRecord, 'name' | 'startedAt' | 'componentId' | 'version' | 'error'>
  snapshot?: TelemetryRecord
  records: TelemetryRecord[]
}

export type ProblemLifecycle = 'new' | 'ongoing' | 'recovered' | 'recurrence'

export const problemTriageStatuses = ['open', 'acknowledged', 'in_progress', 'resolved', 'ignored'] as const
export type ProblemTriageStatus = typeof problemTriageStatuses[number]

export interface ProblemTriageState {
  fingerprint: string
  status: ProblemTriageStatus
  linkedTaskId?: string
  note?: string
  updatedBy: string
  updatedAt: string
}

export interface ProblemFeatureImpact {
  featureId: string
  affectedBusinessInstances: number
  observedBusinessInstances: number
  failureRatio: number | null
}

export interface ProblemVersionSample {
  nodeId: string
  operationId?: string
  traceId: string
  outcome: ProblemOutcome
}

export interface ProblemVersionImpact {
  componentId: string
  version: string
  affectedBusinessInstances: number
  firstSeenAt: string
  latest: ProblemVersionSample
}

export interface ProblemImpact {
  affectedBusinessInstances: number
  affectedNodes: number
  participatingNodes: number | null
  nodeRatio: number | null
  features: ProblemFeatureImpact[]
  versions: ProblemVersionImpact[]
  firstSeenVersion?: { componentId: string; version: string }
  recoveredAt?: string
  recurrenceCount: number
}

export interface EvidenceProblem {
  fingerprint: string
  name: string
  componentId: string
  error: string
  count: number
  nodeIds: string[]
  versions: string[]
  firstSeenAt: string
  lastSeenAt: string
  latestOperationId: string
  latestTraceId: string
  status: 'open' | 'recovered'
  lifecycle: ProblemLifecycle
  impact: ProblemImpact
}

export const evidenceItemLimit = 100

export type EvidenceStatus = 'completed' | 'failed' | 'recovered'

export interface EvidenceScope {
  fleet: boolean
  nodeId?: string
  nodeIds?: string[]
  operationId?: string
  status?: EvidenceStatus
  order?: 'diagnosis'
  componentId?: string
  since?: string
  until?: string
}

export interface EvidenceEnvelope<T> {
  items: T[]
  total: number
  truncated: boolean
  observedAt: string
  scope: EvidenceScope
}

export type EvidenceOperationEnvelope = EvidenceEnvelope<EvidenceOperation>
export type EvidenceProblemEnvelope = EvidenceEnvelope<EvidenceProblem>

export type ProblemOutcome = 'failed' | 'recovered' | 'unconfirmed'
export interface DiagnosticProblem extends EvidenceProblem {
  stage: string
  category: 'code' | 'http' | 'exception'
  cause: string
  outcomes: Record<ProblemOutcome, number>
  triage?: ProblemTriageState
  sample: {
    nodeId: string
    operationId?: string
    traceId: string
    outcome: ProblemOutcome
    totalSteps: number
    steps: Array<Pick<TelemetryRecord, 'name' | 'componentId' | 'version' | 'endedAt' | 'status' | 'traceId'> & { action?: string }>
  }
}

export interface DiagnosticExecution {
  nodeId: string
  operationId?: string
  steps: Array<DiagnosticProblem['sample']['steps'][number] & { error?: string }>
}

export type DiagnosticEvidence =
  | { status: 'not-found' | 'no-errors' }
  | { status: 'errors'; firstFailure: DiagnosticProblem['sample']['steps'][number] }

export interface ProblemReport extends EvidenceEnvelope<DiagnosticProblem> {
  evidence?: DiagnosticEvidence
  executions?: DiagnosticExecution[]
  scope: { fleet: boolean; since: string; until: string; nodeId?: string; componentId?: string }
    | { fleet: true; diagnosisId: string }
  completeness: TelemetryCompleteness
}

export interface DiagnosticPackageStep {
  startedAt: string
  endedAt: string
  name: string
  componentId: string
  version: string
  nodeId: string
  operationId?: string
  traceId: string
  status: 'ok' | 'error'
  error?: string
}

export interface DiagnosticPackageBusiness {
  businessId: string
  identityKind: string
  nodeIds: string[]
  operationIds: string[]
  traceIds: string[]
  components: Array<{ id: string; versions: string[] }>
  firstFailureAt?: string
  lastSuccessAt?: string
}

export interface DiagnosticPackageSnapshot {
  name: string
  componentId: string
  version: string
  endedAt: string
  traceId: string
}

export interface DiagnosticPackageLogEntry {
  at: string
  level: string
  process: string
  componentId: string
  traceId?: string
  operationId?: string
  summary: string
}

export interface DiagnosticPackage {
  schemaVersion: 1
  generatedAt: string
  completeness: TelemetryCompleteness
  scope: ProblemReport['scope']
  problem: {
    fingerprint: string
    name: string
    componentId: string
    stage: string
    category: DiagnosticProblem['category']
    cause: string
    error: string
    firstSeenAt: string
    lastSeenAt: string
    status: EvidenceProblem['status']
    lifecycle: ProblemLifecycle
    triage?: ProblemTriageState
    outcomes: Record<ProblemOutcome, number>
    impact: ProblemImpact
  }
  businessInstances: DiagnosticPackageBusiness[]
  components: Array<{ id: string; versions: string[] }>
  firstFailure?: DiagnosticPackageStep
  lastSuccess?: DiagnosticPackageStep
  timeline: DiagnosticPackageStep[]
  timelineTruncated: boolean
  traces: string[]
  snapshots: { count: number; items: DiagnosticPackageSnapshot[]; truncated: boolean }
  logs:
    | { included: false; reason: string }
    | { included: true; count: number; truncated: boolean; items: DiagnosticPackageLogEntry[] }
  evidenceGaps: string[]
  recovery: {
    status: ProblemLifecycle
    recoveredAt?: string
    recurrenceCount: number
    executions: Record<ProblemOutcome, number>
  }
}

export interface BusinessOperation {
  operationId: string
  action: string
  nodeId: string
  status: EvidenceOperation['status']
  startedAt: string
  endedAt: string
  traceIds: string[]
  components: Array<{ id: string; version: string }>
  milestones: Array<{ name: string; at: string; attributes?: Record<string, string | number | boolean> }>
  outcome?: Record<string, string | number | boolean>
  lastSuccess?: EvidenceOperation['lastSuccess']
  firstFailure?: EvidenceOperation['firstFailure']
}

export interface TelemetryHealth {
  enabled: boolean
  queued: number
  inFlight: number
  dropped: number
  failed: number
  timedOut: number
  invalid: number
  delivered: number
  closed: boolean
  lastReportedAt?: string
  lastError?: string
}
