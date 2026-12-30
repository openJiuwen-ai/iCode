// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin, ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { ConfigurationSessions, type ConfigurationSessionDefinition } from '@icode-teams/internal-collab-ui/configuration-session'
import type { ConfigurationInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import type { PluginCliGrant } from '@icode-teams/plugin-sdk/host'
import { checkedCommand, checkedConnections, isValidConnectorId, type EnterpriseCommand, type EnterpriseConnection, type EnterpriseProvider } from '../contract.js'
import { enterpriseCliContributions } from './cli.js'

const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('连接业务响应无效'); return value as Record<string, unknown> }
const PROVIDER_NAMES: Readonly<Record<string, string>> = { github: 'GitHub', codehub: 'CodeHub', gitcode: 'GitCode' }
const providerName = (provider: EnterpriseProvider): string => PROVIDER_NAMES[provider] ?? provider
export function enterpriseAssistant(config: ClientPluginConfig) {
  const forward = (call: CallClientPlugin, identity: ClientRequestIdentity, command: EnterpriseCommand) => call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'enterprise-connections-server', input: command })
  const authorize = async (target: Readonly<Record<string, unknown>>, call: CallClientPlugin, _initial?: unknown, original?: ConfigurationSessionDefinition): Promise<ConfigurationSessionDefinition> => {
    const directory = target.scene === 'enterprise-connections'
    if (!directory && target.scene !== 'enterprise-connection' || Object.keys(target).some(key => !(directory ? ['scene', 'teamId', 'provider'] : ['scene', 'teamId', 'provider', 'connectionId', 'login', 'instance', 'accountId']).includes(key))) throw new Error('连接配置场景无效')
    if (typeof target.teamId !== 'string' || !target.teamId || target.provider !== undefined && !isValidConnectorId(target.provider)) throw new Error('团队连接范围无效')
    const identity = await call('account-access', { action: 'request-identity' }) as ClientRequestIdentity
    const result = checkedConnections(await forward(call, identity, checkedCommand({ contractVersion: 2, teamId: target.teamId, action: 'connection.list', ...(target.provider ? { provider: target.provider } : {}), ...(directory ? {} : { query: target.login, limit: 50 }) })), target.teamId)
    if (target.provider && !result.systems.some(system => system.provider === target.provider)) throw Object.assign(new Error('原系统能力尚未部署或开启'), { status: 503 })
    let connection: EnterpriseConnection | undefined
    if (!directory) {
      connection = (result.connections as EnterpriseConnection[]).find(item => item.connectionId === target.connectionId)
      if (!connection) {
        if (!result.hasMore && original) return { ...original, canLaunch: false, canModify: false, capability: { ...original.capability, commands: original.capability.commands.filter(command => command.commandId === 'connection-operation') } }
        throw Object.assign(new Error(result.hasMore ? '连接匹配页尚未完整，请重新定位所选连接' : '当前团队不可访问原配置'), { status: result.hasMore ? 422 : 404 })
      }
      if (connection.accountId !== target.accountId || connection.instance !== target.instance || connection.login !== target.login) throw Object.assign(new Error('原连接身份已变化，请重新选择'), { status: 409 })
    }
    const canModify = connection ? connection.canManage : result.canManage
    const ids = ['connection-list', 'connection-operation', 'connection-check', 'connection-connect', 'connection-disconnect']
    const provider = connection ? providerName(connection.provider) : target.provider ? providerName(target.provider as EnterpriseProvider) : undefined
    const title = connection ? `${connection.name} · ${provider} 团队配置` : provider ? `${provider} 团队配置` : '企业连接'
    return { title, context: { target, read: { componentId: 'enterprise-connections', commandId: 'connection-list', values: { team: target.teamId, ...(target.provider ? { provider: target.provider } : {}), ...(directory ? { limit: 10 } : {}) } } }, summary: connection ? `本次处理 ${connection.login} 的 ${provider} 连接；核对连接状态并按明确要求管理该连接。` : '本次处理原团队已部署系统下的授权配置；只在指定系统内添加配置，按适用项目核对管理权限。', canView: true, canLaunch: true, canModify,
      capability: { contractVersion: 1, capability: directory ? 'enterprise-connections.directory' : 'enterprise-connections.connection', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: ids.map(commandId => {
        const fixedValues: PluginCliGrant['fixedValues'] = { team: target.teamId as string, ...(target.provider && ['connection-list', 'connection-connect'].includes(commandId) ? { provider: target.provider as string } : {}), ...(!directory && commandId === 'connection-list' ? { query: connection!.login } : {}), ...(!directory && ['connection-disconnect', 'connection-check', 'connection-connect'].includes(commandId) ? { connection: connection!.connectionId } : {}) }
        return { componentId: 'enterprise-connections', commandId, bindInvocation: true, ...(fixedValues ? { fixedValues } : {}) }
      }) } }
  }
  const sessions = new ConfigurationSessions('enterprise-connections', config, authorize, enterpriseCliContributions)
  return {
    sessions,
    async execute(command: EnterpriseCommand, invocation: ConfigurationInvocationContext | undefined, call: CallClientPlugin, identity: ClientRequestIdentity, commandId?: string) {
      const permission = invocation ? await sessions.permission(invocation, call) : undefined
      if (permission && !permission.scope.commands.some(grant => grant.componentId === 'enterprise-connections' && grant.commandId === commandId)) throw Object.assign(new Error('该命令未授权给原连接配置会话'), { status: 403 })
      const saved = permission?.original
      const target = saved?.target
      if (target && command.teamId !== target.teamId || target?.provider && 'provider' in command && command.provider !== target.provider) throw Object.assign(new Error('连接操作超出原团队或系统范围'), { status: 403 })
      if (target && !target.provider && command.action === 'connection.connect-once') throw Object.assign(new Error('请先选择企业已部署的系统'), { status: 403 })
      if (target?.scene === 'enterprise-connection' && (['connection.connect-once', 'connection.disconnect-once', 'connection.check'].includes(command.action) && (!('connectionId' in command) || command.connectionId !== target.connectionId))) throw Object.assign(new Error('连接操作超出原配置会话范围'), { status: 403 })
      if (target?.scene === 'enterprise-connection' && ['connection.connect-once', 'connection.disconnect-once'].includes(command.action) && 'operationId' in command) {
        await sessions.transact(invocation!, call, async data => {
          const operations = object(data.operations ?? {}), digest = JSON.stringify({ ...command, ...('token' in command ? { token: undefined } : {}) }), previous = operations[command.operationId]
          if (previous !== undefined && previous !== digest) throw Object.assign(new Error('原连接操作标识已绑定其他参数'), { status: 409 })
          if (previous === undefined && Object.keys(operations).length >= 128) throw Object.assign(new Error('配置会话操作记录已满，请维护原记录'), { status: 413 })
          return { data: { ...data, operations: { ...operations, [command.operationId]: digest } }, result: undefined }
        })
      }
      if (target?.scene === 'enterprise-connection' && command.action === 'connection.operation.get' && typeof object(saved!.data?.operations ?? {})[command.operationId] !== 'string') throw Object.assign(new Error('该操作未绑定到原连接会话；UI 操作请在原页面核对'), { status: 403 })
      const result = await forward(call, identity, command)
      if (target?.scene === 'enterprise-connection' && command.action === 'connection.list') {
        const value = object(result)
        if (!Array.isArray(value.connections)) throw new Error('连接查询响应无效')
        const connections = (value.connections as EnterpriseConnection[]).filter(item => item.connectionId === target.connectionId)
        if (connections.length !== 1) throw Object.assign(new Error('原连接的读取结果尚未确立'), { status: 409 })
        return { ...value, connections, hasMore: false, offset: 0, limit: 1 }
      }
      if (target?.scene === 'enterprise-connection' && command.action === 'connection.operation.get') {
        const value = object(result), receipt = object(value.result ?? value)
        if (receipt.state === 'committed' && receipt.connectionId !== target.connectionId && (!receipt.connection || object(receipt.connection).connectionId !== target.connectionId)) throw Object.assign(new Error('该操作回执不属于原连接'), { status: 403 })
      }
      return result
    },
  }
}
