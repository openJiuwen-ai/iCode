// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { safeText } from '../../../telemetry/src/telemetry-record.js'
import { evidenceItemLimit, type DiagnosticExecution, type DiagnosticPackage, type DiagnosticPackageBusiness, type DiagnosticPackageLogEntry, type DiagnosticPackageStep, type DiagnosticProblem, type EvidenceOperation, type EvidenceProblem, type ProblemFeatureImpact, type ProblemImpact, type ProblemLifecycle, type ProblemOutcome, type ProblemTriageState, type TelemetryCompleteness, type TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { analyzeGroupedBusinessInstances, businessInstances, type BusinessInstance, type FeatureCatalog } from '../feature-analysis.js'
import { failureRecoveryRecords } from './recovery.js'

type Classification = Pick<DiagnosticProblem, 'stage' | 'category' | 'cause' | 'fingerprint' | 'error'>

function failureReason(record: TelemetryRecord) {
  return record.error?.message || String(record.attributes?.error ?? record.attributes?.['error.message'] ?? 'operation failed')
}

function classify(record: TelemetryRecord, parent?: TelemetryRecord): Classification {
  const attributes = record.attributes
  const operation = record.name === 'operation.failed' && typeof attributes?.name === 'string' && attributes.name
    ? attributes.name : record.name
  const stage = typeof attributes?.['error.stage'] === 'string' && attributes['error.stage'] ? attributes['error.stage'] : operation
  const error = failureReason(record)
  const code = attributes?.['error.code']
  const status = attributes?.['http.response.status_code'] ?? parent?.attributes?.['http.response.status_code']
  const method = attributes?.['http.request.method']
  const path = attributes?.['http.route'] ?? attributes?.['url.path']
  let category: Classification['category'] = 'exception'
  let cause = record.error?.type || 'Error'
  if (typeof code === 'string' && /^[\w.-]{1,80}$/.test(code)) {
    category = 'code'
    cause = code
  } else if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    category = 'http'
    cause = `HTTP ${status}`
  }
  const key = [record.componentId, operation, stage, method, path, category, cause, category === 'exception' ? error : null]
  return { stage, category, cause, error, fingerprint: createHash('sha256').update(JSON.stringify(key)).digest('hex') }
}

interface ExecutionState {
  outcome: ProblemOutcome
  firstErrorAt: string
  lastErrorAt: string
  recoveredAt?: string
}

interface VersionState {
  componentId: string
  version: string
  businessKeys: Set<string>
  firstSeenAt: string
  latest: { record: TelemetryRecord; outcome: ProblemOutcome }
}

interface Group {
  classification: Classification
  sample: TelemetryRecord
  firstError: TelemetryRecord
  firstSeenAt: string
  count: number
  executions: Map<string, ExecutionState>
  nodes: Set<string>
  versions: Set<string>
  versionStates: Map<string, VersionState>
  businessKeys: Set<string>
}

export interface ProblemContext {
  catalog?: FeatureCatalog
  windowRecords?: readonly TelemetryRecord[]
  windowComplete?: boolean
}

interface ImpactContext {
  analysesByBusiness: Map<string, ReturnType<typeof analyzeGroupedBusinessInstances>[number]>
  featureObserved: Map<string, number>
  featureNodes: Map<string, Set<string>>
  windowRecords?: readonly TelemetryRecord[]
  windowComplete: boolean
  businessKeysByRecord: Map<string, string>
  windowInstances: BusinessInstance[]
}

const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
const token = (left: string, right: string) => `${left}\u0000${right}`
const businessKey = (identity: { kind: string; id: string }) => token(identity.kind, identity.id)
export const telemetryRecordKey = (record: TelemetryRecord) =>
  `${record.nodeId}\u0000${record.traceId}\u0000${record.spanId}\u0000${record.kind}\u0000${record.name}\u0000${record.startedAt}\u0000${record.endedAt}\u0000${record.operationId ?? ''}`

