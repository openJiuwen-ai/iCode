// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { AgentExecutionLifecycleQuery, AgentExecutionLifecycleReport } from '../../../../console/contracts/agent-inventory.js'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError, object } from '../../../../framework/shared/http/request-contract.js'
import type { ObservationRecordReader } from '../../../telemetry/contracts/evidence.js'
import { diagnosticToolNames, type DiagnosticToolName, type AlertDeliveryStatus, type ObservabilityAlert, type DomainEvidenceCompleteness, type ObservabilityAlertEnvelope } from '../../contracts/alerts-and-tools.js'
import type { ObservationHealthView } from '../../contracts/observation-health.js'
import { collectObservabilityAlertInputs } from '../alert-evidence.js'
import type { ObservabilityAlertStore } from '../alert-engine.js'
import type { EntryLedger } from '../entry-ledger.js'
import { diagnosticVisibility, type DiagnosticActor } from '../diagnostic-visibility.js'
import type { DiagnosticToolkit } from '../diagnostic-tools.js'
import type { FeatureCatalog } from '../feature-analysis.js'
import type { FeatureHistoryProjection } from '../history-projection.js'

export interface ObservabilityInsightsCapabilities {
  entryLedger?: EntryLedger
  sessionForAdmin(request: IncomingMessage): Promise<DiagnosticActor>
  authorizeWrite?(request: IncomingMessage): Promise<AdminActor>
  onAlertsEvaluate?(event: { actor: AdminActor; activeCount: number; resolvedCount: number }): Promise<unknown>
  onEvaluateError?(error: unknown): void
  onBackgroundEvaluated?(envelope: ObservabilityAlertEnvelope): void
  deliveryStatus?(alert: ObservabilityAlert): AlertDeliveryStatus
  onAlertsEvaluated?(envelope: ObservabilityAlertEnvelope): void
  visibleNodeIds(): string[]
  fleetNodeIds?(): string[]
  observation: ObservationRecordReader
  catalog: FeatureCatalog
  history?: Pick<FeatureHistoryProjection, 'query' | 'versionQuality' | 'versionComparison' | 'health'>
  alerts: ObservabilityAlertStore
  toolkit: DiagnosticToolkit
  readAgentLifecycle(query: AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean }): Promise<AgentExecutionLifecycleReport>
  readObservationHealth(options?: { refresh?: boolean }): Promise<ObservationHealthView>
  requestTelemetry: { observe: ObserveService }
  now(): number
  evaluationTimeoutMs?: number
}

const DEFAULT_EVALUATION_TIMEOUT_MS = 30_000

const incompleteEvaluation = (reason: string): DomainEvidenceCompleteness => ({
  history: { complete: false, reasons: [reason] },
  release: { complete: false, reasons: [reason] },
  problems: { complete: false, reasons: [reason] },
  executions: { complete: false, reasons: [reason] },
})

