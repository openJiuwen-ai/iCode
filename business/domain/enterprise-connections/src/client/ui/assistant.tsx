// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import { createAssistantPagePublisher } from '@icode-teams/plugin-sdk/ui/assistant'
import { ConfigurationSessionPanel } from '@icode-teams/internal-collab-ui/assistant'
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { enterpriseAssistantPage } from '../../assistant-contributions.js'
import type { EnterpriseConnection, EnterpriseSystem } from '../../contract.js'
import { providerLabel } from './connection-operations.js'

export const connectionAssistant = createAssistantPagePublisher(enterpriseAssistantPage)
export function ConnectionAssistantBinding({ context, connection, dialog, system, canManage }: { context: UiMountContext; connection?: EnterpriseConnection; dialog: boolean; system?: EnterpriseSystem; canManage: boolean }) {
  const target = connection ? { scene: 'enterprise-connection', teamId: context.teamId!, provider: connection.provider, connectionId: connection.connectionId, login: connection.login, instance: connection.instance, accountId: connection.accountId } : { scene: 'enterprise-connections', teamId: context.teamId!, ...(system ? { provider: system.provider } : {}) }
  connectionAssistant.usePage(context, {
    capability: connection ? 'enterprise-connections.connection' : 'enterprise-connections.directory', key: connection ? `connection:${context.teamId}:${connection.connectionId}` : `connection-directory:${context.teamId}:${system?.provider ?? ''}`,
    title: connection ? `${connection.login} · ${providerLabel(connection.provider)} 连接` : '企业连接', kind: connection ? 'connection' : 'connection-directory', region: 'assistant.connections', layer: dialog ? 'dialog' : 'page', input: { target },
    access: { view: true, modify: canManage, sessions: true, records: false, launch: canManage && !context.preview && Boolean(context.teamId) }, reason: undefined,
  })
  return null
}
export function mountAssistantConnections(container: HTMLElement, context: UiMountContext) {
  contextIdentity(context)
  const value = record(context.regionInput) as unknown as AssistantRegionInput
  if (value.schema !== 'teams-assistant-view-v1' || value.object.region !== 'assistant.connections' || !['sessions', 'launch'].includes(value.view)) throw new Error('企业连接助手请求无效')
  const execute = (input: Record<string, unknown>, signal: AbortSignal) => ownerCall(context, 'enterprise-connections', input, signal)
  return mountReact(container, context, <ConfigurationSessionPanel context={context} request={value} execute={execute} />)
}
