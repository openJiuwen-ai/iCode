// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { attachDiagnosticTraceId, type BrowserObservation, type BrowserRequestInit } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { context, propagation, SpanStatusCode, trace, type Span } from '@opentelemetry/api'
import { CompositePropagator, ExportResultCode, W3CBaggagePropagator, W3CTraceContextPropagator, type ExportResult } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, StackContextManager, TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace'
import { BatchLogRecordProcessor, LoggerProvider, type ReadableLogRecord } from '@opentelemetry/sdk-logs'
import { safeText, safeAttributes, errorEvidence } from '../../telemetry-record.js'
import type { TelemetryHealth, TelemetryRecord } from '../../../contracts/evidence.js'

const limits = { maxQueueSize: 1_000, maxExportBatchSize: 100, scheduledDelayMillis: 5_000, exportTimeoutMillis: 1_000 } as const
const health: TelemetryHealth = { enabled: true, queued: Number.NaN, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false }
let testHook: ((record: TelemetryRecord) => void) | undefined
const browserVersion = () => typeof document === 'undefined' ? '2.0.0' : (document.documentElement.dataset.version ?? 'unknown').slice(0, 128)
const invalid = (error?: unknown) => { health.invalid++; health.lastError = error === undefined ? '浏览器观测记录处理失败' : safeText(String(error), 256) }
const optional = (work: () => void) => { try { work() } catch (error) { invalid(error) } }
const otlpUrl = (signal: 'traces' | 'logs') => new URL(`/api/otlp/v1/${signal}`, typeof location === 'undefined' ? 'http://localhost' : location.origin).href

export interface BrowserObservationIdentity {
  serviceName: string
  componentId: string
  nodeId: string
  version?: () => string
}

export interface BrowserObservationOptions extends Partial<BrowserObservationIdentity> {
  headers?: () => Record<string, string>
}

export interface BrowserObservationRuntime extends BrowserObservation {
  recordPluginFailure(error: unknown): string | undefined
  forceFlush(): Promise<void>
}

function spanRecord(span: ReadableSpan, identity: BrowserObservationIdentity): TelemetryRecord {
  const exception = span.events.find(event => event.name === 'exception')?.attributes
  return {
    kind: 'span',
    traceId: span.spanContext().traceId,
    spanId: span.spanContext().spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    name: safeText(span.name, 128),
    startedAt: new Date(span.startTime[0] * 1_000 + span.startTime[1] / 1e6).toISOString(),
    endedAt: new Date(span.endTime[0] * 1_000 + span.endTime[1] / 1e6).toISOString(),
    status: span.status.code === SpanStatusCode.ERROR ? 'error' : 'ok',
    nodeId: identity.nodeId, componentId: identity.componentId, version: (identity.version ?? browserVersion)(),
    ...(span.status.code === SpanStatusCode.ERROR ? { error: {
      type: safeText(String(exception?.['exception.type'] ?? 'HttpError'), 256),
      message: safeText(String(exception?.['exception.message'] ?? (span.status.message || 'request failed')), 4_096),
      ...(exception?.['exception.stacktrace'] ? { stack: safeText(String(exception['exception.stacktrace']), 8_192) } : {}),
    } } : {}),
    operationId: typeof span.attributes['operation.id'] === 'string' ? span.attributes['operation.id'] : undefined,
    attributes: safeAttributes(span.attributes),
  }
}

class TestHookSpanProcessor implements SpanProcessor {
  constructor(private readonly identity: BrowserObservationIdentity) {}
  onStart() {}
  onEnd(span: ReadableSpan) { optional(() => testHook?.(spanRecord(span, this.identity))) }
  shutdown() { return Promise.resolve() }
  forceFlush() { return Promise.resolve() }
}

function finishExport(count: number, result: ExportResult) {
  health.inFlight -= count
  if (result.code === ExportResultCode.SUCCESS) {
    health.delivered += count
    health.lastReportedAt = new Date().toISOString()
    return
  }
  health.failed += count
  const message = result.error instanceof Error ? result.error.message : '浏览器观测上传失败'
  health.lastError = safeText(message, 256)
  if (/timeout|timed out|deadline|aborted/i.test(message)) health.timedOut += count
}

