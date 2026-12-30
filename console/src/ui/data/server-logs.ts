// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  ServerLogEntry,
  ServerLogLevel,
  ServerLogProcess,
  ServerLogQueryResult,
  ServerLogStorageHealth,
} from '../../../../observability/telemetry/contracts/server-logs.js'
import type { ClientPageSession } from '../shell/session.js'

export interface ServerLogQueryParams {
  since?: string
  until?: string
  level?: ServerLogLevel
  process?: ServerLogProcess
  componentId?: string
  traceId?: string
  operationId?: string
  q?: string
  afterSeq?: number
  beforeSeq?: number
  limit?: number
}

export interface ServerLogsApi {
  query(params: ServerLogQueryParams, signal?: AbortSignal): Promise<ServerLogQueryResult>
  exportJson(params: Omit<ServerLogQueryParams, 'afterSeq' | 'beforeSeq'>, signal?: AbortSignal): Promise<ServerLogQueryResult>
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isNonNegInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isIsoText = (value: unknown): value is string => typeof value === 'string' && Boolean(value) && Number.isFinite(Date.parse(value))

const isEntry = (value: unknown): value is ServerLogEntry => {
  if (!isRecord(value)) return false
  return isNonNegInt(value.seq) && value.seq >= 1
    && isIsoText(value.at)
    && ['debug', 'info', 'warn', 'error'].includes(String(value.level))
    && ['control', 'service'].includes(String(value.process))
    && typeof value.componentId === 'string' && Boolean(value.componentId)
    && isNonNegInt(value.pid)
    && typeof value.message === 'string'
    && (value.traceId === undefined || typeof value.traceId === 'string')
    && (value.spanId === undefined || typeof value.spanId === 'string')
    && (value.operationId === undefined || typeof value.operationId === 'string')
}

const isHealth = (value: unknown): value is ServerLogStorageHealth => {
  if (!isRecord(value)) return false
  return isIsoText(value.startedAt)
    && (value.lastReceivedAt === null || isIsoText(value.lastReceivedAt))
    && (value.lastSavedAt === null || isIsoText(value.lastSavedAt))
    && isNonNegInt(value.retained)
    && isNonNegInt(value.queued)
    && isNonNegInt(value.dropped)
    && isNonNegInt(value.evicted)
    && isNonNegInt(value.saveFailures)
    && isNonNegInt(value.restoreFailures)
    && typeof value.gap === 'boolean'
}

const parseQueryResult = (value: unknown): ServerLogQueryResult => {
  if (!isRecord(value) || !Array.isArray(value.items) || !value.items.every(isEntry)
    || !isNonNegInt(value.total) || typeof value.truncated !== 'boolean'
    || !isNonNegInt(value.latestSeq)
    || !Array.isArray(value.components) || !value.components.every(item => typeof item === 'string')
    || !isIsoText(value.observedAt)
    || !isNonNegInt(value.retained)
    || !isRecord(value.completeness) || value.completeness.status !== 'retained-logs-only' || typeof value.completeness.reason !== 'string'
    || !isHealth(value.health)) {
    throw new Error('服务端日志查询响应格式异常')
  }
  return value as unknown as ServerLogQueryResult
}

const buildQueryString = (params: ServerLogQueryParams, extra?: Record<string, string>) => {
  const search = new URLSearchParams()
  if (params.since) search.set('since', params.since)
  if (params.until) search.set('until', params.until)
  if (params.level) search.set('level', params.level)
  if (params.process) search.set('process', params.process)
  if (params.componentId) search.set('componentId', params.componentId)
  if (params.traceId) search.set('traceId', params.traceId)
  if (params.operationId) search.set('operationId', params.operationId)
  if (params.q) search.set('q', params.q)
  if (params.afterSeq !== undefined) search.set('afterSeq', String(params.afterSeq))
  if (params.beforeSeq !== undefined) search.set('beforeSeq', String(params.beforeSeq))
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (extra) {
    for (const [key, value] of Object.entries(extra)) search.set(key, value)
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export function createServerLogsApi(session: Pick<ClientPageSession, 'request'>): ServerLogsApi {
  return {
    async query(params, signal) {
      const payload = await session.request<unknown>(`/api/server-logs/query${buildQueryString(params)}`, { signal })
      return parseQueryResult(payload)
    },
    async exportJson(params, signal) {
      const payload = await session.request<unknown>(`/api/server-logs/export${buildQueryString(params, { format: 'json' })}`, { signal })
      return parseQueryResult(payload)
    },
  }
}
