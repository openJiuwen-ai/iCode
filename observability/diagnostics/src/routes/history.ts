// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { json } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { featureHistoryResolutions, type FeatureHistoryResolution } from '../../contracts/history.js'
import { historyResolutionForWindow, historyWindowFits } from '../history-store.js'
import type { FeatureHistoryProjection } from '../history-projection.js'

const isoInstant = (value: string | null, message: string): string | undefined => {
  if (value === null) return undefined
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new HttpError(400, message)
  return value
}

const assertUniqueParams = (url: URL, allowed: readonly string[], message: string) => {
  if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400, message)
}

const requiredWindow = (url: URL, message: string) => {
  const since = isoInstant(url.searchParams.get('since'), message)
  const until = isoInstant(url.searchParams.get('until'), message)
  if (!since || !until || Date.parse(since) >= Date.parse(until)) throw new HttpError(400, message)
  return { sinceMs: Date.parse(since), untilMs: Date.parse(until) }
}

const textParam = (url: URL, name: string, message: string, maxLength = 128) => {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  if (!raw.trim() || raw.length > maxLength) throw new HttpError(400, message)
  return raw
}

export interface HistoryQueryCapabilities {
  sessionForAdmin(request: IncomingMessage): Promise<AdminActor>
  history?: FeatureHistoryProjection
  requestTelemetry: { observe: ObserveService }
  now(): number
}

export function createHistoryRoutes(capabilities: HistoryQueryCapabilities) {
  const { sessionForAdmin, history, requestTelemetry, now } = capabilities
  const requireHistory = () => {
    if (!history) throw new HttpError(503, 'feature history unavailable')
    return history
  }
  const resolveResolution = (url: URL, sinceMs: number, untilMs: number, nowMs: number, message: string): FeatureHistoryResolution => {
    const requested = url.searchParams.get('resolution')
    if (requested !== null) {
      if (!(featureHistoryResolutions as readonly string[]).includes(requested)) throw new HttpError(400, message)
      const resolution = requested as FeatureHistoryResolution
      if (!historyWindowFits(resolution, sinceMs, untilMs, nowMs)) throw new HttpError(400, '历史统计窗口超出保留范围或桶数量超过上限')
      return resolution
    }
    const resolution = historyResolutionForWindow(sinceMs, untilMs, nowMs)
    if (!resolution) throw new HttpError(400, '历史统计窗口超出保留范围或桶数量超过上限')
    return resolution
  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method !== 'GET') return
    if (url.pathname === '/api/feature-analysis/history') {
      await sessionForAdmin(request)
      const invalid = 'invalid feature history query'
      assertUniqueParams(url, ['since', 'until', 'resolution', 'featureId', 'componentId', 'version'], invalid)
      const { sinceMs, untilMs } = requiredWindow(url, invalid)
      const nowMs = now()
      const resolution = resolveResolution(url, sinceMs, untilMs, nowMs, invalid)
      const featureId = textParam(url, 'featureId', invalid)
      const componentId = textParam(url, 'componentId', invalid)
      const version = textParam(url, 'version', invalid)
      try {
        const result = await requireHistory().query({ resolution, sinceMs, untilMs, nowMs, ...(featureId ? { featureId } : {}), ...(componentId ? { componentId } : {}), ...(version ? { version } : {}) })
        requestTelemetry.observe.event('control.feature-history.read', { resolution, rows: result.rows.length, gaps: result.completeness.gaps.length })
        return json(response, 200, result)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, 'feature history storage unavailable')
      }
    }
    if (url.pathname === '/api/diagnostics/version-quality') {
      await sessionForAdmin(request)
      const invalid = 'invalid version quality query'
      assertUniqueParams(url, ['since', 'until', 'resolution', 'featureId', 'componentId'], invalid)
      const { sinceMs, untilMs } = requiredWindow(url, invalid)
      const nowMs = now()
      const resolution = resolveResolution(url, sinceMs, untilMs, nowMs, invalid)
      const featureId = textParam(url, 'featureId', invalid)
      const componentId = textParam(url, 'componentId', invalid)
      try {
        const result = await requireHistory().versionQuality({ resolution, sinceMs, untilMs, nowMs, ...(featureId ? { featureId } : {}), ...(componentId ? { componentId } : {}) })
        requestTelemetry.observe.event('control.version-quality.read', { resolution, versions: result.versions.length })
        return json(response, 200, result)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, 'feature history storage unavailable')
      }
    }
    if (url.pathname === '/api/diagnostics/version-comparison') {
      await sessionForAdmin(request)
      const invalid = 'invalid version comparison query'
      assertUniqueParams(url, ['since', 'until', 'resolution', 'featureId', 'componentId', 'baselineVersion', 'candidateVersion'], invalid)
      const { sinceMs, untilMs } = requiredWindow(url, invalid)
      const nowMs = now()
      const resolution = resolveResolution(url, sinceMs, untilMs, nowMs, invalid)
      const baselineVersion = textParam(url, 'baselineVersion', invalid)
      const candidateVersion = textParam(url, 'candidateVersion', invalid)
      if (!baselineVersion || !candidateVersion || baselineVersion === candidateVersion) throw new HttpError(400, invalid)
      const featureId = textParam(url, 'featureId', invalid)
      const componentId = textParam(url, 'componentId', invalid)
      try {
        const result = await requireHistory().versionComparison({ resolution, sinceMs, untilMs, nowMs, baselineVersion, candidateVersion,
          ...(featureId ? { featureId } : {}), ...(componentId ? { componentId } : {}) })
        requestTelemetry.observe.event('control.version-comparison.read', { rows: result.rows.length })
        return json(response, 200, result)
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, 'feature history storage unavailable')
      }
    }
  }
}
