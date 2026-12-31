// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { createNodeOtlpBudget } from './node-otlp-budget.js'
import { context, isSpanContextValid, propagation, SpanStatusCode, trace, TraceFlags, type Attributes, type Context, type Span, type Tracer } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { CompositePropagator, ExportResultCode, W3CBaggagePropagator, W3CTraceContextPropagator, type ExportResult } from '@opentelemetry/core'
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { LoggerProvider, BatchLogRecordProcessor, type ReadableLogRecord, type SdkLogRecord } from '@opentelemetry/sdk-logs'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { AlwaysOffSampler, TracerProvider, BatchSpanProcessor, SamplingDecision, TraceIdRatioBasedSampler, type ReadableSpan, type Sampler, type SamplingResult, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace'
import type { Context as CordisContext } from '@deepseek-ai/cordis'
import type { ProcessRuntimeHealth, TelemetryHealth, TelemetryRecord } from '../contracts/evidence.js'
import { safeText, safeAttributes, errorEvidence } from './telemetry-record.js'
export { safeText, safeAttributes, errorEvidence } from './telemetry-record.js'

import type { EvidenceAttributes, OperationScope, ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { MetricsRegistry } from './metrics/registry.js'
import { bindObserveMetrics, createObserveMetrics } from './metrics/recorder.js'
import { telemetryHealthPoints } from './metrics/process.js'
import { startMetricsPush, type MetricsPushOptions } from './metrics/push.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    observe: ObserveService
  }
}

type OperationFrame = { owner: symbol; id: string; parent?: OperationFrame }
const operationContext = new AsyncLocalStorage<OperationFrame>()
export const withoutOperationContext = <T>(callback: () => T): T => operationContext.exit(callback)
export const activeOperationId = (): string | undefined => operationContext.getStore()?.id

const OPERATION_ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/
export function extractOperationIdHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers['x-icode-operation-id']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && OPERATION_ID_PATTERN.test(value) ? value : undefined
}

export function createProcessRuntimeHealth() {
  const histogram = monitorEventLoopDelay({ resolution: 20 })
  histogram.enable()
  return {
    read(): ProcessRuntimeHealth {
      const mem = process.memoryUsage()
      const p99Ns = histogram.percentile(99)
      return {
        uptimeSec: Math.max(0, Math.floor(process.uptime())),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        eventLoopP99Ms: Number.isFinite(p99Ns) && p99Ns > 0 ? Math.round((p99Ns / 1e6) * 100) / 100 : 0,
      }
    },
    close() { histogram.disable() },
  }
}

const instant = () => new Date().toISOString()
const randomHex = (bytes: number) => randomBytes(bytes).toString('hex')
const important = (record: TelemetryRecord) => record.status === 'error' || /^(?:update|process|operation|diagnostic)\./.test(record.name)

export function buffered(raw: ((record: TelemetryRecord, signal: AbortSignal) => void | Promise<void>) | undefined, timeoutMs: number) {
  const queue: TelemetryRecord[] = []
  const running = new Set<AbortController>()
  const counters: TelemetryHealth = { enabled: Boolean(raw), queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false }
  let scheduled: ReturnType<typeof setImmediate> | undefined
  let closing: Promise<void> | undefined
  let drained: (() => void) | undefined
  const settled = new Set<() => void>()
  const schedule = () => { if (!scheduled && queue.length && running.size < 4) scheduled = setImmediate(pump) }
  const pump = () => {
    scheduled = undefined
    while (queue.length && running.size < 4) {
      const record = queue.shift()!
      const abort = new AbortController()
      running.add(abort)
      let expired = false
      const deadline = setTimeout(() => {
        expired = true
        counters.timedOut++
        counters.lastError = 'optional evidence delivery timed out'
        abort.abort(new Error(counters.lastError))
      }, timeoutMs)
      abort.signal.addEventListener('abort', () => clearTimeout(deadline), { once: true })
      void Promise.resolve().then(() => raw!(record, abort.signal)).then(() => {
        if (!expired) { counters.delivered++; counters.lastReportedAt = instant() }
      }, () => {
        counters.failed++
        counters.lastError = expired ? 'optional evidence delivery timed out' : 'optional evidence delivery failed'
      }).finally(() => {
        clearTimeout(deadline)
        running.delete(abort)
        if (!queue.length && !running.size) {
          drained?.()
          for (const resolve of settled) resolve()
          settled.clear()
        }
        else schedule()
      })
    }
  }
  return {
    emit(record: TelemetryRecord) {
      if (counters.closed) { counters.dropped++; return }
      if (!raw) return
      if (queue.length >= 1_000) {
        const index = queue.findIndex(value => !important(value))
        queue.splice(index < 0 ? 0 : index, 1)
        counters.dropped++
      }
      queue.push(record)
      schedule()
    },
    invalid() { counters.invalid++; counters.lastError = 'optional evidence serialization failed' },
    state(): TelemetryHealth { return { ...counters, queued: queue.length, inFlight: running.size } },
    settle() {
      if (!queue.length && !running.size) return Promise.resolve()
      return new Promise<void>(resolve => { settled.add(resolve); schedule() })
    },
    shutdown() {
      return closing ??= new Promise<void>(resolve => {
        counters.closed = true
        const finish = () => {
          drained = undefined
          clearTimeout(deadline)
          if (scheduled) clearImmediate(scheduled)
          scheduled = undefined
          counters.dropped += queue.length
          queue.length = 0
          for (const abort of running) abort.abort(new Error('optional evidence shutdown deadline'))
          resolve()
        }
        const deadline = setTimeout(finish, timeoutMs)
        drained = finish
        if (!queue.length && !running.size) finish()
        else schedule()
      })
    },
  }
}

