// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { ManageToolRequest } from './contract.js'

declare const BUNDLE_VERSION: string
declare const FAIL_HEALTH: boolean

export const version = BUNDLE_VERSION

export default function sampleToolManagementServer(ctx: Context) {
  ctx.provide('sample-tool-management-server', {
    version,
    health() {
      if (FAIL_HEALTH) throw new Error(`sample-tool-management-server@${version} failed its health gate`)
      return true
    },
    async call(input: ManageToolRequest) {
      return ctx.observe.run('tool.manage.server', {
        componentId: 'sample-tool-management-server', version, 'feature.id': 'sample-tool-management',
        'feature.version': version, 'business.scope': 'agent-tool-management', 'release.id': `sample-tool-management-server@${version}`, 'component.role': 'server',
        'delivery.probe': 'cross-host-release',
      }, async operation => {
        if (!input?.tool) throw new Error('tool is required')
        operation.event('tool.validated', { tool: input.tool })
        operation.result({ outcome: 'managed', serverVersion: version })
        return { ...input, managed: true as const, serverVersion: version }
      })
    },
  })
}
