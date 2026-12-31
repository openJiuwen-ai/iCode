// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '@icode-teams/plugin-sdk/host'
import {
  SESSION_MANAGEMENT_COMPONENT_ID,
  SESSION_MANAGEMENT_SERVER_ACTIONS,
  SESSION_MANAGEMENT_SERVER_COMPONENT_ID,
} from '../contract.js'

const VALID_ACTIONS = new Set<string>(SESSION_MANAGEMENT_SERVER_ACTIONS)

export function isSessionManagementServerAction(action: string): boolean {
  return VALID_ACTIONS.has(action)
}

export function observeSessionManagement<T>(
  observe: ObserveService,
  version: string,
  action: string,
  body: () => Promise<T>,
): Promise<T> {
  if (!VALID_ACTIONS.has(action)) throw new Error('invalid session-management action')
  return observe.run(
    `session-management.server.${action}`,
    {
      componentId: SESSION_MANAGEMENT_SERVER_COMPONENT_ID,
      version,
      'business.scope': SESSION_MANAGEMENT_COMPONENT_ID,
      'component.role': 'server',
      'release.id': `${SESSION_MANAGEMENT_COMPONENT_ID}@${version}`,
    },
    async operation => {
      const result = await body()
      const record = result && typeof result === 'object' ? result as Record<string, unknown> : {}
      operation.result({ outcome: typeof record.outcome === 'string' ? record.outcome : 'ok' })
      return result
    },
  )
}
