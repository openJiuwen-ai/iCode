// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { context as traceContext, ROOT_CONTEXT } from '@opentelemetry/api'
import type { PluginIsolationObservation } from '../../../../framework/shared/plugin-contracts/isolation-observation.js'
import { logFromPlugin } from '../logger.js'
import { operationJournal } from '../operation-journal.js'
import { extractOperationIdHeader, incomingContext, setupTelemetry, withoutOperationContext } from '../telemetry.js'

const restored = (value: { name: string; message: string; stack?: string; status?: number }) => Object.assign(new Error(value.message), {
  name: value.name, stack: value.stack, ...(value.status === undefined ? {} : { status: value.status }),
})

function withWorkerContext<T>(headers: Record<string, string>, body: () => T): T {
  return withoutOperationContext(() => traceContext.with(incomingContext(headers, ROOT_CONTEXT), body))
}

export function createPluginIsolationObservation(context: Context): PluginIsolationObservation {
  return {
    startup(identity, body) {
      const journal = operationJournal(identity.journalDirectory)
      const telemetry = setupTelemetry({ serviceName: 'plugin-host', record: record => journal.record(record) })
      return telemetry.observe.run('worker.startup', { 'target.componentId': identity.componentId, 'target.version': identity.version }, body)
        .finally(async () => { await telemetry.shutdown(); await journal.close() })
    },
    withContext: withWorkerContext,
    async replay(componentId, message, reportedError) {
      return withWorkerContext(message.headers ?? {}, () => {
        if (message.type === 'log') return logFromPlugin(context, componentId, message.level, message.message, extractOperationIdHeader(message.headers ?? {}))
        if (message.type === 'observe-event') return context.observe?.event(message.name, { componentId, ...message.attributes,
          'operation.id': message.attributes?.['operation.id'] ?? message.headers?.['x-icode-operation-id'] }, message.error && restored(message.error), message.at)
        return context.observe?.run(message.name, { componentId, ...message.attributes }, async operation => {
          for (const event of message.events ?? []) {
            if (event.error) context.observe.event(event.name, { componentId, ...event.attributes }, restored(event.error), event.at)
            else operation.event(event.name, { componentId, ...event.attributes }, event.at)
          }
          operation.result(message.result ?? {})
          if (reportedError) throw reportedError
        }, message.startedAt, message.endedAt)
      })
    },
  }
}