const instrumentationFailures = new WeakMap<Tracer, () => void>()

class RecordExporter implements SpanExporter {
  constructor(private readonly emit: (record: TelemetryRecord) => void | Promise<void>, private readonly defaults: Pick<TelemetryRecord, 'nodeId' | 'componentId' | 'version'>) {}

  export(spans: ReadableSpan[], done: (result: { code: number }) => void): void {
    Promise.all(spans.map((span) => {
      const exception = span.events.find(event => event.name === 'exception')?.attributes
      const operationId = span.attributes['operation.id']
      const transactionId = span.attributes['update.transaction.id']
      const rolloutId = span.attributes['rollout.id']
      const componentId = span.attributes.componentId
      const version = span.attributes.version
      return this.emit({
      kind: 'span',
      ...(typeof operationId === 'string' ? { operationId } : {}),
      ...(typeof transactionId === 'string' ? { transactionId } : {}),
      ...(typeof rolloutId === 'string' ? { rolloutId } : {}),
      traceId: span.spanContext().traceId,
      spanId: span.spanContext().spanId,
      parentSpanId: span.parentSpanContext?.spanId,
      name: safeText(span.name, 128),
      startedAt: new Date(span.startTime[0] * 1_000 + span.startTime[1] / 1e6).toISOString(),
      endedAt: new Date(span.endTime[0] * 1_000 + span.endTime[1] / 1e6).toISOString(),
      status: span.status.code === SpanStatusCode.ERROR ? 'error' : 'ok',
      ...this.defaults,
      ...(typeof componentId === 'string' ? { componentId: componentId.slice(0, 128) } : {}),
      ...(typeof version === 'string' ? { version: version.slice(0, 128) } : {}),
      ...(span.status.code === SpanStatusCode.ERROR ? { error: {
        type: safeText(String(exception?.['exception.type'] ?? 'Error'), 256),
        message: safeText(String(exception?.['exception.message'] ?? (span.status.message || 'operation failed'))).slice(0, 4_096),
        ...(exception?.['exception.stacktrace'] ? { stack: safeText(String(exception['exception.stacktrace'])).slice(0, 8_192) } : {}),
      } } : {}),
      events: span.events.length ? span.events.slice(-20).map(event => ({
        name: safeText(event.name, 128), at: new Date(event.time[0] * 1_000 + event.time[1] / 1e6).toISOString(), attributes: safeAttributes(event.attributes, 512),
      })) : undefined,
      attributes: safeAttributes(span.attributes),
    })})).then(() => done({ code: 0 }), () => done({ code: 1 }))
  }

  shutdown(): Promise<void> { return Promise.resolve() }
}

export const DEFAULT_NODE_OTLP_BATCH_DELAY_MS = 5_000
export const TEST_NODE_OTLP_BATCH_DELAY_MS = 25

export function resolveTraceSampleRatio(configured?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (configured !== undefined) {
    if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 0 || configured > 1) {
      throw new Error('invalid trace sample ratio')
    }
    return configured
  }
  const raw = env.ICODE_TRACE_SAMPLE_RATIO
  if (raw === undefined || raw.trim() === '') return 1
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new Error('invalid trace sample ratio')
  return parsed
}

