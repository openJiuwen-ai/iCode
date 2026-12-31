// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../testing/flow-test.js'
import { controlComponentCapacity } from '../../../../console/tests/support/capacity/control-component-capacity.js'
import { measure } from '../../../testing/platform-performance/metrics.js'
let referenceThroughput: number | undefined
for (const mode of ['off', 'on', 'fault'] as const) flowTest(`P01 P02 mixed deployment heartbeat history and recovery baseline ${mode}`, { category: 'business', timeout: 180_000 }, async flow => {
  const result = await measure(`P01-mixed-${mode}`, () => controlComponentCapacity(flow, mode, true))
  if (mode === 'off') referenceThroughput = result!.throughput
  else await flow.precondition('observation overhead preserves the fixed throughput budget', async (assert: Assertions) => {
    assert.ok(referenceThroughput !== undefined); assert.ok(result!.throughput >= referenceThroughput! * .9, 'P01 throughput declined by more than 10%')
  })
})
