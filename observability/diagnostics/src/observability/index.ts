// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { BusinessOperation, EvidenceOperation, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import type { ReleaseEvidenceQuery } from '../../contracts/release-evidence.js'
import { failureRecovered } from './recovery.js'

export { evidenceProblems } from './problems.js'

export function releaseEvidence(release: ReleaseEvidenceQuery, operationIds: Set<string>, records: readonly TelemetryRecord[]): TelemetryRecord[] {
  const targets = new Set(release.targets.map(target => target.nodeId))
  const calls = new Set<string>()
  const serviceCalls = new Set<string>()
  for (const record of records) {
    const historicalScope = release.scopeId ?? release.components.find(item => item.release.componentId === record.componentId)?.release.businessScope?.id
    const taggedRelease = String(record.attributes?.['release.id'])
    if (!record.operationId || !targets.has(record.nodeId) || record.startedAt < release.createdAt
      || taggedRelease !== release.releaseId && taggedRelease !== `${record.componentId}@${record.version}` && (!historicalScope || taggedRelease !== `${historicalScope}@${record.version}`)
      || !release.targets.some(target => target.nodeId === record.nodeId && target.componentId === record.componentId && target.upgrade.operation.version === record.version)) continue
    calls.add(JSON.stringify([record.nodeId, record.traceId, record.operationId]))
    serviceCalls.add(JSON.stringify([record.traceId, record.operationId]))
  }
  return records.filter(record => record.operationId && (operationIds.has(record.operationId)
    || record.startedAt >= release.createdAt && (calls.has(JSON.stringify([record.nodeId, record.traceId, record.operationId]))
      || record.nodeId === 'server' && serviceCalls.has(JSON.stringify([record.traceId, record.operationId])))))
}

const completionObserved = (records: readonly TelemetryRecord[]) => {
  const emitters = new Set<string>()
  const completed = new Set<string>()
  const calls = new Map<string, string>()
  const starts: Array<[string, string]> = []
  for (const record of records) {
    if (record.kind === 'snapshot') continue
    const emitter = JSON.stringify([record.nodeId, record.componentId, record.version])
    emitters.add(emitter)
    const name = record.attributes?.name
    if (record.name === 'operation.started') starts.push([JSON.stringify([emitter, name]), record.startedAt])
    if (record.status !== 'ok') continue
    if (record.name === 'update.completed' || record.kind === 'span' && !record.operationId) completed.add(emitter)
    if (record.name === 'operation.completed' && typeof name === 'string' && name) {
      completed.add(emitter)
      const key = JSON.stringify([emitter, name])
      if (!calls.has(key) || calls.get(key)! < record.endedAt) calls.set(key, record.endedAt)
    }
  }
  return emitters.size > 0 && [...emitters].every(emitter => completed.has(emitter))
    && starts.every(([key, at]) => calls.has(key) && calls.get(key)! >= at)
}

export const evidenceOperations = (records: readonly TelemetryRecord[], observe?: ObserveService): EvidenceOperation[] => {
  if (observe) return observe.runSync('control.observability.derive', { records: records.length }, operation => {
    const evidence = evidenceOperations(records)
    operation.event('control.observability.derived', { records: records.length, operations: evidence.length })
    return evidence
  })
  const groups = new Map<string, TelemetryRecord[]>()
  for (const record of records) {
    const key = record.operationId ?? record.traceId
    const group = groups.get(key) ?? []
    group.push(record)
    groups.set(key, group)
  }
  return [...groups.entries()].map(([operationId, values]) => {
    values.sort((a, b) => a.endedAt.localeCompare(b.endedAt))
    const firstFailureIndex = values.findIndex(record => record.status === 'error' && record.kind !== 'snapshot')
    const firstFailure = firstFailureIndex < 0 ? undefined : values[firstFailureIndex]
    const recovered = values.filter(record => record.status === 'error' && record.kind !== 'snapshot').every(record => failureRecovered(record, values))
    const lastSuccess = values.slice(0, firstFailureIndex < 0 ? values.length : firstFailureIndex).filter(record => record.status === 'ok').at(-1)
    const components = new Map(values.map(record => [record.componentId, record.version]))
    return {
      operationId, nodeId: values[0].nodeId, status: firstFailure ? recovered ? 'recovered' : 'failed' : completionObserved(values) ? 'completed' : 'pending-confirmation',
      startedAt: values.reduce((earliest, record) => record.startedAt < earliest ? record.startedAt : earliest, values[0].startedAt), endedAt: values.at(-1)!.endedAt,
      traceIds: [...new Set(values.map(record => record.traceId))],
      components: [...components].map(([id, version]) => ({ id, version })),
      ...(lastSuccess ? { lastSuccess: { name: lastSuccess.name, endedAt: lastSuccess.endedAt, componentId: lastSuccess.componentId, version: lastSuccess.version } } : {}),
      ...(firstFailure ? { firstFailure: { name: firstFailure.name, startedAt: firstFailure.startedAt, componentId: firstFailure.componentId, version: firstFailure.version, error: firstFailure.error } } : {}),
      ...(values.findLast(record => record.kind === 'snapshot') ? { snapshot: values.findLast(record => record.kind === 'snapshot') } : {}),
      records: values,
    } satisfies EvidenceOperation
  }).sort((a, b) => b.endedAt.localeCompare(a.endedAt))
}

export const businessOperations = (records: readonly TelemetryRecord[]): BusinessOperation[] => evidenceOperations(records.filter(record => record.operationId)).map(operation => {
  const spans = operation.records.filter(record => record.kind === 'span' && record.attributes?.['operation.id'] === operation.operationId)
  const business = spans.filter(record => typeof record.attributes?.['business.scope'] === 'string' && record.attributes['business.scope'])
  const root = business.find(record => record.attributes?.['component.role'] === 'client') ?? business[0] ?? spans[0]
  const started = operation.records.find(record => record.name === 'operation.started')
  const action = root?.name ?? String(started?.attributes?.name ?? operation.records[0].name)
  const outcome = root?.attributes && Object.fromEntries(Object.entries(root.attributes)
    .filter(([key]) => key.startsWith('result.')).map(([key, value]) => [key.slice(7), value]))
  const milestones = operation.records.filter(record => record.kind === 'event' && !record.name.startsWith('operation.')).map(record => ({
    name: record.name, at: record.startedAt, ...(record.attributes ? { attributes: record.attributes } : {}),
  }))
  return {
    operationId: operation.operationId, action, nodeId: operation.nodeId, status: operation.status,
    startedAt: operation.startedAt, endedAt: operation.endedAt, traceIds: operation.traceIds,
    components: operation.components, milestones, ...(outcome && Object.keys(outcome).length ? { outcome } : {}),
    ...(operation.lastSuccess ? { lastSuccess: operation.lastSuccess } : {}),
    ...(operation.firstFailure ? { firstFailure: operation.firstFailure } : {}),
  }
})
