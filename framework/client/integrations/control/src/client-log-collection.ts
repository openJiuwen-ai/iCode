// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { createLogRedactor, redactLogLine } from '../../../../../observability/telemetry/src/telemetry-record.js'
import type { ClientLogUploadTicket } from '../../../../../operations/applications/contracts/operations.js'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

const CORE_LOG_SOURCES = ['client-daemon', 'client-core', 'client-web-gateway'] as const
const RUNNER_SOURCE_PATTERN = /^runner-[a-z0-9-]+$/
const LOG_FILES = ['current.jsonl.1', 'current.jsonl'] as const

export const DEFAULT_MAX_UNCOMPRESSED_LOG_BYTES = 10 * 1024 * 1024
const MAX_LOG_TICKET_BYTES = 1_048_576
const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000

export interface CollectedLogArchive {
  gzipped: Buffer
  sizeBytes: number
  uncompressedBytes: number
  sha256: string
  truncated: boolean
  sources: string[]
}

interface SourceFileEntry {
  source: string
  filePath: string
  size: number
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT')
}

async function discoverLogSources(logDir: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted()
  let entries
  try {
    entries = await readdir(logDir, { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const runners = entries
    .map(entry => entry.name)
    .filter(name => RUNNER_SOURCE_PATTERN.test(name))
    .sort((left, right) => left.localeCompare(right))
  return [...CORE_LOG_SOURCES, ...runners]
}

async function inspectSourceFiles(logDir: string, sources: string[], signal?: AbortSignal): Promise<Map<string, SourceFileEntry[]>> {
  const filesBySource = new Map<string, SourceFileEntry[]>()
  for (const source of sources) {
    signal?.throwIfAborted()
    const sourceDir = join(logDir, source)
    let dirInfo
    try {
      dirInfo = await lstat(sourceDir)
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`refusing non-directory or symlink log source: ${source}`)
    }
    const found: SourceFileEntry[] = []
    for (const fileName of LOG_FILES) {
      signal?.throwIfAborted()
      const filePath = join(sourceDir, fileName)
      let fileInfo
      try {
        fileInfo = await lstat(filePath)
      } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
        throw new Error(`refusing non-regular or symlink log file: ${source}/${fileName}`)
      }
      if (fileInfo.size > 0) found.push({ source, filePath, size: fileInfo.size })
    }
    if (found.length) filesBySource.set(source, found)
  }
  return filesBySource
}

function allocateSourceBudgets(filesBySource: Map<string, SourceFileEntry[]>, maxBytes: number): Map<string, number> {
  const totals = new Map<string, number>()
  for (const [source, files] of filesBySource) {
    totals.set(source, files.reduce((sum, item) => sum + item.size, 0))
  }
  const budgets = new Map<string, number>()
  let remainingBudget = maxBytes
  let unresolved = [...totals.keys()]
  while (unresolved.length && remainingBudget > 0) {
    const share = Math.floor(remainingBudget / unresolved.length)
    if (share === 0) {
      for (const source of unresolved) {
        if (remainingBudget <= 0) break
        const need = totals.get(source)! - (budgets.get(source) ?? 0)
        const give = Math.min(need, 1)
        budgets.set(source, (budgets.get(source) ?? 0) + give)
        remainingBudget -= give
      }
      break
    }
    let progressed = false
    const nextUnresolved: string[] = []
    for (const source of unresolved) {
      const current = budgets.get(source) ?? 0
      const need = totals.get(source)! - current
      if (need <= share) {
        budgets.set(source, current + need)
        remainingBudget -= need
        progressed = true
      } else {
        nextUnresolved.push(source)
      }
    }
    if (!progressed) {
      for (const source of nextUnresolved) {
        budgets.set(source, (budgets.get(source) ?? 0) + share)
        remainingBudget -= share
      }
      for (const source of nextUnresolved) {
        if (remainingBudget <= 0) break
        budgets.set(source, (budgets.get(source) ?? 0) + 1)
        remainingBudget -= 1
      }
      break
    }
    unresolved = nextUnresolved
  }
  return budgets
}

async function readTailBytes(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  if (maxBytes <= 0) return { text: '', truncated: true }
  signal?.throwIfAborted()
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    const start = Math.max(0, info.size - maxBytes - 1)
    const length = info.size - start
    if (length <= 0) return { text: '', truncated: false }
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    let text = buffer.subarray(0, offset).toString('utf8')
    const truncated = info.size > maxBytes
    if (truncated) {
      const newline = text.indexOf('\n')
      text = newline >= 0 ? text.slice(newline + 1) : ''
    }
    return { text, truncated }
  } finally {
    await handle.close()
  }
}

