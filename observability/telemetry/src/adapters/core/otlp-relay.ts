// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createNodeOtlpBudget } from '../../node-otlp-budget.js'
import { gzipSync } from 'node:zlib'

type Signal = 'traces' | 'logs'
type Batch = { signal: Signal; lane: number; resources: unknown[]; records: number; entry: boolean; inputs: number; deadline: number; started: boolean; work: Promise<void> }

export function createOtlpRelay(controlUrl?: string, credential?: string, maxPending = 16, budget = createNodeOtlpBudget()) {
  const pending = new Set<Batch>()
  const tails = new Map<Signal, Batch>()
  const health = { accepted: 0, forwarded: 0, failed: 0, timedOut: 0, dropped: 0, lastError: null as string | null }
  return {
    health,
    get size() { return pending.size },
    async settle() { await Promise.all([...pending].map(batch => batch.work)) },
    enqueue(body: Buffer, signal: Signal) {
      const key = signal === 'traces' ? 'resourceSpans' : 'resourceLogs'
      const scopeKey = signal === 'traces' ? 'scopeSpans' : 'scopeLogs'
      const recordKey = signal === 'traces' ? 'spans' : 'logRecords'
      const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      const resources = payload[key]
      if (!Array.isArray(resources)) throw new Error('invalid OTLP resource batch')
      let records = 0
      let entry = false
      for (const resource of resources) {
        const scopes = resource?.[scopeKey]
        if (!Array.isArray(scopes)) throw new Error('invalid OTLP scopes')
        for (const scope of scopes) {
          if (!Array.isArray(scope?.[recordKey])) throw new Error('invalid OTLP records')
          records += scope[recordKey].length
          if (signal === 'traces' && !entry) {
            entry = scope[recordKey].some((span: { attributes?: unknown }) => Array.isArray(span?.attributes)
              && span.attributes.some(attr => attr?.key === 'entry.scope' && attr.value?.stringValue === 'task'))
          }
        }
      }
      if (records > 100) throw new Error('OTLP batch exceeds 100 records')
      if (body.length > 1_048_576) throw new Error('OTLP payload exceeds 1 MiB')
      health.accepted++
      if (!controlUrl || !credential) {
        health.dropped++
        health.lastError = 'Control relay is not configured'
        return
      }
      const previous = tails.get(signal)
      if (previous && !previous.started && records > 0 && previous.records > 0 && previous.records + records <= 100) {
        const merged = [...previous.resources, ...resources]
        const bytes = Buffer.byteLength(JSON.stringify({ [key]: merged }))
        if (bytes <= 1_048_576) {
          previous.resources = merged
          previous.records += records
          previous.entry ||= entry
          previous.inputs++
          return
        }
      }
      if (pending.size >= maxPending) {
        health.dropped++
        health.lastError = 'OTLP relay queue is full'
        return
      }
      const lanes = [0, 1].map(lane => [...pending].filter(batch => batch.signal === signal && batch.lane === lane))
      const lane = lanes[0]!.length <= lanes[1]!.length ? 0 : 1
      const predecessor = lanes[lane]!.at(-1)
      const batch: Batch = { signal, lane, resources, records, entry, inputs: 1, deadline: performance.now() + 2_000, started: false, work: Promise.resolve() }
      batch.work = (async () => {
        await Promise.all([predecessor?.work, records > 0 && records < 100
          ? new Promise<void>(resolve => setTimeout(resolve, budget.collectionMs())) : undefined])
        batch.started = true
        const remaining = Math.floor(batch.deadline - performance.now())
        try {
          if (remaining <= 0) throw new DOMException('OTLP relay deadline elapsed', 'TimeoutError')
          const refusal = budget.admit(batch.entry)
          if (refusal) {
            health.failed += batch.inputs
            health.lastError = refusal
            return
          }
          const compressed = gzipSync(Buffer.from(JSON.stringify({ [key]: batch.resources }), 'utf8'))
          const response = await fetch(`${controlUrl.replace(/\/$/, '')}/api/node/otlp/v1/${signal}`, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(remaining),
            headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
            body: new Uint8Array(compressed),
          })
          if (response.ok) health.forwarded += batch.inputs
          else {
            health.failed += batch.inputs
            budget.rejected(response.status, response.headers.get('retry-after'))
            health.lastError = `Control OTLP receiver returned HTTP ${response.status}`
          }
          await response.body?.cancel()
        } catch (error) {
          health.failed += batch.inputs
          if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) health.timedOut += batch.inputs
          health.lastError = 'Control OTLP relay request failed or timed out'
        } finally {
          pending.delete(batch)
          if (tails.get(signal) === batch) tails.delete(signal)
        }
      })()
      pending.add(batch)
      tails.set(signal, batch)
    },
  }
}
