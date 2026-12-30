// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { InputRecord } from '@icode-teams/plugin-sdk/foundation/intake-collaboration'
import type { InputReference } from '../../../contracts/contract.js'
import { fail } from '../store.js'

export function deliveryInputProvider(call: CallBusinessPlugin, hasPeerPlugin?: (componentId: string) => boolean) {
  return async (projectId: string, inputs: InputReference[]): Promise<void> => {
    const validate = async (input: InputReference): Promise<void> => {
      if (input.provider === 'team-collaboration' && (input.kind === 'result' || input.kind === 'resource-version')) return
      if (input.provider !== 'requirement-intake' || input.kind !== 'input' || !input.scope?.sourceId) fail(503, 'input provider is unsupported or lacks its source scope')
      if (hasPeerPlugin && !hasPeerPlugin('requirement-intake-server')) fail(503, 'requirement-intake-server is not available')
      const response = await call('requirement-intake-server', { contractVersion: 1, action: 'collaboration.input.get', projectId, input: { sourceId: input.scope.sourceId, inputId: input.id, digest: input.digest } }) as InputRecord
      if (response?.projectId !== projectId || response.ref?.inputId !== input.id || response.ref.sourceId !== input.scope.sourceId || response.ref.digest !== input.digest || response.externalVersion !== input.revision) fail(409, 'input no longer matches its adopted immutable identity')
    }
    for (let offset = 0; offset < inputs.length; offset += 4) {
      const outcomes = await Promise.allSettled(inputs.slice(offset, offset + 4).map(validate))
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
    }
  }
}
