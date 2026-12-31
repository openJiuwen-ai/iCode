// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TelemetryRecord } from '../../telemetry/contracts/evidence.js'

export async function readObservationSnapshot(file: string): Promise<TelemetryRecord[]> {
  const manifest = JSON.parse(await readFile(`${file}.telemetry-index.json`, 'utf8'))
  if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.segments)) throw new Error('invalid observation snapshot')
  const records: TelemetryRecord[] = []
  for (const segment of manifest.segments) {
    const bytes = await readFile(join(`${file}.telemetry-segments`, `${segment.sha256}.json`))
    if (createHash('sha256').update(bytes).digest('hex') !== segment.sha256) throw new Error('observation snapshot integrity check failed')
    const selected = new Set(segment.entries.map((entry: { key: string }) => entry.key))
    const values = (JSON.parse(bytes.toString('utf8')) as TelemetryRecord[]).filter(record => selected.has(createHash('sha256')
      .update(JSON.stringify([record.nodeId, record.traceId, record.spanId, record.kind ?? 'span', record.name, record.startedAt])).digest('hex')))
    if (values.length !== selected.size) throw new Error('observation snapshot index differs from records')
    records.push(...values)
  }
  return records
}
