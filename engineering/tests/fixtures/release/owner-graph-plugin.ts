// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'

declare const ACCEPTANCE_COMPONENT_ID: string
declare const ACCEPTANCE_COMPONENT_VERSION: string

export const version = ACCEPTANCE_COMPONENT_VERSION

export default function acceptanceOwnerGraphPlugin(ctx: Context) {
  ctx.provide(ACCEPTANCE_COMPONENT_ID, {
    version,
    health: () => true,
    async call(input: unknown, callPlugin?: (target: string, input: unknown) => Promise<unknown>) {
      if (ACCEPTANCE_COMPONENT_ID === 'acceptance-health-b'
        && input && typeof input === 'object' && !Array.isArray(input)
        && (input as { injectIndependentFault?: unknown }).injectIndependentFault === true) {
        if (!callPlugin) throw new Error('client plugin call contract is required')
        return callPlugin('acceptance-health-undeclared', {})
      }
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof (input as { value?: unknown }).value !== 'string') {
        throw new Error('acceptance owner graph value is required')
      }
      return { componentId: ACCEPTANCE_COMPONENT_ID, version, value: (input as { value: string }).value }
    },
  })
}
