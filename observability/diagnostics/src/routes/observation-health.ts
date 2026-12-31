// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { json } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { ObservationArchiveState, TelemetryHealth } from '../../../telemetry/contracts/evidence.js'
import type { ObservationHealthView, ObservationServiceHealth, ObservationStorageHealth, QueryLimitHealth } from '../../contracts/observation-health.js'
import type { AlertDeliveryHealth } from '../../contracts/alerts-and-tools.js'
import type { BusinessConfirmationHealth } from '../../contracts/observation-health.js'
import type { FeatureHistoryProjection } from '../history-projection.js'
import { buildObservationHealth, summarizeBusinessConfirmation } from '../observation-health.js'

const confirmationWindowMs = 60 * 60 * 1000

export interface ObservationHealthRouteCapabilities {
  sessionForAdmin(request: IncomingMessage): Promise<AdminActor>
  history?: FeatureHistoryProjection
  now(): number
  requestTelemetry: { observe: ObserveService }
  telemetry(): TelemetryHealth
  observationStorage(): ObservationStorageHealth
  archive(): ObservationArchiveState | null
  nodeOtlpIngress(): { missing: number; unknown: number; revoked: number; limited: number; accepted: number }
  queryLimits(): QueryLimitHealth
  serviceDiagnostics?(): Promise<ObservationServiceHealth | null>
  alertDelivery?(): AlertDeliveryHealth
  authorizeWrite?(request: IncomingMessage): Promise<AdminActor>
  acknowledgeEvidenceGap?(): Promise<string | null>
  onGapAcknowledged?(event: { actor: AdminActor; acknowledgedAt: string }): Promise<unknown> | void
}

export function createObservationHealthRoute(capabilities: ObservationHealthRouteCapabilities) {
  const { sessionForAdmin, history, now, requestTelemetry, telemetry, observationStorage, archive, nodeOtlpIngress, queryLimits, serviceDiagnostics } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/diagnostics/observation-health/evidence-gap/acknowledge') {
      if (!capabilities.authorizeWrite || !capabilities.acknowledgeEvidenceGap) throw new HttpError(403, 'evidence gap acknowledge is unavailable')
      const actor = await capabilities.authorizeWrite(request)
      if ([...url.searchParams.keys()].length) throw new HttpError(400, 'invalid observation health query')
      const acknowledgedAt = await capabilities.acknowledgeEvidenceGap()
      if (acknowledgedAt === null) throw new HttpError(409, 'no active evidence gap')
      await capabilities.onGapAcknowledged?.({ actor, acknowledgedAt })
      requestTelemetry.observe.event('control.observation-health.evidence_gap.acknowledged', { acknowledgedAt })
      return json(response, 200, { acknowledgedAt })
    }
    if (request.method !== 'GET' || url.pathname !== '/api/diagnostics/observation-health') return
    await sessionForAdmin(request)
    if ([...url.searchParams.keys()].length) throw new HttpError(400, 'invalid observation health query')
    const nowMs = now()
    let businessConfirmation: BusinessConfirmationHealth
    if (!history) businessConfirmation = { available: false, reason: 'feature history unavailable' }
    else {
      try {
        const result = await history.query({ resolution: '5m', sinceMs: nowMs - confirmationWindowMs, untilMs: nowMs, nowMs })
        businessConfirmation = summarizeBusinessConfirmation(result)
      } catch (error) {
        businessConfirmation = { available: false, reason: error instanceof Error ? error.message : 'feature history unavailable' }
      }
    }
    let service: ObservationServiceHealth | null = null
    if (serviceDiagnostics) {
      try {
        service = await serviceDiagnostics()
      } catch (error) {
        service = { configured: true, lastError: error instanceof Error ? error.message : 'service diagnostics unavailable' }
      }
    }
    const view: ObservationHealthView = buildObservationHealth({
      nowMs,
      telemetry: telemetry(),
      observationStorage: observationStorage(),
      archive: archive(),
      nodeOtlpIngress: nodeOtlpIngress(),
      queryLimits: queryLimits(),
      history: history ? history.health() : { available: false, refreshedAt: null, rawOldestAt: null, rawNewestAt: null, gaps: [], unavailableReason: 'feature history unavailable' },
      businessConfirmation,
      service,
      ...(capabilities.alertDelivery ? { alertDelivery: capabilities.alertDelivery() } : {}),
    })
    requestTelemetry.observe.event('control.observation-health.read', { issues: view.issues.length })
    return json(response, 200, view)
  }
}