function impactContext(context?: ProblemContext): ImpactContext {
  const windowRecords = context?.windowRecords?.filter(record => record.kind !== 'snapshot')
  const windowInstances = windowRecords ? businessInstances(windowRecords) : []
  const analyses = context?.catalog && windowInstances.length ? analyzeGroupedBusinessInstances(windowInstances, context.catalog) : []
  const analysesByBusiness = new Map(analyses.map(analysis => [businessKey({ kind: analysis.identityKind, id: analysis.businessId }), analysis]))
  const featureObserved = new Map<string, number>()
  const featureNodes = new Map<string, Set<string>>()
  for (const analysis of analyses) {
    if (!analysis.featureId) continue
    featureObserved.set(analysis.featureId, (featureObserved.get(analysis.featureId) ?? 0) + 1)
    const nodes = featureNodes.get(analysis.featureId) ?? new Set<string>()
    for (const nodeId of analysis.nodeIds) nodes.add(nodeId)
    featureNodes.set(analysis.featureId, nodes)
  }
  const businessKeysByRecord = new Map<string, string>()
  for (const instance of windowInstances) {
    const key = businessKey(instance.identity)
    for (const record of instance.records) businessKeysByRecord.set(telemetryRecordKey(record), key)
  }
  return { analysesByBusiness, featureObserved, featureNodes, windowRecords,
    windowComplete: Boolean(windowRecords) && context?.windowComplete !== false, businessKeysByRecord, windowInstances }
}

function recordBusinessKeys(records: readonly TelemetryRecord[], context: ImpactContext) {
  const keys = new Map<TelemetryRecord, string>()
  let hasMissing = false
  if (context.businessKeysByRecord.size) {
    for (const record of records) {
      const key = context.businessKeysByRecord.get(telemetryRecordKey(record))
      if (key) keys.set(record, key)
      else hasMissing = true
    }
    if (!hasMissing) return keys
  }
  for (const instance of businessInstances(records.filter(record => record.kind !== 'snapshot'))) {
    const key = businessKey(instance.identity)
    for (const record of instance.records) if (!keys.has(record)) keys.set(record, key)
  }
  return keys
}

export const executionKey = (record: TelemetryRecord) =>
  `${record.nodeId}\u0000${record.operationId ? 'operation' : 'trace'}\u0000${record.operationId ?? record.traceId}`
const chronological = (a: TelemetryRecord, b: TelemetryRecord) =>
  Date.parse(a.endedAt) - Date.parse(b.endedAt) || compareAscii(a.traceId, b.traceId) || compareAscii(a.spanId, b.spanId) || compareAscii(a.name, b.name)
const startedEarlier = (a: TelemetryRecord, b: TelemetryRecord) =>
  Date.parse(a.startedAt) - Date.parse(b.startedAt) || chronological(a, b)
const laterIso = (a: string | undefined, b: string | undefined) => {
  if (!a) return b
  if (!b) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}
const earlierIso = (a: string | undefined, b: string | undefined) => {
  if (!a) return b
  if (!b) return a
  return Date.parse(b) < Date.parse(a) ? b : a
}

const spanKey = (record: TelemetryRecord, spanId: string, name: unknown) =>
  JSON.stringify([record.traceId, spanId, record.componentId, record.version, name])

function executionOutcome(record: TelemetryRecord, successes: TelemetryRecord[], previous?: ProblemOutcome): { outcome: ProblemOutcome; recoveredAt?: string } {
  if (previous === 'failed') return { outcome: previous }
  const recoveries = failureRecoveryRecords(record, successes)
  if (recoveries.length) return { outcome: previous ?? 'recovered', recoveredAt: recoveries.at(-1)!.endedAt }
  return { outcome: record.name === 'operation.failed' || record.name === 'update.failed' ? 'failed' : 'unconfirmed' }
}

