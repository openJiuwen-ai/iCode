// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { ResourceTransfer } from './resource-meter.js'
import { databaseDialect, portableConnection, portableLock } from '../database/portable.js'
import { ContentRequests, streamStoredContent, uploadStoredContent } from '../../../../shared/http/content-stream.js'
import { checkedContentDownloadPlanRequest, checkedContentUploadPlanRequest } from '../../../../shared/plugin-validation/content-stream.js'
import { contentReferenceLimit, contentTransferMaxBatchSize } from '../../../../shared/plugin-contracts/content-stream.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { createServerInstallationServices } from '../../../../../operations/applications/deployment/service/src/installation-services.js'
import type { ServiceDeploymentRequest } from '../../../../../operations/applications/deployment/contracts/service-deployment.js'
import { join, resolve } from 'node:path'
import { installLogger } from '../../../../../observability/telemetry/src/logger.js'
import { createMetricsRegistry, type MetricsRegistry } from '../../../../../observability/telemetry/src/metrics/registry.js'
import { metricNodeRegistrySeriesLimit } from '../../../../../observability/telemetry/src/metrics/limits.js'
import { nodeMetricPoints } from '../../../../../observability/telemetry/src/metrics/node.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api'
import type { ComponentOperationIntent } from '../../../../shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedRuntimeConfig } from '../../../../../operations/applications/src/config-desired.js'
import { bearer, json, jsonBody, sendArtifact } from '../../../../shared/http/http.js'
import { observeHttp } from '../../../../../observability/telemetry/src/http-observation.js'
import { createProcessRuntimeHealth, extractOperationIdHeader, incomingContext, inSpan, setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { acquireHostDatabaseLock, createPgConnection, type PgConnectionOptions } from '../database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway, type PluginDatabaseLimits } from '../database/plugin-database.js'
import { BackgroundJobs, backgroundHostId } from '../database/background-jobs.js'
import type { BackgroundJobOptions } from '../contracts/background-jobs.js'
import { ServerBundleHost, SnapshotUnavailableError } from '../host/host.js'
import type { ObjectStorageConfig } from '../../../../shared/plugin-contracts/object-storage-deployment.js'
import { checkedObjectStorageConfig } from '../../../../shared/plugin-validation/object-storage-config.js'
import { within } from '../../../../shared/deadline/deadline.js'
import type { ServerPluginCodeHub, ServerPluginGitCode, ServerPluginGitHub } from '../../../../shared/plugin-contracts/server-service.js'
import { checkedObjectStorageTransferOrigin } from '../object-storage/config.js'
import { PluginObjectStorageGateway } from '../object-storage/gateway.js'
import { createServerLogForwarder } from './server-log-forwarder.js'
import { applySideloadedServerBundles } from './sideload.js'

export interface BusinessHostOptions { observationEnabled?: boolean; host?: string; port?: number; dataDir: string; publicKey?: string; token: string; callToken: string; authorizerComponentId?: string; controlUrl?: string; pg: PgConnectionOptions; pluginDatabase?: Partial<PluginDatabaseLimits>; backgroundJobs?: BackgroundJobOptions; objectStorage?: ObjectStorageConfig; objectStorageTransferOrigin?: string; releaseIdentity?: { version: string; sha256: string }; githubApp?: ServerPluginGitHub; codehubApp?: ServerPluginCodeHub; gitcodeApp?: ServerPluginGitCode; pluginSecrets?: Record<string, Record<string, string>>; sideloadDirs?: string[]; pluginLifecycleTimeoutMs?: number; recordTelemetry?: (record: TelemetryRecord) => void; onDatabaseLockLost?: (error: Error) => void }
export interface BusinessHost { server: Server; url: string; close(): Promise<void> }

const SHUTDOWN_STAGE_TIMEOUT_MS = 5_000
const SHUTDOWN_BUDGET_MS = 25_000

const authorized = (actual: string | undefined, expected: string) => {
  const left = Buffer.from(actual ?? '')
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function checkedBusinessCallTimeout(request: IncomingMessage, componentId: string, input: unknown): number | undefined {
  const raw = request.headers['x-icode-business-call-timeout-ms']
  if (raw === undefined) return undefined
  const action = input && typeof input === 'object' && !Array.isArray(input) ? (input as { action?: unknown }).action : undefined
  if (componentId !== 'agent-resources-server' || action !== 'version.publish' || typeof raw !== 'string'
    || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1_000 || Number(raw) > 600_000) {
    throw Object.assign(new Error('business call timeout is only available for agent-resources-server version.publish (1000–600000 ms)'), { status: 400 })
  }
  return Number(raw)
}

async function businessInput(request: IncomingMessage, response: ServerResponse, reserveLargeRequest: () => void): Promise<{ input?: unknown; inputBytes: number }> {
  const maximumBytes = 3 * 1024 * 1024
  const failure = (status: number, message: string) => Object.assign(new Error(message), { status })
  const timer = setTimeout(() => request.destroy(failure(408, 'business request body timed out')), 5000)
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length
      if (size > maximumBytes) throw failure(413, 'business request body exceeds 3 MiB')
      if (size > 65_536) reserveLargeRequest()
      chunks.push(chunk as Buffer)
    }
    let value: unknown
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch (error) { if (error instanceof SyntaxError) throw failure(400, 'invalid business request JSON'); throw error }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure(400, 'invalid business request envelope')
    return { input: (value as { input?: unknown }).input, inputBytes: size }
  } catch (error) {
    response.setHeader('connection', 'close')
    throw error
  } finally { clearTimeout(timer) }
}

