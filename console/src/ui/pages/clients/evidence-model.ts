// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { EvidenceEnvelope, EvidenceProblem, EvidenceScope, ProblemImpact } from '../../../../../observability/telemetry/contracts/evidence.js'

export interface EvidenceTotals {
  total: number
  truncated: boolean
  observedAt?: string
  scopes: EvidenceScope[]
  reportedTotal: number
}

export function mergeEvidenceTotals(envelopes: readonly EvidenceEnvelope<unknown>[]): EvidenceTotals | undefined {
  if (!envelopes.length) return undefined
  const reportedTotal = envelopes.reduce((sum, envelope) => sum + envelope.total, 0)
  const observed = envelopes.map(envelope => envelope.observedAt).sort()
  return {
    total: reportedTotal,
    reportedTotal,
    truncated: envelopes.some(envelope => envelope.truncated),
    ...(observed.length ? { observedAt: observed[0]! } : {}),
    scopes: envelopes.map(envelope => envelope.scope),
  }
}

export function mergeProblemTotals(envelopes: readonly EvidenceEnvelope<unknown>[], mergedCount: number): EvidenceTotals | undefined {
  const totals = mergeEvidenceTotals(envelopes)
  return totals ? { ...totals, total: mergedCount } : undefined
}

export function evidenceScopeLabel(scope: EvidenceScope): string {
  return [
    scope.nodeId ? `节点 ${scope.nodeId}` : scope.fleet ? '全部可见节点' : '',
    scope.operationId ? `操作 ${scope.operationId}` : '',
    scope.status ? `状态 ${scope.status}` : '',
  ].filter(Boolean).join(' · ')
}

export function mergeProblems(groups: EvidenceProblem[][]): EvidenceProblem[] {
  const merged = new Map<string, EvidenceProblem>()
  for (const item of groups.flat()) {
    const current = merged.get(item.fingerprint)
    if (!current) { merged.set(item.fingerprint, structuredClone(item)); continue }
    const latest = item.lastSeenAt > current.lastSeenAt ? item : current
    current.count += item.count
    current.nodeIds = [...new Set([...current.nodeIds, ...item.nodeIds])].sort()
    current.versions = [...new Set([...current.versions, ...item.versions])].sort()
    current.firstSeenAt = current.firstSeenAt < item.firstSeenAt ? current.firstSeenAt : item.firstSeenAt
    current.lastSeenAt = latest.lastSeenAt
    current.latestOperationId = latest.latestOperationId
    current.latestTraceId = latest.latestTraceId
    current.name = latest.name
    current.error = latest.error
    if (item.status === 'open') current.status = 'open'
    current.impact = mergeProblemImpact(current.impact, item.impact)
    if (current.status === 'recovered') current.lifecycle = 'recovered'
    else if (current.impact.recurrenceCount > 0) current.lifecycle = 'recurrence'
    else if (current.nodeIds.length > 1) current.lifecycle = 'ongoing'
  }
  return [...merged.values()].sort((left, right) => left.status === right.status ? right.lastSeenAt.localeCompare(left.lastSeenAt) : left.status === 'open' ? -1 : 1)
}

function mergeProblemImpact(left: ProblemImpact, right: ProblemImpact): ProblemImpact {
  const features = new Map(left.features.map(feature => [feature.featureId, { ...feature }]))
  for (const feature of right.features) {
    const current = features.get(feature.featureId)
    if (!current) { features.set(feature.featureId, { ...feature }); continue }
    current.affectedBusinessInstances += feature.affectedBusinessInstances
    current.observedBusinessInstances += feature.observedBusinessInstances
    current.failureRatio = current.observedBusinessInstances ? current.affectedBusinessInstances / current.observedBusinessInstances : null
  }
  const versions = new Map(left.versions.map(version => [`${version.componentId}\0${version.version}`, { ...version }]))
  for (const version of right.versions) {
    const key = `${version.componentId}\0${version.version}`
    const current = versions.get(key)
    if (!current) { versions.set(key, { ...version }); continue }
    current.affectedBusinessInstances += version.affectedBusinessInstances
    if (version.firstSeenAt < current.firstSeenAt) { current.firstSeenAt = version.firstSeenAt; current.latest = version.latest }
  }
  const participatingNodes = left.participatingNodes === null || right.participatingNodes === null
    ? null : left.participatingNodes + right.participatingNodes
  const affectedNodes = left.affectedNodes + right.affectedNodes
  const recoveredAt = [left.recoveredAt, right.recoveredAt].filter((value): value is string => Boolean(value)).sort().at(-1)
  return {
    affectedBusinessInstances: left.affectedBusinessInstances + right.affectedBusinessInstances,
    affectedNodes,
    participatingNodes,
    nodeRatio: participatingNodes ? affectedNodes / participatingNodes : null,
    features: [...features.values()],
    versions: [...versions.values()],
    ...(left.firstSeenVersion ?? right.firstSeenVersion ? { firstSeenVersion: left.firstSeenVersion ?? right.firstSeenVersion } : {}),
    ...(recoveredAt ? { recoveredAt } : {}),
    recurrenceCount: left.recurrenceCount + right.recurrenceCount,
  }
}
