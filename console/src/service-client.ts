// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context as otelContext, trace } from '@opentelemetry/api'
import type { RuntimeConfigValues } from '../../framework/shared/plugin-contracts/configuration.js'
import type { ObserveService } from '../../framework/shared/plugin-contracts/observation.js'
import type { ToolInventory } from '../../framework/shared/component-contracts/tool-inventory.js'
import { RemoteServiceDeployment } from '../../operations/applications/deployment/src/remote-service-deployment.js'
import type { ServiceDeploymentRequest, ServiceDeploymentRecord } from '../../operations/applications/deployment/contracts/service-deployment.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../framework/shared/installation-contracts/installation-state.js'
import type { ComponentState } from '../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../engineering/release/contracts/releases.js'

import { HttpResponseError, requestJson } from '../../framework/shared/http/http.js'
import type { ProcessRuntimeHealth, TelemetryHealth } from '../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../observability/telemetry/src/telemetry.js'

export interface BusinessRuntimeDiagnostics {
  dropped?: number
  writeFailures?: number
  lastError?: string | null
  observation?: TelemetryHealth
  runtime?: ProcessRuntimeHealth
  pluginDatabase?: {
    pools: number
    total: number
    idle: number
    waiting: number
    sessions: number
    inFlight: number
    maxConnectionsPerPool: number
    maxInFlightPerSession: number
    slowQueries?: number
    queryErrors?: number
    slotRejections?: number
    maxQueryMs?: number
    byPlugin?: Record<string, { slowQueries: number; queryErrors: number; slotRejections: number; maxQueryMs: number }>
  }
}

export interface BusinessRuntime {
  health?(): Promise<{ ok: boolean; pg?: { reachable?: boolean } }>
  diagnostics?(): Promise<BusinessRuntimeDiagnostics>
  identity?(): Promise<{ componentId: 'business-host'; version: string; sha256: string }>
  prepareDeployment?(request: ServiceDeploymentRequest): Promise<ServiceDeploymentRecord>
  executeDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  admitDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  restoreDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  deployment?(preparationId: string): Promise<ServiceDeploymentRecord>

  managementSnapshot?(componentId: string): Promise<unknown>
  businessRequest?(componentId: string, input: unknown, credential: string): Promise<unknown>
  applyTool?(tool: { name: string; version: string; platform: string; sha256: string }, bytes: Buffer): Promise<void>
  tools?(): Promise<ToolInventory>
  components(): Promise<Array<ComponentState & { featureId: string; previousVersion?: string; previousSha256?: string }>> | Array<ComponentState & { featureId: string; previousVersion?: string; previousSha256?: string }>
  revision(componentId: string, version: string): Promise<{ componentId: string; version: string; sha256: string }>
  operation(id: string): Promise<ComponentOperationRecord>
  executeOperation(operation: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer): Promise<ComponentOperationRecord>
  apply(release: ReleaseManifest, bytes: Buffer): Promise<ComponentState>
  rollback(componentId: string): Promise<ComponentState>
  disable(componentId: string): Promise<void>
  configure?(componentId: string, values: RuntimeConfigValues): Promise<void>
  close(): Promise<void>
}

export type ServiceSnapshotRequest = <T>(path: string, init?: RequestInit) => Promise<T>

export class ServiceSnapshotUnavailableError extends Error {
  constructor(readonly componentId: string, readonly reason: string) { super(`Service component ${componentId} management snapshot is unavailable: ${reason}`) }
}

export function managementSnapshot(request: ServiceSnapshotRequest, componentId: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId)) throw new Error('invalid snapshot component')
  return request<unknown>(`/components/${componentId}/snapshot`, { signal: AbortSignal.timeout(5_000), redirect: 'error' }).catch(error => {
    if (error instanceof HttpResponseError && error.responseStatus === 503 && error.body && typeof error.body === 'object') {
      const body = error.body as Record<string, unknown>
      if (body.code === 'snapshot-unavailable' && body.componentId === componentId && typeof body.reason === 'string'
        && ['not-loaded', 'changing', 'closing', 'restoring', 'unsupported'].includes(body.reason)) throw new ServiceSnapshotUnavailableError(componentId, body.reason)
    }
    throw error
  })
}