function replyToCall(response: ServerResponse, status: number, value: unknown, transfer?: ResourceTransfer) {
  let outputBytes: number | undefined
  try { json(response, status, value, transfer?.finish ? bytes => { outputBytes = bytes } : undefined) }
  finally { transfer?.finish?.(outputBytes, status >= 400 || outputBytes === undefined) }
}

export async function createBusinessHost(options: BusinessHostOptions): Promise<BusinessHost> {
  const metricsRegistry = options.controlUrl ? createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit }) : undefined
  const telemetry = setupTelemetry({
    enabled: options.observationEnabled,
    serviceName: 'teams-business-host', nodeId: 'server', version: process.env.ICODE_COMPONENT_VERSION ?? '2.0.0',
    ...(metricsRegistry ? { metrics: { registry: metricsRegistry, push: {
      url: new URL('/api/internal/business/otlp/v1/metrics', options.controlUrl).href, credential: options.token,
    } } } : {}),
    ...(options.recordTelemetry ? { record: options.recordTelemetry } : {}),
    ...(options.controlUrl ? { otlp: {
      retryDisconnects: true,
      tracesUrl: new URL('/api/internal/business/otlp/v1/traces', options.controlUrl).href,
      logsUrl: new URL('/api/internal/business/otlp/v1/logs', options.controlUrl).href,
      headers: { authorization: `Bearer ${options.token}` },
    } } : {}),
  })
  const hostScope = AsyncLocalStorage.snapshot()
  try {
    return await telemetry.observe.run('service.host.start', { componentId: 'teams-business-host' }, async operation => {
      const app = await startBusinessHost(options, telemetry, hostScope, metricsRegistry)
      operation.event('service.host.listening', { componentId: 'teams-business-host' })
      return app
    })
  } catch (error) {
    try { await telemetry.shutdown() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Service startup telemetry cleanup failed') }
    throw error
  }
}

