// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DownloadAccess } from '@icode-teams/plugin-sdk/host/object-storage'

export const MAX_OBJECT_BYTES = 268_435_456
const malformed = () => new Error('data-platform object lookup returned invalid download metadata')

export const REGISTRY_OBJECT_UNREADABLE_MESSAGE = 'object recorded in the registry could not be read from storage'
export const REGISTRY_OBJECT_MISMATCH_MESSAGE = 'object content does not match the recorded size or sha256'

export const isRegistryObjectReadFailure = (error: unknown): boolean =>
  error instanceof Error && (error.message === REGISTRY_OBJECT_UNREADABLE_MESSAGE || error.message === REGISTRY_OBJECT_MISMATCH_MESSAGE)

async function readObjectTicket(size: number, value: unknown, options: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer> {
  const ticket = value as Omit<DownloadAccess, 'key' | 'condition'> | undefined
  if (!ticket || typeof ticket.expiresAt !== 'string' || !Number.isFinite(Date.parse(ticket.expiresAt))
    || typeof ticket.url !== 'string' || ticket.method !== 'GET' || !ticket.headers || typeof ticket.headers !== 'object' || Array.isArray(ticket.headers)
    || Object.values(ticket.headers).some(v => typeof v !== 'string' || /[\r\n]/.test(v))
    || !Array.isArray(ticket.successStatuses) || !ticket.successStatuses.includes(200)) throw malformed()
  let url: URL
  try { url = new URL(ticket.url) } catch { throw malformed() }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw malformed()
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
  const limit = Math.min(size, options.maxBytes ?? size)
  if (!Number.isSafeInteger(limit) || limit < 0) throw malformed()
  let response: Response
  try { response = await fetch(url, { method: 'GET', headers: ticket.headers, signal, redirect: 'error' }) }
  catch { signal.throwIfAborted(); throw new Error('data-platform object ticket transport failed') }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw new Error(REGISTRY_OBJECT_UNREADABLE_MESSAGE)
  }
  const reader = response.body.getReader(), bytes = Buffer.allocUnsafe(limit)
  let count = 0
  let failure: unknown
  try {
    while (true) {
      signal.throwIfAborted()
      const { value: chunk, done } = await reader.read()
      if (done) {
        if (count !== limit) throw new Error(REGISTRY_OBJECT_MISMATCH_MESSAGE)
        break
      }
      if (options.maxBytes === undefined && count + chunk.length > size) throw new Error(REGISTRY_OBJECT_MISMATCH_MESSAGE)
      const keep = Math.min(chunk.length, limit - count)
      if (keep > 0) { bytes.set(chunk.subarray(0, keep), count); count += keep }
      if (options.maxBytes !== undefined && count === limit) break
    }
  } catch (error) {
    failure = signal.aborted ? signal.reason
      : error instanceof Error && error.message === REGISTRY_OBJECT_MISMATCH_MESSAGE
        ? error : new Error('data-platform object ticket stream failed')
  }
  try { await reader.cancel() }
  catch {
    const cleanup = new Error('data-platform object ticket stream cleanup failed')
    failure = failure === undefined ? cleanup : new AggregateError([failure, cleanup], 'data-platform object read and cleanup failed')
  } finally { reader.releaseLock() }
  if (failure !== undefined) throw failure
  return bytes
}

const checkedSize = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > MAX_OBJECT_BYTES) throw malformed()
  return Number(value)
}

export async function readTicketObject(value: unknown, options: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer | undefined> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed()
  const result = value as { found?: unknown; sizeBytes?: unknown; ticket?: DownloadAccess }
  if (result.found === false) return undefined
  if (result.found !== true || typeof result.ticket?.key !== 'string' || !result.ticket.key) throw malformed()
  return readObjectTicket(checkedSize(result.sizeBytes), result.ticket, options)
}

export async function readSnapshotTicketObject(sizeBytes: number, ticket: unknown, options: { signal: AbortSignal }): Promise<Buffer> {
  return readObjectTicket(checkedSize(sizeBytes), ticket, options)
}