export class RemoteBusinessHost implements BusinessRuntime {
  private readonly abort = new AbortController()
  private readonly requests = new Set<Promise<unknown>>()
  constructor(private readonly url: string, private readonly token: string, private readonly observe: ObserveService, private readonly timeouts = { queryMs: 5_000, changeMs: 20_000 }) {
    if (![timeouts.queryMs, timeouts.changeMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('invalid Service request timeout')
  }

  private request<T>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) throw new Error('invalid Service request timeout')
    const method = init.method ?? 'GET'
    const quiet = method === 'GET' && (path === '/health' || path === '/identity' || path === '/diagnostics/logging') && !trace.getSpan(otelContext.active())
    const timeout = timeoutMs ?? (method === 'POST' ? this.timeouts.changeMs : this.timeouts.queryMs)
    const execute = async (onOutcome: (outcome: 'ok' | 'timeout' | 'cancelled' | 'error', durationMs: number, error?: unknown) => void): Promise<T> => {
      const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, ...(init.headers as Record<string, string> ?? {}) }
      traceHeaders(headers)
      if (!headers['x-icode-operation-id']) {
        const opId = this.observe.headers()['x-icode-operation-id']
        if (opId) headers['x-icode-operation-id'] = opId
      }
      const deadline = AbortSignal.timeout(timeout)
      const signal = AbortSignal.any([this.abort.signal, deadline, ...(init.signal ? [init.signal] : [])])
      const startedAt = Date.now()
      try {
        const result = await requestJson<T>(new URL(path, this.url).toString(), { ...init, redirect: 'error', signal, headers })
        onOutcome('ok', Date.now() - startedAt)
        return result
      } catch (error) {
        const outcome = signal.aborted ? signal.reason === deadline.reason && deadline.aborted ? 'timeout' : 'cancelled' : 'error'
        onOutcome(outcome, Date.now() - startedAt, error)
        throw error
      }
    }
    const request = quiet
      ? execute((outcome, durationMs, error) => {
          if (outcome !== 'ok' || durationMs >= 1_000) {
            this.observe.event('service.remote.result', { componentId: 'teams-server', 'http.request.method': method, 'url.path': path, outcome, timeoutMs: timeout, durationMs }, error)
          }
        })
      : this.observe.run('service.remote.request', { componentId: 'teams-server', 'http.request.method': method, 'url.path': path }, operation =>
          execute(outcome => { operation.event('service.remote.result', { componentId: 'teams-server', outcome, timeoutMs: timeout }) }))
    this.requests.add(request)
    return request.finally(() => { this.requests.delete(request) })
  }

  managementSnapshot(componentId: string) { return managementSnapshot(this.request.bind(this), componentId) }

  businessRequest(componentId: string, input: unknown, credential: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId)) throw new Error('invalid business component')
    return this.request<unknown>(`/business/${componentId}/call`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ input }) })
  }

  components() { return this.deploymentClient.components() }
  tools() { return this.request<ToolInventory>('/tools') }
  health() { return this.request<{ ok: boolean; pg?: { reachable?: boolean } }>('/health') }
  diagnostics() { return this.request<BusinessRuntimeDiagnostics>('/diagnostics/logging') }
  identity() { return this.request<{ componentId: 'business-host'; version: string; sha256: string }>('/identity') }
  private readonly deploymentClient = new RemoteServiceDeployment(this.request.bind(this))
  revision(componentId: string, version: string) { return this.deploymentClient.revision(componentId, version) }
  operation(id: string) { return this.deploymentClient.operation(id) }
  executeOperation(operation: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer) { return this.deploymentClient.executeOperation(operation, release, bytes) }
  prepareDeployment(request: ServiceDeploymentRequest) { return this.deploymentClient.prepareDeployment(request) }
  executeDeployment(preparationId: string) { return this.deploymentClient.executeDeployment(preparationId) }
  admitDeployment(preparationId: string) { return this.deploymentClient.admitDeployment(preparationId) }
  restoreDeployment(preparationId: string) { return this.deploymentClient.restoreDeployment(preparationId) }
  deployment(preparationId: string) { return this.deploymentClient.deployment(preparationId) }
  applyTool(tool: { name: string; version: string; platform: string; sha256: string }, bytes: Buffer) { return this.deploymentClient.applyTool(tool, bytes) }
  apply(release: ReleaseManifest, bytes: Buffer) { return this.deploymentClient.apply(release, bytes) }
  rollback(componentId: string) { return this.deploymentClient.rollback(componentId) }
  disable(componentId: string) { return this.deploymentClient.disable(componentId) }
  configure(componentId: string, values: RuntimeConfigValues) { return this.deploymentClient.configure(componentId, values) }
  async close() {
    return this.observe.run('service.remote.close', { componentId: 'teams-server' }, async operation => {
      this.abort.abort(new Error('Service management client closed'))
      await Promise.allSettled(this.requests)
      operation.event('service.remote.closed', { componentId: 'teams-server', remaining: this.requests.size })
    })
  }
}