function lifecycleOf(executions: Map<string, ExecutionState>): { lifecycle: ProblemLifecycle; recoveredAt?: string; recurrenceCount: number } {
  const states = [...executions.values()].sort((a, b) =>
    Date.parse(a.firstErrorAt) - Date.parse(b.firstErrorAt) || Date.parse(a.lastErrorAt) - Date.parse(b.lastErrorAt))
  let latestRecovery: number | undefined
  let recurrenceCount = 0
  let unresolvedAfterRecovery = false
  for (const state of states) {
    const firstError = Date.parse(state.firstErrorAt)
    const lastError = Date.parse(state.lastErrorAt)
    if (state.outcome === 'recovered') {
      const recovered = Date.parse(state.recoveredAt ?? state.lastErrorAt)
      if (latestRecovery !== undefined && firstError >= latestRecovery) recurrenceCount++
      latestRecovery = latestRecovery === undefined ? recovered : Math.max(latestRecovery, recovered)
    } else if (latestRecovery !== undefined && (firstError >= latestRecovery || lastError >= latestRecovery)) {
      recurrenceCount++
      unresolvedAfterRecovery = true
    }
  }
  const unresolved = states.filter(state => state.outcome !== 'recovered').length
  const lifecycle: ProblemLifecycle = !unresolved ? 'recovered'
    : unresolvedAfterRecovery || recurrenceCount > 0 ? 'recurrence'
      : states.length === 1 ? 'new' : 'ongoing'
  const recoveredAt = states.flatMap(state => state.outcome === 'recovered' && state.recoveredAt ? [state.recoveredAt] : [])
    .sort((left, right) => Date.parse(left) - Date.parse(right)).at(-1)
  return { lifecycle, recurrenceCount, ...(recoveredAt ? { recoveredAt } : {}) }
}

function groupProblems(records: readonly TelemetryRecord[], ctx: ImpactContext) {
  const basic = records.filter(record => record.kind !== 'snapshot')
  const businessKeys = recordBusinessKeys(basic, ctx)
  const executions = new Map<string, TelemetryRecord[]>()
  for (const record of basic) {
    const key = executionKey(record)
    const steps = executions.get(key) ?? []
    steps.push(record)
    executions.set(key, steps)
  }
  const groups = new Map<string, Group>()
  for (const [key, steps] of executions) {
    if (!steps.some(step => step.status === 'error')) continue
    const successes = steps.filter(step => step.status === 'ok')
    const failedSpans = new Map(steps.filter(step => step.kind === 'span' && step.status === 'error')
      .map(step => [spanKey(step, step.spanId, step.name), step]))
    for (const record of steps) {
      if (record.status !== 'error') continue
      const parent = record.name === 'operation.failed' && record.parentSpanId
        ? failedSpans.get(spanKey(record, record.parentSpanId, record.attributes?.name))
        : undefined
      const classification = classify(record, parent)
      const { fingerprint } = classification
      const group: Group = groups.get(fingerprint) ?? {
        classification, sample: record, firstError: record, firstSeenAt: record.startedAt, count: 0,
        executions: new Map(), nodes: new Set(), versions: new Set(), versionStates: new Map(), businessKeys: new Set(),
      }
      const prior = group.executions.get(key)
      const computed = executionOutcome(record, successes, prior?.outcome)
      const recoveredAt = computed.outcome === 'recovered'
        ? laterIso(prior?.outcome === 'recovered' ? prior.recoveredAt : undefined, computed.recoveredAt ?? record.endedAt)
        : undefined
      group.executions.set(key, {
        outcome: computed.outcome,
        firstErrorAt: earlierIso(prior?.firstErrorAt, record.startedAt) ?? record.startedAt,
        lastErrorAt: laterIso(prior?.lastErrorAt, record.endedAt) ?? record.endedAt,
        ...(recoveredAt ? { recoveredAt } : {}),
      })
      group.count++
      group.nodes.add(record.nodeId)
      group.versions.add(record.version)
      const instanceKey = businessKeys.get(record)
      if (instanceKey) group.businessKeys.add(instanceKey)
      const versionKey = token(record.componentId, record.version)
      const versionState = group.versionStates.get(versionKey) ?? {
        componentId: record.componentId, version: record.version, businessKeys: new Set<string>(),
        firstSeenAt: record.startedAt, latest: { record, outcome: computed.outcome },
      }
      if (instanceKey) versionState.businessKeys.add(instanceKey)
      versionState.firstSeenAt = earlierIso(versionState.firstSeenAt, record.startedAt) ?? versionState.firstSeenAt
      if (chronological(record, versionState.latest.record) > 0) versionState.latest = { record, outcome: computed.outcome }
      group.versionStates.set(versionKey, versionState)
      if (Date.parse(record.startedAt) < Date.parse(group.firstSeenAt)) group.firstSeenAt = record.startedAt
      if (startedEarlier(record, group.firstError) < 0) group.firstError = record
      if (chronological(group.sample, record) < 0) {
        group.sample = record
        group.classification = classification
      }
      groups.set(fingerprint, group)
    }
  }
  const sorted = [...groups.values()].sort((a, b) => chronological(b.sample, a.sample))
  return { sorted, executions, groups }
}

