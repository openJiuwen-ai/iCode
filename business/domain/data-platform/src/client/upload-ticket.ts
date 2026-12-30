// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UploadAccess } from '@icode-teams/plugin-sdk/host/object-storage'

export class ObsUploadError extends Error {
  constructor(message: string, readonly status?: number, options?: { cause?: unknown }) {
    super(message, options)
  }
}

export type UploadFetch = (url: string, init?: {
  method?: string
  body?: BodyInit | null
  headers?: Record<string, string>
  signal?: AbortSignal
  redirect?: RequestRedirect
}) => Promise<{
  status: number; headers: { get(name: string): string | null }; body?: { cancel(): Promise<unknown> } | null
}>

function safeTargetOrigin(rawUrl: string): string | undefined {
  const parsed = URL.parse(rawUrl)
  return parsed && parsed.origin && parsed.origin !== 'null' ? parsed.origin : undefined
}

function scrubUrlSecrets(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, match => safeTargetOrigin(match) ?? '[redacted-url]')
}

function describeSingleError(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return scrubUrlSecrets(value.trim()) || undefined
  const record = typeof value === 'object' ? (value as { code?: unknown; message?: unknown; errors?: unknown }) : undefined
  const code = typeof record?.code === 'string' && record.code.trim() ? record.code.trim() : undefined
  const rawMessage = value instanceof Error
    ? value.message
    : typeof record?.message === 'string'
      ? record.message
      : ''
  const message = scrubUrlSecrets(rawMessage.trim())
  if (code && message) return message.includes(code) ? message : `${code}: ${message}`
  if (message) return message
  if (value instanceof AggregateError && Array.isArray(value.errors) && value.errors.length > 0) {
    const nested = value.errors.map(describeSingleError).filter((item): item is string => Boolean(item))
    const unique = [...new Set(nested)].slice(0, 2)
    if (unique.length > 0) {
      const joined = unique.join('; ')
      return code && !joined.includes(code) ? `${code}: ${joined}` : joined
    }
  }
  return code
}

function formatUploadFailure(error: unknown, ticketUrl: string): string {
  const base = describeSingleError(error) ?? 'upload failed'
  const origin = safeTargetOrigin(ticketUrl)
  const causeParts: string[] = []
  const seen = new Set<unknown>([error])
  let current: unknown = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const piece = describeSingleError(current)
    if (piece && piece !== base && !causeParts.includes(piece)) causeParts.push(piece)
    current = typeof current === 'object' && 'cause' in current ? (current as { cause?: unknown }).cause : undefined
  }
  const details: string[] = []
  if (origin) details.push(`origin=${origin}`)
  if (causeParts.length > 0) details.push(`cause=${causeParts.join(' <- ')}`)
  return details.length > 0 ? `${base} (${details.join(', ')})` : base
}

export async function uploadWithTicket(ticket: UploadAccess, bytes: Uint8Array | Blob, upload: UploadFetch, timeoutMs: number): Promise<string | undefined> {
  if (ticket.condition !== undefined) throw new Error('Ordinary upload ticket required')
  let body: BodyInit = bytes as Uint8Array<ArrayBuffer> | Blob
  const headers: Record<string, string> = { ...ticket.headers }
  if (ticket.body.kind === 'multipart-form') {
    const form = new FormData()
    for (const [name, value] of Object.entries(ticket.body.fields)) form.append(name, value)
    form.append(ticket.body.fileField, bytes instanceof Blob ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }))
    body = form
  } else if (!Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) {
    headers['content-type'] = 'application/octet-stream'
  }
  let response: Awaited<ReturnType<UploadFetch>>
  try {
    response = await upload(ticket.url, {
      method: ticket.method, body, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    })
    if ('body' in response) await response.body?.cancel()
  } catch (error) {
    throw new ObsUploadError(formatUploadFailure(error, ticket.url), undefined, { cause: error })
  }
  if (!ticket.successStatuses.includes(response.status)) throw new ObsUploadError('OBS upload rejected', response.status)
  return response.headers.get('etag') ?? undefined
}
