// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createAgentReader } from '../agents/reader.js'
import { agentFleet } from '../agents/inventory.js'
import { createAgentInventoryRoute } from '../routes/agent-inventory.js'
import { createDiagnosticToolkit } from '../../../observability/diagnostics/src/diagnostic-tools.js'
import { buildObservationHealth, summarizeBusinessConfirmation } from '../../../observability/diagnostics/src/observation-health.js'
import { createDiagnosticQueryRoutes } from '../../../observability/diagnostics/src/routes/queries.js'
import { createObservabilityInsightsRoutes } from '../../../observability/diagnostics/src/routes/observability-insights.js'
import { createHistoryRoutes } from '../../../observability/diagnostics/src/routes/history.js'
import { createObservationHealthRoute } from '../../../observability/diagnostics/src/routes/observation-health.js'
import { createServerLogRoutes } from '../../../observability/diagnostics/src/routes/server-logs.js'
import type { BusinessConfirmationHealth, ObservationServiceHealth, ObservationStorageHealth, QueryLimitHealth } from '../../../observability/diagnostics/contracts/observation-health.js'
import { createTelemetryRoutes } from '../../../observability/telemetry/src/routes/telemetry.js'
import { createMetricsRoute } from '../../../observability/telemetry/src/routes/metrics.js'
import { createMetricsSnapshotStore } from '../../../observability/telemetry/src/metrics/snapshots.js'
import { observationMetricPoints } from '../../../observability/diagnostics/src/observation-metrics.js'
import { alertDeliveryMetricPoints } from '../../../observability/diagnostics/src/observation-metrics.js'
import { createAlertDelivery } from '../../../observability/diagnostics/src/alert-delivery.js'
import { createReleaseEvidenceRoutes } from '../routes/release-evidence.js'
import { auditActor } from '../security/audit-log.js'
import type { ControlContext } from './context.js'

const CONFIRMATION_WINDOW_MS = 60 * 60 * 1000

