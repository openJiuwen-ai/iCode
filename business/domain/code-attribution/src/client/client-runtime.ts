// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CodeAttributionCommand } from '../contract.js'

export const COMPONENT_ID = 'code-attribution'
export const SERVER_COMPONENT_ID = 'code-attribution-server'
export const BUSINESS_SCOPE = 'code-attribution'

export const DEFAULT_FLUSH_BUDGET_MS = 15_000

export const operationOf = (command: CodeAttributionCommand): string => {
  switch (command.action) {
    case 'status': return 'code-attribution.client.status'
    case 'config.get': return 'code-attribution.client.config.get'
    case 'config.set': return 'code-attribution.client.config.set'
    case 'gitAi.inspect': return 'code-attribution.client.gitAi.inspect'
    case 'gitAi.install': return 'code-attribution.client.gitAi.install'
    case 'gitAi.hooks.install': return 'code-attribution.client.gitAi.hooks.install'
    case 'gitAi.hooks.remove': return 'code-attribution.client.gitAi.hooks.remove'
    case 'hooks.inspect': return 'code-attribution.client.hooks.inspect'
    case 'hooks.install': return 'code-attribution.client.hooks.install'
    case 'hooks.remove': return 'code-attribution.client.hooks.remove'
    case 'hooks.executions': return 'code-attribution.client.hooks.executions'
    case 'report.adoptions': return 'code-attribution.client.report.adoptions'
    case 'attribution.stats': return 'code-attribution.client.attribution.stats'
    case 'attribution.list':
    case 'attribution.refresh':
    case 'attribution.get':
    case 'attribution.diff':
    case 'attribution.locate': return 'code-attribution.client.attribution.query'
    case 'attribution.commit': return 'code-attribution.client.attribution.commit'
    case 'attribution.associate': return 'code-attribution.client.attribution.associate'
    case 'attribution.calibrate': return 'code-attribution.client.attribution.calibrate'
  }
}

export const attributesOf = (command: CodeAttributionCommand, version: string) => ({
  componentId: COMPONENT_ID,
  version,
  action: command.action,
  'business.scope': BUSINESS_SCOPE,
  'component.role': 'client',
  'release.id': `${BUSINESS_SCOPE}@${version}`,
})

export function emitClientEvent(ctx: Context, name: string, attributes: Record<string, string | number | boolean>): void {
  ctx.observe.event(name, attributes)
}
