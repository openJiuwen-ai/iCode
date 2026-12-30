// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { OperationScope } from '../../../framework/shared/plugin-contracts/observation.js'
import { context, trace } from '@opentelemetry/api'
import { join } from 'node:path'
import { incomingContext, setupTelemetry } from './telemetry.js'
import { operationJournal } from './operation-journal.js'

class LocalOperationFailure extends Error {
  constructor(readonly original: unknown) { super('client local operation failed') }
}

export async function observeLocal<T>(root: string, name: string, attributes: Record<string, string>, run: (operation: OperationScope) => Promise<T>): Promise<T> {
  const journal = operationJournal(join(root, 'logs/operations'))
  const telemetry = setupTelemetry({ serviceName: 'cli', emit: record => journal.record(record) })
  const parent = trace.getSpan(context.active()) ? context.active() : incomingContext({ traceparent: process.env.ICODE_INSTALL_TRACEPARENT })
  try {
    return await context.with(parent, () => telemetry.observe.run(name, attributes, async operation => {
      try {
        const result = await run(operation)
        operation.event(`${name}.completed`, attributes)
        return result
      } catch (error) {
        operation.event(`${name}.rejected`, attributes)
        throw new LocalOperationFailure(error)
      }
    }))
  } catch (error) {
    if (error instanceof LocalOperationFailure) throw error.original
    throw error
  } finally {
    await telemetry.shutdown()
    await journal.close()
  }
}