class OperationBoundarySampler implements Sampler {
  private readonly ratioSampler: Sampler
  constructor(private readonly ratio: number) {
    this.ratioSampler = new TraceIdRatioBasedSampler(ratio)
  }
  shouldSample(context: Context, traceId: string, spanName: string, spanKind: Parameters<Sampler['shouldSample']>[3],
    attributes: Attributes, links: Parameters<Sampler['shouldSample']>[5]): SamplingResult {
    const parent = trace.getSpanContext(context)
    if (parent && isSpanContextValid(parent)) {
      return (parent.traceFlags & TraceFlags.SAMPLED) !== 0
        ? { decision: SamplingDecision.RECORD_AND_SAMPLED }
        : { decision: SamplingDecision.NOT_RECORD }
    }
    if (attributes['operation.id'] !== undefined) return { decision: SamplingDecision.RECORD_AND_SAMPLED }
    return this.ratioSampler.shouldSample(context, traceId, spanName, spanKind, attributes, links)
  }
  toString(): string { return `OperationBoundarySampler{${this.ratio}}` }
}

export function resolveOtlpBatchDelayMs(configured?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (configured !== undefined) {
    if (!Number.isSafeInteger(configured) || configured < 1 || configured > 60_000) {
      throw new Error('invalid OTLP batch delay')
    }
    return configured
  }
  const fromEnv = env.ICODE_OTLP_BATCH_DELAY_MS ?? env.ICODE_TELEMETRY_FLUSH_MS
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const parsed = Number(fromEnv)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 60_000) {
      throw new Error('invalid OTLP batch delay')
    }
    return parsed
  }
  if (env.ICODE_TEST_INVOCATION || env.NODE_TEST_CONTEXT) return TEST_NODE_OTLP_BATCH_DELAY_MS
  return DEFAULT_NODE_OTLP_BATCH_DELAY_MS
}

const batchOptions = (timeoutMs: number, scheduledDelayMillis: number) => ({ maxQueueSize: 1_000, maxExportBatchSize: 100, scheduledDelayMillis, exportTimeoutMillis: timeoutMs })

class HealthExporter<T> {
  private readonly pending = new Set<Promise<void>>()
  private readonly stop = new AbortController()
  constructor(private readonly delegate: { export(items: T[], done: (result: ExportResult) => void): void; forceFlush?(): Promise<void>; shutdown(): Promise<void> }, private readonly health: TelemetryHealth,
    private readonly timeoutMs: number, private readonly retryDisconnects: boolean, private readonly budget?: ReturnType<typeof createNodeOtlpBudget>,
    private readonly entrySpan?: (item: T) => boolean) {}
  export(items: T[], done: (result: ExportResult) => void): void {
    if (this.health.closed) {
      this.health.dropped += items.length
      done({ code: ExportResultCode.FAILED, error: new Error('OTLP batch dropped after shutdown deadline') })
      return
    }
    this.health.inFlight++
    let settled!: () => void
    const delivery = new Promise<void>(resolve => { settled = resolve })
    this.pending.add(delivery)
    let completed = false
    let retry: NodeJS.Timeout | undefined
    let attempts = 0
    const finish = (result: ExportResult) => {
      if (completed) return
      completed = true
      clearTimeout(deadline)
      clearTimeout(retry)
      this.stop.signal.removeEventListener('abort', cancel)
      this.health.inFlight--
      if (result.code === ExportResultCode.SUCCESS) { this.health.delivered += items.length; this.health.lastReportedAt = instant() }
      else { this.health.failed += items.length; this.health.lastError = safeText(result.error?.message ?? 'OTLP evidence delivery failed', 512) }
      try { done(result) } finally { this.pending.delete(delivery); settled() }
    }
    const deadline = setTimeout(() => {
      this.health.timedOut += items.length
      finish({ code: ExportResultCode.FAILED, error: new Error('OTLP evidence export callback timed out') })
    }, this.timeoutMs)
    const cancel = () => finish({ code: ExportResultCode.FAILED, error: new Error('OTLP retry cancelled during shutdown') })
    const send = () => {
      if (completed) return
      try {
        const refusal = this.budget?.admit(this.entrySpan && items.some(this.entrySpan))
        if (refusal) return finish({ code: ExportResultCode.FAILED, error: new Error(refusal) })
        this.delegate.export(items, result => {
          if (completed) return
          const code = (result.error as NodeJS.ErrnoException | undefined)?.code
          this.budget?.rejected(code ?? result.error)
          if (this.retryDisconnects && result.code === ExportResultCode.FAILED && attempts < 4
            && (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'EAI_AGAIN')) {
            if (this.stop.signal.aborted) return cancel()
            this.stop.signal.addEventListener('abort', cancel, { once: true })
            retry = setTimeout(send, 500 * 2 ** attempts++)
            return
          }
          finish(result)
        })
      } catch (error) { finish({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error('OTLP evidence delivery failed') }) }
    }
    send()
  }
  async forceFlush(): Promise<void> {
    await this.delegate.forceFlush?.()
    await this.settle()
  }
  async settle(): Promise<void> { await Promise.all([...this.pending]) }
  cancelRetries(): void { this.stop.abort() }
  async shutdown(): Promise<void> { this.cancelRetries(); await this.settle(); await this.delegate.shutdown() }
}

