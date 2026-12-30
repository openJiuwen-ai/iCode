// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { PlatformUpdateInput } from './contract.js'

declare const FIXTURE_VERSION: string
export const version = FIXTURE_VERSION

export default function platformUpdateFixture(ctx: Context) {
  ctx.provide('test-platform-update', {
    version, health: () => true,
    call(input: PlatformUpdateInput) {
      if (!input?.tool) throw new Error('platform fixture command is required')
      return { managed: true, version }
    },
  })
}
