// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
declare const FIXTURE_VERSION: string
export const version = FIXTURE_VERSION
export default function platformServiceFixture(ctx: Context) {
  ctx.provide('test-platform-service', {
    version, health: () => true,
    call(input: { action?: string }) {
      if (input?.action !== 'fixture-status') throw new Error('Unsupported Service fixture call')
      return { fixture: 'test-platform-service', version }
    },
  })
}