function buildImpact(group: Group, ctx: ImpactContext, lifecycle: ReturnType<typeof lifecycleOf>): ProblemImpact {
  const affectedByFeature = new Map<string, Set<string>>()
  for (const key of group.businessKeys) {
    const featureId = ctx.analysesByBusiness.get(key)?.featureId
    if (!featureId) continue
    const keys = affectedByFeature.get(featureId) ?? new Set<string>()
    keys.add(key)
    affectedByFeature.set(featureId, keys)
  }
  const features: ProblemFeatureImpact[] = [...affectedByFeature].map(([featureId, keys]) => {
    const observedBusinessInstances = ctx.featureObserved.get(featureId) ?? 0
    return { featureId, affectedBusinessInstances: keys.size, observedBusinessInstances,
      failureRatio: observedBusinessInstances ? keys.size / observedBusinessInstances : null }
  }).sort((a, b) => b.affectedBusinessInstances - a.affectedBusinessInstances || a.featureId.localeCompare(b.featureId))
  let affectedNodes = group.nodes.size
  let participatingNodes: number | null = null
  let nodeRatio: number | null = null
  if (ctx.windowComplete && ctx.windowRecords && features.length) {
    const participants = new Set<string>()
    for (const feature of features) for (const nodeId of ctx.featureNodes.get(feature.featureId) ?? []) participants.add(nodeId)
    participatingNodes = participants.size
    const affectedParticipants = [...group.nodes].filter(nodeId => participants.has(nodeId)).length
    nodeRatio = participatingNodes ? affectedParticipants / participatingNodes : null
    affectedNodes = affectedParticipants
  }
  const versions = [...group.versionStates.values()].map(state => ({
    componentId: state.componentId,
    version: state.version,
    affectedBusinessInstances: state.businessKeys.size,
    firstSeenAt: state.firstSeenAt,
    latest: {
      nodeId: state.latest.record.nodeId,
      ...(state.latest.record.operationId ? { operationId: state.latest.record.operationId } : {}),
      traceId: state.latest.record.traceId,
      outcome: group.executions.get(executionKey(state.latest.record))?.outcome ?? state.latest.outcome,
    },
  })).sort((a, b) => b.affectedBusinessInstances - a.affectedBusinessInstances
    || a.firstSeenAt.localeCompare(b.firstSeenAt) || a.componentId.localeCompare(b.componentId) || a.version.localeCompare(b.version))
  return {
    affectedBusinessInstances: group.businessKeys.size,
    affectedNodes,
    participatingNodes,
    nodeRatio,
    features,
    versions,
    firstSeenVersion: { componentId: group.firstError.componentId, version: group.firstError.version },
    ...(lifecycle.recoveredAt ? { recoveredAt: lifecycle.recoveredAt } : {}),
    recurrenceCount: lifecycle.recurrenceCount,
  }
}

function summarize(group: Group, ctx: ImpactContext): EvidenceProblem {
  const { classification, sample, firstSeenAt, count, nodes, versions } = group
  const lifecycle = lifecycleOf(group.executions)
  return {
    fingerprint: classification.fingerprint, name: sample.name, componentId: sample.componentId, error: classification.error,
    count, nodeIds: [...nodes].sort(), versions: [...versions].sort(), firstSeenAt, lastSeenAt: sample.endedAt,
    latestOperationId: sample.operationId ?? sample.traceId, latestTraceId: sample.traceId,
    status: lifecycle.lifecycle === 'recovered' ? 'recovered' : 'open',
    lifecycle: lifecycle.lifecycle,
    impact: buildImpact(group, ctx, lifecycle),
  }
}

export function evidenceProblems(operations: EvidenceOperation[]): EvidenceProblem[] {
  return problemsFromRecords(operations.flatMap(operation => operation.records))
}

export function problemsFromRecords(records: readonly TelemetryRecord[], context?: ProblemContext): EvidenceProblem[] {
  const ctx = impactContext(context)
  return groupProblems(records, ctx).sorted.map(group => summarize(group, ctx))
}

function projectStep({ name, componentId, version, endedAt, status, traceId, attributes }: TelemetryRecord) {
  const action = attributes?.action
  return { name, componentId, version, endedAt, status, traceId,
    ...(typeof action === 'string' && /^[a-z][a-z0-9._-]{0,95}$/i.test(action) ? { action } : {}) }
}

