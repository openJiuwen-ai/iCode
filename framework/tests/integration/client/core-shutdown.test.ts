// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCore } from '../../../client/core/src/runtime.js'

for (const finish of [true, false]) flowTest(`Core shutdown ${finish ? 'delivers an accepted management response' : 'bounds a stalled management response'}`, { category: 'business',  timeout: 8_000 }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-shutdown-'))
  const records: TelemetryRecord[] = []
  const core = await startCore({ port: 0, credential: 'shutdown-test', dataDir, recordTelemetry(record) { records.push(record) } })
  const draining = bindObservedOperation(flow, () => records, { name: 'core.http.drain', componentId: 'client-core', terminal: 'ok', checkpoints: { drained: { event: 'core.http.drained', attributes: { forced: !finish, graceMs: 1_000 } } } })
  const body = JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ spans: [] }] }] })
  const accepted = request(`http://127.0.0.1:${core.port}/api/otlp/v1/traces`, { method: 'POST', headers: {
    authorization: 'Bearer shutdown-test', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), connection: 'close', expect: '100-continue',
  } })
  const result = new Promise<number | Error>(resolve => {
    accepted.on('response', response => { response.resume(); response.on('end', () => resolve(response.statusCode!)) })
    accepted.on('error', resolve)
  })
  try {
    accepted.flushHeaders()
    await once(accepted, 'continue')
    accepted.write('{')
    const started = Date.now()
    const closing = draining.run(() => core.close())
    if (finish) accepted.end(body.slice(1))
    const response = await result
    await closing
    const elapsed = Date.now() - started
    await draining.checkpoint('drained', (assert: Assertions) => {
      if (finish) assert.equal(response, 200)
      else {
        assert.ok(response instanceof Error)
        assert.ok(elapsed >= 900, 'shutdown allows its response grace interval before aborting')
        assert.ok(elapsed < 5_000, 'HTTP shutdown leaves time inside the supervisor process deadline')
      }
    })
  } finally {
    accepted.destroy()
    await core.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
