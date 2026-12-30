// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { TelemetryRecord } from '../../telemetry/contracts/evidence.js'
import type { FeatureOutcome, FeatureAnalysisSummary } from '../contracts/feature-summary.js'
import type { BusinessAnalysis, BusinessIdentity, FeatureActor, FeatureTrigger } from '../contracts/feature-analysis.js'

export type { FeatureOutcome, FeatureAnalysisSummary } from '../contracts/feature-summary.js'
export type { BusinessAnalysis, BusinessIdentity, FeatureActor, FeatureTrigger, ReachedFeatureCheckpoint, FeatureComponentVersions } from '../contracts/feature-analysis.js'

export interface FeatureCheckpointContract {
  name: string
  event: string
  attributes?: Record<string, string | number | boolean>
}

export interface FeatureOperationContract {
  name: string
  componentId: string
  terminal: 'ok' | 'error'
  checkpoints: FeatureCheckpointContract[]
  parent?: { name: string; componentId: string }
}

export interface FeaturePathContract {
  id: string
  sources: Array<{ file: string; scenario: string }>
  actor: FeatureActor
  trigger: FeatureTrigger
  outcome: Exclude<FeatureOutcome, 'unmatched'>
  operations: FeatureOperationContract[]
}

export interface FeatureContract { id: string; paths: FeaturePathContract[] }
export interface FeatureCatalog { schema: 1; revision: string; features: FeatureContract[] }

export interface ObservedFeaturePath {
  featureId: string
  actor: FeatureActor
  trigger: FeatureTrigger
  outcome: Exclude<FeatureOutcome, 'unmatched'>
  operations: FeatureOperationContract[]
}

export interface BusinessInstance {
  identity: BusinessIdentity
  records: TelemetryRecord[]
}

const sensitiveFeatureKey = /(?:authorization|cookie|password|passwd|secret|token|prompt|api[_-]?key|private[_-]?key|credential|passphrase|payload|transcript|jwt|bearer|signature|username|email)/i
const sensitivePayloadKey = /^(?:body|content|text|message|note)$|(?:^|[._-])(?:request|response|error|payload|prompt|input|output|body|content)[._-](?:body|content|text|message|note)(?:$|[._-])/i
const sensitiveCamelSuffix = /(?:Body|Content|Text|Message)$/
export const isSensitiveFeatureKey = (value: string) => sensitiveFeatureKey.test(value)
  || sensitivePayloadKey.test(value) || sensitiveCamelSuffix.test(value)

const attributeIdentityKeys = ['business.instance.id', 'rollout.id', 'update.transaction.id', 'update.plan_id', 'deployment.plan_id', 'change-set.id', 'component.operation.id',
  'execution.request.id', 'execution.id', 'execution.operation.id', 'execution.business.operation.id', 'request.id', 'execution.operationKey'] as const
const token = (kind: string, id: string) => `${kind}\u0000${id}`

export function businessIdentityTokens(record: TelemetryRecord): BusinessIdentity[] {
  const identities: BusinessIdentity[] = []
  if (record.rolloutId) identities.push({ kind: 'rolloutId', id: record.rolloutId })
  if (record.transactionId) identities.push({ kind: 'transactionId', id: record.transactionId })
  for (const key of attributeIdentityKeys) {
    const value = record.attributes?.[key]
    if (typeof value === 'string' && value) identities.push({ kind: key, id: value })
  }
  if (record.operationId) identities.push({ kind: 'operationId', id: record.operationId })
  if (!identities.length) identities.push({ kind: 'traceId', id: record.traceId })
  return identities
}

const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const identityPriority = new Map<string, number>([
  'business.instance.id', 'rolloutId', 'rollout.id', 'transactionId', 'update.transaction.id', 'update.plan_id', 'deployment.plan_id', 'change-set.id', 'component.operation.id',
  'execution.request.id', 'execution.id', 'execution.business.operation.id', 'execution.operation.id', 'request.id', 'execution.operationKey', 'operationId', 'traceId',
].map((kind, index) => [kind, index]))
const priorityOf = (kind: string) => identityPriority.get(kind) ?? -1
const preferredIdentity = (identitiesList: readonly (readonly BusinessIdentity[])[]): BusinessIdentity => {
  let best: BusinessIdentity | undefined
  let bestPriority = Number.POSITIVE_INFINITY
  for (const identities of identitiesList) {
    for (const identity of identities) {
      const priority = priorityOf(identity.kind)
      if (!best || priority < bestPriority || (priority === bestPriority && compareAscii(identity.id, best.id) < 0)) {
        best = identity
        bestPriority = priority
      }
    }
  }
  return best!
}