function projectExecution(records: TelemetryRecord[]): DiagnosticExecution {
  const { nodeId, operationId } = records[0]!
  return {
    nodeId, operationId,
    steps: records.map(record => ({
      ...projectStep(record),
      ...(record.status === 'error' ? { error: failureReason(record) } : {}),
    })),
  }
}

function projectProblem(group: Group, execution: TelemetryRecord[], ctx: ImpactContext): DiagnosticProblem {
  const { sample, classification: { stage, category, cause } } = group
  const outcomes = { failed: 0, recovered: 0, unconfirmed: 0 }
  for (const state of group.executions.values()) outcomes[state.outcome]++
  const start = Math.max(0, Math.min(execution.indexOf(sample) - 3, execution.length - 7))
  const steps = execution.slice(start, start + 7).map(projectStep)
  return {
    ...summarize(group, ctx), stage, category, cause, outcomes,
    sample: {
      nodeId: sample.nodeId, operationId: sample.operationId, traceId: sample.traceId,
      outcome: group.executions.get(executionKey(sample))!.outcome, totalSteps: execution.length, steps,
    },
  }
}

export function diagnosticEvidence(records: readonly TelemetryRecord[]): import('../../../telemetry/contracts/evidence.js').DiagnosticEvidence {
  let first: TelemetryRecord | undefined
  for (const record of records) {
    if (record.status === 'error' && (!first || chronological(record, first) < 0)) first = record
  }
  return first ? { status: 'errors', firstFailure: projectStep(first) }
    : { status: records.length ? 'no-errors' : 'not-found' }
}

export function diagnosticProblems(
  records: readonly TelemetryRecord[],
  includeExecutions = false,
  context?: ProblemContext,
  options?: { limit?: number | null },
) {
  const ctx = impactContext(context)
  const { sorted, executions } = groupProblems(records, ctx)
  for (const execution of executions.values()) execution.sort(chronological)
  const effectiveLimit = options?.limit === undefined ? evidenceItemLimit : options.limit
  const selected = effectiveLimit === null ? sorted : sorted.slice(0, Math.max(0, effectiveLimit))
  const items = selected.map(group => projectProblem(group, executions.get(executionKey(group.sample))!, ctx))
  return {
    items, total: sorted.length, truncated: sorted.length > items.length,
    ...(includeExecutions ? { executions: [...executions.values()].map(projectExecution) } : {}),
  }
}

export function diagnosticProblemByFingerprint(
  records: readonly TelemetryRecord[],
  fingerprint: string,
  context?: ProblemContext,
): DiagnosticProblem | undefined {
  const ctx = impactContext(context)
  const { groups, executions } = groupProblems(records, ctx)
  const group = groups.get(fingerprint)
  if (!group) return undefined
  const execution = executions.get(executionKey(group.sample))!
  execution.sort(chronological)
  return projectProblem(group, execution, ctx)
}

const packageTimelineLimit = 200
const packageBusinessLimit = 100
const packageSnapshotLimit = 20
const packageLogLimit = 50

export function redactDiagnosticLogSummary(message: string): string {
  const cleaned = safeText(message).replace(/\s+/g, ' ').trim()
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned
}

export function problemFingerprintForRecord(record: TelemetryRecord, parent?: TelemetryRecord): string {
  return classify(record, parent).fingerprint
}

export function problemFingerprintsByRecord(records: readonly TelemetryRecord[]): Map<string, string> {
  const failedSpans = new Map<string, TelemetryRecord>()
  for (const record of records) {
    if (record.kind === 'span' && record.status === 'error') {
      failedSpans.set(spanKey(record, record.spanId, record.name), record)
    }
  }
  const map = new Map<string, string>()
  for (const record of records) {
    if (record.status !== 'error' || record.kind === 'snapshot') continue
    const key = `${record.traceId}\u0000${record.componentId}\u0000${record.name}\u0000${record.startedAt}`
    if (map.has(key)) continue
    const parent = record.name === 'operation.failed' && record.parentSpanId
      ? failedSpans.get(spanKey(record, record.parentSpanId, record.attributes?.name))
      : undefined
    map.set(key, classify(record, parent).fingerprint)
  }
  return map
}

