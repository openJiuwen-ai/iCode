// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { OwnerRequest, OwnerResult } from './contract.js'

declare const OWNER_VERSION: string
declare const OWNER_COMPONENT: string
declare const OWNER_ROLE: string
export const version = OWNER_VERSION

export default function ownerPlugin(ctx: Context) {
  const timer = setInterval(() => {}, 1000)
  ctx.effect(() => () => clearInterval(timer))
  ctx.provide(OWNER_COMPONENT, {
    version, health: () => true,
    async call(input: OwnerRequest): Promise<OwnerResult> {
      return ctx.observe.run('owner.deliver', { componentId: OWNER_COMPONENT, version, 'business.scope': 'owner-delivery', 'release.id': `${OWNER_COMPONENT}@${version}`, 'component.role': OWNER_ROLE }, async operation => {
        if (typeof input?.value !== 'string' || !input.value.trim()) throw new Error('value is required')
        operation.event('validation.evaluated', { verdict: 'pass', scenario: 'owner.deliver', check: 'actual-worker-result' })
        operation.result({ outcome: 'delivered' })
        return { value: input.value, version, componentId: OWNER_COMPONENT }
      })
    },
  })
}
