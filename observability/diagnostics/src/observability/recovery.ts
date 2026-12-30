// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'

function sameAction(failure: TelemetryRecord, completion: TelemetryRecord): boolean {
  const name = failure.name === 'operation.failed' ? failure.attributes?.name : failure.kind === 'span' ? failure.name : undefined
  if (typeof name !== 'string' || name !== completion.attributes?.name) return false
  const action = failure.attributes?.action
  if (action !== completion.attributes?.action || failure.attributes?.['dependency.target'] !== completion.attributes?.['dependency.target']) return false
  return name !== 'plugin.dependency.call' || typeof action === 'string' && !!action && !!failure.attributes?.['dependency.target']
}

export const failureRecoveryRecords = (failure: TelemetryRecord, records: readonly TelemetryRecord[]) => records.filter(record => {
  if (!(record.status === 'ok' && record.kind !== 'snapshot' && record.nodeId === failure.nodeId && record.componentId === failure.componentId)) return false
  if (!(Date.parse(record.endedAt) > Date.parse(failure.endedAt))) return false
  if (!(failure.operationId ? record.operationId === failure.operationId : !record.operationId && record.traceId === failure.traceId)) return false
  const sameVersionCompletion = record.version === failure.version && (
    record.name === 'operation.completed' && sameAction(failure, record)
    || failure.name === 'update.failed' && record.name === 'update.rolled-back'
    || failure.name === 'process.exited' && record.name === 'process.ready' && typeof record.attributes?.childPid === 'number' && record.attributes.childPid > 0
      && record.attributes.childPid !== failure.attributes?.childPid
  )
  const rolledBack = record.name === 'update.rolled-back' && record.attributes?.failedVersion === failure.version
    && typeof record.attributes?.rollbackOperationId === 'string'
    && (failure.name === 'plugin.release' || failure.name === 'operation.failed' && failure.attributes?.name === 'plugin.release')
  return sameVersionCompletion || rolledBack
}).sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt))

export const failureRecovered = (failure: TelemetryRecord, records: readonly TelemetryRecord[]) =>
  failureRecoveryRecords(failure, records).length > 0