class HealthBatchExporter<T> {
  private readonly pending = new Set<Promise<void>>()
  constructor(
    private readonly exporter: { export(items: T[], done: (result: ExportResult) => void): void; forceFlush?(): Promise<void>; shutdown(): Promise<void> },
    private readonly timeoutMs: number,
  ) {}
  export(items: T[], done: (result: ExportResult) => void) {
    health.inFlight += items.length
    let settled!: () => void
    const delivery = new Promise<void>(resolve => { settled = resolve })
    this.pending.add(delivery)
    let completed = false
    const finish = (result: ExportResult) => {
      if (completed) return
      completed = true
      clearTimeout(deadline)
      finishExport(items.length, result)
      try { done(result) } finally { this.pending.delete(delivery); settled() }
    }
    const deadline = setTimeout(() => {
      finish({ code: ExportResultCode.FAILED, error: new Error('OTLP export deadline exceeded') })
    }, this.timeoutMs)
    try {
      this.exporter.export(items, finish)
    } catch (error) {
      finish({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error('浏览器观测上传失败') })
    }
  }
  settle() { return Promise.all([...this.pending]).then(() => undefined) }
  forceFlush() { return this.exporter.forceFlush?.() ?? Promise.resolve() }
  shutdown() { health.closed = true; return this.exporter.shutdown() }
}

export const browserTelemetryState = () => ({ ...health })
export function setBrowserTelemetryTestHook(hook?: (record: TelemetryRecord) => void) { testHook = hook; return () => { if (testHook === hook) testHook = undefined } }

