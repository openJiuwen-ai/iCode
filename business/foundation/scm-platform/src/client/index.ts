// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export default function scmPlatformClient(ctx: Context) {
  ctx.provide('scm-platform', {
    version,
    health: () => true,
    async call() {
      throw new Error('scm-platform 客户端暂无命令')
    },
  })
}
