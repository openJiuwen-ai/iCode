// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

type Collection = { users: number; files: Map<string, TelemetryRecord[]>; scanning?: Promise<void>; abort: AbortController }
const collections = new Map<string, Collection>()

function scan(directory: string, collection: Collection): Promise<void> {
  if (collection.scanning) return collection.scanning
  collection.scanning = (async () => {
    let files: string[]
    try { files = await fs.readdir(directory) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      files = []
    }
    const published = new Set(files.filter(file => /^management-[a-f0-9-]{36}\.ndjson$/.test(file)))
    for (const file of collection.files.keys()) if (!published.has(file)) collection.files.delete(file)
    const pending = [...published].filter(file => !collection.files.has(file))
    let next = 0
    await Promise.all(Array.from({ length: Math.min(8, pending.length) }, async () => {
      for (;;) {
        const file = pending[next++]
        if (!file) return
        let text: string
        try { text = await fs.readFile(join(directory, file), { encoding: 'utf8', signal: collection.abort.signal }) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        collection.files.set(file, text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
      }
    }))
  })().finally(() => { collection.scanning = undefined })
  return collection.scanning
}

async function collect(directory: string, collection: Collection, signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    scan(directory, collection).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
  signal.throwIfAborted()
}

export async function publishedOperation(directory: string, expected: { traceId: string; name: string; componentId: string }, timeoutMs = 2_000): Promise<TelemetryRecord[]> {
  const signal = AbortSignal.timeout(timeoutMs)
  let collection = collections.get(directory)
  if (!collection) {
    collection = { users: 0, files: new Map(), abort: new AbortController() }
    collections.set(directory, collection)
  }
  collection.users++
  try {
    for (;;) {
      await collect(directory, collection, signal)
      const records = [...collection.files.values()].flatMap(records => records.filter(record => record.traceId === expected.traceId))
      const spans = records.filter(record => record.kind === 'span' && record.name === expected.name && record.componentId === expected.componentId)
      if (spans.length > 1) throw new Error(`ambiguous published operation: ${expected.name}`)
      if (spans.length === 1) return records
      await delay(10, undefined, { signal })
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`missing published operation: ${expected.componentId}/${expected.name} traceId=${expected.traceId}`, { cause: error })
    throw error
  } finally {
    if (--collection.users === 0) {
      collections.delete(directory)
      collection.abort.abort()
      collection.files.clear()
    }
  }
}
