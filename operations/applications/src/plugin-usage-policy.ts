// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupTargetProjection } from '../../devices/contracts/group-targets.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { FleetNode } from '../../devices/src/fleet/index.js'
import type { PluginUsageScope } from '../contracts/management-state.js'

export const pluginIdPattern = /^[a-z0-9][a-z0-9-]{0,127}$/

export function checkedPluginUsageScopes(value: unknown): PluginUsageScope[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('invalid plugin usage scopes')
  const ids = new Set<string>()
  for (const scope of value) {
    if (!scope || typeof scope !== 'object' || !pluginIdPattern.test(scope.pluginId)
      || ids.has(scope.pluginId) || !['all', 'group'].includes(scope.audience)
      || (scope.audience === 'all' ? scope.groupId !== undefined : typeof scope.groupId !== 'string' || !/^[a-f0-9-]{36}$/.test(scope.groupId))
      || !Number.isSafeInteger(scope.revision) || scope.revision < 1
      || typeof scope.updatedAt !== 'string' || !Number.isFinite(Date.parse(scope.updatedAt))
      || typeof scope.updatedBy !== 'string' || !scope.updatedBy) throw new Error('invalid plugin usage scope')
    ids.add(scope.pluginId)
  }
  return value
}

export function allowedPluginIds(scopes: PluginUsageScope[], node: Pick<FleetNode, 'accountUserId'>, groups: GroupTargetProjection): string[] {
  if (!node.accountUserId) return []
  const existing = new Set(groups.groups.map(group => group.id))
  const memberships = new Set(groups.members.filter(member => member.userId === node.accountUserId).map(member => member.groupId))
  return scopes.filter(scope => scope.audience === 'all' || scope.groupId && existing.has(scope.groupId) && memberships.has(scope.groupId)).map(scope => scope.pluginId)
}

export async function checkDeploymentPluginUsage(
  hosts: Array<{ nodeId: string; releases: ReleaseManifest[] }>,
  capabilities: { scopes: PluginUsageScope[]; nodes: FleetNode[]; managementGroups(): Promise<GroupTargetProjection> },
): Promise<void> {
  const targets = hosts.flatMap(host => host.releases.filter(release => release.sourceKind === 'third-party').map(release => ({ nodeId: host.nodeId, pluginId: release.componentId })))
  if (!targets.length) return
  const scopes = checkedPluginUsageScopes(capabilities.scopes)
  const groups = scopes.some(scope => scope.audience === 'group') ? await capabilities.managementGroups() : undefined
  const existing = new Set(groups?.groups.map(group => group.id) ?? [])
  const memberships = new Set(groups?.members.map(member => `${member.groupId}:${member.userId}`) ?? [])
  for (const target of targets) {
    const node = capabilities.nodes.find(node => node.id === target.nodeId)
    const scope = scopes.find(scope => scope.pluginId === target.pluginId)
    if (!node?.accountUserId || node.lifecycle !== 'active' || !scope
      || scope.audience === 'group' && (!scope.groupId || !existing.has(scope.groupId) || !memberships.has(`${scope.groupId}:${node.accountUserId}`)))
      throw new HttpError(409, `plugin usage scope rejects ${target.nodeId}/${target.pluginId}`)
  }
}