export function businessInstances(records: readonly TelemetryRecord[]): BusinessInstance[] {
  const count = records.length
  if (!count) return []
  const parents = new Int32Array(count)
  const strong = new Uint8Array(count)
  const recordTokens: BusinessIdentity[][] = new Array(count)
  for (let index = 0; index < count; index++) {
    parents[index] = index
    const tokens = businessIdentityTokens(records[index]!)
    recordTokens[index] = tokens
    for (const identity of tokens) {
      if (identity.kind !== 'operationId' && identity.kind !== 'traceId') {
        strong[index] = 1
        break
      }
    }
  }
  const find = (index: number): number => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]!]!
      index = parents[index]!
    }
    return index
  }
  const join = (left: number, right: number) => {
    left = find(left); right = find(right)
    if (left === right) return
    parents[right] = left
    strong[left] = strong[left]! | strong[right]!
  }
  const owners = new Map<string, number>()
  const traceIndices = new Map<string, number[]>()
  for (let index = 0; index < count; index++) {
    for (const identity of recordTokens[index]!) {
      const key = token(identity.kind, identity.id)
      const owner = owners.get(key)
      if (owner === undefined) owners.set(key, index)
      else join(owner, index)
    }
    const traceId = records[index]!.traceId
    const indices = traceIndices.get(traceId)
    if (indices) indices.push(index)
    else traceIndices.set(traceId, [index])
  }
  for (const indices of traceIndices.values()) {
    if (indices.length < 2) continue
    const clusters = new Map<number, number[]>()
    for (const index of indices) {
      const root = find(index)
      const members = clusters.get(root)
      if (members) members.push(index)
      else clusters.set(root, [index])
    }
    if (clusters.size < 2) continue
    let target: number | undefined
    let strongCount = 0
    for (const root of clusters.keys()) {
      if (strong[root]) { target = root; strongCount++ }
    }
    if (strongCount !== 1 || target === undefined) continue
    const strongMembers = clusters.get(target)!
    const strongSpanIds = new Set<string>()
    const strongParents = new Set<string>()
    for (const index of strongMembers) {
      const record = records[index]!
      strongSpanIds.add(record.spanId)
      if (record.parentSpanId) strongParents.add(record.parentSpanId)
    }
    for (const [root, members] of clusters) {
      if (root === target) continue
      const linked = members.some(index => {
        const record = records[index]!
        return (record.parentSpanId !== undefined && strongSpanIds.has(record.parentSpanId)) || strongParents.has(record.spanId)
      })
      if (linked) join(target, root)
    }
  }
  const groups = new Map<number, { records: TelemetryRecord[]; tokens: BusinessIdentity[][] }>()
  for (let index = 0; index < count; index++) {
    const root = find(index)
    let group = groups.get(root)
    if (!group) {
      group = { records: [], tokens: [] }
      groups.set(root, group)
    }
    group.records.push(records[index]!)
    group.tokens.push(recordTokens[index]!)
  }
  const result: BusinessInstance[] = []
  for (const group of groups.values()) {
    group.records.sort((a, b) => compareAscii(a.startedAt, b.startedAt) || compareAscii(a.endedAt, b.endedAt))
    result.push({ identity: preferredIdentity(group.tokens), records: group.records })
  }
  return result
}

export function normalizedFeatureOperation(operation: FeatureOperationContract): FeatureOperationContract {
  return { name: operation.name, componentId: operation.componentId, terminal: operation.terminal,
    checkpoints: operation.checkpoints.map(point => ({ name: point.name, event: point.event })),
    ...(operation.parent ? { parent: operation.parent } : {}) }
}

export function featurePathId(featureId: string, path: Omit<FeaturePathContract, 'id' | 'sources'>): string {
  return createHash('sha256').update(JSON.stringify({ featureId, ...path, operations: path.operations.map(normalizedFeatureOperation) })).digest('hex').slice(0, 16)
}

