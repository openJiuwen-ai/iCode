// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

export function deploymentJournal(directory: string) {
  const journal = operationJournal(directory)
  const pending = new Map<string, TelemetryRecord>()
  let successfulFetches = 0
  return {
    record(record: TelemetryRecord) {
      if (record.attributes?.name === 'artifact.npm.fetch' && record.parentSpanId) {
        const id = record.parentSpanId
        if (record.name === 'operation.started') {
          pending.set(id, record)
          return
        }
        const start = pending.get(id)
        pending.delete(id)
        if (record.name === 'operation.completed' && record.status === 'ok') return
        if (start) journal.record(start)
      }
      if (record.status === 'ok') {
        if (record.name === 'artifact.npm.prepared') return
        if (record.kind === 'span' && record.name === 'artifact.npm.fetch') {
          successfulFetches++
          return
        }
      }
      if (record.kind === 'span' && record.name.startsWith('business.') && successfulFetches) {
        journal.record({ ...record, attributes: { ...record.attributes, successfulFetches } })
      } else journal.record(record)
    },
    async close() {
      for (const start of pending.values()) journal.record(start)
      return { ...await journal.close(), successfulFetches }
    },
  }
}
