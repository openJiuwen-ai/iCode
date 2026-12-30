// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import { SharedSessionError } from '@icode-teams/internal-session-ui/session-sharing'
import {
  SESSION_MANAGEMENT_COMPONENT_ID,
  SESSION_MANAGEMENT_SERVER_COMPONENT_ID,
} from '../contract.js'
import { isSessionManagementServerAction, observeSessionManagement } from './observe.js'
import { SessionManagementService } from './service.js'

declare const BUNDLE_VERSION: string

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.0.0-dev'

export default async function sessionManagementServer(ctx: Context, config: ServerPluginConfig): Promise<void> {
  if (!config.database) {
    throw new Error('Session management server requires host database capability')
  }
  const database = config.database
  const service = new SessionManagementService(database, config.hasPeerPlugin)
  await service.initialize()
  ctx.provide(SESSION_MANAGEMENT_SERVER_COMPONENT_ID, {
    version,
    async health() {
      await database.query('SELECT 1')
      return true
    },
    async managementSnapshot() {
      const counts = await service.counts()
      return {
        componentId: SESSION_MANAGEMENT_SERVER_COMPONENT_ID,
        featureId: SESSION_MANAGEMENT_COMPONENT_ID,
        version,
        state: 'ready',
        counts,
      }
    },
    async call(
      value: unknown,
      principal?: BusinessPrincipal,
      callPlugin?: CallBusinessPlugin,
      caller?: PluginCaller,
    ): Promise<unknown> {
      const action = value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>).action
        : undefined
      if (typeof action !== 'string' || !isSessionManagementServerAction(action)) {
        throw new SharedSessionError('invalid-input', 'unknown session-management action', 400)
      }
      return await observeSessionManagement(ctx.observe, version, action, () =>
        service.call(value, principal, callPlugin, caller))
    },
  })
}