export function createBrowserObservation(options: BrowserObservationOptions = {}): BrowserObservationRuntime {
  const resolved: BrowserObservationIdentity = {
    serviceName: options.serviceName ?? 'web-ui',
    componentId: options.componentId ?? 'web-ui',
    nodeId: options.nodeId ?? 'local',
    version: options.version ?? browserVersion,
  }
  const exporterHeaders = options.headers as unknown as Record<string, string> | undefined
  let tracer: ReturnType<typeof trace.getTracer> | undefined
  let logger: ReturnType<LoggerProvider['getLogger']> | undefined
  let tracerProvider: TracerProvider | undefined
  let loggerProvider: LoggerProvider | undefined
  let spanExporter: HealthBatchExporter<ReadableSpan> | undefined
  let logExporter: HealthBatchExporter<ReadableLogRecord> | undefined
  const spanOperationIds = new WeakMap<Span, string>()
  let errorWindowStart = 0
  let errorWindowCount = 0
  const allowGlobalError = () => {
    const now = Date.now()
    if (now - errorWindowStart >= 60_000) { errorWindowStart = now; errorWindowCount = 1; return true }
    if (errorWindowCount >= 20) return false
    errorWindowCount++
    return true
  }
  const identityAttributes = () => ({ 'icode.schema.version': 1, 'icode.component.id': resolved.componentId, 'icode.component.version': (resolved.version ?? browserVersion)() })

  function browserTracer() {
    if (tracer) return tracer
    const version = (resolved.version ?? browserVersion)()
    const resource = resourceFromAttributes({ 'service.name': resolved.serviceName, 'service.version': version, 'icode.node.id': resolved.nodeId })
    spanExporter = new HealthBatchExporter<ReadableSpan>(new OTLPTraceExporter({ url: otlpUrl('traces'), headers: exporterHeaders, timeoutMillis: limits.exportTimeoutMillis, concurrencyLimit: 1 }), limits.exportTimeoutMillis)
    logExporter = new HealthBatchExporter<ReadableLogRecord>(new OTLPLogExporter({ url: otlpUrl('logs'), headers: exporterHeaders, timeoutMillis: limits.exportTimeoutMillis, concurrencyLimit: 1 }), limits.exportTimeoutMillis)
    const provider = tracerProvider = new TracerProvider({ resource, spanProcessors: [
      new TestHookSpanProcessor(resolved),
      new BatchSpanProcessor({ ...limits, exporter: spanExporter }),
    ] })
    const logs = loggerProvider = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ ...limits, exporter: logExporter })] })
    logger = logs.getLogger(resolved.componentId, version)
    trace.setGlobalTracerProvider(provider)
    propagation.setGlobalPropagator(new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }))
    const manager = new StackContextManager().enable()
    if (!context.setGlobalContextManager(manager)) manager.disable()
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const flushOnHide = () => { void Promise.allSettled([provider.forceFlush(), logs.forceFlush()]) }
      window.addEventListener('pagehide', flushOnHide)
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnHide() })
      const reportUnhandled = (name: string, error: unknown, extra?: Record<string, string | number | boolean>) => {
        if (!allowGlobalError()) { health.dropped++; return }
        optional(() => {
          const span = provider.getTracer(resolved.componentId, '2.0.0').startSpan(name, { attributes: safeAttributes({ ...identityAttributes(), ...extra }) })
          const evidence = errorEvidence(error)
          span.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack })
          span.setStatus({ code: SpanStatusCode.ERROR, message: evidence.message })
          span.end()
        })
      }
      window.addEventListener('error', event => {
        reportUnhandled('browser.uncaught_error', event.error ?? event.message, {
          ...(event.filename ? { 'code.filepath': safeText(event.filename, 256) } : {}),
          ...(event.lineno ? { 'code.lineno': event.lineno } : {}),
        })
      })
      window.addEventListener('unhandledrejection', event => {
        reportUnhandled('browser.unhandled_rejection', event.reason)
      })
    }
    return tracer = provider.getTracer(resolved.componentId, '2.0.0')
  }

  function emitEvent(span: Span, operationId: string, name: string, attributes: Record<string, string | number | boolean>, error?: unknown) {
    const at = new Date().toISOString()
    const failed = name === 'operation.failed' || error !== undefined
    const record: TelemetryRecord = { kind: 'event', traceId: span.spanContext().traceId,
      spanId: crypto.randomUUID().replaceAll('-', '').slice(0, 16), parentSpanId: span.spanContext().spanId,
      operationId, name: safeText(name, 128), nodeId: resolved.nodeId, componentId: resolved.componentId, version: (resolved.version ?? browserVersion)(),
      startedAt: at, endedAt: at, status: failed ? 'error' : 'ok',
      ...(failed ? { error: errorEvidence(error) } : {}),
      attributes: safeAttributes(attributes),
    }
    optional(() => testHook?.(record))
    const values = safeAttributes({ ...identityAttributes(), 'icode.record.kind': 'event', 'icode.record.id': record.spanId, 'operation.id': operationId, 'event.name': record.name,
      ...(typeof record.attributes?.['update.transaction.id'] === 'string' ? { 'update.transaction.id': record.attributes['update.transaction.id'] } : {}),
      ...(typeof record.attributes?.['rollout.id'] === 'string' ? { 'rollout.id': record.attributes['rollout.id'] } : {}) })
    logger?.emit({ eventName: record.name, body: { attributes: record.attributes ?? {}, ...(record.error ? { error: record.error } : {}) }, timestamp: Date.parse(at), context: trace.setSpan(context.active(), span), severityText: failed ? 'ERROR' : 'INFO', severityNumber: failed ? 17 : 9, attributes: values })
  }

  async function tracedRequest<T>(name: string, input: RequestInfo | URL, init: BrowserRequestInit, consume: (response: Response) => Promise<T>): Promise<T> {
    const activeSpan = trace.getSpan(context.active())
    const activeOperationId = activeSpan ? spanOperationIds.get(activeSpan) : undefined
    if (init.quietWhenOk) {
      const fetchInit: BrowserRequestInit = { ...init }
      delete fetchInit.quietWhenOk
      const headers = Object.fromEntries(new Headers(fetchInit.headers).entries())
      if (activeSpan) {
        optional(() => propagation.inject(context.active(), headers))
        if (activeOperationId && !headers['x-icode-operation-id']) headers['x-icode-operation-id'] = activeOperationId
      }
      const startedAt = Date.now()
      try {
        const response = await fetch(input, { ...fetchInit, headers })
        if (!response.ok) {
          optional(() => {
            const span = browserTracer().startSpan(safeText(name, 128), { attributes: identityAttributes(), startTime: startedAt })
            attachDiagnosticTraceId(response, span.spanContext().traceId)
            span.setStatus({ code: SpanStatusCode.ERROR, message: safeText(`${response.status} ${response.statusText}`, 256) })
            span.end()
          })
        }
        return await consume(response)
      } catch (error) {
        optional(() => {
          const span = browserTracer().startSpan(safeText(name, 128), { attributes: identityAttributes(), startTime: startedAt })
          const evidence = errorEvidence(error)
          span.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack })
          span.setStatus({ code: SpanStatusCode.ERROR, message: evidence.message })
          attachDiagnosticTraceId(error, span.spanContext().traceId)
          span.end()
        })
        throw error
      }
    }
    let outcome: Promise<T> | undefined
    try {
      return await browserTracer().startActiveSpan(safeText(name, 128), { attributes: identityAttributes() }, (span: Span) => {
        outcome = (async () => {
          try {
            const headers = Object.fromEntries(new Headers(init.headers).entries())
            optional(() => propagation.inject(context.active(), headers))
            if (activeOperationId && !headers['x-icode-operation-id']) headers['x-icode-operation-id'] = activeOperationId
            const response = await fetch(input, { ...init, headers })
            if (!response.ok) optional(() => {
              span.setStatus({ code: SpanStatusCode.ERROR, message: safeText(`${response.status} ${response.statusText}`, 256) })
              attachDiagnosticTraceId(response, span.spanContext().traceId)
            })
            return await consume(response)
          } catch (error) {
            optional(() => { const evidence = errorEvidence(error); span.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack }); span.setStatus({ code: SpanStatusCode.ERROR, message: evidence.message }) })
            optional(() => attachDiagnosticTraceId(error, span.spanContext().traceId))
            throw error
          } finally { optional(() => span.end()) }
        })()
        return outcome
      })
    } catch (error) {
      if (outcome) return outcome
      invalid(error)
      return consume(await fetch(input, init))
    }
  }

  async function tracedFetch(name: string, input: RequestInfo | URL, init: BrowserRequestInit = {}): Promise<Response> {
    return tracedRequest(name, input, init, async response => response)
  }

  async function tracedJson<T = unknown>(name: string, input: RequestInfo | URL, init: BrowserRequestInit = {}): Promise<{ response: Response; value: T }> {
    return tracedRequest(name, input, init, async response => {
      const body = await response.text()
      if (!body.trim()) throw new SyntaxError(`empty JSON response (${response.status})`)
      try { return { response, value: JSON.parse(body) as T } }
      catch { throw new SyntaxError(`invalid JSON response (${response.status})`) }
    })
  }

  async function observeBrowserOperation<T>(name: string, attributes: Record<string, string | number | boolean>, body: (operation: { event(name: string, attributes: Record<string, string | number | boolean>, error?: unknown): void }) => Promise<T>): Promise<T> {
    let span: Span | undefined
    let operationId = ''
    let active = true
    let events = 0
    optional(() => {
      span = browserTracer().startSpan(safeText(name, 128), { attributes: safeAttributes({ ...attributes, ...identityAttributes() }) })
      operationId = span.spanContext().spanId
      spanOperationIds.set(span, operationId)
      span.setAttribute('operation.id', operationId)
      emitEvent(span, operationId, 'operation.started', { ...attributes, name })
    })
    const operation = { event(event: string, values: Record<string, string | number | boolean>, error?: unknown) {
      if (!active || events++ >= 64) { health.dropped++; return }
      optional(() => { if (span) emitEvent(span, operationId, event, values, error) })
    } }
    try {
      const result = await (span ? context.with(trace.setSpan(context.active(), span), () => body(operation)) : body(operation))
      optional(() => { if (span) emitEvent(span, operationId, 'operation.completed', { ...attributes, name }) })
      return result
    } catch (error) {
      optional(() => { span?.setStatus({ code: SpanStatusCode.ERROR }) })
      optional(() => { const evidence = errorEvidence(error); span?.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack }) })
      optional(() => { if (span) emitEvent(span, operationId, 'operation.failed', { ...attributes, name }, error) })
      optional(() => { if (span) attachDiagnosticTraceId(error, span.spanContext().traceId) })
      throw error
    } finally { active = false; optional(() => { span?.end() }) }
  }

  return {
    recordPluginFailure(error) {
      let id: string | undefined
      optional(() => {
        const evidence = errorEvidence(error)
        const span = browserTracer().startSpan('ui.plugin.failure', { attributes: identityAttributes() })
        span.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack })
        span.setStatus({ code: SpanStatusCode.ERROR, message: evidence.message })
        span.end()
        id = span.spanContext().traceId
        attachDiagnosticTraceId(error, id)
      })
      return id
    },
    observeBrowserOperation,
    tracedFetch,
    tracedJson,
    async forceFlush() {
      browserTracer()
      const results = await Promise.allSettled([tracerProvider!.forceFlush(), loggerProvider!.forceFlush()])
      await Promise.all([spanExporter!.settle(), logExporter!.settle()])
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (rejected) throw rejected.reason
    },
  }
}

const defaultObservation = createBrowserObservation()

export async function forceFlushBrowserTelemetry(): Promise<void> {
  await defaultObservation.forceFlush()
}

export const recordPluginFailure = defaultObservation.recordPluginFailure
export const observeBrowserOperation = defaultObservation.observeBrowserOperation
export const tracedFetch = defaultObservation.tracedFetch
export const tracedJson = defaultObservation.tracedJson
export const browserObservation: BrowserObservation = defaultObservation
