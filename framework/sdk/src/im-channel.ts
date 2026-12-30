// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin, ClientPluginRequestContext } from '../../shared/plugin-contracts/calls.js'
import type { ClientPluginCaller, NativeClientPluginCall } from '../../shared/plugin-contracts/client-service.js'
import type { BrowserCallContext } from '../../shared/plugin-contracts/native-plugin.js'
import {
  IM_CHANNEL_CAPABILITY,
  IM_CHANNEL_DISPATCH_ACTIONS,
  IM_CHANNEL_REQUIRED_DISPATCH_ACTIONS,
  IMChannelError,
  checkedIMChannelDescriptor,
  checkedIMCommand,
  checkedIMConnectionStatus,
  isIMChannelAction,
  type IMChannelDescriptor,
  type IMChannelDispatchAction,
  type IMConnectionProbeInput,
  type IMConnectionStatus,
  type IMConversation,
  type IMCursorHistoryPage,
  type IMCursorHistoryQuery,
  type IMDirectoryUser,
  type IMSendRequest,
  type IMSendResult,
} from '../../shared/plugin-contracts/im-channel.js'

export * from '../../shared/plugin-contracts/im-channel.js'

export interface IMChannelCallContext {
  readonly browser: BrowserCallContext | undefined
  readonly callPlugin: CallClientPlugin | undefined
  readonly caller: ClientPluginCaller | undefined
  readonly request: ClientPluginRequestContext | undefined
}

export interface IMChannelProviderHandlers {
  descriptor: IMChannelDescriptor | ((ctx: IMChannelCallContext) => IMChannelDescriptor | Promise<IMChannelDescriptor>)
  probe(input: IMConnectionProbeInput, ctx: IMChannelCallContext): IMConnectionStatus | Promise<IMConnectionStatus>
  send?(input: IMSendRequest, ctx: IMChannelCallContext): IMSendResult | Promise<IMSendResult>
  history?(query: IMCursorHistoryQuery, ctx: IMChannelCallContext): IMCursorHistoryPage | Promise<IMCursorHistoryPage>
  listRecent?(query: { limit?: number }, ctx: IMChannelCallContext): IMConversation[] | Promise<IMConversation[]>
  searchUsers?(query: { text: string; limit?: number }, ctx: IMChannelCallContext): IMDirectoryUser[] | Promise<IMDirectoryUser[]>
  getUsers?(query: { ids: string[] }, ctx: IMChannelCallContext): IMDirectoryUser[] | Promise<IMDirectoryUser[]>
  managementCall?(input: unknown, ctx: IMChannelCallContext): unknown | Promise<unknown>
}

export function imChannelManifestDefaults(
  extraActions: readonly IMChannelDispatchAction[] = [],
): {
  capabilities: [typeof IM_CHANNEL_CAPABILITY]
  dispatchActions: IMChannelDispatchAction[]
} {
  const valid: ReadonlySet<string> = new Set(IM_CHANNEL_DISPATCH_ACTIONS)
  const actions: IMChannelDispatchAction[] = [...IM_CHANNEL_REQUIRED_DISPATCH_ACTIONS]
  for (const action of extraActions) {
    if (!valid.has(action)) {
      throw new IMChannelError('invalid-request', `unknown im-channel dispatch action: ${String(action)}`)
    }
    if (!actions.includes(action)) actions.push(action)
  }
  return {
    capabilities: [IM_CHANNEL_CAPABILITY],
    dispatchActions: actions,
  }
}

export function defineIMChannelProvider(handlers: IMChannelProviderHandlers): NativeClientPluginCall {
  const staticDescriptor = typeof handlers.descriptor === 'function'
    ? undefined
    : checkedIMChannelDescriptor(handlers.descriptor)

  const resolveDescriptor = async (ctx: IMChannelCallContext): Promise<IMChannelDescriptor> =>
    staticDescriptor ?? checkedIMChannelDescriptor(
      await (handlers.descriptor as (context: IMChannelCallContext) => IMChannelDescriptor | Promise<IMChannelDescriptor>)(ctx),
    )

  return async function imChannelCall(
    rawInput: unknown,
    browser: BrowserCallContext | undefined,
    callPlugin?: CallClientPlugin,
    caller?: ClientPluginCaller,
    request?: ClientPluginRequestContext,
  ): Promise<unknown> {
    const ctx: IMChannelCallContext = { browser, callPlugin, caller, request }
    const action = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as { action?: unknown }).action
      : undefined

    if (typeof action !== 'string' || !action.startsWith('im.')) {
      if (handlers.managementCall) {
        return await handlers.managementCall(rawInput, ctx)
      }
      throw new IMChannelError('invalid-request', `invalid IM command: unknown action "${String(action)}"`)
    }

    if (!isIMChannelAction(action)) {
      const descriptor = await resolveDescriptor(ctx)
      throw new IMChannelError('unsupported', `unsupported IM action "${action}" on channel "${descriptor.channel}"`, { channel: descriptor.channel })
    }

    const command = checkedIMCommand(rawInput)
    switch (command.action) {
      case 'im.capabilities.get':
        return await resolveDescriptor(ctx)

      case 'im.connection.probe':
        return checkedIMConnectionStatus(await handlers.probe(command.mode === undefined ? {} : { mode: command.mode }, ctx))

      case 'im.message.send': {
        if (!handlers.send) {
          const descriptor = await resolveDescriptor(ctx)
          throw new IMChannelError('unsupported', `channel "${descriptor.channel}" does not support message sending`, { channel: descriptor.channel })
        }
        return await handlers.send({
          target: command.target,
          ...(command.text === undefined ? {} : { text: command.text }),
          ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
        }, ctx)
      }

      case 'im.message.history': {
        if (!handlers.history) {
          const descriptor = await resolveDescriptor(ctx)
          throw new IMChannelError('unsupported', `channel "${descriptor.channel}" does not support cursor history reads`, { channel: descriptor.channel })
        }
        return await handlers.history({
          target: command.target,
          direction: command.direction,
          limit: command.limit,
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        }, ctx)
      }

      case 'im.conversation.recent': {
        if (!handlers.listRecent) {
          const descriptor = await resolveDescriptor(ctx)
          throw new IMChannelError('unsupported', `channel "${descriptor.channel}" does not support recent conversations`, { channel: descriptor.channel })
        }
        return await handlers.listRecent(command.limit === undefined ? {} : { limit: command.limit }, ctx)
      }

      case 'im.directory.search-users': {
        if (!handlers.searchUsers) {
          const descriptor = await resolveDescriptor(ctx)
          throw new IMChannelError('unsupported', `channel "${descriptor.channel}" does not support directory user search`, { channel: descriptor.channel })
        }
        return await handlers.searchUsers({
          text: command.text,
          ...(command.limit === undefined ? {} : { limit: command.limit }),
        }, ctx)
      }

      case 'im.directory.get-users': {
        if (!handlers.getUsers) {
          const descriptor = await resolveDescriptor(ctx)
          throw new IMChannelError('unsupported', `channel "${descriptor.channel}" does not support directory user lookup`, { channel: descriptor.channel })
        }
        return await handlers.getUsers({ ids: command.ids }, ctx)
      }
    }
  }
}
