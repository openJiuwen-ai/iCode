// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import {
  serverLogBatchLimit,
  serverLogExportLimit,
  serverLogQueryLimit,
  type ServerLogCompleteness,
  type ServerLogLevel,
  type ServerLogProcess,
  type ServerLogQueryResult,
  type ServerLogStorageHealth,
} from '../../../telemetry/contracts/server-logs.js'
import { parseServerLogInput, type ServerLogFilter, type ServerLogStore } from '../../../telemetry/src/server-log-store.js'

const QUERY_PARAMS = ['since', 'until', 'level', 'process', 'componentId', 'traceId', 'operationId', 'q', 'afterSeq', 'beforeSeq', 'limit'] as const
const EXPORT_PARAMS = ['since', 'until', 'level', 'process', 'componentId', 'traceId', 'operationId', 'q', 'limit', 'format'] as const
const VALID_LEVELS = new Set<ServerLogLevel>(['debug', 'info', 'warn', 'error'])
const VALID_PROCESSES = new Set<ServerLogProcess>(['control', 'service'])
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const assertUniqueParams = (url: URL, allowed: readonly string[], message: string) => {
  if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) {
    throw new HttpError(400, message)
  }
}

const parseIsoInstant = (raw: string | null, message: string): string | undefined => {
  if (raw === null || raw === '') return undefined
  if (!ISO_INSTANT.test(raw) || !Number.isFinite(Date.parse(raw))) throw new HttpError(400, message)
  return raw
}

