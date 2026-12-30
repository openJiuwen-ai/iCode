// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'

import { holdTimeout } from '../../../testing/async.js'

caseTest('controlled timeout advances only an armed, non-cancelled timer', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async t => {
  const expire = holdTimeout(t, 60_001)
  const events: string[] = []
  const cancelled = setTimeout(() => events.push('cancelled'), 60_001)
  clearTimeout(cancelled)
  setTimeout(() => events.push('expired'), 60_001)
  await expire.armed()
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  assert.deepEqual(events, [])
  await expire()
  assert.deepEqual(events, ['expired'])
})