class HealthSpanProcessor extends BatchSpanProcessor {
  constructor(exporter: SpanExporter, private readonly health: TelemetryHealth, timeoutMs: number, scheduledDelayMillis: number) { super({ exporter, ...batchOptions(timeoutMs, scheduledDelayMillis) }) }
  override onEnd(span: ReadableSpan): void {
    if ((this as unknown as { _finishedSpans: ReadableSpan[] })._finishedSpans.length >= 1_000) this.health.dropped++
    super.onEnd(span)
  }
}

class HealthLogProcessor extends BatchLogRecordProcessor {
  constructor(exporter: HealthExporter<ReadableLogRecord>, private readonly health: TelemetryHealth, timeoutMs: number, scheduledDelayMillis: number) { super({ exporter, ...batchOptions(timeoutMs, scheduledDelayMillis) }) }
  override onEmit(record: SdkLogRecord): void {
    if ((this as unknown as { _finishedLogRecords: ReadableLogRecord[] })._finishedLogRecords.length >= 1_000) this.health.dropped++
    super.onEmit(record)
  }
}

class RecordProcessor implements SpanProcessor {
  constructor(private readonly exporter: RecordExporter) {}
  forceFlush(): Promise<void> { return Promise.resolve() }
  onStart(): void {}
  onEnd(span: ReadableSpan): void { this.exporter.export([span], () => {}) }
  shutdown(): Promise<void> { return Promise.resolve() }
}

type TraceTransport = (payload: Uint8Array, timeoutMs: number) => Promise<void>

function transportExporter(send: TraceTransport, timeoutMs: number): SpanExporter {
  return {
    export(spans, done) {
      const payload = JsonTraceSerializer.serializeRequest(spans)
      if (!payload) throw new Error('OTLP trace serialization failed')
      void send(payload, timeoutMs).then(
        () => done({ code: ExportResultCode.SUCCESS }),
        error => done({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error('OTLP trace transport failed') }),
      )
    },
    async shutdown() {},
  }
}