function indexEvidence(records: readonly TelemetryRecord[]) {
  const spans = new Map<string, TelemetryRecord>()
  const events = new Map<string, TelemetryRecord[]>()
  for (const record of records) {
    if (record.kind === 'span') spans.set(token(record.traceId, record.spanId), record)
    if (record.kind !== 'event' || !record.parentSpanId) continue
    const key = token(record.traceId, record.parentSpanId)
    const group = events.get(key) ?? []
    group.push(record)
    events.set(key, group)
  }
  return (expected: FeatureOperationContract): Array<{ points: BusinessAnalysis['reachedCheckpoints']; span: TelemetryRecord }> => {
    const matched: Array<{ points: BusinessAnalysis['reachedCheckpoints']; span: TelemetryRecord }> = []
    for (const span of spans.values()) {
      if (span.name !== expected.name || span.componentId !== expected.componentId || span.status !== expected.terminal) continue
      if (expected.parent) {
        const parent = span.parentSpanId && spans.get(token(span.traceId, span.parentSpanId))
        if (!parent || parent.name !== expected.parent.name || parent.componentId !== expected.parent.componentId) continue
      }
      const own = events.get(token(span.traceId, span.spanId))
      if (!own) continue
      const points = expected.checkpoints.flatMap(point => {
        const match = own.find(record => record.operationId === span.operationId && record.componentId === span.componentId
          && record.name === point.event && Object.entries(point.attributes ?? {}).every(([key, value]) => record.attributes?.[key] === value))
        return match ? [{ name: point.name, event: point.event, componentId: span.componentId, at: match.startedAt }] : []
      })
      if (points.length === expected.checkpoints.length) matched.push({ points, span })
    }
    return matched.sort((left, right) => compareAscii(left.span.startedAt, right.span.startedAt)
      || compareAscii(left.span.endedAt, right.span.endedAt) || compareAscii(left.span.traceId, right.span.traceId))
  }
}

function indexCatalogRoots(catalog: FeatureCatalog) {
  const byRoot = new Map<string, Set<FeatureContract>>()
  for (const feature of catalog.features) {
    for (const path of feature.paths) {
      const root = path.operations[0]
      if (!root) continue
      const key = token(root.componentId, root.name)
      const set = byRoot.get(key)
      if (set) set.add(feature)
      else byRoot.set(key, new Set([feature]))
    }
  }
  return byRoot
}

function candidateFeatures(records: readonly TelemetryRecord[], rootIndex: Map<string, Set<FeatureContract>>) {
  const matched = new Set<FeatureContract>()
  for (const record of records) {
    const rootName = record.kind === 'span'
      ? record.name
      : record.kind === 'event' && (record.name === 'operation.started' || record.name === 'operation.completed' || record.name === 'operation.failed')
        && typeof record.attributes?.name === 'string'
        ? record.attributes.name
        : undefined
    if (!rootName) continue
    const features = rootIndex.get(token(record.componentId, rootName))
    if (!features) continue
    for (const feature of features) matched.add(feature)
  }
  return [...matched]
}

const components = (records: readonly TelemetryRecord[]) => [...records.reduce((map, record) => {
  const versions = map.get(record.componentId) ?? new Set<string>(); versions.add(record.version); map.set(record.componentId, versions); return map
}, new Map<string, Set<string>>())].map(([id, versions]) => ({ id, versions: [...versions].sort(compareAscii) })).sort((a, b) => compareAscii(a.id, b.id))

export function matchesFeatureComponent(analysis: BusinessAnalysis, componentId?: string, version?: string) {
  return (!componentId && !version) || analysis.components.some(component =>
    (!componentId || component.id === componentId) && (!version || component.versions.includes(version)))
}

