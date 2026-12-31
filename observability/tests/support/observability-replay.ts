// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { deriveAgentExecutionLifecycles } from '../../../console/src/agents/lifecycle.js'
import type { ObservationRecordReader, TelemetryReadWindow, TelemetryRecord } from '../../telemetry/contracts/evidence.js'
import { createAlertDelivery, type AlertNotificationPayload } from '../../diagnostics/src/alert-delivery.js'
import { alertHistoryWindow, createObservabilityAlertStore } from '../../diagnostics/src/alert-engine.js'
import type { AlertDeliveryHealth, AlertRuleConfig, ObservabilityAlertEnvelope } from '../../diagnostics/contracts/alerts-and-tools.js'
import type { FeatureHistoryResult, VersionQualityComparisonResult } from '../../diagnostics/contracts/history.js'
import type { ObservationHealthView } from '../../diagnostics/contracts/observation-health.js'
import { generatedFeatureCatalog } from '../../diagnostics/src/feature-catalog.generated.js'
import type { FeatureCatalog } from '../../diagnostics/src/feature-analysis.js'
import { openFeatureHistoryProjection } from '../../diagnostics/src/history-projection.js'
import { buildObservationHealth, summarizeBusinessConfirmation, type ObservationHealthInputs } from '../../diagnostics/src/observation-health.js'
import { collectObservabilityAlertInputs } from '../../diagnostics/src/alert-evidence.js'

export const replayBaseMs = Date.parse('2026-12-20T00:00:00.000Z')
export const replayMinute = 60_000
export const replayIso = (ms: number) => new Date(ms).toISOString()

export type AgentLaunchOutcome = 'completed' | 'rejected' | 'failed' | 'pending'

export interface AgentLaunchSample {
  id: string
  atMs: number
  version: string
  outcome: AgentLaunchOutcome
  nodeId?: string
  durationMs?: number
}

export function agentLaunchRecords(sample: AgentLaunchSample): TelemetryRecord[] {
  const digest = createHash('sha256').update(sample.id).digest('hex')
  const traceId = digest.slice(0, 32)
  const spanId = digest.slice(32, 48)
  const durationMs = sample.durationMs ?? 500
  const base = {
    traceId,
    spanId,
    nodeId: sample.nodeId ?? 'node-1',
    componentId: 'agent-execution',
    version: sample.version,
    operationId: `op-${sample.id}`,
    attributes: { 'business.instance.id': `biz-${sample.id}`, name: 'agent.work.start' },
  }
  const startedAt = replayIso(sample.atMs)
  const endedAt = replayIso(sample.atMs + durationMs)
  const started: TelemetryRecord = {
    ...base,
    kind: 'event',
    parentSpanId: spanId,
    name: 'operation.started',
    status: 'ok',
    startedAt: replayIso(sample.atMs + 1),
    endedAt: replayIso(sample.atMs + 1),
  }
  if (sample.outcome === 'pending') return [started]
  const failed = sample.outcome === 'failed'
  const checkpoint = sample.outcome === 'completed'
    ? 'agent.work.confirmed'
    : sample.outcome === 'rejected' ? 'agent.work.rejected' : 'operation.failed'
  const error = failed ? { type: 'Error', message: 'launch refused' } : undefined
  return [
    { ...base, kind: 'span', name: 'agent.work.start', status: failed ? 'error' : 'ok', startedAt, endedAt, ...(error ? { error } : {}) },
    started,
    {
      ...base,
      kind: 'event',
      parentSpanId: spanId,
      name: checkpoint,
      status: failed ? 'error' : 'ok',
      startedAt: endedAt,
      endedAt,
      ...(error ? { error } : {}),
    },
  ]
}

export interface ReplayCollectionState {
  dropped: number
  saveFailures: number
  evidenceGap: boolean
  evidenceGapSince: string | null
  evidenceGapLastAt: string | null
}

export interface ReplayTick {
  atMs: number
  at: string
  history15m: FeatureHistoryResult
  comparisons: VersionQualityComparisonResult[]
  health: ObservationHealthView
  envelope: ObservabilityAlertEnvelope
  notifications: AlertNotificationPayload[]
  delivery: AlertDeliveryHealth
}