export function setupTelemetry(options: {
  serviceName: string
  enabled?: boolean
  nodeId?: string
  version?: string
  operationOwner?: symbol
  emit?: (record: TelemetryRecord, signal: AbortSignal) => void | Promise<void>
  deliveryTimeoutMs?: number
  record?: (record: TelemetryRecord) => void
  otlp?: { budget?: ReturnType<typeof createNodeOtlpBudget>; scheduledDelayMillis?: number } & (
    | { tracesUrl: string; logsUrl: string; retryDisconnects?: boolean; headers?: Record<string, string>; compression?: 'gzip' | 'none' }
    | { sendTraces: TraceTransport }
  )
  metrics?: { registry: MetricsRegistry; push?: MetricsPushOptions }
  sampling?: { traceRatio?: number }
}): { tracer: Tracer; observe: ObserveService; provide(context: CordisContext): void; state(): TelemetryHealth; flush: () => Promise<{ completed: boolean; failed: boolean; timedOut: boolean; exporterFlushed: boolean }>; shutdown: () => Promise<void> } {
  const timeoutMs = options.deliveryTimeoutMs ?? 1_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000) throw new Error('invalid optional evidence timeout')
  const enabled = options.enabled !== false
  const traceRatio = resolveTraceSampleRatio(options.sampling?.traceRatio)
  const http = options.otlp && 'tracesUrl' in options.otlp ? options.otlp : undefined
  if (http && (!URL.canParse(http.tracesUrl) || !URL.canParse(http.logsUrl))) throw new Error('invalid OTLP endpoint')
  const scheduledDelayMillis = resolveOtlpBatchDelayMs(options.otlp?.scheduledDelayMillis)
  const compression = (http?.compression ?? 'gzip') as unknown as import('@opentelemetry/otlp-exporter-base').CompressionAlgorithm
  const sink = buffered(enabled && !options.otlp ? options.emit : undefined, timeoutMs)
  const record = (value: TelemetryRecord) => {
    try { options.record?.(value) } catch { sink.invalid() }
    if (!options.otlp) sink.emit(value)
  }
  const defaults = {
    nodeId: options.nodeId ?? 'local',
    componentId: options.serviceName,
    version: options.version ?? '0.2.0',
  }
  const resource = resourceFromAttributes({ 'service.name': options.serviceName, 'service.version': options.version ?? '0.2.0', 'icode.node.id': options.nodeId ?? 'local', 'icode.schema.version': 1 })
  const otlpHealth: TelemetryHealth = { enabled: Boolean(enabled && options.otlp), queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false }
  const spanProcessors: SpanProcessor[] = []
  if (options.record) spanProcessors.push(new RecordProcessor(new RecordExporter(value => options.record!(value), defaults)))
  if (enabled && !options.otlp && options.emit) spanProcessors.push(new RecordProcessor(new RecordExporter(sink.emit, defaults)))
  const otlpAgents = new Set<{ destroy(): void }>()
  const registerOtlpAgent = <A extends { destroy(): void }>(agent: A): A => {
    if (otlpHealth.closed) agent.destroy()
    else otlpAgents.add(agent)
    return agent
  }
  const createOtlpAgent = async (protocol: string) => {
    const observeDetachedError = <S extends import('node:stream').Duplex>(socket: S): S => {
      socket?.on('error', error => {
        if (socket.listenerCount('error') === 1) {
          otlpHealth.lastError = safeText(error instanceof Error ? error.message : String(error), 512)
        }
      })
      return socket
    }
    if (protocol === 'http:') {
      const { Agent } = await import('node:http')
      class OtlpHttpAgent extends Agent {
        override createConnection(...args: Parameters<InstanceType<typeof Agent>['createConnection']>) {
          return observeDetachedError(super.createConnection(...args))
        }
      }
      return registerOtlpAgent(new OtlpHttpAgent({ keepAlive: true }))
    }
    const { Agent } = await import('node:https')
    class OtlpHttpsAgent extends Agent {
      override createConnection(...args: Parameters<InstanceType<typeof Agent>['createConnection']>) {
        return observeDetachedError(super.createConnection(...args))
      }
    }
    return registerOtlpAgent(new OtlpHttpsAgent({ keepAlive: true }))
  }
  const retryDisconnects = http?.retryDisconnects === true
  const batchDeadline = retryDisconnects ? 7_500 + timeoutMs : timeoutMs
  const traceDelegate = enabled && options.otlp
    ? 'sendTraces' in options.otlp ? transportExporter(options.otlp.sendTraces, timeoutMs)
      : new OTLPTraceExporter({ url: options.otlp.tracesUrl, headers: options.otlp.headers, timeoutMillis: timeoutMs, compression, httpAgentOptions: createOtlpAgent })
    : undefined
  const traceExporter = traceDelegate ? new HealthExporter<ReadableSpan>(traceDelegate, otlpHealth, batchDeadline, retryDisconnects,
    options.otlp?.budget, span => span.attributes['entry.scope'] === 'task') : undefined
  const logExporter = enabled && http ? new HealthExporter(new OTLPLogExporter({ url: http.logsUrl, headers: http.headers, timeoutMillis: timeoutMs, compression, httpAgentOptions: createOtlpAgent }), otlpHealth, batchDeadline, retryDisconnects, http.budget) : undefined
  if (traceExporter) spanProcessors.push(new HealthSpanProcessor(traceExporter, otlpHealth, batchDeadline, scheduledDelayMillis))
  const provider = new TracerProvider({ resource, forceFlushTimeoutMillis: timeoutMs, sampler: enabled ? new OperationBoundarySampler(traceRatio) : new AlwaysOffSampler(), spanProcessors })
  const loggerProvider = logExporter ? new LoggerProvider({ resource,
    processors: [new HealthLogProcessor(logExporter, otlpHealth, batchDeadline, scheduledDelayMillis)] }) : undefined
  const logger = loggerProvider?.getLogger(options.serviceName, options.version)
  const manager = new AsyncLocalStorageContextManager().enable()
  if (!context.setGlobalContextManager(manager)) manager.disable()
  propagation.setGlobalPropagator(new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  }))
  const tracer = provider.getTracer(options.serviceName, options.version)
  instrumentationFailures.set(tracer, sink.invalid)
  const checkedAttributes = (attributes: EvidenceAttributes | undefined) => {
    try { return safeAttributes(attributes) } catch { sink.invalid() }
  }
  const operationOwner = options.operationOwner ?? Symbol(options.serviceName)
  const currentOperationId = () => {
    for (let frame = operationContext.getStore(); frame; frame = frame.parent) {
      if (frame.owner === operationOwner) return frame.id
    }
  }
  const withinOperation = <T>(id: string, callback: () => T): T => currentOperationId() === id ? callback()
    : operationContext.run({ owner: operationOwner, id, parent: operationContext.getStore() }, callback)
  const lastGeneratedEventAt = new WeakMap<Span, number>()
  const emit = record
  const emitEvent = (name: string, attributes?: EvidenceAttributes, operationId?: string, error?: unknown, parent?: Span, sourceAt?: string) => {
    if (!enabled) return
    try {
      const span = parent?.spanContext() ?? trace.getSpan(context.active())?.spanContext()
      const sourceTimestamp = sourceAt && Number.isFinite(Date.parse(sourceAt)) ? Date.parse(sourceAt) : undefined
      const timestamp = sourceTimestamp ?? Math.max(Date.now(), parent ? lastGeneratedEventAt.get(parent) ?? 0 : 0)
      if (parent && sourceTimestamp === undefined) lastGeneratedEventAt.set(parent, timestamp)
      const at = new Date(timestamp).toISOString()
      const failed = error !== undefined || name === 'operation.failed'
      const checked = safeAttributes(attributes)
      const code = failed && failureCode(error)
      const requestedKind = checked?.['evidence.kind']
      const transactionId = checked?.['update.transaction.id']
      const rolloutId = checked?.['rollout.id']
      const explicitOperationId = checked?.['operation.id']
      const correlatedOperationId = operationId ?? (typeof explicitOperationId === 'string' ? explicitOperationId : typeof transactionId === 'string' ? transactionId : currentOperationId())
      const componentId = checked?.componentId
      const version = checked?.version
      const record: TelemetryRecord = {
        kind: requestedKind === 'snapshot' ? 'snapshot' : 'event', ...(correlatedOperationId ? { operationId: correlatedOperationId } : {}),
        ...(typeof transactionId === 'string' ? { transactionId } : {}), ...(typeof rolloutId === 'string' ? { rolloutId } : {}),
        traceId: span?.traceId ?? randomHex(16), spanId: randomHex(8),
        ...(span ? { parentSpanId: span.spanId } : {}), name: safeText(name, 128), startedAt: at, endedAt: at, status: failed ? 'error' : 'ok', ...defaults,
        ...(typeof componentId === 'string' ? { componentId: componentId.slice(0, 128) } : {}),
        ...(typeof version === 'string' ? { version: version.slice(0, 128) } : {}),
        ...(failed ? { error: errorEvidence(error) } : {}),
        attributes: code && checked?.['error.code'] === undefined ? safeAttributes({ 'error.code': code, ...checked }) : checked,
      }
      emit(record)
      const logAttributes = Object.fromEntries(Object.entries({
        'icode.schema.version': 1, 'icode.record.id': record.spanId, 'icode.record.kind': record.kind,
        'operation.id': record.operationId, 'update.transaction.id': record.transactionId, 'rollout.id': record.rolloutId,
        'event.name': record.name, 'icode.component.id': record.componentId, 'icode.component.version': record.version,
      }).filter((entry): entry is [string, string | number] => entry[1] !== undefined))
      const active = context.active()
      const activeSpan = trace.getSpan(active)?.spanContext()
      const logContext = parent ? trace.setSpan(active, parent)
        : activeSpan && isSpanContextValid(activeSpan) && activeSpan.traceFlags & TraceFlags.SAMPLED ? active
          : trace.setSpan(active, trace.wrapSpanContext({ traceId: record.traceId, spanId: record.spanId, traceFlags: TraceFlags.SAMPLED }))
      logger?.emit({ timestamp: Date.parse(at), context: logContext, eventName: record.name,
        severityNumber: failed ? 17 : 9,
        attributes: logAttributes,
        body: { attributes: record.attributes ?? {}, ...(record.error ? { error: record.error } : {}) },
      })
    } catch { sink.invalid() }
  }
  const metrics = enabled ? options.metrics : undefined
  const metricsRegistry = metrics?.registry
  const metricsScope = metrics?.push === undefined ? 'local' : 'node'
  const operationMetrics = metricsRegistry === undefined ? undefined : createObserveMetrics(metricsRegistry, options.serviceName, sink.invalid, metricsScope)
  const recordOperation = (name: string, startedAtMs: number, terminal: 'ok' | 'error') => {
    if (operationMetrics === undefined) return
    const operation = safeText(name, 128)
    operationMetrics.counter('icode_operation_total', { operation, terminal })
    operationMetrics.histogram('icode_operation_duration_seconds', { operation }, Math.max(0, Date.now() - startedAtMs) / 1000)
  }
  const observe: ObserveService = {
    enabled,
    headers() {
      const headers: Record<string, string> = {}
      traceHeaders(headers)
      const operationId = currentOperationId()
      if (operationId) headers['x-icode-operation-id'] = operationId
      return headers
    },
    event: (name, attributes, error, sourceAt) => emitEvent(name, attributes, undefined, error, undefined, sourceAt),
    runSync(name, attributes, callback) {
      const checked = checkedAttributes(attributes)
      const operationId = typeof checked?.['operation.id'] === 'string' ? checked['operation.id'].slice(0, 128) : currentOperationId() ?? randomUUID()
      const startedAtMs = Date.now()
      let failed = false
      try {
        if (!enabled) return withinOperation(operationId, () => callback({ id: operationId, event() {}, result() {} }))
        return withinOperation(operationId, () => tracer.startActiveSpan(safeText(name, 128), { attributes: { ...checked, 'icode.schema.version': 1, 'operation.id': operationId } }, span => {
          emitEvent('operation.started', { ...checked, name }, operationId, undefined, span)
          try {
            const value = callback({ id: operationId, traceId: span.spanContext().traceId,
              event: (eventName, values, sourceAt) => emitEvent(eventName, values, operationId, undefined, span, sourceAt),
              result(values) {
                try { span.setAttributes(Object.fromEntries(Object.entries(checkedAttributes(values) ?? {}).map(([key, value]) => [`result.${key}`, value]))) } catch { sink.invalid() }
              },
            })
            emitEvent('operation.completed', { ...checked, name }, operationId, undefined, span)
            return value
          } catch (error) {
            emitEvent('operation.failed', { ...checked, name }, operationId, error, span)
            try {
              recordSpanFailure(span, error, checked)
            } catch { sink.invalid() }
            throw error
          } finally { try { span.end() } catch { sink.invalid() } }
        }))
      } catch (error) {
        failed = true
        throw error
      } finally { recordOperation(name, startedAtMs, failed ? 'error' : 'ok') }
    },
    async run(name, attributes, callback, sourceStartedAt, sourceEndedAt) {
      const checked = checkedAttributes(attributes)
      const operationId = typeof checked?.['operation.id'] === 'string' ? checked['operation.id'].slice(0, 128) : currentOperationId() ?? randomUUID()
      const startedAtMs = Date.now()
      let failed = false
      try {
        if (!enabled) return await withinOperation(operationId, () => callback({ id: operationId, event() {}, result() {} }))
        return await withinOperation(operationId, () => inSpan(tracer, name, { ...checked, 'icode.schema.version': 1, 'operation.id': operationId }, async span => {
          emitEvent('operation.started', { ...checked, name }, operationId, undefined, span, sourceStartedAt)
          const operation: OperationScope = {
            id: operationId, traceId: span.spanContext().traceId,
            event: (eventName, values, sourceAt) => emitEvent(eventName, values, operationId, undefined, span, sourceAt),
            result(values) {
              try { span.setAttributes(Object.fromEntries(Object.entries(checkedAttributes(values) ?? {}).map(([key, value]) => [`result.${key}`, value]))) } catch { sink.invalid() }
            },
          }
          try {
            const result = await callback(operation)
            emitEvent('operation.completed', { ...checked, name }, operationId, undefined, span, sourceEndedAt)
            return result
          } catch (error) {
            emitEvent('operation.failed', { ...checked, name }, operationId, error, span, sourceEndedAt)
            throw error
          }
        }, context.active(), sourceStartedAt, sourceEndedAt))
      } catch (error) {
        failed = true
        throw error
      } finally { recordOperation(name, startedAtMs, failed ? 'error' : 'ok') }
    },
  }
  if (operationMetrics !== undefined) bindObserveMetrics(observe, operationMetrics)
  const withinDeadline = async (operation: Promise<unknown>, label: string) => {
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([operation.catch(error => {
        otlpHealth.lastError = error instanceof Error ? safeText(error.message, 512) : `optional evidence ${label} failed`
      }), new Promise<void>(resolve => { deadline = setTimeout(() => {
        otlpHealth.timedOut++
        otlpHealth.lastError = `optional evidence ${label} timed out`
        resolve()
      }, timeoutMs) })])
    } finally { if (deadline) clearTimeout(deadline) }
  }
  const flush = async () => {
    const failedBefore = state().failed
    let deadline: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      (async () => {
        const results = await Promise.allSettled([provider.forceFlush(), loggerProvider?.forceFlush({ timeoutMillis: timeoutMs }), sink.settle()])
        await Promise.all([traceExporter?.settle(), logExporter?.settle()])
        return { completed: true, rejected: results.some(result => result.status === 'rejected') }
      })(),
      new Promise<{ completed: boolean; rejected: boolean }>(resolve => { deadline = setTimeout(() => {
        otlpHealth.timedOut++
        otlpHealth.lastError = 'optional evidence flush timed out'
        resolve({ completed: false, rejected: false })
      }, timeoutMs) }),
    ])
    if (deadline) clearTimeout(deadline)
    const current = state()
    const failed = outcome.rejected || current.failed > failedBefore
    return { completed: outcome.completed, failed, timedOut: !outcome.completed,
      exporterFlushed: outcome.completed && !failed
      && current.failed === 0 && current.timedOut === 0 && current.dropped === 0 && current.inFlight === 0 && current.queued === 0 }
  }
  const state = (): TelemetryHealth => {
    const legacy = sink.state()
    return { ...legacy, enabled: enabled && Boolean(options.emit || options.otlp), inFlight: legacy.inFlight + otlpHealth.inFlight,
      timedOut: legacy.timedOut + otlpHealth.timedOut,
      dropped: legacy.dropped + otlpHealth.dropped,
      failed: legacy.failed + otlpHealth.failed, delivered: legacy.delivered + otlpHealth.delivered,
      invalid: legacy.invalid + otlpHealth.invalid, lastError: otlpHealth.lastError ?? legacy.lastError, lastReportedAt: otlpHealth.lastReportedAt ?? legacy.lastReportedAt }
  }
  if (metricsRegistry !== undefined && metricsScope === 'local') metricsRegistry.provider(() => telemetryHealthPoints(state(), options.serviceName))
  const stopMetricsPush = metrics?.push === undefined ? undefined : startMetricsPush({
    registry: metrics.registry, componentId: options.serviceName, version: options.version ?? '0.2.0', ...metrics.push, onInvalid: sink.invalid,
  })
  return { tracer, observe, state, flush, provide(context) { context.provide('observe', observe) }, shutdown: async () => {
    await stopMetricsPush?.()
    await withinDeadline((async () => {
      const settled = await Promise.allSettled([provider.shutdown(), loggerProvider?.shutdown(), sink.shutdown()])
      const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'telemetry shutdown failed')
    })(), 'shutdown')
    otlpHealth.closed = true
    traceExporter?.cancelRetries()
    logExporter?.cancelRetries()
    for (const agent of otlpAgents) agent.destroy()
    otlpAgents.clear()
  } }
}