export function analyzeGroupedBusinessInstances(instances: readonly BusinessInstance[], catalog: FeatureCatalog): BusinessAnalysis[] {
  const rootIndex = indexCatalogRoots(catalog)
  return instances.map(instance => {
    const candidates = candidateFeatures(instance.records, rootIndex)
    const match = candidates.length ? indexEvidence(instance.records) : undefined
    type PathAttempt = { feature: FeatureContract; path: FeaturePathContract; reached: BusinessAnalysis['reachedCheckpoints']; rootSpan: TelemetryRecord; spans: TelemetryRecord[]; attemptAt: number; order: number }
    const allMatches: PathAttempt[] = []
    const matches: PathAttempt[] = []
    const errorRecords = instance.records.filter(record => record.status === 'error' && record.kind !== 'snapshot')
    const hasErrors = errorRecords.length > 0
    const attemptKey = (span: TelemetryRecord) => token(span.traceId, span.spanId)
    const spanOrder = new Map<string, number>()
    for (const [index, record] of instance.records.entries()) if (record.kind === 'span') spanOrder.set(attemptKey(record), index)
    const chooseLatestAttempt = (entries: PathAttempt[]) => {
      const groups = new Map<string, PathAttempt[]>()
      for (const entry of entries) {
        const key = attemptKey(entry.rootSpan)
        const group = groups.get(key) ?? []
        group.push(entry); groups.set(key, group)
      }
      const resolved = [...groups.values()].map(group => {
        const outcomes = new Set(group.map(entry => entry.path.outcome))
        if (outcomes.has('failed')) return group.find(entry => entry.path.outcome === 'failed')!
        if (outcomes.has('completed') && outcomes.has('recovered')) {
          return group.find(entry => entry.path.outcome === (hasErrors ? 'recovered' : 'completed')) ?? group[0]!
        }
        if (outcomes.has('recovered')) return group.find(entry => entry.path.outcome === 'recovered')!
        return group.find(entry => entry.path.outcome === 'completed') ?? group[0]!
      })
      return [...resolved].sort((left, right) => left.attemptAt - right.attemptAt || left.order - right.order).at(-1)!
    }
    for (const feature of candidates) {
      const attempts = feature.paths.flatMap(path => {
        const matchedOperations = path.operations.map(operation => match!(operation))
        if (matchedOperations.some(list => !list.length)) return []
        const roots = matchedOperations[0]!
        const entries: PathAttempt[] = []
        for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
          const rootResult = roots[rootIndex]!
          const rootSpan = rootResult.span
          const rootStart = Date.parse(rootSpan.startedAt)
          const upper = rootIndex + 1 < roots.length ? Date.parse(roots[rootIndex + 1]!.span.startedAt) : Number.POSITIVE_INFINITY
          const chosen = [rootResult]
          let complete = true
          for (let operationIndex = 1; operationIndex < matchedOperations.length; operationIndex++) {
            const picked = matchedOperations[operationIndex]!.find(result => {
              const startedAt = Date.parse(result.span.startedAt)
              return startedAt >= rootStart && startedAt < upper
            })
            if (!picked) { complete = false; break }
            chosen.push(picked)
          }
          if (!complete) continue
          const spans = chosen.map(result => result.span)
          const reached = chosen.flatMap(result => result.points)
          const attemptAt = Date.parse(rootSpan.startedAt)
          entries.push({ feature, path, reached, rootSpan, spans, attemptAt, order: spanOrder.get(attemptKey(rootSpan)) ?? Number.MAX_SAFE_INTEGER })
        }
        return entries
      })
      allMatches.push(...attempts)
      if (attempts.length) matches.push(chooseLatestAttempt(attempts))
    }
    const selected = matches.length === 1 ? matches[0] : undefined
    const belongsToSpan = (record: TelemetryRecord, span: TelemetryRecord) => record.traceId === span.traceId
      && record.operationId === span.operationId
      && (record.spanId === span.spanId || record.parentSpanId === span.spanId || span.parentSpanId === record.spanId)
    const failedAttempts = allMatches.filter(entry => entry.path.outcome === 'failed')
    const failedPathSpans = failedAttempts
      .filter(entry => !errorRecords.some(record => entry.spans.some(span => belongsToSpan(record, span))))
      .map(entry => entry.rootSpan)
    const failures = [...errorRecords, ...failedPathSpans].sort((a, b) => compareAscii(a.startedAt, b.startedAt) || compareAscii(a.endedAt, b.endedAt))
    const successes = instance.records.filter(record => record.status === 'ok' && record.kind !== 'snapshot'
      && !failedAttempts.some(entry => belongsToSpan(record, entry.rootSpan))).sort((a, b) => compareAscii(a.endedAt, b.endedAt))
    const ended = new Set(instance.records.filter(record => record.name === 'operation.completed' || record.name === 'operation.failed').map(record => record.operationId))
    const lifecyclePending = instance.records.some(record => record.name === 'operation.started' && !ended.has(record.operationId))
    const status: FeatureOutcome = selected ? selected.path.outcome
      : candidates.length ? lifecyclePending ? 'pending' : 'unmatched' : lifecyclePending ? 'pending' : 'unmatched'
    const rootOperationKeys = new Set(candidates.flatMap(feature => feature.paths
      .map(candidatePath => candidatePath.operations[0])
      .filter((operation): operation is NonNullable<typeof operation> => operation !== undefined)
      .map(operation => token(operation.componentId, operation.name))))
    const rootObserved = rootOperationKeys.size > 0 && instance.records.some(record => {
      if (record.kind === 'span') return rootOperationKeys.has(token(record.componentId, record.name))
      if (record.kind === 'event' && record.name === 'operation.started' && typeof record.attributes?.name === 'string') {
        return rootOperationKeys.has(token(record.componentId, record.attributes.name))
      }
      return false
    })
    const identityAliases = [...new Map(instance.records.flatMap(record => businessIdentityTokens(record))
      .map(identity => [token(identity.kind, identity.id), identity] as const)).values()]
    const reachedCheckpoints = selected?.reached ?? []
    const latestIsoTimestamp = (values: readonly string[], fallback: string) => {
      let best = fallback
      let bestMs = Date.parse(fallback)
      for (const value of values) {
        const ms = Date.parse(value)
        if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
          best = value
          bestMs = ms
        }
      }
      return best
    }
    const concludedAt = selected
      ? latestIsoTimestamp(
        [...selected.spans.map(span => span.endedAt), ...selected.reached.map(point => point.at)],
        selected.rootSpan.endedAt,
      )
      : undefined
    const primaryRecord = selected?.rootSpan ?? instance.records[0]
    const unmatchedOperations = !selected && candidates.length
      ? [...new Map(candidates.flatMap(feature => feature.paths.flatMap(candidatePath => candidatePath.operations
        .filter(operation => !match!(operation).length).map(operation => [token(operation.componentId, operation.name), { name: operation.name, componentId: operation.componentId }] as const)))).values()]
      : []
    return {
      businessId: instance.identity.id, identityKind: instance.identity.kind,
      ...(selected ? { featureId: selected.feature.id, pathId: selected.path.id, actor: selected.path.actor, trigger: selected.path.trigger } : candidates.length === 1 ? { featureId: candidates[0].id } : {}),
      status, startedAt: instance.records[0].startedAt, endedAt: instance.records.reduce((latest, record) => record.endedAt > latest ? record.endedAt : latest, instance.records[0].endedAt),
      ...(concludedAt ? { concludedAt } : {}),
      reachedCheckpoints, components: components(instance.records),
      primaryComponent: { id: primaryRecord.componentId, version: primaryRecord.version },
      nodeIds: [...new Set(instance.records.map(record => record.nodeId))].sort(compareAscii),
      traceIds: [...new Set(instance.records.map(record => record.traceId))].sort(compareAscii),
      ...(successes.length ? { lastSuccess: { name: successes.at(-1)!.name, endedAt: successes.at(-1)!.endedAt, componentId: successes.at(-1)!.componentId, version: successes.at(-1)!.version,
        traceId: successes.at(-1)!.traceId, ...(successes.at(-1)!.operationId ? { operationId: successes.at(-1)!.operationId } : {}) } } : {}),
      ...(failures.length ? { firstFailure: { name: failures[0].name, startedAt: failures[0].startedAt, endedAt: failures[0].endedAt, componentId: failures[0].componentId, version: failures[0].version, error: failures[0].error,
        traceId: failures[0].traceId, ...(failures[0].operationId ? { operationId: failures[0].operationId } : {}) } } : {}),
      ...(unmatchedOperations.length ? { unmatchedOperations } : {}),
      rootObserved,
      identityAliases,
    }
  }).sort((a, b) => compareAscii(b.endedAt, a.endedAt))
}

