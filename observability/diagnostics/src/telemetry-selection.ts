// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { controlBrowserObservationNodeId, type ObservationRecordReader, type TelemetryReadWindow, type TelemetryRecord, type TelemetryScope } from '../../telemetry/contracts/evidence.js'
import { telemetryNodeVisible, type DiagnosticVisibility } from './diagnostic-visibility.js'

type TelemetryReadScope = TelemetryScope & TelemetryReadWindow
type WindowReader = ObservationRecordReader['readWindow']

const telemetryRecordFilter = (scope: TelemetryReadScope, visible: DiagnosticVisibility, nodeTraceIds: ReadonlySet<string>, includeBrowser = true) => {
  const { nodeId, nodeIds, componentId, version, traceId, action, extensionType } = scope
  const scopedNodes = nodeId ? new Set([nodeId]) : nodeIds?.length ? new Set(nodeIds) : undefined
  const since = scope.since === undefined ? undefined : Date.parse(scope.since)
  const until = scope.until === undefined ? undefined : Date.parse(scope.until)
  return (record: TelemetryRecord) => {
    if (record.nodeId === controlBrowserObservationNodeId && !includeBrowser && nodeId !== controlBrowserObservationNodeId) return false
    if (!telemetryNodeVisible(record.nodeId, visible)) return false
    if (scopedNodes && !scopedNodes.has(record.nodeId) && !(record.nodeId === 'server' && nodeTraceIds.has(record.traceId))) return false
    if (componentId && record.componentId !== componentId && record.attributes?.componentId !== componentId) return false
    if (version && record.version !== version && record.attributes?.version !== version) return false
    if (extensionType && record.attributes?.extensionType !== extensionType) return false
    if (action && record.attributes?.action !== action) return false
    if (traceId && record.traceId !== traceId) return false
    if (scope.status && record.status !== scope.status) return false
    if (since !== undefined || until !== undefined) {
      const startedAt = Date.parse(record.startedAt)
      if (!Number.isFinite(startedAt) || (since !== undefined && startedAt < since) || (until !== undefined && startedAt >= until)) return false
    }
    return true
  }
}

export async function readTelemetryScope(read: WindowReader, scope: TelemetryReadScope, visible: DiagnosticVisibility,
  purpose: 'query' | 'metrics', limit?: number) {
  const { nodeId, nodeIds, traceId, since, until, status } = scope
  const scopedNodes = nodeId ? new Set([nodeId]) : nodeIds?.length ? new Set(nodeIds) : undefined
  const serverOnly = Boolean(scopedNodes && scopedNodes.size === 1 && scopedNodes.has('server'))
  const window: TelemetryReadWindow = {
    traceId, since, until, status,
    ...(scopedNodes ? { nodeIds: visible.groupScoped || serverOnly ? [...scopedNodes] : [...new Set([...scopedNodes, 'server'])] } : {}),
  }
  if (visible.groupScoped || ((!scopedNodes || serverOnly) && purpose === 'query')) {
    const records = await read(window, telemetryRecordFilter(scope, visible, new Set()), limit)
    return { stored: records, records }
  }

  const stored = await read(window, record => (!traceId || record.traceId === traceId)
    && (record.nodeId === 'server' || (scopedNodes ? scopedNodes.has(record.nodeId) : visible.nodes.has(record.nodeId))))
  const membership = new Set(scopedNodes ? stored.filter(record => scopedNodes.has(record.nodeId)).map(record => record.traceId) : [])
  const matches = stored.filter(telemetryRecordFilter(scope, visible, membership, purpose === 'query'))
  return { stored, records: limit === undefined ? matches : matches.slice(-limit) }
}