async function startBusinessHost(options: BusinessHostOptions, telemetry: ReturnType<typeof setupTelemetry>, hostScope: ReturnType<typeof AsyncLocalStorage.snapshot>, metricsRegistry?: MetricsRegistry): Promise<BusinessHost> {
  const storageConfig = options.objectStorage !== undefined ? checkedObjectStorageConfig(options.objectStorage) : {
    schemaVersion: 1 as const,
    stores: { local: { provider: 'fs' as const, root: resolve(options.dataDir, 'objects'), basePrefix: 'plugins/' } },
    bindings: {},
  }
  const configuredTransferOrigin = checkedObjectStorageTransferOrigin(options.objectStorageTransferOrigin)
  const storageState = options.objectStorage !== undefined ? { configured: true, configurationSha256: createHash('sha256').update(JSON.stringify(storageConfig)).digest('hex') } : { configured: false }
  if (!options.token || !options.callToken || options.token === options.callToken) throw new Error('distinct management and business call tokens are required')
  if (options.authorizerComponentId !== undefined && !/^[a-z0-9][a-z0-9-]{0,127}$/.test(options.authorizerComponentId)) throw new Error('invalid business authorizer component')
  const host = options.host ?? '127.0.0.1'
  if (!options.pg) throw new Error('Service PostgreSQL configuration is required (ICODE_PG_URL or ICODE_PG_URL_FILE); refusing to start without a database backend')
  const dialect = databaseDialect(options.pg.url)
  const pg = await (async () => {
    const connection = dialect === 'postgres' ? createPgConnection(options.pg!) : portableConnection(options.pg!, defaultPluginDatabaseLimits)
    const health = await connection.healthCheck()
    if (!health.ok) { await connection.close(); throw new Error(`Service ${dialect === 'postgres' ? 'PostgreSQL' : dialect} connection is configured but unreachable: ${health.error}`) }
    return { connection, state: { reachable: true as boolean, checkedAt: health.checkedAt, error: undefined as string | undefined }, lastRefresh: Date.now() }
  })()
  telemetry.observe.event('service.pg.connected', { checkedAt: pg.state.checkedAt })
  let triggerLockLoss: ((error: Error) => void) | undefined
  let startupLockLoss: Error | undefined
  const hostLock = await (async () => {
    try {
      const onLost = (error: Error) => {
        if (triggerLockLoss) triggerLockLoss(error)
        else startupLockLoss = error
      }
      return dialect === 'postgres' ? await acquireHostDatabaseLock(options.pg!, onLost) : await portableLock(new URL(options.pg!.url), onLost)
    } catch (error) {
      try { await pg.connection.close() }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Service PostgreSQL lock failure and pool cleanup failed') }
      throw error
    }
  })()
  telemetry.observe.event('service.pg.lock.acquired', { database: hostLock.database, pid: hostLock.pid })
  const context = new Context()
  const logForwarder = options.controlUrl ? createServerLogForwarder({
    url: new URL('/api/internal/business/server-logs', options.controlUrl).href,
    token: options.token,
  }) : undefined
  const pluginSecretValues = options.pluginSecrets
    ? Object.values(options.pluginSecrets).flatMap(entries => Object.values(entries)).filter(Boolean)
    : []
  const logs = installLogger(context, join(options.dataDir, 'logs'), 'service', {
    secrets: [options.token, options.callToken, options.pg.url,
      ...(options.githubApp ? [...(options.githubApp.tokenEncryptionKey ? [options.githubApp.tokenEncryptionKey] : []), ...(options.githubApp.webhookSecret ? [options.githubApp.webhookSecret] : [])] : []),
      ...(options.codehubApp?.tokenEncryptionKey ? [options.codehubApp.tokenEncryptionKey] : []),
      ...(options.gitcodeApp?.tokenEncryptionKey ? [options.gitcodeApp.tokenEncryptionKey] : []),
      ...pluginSecretValues],
    ...(logForwarder ? { onRecord: record => logForwarder.enqueue({ ...record, process: 'service' }) } : {}),
  })
  telemetry.provide(context)
  const runtimeHealth = createProcessRuntimeHealth()
  const databases = new PluginDatabaseGateway(pg.connection.pool, { ...defaultPluginDatabaseLimits, ...options.pluginDatabase }, options.pg.url, (componentId, error) => {
    context.logger('plugin-database').error('plugin.database.pool.failed', { componentId, error: error.message })
  }, telemetry.observe)
  metricsRegistry?.provider(() => nodeMetricPoints({ telemetry: telemetry.state(), runtime: runtimeHealth.read(), pluginDatabase: databases.pressure() }))
  const storages = storageConfig ? new PluginObjectStorageGateway(storageConfig, attributes => context.observe.event('service.object-storage.request', attributes), undefined, undefined, options.objectStorage !== undefined ? undefined : 'local') : undefined
  const runQuietOkSpan = <T>(name: string, attributes: Record<string, string | number | boolean | undefined>, work: () => Promise<T>): Promise<T> => {
    const activeOperationId = typeof attributes['operation.id'] === 'string' && attributes['operation.id']
      ? attributes['operation.id']
      : telemetry.observe.headers()['x-icode-operation-id']
    const spanAttributes: Record<string, string | number | boolean> = {}
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) spanAttributes[key] = value
    }
    if (activeOperationId) spanAttributes['operation.id'] = activeOperationId
    const startedAt = Date.now()
    const startedIso = new Date(startedAt).toISOString()
    return inSpan(telemetry.tracer, name, spanAttributes, async () => {
      try {
        const result = await work()
        const durationMs = Date.now() - startedAt
        if (durationMs >= 1_000) {
          telemetry.observe.event('operation.started', { ...spanAttributes, name }, undefined, startedIso)
          telemetry.observe.event('operation.completed', { ...spanAttributes, name, durationMs })
        }
        return result
      } catch (error) {
        telemetry.observe.event('operation.started', { ...spanAttributes, name }, undefined, startedIso)
        telemetry.observe.event('operation.failed', { ...spanAttributes, name }, error)
        throw error
      }
    })
  }
  const bundles = hostScope(() => new ServerBundleHost(context, createServerInstallationServices(options.dataDir), createPluginIsolationObservation, options.publicKey, undefined, undefined, options.pluginLifecycleTimeoutMs, databases, storages, options.githubApp, options.codehubApp, runQuietOkSpan, options.gitcodeApp, options.pluginSecrets))
  bundles.setBackgroundJobsFactory(async () => {
    const jobs = new BackgroundJobs(pg.connection.pool, options.callToken, batch => bundles.runBackgroundBatch(batch), error => context.logger('service.background').error('background.poll.failed', { error: error instanceof Error ? error.name : 'unknown' }), await backgroundHostId(pg.connection.pool, options.dataDir), undefined, options.backgroundJobs)
    await jobs.initialize()
    return jobs
  })
  const contentRequests = new ContentRequests()
  const contentPlanRequests = new ContentRequests({ maxInFlight: 32, timeoutMs: 30_000 })
  let transferOrigin = ''
  let ready = false
  let stopping = false
  let largeBusinessCalls = 0
  storages?.setTransferOrigin(() => transferOrigin)
  const server = otelContext.with(ROOT_CONTEXT, () => createServer(async (request, response) => {
    let transfer: ResourceTransfer | undefined
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? host}`)
      const isDirectBusinessCall = (request.method ?? 'GET') === 'POST'
        && /^\/business\/[a-z0-9][a-z0-9-]{0,127}\/call$/.test(url.pathname)
      return await observeHttp(telemetry.observe, { name: 'service.http.request', method: request.method ?? 'GET', path: url.pathname, parent: incomingContext(request.headers), response,
        operationId: extractOperationIdHeader(request.headers),
        errorStatus: error => error instanceof SnapshotUnavailableError ? 503 : error && typeof error === 'object' && 'status' in error && [400, 401, 403, 404, 408, 409, 412, 413, 422, 429, 503].includes(Number(error.status)) ? Number(error.status) : 500,
        quietWhenUntracedOk: ((request.method ?? 'GET') === 'GET' && (url.pathname === '/identity' || url.pathname === '/health')) || isDirectBusinessCall,
      }, async () => {
      if (request.method === 'GET' && url.pathname === '/health' && !hostLock.held) {
        return json(response, 503, {
          ok: false,
          error: 'Service PostgreSQL exclusive host lock lost',
          database: { dialect, configured: true, ...pg.state }, ...(dialect === 'postgres' ? { pg: { configured: true, ...pg.state } } : {}),
          hostLock: { held: false, database: hostLock.database, error: hostLock.lostError?.message },
          objectStorage: storageState,
          ...(logForwarder ? { loggingForwarder: logForwarder.state() } : {}),
        })
      }
      if (stopping) { response.setHeader('connection', 'close'); return json(response, 503, { error: 'Service is stopping' }) }
      if (url.pathname === '/storage/transfer') return await storages!.transfer(request, response, url)
      if (!ready) return json(response, 503, { error: 'Service is restoring' })
      if (request.method === 'GET' && url.pathname === '/health') {
        if (Date.now() - pg.lastRefresh >= 5_000) {
          pg.lastRefresh = Date.now()
          void pg.connection.healthCheck(1_000).then(health => { pg.state.reachable = health.ok; pg.state.checkedAt = health.checkedAt; pg.state.error = health.error })
        }
        return json(response, 200, { ok: true, database: { dialect, configured: true, ...pg.state }, ...(dialect === 'postgres' ? { pg: { configured: true, ...pg.state } } : {}), hostLock: { held: true, database: hostLock.database }, objectStorage: storageState, ...(logForwarder ? { loggingForwarder: logForwarder.state() } : {}) })
      }
      const webhook = url.pathname.match(/^\/webhooks\/([a-z0-9][a-z0-9-]{0,127})\/([a-z0-9][a-z0-9/-]{0,127})$/)
      if (webhook && (request.method === 'POST' || request.method === 'GET')) {
        let body = ''
        if (request.method === 'POST') {
          for await (const chunk of request) {
            body += chunk
            if (body.length > 10 * 1024 * 1024) return json(response, 413, { error: 'webhook body too large' })
          }
        }
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[key] = value
        const query: Record<string, string> = {}
        for (const [key, value] of url.searchParams) query[key] = value
        const result = await bundles.webhook(webhook[1], { method: request.method, channel: webhook[2], query, headers, body })
        response.writeHead(result.status, { 'cache-control': 'no-store', ...(result.body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...result.headers })
        return response.end(result.body)
      }
      const publicArtifact = url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/artifacts\/([^/]+)$/)
      if (request.method === 'GET' && publicArtifact) return await sendArtifact(response, await bundles.artifact(publicArtifact[1], decodeURIComponent(publicArtifact[2])))
      const uploadPlan = request.method === 'POST' && url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/content-upload-plan$/)
      if (uploadPlan) {
        if (!options.authorizerComponentId) return json(response, 503, { code: 'content-unavailable' })
        return contentPlanRequests.runJson(request, response, contentReferenceLimit * contentTransferMaxBatchSize + 4096, async (raw, signal) => {
          const parsed = checkedContentUploadPlanRequest(raw)
          const plans = await bundles.contentUploadPlan(options.authorizerComponentId!, uploadPlan[1], parsed.items, bearer(request), signal)
          response.setHeader('cache-control', 'private, no-store')
          json(response, 200, parsed.batch ? { items: plans } : plans[0])
        })
      }
      const downloadPlan = request.method === 'POST' && url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/content-download-plan$/)
      if (downloadPlan) {
        if (!options.authorizerComponentId) return json(response, 503, { code: 'content-unavailable' })
        return contentPlanRequests.runJson(request, response, contentReferenceLimit * contentTransferMaxBatchSize + 4096, async (raw, signal) => {
          const parsed = checkedContentDownloadPlanRequest(raw)
          const plans = await bundles.contentDownloadPlan(options.authorizerComponentId!, downloadPlan[1], parsed.items, bearer(request), signal)
          response.setHeader('cache-control', 'private, no-store')
          json(response, 200, parsed.batch ? { items: plans } : plans[0])
        })
      }
      const upload = request.method === 'POST' && url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/content-upload$/)
      if (upload) {
        if (!options.authorizerComponentId) return json(response, 503, { code: 'content-unavailable' })
        return contentRequests.run(request, response, (reference, signal) => bundles.contentUpload(options.authorizerComponentId!, upload[1], reference, bearer(request), signal,
          (descriptor, access, cancellation) => telemetry.observe.run('service.content.upload', { componentId: upload[1], sizeBytes: descriptor.sizeBytes }, async operation => {
            await uploadStoredContent(descriptor, access, request, cancellation)
            operation.event('service.content.uploaded', { sizeBytes: descriptor.sizeBytes })
            response.setHeader('cache-control', 'private, no-store')
            json(response, 200, { uploaded: true, sizeBytes: descriptor.sizeBytes, sha256: descriptor.sha256 })
          })), true)
      }
      const content = request.method === 'POST' && url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/content$/)
      if (content) {
        if (!options.authorizerComponentId) return json(response, 503, { code: 'content-unavailable' })
        return contentRequests.run(request, response, (reference, signal) => bundles.content(options.authorizerComponentId!, content[1], reference, bearer(request), signal,
          (descriptor, access, cancellation) => telemetry.observe.run('service.content.download', { componentId: content[1], sizeBytes: descriptor.sizeBytes }, async operation => {
            await streamStoredContent(descriptor, access, response, cancellation)
            operation.event('service.content.completed', { sizeBytes: descriptor.sizeBytes })
          })))
      }
      const direct = request.method === 'POST' && url.pathname.match(/^\/business\/([a-z0-9][a-z0-9-]{0,127})\/call$/)
      if (direct) {
        if (!options.authorizerComponentId) return json(response, 503, { error: 'business authorizer is not configured' })
        let large = false
        try {
          const input = await businessInput(request, response, () => {
            if (large) return
            if (largeBusinessCalls >= 16) throw Object.assign(new Error('too many in-flight large business requests'), { status: 429 })
            largeBusinessCalls++
            large = true
          })
          const operationId = request.headers['x-icode-operation-id']
          if (operationId !== undefined && (typeof operationId !== 'string' || !/^[A-Za-z0-9:._-]{1,128}$/.test(operationId))) return json(response, 400, { error: 'invalid operation id' })
          const pluginTimeoutMs = checkedBusinessCallTimeout(request, direct[1], input.input)
          return await otelContext.with(otelContext.active(), () => runQuietOkSpan('business.request', { componentId: direct[1], ...(operationId ? { 'operation.id': operationId } : {}) }, async () => {
            transfer = { inputBytes: input.inputBytes }
            const value = await bundles.callBusiness(options.authorizerComponentId!, direct[1], input.input, bearer(request), pluginTimeoutMs, true, transfer)
            return replyToCall(response, 200, value, transfer)
          }))
        } finally { if (large) largeBusinessCalls-- }
      }
      const businessCall = request.method === 'POST' && /^\/components\/[a-z0-9][a-z0-9-]{0,127}\/call$/.test(url.pathname)
      if (!authorized(bearer(request), businessCall ? options.callToken : options.token)) return json(response, 401, { error: 'unauthorized' })
      if (request.method === 'GET' && url.pathname === '/identity') {
        const version = options.releaseIdentity?.version
        const sha256 = options.releaseIdentity?.sha256
        if (!version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
          return json(response, 503, { error: 'Business Host runtime identity is unavailable' })
        }
        return json(response, 200, { componentId: 'business-host', version, sha256 })
      }
      if (request.method === 'GET' && url.pathname === '/diagnostics/logging') return json(response, 200, { ...logs.state(), observation: telemetry.state(), pluginDatabase: databases.pressure(), runtime: runtimeHealth.read() })
      if (request.method === 'GET' && url.pathname === '/components') {
        const components = bundles.components()
        telemetry.observe.event('service.components.listed', { componentId: 'teams-business-host', count: components.length })
        return json(response, 200, components)
      }
      if (request.method === 'GET' && url.pathname === '/tools') {
        const inventory = await bundles.toolInventory()
        telemetry.observe.event('service.tools.inventory', { componentId: 'teams-business-host', installed: inventory.installed.length, cached: inventory.cached.length, issues: inventory.issues.length })
        return json(response, 200, inventory)
      }
      const revision = url.pathname.match(/^\/components\/([a-z0-9][a-z0-9-]{0,127})\/revisions\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/)
      if (request.method === 'GET' && revision) return json(response, 200, await bundles.revision(revision[1], revision[2]))
      if (request.method === 'POST' && url.pathname === '/components/deployments/prepare') {
        const input = await jsonBody<ServiceDeploymentRequest>(request, 64 * 1024 * 1024)
        return json(response, 200, await bundles.prepareDeployment(input))
      }
      const deployment = url.pathname.match(/^\/components\/deployments\/([a-f0-9]{64})(\/(execute|admit|restore))?$/)
      if (deployment && request.method === (deployment[2] ? 'POST' : 'GET')) return json(response, 200,
        deployment[3] === 'admit' ? await bundles.admitDeployment(deployment[1]!) : deployment[3] === 'restore' ? await bundles.restoreDeployment(deployment[1]!) : deployment[3] === 'execute' ? await bundles.executeDeployment(deployment[1]!) : await bundles.deployment(deployment[1]!))
      const operation = url.pathname.match(/^\/components\/operations\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/)
      if (request.method === 'GET' && operation) {
        const record = await bundles.operation(operation[1])
        return record ? json(response, 200, record) : json(response, 404, { error: 'component operation not found' })
      }
      if (request.method === 'POST' && url.pathname === '/components/operations') {
        const input = await jsonBody<{ operation?: ComponentOperationIntent; release?: ReleaseManifest; artifact?: string }>(request, 24 * 1024 * 1024)
        if (!input.operation) return json(response, 400, { error: 'operation is required' })
        const intent = input.operation
        if (intent.action === 'rollback' || intent.action === 'restore') {
          if (input.release !== undefined || input.artifact !== undefined) return json(response, 400, { error: 'recovery uses the fixed Service archive' })
        } else if (!input.release || typeof input.artifact !== 'string') return json(response, 400, { error: 'operation, release and artifact are required' })
        return await otelContext.with(otelContext.active(), () => telemetry.observe.run('service.component-operation.request', {
          'operation.id': intent.id, componentId: intent.componentId, version: intent.version, action: intent.action, ...(intent.guard ? { 'change-set.id': intent.guard.changeSetId } : {}),
        }, async operation => {
          const record = intent.action === 'rollback' ? await bundles.rollbackOperation(intent)
            : intent.action === 'restore' ? await bundles.executeOperation(intent)
              : await bundles.executeOperation(intent, input.release!, Buffer.from(input.artifact!, 'base64'))
          operation.result({ status: record.status, updatedAt: record.updatedAt, ...(record.installation !== undefined ? { installed: record.installation !== null, version: record.installation?.version } : {}) })
          telemetry.observe.event('service.component-operation.result', {
            'operation.id': record.id, componentId: record.componentId, version: record.version, action: record.action, status: record.status,
          }, record.status === 'failed' ? record.error : undefined)
          return json(response, record.status === 'pending-confirmation' ? 202 : 200, record)
        }))
      }
      const snapshot = url.pathname.match(/^\/components\/([a-z0-9][a-z0-9-]{0,127})\/snapshot$/)
      if (request.method === 'GET' && snapshot) return json(response, 200, await bundles.managementSnapshot(snapshot[1]))

      if (request.method === 'POST' && url.pathname === '/components/apply') {
        const input = await jsonBody<{ release?: ReleaseManifest; artifact?: string }>(request, 24 * 1024 * 1024)
        if (!input.release || typeof input.artifact !== 'string') return json(response, 400, { error: 'release and artifact are required' })
        return json(response, 200, await bundles.apply(input.release, Buffer.from(input.artifact, 'base64')))
      }
      if (request.method === 'POST' && url.pathname === '/components/apply-tool') {
        const input = await jsonBody<{ tool?: { name?: unknown; version?: unknown; platform?: unknown; sha256?: unknown }; tarball?: unknown }>(request, 96 * 1024 * 1024)
        if (!input.tool || typeof input.tarball !== 'string') return json(response, 400, { error: 'tool and tarball are required' })
        const bytes = Buffer.from(input.tarball, 'base64')
        if (bytes.toString('base64') !== input.tarball) return json(response, 400, { error: 'tool tarball must be base64' })
        return json(response, 200, await bundles.applyTool(input.tool, bytes))
      }
      const feature = url.pathname.match(/^\/features\/([a-z0-9][a-z0-9-]{0,127})$/)
      if (request.method === 'GET' && feature) return json(response, 200, bundles.feature(feature[1]))
      const action = url.pathname.match(/^\/components\/([a-z0-9][a-z0-9-]{0,127})\/(call|rollback|disable|configure)$/)
      if (request.method === 'POST' && action) {
        const [, componentId, kind] = action
        if (kind === 'rollback') return json(response, 200, await bundles.rollback(componentId))
        if (kind === 'disable') { await bundles.disable(componentId); return json(response, 200, { ok: true }) }
        let inputBytes = 0
        const input = await jsonBody<{ input?: unknown }>(request, 1_048_576, bytes => { inputBytes = bytes })
        if (kind === 'configure') { await bundles.configure(componentId, checkedRuntimeConfig((input as { values?: unknown }).values)); return json(response, 200, { ok: true }) }
        const parent = otelContext.active()
        return await otelContext.with(parent, async () => {
          transfer = { inputBytes }
          const value = await bundles.call(componentId, input.input, transfer)
          return replyToCall(response, 200, value, transfer)
        })
      }
      return json(response, 404, { error: 'not found' })
      })
    } catch (error) {
      if (error instanceof SnapshotUnavailableError) return json(response, 503, { error: error.message, code: 'snapshot-unavailable', componentId: error.componentId, reason: error.reason })
      const status = error && typeof error === 'object' && 'status' in error && [400, 401, 403, 404, 408, 409, 412, 413, 422, 429, 503].includes(Number(error.status)) ? Number(error.status) : 500
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code ? error.code : undefined
      if (response.headersSent) { transfer?.finish?.(undefined, true); return response.destroy(error instanceof Error ? error : undefined) }
      if (status === 500) context.logger('http').error('service.request.failed', error)
      return replyToCall(response, status, { error: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) }, transfer)
    }
  }))
  let closing: Promise<void> | undefined
  const closeHost = () => {
    return closing ??= (async () => {
      const failures: unknown[] = []
      const deadline = Date.now() + SHUTDOWN_BUDGET_MS
      const stage = async (label: string, work: () => Promise<unknown> | unknown) => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) { failures.push(new Error(`Service shutdown budget exhausted before ${label}`)); return }
        try { await within(Promise.resolve(work()), Math.min(SHUTDOWN_STAGE_TIMEOUT_MS, remaining), `Service shutdown ${label}`) }
        catch (error) { failures.push(error) }
      }
      stopping = true
      await stage('http', async () => {
        const closed = new Promise<void>((resolve, reject) => server.close(error => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
          else resolve()
        }))
        await closed
      })
      server.closeAllConnections()
      contentRequests.close()
      contentPlanRequests.close()
      await stage('plugins', () => bundles.close())
      await stage('storage', () => storages?.close())
      await stage('databases', () => databases.close())
      await stage('database-admin', () => pg.connection.close())
      await stage('database-lock', () => hostLock.release())
      await stage('context', () => context.fiber.dispose())
      await stage('runtime-health', () => runtimeHealth.close())
      await stage('telemetry', () => telemetry.shutdown())
      await stage('logs', () => logs.close())
      await stage('log-forwarder', () => logForwarder?.close())
      if (failures.length) throw new AggregateError(failures, `Service shutdown failed: ${failures.flatMap(shutdownCauses).join('; ')}`)
    })()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      otelContext.with(ROOT_CONTEXT, () => server.listen(options.port ?? 0, host, () => { server.off('error', reject); resolve() }))
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('business host failed to listen')
    transferOrigin = configuredTransferOrigin ?? `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`
    await bundles.restore()
    if (options.sideloadDirs?.length) await applySideloadedServerBundles(bundles, options.sideloadDirs)
    if (bundles.hasBackgroundCapabilities()) await bundles.ensureBackgroundJobs()
    if (startupLockLoss || !hostLock.held) {
      throw startupLockLoss ?? hostLock.lostError ?? new Error('Service PostgreSQL exclusive host lock lost during startup')
    }
    ready = true
  } catch (error) {
    server.closeAllConnections()
    const teardownErrors: unknown[] = []
    for (const work of [
      () => new Promise<void>(resolve => server.listening ? server.close(() => resolve()) : resolve()),
      () => bundles.close(),
      () => storages?.close(),
      () => databases.close(),
      () => pg.connection.close(),
      () => hostLock.release(),
      () => context.fiber.dispose(),
      () => runtimeHealth.close(),
      () => logs.close(),
      () => logForwarder?.close(),
    ]) {
      try { await work() } catch (cleanupError) { teardownErrors.push(cleanupError) }
    }
    if (teardownErrors.length) throw new AggregateError([error, ...teardownErrors], 'Service startup and cleanup failed')
    throw error
  }
  const address = server.address() as { port: number }
  triggerLockLoss = (error: Error) => {
    context.logger('service.pg').error('service.pg.lock.lost', { database: hostLock.database, error: error.message })
    telemetry.observe.event('service.pg.lock.lost', { database: hostLock.database }, error.message)
    const shutdown = closeHost()
    if (options.onDatabaseLockLost) {
      options.onDatabaseLockLost(error)
      return
    }
    void shutdown.catch(shutdownError => {
      context.logger('service.pg').error('service.pg.lock.shutdown_failed', {
        database: hostLock.database,
        error: shutdownError instanceof Error ? shutdownError.message : String(shutdownError),
      })
    })
  }
  context.logger.info('service.listening', { host, port: address.port })
  return {
    server, url: `http://${host}:${address.port}`,
    close: closeHost,
  }
}

function shutdownCauses(error: unknown): string[] {
  if (error instanceof AggregateError) return error.errors.flatMap(shutdownCauses)
  return [error instanceof Error ? error.message : String(error)]
}