export function problemTraceIds(records: readonly TelemetryRecord[], fingerprint: string): string[] {
  const { groups, executions } = groupProblems(records, impactContext())
  const group = groups.get(fingerprint)
  if (!group) return []
  const traces = new Set<string>()
  for (const key of group.executions.keys()) {
    for (const step of executions.get(key) ?? []) traces.add(step.traceId)
  }
  return [...traces].sort()
}

function packageStep(record: TelemetryRecord): DiagnosticPackageStep {
  return {
    startedAt: record.startedAt, endedAt: record.endedAt, name: record.name, componentId: record.componentId, version: record.version,
    nodeId: record.nodeId, ...(record.operationId ? { operationId: record.operationId } : {}), traceId: record.traceId, status: record.status,
    ...(record.status === 'error' ? { error: '[REDACTED]' } : {}),
  }
}

function componentVersions(records: readonly TelemetryRecord[]) {
  const components = new Map<string, Set<string>>()
  for (const record of records) {
    const versions = components.get(record.componentId) ?? new Set<string>()
    versions.add(record.version)
    components.set(record.componentId, versions)
  }
  return [...components].map(([id, versions]) => ({ id, versions: [...versions].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export interface DiagnosticPackageRawLogEntry {
  at: string
  level: string
  process: string
  componentId: string
  traceId?: string
  operationId?: string
  message: string
}

export interface DiagnosticPackageOptions {
  scope: DiagnosticPackage['scope']
  generatedAt: string
  completeness: TelemetryCompleteness
  context?: ProblemContext
  snapshotRecords?: readonly TelemetryRecord[]
  triage?: ProblemTriageState
  logEntries?: readonly DiagnosticPackageRawLogEntry[]
}

export function diagnosticPackage(records: readonly TelemetryRecord[], fingerprint: string, options: DiagnosticPackageOptions): DiagnosticPackage | undefined {
  const ctx = impactContext(options.context)
  const { groups, executions } = groupProblems(records, ctx)
  const group = groups.get(fingerprint)
  if (!group) return undefined
  const affectedSteps: TelemetryRecord[] = []
  for (const key of group.executions.keys()) affectedSteps.push(...(executions.get(key) ?? []))
  affectedSteps.sort(chronological)
  const timeline = affectedSteps.slice(0, packageTimelineLimit).map(packageStep)
  const timelineTruncated = affectedSteps.length > timeline.length
  const lifecycle = lifecycleOf(group.executions)
  const outcomes = { failed: 0, recovered: 0, unconfirmed: 0 }
  for (const state of group.executions.values()) outcomes[state.outcome]++
  const basic = records.filter(record => record.kind !== 'snapshot')
  const scopeNode = 'nodeId' in options.scope ? options.scope.nodeId : undefined
  const scopeComponent = 'componentId' in options.scope ? options.scope.componentId : undefined
  const inScope = (record: TelemetryRecord) => (!scopeNode || record.nodeId === scopeNode)
    && (!scopeComponent || record.componentId === scopeComponent || record.attributes?.componentId === scopeComponent)
  const instances = (ctx.windowInstances.length ? ctx.windowInstances : businessInstances(basic))
    .filter(instance => group.businessKeys.has(businessKey(instance.identity)))
    .map(instance => ({ identity: instance.identity, records: instance.records.filter(inScope) }))
    .filter(instance => instance.records.length)
  const businessInstancesForPackage: DiagnosticPackageBusiness[] = instances.slice(0, packageBusinessLimit).map(instance => {
    const errors = instance.records.filter(record => record.status === 'error').sort(chronological)
    const successes = instance.records.filter(record => record.status === 'ok').sort(chronological)
    return {
      businessId: instance.identity.id, identityKind: instance.identity.kind,
      nodeIds: [...new Set(instance.records.map(record => record.nodeId))].sort(),
      operationIds: [...new Set(instance.records.flatMap(record => record.operationId ? [record.operationId] : []))].sort(),
      traceIds: [...new Set(instance.records.map(record => record.traceId))].sort(),
      components: componentVersions(instance.records),
      ...(errors.length ? { firstFailureAt: errors[0]!.startedAt } : {}),
      ...(successes.length ? { lastSuccessAt: successes.at(-1)!.endedAt } : {}),
    }
  })
  const affectedIds = new Set(affectedSteps.map(record => record.operationId).filter((id): id is string => Boolean(id)))
  const affectedTraces = new Set(affectedSteps.map(record => record.traceId))
  const snapshots = (options.snapshotRecords ?? records.filter(record => record.kind === 'snapshot'))
    .filter(record => (record.operationId && affectedIds.has(record.operationId)) || affectedTraces.has(record.traceId))
  const snapshotItems = snapshots.slice().sort(chronological).reverse().slice(0, packageSnapshotLimit).map(record => ({
    name: record.name, componentId: record.componentId, version: record.version, endedAt: record.endedAt, traceId: record.traceId,
  }))
  const lastSuccess = [...affectedSteps].reverse().find(record => record.status === 'ok' && record.kind !== 'snapshot')
  const instanceRecords = instances.flatMap(instance => instance.records)
  const evidenceGaps: string[] = []
  if (outcomes.unconfirmed) evidenceGaps.push(`存在 ${outcomes.unconfirmed} 个结果未确认的执行`)
  if (!snapshots.length) evidenceGaps.push('未保留诊断快照')
  if (snapshots.length > snapshotItems.length) evidenceGaps.push(`诊断快照摘要仅保留前 ${packageSnapshotLimit} 条`)
  if (timelineTruncated) evidenceGaps.push(`执行时间线仅保留前 ${packageTimelineLimit} 条`)
  if (instances.length > businessInstancesForPackage.length) evidenceGaps.push(`业务实例证据仅保留前 ${packageBusinessLimit} 个`)
  if (!ctx.windowComplete) evidenceGaps.push('影响范围统计缺少完整时间窗口记录')
  const traceSet = new Set(affectedSteps.map(record => record.traceId))
  const logsSection: DiagnosticPackage['logs'] = options.logEntries
    ? (() => {
      const matchedLogs = options.logEntries.filter(entry =>
        (entry.traceId && traceSet.has(entry.traceId)) || (entry.operationId && affectedIds.has(entry.operationId)))
      const items: DiagnosticPackageLogEntry[] = matchedLogs.slice(0, packageLogLimit).map(entry => ({
        at: entry.at,
        level: entry.level,
        process: entry.process,
        componentId: entry.componentId,
        ...(entry.traceId ? { traceId: entry.traceId } : {}),
        ...(entry.operationId ? { operationId: entry.operationId } : {}),
        summary: redactDiagnosticLogSummary(entry.message),
      }))
      return { included: true, count: matchedLogs.length, truncated: matchedLogs.length > items.length, items }
    })()
    : { included: false, reason: '日志与诊断快照分开存储，请使用关联 Trace、诊断 ID 或节点日志入口查看' }
  if (logsSection.included && logsSection.truncated) evidenceGaps.push(`关联日志摘要仅保留前 ${packageLogLimit} 条`)
  return {
    schemaVersion: 1,
    generatedAt: options.generatedAt,
    completeness: options.completeness,
    scope: options.scope,
    problem: {
      fingerprint: group.classification.fingerprint, name: group.sample.name, componentId: group.sample.componentId,
      stage: group.classification.stage, category: group.classification.category, cause: group.classification.cause,
      error: '[REDACTED]',
      firstSeenAt: group.firstSeenAt, lastSeenAt: group.sample.endedAt,
      status: lifecycle.lifecycle === 'recovered' ? 'recovered' : 'open',
      lifecycle: lifecycle.lifecycle,
      ...(options.triage ? { triage: options.triage } : {}),
      outcomes,
      impact: buildImpact(group, ctx, lifecycle),
    },
    businessInstances: businessInstancesForPackage,
    components: componentVersions(instanceRecords.length ? instanceRecords : affectedSteps),
    firstFailure: packageStep(group.firstError),
    ...(lastSuccess ? { lastSuccess: packageStep(lastSuccess) } : {}),
    timeline,
    timelineTruncated,
    traces: [...traceSet].sort(),
    snapshots: { count: snapshots.length, items: snapshotItems, truncated: snapshots.length > snapshotItems.length },
    logs: logsSection,
    evidenceGaps,
    recovery: {
      status: lifecycle.lifecycle,
      ...(lifecycle.recoveredAt ? { recoveredAt: lifecycle.recoveredAt } : {}),
      recurrenceCount: lifecycle.recurrenceCount,
      executions: outcomes,
    },
  }
}
