// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { AccountCommand } from '../../../../business/foundation/account-access/src/contract.js'
import type { ManageToolRequest } from './contract.js'

declare const BUNDLE_VERSION: string
declare const FAIL_HEALTH: boolean
declare const END_TO_END: boolean
declare const HANDOFF: string

export const version = BUNDLE_VERSION

let handoffState: string | undefined

export default function sampleToolManagement(ctx: Context) {
  ctx.provide('sample-tool-management', {
    version,
    health() {
      if (FAIL_HEALTH) throw new Error(`sample-tool-management@${version} failed its health gate`)
      return true
    },
    async call(input: ManageToolRequest, callPlugin?: CallClientPlugin) {
      return ctx.observe.run('tool.manage', {
        componentId: 'sample-tool-management', version, hasTool: Boolean(input?.tool), 'feature.id': 'sample-tool-management',
        'feature.version': version, 'business.scope': 'agent-tool-management', 'release.id': `sample-tool-management@${version}`, 'component.role': 'client',
        'delivery.probe': 'cross-host-release',
      }, async operation => {
        if (!input?.tool) throw new Error('tool is required')
        if (input.delayMs) await new Promise(resolve => setTimeout(resolve, input.delayMs))
        let remote: { serverVersion: string } | undefined
        if (END_TO_END) {
          if (!callPlugin) throw new Error('client plugin call contract is required')
          const command: AccountCommand = { action: 'invoke', componentId: 'sample-tool-management-server', input }
          const result = await callPlugin('account-access', command) as { serverVersion?: unknown }
          if (!result || typeof result.serverVersion !== 'string') throw new Error('invalid tool service result')
          remote = { serverVersion: result.serverVersion }
        }
        if (input.handoffSet !== undefined) handoffState = input.handoffSet
        operation.event('server.completed', { serverVersion: remote?.serverVersion ?? 'local' })
        const verdict = input.tool.startsWith('fail-') ? 'fail' : input.tool.startsWith('review-') ? 'review' : 'pass'
        operation.event('validation.evaluated', { scenario: 'tool.manage', check: 'tool-managed', verdict })
        operation.result({ outcome: 'managed', managed: true, version, ...(remote?.serverVersion ? { serverVersion: remote.serverVersion } : {}) })
        return { ...input, ...remote, managed: true as const, version, ...(input.handoffGet ? { handoffState } : {}) }
      })
    },
    ...(HANDOFF === 'none' ? {} : {
      async handoffExport() {
        if (HANDOFF === 'fail-export') throw new Error(`sample-tool-management@${version} handoff export failed`)
        return handoffState
      },
      async handoffImport(state: unknown) {
        if (HANDOFF === 'fail-import') throw new Error(`sample-tool-management@${version} handoff import failed`)
        handoffState = typeof state === 'string' ? state : undefined
      },
    }),
  })
}
