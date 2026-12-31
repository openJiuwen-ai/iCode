// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import { checkedTelemetryRecord, safeAttributes, safeText } from '../../observability/telemetry/src/telemetry-record.js'
import { evidenceOperations } from '../../observability/diagnostics/src/observability/index.js'

const maxBytes = 256 * 1024
const maxFiles = 32

export async function archiveEvidence(directory: string, context: {
  run: string; attempt: string; invocation: string; scenario: string
  traceIds: string[]; operationIds: string[]; startedAt: string
}, records: TelemetryRecord[], logs: string[] = []) {
  await mkdir(directory, { recursive: true })
  const exact: TelemetryRecord[] = []
  const surrounding: TelemetryRecord[] = []
  let dropped = Math.max(0, records.length - 200)
  const clean = (record: TelemetryRecord): TelemetryRecord => {
    const r = checkedTelemetryRecord(record)
    return { ...r, name: safeText(r.name, 128), attributes: safeAttributes(r.attributes),
      ...(r.error ? { error: { type: safeText(r.error.type, 256), message: safeText(r.error.message, 4096) } } : {}),
      ...(r.events ? { events: r.events.map(e => ({ ...e, name: safeText(e.name, 128), attributes: safeAttributes(e.attributes) })) } : {}),
      ...(r.breadcrumbs ? { breadcrumbs: r.breadcrumbs.map(s => safeText(s, 512)) } : {}),
    }
  }
  const payload = { schema: 1, id: randomUUID(), context,
    exact, surrounding, logs: logs.slice(-20).map(s => safeText(s, 512)),
    gaps: { dropped, logsDropped: Math.max(0, logs.length - 20), preciseAssociationMissing: context.traceIds.length === 0 && context.operationIds.length === 0 },
    archivedAt: new Date().toISOString() }
  for (const record of records.slice(-200)) {
    const cleaned = clean(record)
    const target = context.traceIds.includes(record.traceId) || Boolean(record.operationId && context.operationIds.includes(record.operationId)) ? exact : surrounding
    target.push(cleaned)
    if (Buffer.byteLength(JSON.stringify(payload)) > maxBytes) { target.pop(); dropped++ }
  }
  payload.gaps.dropped = dropped
  const data = JSON.stringify(payload)
  if (Buffer.byteLength(data) > maxBytes) throw new Error('evidence context exceeds archive quota')
  for (let slot = 0; slot < maxFiles; slot++) {
    const path = join(directory, `${slot}.json`)
    try {
      await writeFile(path, data, { flag: 'wx', signal: AbortSignal.timeout(1000) })
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('evidence archive quota reached (32 files)')
}

export async function readEvidence(path: string) {
  if ((await stat(path)).size > maxBytes) throw new Error('evidence archive exceeds quota')
  const payload = JSON.parse(await readFile(path, 'utf8'))
  if (payload.schema !== 1 || !Array.isArray(payload.exact) || !Array.isArray(payload.surrounding)) throw new Error('invalid evidence archive')
  const records = payload.exact.map((value: unknown) => checkedTelemetryRecord(value)) as TelemetryRecord[]
  return { ...payload, operations: evidenceOperations(records) }
}
