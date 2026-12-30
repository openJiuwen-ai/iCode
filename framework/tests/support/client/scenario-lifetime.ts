// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TestContext } from 'node:test'

export function runClientScenario(t: Pick<TestContext, 'after'>, body: () => Promise<void>): Promise<void> {
  const completion = Promise.resolve().then(body)
  t.after(() => completion)
  return completion
}
