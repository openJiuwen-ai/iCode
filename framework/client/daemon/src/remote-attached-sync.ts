// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { AttachedEndpointSummary } from '../../../../operations/devices/contracts/device.js'
import type { DevicePlatform } from '../../../../operations/devices/contracts/device-platform.js'
import { isValidRemoteEndpointId } from '../../../shared/remote-tunnel/contracts/tunnel.js'
import { readLogResponseBytes, sanitizeRemoteLogs, type CollectedLogArchive } from '../../integrations/control/src/client-log-collection.js'

const VALID_PLATFORMS = new Set<DevicePlatform>([
  'aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd',
])
const VALID_HEALTH = new Set<AttachedEndpointSummary['health']>(['healthy', 'pending', 'critical', 'offline'])
const ATTACHED_ENDPOINT_KEYS = new Set([
  'endpointId', 'name', 'hostname', 'platform', 'runtimeMode', 'clientUpdateOwner',
  'hostNodeId', 'remoteInstanceId', 'version', 'health', 'connected', 'lastSeenAt',
])
const MAX_ATTACHED_ENDPOINTS = 64
const MAX_REMOTE_LOG_ARCHIVE_BYTES = 20 * 1024 * 1024
const SHA256_HEX = /^[a-f0-9]{64}$/

export interface RemoteAttachedSyncLogger {
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
  error?(message: string, ...args: unknown[]): void
}

export interface RemoteAttachedSyncOptions {
  gatewayUrl?: string
  gatewayPort?: number
  credential: string
  hostNodeId?: string | (() => string | undefined)
  fetchImpl?: typeof fetch
  timeoutMs?: number
  syncTimeoutMs?: number
  recordEvent?: (name: string, attributes?: Record<string, string | number | boolean>, error?: unknown) => void
  logger?: RemoteAttachedSyncLogger
}

export interface RemoteAttachedSyncResult {
  version: string
  attempted: string[]
  synced: string[]
  skipped: Array<{ endpointId: string; reason: 'disconnected' | 'already-aligned' }>
  failed: Array<{ endpointId: string; error: string }>
}

export interface RemoteAttachedSync {
  collectAttachedEndpoints(hostNodeId?: string, signal?: AbortSignal): Promise<AttachedEndpointSummary[]>
  triggerVersionSyncAfterUpgrade(newVersion: string, signal?: AbortSignal): Promise<RemoteAttachedSyncResult>
  collectRemoteLogs(endpointId: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<CollectedLogArchive>
}

function isConnectionRefusedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown }
  if (candidate.code === 'ECONNREFUSED') return true
  if (Array.isArray(candidate.errors) && candidate.errors.length > 0 && candidate.errors.every(isConnectionRefusedError)) {
    return true
  }
  if (candidate.cause !== undefined) return isConnectionRefusedError(candidate.cause)
  return false
}

function resolveGatewayBaseUrl(options: Pick<RemoteAttachedSyncOptions, 'gatewayUrl' | 'gatewayPort'>): string | undefined {
  if (options.gatewayUrl) return options.gatewayUrl.replace(/\/$/, '')
  if (typeof options.gatewayPort === 'number' && Number.isSafeInteger(options.gatewayPort) && options.gatewayPort > 0) {
    return `http://127.0.0.1:${options.gatewayPort}`
  }
  return undefined
}

function resolveHostNodeId(configured: RemoteAttachedSyncOptions['hostNodeId'], override?: string): string | undefined {
  if (override !== undefined) return override
  return typeof configured === 'function' ? configured() : configured
}

