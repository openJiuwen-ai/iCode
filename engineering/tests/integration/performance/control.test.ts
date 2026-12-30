// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { caseTest } from '../../../testing/flow-test.js'
import { measure, atomicJson } from '../../../testing/platform-performance/metrics.js'

let offThroughput: number | undefined
for (const mode of ['off', 'on', 'fault']) caseTest(`P01 sustained Control heartbeat baseline observation ${mode}`, {
  category: 'harness', reason: 'Measures the existing real Control capacity program and retains its native result and production Trace evidence.', timeout: 180_000,
}, async () => {
  await measure(`P01-${mode}`, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'console/tests/integration/capacity/control-capacity.ts', '--sustained', '--cycles=1', `--observe=${mode}`], { timeout: 150_000, maxBuffer: 32 * 1024 * 1024 })
    const result = JSON.parse(stdout)
    await atomicJson(`${process.env.ICODE_TEST_EVIDENCE_DIR}/P01-native-${mode}.json`, result)
    assert.equal(result.completed, 1000); assert.equal(result.failed, 0); assert.equal(result.missed, 0)
    assert.ok(result.recoveryMs <= 10_000); assert.ok(result.committedRecoveryMs <= 10_000)
    assert.ok(result.fiveSecondHeartbeatMs.length > 0)
    for (const window of result.fiveSecondHeartbeatMs.slice(0, 1)) {
      assert.ok(window.completed > 0)
      assert.ok(window.p95 <= 75, 'P01 initial five-second window P95 exceeds 75ms')
      assert.ok(window.p99 <= 150, 'P01 initial five-second window P99 exceeds 150ms')
    }
    if (mode === 'off') offThroughput = result.throughput
    else { assert.ok(offThroughput !== undefined); assert.ok(result.throughput >= offThroughput * .9, 'P01 throughput declined by more than 10%') }
    return { ...result, coverage: '1000-device heartbeats and 100k history; coordinated deployment overlap covered by separate existing capacity contracts, not a mixed-load latency result' }
  })
})
