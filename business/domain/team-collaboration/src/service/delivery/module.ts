// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BusinessGuidance } from '../../../contracts/contract.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import { checkedDeliveryCommand, isDeliveryAction } from '../../../contracts/commands.js'
import { DeliveryService, type DeliveryProviders } from './service.js'
import { fail } from '../store.js'

export const deliveryTraceName = (action: string): string => `collab.delivery.${action}`
export function registerDeliveryModule(ctx: Context, database: PluginDatabase, storage: PluginObjectStorage | undefined, version: string, guidance: BusinessGuidance) {
  const service = new DeliveryService(database, storage, guidance)
  return {
    matches: isDeliveryAction,
    taskSummaries: service.taskSummaries.bind(service),
    uploadDescriptor: service.uploadDescriptor.bind(service),
    resolve: service.resolve.bind(service),
    async call(value: unknown, principal: BusinessPrincipal | undefined, providers: DeliveryProviders): Promise<unknown> {
      let command
      try { command = checkedDeliveryCommand(value) } catch { return fail(400, 'invalid delivery command') }
      const actorId = principal?.subject ?? fail(401, 'business identity is required')
      return ctx.observe.run(deliveryTraceName(command.action), {
        componentId: 'team-collaboration-server', version, action: command.action,
        'business.scope': 'team-collaboration', 'release.id': `team-collaboration@${version}`, 'component.role': 'server',
      }, async operation => {
        const result = await service.call(command, actorId, providers)
        operation.result({ outcome: 'completed', projectId: command.projectId, ...('taskId' in command ? { taskId: command.taskId } : {}) })
        return result
      })
    },
  }
}