export function parseAttachedEndpointSummaries(payload: unknown, hostNodeId?: string): AttachedEndpointSummary[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && !Array.isArray(payload)
      && Array.isArray((payload as { attachedEndpoints?: unknown }).attachedEndpoints)
      ? (payload as { attachedEndpoints: unknown[] }).attachedEndpoints
      : undefined
  if (!list || list.length > MAX_ATTACHED_ENDPOINTS) {
    throw new Error('invalid attached endpoints summary response')
  }
  const seen = new Set<string>()
  return list.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('invalid attached endpoint summary entry')
    }
    const entry = raw as Record<string, unknown>
    if (Object.keys(entry).some(key => !ATTACHED_ENDPOINT_KEYS.has(key))) {
      throw new Error('unknown attached endpoint summary field')
    }
    if (!isValidRemoteEndpointId(entry.endpointId)) {
      throw new Error('invalid attached endpoint id')
    }
    if (seen.has(entry.endpointId)) {
      throw new Error(`duplicate attached endpoint id: ${entry.endpointId}`)
    }
    seen.add(entry.endpointId)
    if (typeof entry.name !== 'string' || !entry.name || entry.name.length > 128) {
      throw new Error('invalid attached endpoint name')
    }
    if (typeof entry.hostname !== 'string' || !entry.hostname || entry.hostname.length > 128) {
      throw new Error('invalid attached endpoint hostname')
    }
    if (typeof entry.platform !== 'string' || !VALID_PLATFORMS.has(entry.platform as DevicePlatform)) {
      throw new Error('invalid attached endpoint platform')
    }
    if (entry.runtimeMode !== 'remote-headless') {
      throw new Error('attached endpoint runtimeMode must be remote-headless')
    }
    if (entry.clientUpdateOwner !== 'host-desktop') {
      throw new Error('attached endpoint clientUpdateOwner must be host-desktop')
    }
    const resolvedHost = hostNodeId ?? (typeof entry.hostNodeId === 'string' && entry.hostNodeId ? entry.hostNodeId : undefined)
    if (!resolvedHost || (entry.hostNodeId !== undefined && typeof entry.hostNodeId !== 'string')) {
      throw new Error('invalid attached endpoint hostNodeId')
    }
    if (typeof entry.health !== 'string' || !VALID_HEALTH.has(entry.health as AttachedEndpointSummary['health'])) {
      throw new Error('invalid attached endpoint health')
    }
    if (typeof entry.connected !== 'boolean') {
      throw new Error('invalid attached endpoint connected flag')
    }
    if (typeof entry.lastSeenAt !== 'string' || !entry.lastSeenAt || entry.lastSeenAt.length > 64 || !Number.isFinite(Date.parse(entry.lastSeenAt))) {
      throw new Error('invalid attached endpoint lastSeenAt')
    }
    if (entry.remoteInstanceId !== undefined && (typeof entry.remoteInstanceId !== 'string' || !entry.remoteInstanceId || entry.remoteInstanceId.length > 128)) {
      throw new Error('invalid attached endpoint remoteInstanceId')
    }
    if (entry.version !== undefined && (typeof entry.version !== 'string' || !entry.version || entry.version.length > 128)) {
      throw new Error('invalid attached endpoint version')
    }
    return {
      endpointId: entry.endpointId,
      name: entry.name,
      hostname: entry.hostname,
      platform: entry.platform as DevicePlatform,
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: resolvedHost,
      ...(entry.remoteInstanceId !== undefined ? { remoteInstanceId: entry.remoteInstanceId } : {}),
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      health: entry.health as AttachedEndpointSummary['health'],
      connected: entry.connected,
      lastSeenAt: entry.lastSeenAt,
    }
  })
}

