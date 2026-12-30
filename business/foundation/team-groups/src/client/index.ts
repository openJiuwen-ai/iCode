// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { accountServiceCall } from '../../../account-access/src/contract/service-call.js'
import type { GroupCommand, GroupServiceCommand } from '../contract.js'
import { executeTeamCli } from './cli.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export default function teamGroups(ctx: Context) {
  ctx.provide('team-groups', {
    version,
    health: () => true,
    async call(input: GroupCommand | GroupServiceCommand, callPlugin?: CallClientPlugin) {
      if (input?.action === 'status') return { available: true, version }
      if (!callPlugin) throw new Error('client plugin call contract is required')
      if (typeof input?.action === 'string' && input.action.startsWith('team-cli.')) return executeTeamCli(input, accountServiceCall<GroupServiceCommand>(callPlugin, 'team-groups-server'))
      return accountServiceCall<GroupServiceCommand>(callPlugin, 'team-groups-server')(input)
    },
  })
}
