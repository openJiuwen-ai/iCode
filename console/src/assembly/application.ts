// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ServiceSnapshotUnavailableError } from '../service-client.js'
import type { MainCandidate } from '../../../engineering/release/contracts/main-candidate.js'
import { json } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { within } from '../../../framework/shared/deadline/deadline.js'
import { observeHttp } from '../../../observability/telemetry/src/http-observation.js'
import { createMetricsRegistry } from '../../../observability/telemetry/src/metrics/registry.js'
import { createOperationJournalWriter, operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { extractOperationIdHeader, incomingContext, setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { resolveRuntimeEnvironmentPlugins } from '../../../operations/applications/deployment/src/environment-plugins.js'
import { DeliveryPlanningError } from '../../../operations/applications/deployment/src/delivery/index.js'
import { pluginPublisherLimit } from '../../../operations/applications/src/plugin-market-policy.js'
import type { TeamsServer, TeamsServerOptions } from '../types.js'
import { createControlContext, type ControlContext } from './context.js'

export type ControlRoute = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<unknown>

export interface ControlModule {
  routes: Record<string, ControlRoute>
  start?(): void
  close?(): Promise<void>
}
export interface ControlAssembly {
  modules: ControlModule[]
  routes: ControlRoute[]
  isStaticAsset?(pathname: string): boolean
  assertMainAccepted?(candidate: MainCandidate): Promise<void>
}

export async function createControlApplication(options: TeamsServerOptions, compose: (runtime: ControlContext) => ControlAssembly): Promise<TeamsServer> {
  if (options.pluginPackageLimits) pluginPublisherLimit('configuration-check', { revision: 0, groups: [], members: [] }, options.pluginPackageLimits)
  const dataFile = options.dataFile ?? join(tmpdir(), 'icode-teams-demo-v2', 'server.json')
  const environmentPlugins = options.environmentPlugins === undefined ? undefined : resolveRuntimeEnvironmentPlugins(options.environmentPlugins)
  const journal = operationJournal(join(dirname(dataFile), 'logs/control-startup'))
  const metrics = createMetricsRegistry()
  const startup = setupTelemetry({ serviceName: 'teams-server', nodeId: 'server', metrics: { registry: metrics }, record: record => { journal.record(record); options.recordTelemetry?.(record) } })
  try {
    return await startup.observe.run('control.start', {}, async operation => {
      if (environmentPlugins?.retiredPluginIds.length) operation.event('control.environment-plugins.retired', { plugins: environmentPlugins.retiredPluginIds.join(',') })
      let assembly: ControlAssembly
      const runtime = await createControlContext({ ...options, ...(environmentPlugins ? { environmentPlugins: environmentPlugins.policy } : {}), dataFile }, startup.observe, candidate => {
        if (!assembly.assertMainAccepted) throw new Error('MAIN acceptance verifier is required for ordinary installation selection')
        return assembly.assertMainAccepted(candidate)
      }, metrics)
      assembly = compose(runtime)
      const server = await listenControl(runtime, assembly)
      operation.event('control.started', { listening: true })
      return server
    })
  } finally { await startup.shutdown(); await journal.close() }
}

async function listenControl(runtime: ControlContext, assembly: ControlAssembly): Promise<TeamsServer> {
  const {
    options, host, dataFile, observation, state, requestJournals, telemetry, requestTelemetry, context, logs, serverLogs,
    serverBundles, committer
  } = runtime
  const { routes } = assembly
  const requestJournal = createOperationJournalWriter(join(dirname(dataFile), 'logs/control-operations'))
  const activeRequests = new Set<Promise<void>>()
  const server = otelContext.with(ROOT_CONTEXT, () => createServer(async (request, response) => {
    const requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? host}`)
    const journal = assembly.isStaticAsset?.(requestUrl.pathname) === true
      || /^\/api\/(?:node\/|internal\/business\/)?otlp\/v1\/(?:traces|logs|metrics)$/.test(requestUrl.pathname)
      || requestUrl.pathname === '/api/internal/business/server-logs'
      || requestUrl.pathname === '/metrics'
      ? undefined : requestJournal()
    let finished!: () => void
    const done = new Promise<void>(resolve => { finished = resolve })
    activeRequests.add(done)
    const dispatch = async () => {
      try {
        for (const route of routes) {
          await route(request, response, requestUrl)
          if (response.headersSent) return
        }
        return json(response, 404, { error: 'not found' })
      } catch (error) {
        if (request.aborted && !request.complete && error === request.errored && (request.errored as NodeJS.ErrnoException | null)?.code === 'ECONNRESET') {
          context.logger('http').info('control.request.cancelled', { reason: 'request-body-disconnected' })
          return
        }
        if (response.headersSent) { context.logger('http').error('control.post_response.failed', error); return }
        const badJson = error instanceof SyntaxError || (error instanceof Error && error.message === 'request body too large')
        const status = error instanceof ServiceSnapshotUnavailableError ? 503 : error instanceof DeliveryPlanningError ? { 'not-found': 404, conflict: 409, 'invalid-artifact': 422 }[error.reason] : error instanceof HttpError ? error.status : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : badJson ? 400 : 500
        if (status === 500 || status === 503 && error instanceof Error && error.cause) context.logger('http').error('control.request.failed', error)
        return json(response, status, { error: status === 500 ? 'internal server error' : (error as Error).message })
      }
    }
    try {
      const handle = () => requestUrl.pathname === '/metrics' ? dispatch() : observeHttp(requestTelemetry.observe, {
        name: 'control.http.request', method: request.method ?? 'GET',
        path: requestUrl.pathname,
        parent: incomingContext(request.headers), response, errorStatus: () => 500,
        operationId: extractOperationIdHeader(request.headers),
        cancelled: () => (request.aborted && !request.complete) || (response.destroyed && !response.writableFinished),
      }, dispatch)
      await (journal ? requestJournals.run(journal, handle) : handle())
    } finally { await journal?.close(); activeRequests.delete(done); finished() }
  }))
  await new Promise<void>((resolve, reject) => {
    server.keepAliveTimeout = 75_000
    server.headersTimeout = Math.max(server.headersTimeout, 80_000)
    server.once('error', reject)
    otelContext.with(ROOT_CONTEXT, () => server.listen(options.port ?? 0, host, () => { server.off('error', reject); resolve() }))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server failed to listen')
  const serverUrl = `http://${host}:${address.port}`
  runtime.clientLogStorage.setTransferOrigin(() => options.objectStorageTransferOrigin ?? serverUrl)
  context.logger.info('control.listening', { host, port: address.port })
  for (const module of assembly.modules) module.start?.()
  let closing: Promise<void> | undefined
  return {
    server, url: serverUrl, dataFile,
    async flushTrace() { await Promise.all([...activeRequests]); await observation.flush() },
    close() {
      return closing ??= (async () => {
        const failures: unknown[] = []
        const deadline = Date.now() + SHUTDOWN_BUDGET_MS
        const stage = async (label: string, work: () => Promise<unknown> | unknown) => {
          const remaining = deadline - Date.now()
          if (remaining <= 0) { failures.push(new Error(`Control shutdown budget exhausted before ${label}`)); return }
          try { await within(Promise.resolve(work()), Math.min(SHUTDOWN_STAGE_TIMEOUT_MS, remaining), `Control shutdown ${label}`) }
          catch (error) { failures.push(error) }
        }
        await stage('http', async () => {
          const closed = new Promise<void>((resolve, reject) => server.close(error => {
            if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
            else resolve()
          }))
          server.closeAllConnections()
          await closed
        })
        for (const [index, module] of [...assembly.modules].reverse().entries()) await stage(`module[${index}]`, () => module.close?.())
        await stage('plugins', () => serverBundles.close())
        await stage('requests', () => Promise.all(activeRequests))
        await stage('context', () => context.fiber.dispose())
        await stage('runtime-health', () => runtime.runtimeHealth.close())
        await stage('request-telemetry', () => requestTelemetry.shutdown())
        await stage('telemetry', () => telemetry.shutdown())
        await stage('state', () => state.close())
        await stage('committer', () => committer.close())
        await stage('observation', () => observation.close())
        await stage('problem-triage', () => runtime.problemTriage.close())
        await stage('observability-alerts', () => runtime.observabilityAlerts.close())
        await stage('logs', () => logs.close())
        await stage('server-logs', () => serverLogs.close())
        await stage('client-log-storage', () => runtime.clientLogStorage.close())
        await stage('artifact-storage', () => runtime.artifactStorage.close())
        await stage('security-audit', () => runtime.securityAudit.close())
        if (failures.length) throw new AggregateError(failures, `Control shutdown failed: ${failures.flatMap(shutdownCauses).join('; ')}`)
      })()
    },
  }
}

const SHUTDOWN_STAGE_TIMEOUT_MS = 5_000
const SHUTDOWN_BUDGET_MS = 25_000

function shutdownCauses(error: unknown): string[] {
  if (error instanceof AggregateError) return error.errors.flatMap(shutdownCauses)
  return [error instanceof Error ? error.message : String(error)]
}