export function createRemoteAttachedSync(options: RemoteAttachedSyncOptions): RemoteAttachedSync {
  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 5_000
  const syncTimeoutMs = options.syncTimeoutMs ?? 300_000

  const combineSignal = (signal: AbortSignal | undefined, budgetMs: number): AbortSignal => (
    signal ? AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]) : AbortSignal.timeout(budgetMs)
  )

  const collectAttachedEndpoints = async (hostNodeId?: string, signal?: AbortSignal): Promise<AttachedEndpointSummary[]> => {
    const baseUrl = resolveGatewayBaseUrl(options)
    if (!baseUrl) return []
    const url = `${baseUrl}/api/remote-endpoints/attached-summaries`
    let response: Response
    try {
      response = await fetchFn(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${options.credential}`,
          accept: 'application/json',
        },
        signal: combineSignal(signal, timeoutMs),
      })
    } catch (error) {
      if (isConnectionRefusedError(error)) return []
      options.logger?.error?.('remote.attached-summaries.fetch-failed', error)
      options.recordEvent?.('remote.attached-endpoints.collect.failed', { reason: 'network-error' }, error)
      throw error
    }
    if (response.status === 404) return []
    if (!response.ok) {
      const error = new Error(`gateway attached summaries request failed (${response.status})`)
      options.logger?.error?.('remote.attached-summaries.http-error', { status: response.status }, error)
      options.recordEvent?.('remote.attached-endpoints.collect.failed', { reason: 'http-error', status: response.status }, error)
      throw error
    }
    try {
      const payload = await response.json()
      return parseAttachedEndpointSummaries(payload, resolveHostNodeId(options.hostNodeId, hostNodeId))
    } catch (error) {
      options.logger?.error?.('remote.attached-summaries.invalid-payload', error)
      options.recordEvent?.('remote.attached-endpoints.collect.failed', { reason: 'invalid-payload' }, error)
      throw error
    }
  }

  const triggerVersionSyncAfterUpgrade = async (newVersion: string, signal?: AbortSignal): Promise<RemoteAttachedSyncResult> => {
    const result: RemoteAttachedSyncResult = {
      version: newVersion,
      attempted: [],
      synced: [],
      skipped: [],
      failed: [],
    }
    const baseUrl = resolveGatewayBaseUrl(options)
    if (!baseUrl || !newVersion || newVersion === 'unknown') return result

    const collectForSync = async (): Promise<AttachedEndpointSummary[]> => {
      const url = `${baseUrl}/api/remote-endpoints/attached-summaries`
      const response = await fetchFn(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${options.credential}`,
          accept: 'application/json',
        },
        signal: combineSignal(signal, timeoutMs),
      })
      if (response.status === 404) return []
      if (!response.ok) {
        throw new Error(`gateway attached summaries request failed (${response.status})`)
      }
      return parseAttachedEndpointSummaries(await response.json(), resolveHostNodeId(options.hostNodeId))
    }

    let endpoints: AttachedEndpointSummary[]
    try {
      endpoints = await collectForSync()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.failed.push({ endpointId: '*', error: message })
      options.logger?.error?.('remote.upgrade-sync.collect-failed', { version: newVersion }, error)
      options.recordEvent?.('remote.upgrade-sync.collect-failed', { version: newVersion }, error)
      return result
    }

    for (const endpoint of endpoints) {
      if (signal?.aborted) break
      if (!endpoint.connected) {
        result.skipped.push({ endpointId: endpoint.endpointId, reason: 'disconnected' })
        continue
      }
      if (endpoint.version === newVersion) {
        result.skipped.push({ endpointId: endpoint.endpointId, reason: 'already-aligned' })
        continue
      }
      result.attempted.push(endpoint.endpointId)
      const fromVersion = endpoint.version ?? 'unknown'
      options.recordEvent?.('remote.upgrade-sync.started', {
        endpointId: endpoint.endpointId,
        fromVersion,
        toVersion: newVersion,
      })
      const syncUrl = `${baseUrl}/api/remote-endpoints/${encodeURIComponent(endpoint.endpointId)}/sync-version`
      try {
        const response = await fetchFn(syncUrl, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${options.credential}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ targetVersion: newVersion }),
          signal: combineSignal(signal, syncTimeoutMs),
        })
        const responseText = await response.text()
        if (!response.ok) {
          throw new Error(`sync-version rejected (${response.status}): ${responseText.slice(0, 512)}`)
        }
        result.synced.push(endpoint.endpointId)
        options.recordEvent?.('remote.upgrade-sync.completed', {
          endpointId: endpoint.endpointId,
          fromVersion,
          toVersion: newVersion,
          status: response.status,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        result.failed.push({ endpointId: endpoint.endpointId, error: message })
        options.logger?.error?.('remote.upgrade-sync.failed', {
          endpointId: endpoint.endpointId,
          fromVersion,
          toVersion: newVersion,
        }, error)
        options.recordEvent?.('remote.upgrade-sync.failed', {
          endpointId: endpoint.endpointId,
          fromVersion,
          toVersion: newVersion,
        }, error)
      }
    }

    if (endpoints.length > 0) {
      options.recordEvent?.('remote.upgrade-sync.finished', {
        version: newVersion,
        total: endpoints.length,
        attempted: result.attempted.length,
        synced: result.synced.length,
        skipped: result.skipped.length,
        failed: result.failed.length,
      })
    }
    return result
  }

  const collectRemoteLogs = async (
    endpointId: string,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<CollectedLogArchive> => {
    if (!isValidRemoteEndpointId(endpointId)) {
      throw new Error(`invalid remote endpoint id: ${String(endpointId)}`)
    }
    const baseUrl = resolveGatewayBaseUrl(options)
    if (!baseUrl) {
      throw new Error('local gateway is not configured for remote log collection')
    }
    const url = `${baseUrl}/api/remote-endpoints/${encodeURIComponent(endpointId)}/collect-logs`
    let response: Response
    try {
      response = await fetchFn(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...(extraHeaders ?? {}),
          authorization: `Bearer ${options.credential}`,
          accept: 'application/gzip',
        },
        signal: combineSignal(signal, 30_000),
      })
    } catch (error) {
      if (isConnectionRefusedError(error)) {
        throw new Error('local gateway is unreachable for remote log collection')
      }
      throw error
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`remote log collection failed (${response.status})`)
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase()
    if (mediaType !== 'application/gzip') {
      await response.body?.cancel()
      throw new Error(`remote log collection returned unexpected content-type: ${mediaType || 'missing'}`)
    }
    const expectedSha256 = response.headers.get('x-icode-log-sha256')
    if (!expectedSha256 || !SHA256_HEX.test(expectedSha256)) {
      await response.body?.cancel()
      throw new Error('remote log archive header x-icode-log-sha256 is missing or invalid')
    }
    const rawUncompressed = response.headers.get('x-icode-log-uncompressed-bytes')
    const uncompressedBytes = rawUncompressed !== null && /^\d+$/.test(rawUncompressed) ? Number(rawUncompressed) : NaN
    if (!Number.isSafeInteger(uncompressedBytes) || uncompressedBytes < 0) {
      await response.body?.cancel()
      throw new Error('remote log archive header x-icode-log-uncompressed-bytes is missing or invalid')
    }
    const rawTruncated = response.headers.get('x-icode-log-truncated')
    if (rawTruncated !== '0' && rawTruncated !== '1' && rawTruncated !== 'true' && rawTruncated !== 'false') {
      await response.body?.cancel()
      throw new Error('remote log archive header x-icode-log-truncated is missing or invalid')
    }
    const truncated = rawTruncated === '1' || rawTruncated === 'true'
    const rawContentLength = response.headers.get('content-length')
    if (rawContentLength !== null) {
      const declaredBytes = /^\d+$/.test(rawContentLength) ? Number(rawContentLength) : NaN
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0 || declaredBytes > MAX_REMOTE_LOG_ARCHIVE_BYTES) {
        await response.body?.cancel()
        throw new Error(`remote log archive exceeds maximum size (${MAX_REMOTE_LOG_ARCHIVE_BYTES} bytes)`)
      }
    }
    const gzipped = await readLogResponseBytes(response, MAX_REMOTE_LOG_ARCHIVE_BYTES, 'remote log archive')
    const actualSha256 = createHash('sha256').update(gzipped).digest('hex')
    if (expectedSha256 !== actualSha256) {
      throw new Error(`remote log archive sha256 mismatch: expected ${expectedSha256}, got ${actualSha256}`)
    }
    const rawSources = response.headers.get('x-icode-log-sources') ?? ''
    const sources = rawSources ? rawSources.split(',').map(item => item.trim()).filter(Boolean) : []
    return sanitizeRemoteLogs({
      gzipped,
      sizeBytes: gzipped.length,
      uncompressedBytes,
      sha256: actualSha256,
      truncated,
      sources,
    }, [options.credential], signal)
  }

  return {
    collectAttachedEndpoints,
    triggerVersionSyncAfterUpgrade,
    collectRemoteLogs,
  }
}
