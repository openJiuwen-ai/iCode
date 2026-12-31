// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { format } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import type { MessagePort } from 'node:worker_threads'
import type { PluginLogger, PluginLoggerService } from '../../../../framework/shared/plugin-contracts/plugin-context.js'
import type { PluginObservationMessage } from '../../../../framework/shared/plugin-contracts/isolation-observation.js'
import { safeAttributes, safeText, errorEvidence } from '../telemetry-record.ts'

interface SerializedError { name: string; message: string; stack?: string; status?: number }
type ObservationAttributes = NonNullable<ReturnType<typeof safeAttributes>>

export function createWorkerObservation(port: Pick<MessagePort, 'postMessage'>,
  requestScope: AsyncLocalStorage<{ id: number; headers: Record<string, string> }>, observationEnabled: boolean | undefined, requestActive: (id: number) => boolean = () => true) {
  const options = { observationEnabled }
  const operationScope = new AsyncLocalStorage<{ id: string; active: boolean; events: Array<{ name: string; at: string; attributes?: ObservationAttributes; error?: SerializedError }> }>()
  const observation = { dropped: 0, invalid: 0, failed: 0, inFlight: 0, queued: 0 }
  const checked = (values?: Record<string, unknown>) => {
    try { return safeAttributes(values) } catch { observation.invalid++; return undefined }
  }
  const observedError = (error: unknown): SerializedError => {
    try { const value = errorEvidence(error); return { name: value.type, message: value.message, stack: value.stack } }
    catch { observation.invalid++; return { name: 'Error', message: 'error evidence unavailable' } }
  }
  const sendObservation = (message: PluginObservationMessage) => {
    if (observation.inFlight >= 4) { observation.dropped++; return }
    observation.inFlight++
    try { port.postMessage({ ...message, observation: { ...observation } }) }
    catch { observation.inFlight--; observation.failed++ }
  }
  const operationHeaders = (parent: Record<string, string>, id: string) => ({
    ...parent, 'x-icode-operation-id': id,
    traceparent: parent.traceparent ?? `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`,
  })
  const observe = {
    enabled: options.observationEnabled !== false,
    headers: (): Record<string, string> => {
      const request = requestScope.getStore()
      const operation = operationScope.getStore()
      const active = request && requestActive(request.id)
      return {
        ...(active || operation?.active ? request?.headers : {}),
        ...(operation?.active ? { 'x-icode-operation-id': operation.id } : {}),
      }
    },
    event(name: string, attributes?: Record<string, unknown>, error?: unknown) {
      if (!observe.enabled) return
      const operation = operationScope.getStore()
      if (operation && (!operation.active || operation.events.length >= 20 || observation.queued >= 1000)) { observation.dropped++; return }
      if (typeof name !== 'string') { observation.invalid++; return }
      const event = { name: safeText(name, 128), at: new Date().toISOString(), attributes: checked(attributes), ...(error !== undefined ? { error: observedError(error) } : {}) }
      if (operation) { operation.events.push(event); observation.queued++ }
      else sendObservation({ type: 'observe-event', ...event, headers: observe.headers() })
    },
    runSync<T>(name: string, attributes: Record<string, unknown>, callback: (operation: { id: string; event(name: string, values?: Record<string, unknown>): void; result(values: Record<string, unknown>): void }) => T): T {
      const values = checked(attributes)
      const parent = observe.headers()
      const inherited = parent['x-icode-operation-id']
      const id = typeof values?.['operation.id'] === 'string' ? values['operation.id'].slice(0, 128) : inherited || randomUUID()
      let result: ObservationAttributes = {}
      const events: Array<{ name: string; at: string; attributes?: ObservationAttributes; error?: SerializedError }> = []
      const request = requestScope.getStore()
      const headers = operationHeaders(parent, id)
      if (!observe.enabled) return requestScope.run({ ...request, id: request?.id ?? 0, headers }, () => callback({ id, event() {}, result() {} }))
      const label = typeof name === 'string' ? safeText(name, 128) : 'invalid operation name'
      const scope = { id, events, active: true }
      const startedAt = new Date().toISOString()
      return requestScope.run({ ...request, id: request?.id ?? 0, headers }, () => operationScope.run(scope, () => {
        const report = (error?: SerializedError) => { scope.active = false; observation.queued -= events.length; sendObservation({ type: 'observe-run', name: label, startedAt, endedAt: new Date().toISOString(), attributes: { ...values, 'operation.id': id }, events, result, headers, ...(error ? { error } : {}) }); events.length = 0; result = {} }
        let value: T
        try { value = callback({ id, event: (eventName, values) => observe.event(eventName, values), result: values => { if (!scope.active) { observation.dropped++; return }; result = checked({ ...result, ...checked(values) }) ?? {} } }) }
        catch (error) { report(observedError(error)); throw error }
        report()
        return value
      }))
    },
    async run<T>(name: string, attributes: Record<string, unknown>, callback: (operation: { id: string; event(name: string, values?: Record<string, unknown>): void; result(values: Record<string, unknown>): void }) => T | Promise<T>): Promise<T> {
      const values = checked(attributes)
      const parent = observe.headers()
      const inherited = parent['x-icode-operation-id']
      const id = typeof values?.['operation.id'] === 'string' ? values['operation.id'].slice(0, 128) : inherited || randomUUID()
      let result: ObservationAttributes = {}
      const events: Array<{ name: string; at: string; attributes?: ObservationAttributes; error?: SerializedError }> = []
      const request = requestScope.getStore()
      const headers = operationHeaders(parent, id)
      if (!observe.enabled) return requestScope.run({ ...request, id: request?.id ?? 0, headers }, () => callback({ id, event() {}, result() {} }))
      const label = typeof name === 'string' ? safeText(name, 128) : 'invalid operation name'
      const scope = { id, events, active: true }
      const startedAt = new Date().toISOString()
      return requestScope.run({ ...request, id: request?.id ?? 0, headers }, () => operationScope.run(scope, async () => {
        const report = (error?: SerializedError) => { scope.active = false; observation.queued -= events.length; sendObservation({ type: 'observe-run', name: label, startedAt, endedAt: new Date().toISOString(), attributes: { ...values, 'operation.id': id }, events, result, headers, ...(error ? { error } : {}) }); events.length = 0; result = {} }
        let value: T
        try { value = await callback({ id, event: (eventName, values) => observe.event(eventName, values), result: values => { if (!scope.active) { observation.dropped++; return }; result = checked({ ...result, ...checked(values) }) ?? {} } }) }
        catch (error) { report(observedError(error)); throw error }
        report()
        return value
      }))
    },
  }

  const emitLog = (level: 'debug' | 'info' | 'warn' | 'error', args: unknown[]) => {
    if (observation.inFlight >= 4) { observation.dropped++; return }
    try {
      const encoded = args.slice(0, 20).map(value => {
        if (typeof value === 'string') return safeText(value, 1024)
        if (value instanceof Error) return JSON.stringify(observedError(value))
        if (value && typeof value === 'object') return JSON.stringify(checked(value as Record<string, unknown>))
        return value === null || ['undefined', 'number', 'boolean'].includes(typeof value) ? value : `[${typeof value}]`
      })
      const headers = observe.headers()
      const { traceparent, tracestate, 'x-icode-operation-id': operationId } = headers
      sendObservation({ type: 'log', headers: {
        ...(traceparent && { traceparent }),
        ...(tracestate && { tracestate }),
        ...(operationId && { 'x-icode-operation-id': operationId }),
      }, level, message: safeText(format(...encoded), 4096) })
    } catch { observation.invalid++ }
  }
  const namedLogger = (_name?: string): PluginLogger => ({
    debug: (...args) => emitLog('debug', args),
    info: (...args) => emitLog('info', args),
    warn: (...args) => emitLog('warn', args),
    error: (...args) => emitLog('error', args),
  })
  const logger = ((name?: string) => namedLogger(name)) as PluginLoggerService
  logger.debug = (...args) => emitLog('debug', args)
  logger.info = (...args) => emitLog('info', args)
  logger.warn = (...args) => emitLog('warn', args)
  logger.error = (...args) => emitLog('error', args)
  return { observation, observe, logger }
}
