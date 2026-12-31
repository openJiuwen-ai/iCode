// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { bindPluginCall, type CallClientPlugin, type ClientRequestIdentity, type PluginCall } from '@icode-teams/plugin-sdk/host'

export type AccountInvokeCommand = { action: 'invoke'; componentId: string; input: unknown; timeoutMs?: number }
  | { action: 'invoke-bound'; componentId: string; input: unknown; timeoutMs?: number; expectedIdentity: ClientRequestIdentity }

export const accountServiceCall = <Command>(call: CallClientPlugin, componentId: string, options?: { timeoutMs?: number; expectedIdentity?: ClientRequestIdentity }): PluginCall<Command> => {
  const account = bindPluginCall<AccountInvokeCommand>(call, 'account-access')
  return input => options?.expectedIdentity
    ? account({ action: 'invoke-bound', componentId, input, expectedIdentity: options.expectedIdentity, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) })
    : account({ action: 'invoke', componentId, input, ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) })
}