export function incomingContext(headers: Record<string, string | string[] | undefined>, parent = context.active()): Context {
  return propagation.extract(parent, headers, {
    get(carrier, key) {
      const value = carrier[key.toLowerCase()]
      return Array.isArray(value) ? value[0] : value
    },
    keys: (carrier) => Object.keys(carrier),
  })
}

export function traceHeaders(target: Record<string, string>): void {
  propagation.inject(context.active(), target)
}

export function recordTraceHeaders(record: Pick<TelemetryRecord, 'traceId' | 'spanId'>): Record<string, string> {
  return { traceparent: `00-${record.traceId}-${record.spanId}-01` }
}

export function recordContext(record: Pick<TelemetryRecord, 'traceId' | 'spanId'>): Context {
  return trace.setSpanContext(context.active(), { traceId: record.traceId, spanId: record.spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true })
}

function failureCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return
  const code = Object.getOwnPropertyDescriptor(error, 'code')?.value
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code
}

function recordSpanFailure(span: Span, error: unknown, attributes: Attributes | undefined) {
  const evidence = errorEvidence(error)
  span.recordException({ name: evidence.type, message: evidence.message, stack: evidence.stack })
  span.setStatus({ code: SpanStatusCode.ERROR, message: evidence.message })
  const code = failureCode(error)
  if (code && attributes?.['error.code'] === undefined) span.setAttribute('error.code', code)
}

