// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'

declare const FIXTURE_VERSION: string
export const version = FIXTURE_VERSION

export default function platformFixture(ctx: Context) {
  ctx.provide('test-platform-startup', {
    version,
    health: () => true,
    call(input: { action?: string }) {
      if (input?.action !== 'fixture-status') throw new Error('Unsupported platform fixture call')
      return { fixture: 'test-platform-startup', version }
    },
  })
}
