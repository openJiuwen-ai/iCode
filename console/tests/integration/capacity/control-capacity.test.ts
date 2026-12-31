// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'


for (const mode of ['off', 'on', 'fault']) flowTest(`Control capacity probe preserves business state with observation ${mode}`, { category: 'business', timeout: 40_000 }, async flow => {
  let records: TelemetryRecord[] = []
  const operation = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'control.http.request')?.operationId,
    checkpoints: { result: { event: 'control.heartbeat.selection', attributes: { desired: 0 } } },
  })
  await operation.checkpoint('result', async (assert: Assertions) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'console/tests/integration/capacity/control-capacity.ts', `--observe=${mode}`], { timeout: 30_000 })
    const result = JSON.parse(stdout)
    records = result.traceRecords
    assert.equal(result.observationMode, mode)
    assert.equal(result.observationStorage.queued, 0)
    if (mode === 'on') assert.ok(result.observationStorage.lastSavedAt)
    if (mode === 'fault') {
      assert.ok(result.observationStorage.dropped > 0)
      assert.equal(result.observationStorage.lastSavedAt, null)
    }
    assert.deepEqual(result.verifiedBusinessState, { updatedNodes: 10, unchangedHistory: 100_000 })
    assert.equal(result.observationStorage.evidenceGap, mode === 'fault')
    if (mode === 'on') assert.ok(result.producer.delivered > 0)
    if (mode === 'fault') assert.ok(result.observationStorage.saveFailures > 0)
    assert.equal(result.devices, 1000)
    assert.equal(result.history, 100_000)
    assert.equal(result.completed, 10)
    assert.equal(result.failed, 0)
    assert.ok(Number.isFinite(result.heartbeatMs.p999) && result.heartbeatMs.p999 >= result.heartbeatMs.p99)
    assert.ok(Number.isFinite(result.fleetQueryMs.p999) && result.fleetQueryMs.p999 >= result.fleetQueryMs.p99)
    assert.ok(Number.isFinite(result.eventLoopP999Ms) && result.eventLoopP999Ms >= result.eventLoopP99Ms)
    assert.ok(Math.abs(result.cpuUserMs + result.cpuSystemMs - result.cpuMs) < .001)
    assert.ok(Number.isInteger(result.gc.count) && result.gc.count >= 0 && result.gc.totalMs >= 0)
    if (result.gc.count) {
      assert.ok(result.gc.pauseMs.p999 >= result.gc.pauseMs.p99 && result.gc.pauseMs.p999 <= result.gc.totalMs)
    } else {
      assert.equal(result.gc.pauseMs, null)
      assert.equal(result.gc.totalMs, 0)
    }
    assert.ok(result.committedRecoveryMs < 10_000)
  })
})