export function analyzeBusinessInstances(records: readonly TelemetryRecord[], catalog: FeatureCatalog): BusinessAnalysis[] {
  return analyzeGroupedBusinessInstances(businessInstances(records), catalog)
}

export function summarizeFeatures(analyses: BusinessAnalysis[], include: readonly FeatureContract[] = []): FeatureAnalysisSummary[] {
  const groups = new Map<string, BusinessAnalysis[]>()
  for (const feature of include) groups.set(feature.id, [])
  for (const analysis of analyses) if (analysis.featureId) { const group = groups.get(analysis.featureId) ?? []; group.push(analysis); groups.set(analysis.featureId, group) }
  return [...groups].map(([featureId, values]) => {
    const outcomes = { completed: 0, failed: 0, recovered: 0, pending: 0, unmatched: 0 }
    const paths = new Map<string, number>(), failures = new Map<string, number>(), versions = new Map<string, number>()
    const unmatched = new Map<string, number>()
    for (const value of values) {
      outcomes[value.status]++
      if (value.pathId) paths.set(value.pathId, (paths.get(value.pathId) ?? 0) + 1)
      if (value.firstFailure) { const key = token(value.firstFailure.componentId, value.firstFailure.name); failures.set(key, (failures.get(key) ?? 0) + 1) }
      if (value.status === 'unmatched') for (const operation of value.unmatchedOperations ?? []) {
        const key = token(operation.componentId, operation.name); unmatched.set(key, (unmatched.get(key) ?? 0) + 1)
      }
      for (const component of value.components) for (const version of component.versions) { const key = token(component.id, version); versions.set(key, (versions.get(key) ?? 0) + 1) }
    }
    const decided = outcomes.completed + outcomes.failed + outcomes.recovered
    const stageRows = (source: Map<string, number>) => [...source].map(([key, observed]) => {
      const [componentId, name] = key.split('\u0000'); return { name, componentId, observed }
    }).sort((a, b) => b.observed - a.observed || a.name.localeCompare(b.name))
    return { featureId, observed: values.length, outcomes, confirmed: decided,
      confirmationRate: values.length ? decided / values.length : null,
      completionRate: decided ? outcomes.completed / decided : null,
      paths: [...paths].map(([pathId, observed]) => ({ pathId, observed })).sort((a, b) => b.observed - a.observed || a.pathId.localeCompare(b.pathId)),
      failureStages: stageRows(failures),
      unmatchedStages: stageRows(unmatched),
      versions: [...versions].map(([key, observed]) => { const [componentId, version] = key.split('\u0000'); return { componentId, version, observed } }).sort((a, b) => b.observed - a.observed || a.componentId.localeCompare(b.componentId) || a.version.localeCompare(b.version)),
    }
  }).sort((a, b) => b.observed - a.observed || a.featureId.localeCompare(b.featureId))
}

