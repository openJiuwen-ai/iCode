// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedAccountRequestIdentity, type AccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import type { AgentSkillLocations } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-locations'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { dispatchSkillDiscovery, type SourceReviewCommand } from '../shared/discovery-commands.js'
import type { DiscoveryIdentity } from '../shared/skill-discovery.js'
import type { MemberDirectories } from './discovery-locations.js'
import { discoveryScope } from './discovery-settings.js'
import { createSkillDiscovery, discoverySessions } from './skill-discovery.js'
import { skillSourceLibrary } from './skill-source-library.js'
import { skillSourceOperations } from './skill-source-operations.js'

export async function localResourceIdentity(call: CallClientPlugin) {
  const status = await call('account-access', { action: 'status' }) as { account?: unknown }
  if (status?.account === null) return null
  if (!status?.account) throw new Error('无法核实账号状态，请重新打开资源页面')
  return checkedAccountRequestIdentity(await call('account-access', { action: 'request-identity' }))
}

export function discoveryRequests({ dataDir, components }: ClientPluginConfig, agentsRoot: string) {
  const sessions = discoverySessions()
  const reviews = skillSourceOperations(dataDir, agentsRoot)
  let activeScope: string | undefined
  const catalog = configurationResourceStore(dataDir)
  async function handle(input: object, call: CallClientPlugin, expected?: AccountRequestIdentity) {
    if (!components) throw new Error('无法核实本机资源组件，请配套升级客户端')
    const { discoveryIdentity: identity, discoveryPage: pageId } = input as { discoveryIdentity: DiscoveryIdentity; discoveryPage: string }
    if (typeof pageId !== 'string' || !/^[0-9a-f]{32}$/.test(pageId)) throw new Error('本地发现页面已失效，请重新打开')
    const scope = discoveryScope(identity)
    const currentIdentity = async () => {
      const current = await localResourceIdentity(call)
      const actual = discoveryScope(current)
      if (activeScope !== undefined && actual !== activeScope) {
        service.invalidate()
        reviews.invalidate()
      }
      activeScope = actual
      return current
    }
    const verify = async () => {
      if (expected && discoveryScope(expected) !== scope || discoveryScope(await currentIdentity()) !== scope) throw new Error('账号或服务已变化，请重新打开本地发现')
    }
    const queryPeer = () => call('agent-management', { action: 'resource.skill.capability' })
    const service = createSkillDiscovery({
      dataDir, agentsRoot, currentIdentity, pageId,
      agents: async () => await call('agent-management', { action: 'skill.discovery.locations' }) as AgentSkillLocations,
      projects: async (expectedIdentity, bindings) => await call('project-management', {
        action: 'binding.member-list', expectedIdentity, ...(bindings ? { bindings } : {}),
      }) as MemberDirectories,
      ...skillSourceLibrary(dataDir, agentsRoot, components, queryPeer),
    }, sessions)
    await verify()
    const command = input as SourceReviewCommand
    if (command.action.startsWith('local.discovery.source.')) {
      const result = await reviews.handle(command, { owner: scope + ':' + pageId, verify, components, queryPeer })
      if (command.action === 'local.discovery.source.confirm') sessions.cache.clear()
      return result
    }
    return dispatchSkillDiscovery(service, input, async () => {
      const result = await catalog.read()
      await verify()
      return result.resources
    })
  }
  return Object.assign(handle, { resetResults: () => sessions.cache.clear() })
}