async function sanitizeLogLines(text: string, redact: (text: string) => string, maxBytes: number, signal?: AbortSignal) {
  const lines: string[] = []
  let bytes = 0
  let end = text.length
  while (end > 0) {
    const start = text.lastIndexOf('\n', end - 1) + 1
    const line = text.slice(start, end)
    end = start - 1
    if (!line) continue
    if (lines.length % 512 === 0) await setImmediate(undefined, { signal })
    const sanitized = redactLogLine(line, redact) + '\n'
    bytes += Buffer.byteLength(sanitized)
    if (bytes > maxBytes) break
    lines.push(sanitized)
  }
  return { payload: Buffer.from(lines.reverse().join(''), 'utf8'), truncated: bytes > maxBytes }
}

async function compressLogs(raw: Buffer, truncated: boolean, sources: string[]): Promise<CollectedLogArchive> {
  const gzipped = await gzipAsync(raw)
  return {
    gzipped,
    sizeBytes: gzipped.length,
    uncompressedBytes: raw.length,
    sha256: createHash('sha256').update(gzipped).digest('hex'),
    truncated,
    sources,
  }
}

export async function sanitizeRemoteLogs(archive: CollectedLogArchive, secrets: readonly string[], signal?: AbortSignal): Promise<CollectedLogArchive> {
  signal?.throwIfAborted()
  if (archive.uncompressedBytes > DEFAULT_MAX_UNCOMPRESSED_LOG_BYTES) throw new Error('remote log archive exceeds maximum size')
  if (archive.sources.some(source => !CORE_LOG_SOURCES.some(name => name === source) && !RUNNER_SOURCE_PATTERN.test(source))) {
    throw new Error('invalid remote log source')
  }
  const raw = await gunzipAsync(archive.gzipped, { maxOutputLength: DEFAULT_MAX_UNCOMPRESSED_LOG_BYTES })
  if (raw.length !== archive.uncompressedBytes) throw new Error('remote log archive size mismatch')
  const sanitized = await sanitizeLogLines(raw.toString('utf8'), createLogRedactor(secrets), DEFAULT_MAX_UNCOMPRESSED_LOG_BYTES, signal)
  return compressLogs(sanitized.payload, archive.truncated || sanitized.truncated, archive.sources)
}

export async function collectLocalLogs(options: {
  logDir: string
  secrets?: ReadonlyArray<string | undefined>
  maxUncompressedBytes?: number
  signal?: AbortSignal
}): Promise<CollectedLogArchive> {
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_LOG_BYTES
  if (!Number.isSafeInteger(maxUncompressedBytes) || maxUncompressedBytes < 1024) {
    throw new Error('invalid maxUncompressedBytes limit')
  }
  const redact = createLogRedactor(options.secrets ?? [])
  const discovered = await discoverLogSources(options.logDir, options.signal)
  const filesBySource = await inspectSourceFiles(options.logDir, discovered, options.signal)
  const budgets = allocateSourceBudgets(filesBySource, maxUncompressedBytes)

  const chunks: Buffer[] = []
  let uncompressedBytes = 0
  let truncated = false
  const collectedSources: string[] = []

  for (const [source, files] of filesBySource) {
    let remainingForSource = budgets.get(source) ?? 0
    const selectedFromNewest: Array<{ file: SourceFileEntry; take: number }> = []
    for (let index = files.length - 1; index >= 0; index--) {
      const file = files[index]!
      if (remainingForSource <= 0) {
        truncated = true
        break
      }
      const take = Math.min(file.size, remainingForSource)
      if (take < file.size) truncated = true
      selectedFromNewest.push({ file, take })
      remainingForSource -= take
    }
    selectedFromNewest.reverse()
    let sourceHasOutput = false
    for (const { file, take } of selectedFromNewest) {
      const read = await readTailBytes(file.filePath, take, options.signal)
      if (read.truncated) truncated = true
      if (!read.text) continue
      const sanitized = await sanitizeLogLines(read.text, redact, maxUncompressedBytes - uncompressedBytes, options.signal)
      if (sanitized.truncated) truncated = true
      const { payload } = sanitized
      if (!payload.length) continue
      chunks.push(payload)
      uncompressedBytes += payload.length
      sourceHasOutput = true
    }
    if (sourceHasOutput) collectedSources.push(source)
  }

  options.signal?.throwIfAborted()
  const raw = chunks.length ? Buffer.concat(chunks, uncompressedBytes) : Buffer.alloc(0)
  return compressLogs(raw, truncated, collectedSources)
}