export async function inSpan<T>(tracer: Tracer, name: string, attributes: Attributes, run: (span: Span) => Promise<T>, parent = context.active(), sourceStartedAt?: string, sourceEndedAt?: string): Promise<T> {
  let outcome: Promise<T> | undefined
  const optional = (work: () => void) => { try { work() } catch { instrumentationFailures.get(tracer)?.() } }
  try {
    const sourceTime = sourceStartedAt && Number.isFinite(Date.parse(sourceStartedAt)) ? Date.parse(sourceStartedAt) : undefined
    const sourceEnd = sourceEndedAt && Number.isFinite(Date.parse(sourceEndedAt)) ? Date.parse(sourceEndedAt) : undefined
    const validEnd = sourceEnd !== undefined && (sourceTime === undefined || sourceEnd >= sourceTime) ? sourceEnd : undefined
    return await tracer.startActiveSpan(safeText(name, 128), { attributes: { ...safeAttributes(attributes), 'icode.schema.version': 1 }, ...(sourceTime === undefined ? {} : { startTime: sourceTime }) }, parent, span => {
      outcome = (async () => {
        try { return await run(span) }
        catch (error) {
          optional(() => {
            recordSpanFailure(span, error, attributes)
          })
          throw error
        } finally { optional(() => { if (validEnd !== undefined) span.end(validEnd); else span.end() }) }
      })()
      return outcome
    })
  } catch (error) {
    if (outcome) return outcome
    instrumentationFailures.get(tracer)?.()
    return run(trace.wrapSpanContext({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: TraceFlags.NONE }))
  }
}
