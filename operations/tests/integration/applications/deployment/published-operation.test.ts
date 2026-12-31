// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { publishedOperation } from '../../../support/applications/deployment/published-operation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

const record = (index: number): TelemetryRecord => ({ kind: 'span', traceId: index.toString(16).padStart(32, '0'), spanId: index.toString(16).padStart(16, '0'),
  name: 'control.http.request', componentId: 'teams-server', nodeId: 'server', version: '1', status: 'ok', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() })
const publish = (directory: string, value: TelemetryRecord) => fs.writeFile(join(directory, `management-${randomUUID()}.ndjson`), JSON.stringify(value) + '\n')

caseTest('concurrent operation collectors share bounded journal reads and keep exact request identities', { category: 'trace-contract', reason: 'Evidence collection must not multiply disk reads by fleet concurrency.' }, async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'operation-collect-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const records = Array.from({ length: 64 }, (_, index) => record(index + 1))
  await Promise.all(records.map(value => publish(directory, value)))
  const readFile = fs.readFile
  let reads = 0, active = 0, peak = 0
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (!String(args[0]).startsWith(directory + sep)) return readFile(...args)
    reads++; active++; peak = Math.max(peak, active)
    try { return await readFile(...args) } finally { active-- }
  })
  const results = await Promise.all(records.slice(0, 16).map(value => publishedOperation(directory, value)))
  assert.deepEqual(results, records.slice(0, 16).map(value => [value]))
  assert.equal(reads, 64, 'each immutable journal is read once across all concurrent collectors')
  assert.ok(peak <= 8)
  await publishedOperation(directory, records[0]!)
  assert.equal(reads, 128, 'a new collection must read fresh evidence after the previous readers finish')
})

caseTest('one operation collection deadline does not cancel another request waiting for publication', { category: 'trace-contract', reason: 'Concurrent request deadlines and publication identities remain independent.' }, async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'operation-deadline-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const wanted = record(2)
  const longer = publishedOperation(directory, wanted)
  await assert.rejects(publishedOperation(directory, record(1), 30), /missing published operation/)
  await publish(directory, wanted)
  assert.deepEqual(await longer, [wanted])
})

caseTest('operation collection rejects ambiguous and corrupt evidence without retaining it across calls', { category: 'trace-contract', reason: 'Sharing reads must not hide invalid or duplicate journals.' }, async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'operation-invalid-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const wanted = record(1)
  await publish(directory, wanted); await publish(directory, wanted)
  await assert.rejects(publishedOperation(directory, wanted), /ambiguous published operation/)
  await fs.rm(directory, { recursive: true }); await fs.mkdir(directory)
  await fs.writeFile(join(directory, `management-${randomUUID()}.ndjson`), '{broken')
  await assert.rejects(publishedOperation(directory, wanted), SyntaxError)
})

caseTest('operation collection exposes filesystem errors instead of treating them as absent evidence', { category: 'trace-contract', reason: 'Only journal creation and retention ENOENT races permit polling.' }, async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'operation-read-error-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const wanted = record(1)
  await publish(directory, wanted)
  const failure = Object.assign(new Error('read denied'), { code: 'EACCES' })
  const readFile = fs.readFile
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (String(args[0]).startsWith(directory + sep)) throw failure
    return readFile(...args)
  })
  await assert.rejects(publishedOperation(directory, wanted), error => error === failure)
})
