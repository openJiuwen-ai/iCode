// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin, ClientPluginRequestContext, ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { accountRequestIdentityChanged } from '@icode-teams/plugin-sdk/foundation/identity'
import { checkedCommand } from '../contract.js'
import { executeEnterpriseCli } from './cli.js'
import { enterpriseAssistant } from './assistant.js'
import { checkedExternalRecordsCommand, isExternalRecordsAction } from './external-records-commands.js'
import { createExternalDataSourceHub } from './external-records-hub.js'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default function enterpriseConnections(ctx: Context, config: ClientPluginConfig) {
  const assistant = enterpriseAssistant(config)
  const externalRecords = createExternalDataSourceHub(config)
  ctx.effect(() => () => externalRecords.dispose())
  ctx.provide('enterprise-connections', { version, health: () => true, async call(value: unknown, call?: CallClientPlugin, _caller?: ClientPluginCaller, request?: ClientPluginRequestContext) {
    if (!call) throw new Error('account-access dependency required')
    const action = value && typeof value === 'object' && 'action' in value ? value.action : undefined
    if (typeof action === 'string' && (action.startsWith('assistant.session.') || action === 'assistant.cli.scope' || action === 'context.authorize' || action === 'context.directory.resolve')) return ctx.observe.run('enterprise-connections.assistant', { componentId: 'enterprise-connections', action }, () => assistant.sessions.handle(value, call))
    const expectedIdentity = request?.expectedIdentity === undefined ? undefined : checkedClientRequestIdentity(request.expectedIdentity)
    const assertExpectedIdentity = (current: ClientRequestIdentity) => {
      if (expectedIdentity && (expectedIdentity.subject !== current.subject || expectedIdentity.serviceBindingId !== current.serviceBindingId)) {
        throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409, code: accountRequestIdentityChanged })
      }
    }
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    assertExpectedIdentity(identity)
    if (isExternalRecordsAction(value)) {
      const command = checkedExternalRecordsCommand(value)
      return ctx.observe.run(`enterprise-connections.${command.action}`, { componentId: 'enterprise-connections', version }, async () => {
        const result = await externalRecords.execute(command, identity)
        if (expectedIdentity) {
          const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
          if (expectedIdentity.subject !== current.subject || expectedIdentity.serviceBindingId !== current.serviceBindingId) {
            externalRecords.clearCache()
            throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409, code: accountRequestIdentityChanged })
          }
        }
        return result
      })
    }
    if (value && typeof value === 'object' && 'action' in value && typeof value.action === 'string' && value.action.startsWith('enterprise-cli.')) {
      return executeEnterpriseCli(value, (command, invocation, commandId) => ctx.observe.run(`enterprise-connections.client.${command.action}`, { componentId: 'enterprise-connections', version }, () => assistant.execute(command, invocation, call, identity, commandId)))
    }
    const command = checkedCommand(value)
    return ctx.observe.run(`enterprise-connections.client.${command.action}`, { componentId: 'enterprise-connections', version }, () => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'enterprise-connections-server', input: command }))
  } })
}
