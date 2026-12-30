// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { EvidenceAttributes, ObserveService } from '../../../../shared/plugin-contracts/observation.js'

const windowMs = 60_000
const maxKeys = 512
const maxDetails = 16
const detailsPerKey = 2

export class CallSample {
  #remainingFields = 256
  #remainingCharacters = 16_384
  inputBytes?: number
  outputBytes?: number
  queries = 0
  queryErrors = 0
  rows = 0
  maxRows = 0
  estimatedBytes = 0
  estimateTruncated = false
  maxWaitMs?: number
  peakHeapBytes?: number

  heap(bytes: number) { this.peakHeapBytes = Math.max(this.peakHeapBytes ?? 0, bytes) }
  wait(ms: number) { this.maxWaitMs = Math.max(this.maxWaitMs ?? 0, ms) }
  queryError() { this.queries++; this.queryErrors++ }
  query(rows: readonly Record<string, unknown>[], waitMs?: number) {
    if (waitMs !== undefined) this.wait(waitMs)
    this.queries++
    this.rows += rows.length
    this.maxRows = Math.max(this.maxRows, rows.length)
    if (!rows.length) return
    if (this.queries > 32 || !this.#remainingFields) { this.estimateTruncated = true; return }
    const samples = Math.min(rows.length, 4)
    if (samples < rows.length) this.estimateTruncated = true
    let bytes = 0
    for (let i = 0; i < samples; i++) {
      const row = rows[Math.floor(i * rows.length / samples)]
      let fields = 0
      for (const key in row) {
        if (++fields > 32 || !this.#remainingFields) { this.estimateTruncated = true; break }
        this.#remainingFields--
        const value = Object.getOwnPropertyDescriptor(row, key)?.value
        if (typeof value === 'string') {
          if (value.length > 1024 || value.length > this.#remainingCharacters) {
            this.estimateTruncated = true
            bytes += value.length
          } else {
            this.#remainingCharacters -= value.length
            bytes += Buffer.byteLength(value)
          }
        } else if (typeof value === 'number' || typeof value === 'bigint') bytes += 8
        else if (typeof value === 'boolean') bytes++
        else if (value instanceof Uint8Array) bytes += value.byteLength
        else if (value !== null) this.estimateTruncated = true
      }
    }
    this.estimatedBytes += Math.round(bytes * rows.length / samples)
  }
}

export interface ResourceTransfer {
  inputBytes: number
  finish?: (outputBytes: number | undefined, failed: boolean) => void
}

interface Labels { componentId: string; version: string; action: string }
interface Bucket {
  labels: Labels
  inFlight: number
  details: number
  totals: ReturnType<typeof totals>
}

function totals(inFlight = 0) {
  return {
    count: 0, errors: 0, totalMs: 0, maxMs: 0, maxInFlight: inFlight,
    queries: 0, queryErrors: 0, rows: 0, maxRows: 0, estimatedBytes: 0,
    estimateTruncated: false, inputBytes: undefined as number | undefined,
    outputBytes: undefined as number | undefined, maxWaitMs: undefined as number | undefined,
    peakHeapBytes: undefined as number | undefined, dropped: 0,
  }
}

function reasonOf(sample: CallSample, failed: boolean, elapsed: number) {
  if (failed) return 'error'
  if (sample.queryErrors) return 'query-error'
  if (sample.maxRows >= 1000) return 'large-query'
  if (Math.max(sample.inputBytes ?? 0, sample.outputBytes ?? 0) >= 1_048_576) return 'large-payload'
  if (elapsed >= 1000) return 'slow'
}

export class ResourceMeter {
  private readonly buckets = new Map<string, Bucket>()
  private readonly timer: NodeJS.Timeout
  private readonly sampler: NodeJS.Timeout
  private start = Date.now()
  private peakRssBytes = 0
  private details = 0
  private closed = false
  deliveryErrors = 0

  constructor(private readonly observe: Pick<ObserveService, 'event'>) {
    this.timer = setInterval(() => this.flush(), windowMs).unref()
    this.sampler = setInterval(() => {
      if (this.buckets.size) this.sampleRss()
    }, 250).unref()
  }

  private sampleRss() {
    const rss = process.memoryUsage.rss()
    this.peakRssBytes = Math.max(this.peakRssBytes, rss)
    return rss
  }

  private bucket(componentId: string, version: string, action: string) {
    const key = JSON.stringify([componentId, version, action])
    let bucket = this.buckets.get(key)
    if (bucket) return bucket
    const full = this.buckets.size >= maxKeys
    if (full) {
      const overflow = this.buckets.get('overflow')
      if (overflow) return overflow
    }
    const labels = full ? { componentId: 'unattributed', version: 'unknown', action: '__overflow' } : { componentId, version, action }
    bucket = { labels, inFlight: 0, details: 0, totals: totals() }
    this.buckets.set(full ? 'overflow' : key, bucket)
    return bucket
  }

  async run<T>(componentId: string, version: string, action: string, work: (sample: CallSample) => Promise<T>, transfer?: ResourceTransfer): Promise<T> {
    const bucket = this.bucket(componentId, version, action)
    const sample = new CallSample()
    sample.inputBytes = transfer?.inputBytes
    const started = Date.now()
    const inFlight = ++bucket.inFlight
    bucket.totals.maxInFlight = Math.max(bucket.totals.maxInFlight, inFlight)
    const finish = (failed: boolean) => {
      bucket.inFlight--
      const end = Date.now()
      const elapsed = Math.max(end - started, 0)
      const sum = bucket.totals
      sum.count++
      if (failed) sum.errors++
      sum.totalMs += elapsed
      sum.maxMs = Math.max(sum.maxMs, elapsed)
      sum.queries += sample.queries
      sum.queryErrors += sample.queryErrors
      sum.rows += sample.rows
      sum.maxRows = Math.max(sum.maxRows, sample.maxRows)
      sum.estimatedBytes += sample.estimatedBytes
      sum.estimateTruncated ||= sample.estimateTruncated
      if (sample.inputBytes !== undefined) sum.inputBytes = (sum.inputBytes ?? 0) + sample.inputBytes
      if (sample.outputBytes !== undefined) sum.outputBytes = (sum.outputBytes ?? 0) + sample.outputBytes
      if (sample.maxWaitMs !== undefined) sum.maxWaitMs = Math.max(sum.maxWaitMs ?? 0, sample.maxWaitMs)
      if (sample.peakHeapBytes !== undefined) sum.peakHeapBytes = Math.max(sum.peakHeapBytes ?? 0, sample.peakHeapBytes)
      const reason = reasonOf(sample, failed, elapsed)
      if (reason && this.details < maxDetails && bucket.details < detailsPerKey) {
        bucket.details++
        this.details++
        this.emit('resource.anomaly', {
          ...bucket.labels, ...sample, reason, start: new Date(started).toISOString(), end: new Date(Math.max(started, end)).toISOString(),
          count: 1, errors: Number(failed), totalMs: elapsed, maxMs: elapsed, maxInFlight: inFlight,
          peakRssBytes: this.sampleRss(),
        })
      } else if (reason) sum.dropped++
      if (this.closed) this.flush()
    }
    if (transfer) {
      transfer.finish = (bytes, failed) => {
        transfer.finish = undefined
        sample.outputBytes = bytes
        finish(failed)
      }
    }
    try {
      const result = await work(sample)
      if (!transfer) finish(false)
      return result
    } catch (error) {
      if (transfer?.finish) transfer.finish = AsyncLocalStorage.bind(transfer.finish)
      else finish(true)
      throw error
    }
  }

  private emit(name: string, attributes: EvidenceAttributes) {
    try { this.observe.event(name, attributes) }
    catch { this.deliveryErrors++ }
  }

  flush() {
    const now = Date.now()
    if (this.buckets.size) this.sampleRss()
    const start = new Date(this.start).toISOString()
    const end = new Date(Math.max(now, this.start)).toISOString()
    for (const [key, bucket] of this.buckets) {
      if (bucket.totals.count) this.emit('resource.window', {
        ...bucket.labels, ...bucket.totals, start, end, peakRssBytes: this.peakRssBytes,
      })
      if (!bucket.inFlight) this.buckets.delete(key)
      else { bucket.totals = totals(bucket.inFlight); bucket.details = 0 }
    }
    this.start = now
    this.details = 0
    this.peakRssBytes = 0
  }

  close() {
    clearInterval(this.timer)
    clearInterval(this.sampler)
    this.closed = true
    this.flush()
  }
}