export function createObservabilityInsightsRoutes(capabilities: ObservabilityInsightsCapabilities) {
  const { sessionForAdmin, authorizeWrite, onAlertsEvaluate, onEvaluateError, onBackgroundEvaluated, visibleNodeIds, fleetNodeIds, observation, catalog, history, alerts, toolkit, readAgentLifecycle, readObservationHealth, requestTelemetry, now } = capabilities
  const evaluationTimeoutMs = capabilities.evaluationTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS

  const collectAlertInputs = (currentMs: number, scopeNodes: ReadonlySet<string>) => collectObservabilityAlertInputs({
    entryLedger: capabilities.entryLedger,
    observation,
    catalog,
    history,
    minSamples: alerts.config.minSamples,
    concentratedFaultWindowMinutes: alerts.config.concentratedFaultWindowMinutes,
    readAgentLifecycle,
    readObservationHealth,
  }, currentMs, scopeNodes)

  let reconcileChain: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let closed = false

  const collectWithinBudget = (
    currentMs: number,
    scopeNodes: ReadonlySet<string>,
  ): Promise<
    | { status: 'collected'; inputs: Awaited<ReturnType<typeof collectAlertInputs>> }
    | { status: 'timeout' }
    | { status: 'failed'; error: unknown }
  > => new Promise(resolve => {
    let settled = false
    const settle = (result: { status: 'collected'; inputs: Awaited<ReturnType<typeof collectAlertInputs>> } | { status: 'failed'; error: unknown }) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      resolve(result)
    }
    const deadline = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ status: 'timeout' })
    }, evaluationTimeoutMs)
    deadline.unref?.()
    collectAlertInputs(currentMs, scopeNodes).then(
      inputs => settle({ status: 'collected', inputs }),
      error => settle({ status: 'failed', error }),
    )
  })

  const enqueueReconcile = (visibleScope?: ReadonlySet<string>): Promise<ObservabilityAlertEnvelope> => {
    const run = reconcileChain.then(async () => {
      const evaluationScope = new Set(fleetNodeIds ? fleetNodeIds() : visibleNodeIds())
      const collection = await collectWithinBudget(now(), evaluationScope)
      if (collection.status === 'timeout') {
        throw new HttpError(503, `alert evidence collection exceeded ${evaluationTimeoutMs} ms; no alert state was changed`)
      }
      if (collection.status === 'failed') throw collection.error
      const envelope = await alerts.reconcile(collection.inputs, visibleScope)
      capabilities.onAlertsEvaluated?.(envelope)
      return envelope
    })
    reconcileChain = run.then(() => undefined, () => undefined)
    return run
  }

  const scheduleNextTick = () => {
    if (closed || !started || alerts.config.evaluateIntervalMs <= 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (closed) return
      void enqueueReconcile()
        .then(envelope => { onBackgroundEvaluated?.(envelope) })
        .catch(error => { onEvaluateError?.(error) })
        .finally(() => { scheduleNextTick() })
    }, alerts.config.evaluateIntervalMs)
    timer.unref?.()
  }

  const start = () => {
    if (closed || started) return
    started = true
    scheduleNextTick()
  }

  const close = async () => {
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    await reconcileChain
  }

  const readConfirmed = (visible: ReadonlySet<string>) => {
    const snapshot = alerts.confirmed(visible, incompleteEvaluation('evaluation-unavailable'))
    return { ...snapshot, alerts: snapshot.alerts.map(alert => ({
      ...alert, delivery: capabilities.deliveryStatus?.(alert) ?? 'unknown',
    })) }
  }

  const handler = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/observability/alerts') {
      const actor = await sessionForAdmin(request)
      if (actor.scope?.groupIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
      const visible = new Set(visibleNodeIds())
      if (url.searchParams.get('view') === 'confirmed') return json(response, 200, readConfirmed(visible))
      const collection = await collectWithinBudget(now(), visible)
      if (collection.status === 'timeout') return json(response, 200, alerts.snapshot(incompleteEvaluation('evaluation-timeout'), visible))
      if (collection.status === 'failed') throw collection.error
      return json(response, 200, alerts.projectReadOnly(collection.inputs, visible))
    }

    if (request.method === 'POST' && url.pathname === '/api/observability/alerts/evaluate') {
      if (!authorizeWrite) throw new HttpError(403, 'alert evaluation write permission is required')
      const actor = await authorizeWrite(request)
      const visible = new Set(visibleNodeIds())
      const envelope = await enqueueReconcile(visible)
      await onAlertsEvaluate?.({ actor, activeCount: envelope.activeCount, resolvedCount: envelope.resolvedCount })
      return json(response, 200, envelope)
    }

    if (request.method === 'GET' && url.pathname === '/api/observability/tools') {
      await sessionForAdmin(request)
      return json(response, 200, { tools: toolkit.descriptors })
    }

    const toolMatch = url.pathname.match(/^\/api\/observability\/tools\/([a-z0-9._-]+)$/)
    if (request.method === 'POST' && toolMatch) {
      const actor = await sessionForAdmin(request)
      const toolName = toolMatch[1]!
      if (!(diagnosticToolNames as readonly string[]).includes(toolName)) {
        throw new HttpError(404, `未知诊断工具：${toolName}`)
      }
      const args = object(await jsonBody<unknown>(request, 32_768))
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const result = await toolkit.invoke(toolName as DiagnosticToolName, args, {
        actorId: actor.userId,
        visibleNodeIds: [...visible.nodes], groupScoped: visible.groupScoped,
      })
      requestTelemetry.observe.event('control.observability.tool.invoked', { tool: toolName, records: result.budget.returnedRecords })
      return json(response, 200, result)
    }
  }

  return Object.assign(handler, { start, close })
}