const parsePositiveInt = (raw: string | null, name: string, min: number, max: number): number | undefined => {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `invalid ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new HttpError(400, `invalid ${name}`)
  return value
}

const parseFilter = (url: URL, maxLimit: number, allowCursors: boolean): ServerLogFilter => {
  const since = parseIsoInstant(url.searchParams.get('since'), 'invalid server log since timestamp')
  const until = parseIsoInstant(url.searchParams.get('until'), 'invalid server log until timestamp')
  if (since && until && Date.parse(since) > Date.parse(until)) throw new HttpError(400, 'invalid server log time range')

  const rawLevel = url.searchParams.get('level') || undefined
  if (rawLevel && !VALID_LEVELS.has(rawLevel as ServerLogLevel)) throw new HttpError(400, 'invalid server log level')

  const rawProcess = url.searchParams.get('process') || undefined
  if (rawProcess && !VALID_PROCESSES.has(rawProcess as ServerLogProcess)) throw new HttpError(400, 'invalid server log process')

  const componentId = url.searchParams.get('componentId') || undefined
  if (componentId && componentId.length > 128) throw new HttpError(400, 'invalid server log componentId')

  const traceId = url.searchParams.get('traceId') || undefined
  if (traceId && !/^[0-9a-f]{32}$/.test(traceId)) throw new HttpError(400, 'invalid server log traceId')

  const operationId = url.searchParams.get('operationId') || undefined
  if (operationId && !/^[A-Za-z0-9:._-]{1,128}$/.test(operationId)) throw new HttpError(400, 'invalid server log operationId')

  const q = url.searchParams.get('q') || undefined
  if (q && q.length > 256) throw new HttpError(400, 'invalid server log search query')

  const afterSeq = allowCursors ? parsePositiveInt(url.searchParams.get('afterSeq'), 'afterSeq', 0, Number.MAX_SAFE_INTEGER) : undefined
  const beforeSeq = allowCursors ? parsePositiveInt(url.searchParams.get('beforeSeq'), 'beforeSeq', 1, Number.MAX_SAFE_INTEGER) : undefined
  const limit = parsePositiveInt(url.searchParams.get('limit'), 'limit', 1, maxLimit)

  return {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(rawLevel ? { level: rawLevel as ServerLogLevel } : {}),
    ...(rawProcess ? { process: rawProcess as ServerLogProcess } : {}),
    ...(componentId ? { componentId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(operationId ? { operationId } : {}),
    ...(q ? { q } : {}),
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

const logCompleteness = (health: ServerLogStorageHealth): ServerLogCompleteness => {
  const gaps = [
    health.dropped ? `丢弃 ${health.dropped} 条` : '',
    health.saveFailures ? `落盘失败 ${health.saveFailures} 次` : '',
    health.restoreFailures ? `恢复跳过 ${health.restoreFailures} 条` : '',
    health.evicted ? `滚动驱逐 ${health.evicted} 条` : '',
  ].filter(Boolean)
  return {
    status: 'retained-logs-only',
    reason: `仅查询 Control 独立日志存储当前保留的已脱敏日志。${gaps.length ? `${gaps.join('，')}；结果不代表完整历史。` : '当前未记录采集或落盘缺口；更早日志随滚动覆盖。'}`,
  }
}

export interface ServerLogExportEvent {
  actor: AdminActor
  action: string
  path: string
  returnedCount: number
  target?: Record<string, string | number | boolean | null>
}

export interface ServerLogRouteCapabilities {
  sessionForAdmin: (request: IncomingMessage) => Promise<AdminActor>
  authorizeExport?: (request: IncomingMessage) => Promise<AdminActor>
  onExport?: (event: ServerLogExportEvent) => Promise<unknown>
  authorizeBusiness: (request: IncomingMessage) => void
  serverLogs: ServerLogStore
  now: () => number
}

export function createServerLogRoutes(capabilities: ServerLogRouteCapabilities) {
  const { sessionForAdmin, authorizeExport, onExport, authorizeBusiness, serverLogs, now } = capabilities

  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/internal/business/server-logs') {
      authorizeBusiness(request)
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
        throw new HttpError(415, 'application/json is required')
      }
      const body = await jsonBody<unknown>(request, 512 * 1024)
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray((body as { entries?: unknown }).entries)) {
        throw new HttpError(400, 'invalid server log batch')
      }
      const rawEntries = (body as { entries: unknown[] }).entries
      if (rawEntries.length > serverLogBatchLimit) {
        throw new HttpError(400, `server log batch exceeds limit of ${serverLogBatchLimit}`)
      }
      const parsed = rawEntries.map(item => {
        try { return parseServerLogInput(item) }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid server log entry') }
      })
      const result = serverLogs.append(parsed)
      return json(response, 200, result)
    }

    if (request.method === 'GET' && url.pathname === '/api/server-logs/query') {
      await sessionForAdmin(request)
      assertUniqueParams(url, QUERY_PARAMS, 'invalid server log query')
      const filter = parseFilter(url, serverLogQueryLimit, true)
      const result = serverLogs.query(filter)
      return json(response, 200, {
        ...result,
        observedAt: new Date(now()).toISOString(),
        completeness: logCompleteness(result.health),
      } satisfies ServerLogQueryResult)
    }

    if (request.method === 'GET' && url.pathname === '/api/server-logs/export') {
      const actor = await (authorizeExport ?? sessionForAdmin)(request)
      assertUniqueParams(url, EXPORT_PARAMS, 'invalid server log export query')
      const format = url.searchParams.get('format') ?? 'jsonl'
      if (format !== 'jsonl' && format !== 'text' && format !== 'json') throw new HttpError(400, 'invalid server log export format')
      const filter = parseFilter(url, serverLogExportLimit, false)
      const result = serverLogs.query({ ...filter, limit: filter.limit ?? serverLogExportLimit })
      await onExport?.({
        actor,
        action: 'server_logs.export',
        path: url.pathname,
        returnedCount: result.items.length,
        target: { format, ...(filter.componentId ? { componentId: filter.componentId } : {}), ...(filter.traceId ? { traceId: filter.traceId } : {}) },
      })
      if (format === 'json') {
        return json(response, 200, {
          ...result,
          observedAt: new Date(now()).toISOString(),
          completeness: logCompleteness(result.health),
        } satisfies ServerLogQueryResult)
      }
      const content = format === 'text'
        ? result.items.map(item => `${item.at} [${item.level.toUpperCase()}] [${item.componentId}]${item.traceId ? ` [trace=${item.traceId}]` : ''}${item.operationId ? ` [op=${item.operationId}]` : ''} ${item.message}`).join('\n') + (result.items.length ? '\n' : '')
        : result.items.map(item => JSON.stringify(item)).join('\n') + (result.items.length ? '\n' : '')
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
      response.writeHead(200, {
        'content-type': format === 'text' ? 'text/plain; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="server-logs-${stamp}.${format === 'text' ? 'log' : 'jsonl'}"`,
        'cache-control': 'no-store',
        'x-server-logs-total': String(result.total),
        'x-server-logs-truncated': String(result.truncated),
        'x-server-logs-gap': String(result.health.gap),
      })
      response.end(content)
      return
    }
  }
}
