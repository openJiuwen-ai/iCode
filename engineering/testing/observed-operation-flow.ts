// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { context } from '@opentelemetry/api'
import { Context } from '@deepseek-ai/cordis'
import { incomingContext, setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import type { Flow, Assertions, OperationExpectation } from './flow-test.js'

export function bindObservedOperation(flow: Flow, read: () => TelemetryRecord[], expected: Pick<OperationExpectation, 'name' | 'componentId' | 'terminal' | 'checkpoints'> & { parentOperations?: Array<{ name: string; componentId: string }> }) {
  const traceId = randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  const records = () => read().filter(record => record.traceId === traceId)
  const operation = flow.operation({ ...expected, read: records, parent: () => {
      let parent = { traceId, spanId }
      for (const expectedParent of expected.parentOperations ?? []) {
        const parents = records().filter(record => record.kind === 'span' && record.name === expectedParent.name && record.componentId === expectedParent.componentId)
        if (parents.length !== 1) throw new Error(`expected one parent operation for direct binding: ${expectedParent.componentId}/${expectedParent.name}; found ${parents.length}`)
        if (parents[0].parentSpanId !== parent.spanId) throw new Error('parent operation must belong to the injected request chain')
        parent = { traceId, spanId: parents[0].spanId }
      }
      return parent
    },
    operationId: () => {
      const matches = records().filter(record => record.kind === 'span' && record.name === expected.name && record.componentId === expected.componentId)
      if (matches.length > 1) throw new Error(`expected one span for direct operation: ${expected.name}`)
      return matches[0]?.operationId
    },
  })
  let invoked = false
  return { checkpoint: operation.checkpoint, records, run<T>(body: () => T): T {
    if (invoked) throw new Error('direct operation binding may only invoke once')
    invoked = true
    return context.with(incomingContext({ traceparent: `00-${traceId}-${spanId}-01` }), body)
  } }
}

export async function observedOperation<T>(flow: Flow, read: () => TelemetryRecord[], expected: {
  name: string; componentId: string; terminal: 'ok' | 'error'; event?: string; parentOperations?: Array<{ name: string; componentId: string }>; attributes?: Record<string, string | number | boolean>
}, body: (assert: Assertions) => Promise<T>): Promise<T> {
  const operation = bindObservedOperation(flow, read, { ...expected,
    checkpoints: { result: { event: expected.event ?? (expected.terminal === 'ok' ? 'operation.completed' : 'operation.failed'), attributes: { ...(expected.event ? {} : { name: expected.name }), ...expected.attributes } } },
  })
  return operation.checkpoint('result', (assert: Assertions) => operation.run(() => body(assert)))
}

export function observedTestContext(serviceName: string) {
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName, record: record => { records.push(record) } })
  telemetry.provide(context)
  context.effect(() => () => telemetry.shutdown())
  return { context, records }
}
