// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { incomingContext } from '../../../../../observability/telemetry/src/telemetry.js'
import type { Flow, Assertions } from '../../../../../engineering/testing/flow-test.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { publishedOperation } from './published-operation.js'

export async function localOperation(flow: Flow, root: string, name: string, terminal: 'ok' | 'error',
  body: (assert: Assertions) => Promise<void>, attributes: Record<string, string | number | boolean> = {}, event = `${name}.${terminal === 'ok' ? 'completed' : 'rejected'}`) {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const parent = { traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex') }
  let records: TelemetryRecord[] = []
  const operation = flow.operation({ name, componentId: 'cli', terminal, parent: () => parent,
    operationId: () => {
      const spans = records.filter(record => record.kind === 'span' && record.name === name && record.componentId === 'cli')
      if (spans.length !== 1) throw new Error(`expected one local ${name} operation`)
      return spans[0].operationId
    }, read: () => records, checkpoints: { result: { event, attributes } } })
  await operation.checkpoint('result', (assert: Assertions) => context.with(incomingContext({ traceparent: `00-${parent.traceId}-${parent.spanId}-01` }), async () => {
    const previous = process.env.ICODE_INSTALL_TRACEPARENT
    process.env.ICODE_INSTALL_TRACEPARENT = `00-${parent.traceId}-${parent.spanId}-01`
    try { await body(assert) }
    finally {
      if (previous === undefined) delete process.env.ICODE_INSTALL_TRACEPARENT
      else process.env.ICODE_INSTALL_TRACEPARENT = previous
      records = await publishedOperation(join(root, 'logs/operations'), { ...parent, name, componentId: 'cli' })
    }
  }))
  return records
}
