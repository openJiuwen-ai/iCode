// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Flow } from '../../../../../engineering/testing/flow-test.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

export function processTrace(flow: Flow, root: string, expected: {
  name: string; componentId?: string; attributes?: Record<string, string>; terminal: 'ok' | 'error';
  traceparent?: string
  parentOperations?: Array<{ name: string; componentId: string }>
  checkpoints: Record<string, { event: string; attributes?: Record<string, string | number | boolean> }>
}) {
  const incoming = expected.traceparent?.match(/^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/)
  const traceId = incoming?.[1] ?? randomBytes(16).toString('hex')
  const spanId = incoming?.[2] ?? randomBytes(8).toString('hex')
  const env = { ...process.env, ICODE_INSTALL_TRACEPARENT: `00-${traceId}-${spanId}-01` }
  let records: TelemetryRecord[] = []
  const matches = (record: TelemetryRecord) => record.kind === 'span' && record.name === expected.name
    && Object.entries(expected.attributes ?? {}).every(([key, value]) => record.attributes?.[key] === value)
  const operation = flow.operation({ ...expected, componentId: expected.componentId ?? 'cli', parent: () => {
      const child = records.find(matches)
      if (!child) return undefined
      const immediate = child.parentSpanId
      let parentId = immediate
      for (const item of [...(expected.parentOperations ?? [])].reverse()) {
        const parent = records.find(record => record.kind === 'span' && record.spanId === parentId && record.name === item.name && record.componentId === item.componentId)
        if (!parent) throw new Error(`invalid process Trace parent: ${item.componentId}/${item.name}; span=${parentId ?? 'missing'}`)
        parentId = parent.parentSpanId
      }
      if (parentId !== spanId) throw new Error(`process Trace does not reach injected parent: expected=${spanId}; actual=${parentId ?? 'missing'}`)
      return { traceId, spanId: immediate! }
    },
    operationId: () => records.find(matches)?.operationId,
    read: () => records })
  return { env, operation,
    async collect() {
      const directory = join(root, 'logs/operations')
      const deadline = Date.now() + 2_000
      let spans: TelemetryRecord[] = []
      do {
        records = (await Promise.all(((await readdir(directory)).filter(file => file.endsWith('.ndjson'))).map(async file =>
          (await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))))
          .flat().filter(record => record.traceId === traceId)
        spans = records.filter(matches)
        if (spans.length || Date.now() >= deadline) break
        await new Promise(resolveWait => setTimeout(resolveWait, 20))
      } while (true)
      if (spans.length !== 1) throw new Error(`expected exactly one request-scoped ${expected.name} span; received ${spans.length}`)
    },
  }
}