export function createControlObservability(runtime: ControlContext) {
  const {
    featureCatalog, observation, observationStorage, appendObservations, problemTriage, observabilityAlerts,
    state, readStore, telemetry, requestTelemetry, logs, serverLogs, now, authorizeAdmin, securityAudit, authorizeAgentRead,
    authorizeBusiness, nodeForCredential, publicFeatureRollout, historyProjection,
    metrics, metricsToken, metricsSnapshotTtlMs,
  } = runtime

  const agents = createAgentReader(observation, now)
  const globalDiagnostics = (permission: 'diagnostics:read' | 'diagnostics:export') =>
    (request: Parameters<typeof authorizeAdmin>[0]) => readStore(async () => authorizeAdmin(request, { permission, allowGroupScoped: false }))
  const diagnosticActor = (permission: 'diagnostics:read' | 'diagnostics:export') =>
    (request: Parameters<typeof authorizeAdmin>[0]) => runtime.readDiagnostic(
      () => authorizeAdmin(request, { permission }), (actor, diagnosticNodeIds) => ({ ...actor, diagnosticNodeIds }),
    )
  const diagnosticsWriteAdmin = (request: Parameters<typeof authorizeAdmin>[0]) =>
    readStore(async () => authorizeAdmin(request, { permission: 'operations:write' }))
  const queryLimits: QueryLimitHealth = { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null }
  const recordQueryRejection = (event: { status: number; reason: string }) => {
    if (event.status === 422) queryLimits.budgetRejected++
    else if (event.status === 429) queryLimits.busy++
    queryLimits.lastRejectedAt = new Date(now()).toISOString()
    queryLimits.lastReason = event.reason
  }
  const onExport = (event: {
    actor: Parameters<typeof auditActor>[0]
    action: string
    path: string
    returnedCount: number
    target?: Record<string, string | number | boolean | null>
  }) => securityAudit.append({
    actor: auditActor(event.actor),
    category: 'diagnostics-export',
    action: event.action,
    method: 'GET',
    path: event.path,
    outcome: 'allowed',
    returnedCount: event.returnedCount,
    ...(event.target ? { target: event.target } : {}),
  })
  const readStorageHealth = (): ObservationStorageHealth => ({
    startedAt: observationStorage.startedAt,
    lastReceivedAt: observationStorage.lastReceivedAt,
    lastSavedAt: observationStorage.lastSavedAt,
    queued: observationStorage.queued,
    queuedBytes: observationStorage.queuedBytes,
    dropped: observationStorage.dropped,
    evicted: observationStorage.evicted ?? 0,
    evictedImportant: observationStorage.evictedImportant ?? 0,
    archivedImportant: observationStorage.archivedImportant ?? 0,
    expiredImportant: observationStorage.expiredImportant ?? 0,
    duplicates: observationStorage.duplicates,
    saveFailures: observationStorage.saveFailures,
    restoreFailures: observationStorage.restoreFailures,
    cleanupFailures: observationStorage.cleanupFailures,
    readFailures: observationStorage.readFailures,
    evidenceGap: observationStorage.evidenceGap,
    evidenceGapSince: observationStorage.evidenceGapSince ?? null,
    evidenceGapLastAt: observation.evidenceGapLastAt,
    stored: observation.count,
  })
  const readServiceDiagnostics = !runtime.options.businessUrl || !runtime.serverBundles.diagnostics
    ? async (): Promise<ObservationServiceHealth> => ({ configured: false })
    : async (): Promise<ObservationServiceHealth> => {
        const diagnostics = await runtime.serverBundles.diagnostics!()
        return {
          configured: true,
          ...(diagnostics.dropped !== undefined ? { dropped: diagnostics.dropped } : {}),
          ...(diagnostics.writeFailures !== undefined ? { writeFailures: diagnostics.writeFailures } : {}),
          ...(diagnostics.lastError !== undefined ? { lastError: diagnostics.lastError } : {}),
          ...(diagnostics.observation ? { observation: diagnostics.observation } : {}),
          ...(diagnostics.runtime ? { runtime: diagnostics.runtime } : {}),
        }
      }
  const metricsSnapshots = createMetricsSnapshotStore({ ttlMs: metricsSnapshotTtlMs })
  const alertDelivery = createAlertDelivery({
    filePath: `${runtime.dataFile}.alert-delivery.json`,
    url: runtime.options.alertWebhookUrl,
    token: runtime.options.alertWebhookToken,
    now,
  })
  metrics.provider(() => alertDeliveryMetricPoints(alertDelivery.state()))
  metrics.provider(() => observationMetricPoints({
    storage: readStorageHealth(),
    archive: observation.archiveState ?? null,
    queryLimits: { ...queryLimits },
    history: historyProjection.health(),
  }))
  const readObservationHealth = async (options?: { refresh?: boolean }) => {
    const nowMs = now()
    let businessConfirmation: BusinessConfirmationHealth
    try {
      const result = await historyProjection.query(
        { resolution: '5m', sinceMs: nowMs - CONFIRMATION_WINDOW_MS, untilMs: nowMs, nowMs },
        options?.refresh === undefined ? undefined : { refresh: options.refresh },
      )
      businessConfirmation = summarizeBusinessConfirmation(result)
    } catch (error) {
      businessConfirmation = { available: false, reason: error instanceof Error ? error.message : 'feature history unavailable' }
    }
    let service: ObservationServiceHealth | null = null
    try {
      service = await readServiceDiagnostics()
    } catch (error) {
      service = { configured: true, lastError: error instanceof Error ? error.message : 'service diagnostics unavailable' }
    }
    return buildObservationHealth({
      nowMs,
      telemetry: telemetry.state(),
      observationStorage: readStorageHealth(),
      archive: observation.archiveState,
      nodeOtlpIngress: runtime.nodeOtlpIngress,
      queryLimits: { ...queryLimits },
      history: historyProjection.health(),
      businessConfirmation,
      service,
      alertDelivery: alertDelivery.state(),
    })
  }
  const toolkit = createDiagnosticToolkit({
    observation,
    catalog: featureCatalog,
    history: historyProjection,
    triageStore: problemTriage,
    readAgentLifecycle: agents.lifecycle,
    readObservationHealth,
    now,
  })
  const routes = {
    metrics: createMetricsRoute({
      registry: metrics, token: metricsToken, snapshots: metricsSnapshots,
      visibleNodeIds: () => runtime.publicNodes().map(node => node.id),
    }),
    telemetry: createTelemetryRoutes({
      nodeOtlpIngress: runtime.nodeOtlpIngress,
      requestTelemetry, observationStorage, observation, logs, telemetry, authorizeBusiness,
      runtimeHealth: () => runtime.runtimeHealth.read(),
      clientLogStorageHealth: () => ({ ...runtime.clientLogStorage.health() }),
      artifactStorageHealth: () => ({ ...runtime.artifactStorage.health() }),
      authorizeControlBrowser: request => readStore(async () => authorizeAdmin(request, { permission: 'diagnostics:read' }).userId),
      checkObservationCapacity: observation.checkCapacity,
      appendEntryFact: runtime.entryLedger.append,
      async appendObservations(records) {
        await appendObservations(records)
        agents.accept(records)
        historyProjection.notify(records)
      },
      readStore, recordIdentity: (request, denied) => nodeForCredential(request, denied).id,
      metricsSnapshots,
    }),
    serverLogs: createServerLogRoutes({
      sessionForAdmin: globalDiagnostics('diagnostics:read'),
      authorizeExport: globalDiagnostics('diagnostics:export'),
      onExport,
      authorizeBusiness,
      serverLogs,
      now,
    }),
    agentInventory: createAgentInventoryRoute({
      adminFleet: request => runtime.readDiagnostic(
        () => authorizeAdmin(request, { permission: ['fleet:read', 'diagnostics:read'] }),
        (_, nodeIds) => {
          const nodes = runtime.publicNodes().filter(node => !nodeIds || nodeIds.has(node.id))
          return { ...agentFleet(nodes), diagnosticNodeIds: nodeIds }
        },
      ),
      visibleNodeIds: () => runtime.publicNodes().map(node => node.id),
      read: agents.read, history: agents.history, lifecycle: agents.lifecycle,
    }),
    diagnosticQuery: createDiagnosticQueryRoutes({
      sessionForAdmin: diagnosticActor('diagnostics:read'),
      authorizeExport: diagnosticActor('diagnostics:export'),
      authorizeTriageWrite: diagnosticsWriteAdmin,
      onExport,
      onTriageUpdate: event => securityAudit.append({
        actor: auditActor(event.actor),
        category: 'operation',
        action: 'problem.triage.update',
        method: 'PATCH',
        path: '/api/evidence/problem-triage',
        outcome: 'allowed',
        target: {
          fingerprint: event.fingerprint,
          status: event.status,
          ...(event.linkedTaskId ? { linkedTaskId: event.linkedTaskId } : {}),
        },
      }),
      authorizeAgentRead: request => runtime.readDiagnostic(
        () => authorizeAgentRead(request), (actor, diagnosticNodeIds) => actor && { ...actor, diagnosticNodeIds },
      ),
      visibleNodeIds: () => runtime.publicNodes().map(node => node.id),
      observation, requestTelemetry, featureCatalog, now,
      triageStore: problemTriage,
      readServerLogs: async filter => serverLogs.query(filter),
      onQueryRejected: recordQueryRejection,
      observationHealth: () => {
        const archive = observation.archiveState
        return { ...observationStorage, archiveDropped: archive.droppedRecords, archiveFlushFailures: archive.flushFailures,
          archiveEnabled: archive.enabled, archiveRetentionHours: archive.retentionHours, archiveOldestAt: archive.oldestAt,
          archiveAllOldestAt: archive.allOldestAt, archivePrunedChunks: archive.prunedChunks }
      },
    }),
    observabilityInsights: createObservabilityInsightsRoutes({
      sessionForAdmin: diagnosticActor('diagnostics:read'),
      authorizeWrite: diagnosticsWriteAdmin,
      onAlertsEvaluate: event => securityAudit.append({
        actor: auditActor(event.actor),
        category: 'operation',
        action: 'observability.alerts.evaluate',
        method: 'POST',
        path: '/api/observability/alerts/evaluate',
        outcome: 'allowed',
        target: { activeCount: event.activeCount, resolvedCount: event.resolvedCount },
      }),
      onEvaluateError: error => runtime.context.logger('observation').error('control.observability.alerts.evaluate_failed', error),
      visibleNodeIds: () => runtime.publicNodes().map(node => node.id),
      fleetNodeIds: () => runtime.publicNodes().map(node => node.id),
      observation,
      catalog: featureCatalog,
      history: historyProjection,
      alerts: observabilityAlerts,
      entryLedger: runtime.entryLedger,
      deliveryStatus: alert => alertDelivery.status(alert),
      onAlertsEvaluated: envelope => alertDelivery.deliver(envelope),
      toolkit,
      readAgentLifecycle: agents.lifecycle,
      readObservationHealth,
      requestTelemetry,
      now,
    }),
    featureHistory: createHistoryRoutes({
      sessionForAdmin: globalDiagnostics('diagnostics:read'),
      history: historyProjection,
      requestTelemetry,
      now,
    }),
    observationHealth: createObservationHealthRoute({
      sessionForAdmin: globalDiagnostics('diagnostics:read'),
      authorizeWrite: diagnosticsWriteAdmin,
      acknowledgeEvidenceGap: () => observation.acknowledgeEvidenceGap(),
      onGapAcknowledged: event => securityAudit.append({
        actor: auditActor(event.actor),
        category: 'operation',
        action: 'diagnostics.evidence-gap.acknowledge',
        method: 'POST',
        path: '/api/diagnostics/observation-health/evidence-gap/acknowledge',
        outcome: 'allowed',
        target: { acknowledgedAt: event.acknowledgedAt },
      }),
      history: historyProjection,
      now,
      requestTelemetry,
      telemetry: () => telemetry.state(),
      observationStorage: readStorageHealth,
      archive: () => observation.archiveState,
      nodeOtlpIngress: () => runtime.nodeOtlpIngress,
      queryLimits: () => ({ ...queryLimits }),
      serviceDiagnostics: readServiceDiagnostics,
      alertDelivery: () => alertDelivery.state(),
    }),
    releaseEvidence: createReleaseEvidenceRoutes({
      sessionForAdmin: request => readStore(async () => authorizeAdmin(request, {
        permission: 'diagnostics:read', allowGroupScoped: request.method === 'GET' ? false : undefined,
      })),
      observation, state, publicFeatureRollout, observationStorage,
    }),
  }
  return {
    routes,
    start: () => {
      historyProjection.start()
      routes.observabilityInsights.start()
    },
    close: async () => {
      await routes.observabilityInsights.close()
      await runtime.entryLedger.close()
      await alertDelivery.close()
      await historyProjection.close()
    },
  }
}
