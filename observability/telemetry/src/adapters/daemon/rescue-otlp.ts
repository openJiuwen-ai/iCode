// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../../../contracts/evidence.js'

type Scalar = string | number | boolean
const value = (input: Scalar) => typeof input === 'boolean' ? { boolValue: input }
  : typeof input === 'number' ? (Number.isInteger(input) ? { intValue: String(input) } : { doubleValue: input })
    : { stringValue: input }
const attribute = (key: string, input: Scalar) => ({ key, value: value(input) })
const attributes = (input: Record<string, Scalar> | undefined) => Object.entries(input ?? {}).map(([key, item]) => attribute(key, item))
const body = (record: TelemetryRecord) => ({ kvlistValue: { values: [
  { key: 'attributes', value: { kvlistValue: { values: attributes(record.attributes) } } },
  ...(record.error ? [{ key: 'error', value: { kvlistValue: { values: [
    attribute('type', record.error.type), attribute('message', record.error.message),
    ...(record.error.stack ? [attribute('stack', record.error.stack)] : []),
  ] } } }] : []),
] } })
const time = (date: string) => String(BigInt(Date.parse(date)) * 1_000_000n)

export function rescueOtlpLogs(records: TelemetryRecord[]) {
  const payload = { resourceLogs: records.map(record => ({
    resource: { attributes: [
      attribute('service.name', record.componentId), attribute('service.version', record.version),
      attribute('icode.node.id', record.nodeId),
    ] },
    scopeLogs: [{ scope: { name: 'client-daemon.rescue' }, logRecords: [{
      timeUnixNano: time(record.startedAt), traceId: record.traceId,
      ...(record.parentSpanId ? { spanId: record.parentSpanId } : {}),
      severityNumber: record.status === 'error' ? 17 : 9,
      attributes: [
        attribute('icode.schema.version', 1), attribute('icode.record.kind', record.kind ?? 'event'),
        attribute('icode.record.id', record.spanId), attribute('event.name', record.name),
        attribute('icode.component.id', record.componentId), attribute('icode.component.version', record.version),
        ...(record.operationId ? [attribute('operation.id', record.operationId)] : []),
        ...(record.transactionId ? [attribute('update.transaction.id', record.transactionId)] : []),
        ...(record.rolloutId ? [attribute('rollout.id', record.rolloutId)] : []),
      ],
      body: body(record),
    }] }],
  })) }
  const serialized = JSON.stringify(payload)
  if (Buffer.byteLength(serialized) > 1_048_576) throw new Error('rescue OTLP batch exceeds 1 MiB')
  return serialized
}
