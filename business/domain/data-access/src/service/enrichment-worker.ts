// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { CODEX_ROLLOUT_SOURCE_FORMAT, parseSessionObjectBytes } from '@icode-teams/internal-session-ui/codex-rollout'
import { isRegistryObjectReadFailure } from './data-platform-object-ticket.js'
import type { DataPlatformSource } from './data-platform-source.js'
import { positiveInteger } from './env.js'
import { classifySessionContent, extractFirstUserInput, extractTokenUsage } from './message-stats.js'
import type { DataAccessStorage } from './store.js'

export interface EnrichmentWorker {
  lastError(): string | undefined
}

const ENRICH_BATCH_SIZE = 20

const ENRICH_TICK_ROW_BUDGET = 100

const ENRICH_MAX_OBJECT_BYTES = 67_108_864

export function startEnrichmentWorker(ctx: Context, storage: DataAccessStorage, source: DataPlatformSource, version: string): EnrichmentWorker {
  let lastError: string | undefined
  const interval = positiveInteger('ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS', 60_000)
  const rowBudget = positiveInteger('ICODE_DATA_ACCESS_ENRICH_TICK_ROW_BUDGET', ENRICH_TICK_ROW_BUDGET)

  let cursor: { startedMs: number; recordKey: string } | undefined

  const tick = () => ctx.observe.run('data-access.enrich.tick', {
    componentId: 'data-access-server', version, 'business.scope': 'data-access', 'component.role': 'server',
  }, async operation => {
    let enriched = 0
    let processed = 0
    const failed: Array<{ recordKey: string; reason: string }> = []
    const deferred: Array<{ product: string; recordKey: string; cause: 'object-404' | 'registry-read'; detail?: string }> = []
    let wrapped = false
    for (;;) {
      const fetching = cursor
      const batch = await storage.enrichmentBatch(ENRICH_BATCH_SIZE, deferred, fetching)
      if (batch.length === 0) {
        if (fetching !== undefined && !wrapped) { cursor = undefined; wrapped = true; continue }
        break
      }
      for (const row of batch) {
        if (processed >= rowBudget) break
        processed += 1
        cursor = { startedMs: row.started_ms, recordKey: row.record_key }
        const fail = async (reason: string): Promise<void> => {
          failed.push({ recordKey: row.record_key, reason })
          operation.event('enrich.row-failed', { 'enrich.failed.record': row.record_key, 'enrich.failed.reason': reason })
          await storage.recordMessageStatsError(row.product, row.record_key, reason, row.object_sha256)
        }
        if (row.object_bytes > ENRICH_MAX_OBJECT_BYTES) { await fail('对象超出富化字节上限'); continue }
        let read: Awaited<ReturnType<DataPlatformSource['readObjectWithMetadata']>>
        try {
          read = await source.readObjectWithMetadata(row.object_sha256, { maxBytes: ENRICH_MAX_OBJECT_BYTES })
        } catch (error) {
          if (!isRegistryObjectReadFailure(error)) throw error
          deferred.push({ product: row.product, recordKey: row.record_key, cause: 'registry-read', detail: (error as Error).message })
          continue
        }
        if (read === undefined) {
          deferred.push({ product: row.product, recordKey: row.record_key, cause: 'object-404' })
          continue
        }
        const { bytes, sourceFormat: locatedFormat } = read
        if (createHash('sha256').update(bytes).digest('hex') !== row.object_sha256) { await fail('对象内容 sha256 与登记不符'); continue }
        const sourceFormat = row.source_format ?? locatedFormat
        let parsed: unknown
        try {
          parsed = parseSessionObjectBytes(bytes, sourceFormat)
        } catch {
          await fail(sourceFormat === CODEX_ROLLOUT_SOURCE_FORMAT ? '对象正文不是合法 Codex JSONL' : '对象正文不是合法 JSON')
          continue
        }
        const stats = classifySessionContent(parsed)
        if (stats === undefined) { await fail('对象正文不是可识别的会话形态'); continue }
        const previewText = extractFirstUserInput(parsed)
        const tokenUsage = extractTokenUsage(parsed)
        await storage.recordMessageStats(row.product, row.record_key, stats, row.object_sha256, sourceFormat, previewText, tokenUsage)
        enriched += 1
      }
      if (processed >= rowBudget) break
      if (batch.length < ENRICH_BATCH_SIZE) {
        if (fetching !== undefined && !wrapped) { cursor = undefined; wrapped = true; continue }
        break
      }
    }
    const parts: string[] = []
    if (failed.length > 0) parts.push(`富化失败 ${failed.length} 条（首条：${failed[0].recordKey}: ${failed[0].reason}）`)
    const deferred404 = deferred.filter(item => item.cause === 'object-404')
    const deferredRegistry = deferred.filter(item => item.cause === 'registry-read')
    if (deferred404.length > 0) parts.push(`暂不可读 ${deferred404.length} 条（对象库 404，下轮重试，首条：${deferred404[0].recordKey}）`)
    if (deferredRegistry.length > 0) parts.push(`暂不可读 ${deferredRegistry.length} 条（登记在册但读取失败：${deferredRegistry[0].detail}，下轮重试，首条：${deferredRegistry[0].recordKey}）`)
    lastError = parts.length > 0 ? parts.join('；') : undefined
    operation.result({ outcome: 'enriched', enriched, failed: failed.length, deferred: deferred.length })
  })

  let running: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    running ??= Promise.resolve().then(tick).catch(error => {
      lastError = error instanceof Error ? error.message : String(error)
    }).then(() => storage.recordEnrichmentError(lastError)).catch(error => {
      lastError = `富化状态记录失败：${error instanceof Error ? error.message : String(error)}`
      ctx.logger('data-access-server').error(lastError)
    }).finally(() => { running = undefined })
    return running
  }
  refresh()
  const timer = setInterval(refresh, interval)
  timer.unref()
  const stop = async () => { clearInterval(timer); await running }
  ctx.effect(() => stop)
  return { lastError: () => lastError }
}
