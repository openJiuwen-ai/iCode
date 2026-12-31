// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CoreActivation } from './core-activation.js'
import { ContentRequests, contentResponseHeaderNames, forwardContentResponse, forwardContentUpload } from '../../../shared/http/content-stream.js'
import { bundleUploadCommandHeader, bundleUploadKeyHeader, bundleUploadOffsetHeader, checkedBundleUploadCommand, checkedBundleUploadKey, checkedBundleUploadOffset } from '../../../shared/http/bundle-upload.js'
import { contentUploadReferenceHeader, ContentStreamError } from '../../../shared/plugin-contracts/content-stream.js'
import { bundleUploadLimit, clientBrowserLocationHeader, clientRequestIdentityHeader } from '../../../shared/plugin-contracts/calls.js'
import {
  isValidRemoteEndpointId,
  LOCAL_ENDPOINT_ID,
  REMOTE_ENDPOINT_HEADER,
  REMOTE_ENDPOINT_QUERY_PARAM,
  type RemoteEndpointInput,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'
import {
  createDesktopTerminalBridge,
  createRemoteEndpointManager,
  RemoteEndpointManager,
  RemoteEndpointManagerError,
  RemoteEndpointStoreError,
  UnsupportedRemotePlatformError,
  type DesktopTerminalBridgeOptions,
} from '../../remote/src/index.js'
import { readCoreInstance, verifyCoreInstance } from '../../shared/core-instance/core-instance.js'
import { createPlatformComponentCache } from '../../installation/src/platform-component-store.js'
import { join } from 'node:path'
import { clientComponentVersion } from '../../shared/component-version/client-component-version.js'
import { urls } from '../../shared/urls/urls.js'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { SpanStatusCode, context } from '@opentelemetry/api'
import { Context } from '@deepseek-ai/cordis'
import { ports } from '../../../shared/ports/ports.js'
import { installShutdownHandlers } from '../../../shared/shutdown/shutdown-signals.js'
import { type TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { businessCallLimit, failRequest, jsonBody, requestPath } from '../../../shared/http/http.js'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import { clientPaths } from '../../application/src/paths.js'
import { parseClientEnvironment } from '../../application/src/bound-installation.js'
import { extractOperationIdHeader, incomingContext, inSpan, setupTelemetry, traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { decodeOtlpBodyBuffer, observeHttp } from '../../../../observability/telemetry/src/http-observation.js'
import { uiCss } from '../../ui/src/styles.js'
import { defaultUiPalette, uiPaletteIds } from '../../ui/src/contracts/theme-palettes.js'
export { uiCss } from '../../ui/src/styles.js'
import { BrowserAccess } from './browser-access.js'
import { browserContextHeaders, terminalRoute } from '../../../shared/plugin-contracts/native-plugin.js'
import { terminalRelay } from '../../../shared/native-relay/native-relay.js'
import { LanShare } from './lan-share.js'
import { stageUpload } from './upload.js'
import { clientEventHub } from './client-event-hub.js'
import {
  CompressedAssetCache,
  COMPRESSION_THRESHOLD_BYTES,
  compressBuffer,
  isCompressibleContentType,
  mergeVaryAcceptEncoding,
  negotiateEncoding,
  sendCompressedBuffer,
  sendCompressedStream,
} from './compression.js'
import type { ClientRuntimeEnvironment } from '../../../shared/plugin-contracts/client-configuration.js'


function checkedBusinessCallTimeout(request: IncomingMessage): string | undefined {
  const requested = request.headers['x-icode-business-call-timeout-ms']
  if (requested === undefined) return undefined
  const value = typeof requested === 'string' ? Number(requested) : Number.NaN
  if (!Number.isSafeInteger(value) || value <= 0 || value > 600000) throw new Error('invalid business call timeout')
  return requested as string
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

function hasValidLocalCredential(request: IncomingMessage): boolean {
  const expected = process.env.ICODE_LOCAL_CREDENTIAL
  const header = headerValue(request.headers.authorization)
  if (!expected || !header || !header.startsWith('Bearer ')) return false
  const supplied = header.slice('Bearer '.length)
  if (supplied.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
}

function isLanShareBrowserRequest(request: IncomingMessage): boolean {
  return request.headers[clientBrowserLocationHeader] === 'remote'
}

function resolveRemoteTarget(request: IncomingMessage, requestUrl: URL): { endpointId?: string; invalid?: string } {
  const headerRaw = headerValue(request.headers[REMOTE_ENDPOINT_HEADER])?.trim() ?? ''
  const queryRaw = requestUrl.searchParams.get(REMOTE_ENDPOINT_QUERY_PARAM)?.trim() ?? ''
  if (headerRaw && queryRaw && headerRaw !== queryRaw) {
    return { invalid: `conflicting remote endpoint target (${headerRaw} != ${queryRaw})` }
  }
  const raw = headerRaw || queryRaw
  if (!raw || raw === LOCAL_ENDPOINT_ID) return {}
  if (!isValidRemoteEndpointId(raw)) return { invalid: raw }
  return { endpointId: raw }
}

function stripEnvQuery(requestUrl: URL): string {
  if (!requestUrl.searchParams.has(REMOTE_ENDPOINT_QUERY_PARAM)) {
    return `${requestUrl.pathname}${requestUrl.search}`
  }
  const copy = new URLSearchParams(requestUrl.searchParams)
  copy.delete(REMOTE_ENDPOINT_QUERY_PARAM)
  const search = copy.toString()
  return search ? `${requestUrl.pathname}?${search}` : requestUrl.pathname
}

function injectEndpointIdIntoOtlp(signal: 'traces' | 'logs', body: Buffer, endpointId: string): Buffer {
  const parsed = JSON.parse(body.toString('utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OTLP payload must be a JSON object')
  }
  const key = signal === 'traces' ? 'resourceSpans' : 'resourceLogs'
  const entries = (parsed as Record<string, unknown>)[key]
  if (!Array.isArray(entries)) {
    throw new Error(`OTLP payload missing ${key} array`)
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as { resource?: { attributes?: unknown[] } }
    if (!record.resource || typeof record.resource !== 'object' || Array.isArray(record.resource)) {
      record.resource = { attributes: [] }
    }
    const existing = Array.isArray(record.resource.attributes) ? record.resource.attributes : []
    const filtered = existing.filter((attr) => {
      if (!attr || typeof attr !== 'object' || Array.isArray(attr)) return true
      return (attr as { key?: unknown }).key !== 'endpoint.id'
    })
    filtered.push({ key: 'endpoint.id', value: { stringValue: endpointId } })
    record.resource.attributes = filtered
  }
  return Buffer.from(JSON.stringify(parsed), 'utf8')
}

function sendJsonResponse(response: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  if (response.destroyed || response.headersSent) return
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders })
  response.end(JSON.stringify(payload))
}

const builtApp = fileURLToPath(new URL('./app.js', import.meta.url))
const resourcePaths = clientPaths()
const javascript = resourcePaths.installRoot ? undefined : existsSync(builtApp)
  ? await readFile(builtApp, 'utf8')
  : (await (await import('esbuild')).build({ entryPoints: [fileURLToPath(new URL('../../ui/src/app.tsx', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', minify: true })).outputFiles[0].text
const componentVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(process.env.ICODE_COMPONENT_VERSION ?? '') ? process.env.ICODE_COMPONENT_VERSION! : '2.0.0'
const profile = process.env.ICODE_PROFILE === 'test' ? 'test' : 'prod'
const devReload = process.env.ICODE_DEV_WATCH === '1' ? `<script>const initialPid=${process.pid};setInterval(async()=>{try{const response=await fetch('/health',{cache:'no-store'});if(response.ok&&(await response.json()).pid!==initialPid)location.reload()}catch{}},1000)</script>` : ''
const appearanceBootstrapScript = `(r=>{r.dataset.theme=(v=>v==='dark'||v==='light'?v:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')(localStorage.getItem('ui.theme'));r.dataset.palette=(v=>${JSON.stringify(uiPaletteIds)}.includes(v)?v:'${defaultUiPalette}')(localStorage.getItem('ui.palette'))})(document.documentElement)`
const html = `<!doctype html><html lang="zh-CN" data-version="${componentVersion}" data-profile="${profile}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>${appearanceBootstrapScript}</script><title>iCode Teams${profile === 'test' ? ' Test' : ''}</title><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script>${devReload}</body></html>`

const devAssetCache = new CompressedAssetCache({
  maxEntries: 8,
  maxTotalBytes: 16 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
})

export function startUiServer(port = Number(process.env.ICODE_UI_PORT ?? ports.ui), coreUrl = urls.core, options: { developmentAssets?: ReadonlyMap<string, { body: string; type: string }>, installRoot?: string, dataDir?: string, installedUiRoot?: string, installedUiDataDir?: string, onUpgradeExit?: () => void, daemonUrl?: string, nodeId?: string, onListen?: (url: string) => void, logging?: () => { queued: number; dropped: number; failed: boolean; error?: string }, recordTelemetry?: (record: TelemetryRecord) => void, share?: LanShare, remoteManager?: RemoteEndpointManager, desktopTerminal?: Omit<DesktopTerminalBridgeOptions, 'dataDir' | 'buildSshCommand'> } = {}) {
  const daemonUrl = options.daemonUrl ?? process.env.ICODE_DAEMON_URL ?? urls.daemon
  const nodeId = options.nodeId ?? process.env.ICODE_NODE_ID ?? 'local'
  const ownsRemoteManager = !options.remoteManager
  const activeInstallRoot = options.installedUiRoot ?? resourcePaths.installRoot
  const remoteDataDir = options.dataDir ?? resourcePaths.dataDir
  const readInstalledProductVersion = (): string | undefined => {
    const productReleaseFile = join(remoteDataDir, 'product-release.json')
    if (!existsSync(productReleaseFile)) return undefined
    const parsedRelease = JSON.parse(readFileSync(productReleaseFile, 'utf8')) as { release?: { version?: unknown } }
    return typeof parsedRelease?.release?.version === 'string' && parsedRelease.release.version.trim()
      ? parsedRelease.release.version.trim()
      : undefined
  }
  const readActiveNodeCredential = (): string | undefined => {
    const fromEnv = process.env.ICODE_NODE_CREDENTIAL?.trim()
    if (fromEnv) return fromEnv
    const environmentFile = join(remoteDataDir, 'client.env')
    let raw: string
    try {
      raw = readFileSync(environmentFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
      throw error
    }
    const saved = parseClientEnvironment(raw)
    if (
      process.env.ICODE_LOCAL_CREDENTIAL
      && saved.ICODE_LOCAL_CREDENTIAL
      && saved.ICODE_LOCAL_CREDENTIAL !== process.env.ICODE_LOCAL_CREDENTIAL
    ) {
      return undefined
    }
    const committed = saved.ICODE_NODE_CREDENTIAL?.trim()
    return committed || undefined
  }
  const remoteInstance = process.env.ICODE_INSTALL_INSTANCE?.trim() || undefined
  const remoteManager = options.remoteManager ?? createRemoteEndpointManager({
    dataDir: remoteDataDir,
    profile,
    ...(remoteInstance ? { instance: remoteInstance } : {}),
    desiredVersion: readInstalledProductVersion,
    remoteCredential: process.env.ICODE_LOCAL_CREDENTIAL,
    controlBaseUrl: process.env.ICODE_SERVER_URL,
    businessUrl: process.env.ICODE_BUSINESS_URL,
    nodeCredential: readActiveNodeCredential,
  })
  if (!remoteManager.hasDelegationHooks()) {
    const callLocalCoreDelegation = async (
      channel: 'account' | 'auth',
      input: Record<string, unknown>,
      ctx: { endpointId: string; traceparent?: string; tracestate?: string; operationId?: string },
    ): Promise<unknown> => {
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      if (!credential) throw new Error('ICODE_LOCAL_CREDENTIAL is required for remote delegation')
      const headers: Record<string, string> = {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
        accept: 'application/json',
        [REMOTE_ENDPOINT_HEADER]: ctx.endpointId,
      }
      if (ctx.traceparent) headers.traceparent = ctx.traceparent
      if (ctx.tracestate) headers.tracestate = ctx.tracestate
      if (ctx.operationId) headers['x-icode-operation-id'] = ctx.operationId
      const requestedTimeoutMs = typeof input.timeoutMs === 'number' && Number.isSafeInteger(input.timeoutMs) && input.timeoutMs >= 1_000 && input.timeoutMs <= 600_000
        ? input.timeoutMs
        : undefined
      if (requestedTimeoutMs !== undefined) {
        headers['x-icode-business-call-timeout-ms'] = String(requestedTimeoutMs)
      }
      const upstream = await fetch(new URL(`/api/remote-delegation/${channel}`, coreUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(requestedTimeoutMs !== undefined ? Math.max(30_000, requestedTimeoutMs + 5_000) : 30_000),
        redirect: 'error',
      })
      const rawText = await upstream.text()
      const parsed = rawText ? JSON.parse(rawText) as { result?: unknown; error?: unknown; status?: unknown; code?: unknown } : {}
      if (!upstream.ok) {
        const message = typeof parsed.error === 'string' && parsed.error ? parsed.error : `local core ${channel} delegation call failed (${upstream.status})`
        const effectiveStatus = typeof parsed.status === 'number' && Number.isSafeInteger(parsed.status) && parsed.status >= 400 && parsed.status < 600
          ? parsed.status
          : upstream.status
        const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : undefined
        throw Object.assign(new Error(message), { status: effectiveStatus, ...(code ? { code } : {}) })
      }
      return parsed.result
    }
    const resolveExcludedMigrationPlugins = async (): Promise<string[]> => {
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      if (!credential) throw new Error('ICODE_LOCAL_CREDENTIAL is required for remote delegation capabilities')
      const upstream = await fetch(new URL('/api/remote-delegation/capabilities', coreUrl), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${credential}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      })
      const rawText = await upstream.text()
      const parsed = rawText ? JSON.parse(rawText) as { excludedMigrationPlugins?: unknown; error?: unknown } : {}
      if (!upstream.ok || !Array.isArray(parsed.excludedMigrationPlugins) || parsed.excludedMigrationPlugins.length === 0 || parsed.excludedMigrationPlugins.some(item => typeof item !== 'string')) {
        const message = typeof parsed.error === 'string' && parsed.error
          ? parsed.error
          : upstream.ok
            ? 'local core returned empty or invalid excluded migration plugins'
            : `local core delegation capabilities failed (${upstream.status})`
        throw Object.assign(new Error(message), { status: upstream.ok ? 503 : upstream.status })
      }
      return parsed.excludedMigrationPlugins
    }
    const desktop = createDesktopTerminalBridge({
      dataDir: remoteDataDir,
      buildSshCommand: (endpointId, request, sshOptions) => remoteManager.buildTerminalCommand(endpointId, request, sshOptions),
      ...options.desktopTerminal,
    })
    remoteManager.setDelegationHooks({
      callAccount: (input, ctx) => callLocalCoreDelegation('account', input, ctx),
      callAuth: (input, ctx) => callLocalCoreDelegation('auth', input, ctx),
      resolveExcludedMigrationPlugins,
      forwardOtlp: async (signal, body, forwardedHeaders, ctx) => {
        const credential = process.env.ICODE_LOCAL_CREDENTIAL
        if (!credential) {
          return { status: 503, body: JSON.stringify({ error: 'ICODE_LOCAL_CREDENTIAL is required' }) }
        }
        const plainBody = decodeOtlpBodyBuffer(body, forwardedHeaders['content-encoding'])
        const enrichedBody = injectEndpointIdIntoOtlp(signal, plainBody, ctx.endpointId)
        const headers: Record<string, string> = {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/json',
          [REMOTE_ENDPOINT_HEADER]: ctx.endpointId,
        }
        if (forwardedHeaders.traceparent) headers.traceparent = forwardedHeaders.traceparent
        if (forwardedHeaders.tracestate) headers.tracestate = forwardedHeaders.tracestate
        if (forwardedHeaders['x-icode-operation-id']) headers['x-icode-operation-id'] = forwardedHeaders['x-icode-operation-id']
        const upstream = await fetch(new URL(`/api/otlp/v1/${signal}`, coreUrl), {
          method: 'POST',
          headers,
          body: new Uint8Array(enrichedBody),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        })
        return {
          status: upstream.status,
          body: Buffer.from(await upstream.arrayBuffer()),
          contentType: upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
        }
      },
      desktop,
    })
  }
  const positiveInteger = (name: string, fallback: number) => {
    const configured = process.env[name]
    if (configured === undefined) return fallback
    const value = Number(configured)
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
    return value
  }
  const requestDeadlineMs = positiveInteger('ICODE_GATEWAY_REQUEST_TIMEOUT_MS', 30_000)
  const callDeadlineMs = positiveInteger('ICODE_GATEWAY_CALL_TIMEOUT_MS', 120_000)
  const eventIdleDeadlineMs = positiveInteger('ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS', 120_000)
  const recoveryDeadlineMs = positiveInteger('ICODE_GATEWAY_RECOVERY_TIMEOUT_MS', 240_000)
  const pluginDeadlineMs = positiveInteger('ICODE_GATEWAY_PLUGIN_TIMEOUT_MS', 300_000)
  const contentRequests = new ContentRequests()
  const platformComponents = createPlatformComponentCache(options.installedUiDataDir ?? resourcePaths.dataDir)
  let activeClientUiVersion: string | undefined
  const access = new BrowserAccess()
  const telemetryCredential = process.env.ICODE_LOCAL_CREDENTIAL
  const telemetry = setupTelemetry({
    serviceName: 'ui-proxy', nodeId, version: componentVersion,
    record: options.recordTelemetry,
    ...(telemetryCredential ? { otlp: {
      tracesUrl: new URL('/api/otlp/v1/traces', coreUrl).href, logsUrl: new URL('/api/otlp/v1/logs', coreUrl).href,
      headers: { authorization: `Bearer ${telemetryCredential}`, 'x-icode-telemetry-component': 'ui-proxy', 'x-icode-telemetry-version': componentVersion },
    } } : {}),
  })
  const eventStreams = new Set<ServerResponse>()
  let coreEventStreamUnavailable = false
  const activation = new CoreActivation()
  let retiring = false
  const compressedAssets = new CompressedAssetCache({
    maxEntries: 128,
    maxTotalBytes: 32 * 1024 * 1024,
    maxEntryBytes: 8 * 1024 * 1024,
  })
  const sendUpstream = async (
    request: IncomingMessage,
    upstream: Response,
    response: ServerResponse,
    responseHeaders: Record<string, string>,
    signal: AbortSignal,
    options?: { written?: boolean; cacheKey?: string },
  ) => {
    const written = options?.written ?? false
    if (!upstream.body) {
      response.writeHead(upstream.status, responseHeaders)
      response.end()
      return
    }
    const upstreamEncoded = Boolean(upstream.headers.get('content-encoding'))
    if (options?.cacheKey && request.method !== 'HEAD' && upstream.status === 200 && !upstreamEncoded) {
      const contentType = responseHeaders['content-type'] ?? upstream.headers.get('content-type') ?? ''
      const encoding = isCompressibleContentType(contentType) ? negotiateEncoding(request.headers['accept-encoding']) : undefined
      if (encoding) {
        const cached = compressedAssets.get(`${options.cacheKey}:${encoding}`)
        if (cached) {
          await upstream.body.cancel()
          response.writeHead(200, {
            ...responseHeaders,
            vary: mergeVaryAcceptEncoding(responseHeaders.vary),
            'content-encoding': encoding,
            'content-length': String(cached.length),
          })
          response.end(cached)
          return
        }
      }
    }
    const rawLength = upstreamEncoded ? null : upstream.headers.get('content-length')
    const knownLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined
    const source = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream)
    await sendCompressedStream(request, response, upstream.status, responseHeaders, source, signal, {
      upstreamEncoded,
      knownLength,
      cache: options?.cacheKey ? compressedAssets : undefined,
      cacheKey: options?.cacheKey,
      onFailure(error) {
        telemetry.observe.event('gateway.response.failed', { 'http.response.status_code': upstream.status, outcome: written ? 'unknown' : 'incomplete' }, error)
      },
    })
  }
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    const enterLocalCore = async () => {
      if (await activation.enter(response, abort.signal)) return true
      if (!abort.signal.aborted) sendJsonResponse(response, 503, { error: 'Core activation unavailable' })
      return false
    }
    const deadline = (milliseconds: number) => {
      const timeout = AbortSignal.timeout(milliseconds)
      let expired = false
      const onTimeout = () => { expired = true }
      timeout.addEventListener('abort', onTimeout, { once: true })
      return { signal: AbortSignal.any([abort.signal, timeout]), expired: () => expired,
        dispose: () => timeout.removeEventListener('abort', onTimeout) }
    }
    if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) return void response.writeHead(400).end()
    const requestUrl = new URL(request.url, 'http://localhost')
    const pathname = requestUrl.pathname
    const remoteTarget = resolveRemoteTarget(request, requestUrl)
    const isBundleAssetPath = /^\/api\/bundles\/[a-z0-9-]+\/ui\.js$/.test(pathname)
    const isTerminalTicketPath = /^\/api\/bundles\/[a-z0-9-]+\/terminals\/[A-Za-z0-9_-]{1,128}\/ticket$/.test(pathname)
    const isRemoteRoutableApiPath =
      pathname === '/api/bundles/events'
      || (pathname.startsWith('/api/bundles/') && !isBundleAssetPath && !isTerminalTicketPath)
      || /^\/api\/business\/[a-z0-9][a-z0-9-]{0,127}\/content(?:-upload)?$/.test(pathname)
    if (pathname.startsWith('/api/')) {
      if (remoteTarget.invalid) {
        return sendJsonResponse(response, 400, { error: 'invalid remote endpoint id' })
      }
      if (remoteTarget.endpointId && isLanShareBrowserRequest(request)) {
        return sendJsonResponse(response, 403, { error: 'LAN share sessions cannot access remote endpoints' }, { 'cache-control': 'no-store' })
      }
      if (remoteTarget.endpointId && !isRemoteRoutableApiPath && !isBundleAssetPath) {
        return sendJsonResponse(response, 403, { error: 'local client route cannot target a remote endpoint' })
      }
    }
    const nativeMutation = pathname === '/api/browser-session'
      || pathname === '/api/observability/entry-facts'
      || pathname === '/api/client-environment'
      || pathname === '/api/plugin-market/install' || /^\/api\/plugin-market\/(?:publish|register|withdraw|subscribe|unsubscribe|[a-z0-9][a-z0-9-]*\/(?:enable|disable|uninstall|rollback))$/.test(pathname)
      || /^\/api\/local-plugins\/[a-z0-9][a-z0-9-]*\/(?:enable|disable|uninstall|rollback|reload)$/.test(pathname)
      || /^\/api\/bundles\/[a-z0-9-]+\/terminals\/[A-Za-z0-9_-]{1,128}\/ticket$/.test(pathname)
    if (retiring) {
      response.writeHead(503, { 'content-type': 'application/json', connection: 'close' })
      return response.end(JSON.stringify({ error: 'Gateway is draining for shutdown' }))
    }
    if (pathname === '/api/supervision/core-activation') {
      if (!hasValidLocalCredential(request)) return response.writeHead(401).end()
      if (request.method !== 'POST') return response.writeHead(405).end()
      const input = await jsonBody<{ id?: string; phase?: string }>(request, 1024)
      if (typeof input?.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.id)
        || !['drain', 'ready', 'failed'].includes(input.phase ?? '')) return response.writeHead(400).end()
      const accepted = input.phase === 'drain' ? await activation.drain(input.id) : activation.complete(input.id, input.phase === 'ready')
      return response.writeHead(accepted ? 200 : 409).end()
    }
    if (pathname === '/api/supervision/share') {
      if (!process.env.ICODE_LOCAL_CREDENTIAL || request.headers.authorization !== `Bearer ${process.env.ICODE_LOCAL_CREDENTIAL}` || !options.share) {
        response.writeHead(401).end(); return
      }
      try {
        const result = request.method === 'GET' ? options.share.status()
          : request.method === 'POST' ? await (async () => {
            const input = await jsonBody<{ action?: string }>(request, 1024)
            if (input.action === 'start') return options.share!.start()
            if (input.action === 'stop') return options.share!.stop()
            throw new Error('invalid share action')
          })() : undefined
        if (!result) { response.writeHead(405).end(); return }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(result))
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }
    if (nativeMutation && access.handle(request, response, pathname)) return
    if (pathname === '/api/client-environment' && request.method !== 'GET') { response.writeHead(405).end(); return }
    if (pathname === '/api/client-environment' && request.method === 'GET') {
      response.setHeader('cache-control', 'no-store')
      const active = { serverUrl: process.env.ICODE_SERVER_URL ? new URL(process.env.ICODE_SERVER_URL).origin : '', businessUrl: process.env.ICODE_BUSINESS_URL ? new URL(process.env.ICODE_BUSINESS_URL).origin : '' }
      const result: ClientRuntimeEnvironment = {
        active, editable: Boolean(options.installRoot ?? resourcePaths.installRoot),
        profile, ports: { core: Number(process.env.ICODE_CORE_PORT ?? ports.core), daemon: Number(process.env.ICODE_DAEMON_PORT ?? ports.daemon), gateway: port },
        installRoot: options.installRoot ?? resourcePaths.installRoot, dataDir: options.dataDir ?? resourcePaths.dataDir, deviceBound: Boolean(readActiveNodeCredential()),
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify(result))
    }
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('x-content-type-options', 'nosniff')
    if (request.method === 'POST' && pathname === '/api/supervision/retire') {
      if (!process.env.ICODE_LOCAL_CREDENTIAL || request.headers.authorization !== `Bearer ${process.env.ICODE_LOCAL_CREDENTIAL}`) {
        response.writeHead(401); return response.end()
      }
      try {
        if (!options.onUpgradeExit) throw new Error('Gateway is not running under a service Runner')
        const input = await jsonBody<{ instanceId?: string }>(request, 1024)
        const instance = await readCoreInstance(resourcePaths.dataDir)
        if (!instance || input?.instanceId !== instance.instanceId) throw new Error('Core handover identity mismatch')
        await verifyCoreInstance(instance, process.env.ICODE_LOCAL_CREDENTIAL, traceHeaders)
        response.writeHead(202, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ accepted: true }))
        if (!retiring) { retiring = true; setImmediate(options.onUpgradeExit) }
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }
    if (request.method === 'GET' && pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, componentId: 'client-web-gateway', service: 'gateway', version: clientComponentVersion, ...(options.logging ? { logging: options.logging() } : {}) }))
    }
    if (pathname.startsWith('/development-ui/')) {
      if (!access.sourceAllowed(request)) { response.writeHead(403); return response.end() }
      const asset = request.method === 'GET' ? options.developmentAssets?.get(pathname) : undefined
      if (!asset) { response.writeHead(404); return response.end() }
      response.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' })
      return response.end(asset.body)
    }
    const uiAsset = /^\/ui\/([a-f0-9]{64})\/(app\.js|style\.css)$/.exec(pathname)
    if (activeInstallRoot && request.method === 'GET' && (pathname === '/' || uiAsset)) {
      try {
        const selected = uiAsset
          ? await platformComponents.byDigest('client-ui', uiAsset[1])
          : await platformComponents.active('client-ui')
        if (!uiAsset) {
          activeClientUiVersion = selected.version
          const page = html.replace(`data-version="${componentVersion}"`, `data-version="${selected.version}"`)
            .replace('/style.css', `/ui/${selected.sha256}/style.css`).replace('/app.js', `/ui/${selected.sha256}/app.js`)
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          return response.end(page)
        }
        let file: import('node:fs/promises').FileHandle
        try { file = await open(join(selected.directory, 'ui', uiAsset[2]), 'r') }
        catch (error) {
          platformComponents.evict('client-ui', selected.sha256)
          compressedAssets.evictPrefix(`ui:${selected.sha256}:`)
          throw error
        }
        try {
          const baseHeaders: Record<string, string> = {
            'content-type': uiAsset[2] === 'app.js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
            'cache-control': 'public, max-age=31536000, immutable',
            'x-icode-platform-version': selected.version,
            vary: mergeVaryAcceptEncoding(undefined),
          }
          const encoding = negotiateEncoding(request.headers['accept-encoding'])
          const info = await file.stat()
          if (encoding && info.size >= COMPRESSION_THRESHOLD_BYTES) {
            const cacheKey = `ui:${selected.sha256}:${uiAsset[2]}:${encoding}`
            let compressed = compressedAssets.get(cacheKey)
            if (!compressed) {
              const raw = await file.readFile()
              compressed = await compressBuffer(raw, encoding)
              compressedAssets.set(cacheKey, compressed)
            }
            response.writeHead(200, {
              ...baseHeaders,
              'content-encoding': encoding,
              'content-length': String(compressed.length),
            })
            response.end(compressed)
          } else {
            response.writeHead(200, { ...baseHeaders, 'content-length': String(info.size) })
            await pipeline(file.createReadStream(), response, { signal: abort.signal })
          }
        } finally { await file.close() }
        return
      } catch (error) {
        if (response.destroyed || response.headersSent) {
          telemetry.observe.event('gateway.resource.failed', { 'url.path': pathname, outcome: 'incomplete' }, error)
          response.destroy(); return
        }
        response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        return response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    }
    if (request.method === 'GET' && pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return response.end(html)
    }
    if (request.method === 'GET' && (pathname === '/app.js' || pathname === '/style.css')) {
      if (activeInstallRoot) { response.writeHead(404); return response.end() }
      const isScript = pathname === '/app.js'
      await sendCompressedBuffer(
        request,
        response,
        200,
        { 'content-type': `${isScript ? 'text/javascript' : 'text/css'}; charset=utf-8`, 'cache-control': 'no-store', 'x-icode-platform-version': 'bundled' },
        Buffer.from(isScript ? javascript! : uiCss, 'utf8'),
        { cache: devAssetCache, cacheKey: `dev:${pathname}` },
      )
      return
    }
    if (pathname === '/api/remote-endpoints' || pathname.startsWith('/api/remote-endpoints/')) {
      try {
        if (isLanShareBrowserRequest(request)) {
          return sendJsonResponse(response, 403, { error: 'remote endpoint management is restricted to local desktop sessions' }, { 'cache-control': 'no-store' })
        }
        const bearerAuthorized = hasValidLocalCredential(request)
        if (request.method === 'GET' && pathname === '/api/remote-endpoints/attached-summaries') {
          if (!bearerAuthorized) {
            return sendJsonResponse(response, 401, { error: 'unauthorized' })
          }
          await remoteManager.list()
          const attachedEndpoints = remoteManager.attachedEndpointSummaries(nodeId)
          return sendJsonResponse(response, 200, { attachedEndpoints }, { 'cache-control': 'no-store' })
        }
        const collectLogsMatch = /^\/api\/remote-endpoints\/([^/]+)\/collect-logs$/.exec(pathname)
        if (request.method === 'POST' && collectLogsMatch) {
          if (!bearerAuthorized) {
            return sendJsonResponse(response, 401, { error: 'unauthorized' })
          }
          const endpointId = decodeURIComponent(collectLogsMatch[1]!)
          if (!isValidRemoteEndpointId(endpointId)) {
            return sendJsonResponse(response, 400, { error: `invalid remote endpoint id: ${endpointId}` })
          }
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)])
          await inSpan(telemetry.tracer, 'gateway.remote_logs.collect', { 'endpoint.id': endpointId }, async span => {
            const forwardHeaders: Record<string, string> = { accept: 'application/gzip' }
            traceHeaders(forwardHeaders)
            const incomingOperationId = extractOperationIdHeader(request.headers)
            if (incomingOperationId) forwardHeaders['x-icode-operation-id'] = incomingOperationId
            const remoteUpstream = await remoteManager.forwardHttp(endpointId, {
              method: 'POST',
              path: '/api/remote/internal/collect-logs',
              headers: forwardHeaders,
              signal,
            })
            span.setAttribute('http.response.status_code', remoteUpstream.status)
            if (remoteUpstream.status >= 400) {
              span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${remoteUpstream.status}` })
            }
            const responseHeaders: Record<string, string> = {
              'content-type': headerValue(remoteUpstream.headers['content-type']) ?? 'application/octet-stream',
              'cache-control': 'no-store',
            }
            for (const key of [
              'content-length',
              'x-icode-log-uncompressed-bytes',
              'x-icode-log-truncated',
              'x-icode-log-sources',
              'x-icode-log-sha256',
            ]) {
              const value = headerValue(remoteUpstream.headers[key])
              if (value !== undefined) responseHeaders[key] = value
            }
            response.writeHead(remoteUpstream.status, responseHeaders)
            await pipeline(remoteUpstream.body, response, { signal })
          })
          return
        }
        if (!bearerAuthorized) {
          if (request.method === 'GET' || request.method === 'HEAD') {
            if (!access.sourceAllowed(request)) {
              return sendJsonResponse(response, 403, { error: 'browser source denied' }, { 'cache-control': 'no-store' })
            }
          } else if (access.handle(request, response, pathname)) {
            return
          }
        }
        if (request.method === 'GET' && pathname === '/api/remote-endpoints') {
          const endpoints = await remoteManager.list()
          return sendJsonResponse(response, 200, { endpoints }, { 'cache-control': 'no-store' })
        }
        if (request.method === 'GET' && pathname === '/api/remote-endpoints/ssh-hosts') {
          const hosts = await remoteManager.listSshHosts()
          return sendJsonResponse(response, 200, { hosts }, { 'cache-control': 'no-store' })
        }
        if (request.method === 'GET' && pathname === '/api/remote-endpoints/ssh-keys') {
          const keys = await remoteManager.listLocalSshKeys()
          return sendJsonResponse(response, 200, { keys }, { 'cache-control': 'no-store' })
        }
        if (request.method === 'POST' && pathname === '/api/remote-endpoints') {
          const input = await jsonBody<RemoteEndpointInput>(request, 65_536)
          const endpoint = await remoteManager.create(input)
          return sendJsonResponse(response, 201, { endpoint })
        }
        const fsListMatch = /^\/api\/remote-endpoints\/([^/]+)\/fs\/list$/.exec(pathname)
        if (request.method === 'GET' && fsListMatch) {
          const endpointId = decodeURIComponent(fsListMatch[1]!)
          const requestedPath = requestUrl.searchParams.get('path') ?? undefined
          const rawMode = requestUrl.searchParams.get('mode')
          if (rawMode !== null && rawMode !== '' && rawMode !== 'directory' && rawMode !== 'file') {
            return sendJsonResponse(response, 400, { error: 'mode must be directory or file', code: 'invalid-mode' })
          }
          const rawHidden = requestUrl.searchParams.get('includeHidden')
          const includeHidden = rawHidden === null ? undefined : !(rawHidden === '0' || rawHidden === 'false')
          const query = requestUrl.searchParams.get('query') ?? undefined
          const listing = await remoteManager.listDirectory(endpointId, requestedPath, {
            ...(rawMode === 'directory' || rawMode === 'file' ? { mode: rawMode } : {}),
            ...(includeHidden !== undefined ? { includeHidden } : {}),
            ...(query ? { query } : {}),
          })
          return sendJsonResponse(response, 200, listing, { 'cache-control': 'no-store' })
        }
        const passwordMatch = /^\/api\/remote-endpoints\/([^/]+)\/password$/.exec(pathname)
        if (passwordMatch) {
          const endpointId = decodeURIComponent(passwordMatch[1]!)
          if (request.method === 'DELETE') {
            const endpoint = await remoteManager.clearPassword(endpointId)
            return sendJsonResponse(response, 200, { endpoint }, { 'cache-control': 'no-store' })
          }
          response.writeHead(405).end()
          return
        }
        const actionMatch = /^\/api\/remote-endpoints\/([^/]+)\/(connect|disconnect|sync-version)$/.exec(pathname)
        if (request.method === 'POST' && actionMatch) {
          const endpointId = decodeURIComponent(actionMatch[1]!)
          const action = actionMatch[2]!
          let targetVersion: string | undefined
          let takeoverStandalone = false
          let password: string | undefined
          let setupPasswordless = false
          const rawLen = headerValue(request.headers['content-length'])
          const hasBody = (rawLen !== undefined && rawLen !== '0') || Boolean(request.headers['transfer-encoding'])
          if (action === 'connect' && hasBody) {
            const payload = await jsonBody<{ takeoverStandalone?: unknown; password?: unknown; setupPasswordless?: unknown }>(request, 4_096)
            if (payload.takeoverStandalone !== undefined) {
              if (typeof payload.takeoverStandalone !== 'boolean') {
                return sendJsonResponse(response, 400, { error: 'takeoverStandalone must be a boolean' })
              }
              takeoverStandalone = payload.takeoverStandalone
            }
            if (payload.password !== undefined) {
              if (typeof payload.password !== 'string' || !payload.password) {
                return sendJsonResponse(response, 400, { error: 'password must be a non-empty string' })
              }
              password = payload.password
            }
            if (payload.setupPasswordless !== undefined) {
              if (typeof payload.setupPasswordless !== 'boolean') {
                return sendJsonResponse(response, 400, { error: 'setupPasswordless must be a boolean' })
              }
              setupPasswordless = payload.setupPasswordless
            }
          }
          if (action === 'sync-version' && hasBody) {
            const payload = await jsonBody<{ targetVersion?: unknown }>(request, 4_096)
            if (payload.targetVersion !== undefined) {
              if (typeof payload.targetVersion !== 'string' || !payload.targetVersion.trim()) {
                return sendJsonResponse(response, 400, { error: 'targetVersion must be a non-empty string' })
              }
              targetVersion = payload.targetVersion.trim()
            }
          }
          const connectOptions = (takeoverStandalone || password !== undefined || setupPasswordless)
            ? {
                ...(takeoverStandalone ? { takeoverStandalone: true } : {}),
                ...(password !== undefined ? { password } : {}),
                ...(setupPasswordless ? { setupPasswordless: true } : {}),
              }
            : undefined
          const endpoint = action === 'connect'
            ? await remoteManager.connect(endpointId, connectOptions)
            : action === 'disconnect'
              ? await remoteManager.disconnect(endpointId)
              : await remoteManager.syncVersion(endpointId, targetVersion)
          return sendJsonResponse(response, 200, { endpoint }, { 'cache-control': 'no-store' })
        }
        const itemMatch = /^\/api\/remote-endpoints\/([^/]+)$/.exec(pathname)
        if (itemMatch) {
          const endpointId = decodeURIComponent(itemMatch[1]!)
          if (request.method === 'PATCH' || request.method === 'PUT') {
            const patch = await jsonBody<Partial<RemoteEndpointInput>>(request, 65_536)
            const endpoint = await remoteManager.update(endpointId, patch)
            return sendJsonResponse(response, 200, { endpoint })
          }
          if (request.method === 'DELETE') {
            await remoteManager.remove(endpointId)
            response.writeHead(204).end()
            return
          }
          response.writeHead(405).end()
          return
        }
        return sendJsonResponse(response, 404, { error: 'unknown remote endpoint route' })
      } catch (cause) {
        if (response.destroyed || response.headersSent) { response.destroy(); return }
        if (abort.signal.aborted) return
        if (cause instanceof RemoteEndpointManagerError) {
          return sendJsonResponse(response, cause.status, { error: cause.message, code: cause.code })
        }
        if (cause instanceof RemoteEndpointStoreError) {
          const status = cause.code === 'ENDPOINT_NOT_FOUND' ? 404 : 400
          return sendJsonResponse(response, status, { error: cause.message, code: cause.code })
        }
        if (cause instanceof UnsupportedRemotePlatformError) {
          return sendJsonResponse(response, 400, { error: cause.message, code: cause.code })
        }
        if (cause instanceof SyntaxError) {
          return sendJsonResponse(response, 400, { error: cause.message })
        }
        return sendJsonResponse(response, 502, { error: cause instanceof Error ? cause.message : String(cause) })
      }
    }
    if (request.method === 'GET' && (pathname === '/api/bundles/events' || pathname === '/api/daemon/events')) {
      const daemonEvents = pathname === '/api/daemon/events'
      if (!daemonEvents && remoteTarget.invalid) {
        return sendJsonResponse(response, 400, { error: 'invalid remote endpoint id' })
      }
      const remoteEndpointId = !daemonEvents ? remoteTarget.endpointId : undefined
      if (remoteEndpointId && !remoteManager.isConnected(remoteEndpointId)) {
        return sendJsonResponse(response, 503, { error: 'remote endpoint is not connected' }, { 'x-icode-remote-retryable': '1' })
      }
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      const missingCredential = new Error('ICODE_LOCAL_CREDENTIAL is required')
      let eventConnectTimedOut = false
      try {
        await telemetry.observe.run('gateway.event_stream', { 'http.request.method': 'GET', 'url.path': pathname, ...(remoteEndpointId ? { 'endpoint.id': remoteEndpointId } : {}) }, async operation => {
          if (!credential) throw missingCredential
          eventStreams.add(response)
          response.once('close', () => eventStreams.delete(response))
          const upstreamPath = daemonEvents ? '/api/events' : '/api/bundles/events'
          const headers: Record<string, string> = { accept: 'text/event-stream', authorization: `Bearer ${credential}` }
          traceHeaders(headers)
          const incomingOperationId = extractOperationIdHeader(request.headers)
          if (incomingOperationId) headers['x-icode-operation-id'] = incomingOperationId
          const connectAbort = new AbortController()
          const connectTimer = setTimeout(() => {
            eventConnectTimedOut = true
            connectAbort.abort()
          }, eventIdleDeadlineMs)
          let upstreamStatus: number
          let upstreamContentType: string | undefined
          let upstreamWebBody: import('node:stream/web').ReadableStream | undefined
          let remoteReadable: Readable | undefined
          let cancelUpstream: (() => Promise<void>) | undefined
          try {
            const connectSignal = AbortSignal.any([abort.signal, connectAbort.signal])
            if (remoteEndpointId) {
              const remoteUpstream = await remoteManager.forwardHttp(remoteEndpointId, {
                method: 'GET',
                path: upstreamPath,
                headers,
                signal: connectSignal,
                priority: 'stream',
              })
              upstreamStatus = remoteUpstream.status
              upstreamContentType = headerValue(remoteUpstream.headers['content-type'])
              remoteReadable = remoteUpstream.body
              remoteReadable.on('error', () => { })
              cancelUpstream = async () => { remoteUpstream.body.destroy() }
            } else {
              const upstream = await fetch(new URL(upstreamPath, daemonEvents ? daemonUrl : coreUrl), { headers, signal: connectSignal })
              upstreamStatus = upstream.status
              upstreamContentType = upstream.headers.get('content-type') ?? undefined
              upstreamWebBody = (upstream.body as import('node:stream/web').ReadableStream | null) ?? undefined
              cancelUpstream = async () => { await upstream.body?.cancel() }
            }
          } finally { clearTimeout(connectTimer) }
          const hasUpstreamBody = Boolean(remoteReadable || upstreamWebBody)
          const eventContentType = upstreamContentType?.toLowerCase().startsWith('text/event-stream') === true
          operation.event('gateway.event_stream.upstream', { 'http.response.status_code': upstreamStatus, accepted: upstreamStatus >= 200 && upstreamStatus < 300 && hasUpstreamBody && eventContentType })
          if (upstreamStatus < 200 || upstreamStatus >= 300 || !hasUpstreamBody || !eventContentType) {
            await cancelUpstream?.()
            throw new Error(`Event stream rejected (${upstreamStatus}, ${upstreamContentType ?? 'missing content-type'})`)
          }
          if (!daemonEvents && !remoteEndpointId && coreEventStreamUnavailable) {
            coreEventStreamUnavailable = false
            operation.event('gateway.event_stream.reconnected', { 'url.path': pathname })
          }
          response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          })
          response.flushHeaders()
          const idleAbort = new AbortController()
          let idleTimedOut = false
          let idleTimer: NodeJS.Timeout | undefined
          const resetIdle = () => {
            if (idleTimer) clearTimeout(idleTimer)
            idleTimer = setTimeout(() => {
              idleTimedOut = true
              idleAbort.abort()
            }, eventIdleDeadlineMs)
          }
          const idleGuard = new Transform({ transform(chunk, _encoding, callback) { resetIdle(); callback(null, chunk) } })
          resetIdle()
          try {
            const streamSource = remoteReadable ?? Readable.fromWeb(upstreamWebBody!)
            await pipeline(streamSource, idleGuard, response,
              { signal: AbortSignal.any([abort.signal, idleAbort.signal]) }).then(undefined, cause => {
              if (response.headersSent) {
                operation.event('gateway.event_stream.interrupted', {
                  'url.path': pathname,
                  'error.type': cause instanceof Error ? cause.name : typeof cause,
                  'error.message': cause instanceof Error ? cause.message : String(cause),
                  ...(idleTimedOut ? { reason: 'idle-timeout' } : {}),
                })
                return
              }
              throw cause
            })
          } finally {
            if (idleTimer) clearTimeout(idleTimer)
          }
        })
        return
      } catch (cause) {
        if (cause === missingCredential) {
          response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          return response.end(JSON.stringify({ error: missingCredential.message }))
        }
        if (cause instanceof RemoteEndpointManagerError) {
          const extraHeaders = remoteEndpointId && cause.status === 503
            ? { 'x-icode-remote-retryable': '1' }
            : undefined
          return sendJsonResponse(response, cause.status, { error: cause.message, code: cause.code }, extraHeaders)
        }
        if (!(cause instanceof Error && cause.name === 'AbortError')) telemetry.observe.event('ui.event_stream.failed', { 'url.path': pathname }, cause)
        if (abort.signal.aborted) return
        if (!response.headersSent && remoteEndpointId && !remoteManager.isConnected(remoteEndpointId)) {
          return sendJsonResponse(
            response,
            503,
            { error: cause instanceof Error ? cause.message : 'remote endpoint disconnected' },
            { 'x-icode-remote-retryable': '1' },
          )
        }
        if (!response.headersSent && eventConnectTimedOut) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' })
          return response.end('retry: 1000\nevent: unavailable\ndata: {"reason":"idle timeout"}\n\n')
        }
        if (!response.headersSent && !remoteEndpointId && cause instanceof TypeError
          && cause.cause instanceof Error && 'code' in cause.cause && cause.cause.code === 'ECONNREFUSED') {
          if (pathname === '/api/bundles/events') coreEventStreamUnavailable = true
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' })
          return response.end('retry: 1000\nevent: unavailable\ndata: {}\n\n')
        }
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(response.headersSent ? undefined : JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }))
      }
    }
    const otlpSignal = /^\/api\/otlp\/v1\/(traces|logs)$/.exec(pathname)?.[1]
    if (request.method === 'POST' && otlpSignal) {
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      if (!credential) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'ICODE_LOCAL_CREDENTIAL is required' }))
      }
      const host = request.headers.host
      const origin = request.headers.origin
      const target = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined
      if (!target || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || origin && origin !== target.origin) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'cross-origin telemetry denied' }))
      }
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        response.writeHead(415, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'OTLP HTTP/JSON is required' }))
      }
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const value of request) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
          size += chunk.length
          if (size > 524_288) throw new RangeError('OTLP request body too large')
          chunks.push(chunk)
        }
        if (!size) throw new SyntaxError('empty OTLP request body')
        const body = Buffer.concat(chunks, size)
        JSON.parse(body.toString('utf8'))
        const uiVersion = activeInstallRoot
          ? (activeClientUiVersion ?? (await platformComponents.active('client-ui')).version)
          : componentVersion
        if (!await enterLocalCore()) return
        const upstream = await fetch(new URL(pathname, coreUrl), { method: 'POST', headers: {
          authorization: `Bearer ${credential}`, 'content-type': 'application/json',
          'x-icode-telemetry-component': 'web-ui', 'x-icode-telemetry-version': uiVersion,
        }, body, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3_000)]), redirect: 'error' })
        return await sendUpstream(request, upstream, response, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }, abort.signal, { written: Boolean(body) })
      } catch (cause) {
        if (response.destroyed || response.headersSent) { response.destroy(); return }
        if (abort.signal.aborted) return
        response.writeHead(cause instanceof RangeError ? 413 : cause instanceof SyntaxError ? 400 : 502, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }))
      }
    }
    if (pathname.startsWith('/api/recovery/') && pathname !== '/api/recovery/restart-core') {
      response.writeHead(404, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: 'unknown recovery operation' }))
    }
    if (request.method === 'POST' && pathname === '/api/recovery/restart-core') {
      const host = request.headers.host
      const origin = request.headers.origin
      const target = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined
      if (!target || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || origin && origin !== target.origin) {
        response.writeHead(403, { 'content-type': 'application/json' })
        return response.end(JSON.stringify({ error: 'cross-origin recovery denied' }))
      }
    }
    const daemonRequest = request.method === 'GET' && pathname === '/api/daemon-state'
      ? '/api/state'
      : request.method === 'POST' && pathname === '/api/recovery/restart-core'
        ? '/api/recovery/restart-core'
      : request.method === 'POST' && pathname === '/api/uninstall'
          ? '/api/operations/uninstall'
          : undefined
    if (daemonRequest) {
      const origin = request.headers.origin
      const trustedOrigin = !origin || URL.canParse(origin) && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)
      if (request.method === 'POST' && !trustedOrigin) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'cross-origin operation denied' }))
      }
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      if (!credential) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'ICODE_LOCAL_CREDENTIAL is required' }))
      }
      let upstreamDeadline: ReturnType<typeof deadline> | undefined
      try {
        const body = ['POST', 'PATCH'].includes(request.method ?? '') ? JSON.stringify(await jsonBody(request, 65_536)) : undefined
        upstreamDeadline = deadline(request.method === 'POST' ? recoveryDeadlineMs : requestDeadlineMs)
        const upstream = await fetch(new URL(daemonRequest, daemonUrl), { method: request.method, headers: { authorization: `Bearer ${credential}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body, signal: upstreamDeadline.signal })
        return await sendUpstream(request, upstream, response, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'cache-control': upstream.headers.get('cache-control') ?? 'no-store',
        }, upstreamDeadline.signal, { written: Boolean(body) })
      } catch (cause) {
        if (response.destroyed || response.headersSent) { response.destroy(); return }
        if (abort.signal.aborted) return
        if (upstreamDeadline?.expired()) {
          response.writeHead(504, { 'content-type': 'application/json; charset=utf-8' })
          return response.end(JSON.stringify(['POST', 'PATCH'].includes(request.method ?? '')
            ? { error: '请求结果尚未确认，请查询当前状态后再决定是否重试。', outcome: 'unknown' }
            : { error: 'upstream timeout' }))
        }
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }))
      } finally {
        upstreamDeadline?.dispose()
      }
    }
    const extensionGet = request.method === 'GET' && (pathname === '/api/extensions' || /^\/api\/extensions\/[a-z0-9-]+\/content\/.+/.test(pathname))
    const extensionPost = request.method === 'POST' && (pathname === '/api/extensions/install' || /^\/api\/extensions\/[a-z0-9-]+\/(enable|disable|check-update|update|show|hide|bridge)$/.test(pathname))
    const coreGet = /^\/api\/updates\/plans\/[a-f0-9]{64}$/.test(pathname) || pathname === '/api/updates' || pathname === '/api/local-state' || pathname === '/api/fs/list' || pathname === '/api/bundles/contributions' || /^\/api\/bundles\/[a-z0-9-]+\/ui\.js$/.test(pathname)
      || ['/api/plugin-market', '/api/plugin-market/versions', '/api/plugin-market/installed', '/api/plugin-market/publications', '/api/plugin-market/publisher-groups', '/api/local-plugins'].includes(pathname)
    const contentCall = request.method === 'POST' && /^\/api\/business\/[a-z0-9][a-z0-9-]{0,127}\/content(?:-upload)?$/.test(pathname)
    const bundleUpload = request.method === 'POST' && /^\/api\/bundles\/[a-z0-9-]+\/upload$/.test(pathname)
    const bundleUploadChunk = (request.method === 'POST' || request.method === 'DELETE') && /^\/api\/bundles\/[a-z0-9-]+\/upload-chunk$/.test(pathname)
    const coreCall = bundleUploadChunk || request.method === 'POST' && (contentCall || bundleUpload || ['/api/updates/apply-ready', '/api/updates/restart', '/api/updates/retry', '/api/observability/entry-facts'].includes(pathname) || /^\/api\/bundles\/[a-z0-9-]+\/(call|call-bound|terminals\/[A-Za-z0-9_-]{1,128}\/ticket)$/.test(pathname)
      || ['/api/plugin-market/install', '/api/plugin-market/subscribe', '/api/plugin-market/unsubscribe', '/api/plugin-market/register', '/api/plugin-market/withdraw', '/api/plugin-market/publish'].includes(pathname)
      || /^\/api\/plugin-market\/[a-z0-9][a-z0-9-]*\/(enable|disable|uninstall|rollback)$/.test(pathname)
      || /^\/api\/local-plugins\/[a-z0-9][a-z0-9-]*\/(enable|disable|uninstall|rollback|reload)$/.test(pathname))
    if (coreCall) {
      const host = request.headers.host
      const origin = request.headers.origin
      const target = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined
      if (!target || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || origin && origin !== target.origin) {
        response.writeHead(403, { 'content-type': 'application/json' })
        return response.end(JSON.stringify({ error: 'cross-origin operation denied' }))
      }
    }
    if (request.method === 'GET' && coreGet || coreCall || extensionGet || extensionPost) {
      const origin = request.headers.origin
      const trustedOrigin = !origin || URL.canParse(origin) && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)
      if (extensionPost && !trustedOrigin) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'cross-origin operation denied' }))
      }
      const credential = process.env.ICODE_LOCAL_CREDENTIAL
      if (!credential) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: 'ICODE_LOCAL_CREDENTIAL is required' }))
      }
      if ((!remoteTarget.endpointId || isBundleAssetPath) && !await enterLocalCore()) return
      if (contentCall) {
        if (remoteTarget.invalid) return sendJsonResponse(response, 400, { error: 'invalid remote endpoint id' })
        if (remoteTarget.endpointId && !remoteManager.isConnected(remoteTarget.endpointId)) {
          return sendJsonResponse(response, 503, { error: 'remote endpoint is not connected' })
        }
        return contentRequests.run(request, response, async (reference, signal) => {
          const identity = request.headers[clientRequestIdentityHeader]
          if (typeof identity !== 'string' || identity.length > 1024) { response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify({ code: 'permission-denied' })); return }
          await inSpan(telemetry.tracer, 'gateway.content.request', { 'url.path': pathname, ...(remoteTarget.endpointId ? { 'endpoint.id': remoteTarget.endpointId } : {}) }, async () => {
            const headers: Record<string, string> = { authorization: `Bearer ${credential}`, 'content-type': 'application/json', [clientRequestIdentityHeader]: identity }
            traceHeaders(headers)
          const incomingOperationId = extractOperationIdHeader(request.headers)
          if (incomingOperationId) headers['x-icode-operation-id'] = incomingOperationId
            if (remoteTarget.endpointId) {
              const isUpload = pathname.endsWith('/content-upload')
              const forwardHeaders: Record<string, string> = { ...headers }
              if (isUpload) {
                const uploadRef = headerValue(request.headers[contentUploadReferenceHeader])
                const uploadLen = headerValue(request.headers['content-length'])
                if (!uploadRef || !uploadLen) throw new ContentStreamError('invalid-reference', 400)
                forwardHeaders[contentUploadReferenceHeader] = uploadRef
                forwardHeaders['content-length'] = uploadLen
                forwardHeaders['content-type'] = 'application/octet-stream'
              }
              const remoteUpstream = await remoteManager.forwardHttp(remoteTarget.endpointId, {
                method: 'POST',
                path: pathname,
                headers: forwardHeaders,
                body: isUpload ? request : JSON.stringify({ reference }),
                signal,
              })
              if (remoteUpstream.status !== 200) {
                remoteUpstream.body.on('error', () => { })
                remoteUpstream.body.resume()
                throw new ContentStreamError(
                  remoteUpstream.status === 404 ? 'content-missing' : remoteUpstream.status === 403 ? 'permission-denied' : 'content-unavailable',
                  remoteUpstream.status,
                )
              }
              const outHeaders: Record<string, string> = {}
              for (const name of contentResponseHeaderNames) {
                const val = headerValue(remoteUpstream.headers[name])
                if (val !== undefined) outHeaders[name] = val
              }
              response.writeHead(200, outHeaders)
              await pipeline(remoteUpstream.body, response, { signal })
              return
            }
            if (pathname.endsWith('/content-upload')) return forwardContentUpload(request, response, new URL(pathname, coreUrl), headers, signal)
            const upstream = await fetch(new URL(pathname, coreUrl), { method: 'POST', headers, body: JSON.stringify({ reference }), signal, redirect: 'error' })
            await forwardContentResponse(upstream, response, signal)
          })
        }, pathname.endsWith('/content-upload'))
      }
      const bundleAsset = /^\/api\/bundles\/[a-z0-9-]+\/ui\.js$/.test(pathname)
      const isEndpointRoutedBundle = pathname.startsWith('/api/bundles/') && !bundleAsset
      if (remoteTarget.invalid) return sendJsonResponse(response, 400, { error: 'invalid remote endpoint id' })
      if (remoteTarget.endpointId && !isEndpointRoutedBundle && !bundleAsset) {
        return sendJsonResponse(response, 403, { error: 'local client route cannot target a remote endpoint' })
      }
      if (isEndpointRoutedBundle && remoteTarget.endpointId && !remoteManager.isConnected(remoteTarget.endpointId)) {
        return sendJsonResponse(response, 503, { error: 'remote endpoint is not connected' })
      }
      const targetRemoteEndpointId = isEndpointRoutedBundle ? remoteTarget.endpointId : undefined
      let forwardedWrite = false
      let upload: Awaited<ReturnType<typeof stageUpload>> | undefined
      let upstreamDeadline: ReturnType<typeof deadline> | undefined
      const rejectUpload = (status: number, error: string) => {
        response.setHeader('connection', 'close')
        request.resume()
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error }))
      }
      let uploadCommand: string | undefined
      try {
        let body: string | undefined
        let uploadKey: string | undefined
        let chunkKey: string | undefined
        let chunkWrite = false
        if (bundleUploadChunk) {
          try {
            chunkKey = checkedBundleUploadKey(request.headers[bundleUploadKeyHeader])
            if (request.method === 'POST') {
              if (request.headers['content-type'] !== 'application/octet-stream') return rejectUpload(415, 'bundle upload chunk requires application/octet-stream')
              checkedBundleUploadCommand(request.headers[bundleUploadCommandHeader])
              checkedBundleUploadOffset(request.headers[bundleUploadOffsetHeader])
            }
          } catch (cause) { return rejectUpload(400, cause instanceof Error ? cause.message : String(cause)) }
          chunkWrite = request.method === 'POST'
        } else if (bundleUpload) {
          if (request.headers[bundleUploadKeyHeader] !== undefined) {
            try { uploadKey = checkedBundleUploadKey(request.headers[bundleUploadKeyHeader]) }
            catch (cause) { return rejectUpload(400, cause instanceof Error ? cause.message : String(cause)) }
            if (request.headers['content-length'] !== '0') return rejectUpload(400, 'bundle upload with an upload key requires content-length 0')
          }
          if (uploadKey === undefined && request.headers['content-type'] !== 'application/octet-stream') return rejectUpload(415, 'bundle upload requires application/octet-stream')
          try {
            checkedBusinessCallTimeout(request)
            checkedBundleUploadCommand(request.headers[bundleUploadCommandHeader])
          } catch (cause) { return rejectUpload(400, cause instanceof Error ? cause.message : String(cause)) }
          uploadCommand = request.headers[bundleUploadCommandHeader] as string
          if (uploadKey === undefined) upload = await stageUpload(request, abort.signal, { limit: bundleUploadLimit, kind: 'bundle upload' })
        } else if (pathname === '/api/plugin-market/publish') {
          upload = await stageUpload(request, abort.signal)
        } else if (coreCall || extensionPost) body = JSON.stringify(await jsonBody(request, pathname === '/api/observability/entry-facts' ? 512 : businessCallLimit))
        const contentResponse = /^\/api\/extensions\/[a-z0-9-]+\/content\//.test(pathname) || /^\/api\/bundles\/[a-z0-9-]+\/ui\.js$/.test(pathname)
        const pluginMutation = /^\/api\/plugin-market\/[a-z0-9][a-z0-9-]*\/(enable|disable|uninstall|rollback)$/.test(pathname)
          || /^\/api\/local-plugins\/[a-z0-9][a-z0-9-]*\/(enable|disable|uninstall|rollback|reload)$/.test(pathname)
          || ['/api/plugin-market/install', '/api/plugin-market/subscribe', '/api/plugin-market/unsubscribe', '/api/plugin-market/register', '/api/plugin-market/withdraw'].includes(pathname)
        let callDeadline = callDeadlineMs
        let callTimeoutHeader: string | undefined
        if (coreCall) {
          try { callTimeoutHeader = checkedBusinessCallTimeout(request) }
          catch {
            response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            return response.end(JSON.stringify({ error: 'invalid business call timeout' }))
          }
          if (callTimeoutHeader !== undefined) callDeadline = Number(callTimeoutHeader) + 5_000
        }
        upstreamDeadline = upload || uploadKey !== undefined || chunkWrite ? undefined : deadline(pluginMutation ? pluginDeadlineMs : coreCall || contentResponse ? callDeadline : requestDeadlineMs)
        return await inSpan(telemetry.tracer, 'ui.core_proxy', { 'http.request.method': request.method ?? 'GET', 'url.path': pathname }, async span => {
          const headers: Record<string, string> = { accept: request.headers.accept ?? 'application/json', authorization: `Bearer ${credential}` }
          const identity = request.headers[clientRequestIdentityHeader]
          if (identity !== undefined) {
            if (typeof identity !== 'string' || identity.length > 1024) throw new Error('invalid account request identity header')
            headers[clientRequestIdentityHeader] = identity
          }
          const browser = access.authenticated(request)
          if (browser) Object.assign(headers, browserContextHeaders(browser))
          if (request.headers[clientBrowserLocationHeader] === 'remote') headers[clientBrowserLocationHeader] = 'remote'
          if (upload) { headers['content-type'] = 'application/octet-stream'; headers['content-length'] = String(upload.size) }
          else if (body) headers['content-type'] = 'application/json'
          else if (uploadKey !== undefined) headers['content-length'] = '0'
          if (bundleUploadChunk && request.method === 'POST') {
            headers['content-type'] = 'application/octet-stream'
            const length = request.headers['content-length']
            if (typeof length === 'string') headers['content-length'] = length
            headers[bundleUploadCommandHeader] = request.headers[bundleUploadCommandHeader] as string
            headers[bundleUploadOffsetHeader] = request.headers[bundleUploadOffsetHeader] as string
          }
          const forwardedKey = uploadKey ?? chunkKey
          if (forwardedKey !== undefined) headers[bundleUploadKeyHeader] = forwardedKey
          if (uploadCommand !== undefined) headers[bundleUploadCommandHeader] = uploadCommand
          if (coreCall && request.headers['x-icode-cancel-on-disconnect'] === '1') headers['x-icode-cancel-on-disconnect'] = '1'
          if (callTimeoutHeader !== undefined) headers['x-icode-business-call-timeout-ms'] = callTimeoutHeader
          traceHeaders(headers)
          const incomingOperationId = extractOperationIdHeader(request.headers)
          if (incomingOperationId) headers['x-icode-operation-id'] = incomingOperationId
          forwardedWrite = Boolean(upload || chunkWrite || body)
          const signal = upstreamDeadline?.signal ?? abort.signal
          if (targetRemoteEndpointId) {
            span.setAttribute('endpoint.id', targetRemoteEndpointId)
            const remoteUpstream = await remoteManager.forwardHttp(targetRemoteEndpointId, {
              method: request.method ?? 'GET',
              path: stripEnvQuery(requestUrl),
              headers,
              body: upload ? upload.body : chunkWrite ? request : body,
              signal,
            })
            if (remoteUpstream.status >= 400) {
              span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${remoteUpstream.status}` })
            }
            const responseHeaders: Record<string, string> = {
              'content-type': headerValue(remoteUpstream.headers['content-type']) ?? 'application/json',
              'cache-control': headerValue(remoteUpstream.headers['cache-control']) ?? 'no-store',
            }
            const remoteContentEncoding = headerValue(remoteUpstream.headers['content-encoding'])
            if (remoteContentEncoding) responseHeaders['content-encoding'] = remoteContentEncoding
            const remoteLengthHeader = remoteContentEncoding ? undefined : headerValue(remoteUpstream.headers['content-length'])
            const remoteKnownLength = remoteLengthHeader !== undefined && /^\d+$/.test(remoteLengthHeader) ? Number(remoteLengthHeader) : undefined
            await sendCompressedStream(request, response, remoteUpstream.status, responseHeaders, remoteUpstream.body, signal, {
              upstreamEncoded: Boolean(remoteContentEncoding),
              knownLength: remoteKnownLength,
              onFailure(error) {
                telemetry.observe.event('gateway.response.failed', { 'http.response.status_code': remoteUpstream.status, outcome: forwardedWrite ? 'unknown' : 'incomplete' }, error)
              },
            })
            return
          }
          const upstream = await fetch(new URL(request.url!, coreUrl), { method: request.method, headers,
            body: upload ? Readable.toWeb(upload.body, { strategy: {
              highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength,
            } }) as unknown as BodyInit : chunkWrite ? request as unknown as BodyInit : body, ...(upload || chunkWrite ? { duplex: 'half' } : {}),
            signal, redirect: 'error' })
          if (!upstream.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: `${upstream.status} ${upstream.statusText}` })
          const responseHeaders: Record<string, string> = {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
            'cache-control': upstream.headers.get('cache-control') ?? 'no-store',
          }
          if (pathname.includes('/content/')) {
            responseHeaders['content-security-policy'] = upstream.headers.get('content-security-policy') ?? "default-src 'none'"
            responseHeaders['x-content-type-options'] = 'nosniff'
          }
          const bundleDigest = requestUrl.searchParams.get('d')
          const bundleCacheKey = bundleAsset
            && bundleDigest
            && /\bimmutable\b/i.test(responseHeaders['cache-control'] ?? '')
            ? `bundle:${pathname}:${bundleDigest}`
            : undefined
          await sendUpstream(request, upstream, response, responseHeaders, signal, {
            written: forwardedWrite,
            cacheKey: bundleCacheKey,
          })
          const identityChangedReason = upstream.headers.get('x-icode-identity-changed')
          if (upstream.ok && (identityChangedReason === 'login' || identityChangedReason === 'logout' || identityChangedReason === 'switch')) {
            void remoteManager.broadcastIdentityChanged({ reason: identityChangedReason })
          }
          return
        })
      } catch (cause) {
        if (response.destroyed || response.headersSent) { response.destroy(); return }
        if (abort.signal.aborted) return
        if (cause instanceof RemoteEndpointManagerError) {
          return sendJsonResponse(response, cause.status, { error: cause.message, code: cause.code })
        }
        if (upstreamDeadline?.expired()) {
          response.writeHead(504, { 'content-type': 'application/json; charset=utf-8' })
          return response.end(JSON.stringify(forwardedWrite
            ? { error: '请求结果尚未确认，请查询当前状态后再决定是否重试。', outcome: 'unknown' }
            : { error: 'upstream timeout' }))
        }
        if (upload === undefined && (pathname === '/api/plugin-market/publish' || bundleUpload || bundleUploadChunk)) { response.setHeader('connection', 'close'); request.resume() }
        response.writeHead(cause instanceof Error && cause.message.includes('exceeds page upload limit') ? 413 : 502, { 'content-type': 'application/json; charset=utf-8' })
        return response.end(JSON.stringify({ error: forwardedWrite ? '请求结果尚未确认，请查询当前状态后再决定是否重试。' : cause instanceof Error ? cause.message : String(cause),
          ...(forwardedWrite ? { outcome: 'unknown' } : {}) }))
      } finally {
        upstreamDeadline?.dispose()
        if (upload) try { await upload.dispose() }
        catch (error) {
          telemetry.observe.event('gateway.upload.cleanup.failed', { 'url.path': pathname }, error)
          if (!response.writableFinished) response.destroy()
        }
      }
    }
    response.writeHead(404).end()
  }
  let activeRequests = 0
  const requestsFinished = new Set<() => void>()
  const waitForRequests = () => activeRequests === 0 ? Promise.resolve() : new Promise<void>(resolve => { requestsFinished.add(resolve) })
  const server = createServer((request, response) => {
    activeRequests++
    const finished = () => { if (--activeRequests === 0) { for (const resolve of requestsFinished) resolve(); requestsFinished.clear() } }
    let path: string
    try { path = requestPath(request.url) } catch (error) { finished(); return failRequest(response, error) }
    const work = (async () => {
      try {
        if (!path.startsWith('/api/supervision') && !path.startsWith('/api/otlp/v1/')) {
          if (path === '/api/bundles/events' || path === '/api/daemon/events') {
            return await context.with(incomingContext(request.headers), () => handleRequest(request, response))
          }
          return await observeHttp(telemetry.observe, { name: 'gateway.http.request', method: request.method ?? 'GET', path,
            parent: incomingContext(request.headers), response, errorStatus: () => 500,
            cancelled: () => response.destroyed && !response.writableFinished,
            quietWhenUntracedOk: (request.method ?? 'GET') === 'GET' && (path === '/health' || path === '/api/daemon-state' || path === '/api/remote-endpoints/attached-summaries'),
          }, () => handleRequest(request, response))
        }
        if (path.startsWith('/api/otlp/v1/')) return await handleRequest(request, response)
        return await inSpan(telemetry.tracer, 'gateway.supervision', { 'http.request.method': request.method ?? 'GET', 'url.path': path }, async span => {
          await handleRequest(request, response)
          span.setAttribute('http.response.status_code', response.statusCode)
          if (response.statusCode >= 400) span.setStatus({ code: SpanStatusCode.ERROR, message: `supervision request rejected (${response.statusCode})` })
        }, incomingContext(request.headers))
      } finally { activation.leave(response); finished() }
    })()
    void work.catch(error => {
      telemetry.observe.event('gateway.request.failed', { 'url.path': path }, error)
      failRequest(response, error)
    })
  })
  const clientEvents = clientEventHub(server, {
    allowed: request => !retiring && access.sourceAllowed(request, true),
    connect(source, signal, endpointId) {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Gateway event listener is not available')
      const path = source === 'core'
        ? `/api/bundles/events${endpointId ? `?${REMOTE_ENDPOINT_QUERY_PARAM}=${encodeURIComponent(endpointId)}` : ''}`
        : '/api/daemon/events'
      return fetch(`http://127.0.0.1:${address.port}${path}`, { headers: { accept: 'text/event-stream' }, signal, redirect: 'error' })
    },
    failed(source, cause) { telemetry.observe.event('gateway.client_events.upstream.failed', { source }, cause) },
    activity(outcome, subscribers, reason) { telemetry.observe.event('gateway.client_events.subscription', { outcome, subscribers, ...(reason ? { reason } : {}) }) },
  })
  const relay = terminalRelay(server, async request => {
    const reqUrl = new URL(request.url ?? '/', 'http://localhost')
    const targetRemote = resolveRemoteTarget(request, reqUrl)
    if (targetRemote.invalid || targetRemote.endpointId) {
      throw new Error('remote terminal WebSocket relay is not supported; use desktop SSH terminal launch')
    }
    const route = terminalRoute(request.url), browser = access.authenticated(request), credential = process.env.ICODE_LOCAL_CREDENTIAL
    if (!route || !browser || !credential) throw new Error('unauthorized terminal')
    const target = new URL(request.url!, coreUrl); target.protocol = 'ws:'
    return { target: target.href, transport: route.transport, headers: { authorization: `Bearer ${credential}`, ...browserContextHeaders(browser) }, canUse: () => !!access.authenticated(request), close() {} }
  }, request => !clientEvents.matches(request))
  const closeServer = server.close.bind(server)
  server.close = callback => {
    activation.close()
    contentRequests.close()
    clientEvents.close()
    relay.close()
    if (ownsRemoteManager) void remoteManager.close()
    return closeServer(callback)
  }
  server.on('icode-drain', () => { activation.close(); contentRequests.close(); retiring = true; clientEvents.close(); for (const response of eventStreams) response.end() })
  let traceClosing: Promise<void> | undefined
  const closeTrace = () => traceClosing ??= waitForRequests().then(() => telemetry.shutdown())
  server.once('close', () => { access.close(); void closeTrace() })
  return Object.assign(server, { closeTrace, waitForRequests, remoteManager }).listen(port, '127.0.0.1', () => {
    const address = server.address()
    if (address && typeof address !== 'string') options.onListen?.(`http://127.0.0.1:${address.port}`)
  })
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const context = new Context()
  const logs = installLogger(context, clientPaths().logDir, 'client-web-gateway', { secrets: [process.env.ICODE_LOCAL_CREDENTIAL ?? ''] })
  const share = process.platform === 'linux' && resourcePaths.installRoot ? new LanShare(resourcePaths.dataDir, Number(process.env.ICODE_UI_PORT ?? ports.ui)) : undefined
  const server = startUiServer(undefined, undefined, { onUpgradeExit: () => { process.emit('SIGTERM') }, onListen: url => context.logger.info('client-web-gateway.listening', { url }), logging: logs.state, share })
  await share?.initialize()
  const stop = async () => {
    server.emit('icode-drain')
    try { await share?.close() } catch (cause) { console.error('[client-web-gateway] LAN share shutdown failed:', cause); process.exit(1) }
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await server.waitForRequests()
    await server.closeTrace()
    await context.fiber.dispose()
    await logs.close()
  }
  installShutdownHandlers(() => stop().then(() => process.exit(0), cause => {
    console.error('[client-web-gateway] shutdown failed:', cause)
    process.exit(1)
  }))
}
