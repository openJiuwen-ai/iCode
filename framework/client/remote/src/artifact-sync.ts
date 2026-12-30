// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import {
  isSupportedRemoteTargetPlatform,
  type RemoteRuntimeArtifactEntry,
  type RemoteRuntimeManifestResponse,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'
import type { StreamMux } from '../../../shared/remote-tunnel/src/mux.js'
import { ClientDownloadInterruptedError } from '../../updates/contracts/client-updates.js'
import { ArtifactIntegrityError, downloadArtifactFile } from '../../updates/src/resumable-download.js'
import { UnsupportedRemotePlatformError } from './bootstrap.js'

const SHA256_PATTERN = /^[a-f0-9]{64}$/i
const MAX_RECEIPT_BYTES = 64 * 1024
const DEFAULT_ARTIFACT_DOWNLOAD_ATTEMPTS = 3
const DEFAULT_ARTIFACT_DOWNLOAD_RETRY_DELAY_MS = 500

export class ArtifactSyncError extends Error {
  readonly code: string
  readonly status?: number

  constructor(message: string, code = 'ARTIFACT_SYNC_ERROR', options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ArtifactSyncError'
    this.code = code
    this.status = options.status
  }
}

export interface FetchRemoteRuntimeManifestOptions {
  controlBaseUrl: string
  nodeCredential: string
  targetPlatform: string
  productVersion?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface ArtifactPushReceipt {
  ok: true
  sha256: string
  bytesReceived: number
}

export interface PushArtifactOptions {
  signal?: AbortSignal
  onProgress?: (sentBytes: number, totalBytes: number) => void
}

export interface SyncRemoteArtifactsOptions {
  dataDir: string
  mux: StreamMux
  remoteCachedSha256s: ReadonlySet<string>
  manifest?: RemoteRuntimeManifestResponse
  manifestRequest?: FetchRemoteRuntimeManifestOptions
  signal?: AbortSignal
  downloadFile?: typeof downloadArtifactFile
  onArtifactProgress?: (entry: RemoteRuntimeArtifactEntry, sentBytes: number, totalBytes: number) => void
}

export interface ArtifactSyncResult {
  productVersion: string
  targetPlatform: string
  totalArtifacts: number
  cachedCount: number
  pushedArtifacts: RemoteRuntimeArtifactEntry[]
}

function validateArtifactEntry(value: unknown, label: string): RemoteRuntimeArtifactEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): must be an object`, 'INVALID_MANIFEST')
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.componentId !== 'string' || !raw.componentId.trim()) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): missing componentId`, 'INVALID_MANIFEST')
  }
  if (typeof raw.version !== 'string' || !raw.version.trim()) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): missing version`, 'INVALID_MANIFEST')
  }
  if (typeof raw.sha256 !== 'string' || !SHA256_PATTERN.test(raw.sha256)) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): invalid sha256`, 'INVALID_MANIFEST')
  }
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 1) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): invalid size`, 'INVALID_MANIFEST')
  }
  if (typeof raw.artifactUrl !== 'string' || !raw.artifactUrl.trim()) {
    throw new ArtifactSyncError(`invalid manifest entry (${label}): missing artifactUrl`, 'INVALID_MANIFEST')
  }

  return {
    componentId: raw.componentId.trim(),
    version: raw.version.trim(),
    sha256: raw.sha256.toLowerCase(),
    size: raw.size,
    artifactUrl: raw.artifactUrl.trim(),
    ...(typeof raw.metadataSha256 === 'string' ? { metadataSha256: raw.metadataSha256 } : {}),
    ...(typeof raw.signature === 'string' ? { signature: raw.signature } : {}),
  }
}

export function validateRemoteRuntimeManifest(value: unknown): RemoteRuntimeManifestResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ArtifactSyncError('invalid remote runtime manifest: root must be an object', 'INVALID_MANIFEST')
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.productVersion !== 'string' || !raw.productVersion.trim()) {
    throw new ArtifactSyncError('invalid remote runtime manifest: missing productVersion', 'INVALID_MANIFEST')
  }
  if (typeof raw.targetPlatform !== 'string' || !isSupportedRemoteTargetPlatform(raw.targetPlatform)) {
    throw new UnsupportedRemotePlatformError('remote', String(raw.targetPlatform ?? ''))
  }
  if (!Array.isArray(raw.releases)) {
    throw new ArtifactSyncError('invalid remote runtime manifest: releases must be an array', 'INVALID_MANIFEST')
  }

  const runtime = raw.runtime !== undefined ? validateArtifactEntry(raw.runtime, 'runtime') : undefined
  const releases = raw.releases.map((entry, idx) => validateArtifactEntry(entry, `releases[${idx}]`))

  return {
    productVersion: raw.productVersion.trim(),
    targetPlatform: raw.targetPlatform,
    ...(runtime ? { runtime } : {}),
    releases,
  }
}

export async function fetchRemoteRuntimeManifest(
  options: FetchRemoteRuntimeManifestOptions,
): Promise<RemoteRuntimeManifestResponse> {
  if (!isSupportedRemoteTargetPlatform(options.targetPlatform)) {
    throw new UnsupportedRemotePlatformError('remote', options.targetPlatform)
  }
  if (options.productVersion !== undefined && !options.productVersion.trim()) {
    throw new ArtifactSyncError('productVersion must not be empty', 'INVALID_REQUEST')
  }
  if (!options.nodeCredential.trim()) {
    throw new ArtifactSyncError('nodeCredential must not be empty', 'INVALID_REQUEST')
  }

  const base = options.controlBaseUrl.replace(/\/+$/, '')
  const query = new URLSearchParams({ targetPlatform: options.targetPlatform })
  if (options.productVersion) {
    query.set('productVersion', options.productVersion.trim())
  }
  const url = `${base}/api/node/remote-runtime-manifest?${query.toString()}`
  const fetchFn = options.fetchImpl ?? fetch

  const response = await fetchFn(url, {
    method: 'GET',
    redirect: 'error',
    signal: options.signal,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${options.nodeCredential}`,
    },
  })

  if (!response.ok) {
    const excerpt = (await response.text()).slice(0, 512)
    throw new ArtifactSyncError(
      `Control remote runtime manifest request failed (${response.status}): ${excerpt || response.statusText}`,
      'MANIFEST_FETCH_FAILED',
      { status: response.status },
    )
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    throw new ArtifactSyncError(
      `Control remote runtime manifest returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      'INVALID_MANIFEST',
      { cause: error },
    )
  }

  return validateRemoteRuntimeManifest(parsed)
}

export function computeArtifactDiff(
  manifest: RemoteRuntimeManifestResponse,
  remoteCachedSha256s: ReadonlySet<string>,
): RemoteRuntimeArtifactEntry[] {
  const normalizedCached = new Set<string>()
  for (const digest of remoteCachedSha256s) {
    normalizedCached.add(digest.toLowerCase())
  }

  const ordered = [
    ...(manifest.runtime ? [manifest.runtime] : []),
    ...manifest.releases,
  ]

  const missing: RemoteRuntimeArtifactEntry[] = []
  const seen = new Set<string>()
  for (const entry of ordered) {
    const digest = entry.sha256.toLowerCase()
    if (seen.has(digest) || normalizedCached.has(digest)) continue
    seen.add(digest)
    missing.push({ ...entry, sha256: digest })
  }
  return missing
}

function toReleaseManifest(entry: RemoteRuntimeArtifactEntry): ReleaseManifest {
  return {
    componentId: entry.componentId,
    version: entry.version,
    hostApi: 'component-v1',
    artifact: entry.artifactUrl,
    sha256: entry.sha256.toLowerCase(),
    size: entry.size,
    ...(entry.signature ? { signature: entry.signature } : {}),
    publisher: 'control',
  }
}

export interface EnsureLocalArtifactCacheOptions {
  signal?: AbortSignal
  downloadFile?: typeof downloadArtifactFile
  maxAttempts?: number
  retryDelayMs?: number
}

async function delayDownloadRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ArtifactSyncError('artifact download aborted', 'ABORTED', { cause: signal.reason })
  }
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ArtifactSyncError('artifact download aborted', 'ABORTED', { cause: signal?.reason }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function downloadArtifactWithResume(
  cacheRoot: string,
  manifest: ReleaseManifest,
  download: typeof downloadArtifactFile,
  options: { signal?: AbortSignal; maxAttempts: number; retryDelayMs: number },
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) {
      throw new ArtifactSyncError('artifact download aborted', 'ABORTED', { cause: options.signal.reason })
    }
    try {
      return await download(cacheRoot, manifest, options.signal)
    } catch (error) {
      const canRetry = error instanceof ClientDownloadInterruptedError
        && !options.signal?.aborted
        && attempt < options.maxAttempts
      if (!canRetry) {
        throw error
      }
      await delayDownloadRetry(options.retryDelayMs * attempt, options.signal)
    }
  }
}

export async function ensureLocalArtifactCache(
  dataDir: string,
  entries: readonly RemoteRuntimeArtifactEntry[],
  options: EnsureLocalArtifactCacheOptions = {},
): Promise<Map<string, string>> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_ARTIFACT_DOWNLOAD_ATTEMPTS
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_ARTIFACT_DOWNLOAD_RETRY_DELAY_MS
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new ArtifactSyncError('maxAttempts must be a positive integer', 'INVALID_REQUEST')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new ArtifactSyncError('retryDelayMs must be a non-negative finite number', 'INVALID_REQUEST')
  }

  const cacheRoot = join(dataDir, 'remote-artifacts')
  const download = options.downloadFile ?? downloadArtifactFile
  const resolved = new Map<string, string>()

  for (const entry of entries) {
    const digest = entry.sha256.toLowerCase()
    if (resolved.has(digest)) continue
    const localPath = await downloadArtifactWithResume(
      cacheRoot,
      toReleaseManifest(entry),
      download,
      { signal: options.signal, maxAttempts, retryDelayMs },
    )
    resolved.set(digest, localPath)
  }
  return resolved
}

async function writeChunkWithBackpressure(stream: Duplex, chunk: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ArtifactSyncError('artifact push aborted', 'ABORTED', { cause: signal.reason })
  }
  if (stream.destroyed) {
    throw new ArtifactSyncError('bulk artifact stream destroyed during upload', 'STREAM_DESTROYED')
  }
  const ok = stream.write(chunk)
  if (!ok) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup()
        resolve()
      }
      const onError = (error: Error) => {
        cleanup()
        reject(error)
      }
      const onClose = () => {
        cleanup()
        reject(new ArtifactSyncError('bulk artifact stream closed during upload', 'STREAM_CLOSED'))
      }
      const onAbort = () => {
        cleanup()
        reject(new ArtifactSyncError('artifact push aborted', 'ABORTED', { cause: signal?.reason }))
      }
      const cleanup = () => {
        stream.off('drain', onDrain)
        stream.off('error', onError)
        stream.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
      stream.once('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

async function readReceiptFromStream(stream: Duplex, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) {
    throw new ArtifactSyncError('artifact receipt wait aborted', 'ABORTED', { cause: signal.reason })
  }
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const cleanup = () => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      action()
    }
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > MAX_RECEIPT_BYTES) {
        stream.destroy()
        finish(() => reject(new ArtifactSyncError('remote artifact receipt exceeded maximum size', 'INVALID_RECEIPT')))
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => finish(() => resolve(Buffer.concat(chunks, total)))
    const onError = (error: Error) => finish(() => reject(error))
    const onClose = () => {
      if (chunks.length > 0) finish(() => resolve(Buffer.concat(chunks, total)))
      else finish(() => reject(new ArtifactSyncError('artifact stream closed before receipt', 'STREAM_CLOSED')))
    }
    const onAbort = () => {
      stream.destroy()
      finish(() => reject(new ArtifactSyncError('artifact receipt wait aborted', 'ABORTED', { cause: signal?.reason })))
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    stream.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function pushArtifactOverStream(
  stream: Duplex,
  entry: RemoteRuntimeArtifactEntry,
  localFilePath: string,
  options: PushArtifactOptions = {},
): Promise<ArtifactPushReceipt> {
  stream.on('error', () => { })
  const expectedSha = entry.sha256.toLowerCase()
  const info = await lstat(localFilePath)
  if (!info.isFile() || info.size !== entry.size) {
    stream.destroy(new ArtifactIntegrityError(`cached artifact size mismatch for ${entry.componentId}`))
    throw new ArtifactIntegrityError(
      `cached artifact size mismatch for ${entry.componentId}: expected ${entry.size}, got ${info.size}`,
    )
  }

  const receiptPromise = readReceiptFromStream(stream, options.signal)
  let earlyReceiptError: unknown = null
  const trackedReceipt = receiptPromise.catch((error: unknown) => {
    earlyReceiptError = error
    return null
  })

  const headerLine = `${JSON.stringify({
    type: 'artifact-upload',
    componentId: entry.componentId,
    version: entry.version,
    sha256: expectedSha,
    size: entry.size,
  })}\n`
  await writeChunkWithBackpressure(stream, Buffer.from(headerLine, 'utf8'), options.signal)

  const hash = createHash('sha256')
  let sentBytes = 0
  const reader = createReadStream(localFilePath, { highWaterMark: 32 * 1024 })
  try {
    for await (const chunk of reader) {
      if (options.signal?.aborted) {
        throw new ArtifactSyncError('artifact push aborted', 'ABORTED', { cause: options.signal.reason })
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      hash.update(buf)
      sentBytes += buf.length
      if (sentBytes > entry.size) {
        throw new ArtifactIntegrityError(`cached artifact grew beyond declared size for ${entry.componentId}`)
      }
      await writeChunkWithBackpressure(stream, buf, options.signal)
      options.onProgress?.(sentBytes, entry.size)
    }
  } catch (error) {
    stream.destroy(error instanceof Error ? error : new Error(String(error)))
    await trackedReceipt
    throw error
  }

  if (sentBytes !== entry.size) {
    const err = new ArtifactIntegrityError(`cached artifact truncated during upload for ${entry.componentId}`)
    stream.destroy(err)
    await trackedReceipt
    throw err
  }

  const actualSha = hash.digest('hex')
  if (actualSha !== expectedSha) {
    const err = new ArtifactIntegrityError(
      `local artifact sha256 mismatch for ${entry.componentId}: expected ${expectedSha}, got ${actualSha}`,
    )
    stream.destroy(err)
    await trackedReceipt
    throw err
  }

  stream.end()
  const rawReceipt = await trackedReceipt
  if (earlyReceiptError !== null) {
    throw earlyReceiptError
  }
  if (!rawReceipt || rawReceipt.length === 0) {
    throw new ArtifactSyncError(
      `remote artifact receiver closed without acknowledgement for ${entry.componentId}`,
      'MISSING_RECEIPT',
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawReceipt.toString('utf8'))
  } catch (error) {
    throw new ArtifactSyncError(
      `remote artifact receiver returned invalid JSON receipt: ${error instanceof Error ? error.message : String(error)}`,
      'INVALID_RECEIPT',
      { cause: error },
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ArtifactSyncError('remote artifact receipt must be a JSON object', 'INVALID_RECEIPT')
  }
  const receipt = parsed as { ok?: unknown; code?: unknown; error?: unknown; sha256?: unknown; bytesReceived?: unknown }
  if (receipt.ok !== true) {
    const code = typeof receipt.code === 'string' && receipt.code ? receipt.code : 'REMOTE_ARTIFACT_REJECTED'
    const message = typeof receipt.error === 'string' && receipt.error ? receipt.error : `remote rejected artifact ${entry.componentId}`
    throw new ArtifactSyncError(message, code)
  }

  if (typeof receipt.sha256 !== 'string' || receipt.sha256.toLowerCase() !== expectedSha) {
    throw new ArtifactIntegrityError(
      `remote artifact receipt sha256 mismatch for ${entry.componentId}: expected ${expectedSha}, got ${String(receipt.sha256)}`,
    )
  }
  if (receipt.bytesReceived !== entry.size) {
    throw new ArtifactIntegrityError(
      `remote artifact receipt size mismatch for ${entry.componentId}: expected ${entry.size}, got ${String(receipt.bytesReceived)}`,
    )
  }

  return {
    ok: true,
    sha256: expectedSha,
    bytesReceived: entry.size,
  }
}

export async function syncRemoteArtifacts(options: SyncRemoteArtifactsOptions): Promise<ArtifactSyncResult> {
  const manifest = options.manifest
    ? validateRemoteRuntimeManifest(options.manifest)
    : options.manifestRequest
      ? await fetchRemoteRuntimeManifest(options.manifestRequest)
      : (() => {
          throw new ArtifactSyncError('either manifest or manifestRequest must be provided', 'INVALID_REQUEST')
        })()

  const totalUnique = new Set<string>([
    ...(manifest.runtime ? [manifest.runtime.sha256.toLowerCase()] : []),
    ...manifest.releases.map((entry) => entry.sha256.toLowerCase()),
  ]).size

  const missing = computeArtifactDiff(manifest, options.remoteCachedSha256s)
  if (missing.length === 0) {
    return {
      productVersion: manifest.productVersion,
      targetPlatform: manifest.targetPlatform,
      totalArtifacts: totalUnique,
      cachedCount: totalUnique,
      pushedArtifacts: [],
    }
  }

  const localPaths = await ensureLocalArtifactCache(options.dataDir, missing, {
    signal: options.signal,
    downloadFile: options.downloadFile,
  })

  for (const entry of missing) {
    const localPath = localPaths.get(entry.sha256.toLowerCase())
    if (!localPath) {
      throw new ArtifactSyncError(`missing local cached file for ${entry.componentId} (${entry.sha256})`, 'LOCAL_CACHE_MISSING')
    }
    const stream = options.mux.openStream('artifact-push', 'bulk', {
      'x-component-id': entry.componentId,
      'x-artifact-sha256': entry.sha256,
    })
    await pushArtifactOverStream(stream, entry, localPath, {
      signal: options.signal,
      onProgress: options.onArtifactProgress
        ? (sent, total) => options.onArtifactProgress!(entry, sent, total)
        : undefined,
    })
  }

  return {
    productVersion: manifest.productVersion,
    targetPlatform: manifest.targetPlatform,
    totalArtifacts: totalUnique,
    cachedCount: totalUnique - missing.length,
    pushedArtifacts: missing,
  }
}