export async function readLogResponseBytes(response: Response, maxBytes: number, label: string): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(`${label} exceeds maximum size (${maxBytes} bytes)`)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

async function sendArchiveUpload(ticket: ClientLogUploadTicket, gzipped: Buffer, signal: AbortSignal): Promise<void> {
  let response: Response
  if (ticket.body.kind === 'raw') {
    response = await fetch(ticket.url, {
      method: ticket.method,
      headers: {
        ...ticket.headers,
        'content-length': String(gzipped.length),
      },
      body: new Uint8Array(gzipped),
      signal,
      redirect: 'error',
    })
  } else {
    const form = new FormData()
    for (const [name, value] of Object.entries(ticket.body.fields)) {
      form.append(name, value)
    }
    form.append(ticket.body.fileField, new Blob([new Uint8Array(gzipped)], { type: 'application/gzip' }), 'client-logs.jsonl.gz')
    response = await fetch(ticket.url, {
      method: ticket.method,
      headers: ticket.headers,
      body: form,
      signal,
      redirect: 'error',
    })
  }
  await response.body?.cancel()
  if (!ticket.successStatuses.includes(response.status)) {
    throw new Error(`client log object upload rejected with HTTP ${response.status}`)
  }
}

export async function uploadCollectedClientLogs(options: {
  archive: CollectedLogArchive
  serverUrl: string
  nodeCredential: string
  operationId: string
  extraResult?: Record<string, string | number | boolean>
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<Record<string, string | number | boolean>> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  const { archive } = options
  const ticketResponse = await fetch(
    `${options.serverUrl.replace(/\/$/, '')}/api/node/operations/${encodeURIComponent(options.operationId)}/log-upload-ticket`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.nodeCredential}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sizeBytes: archive.sizeBytes, sha256: archive.sha256 }),
      signal,
      redirect: 'error',
    },
  )
  if (!ticketResponse.ok) {
    await ticketResponse.body?.cancel()
    throw new Error(`log upload ticket rejected (${ticketResponse.status})`)
  }
  const ticketBytes = await readLogResponseBytes(ticketResponse, MAX_LOG_TICKET_BYTES, 'log upload ticket')
  let ticket: ClientLogUploadTicket
  try { ticket = JSON.parse(ticketBytes.toString('utf8')) as ClientLogUploadTicket }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new SyntaxError('invalid log upload ticket JSON')
  }
  await sendArchiveUpload(ticket, archive.gzipped, signal)
  return {
    ...(options.extraResult ?? {}),
    objectKey: ticket.key,
    sizeBytes: archive.sizeBytes,
    uncompressedBytes: archive.uncompressedBytes,
    sha256: archive.sha256,
    truncated: archive.truncated,
    sources: archive.sources.join(','),
  }
}

export async function collectAndUploadClientLogs(options: {
  logDir: string
  serverUrl: string
  nodeCredential: string
  operationId: string
  secrets?: ReadonlyArray<string | undefined>
  maxUncompressedBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<Record<string, string | number | boolean>> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  const archive = await collectLocalLogs({
    logDir: options.logDir,
    secrets: options.secrets,
    maxUncompressedBytes: options.maxUncompressedBytes,
    signal,
  })
  return uploadCollectedClientLogs({
    archive,
    serverUrl: options.serverUrl,
    nodeCredential: options.nodeCredential,
    operationId: options.operationId,
    timeoutMs: options.timeoutMs,
    signal,
  })
}
