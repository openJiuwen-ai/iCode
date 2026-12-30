// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { setTimeout as delay } from 'node:timers/promises'
import type { DataPlatformSource } from './data-platform-source.js'
import { readTicketObject } from './data-platform-object-ticket.js'
import { readIndexedSessionObject } from './data-platform-source-snapshot.js'

const DATA_PLATFORM_SERVER_URL_ENV = 'ICODE_DATA_ACCESS_DP_SERVER_URL'

const DATA_PLATFORM_CALL_TOKEN_ENV = 'ICODE_DATA_ACCESS_DP_CALL_TOKEN'

const BUSINESS_CALL_TOKEN_ENV = 'ICODE_BUSINESS_CALL_TOKEN'

const BUSINESS_PORT_ENV = 'ICODE_BUSINESS_PORT'

const SCAN_PAGE_LIMIT = 200

const CALL_TIMEOUT_MS = 10_000

const INTERNAL_FEED_TIMEOUT_MS = 20_000

const usableText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

const malformed = (detail: string): Error => new Error(`data-platform response is malformed: ${detail}`)

const defaultTrustedEntryUrl = (): string => {
  const port = process.env[BUSINESS_PORT_ENV] ?? '45840'
  if (!/^\d+$/.test(port)) {
    throw new Error(`${BUSINESS_PORT_ENV} must be a TCP port number when ${DATA_PLATFORM_SERVER_URL_ENV} is unset: it must be a TCP port number; set ${DATA_PLATFORM_SERVER_URL_ENV} explicitly for a non-standard topology`)
  }
  return `http://127.0.0.1:${port}/components/data-platform-server/call`
}

const resolveTrustedEntryUrl = (): string => {
  const explicit = usableText(process.env[DATA_PLATFORM_SERVER_URL_ENV])
  if (explicit === undefined) return defaultTrustedEntryUrl()
  let parsed: URL
  try {
    parsed = new URL(explicit)
  } catch {
    throw new Error(`${DATA_PLATFORM_SERVER_URL_ENV} is not a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${DATA_PLATFORM_SERVER_URL_ENV} must use http:// or https://`)
  }
  return explicit
}

const resolveTrustedEntryToken = (): string => {
  const explicit = usableText(process.env[DATA_PLATFORM_CALL_TOKEN_ENV])
  if (explicit !== undefined) return explicit
  const fallback = usableText(process.env[BUSINESS_CALL_TOKEN_ENV])
  if (fallback === undefined) {
    throw new Error(`data-platform trusted entry requires ${DATA_PLATFORM_CALL_TOKEN_ENV}（或部署栈全局 ${BUSINESS_CALL_TOKEN_ENV}）：两个凭据来源都拿不到值，拒绝启动；错误信息不含凭据值`)
  }
  return fallback
}

async function waitForLocalHost(url: string, signal: AbortSignal) {
  for (;;) {
    const response = await fetch(new URL('/health', url), { redirect: 'error', signal })
    const body = await response.json() as { ok?: boolean; error?: string }
    if (response.ok && body?.ok === true) return
    if (response.status !== 503 || body?.error !== 'Service is restoring') {
      throw new Error(`data-platform host not ready: status ${response.status}`)
    }
    await delay(250, undefined, { signal })
  }
}

const postTrustedEntry = async (url: string, token: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
    signal,
  })
  const payload = await response.json().catch(() => /* fallback-reviewed: dp-source-response-json */ undefined) as unknown
  if (!response.ok) {
    const reason = usableText((payload as { error?: unknown } | undefined)?.error) ?? `status ${response.status}`
    throw Object.assign(new Error(`data-platform ${String(input.action)} failed: ${reason}`), { status: response.status })
  }
  return payload
}


export function createDataPlatformSource(): DataPlatformSource {
  resolveTrustedEntryUrl()
  resolveTrustedEntryToken()
  let readyUrl: string | undefined
  const callTrustedEntry = async (input: Record<string, unknown>, abort?: AbortSignal, timeoutMs = CALL_TIMEOUT_MS) => {
    const url = resolveTrustedEntryUrl()
    const token = resolveTrustedEntryToken()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout
    if (!usableText(process.env[DATA_PLATFORM_SERVER_URL_ENV]) && readyUrl !== url) {
      await waitForLocalHost(url, signal)
      readyUrl = url
    }
    return postTrustedEntry(url, token, input, signal)
  }
  return {
    async scanSince(watermark) {
      const changes: Array<{ row: Record<string, unknown>; observedAt: string }> = []
      let cursor = watermark
      const cursors = new Set([cursor])
      for (;;) {
        const page = await callTrustedEntry({ action: 'sessions.scan', cursor, limit: SCAN_PAGE_LIMIT })
        if (!page || typeof page !== 'object' || Array.isArray(page)) throw malformed('sessions.scan response is not an object')
        const rows = (page as { changes?: unknown }).changes
        if (!Array.isArray(rows)) throw malformed('sessions.scan changes is not an array')
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) throw malformed('scan change is not an object')
          const observedAt = (row as Record<string, unknown>).observed_at
          if (typeof observedAt !== 'string' || !observedAt.trim() || !Number.isFinite(Date.parse(observedAt))) {
            throw malformed('scan change observed_at is not an ISO-8601 timestamp')
          }
          changes.push({ row: row as Record<string, unknown>, observedAt })
        }
        if (!rows.length) return changes
        const next = usableText((page as { nextCursor?: unknown }).nextCursor)
        if (next === undefined) throw malformed('sessions.scan nextCursor is not a usable cursor')
        if (cursors.has(next)) throw malformed('sessions.scan nextCursor does not advance past the request cursor')
        cursors.add(next)
        cursor = next
      }
    },
    async readObjectWithMetadata(sha256, options = {}) {
      const result = await callTrustedEntry({ action: 'objects.locate', sha256 }, options.signal)
      const sourceFormat = result && typeof result === 'object' && !Array.isArray(result)
        ? usableText((result as { sourceFormat?: unknown }).sourceFormat)
        : undefined
      const bytes = result && typeof result === 'object' && !Array.isArray(result) && (result as { kind?: unknown }).kind === 'session-snapshot'
        ? await readIndexedSessionObject(sha256, result, (snapshotId, path, signal) => callTrustedEntry({ action: 'objects.locate', sha256, snapshotId, path }, signal), options)
        : await readTicketObject(result, options)
      if (bytes === undefined) return undefined
      return { bytes, ...(sourceFormat === undefined ? {} : { sourceFormat }) }
    },
    async readObject(sha256, options = {}) {
      const result = await this.readObjectWithMetadata(sha256, options)
      return result?.bytes
    },
    async callInternalFeed(input, options = {}) {
      return callTrustedEntry(input, options.signal, INTERNAL_FEED_TIMEOUT_MS)
    },
    dispose: async () => undefined,
  }
}