export function checkedFeatureCatalog(value: unknown): FeatureCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid feature catalog')
  const raw = value as Record<string, unknown>
  if (raw.schema !== 1 || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision) || !Array.isArray(raw.features)) throw new Error('invalid feature catalog')
  const features = raw.features as FeatureContract[]
  const featureIds = new Set<string>(), pathIds = new Set<string>()
  for (const feature of features) {
    if (!feature || !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(feature.id) || featureIds.has(feature.id) || !Array.isArray(feature.paths) || !feature.paths.length) throw new Error('invalid feature catalog feature')
    featureIds.add(feature.id)
    for (const path of feature.paths) {
      if (!path || !/^[a-f0-9]{16}$/.test(path.id) || pathIds.has(path.id) || !Array.isArray(path.sources) || !path.sources.length
        || path.sources.some(source => !source || typeof source.file !== 'string' || !source.file || typeof source.scenario !== 'string' || !source.scenario)
        || !['user', 'admin', 'system'].includes(path.actor) || !['interactive', 'automatic', 'recovery'].includes(path.trigger)
        || !['completed', 'failed', 'recovered', 'pending'].includes(path.outcome) || !Array.isArray(path.operations) || !path.operations.length) throw new Error('invalid feature catalog path')
      pathIds.add(path.id)
      const { id: _id, sources: _sources, ...contract } = path
      if (featurePathId(feature.id, contract) !== path.id) throw new Error('invalid feature catalog path identity')
      for (const operation of path.operations) {
        if (!operation.name || !operation.componentId || !['ok', 'error'].includes(operation.terminal)
          || operation.parent && (!operation.parent.name || !operation.parent.componentId)
          || !Array.isArray(operation.checkpoints) || !operation.checkpoints.length) throw new Error('invalid feature catalog operation')
        for (const point of operation.checkpoints) {
          if (!point?.name || !point.event || point.attributes && (typeof point.attributes !== 'object' || Array.isArray(point.attributes)
            || Object.values(point.attributes).some(value => !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)))) throw new Error('invalid feature catalog checkpoint')
          if ([point.name, point.event, ...Object.keys(point.attributes ?? {}), ...Object.values(point.attributes ?? {}).map(String)].some(isSensitiveFeatureKey)) {
            throw new Error('feature catalog checkpoint may not assert sensitive data')
          }
        }
      }
    }
  }
  const body = { schema: 1 as const, features }
  if (createHash('sha256').update(JSON.stringify(body)).digest('hex') !== raw.revision) throw new Error('feature catalog revision mismatch')
  return { schema: 1, revision: raw.revision, features }
}

export function featureCatalog(features: FeatureContract[]): FeatureCatalog {
  const sorted = features.map(feature => ({ id: feature.id, paths: [...feature.paths].sort((a, b) => a.id.localeCompare(b.id)) })).sort((a, b) => a.id.localeCompare(b.id))
  return { schema: 1, revision: createHash('sha256').update(JSON.stringify({ schema: 1, features: sorted })).digest('hex'), features: sorted }
}
