// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginConfig } from '../../../framework/shared/plugin-contracts/client-service.js'
import { componentId } from './contract.js'

declare const BUNDLE_VERSION: string
declare const LOCAL_TEST_SERVICE_URL: string
export const version = BUNDLE_VERSION

export default function localTestUsers(ctx: Context, config: ClientPluginConfig) {
  if (config.launcher?.profile !== 'source' || config.businessUrl !== LOCAL_TEST_SERVICE_URL) throw new Error('Test-user switching is restricted to its configured source development instance')
  ctx.provide(componentId, { version, health: () => true, async call(input: { action?: string }) {
    if (input?.action !== 'status') throw new Error('Unsupported test-user command')
    return { available: true }
  } })
}