export interface ObservabilityReplay {
  readonly baseMs: number
  readonly collection: ReplayCollectionState
  ingest(samples: readonly AgentLaunchSample[]): void
  setRawEvidenceFault(fault: ((sinceMs: number, untilMs: number) => boolean) | undefined): void
  tick(atMs: number, options?: { refresh?: boolean }): Promise<ReplayTick>
  compareVersions(baselineVersion: string, candidateVersion: string): Promise<VersionQualityComparisonResult>
  close(): Promise<void>
}

export async function openObservabilityReplay(options: {
  root: string
  catalog?: FeatureCatalog
  nodes?: readonly string[]
  alertConfig?: Partial<AlertRuleConfig>
  startedAtMs?: number
}): Promise<ObservabilityReplay> {
  const catalog = options.catalog ?? generatedFeatureCatalog
  const nodes = [...(options.nodes ?? ['node-1'])]
  const nodeSet = new Set(nodes)
  const componentId = catalog.features.flatMap(feature => feature.paths)
    .flatMap(path => path.operations)
    .find(operation => operation.name === 'agent.work.start')?.componentId ?? 'agent-execution'
  const startedAtMs = options.startedAtMs ?? replayBaseMs
  let clockMs = startedAtMs
  const records: TelemetryRecord[] = []
  const collection: ReplayCollectionState = { dropped: 0, saveFailures: 0, evidenceGap: false, evidenceGapSince: null, evidenceGapLastAt: null }
  let rawEvidenceFault: ((sinceMs: number, untilMs: number) => boolean) | undefined
  const notifications: AlertNotificationPayload[] = []

  const readRange = (window: TelemetryReadWindow) => ({
    sinceMs: window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY,
    untilMs: window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY,
  })
  const selectWindow = (window: TelemetryReadWindow, predicate: (record: TelemetryRecord) => boolean = () => true, limit?: number) => {
    const { sinceMs, untilMs } = readRange(window)
    const matched = records.filter(record => {
      const at = Date.parse(record.startedAt)
      if (!(at >= sinceMs && at < untilMs)) return false
      if (window.status !== undefined && record.status !== window.status) return false
      if (window.nodeIds !== undefined && !window.nodeIds.includes(record.nodeId)) return false
      if (window.traceId !== undefined && record.traceId !== window.traceId) return false
      return predicate(record)
    })
    return limit === undefined ? matched : matched.slice(0, limit)
  }
  const selectPredicate = (predicate: (record: TelemetryRecord) => boolean = () => true, limit?: number) => {
    const matched = records.filter(predicate)
    return limit === undefined ? matched : matched.slice(0, limit)
  }

  const observation: ObservationRecordReader = {
    get count() { return records.length },
    async readRecords(predicate = () => true, limit) { return selectPredicate(predicate, limit) },
    async readWindow(window, predicate = () => true, limit) { return selectWindow(window, predicate, limit) },
    async readEvidence(predicate = () => true) { return { available: true as const, records: records.filter(predicate) } },
  }
  const projectionObservation: ObservationRecordReader = {
    get count() { return records.length },
    async readRecords(predicate = () => true, limit) { return selectPredicate(predicate, limit) },
    async readWindow(window, predicate = () => true, limit) {
      const { sinceMs, untilMs } = readRange(window)
      if (rawEvidenceFault?.(sinceMs, untilMs)) throw new Error('raw observation interval unreadable')
      return selectWindow(window, predicate, limit)
    },
    async readEvidence(predicate = () => true) { return { available: true as const, records: records.filter(predicate) } },
  }

  const projection = await openFeatureHistoryProjection({
    file: join(options.root, 'feature-history.json'),
    observation: projectionObservation,
    catalog,
    now: () => clockMs,
    visibleNodeIds: () => nodes,
    rawCoverage: () => ({ oldestAt: replayIso(startedAtMs), newestAt: replayIso(Math.max(startedAtMs, clockMs)), available: true }),
    minRefreshIntervalMs: 0,
  })
  const alertStore = await createObservabilityAlertStore({
    filePath: join(options.root, 'alerts.json'),
    ...(options.alertConfig ? { config: options.alertConfig } : {}),
    now: () => clockMs,
  })

  const delivery = createAlertDelivery({
    filePath: join(options.root, 'control.json.alert-delivery.json'),
    url: 'http://127.0.0.1:9/alerts',
    now: () => clockMs,
    request: async (_input, init) => {
      notifications.push(JSON.parse(String(init?.body)) as AlertNotificationPayload)
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  const readObservationHealth = async (): Promise<ObservationHealthView> => {
    const nowMs = clockMs
    let businessConfirmation: ObservationHealthInputs['businessConfirmation']
    try {
      const confirmation = await projection.query(
        { resolution: '5m', sinceMs: nowMs - 60 * replayMinute, untilMs: nowMs, nowMs },
        { refresh: false },
      )
      businessConfirmation = summarizeBusinessConfirmation(confirmation)
    } catch (error) {
      businessConfirmation = { available: false, reason: error instanceof Error ? error.message : 'feature history unavailable' }
    }
    const lastAt = records.reduce<string | null>((latest, record) => (
      !latest || Date.parse(record.endedAt) > Date.parse(latest) ? record.endedAt : latest
    ), null)
    return buildObservationHealth({
      nowMs,
      telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: records.length, closed: false },
      observationStorage: {
        startedAt: replayIso(startedAtMs),
        lastReceivedAt: lastAt,
        lastSavedAt: lastAt,
        queued: 0,
        queuedBytes: 0,
        dropped: collection.dropped,
        evicted: 0,
        evictedImportant: 0,
        duplicates: 0,
        saveFailures: collection.saveFailures,
        restoreFailures: 0,
        cleanupFailures: 0,
        readFailures: 0,
        evidenceGap: collection.evidenceGap,
        evidenceGapSince: collection.evidenceGapSince,
        evidenceGapLastAt: collection.evidenceGapLastAt,
        stored: records.length,
      },
      archive: {
        enabled: true,
        maxBytes: 64 * 1024 * 1024,
        retentionHours: 24 * 30,
        errorsRetentionHours: 24 * 30,
        compressedBytes: 0,
        chunkCount: 0,
        errorChunkCount: 0,
        bufferedRecords: 0,
        bufferedBytes: 0,
        archivedRecords: records.length,
        droppedRecords: 0,
        prunedChunks: 0,
        prunedBytes: 0,
        flushFailures: 0,
        readFailures: 0,
        oldestAt: lastAt,
        allOldestAt: lastAt,
        newestAt: lastAt,
        lastFlushedAt: lastAt,
        lastError: null,
      },
      nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: records.length },
      queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
      history: projection.health(),
      businessConfirmation,
      service: null,
      alertDelivery: delivery.state(),
    })
  }

  return {
    baseMs: startedAtMs,
    collection,
    ingest(samples) {
      records.push(...samples.flatMap(agentLaunchRecords))
    },
    setRawEvidenceFault(fault) {
      rawEvidenceFault = fault
    },
    async tick(atMs, tickOptions) {
      clockMs = atMs
      if (tickOptions?.refresh !== false) await projection.refresh({ force: true })
      const health = await readObservationHealth()
      const inputs = await collectObservabilityAlertInputs({
        observation,
        catalog,
        history: projection,
        minSamples: alertStore.config.minSamples,
        concentratedFaultWindowMinutes: alertStore.config.concentratedFaultWindowMinutes,
        readAgentLifecycle: async () => deriveAgentExecutionLifecycles([], undefined, atMs),
        readObservationHealth: async () => health,
      }, atMs, nodeSet)
      const envelope = await alertStore.reconcile(inputs, nodeSet)
      const notificationStart = notifications.length
      delivery.deliver(envelope)
      await delivery.flush()
      const history15m = await projection.query(
        { resolution: '5m', ...alertHistoryWindow(atMs), nowMs: atMs },
        { refresh: false },
      )
      return {
        atMs,
        at: replayIso(atMs),
        history15m,
        comparisons: inputs.releaseComparisons,
        health,
        envelope,
        notifications: notifications.slice(notificationStart),
        delivery: delivery.state(),
      }
    },
    compareVersions(baselineVersion, candidateVersion) {
      return projection.versionComparison({
        resolution: '1h',
        sinceMs: clockMs - 24 * 60 * replayMinute,
        untilMs: clockMs,
        nowMs: clockMs,
        componentId,
        baselineVersion,
        candidateVersion,
      }, { refresh: false })
    },
    async close() {
      await delivery.close()
      await alertStore.close()
      await projection.close()
    },
  }
}
