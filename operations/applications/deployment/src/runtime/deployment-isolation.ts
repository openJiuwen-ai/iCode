// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { FrozenHostPlan } from '../../contracts/deployment-plan.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'

const npmMarketPluginSource = /^npm:https?:\/\/[^/\s]+(?:\/[^\s]*)?@teams-(?:user|group)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[a-z0-9][a-z0-9._-]*$/

export function isLocalPluginComponent(component: Pick<ComponentState, 'type' | 'source' | 'installation'> | undefined): boolean {
  if (!component || component.type !== 'feature' || !component.installation) return false
  if (component.installation.artifactSha256) return false
  return component.source === 'local'
    || (typeof component.source === 'string' && (component.source.startsWith('local:') || npmMarketPluginSource.test(component.source)))
}

export function clientUpgradeSkipReason(host: Pick<FrozenHostPlan, 'role' | 'isolated'>): string | undefined {
  if (host.role !== 'client') return undefined
  const missing = host.isolated?.filter(item => item.installed && !item.installed.installation?.artifactSha256)
  return missing?.length ? `已跳过升级：${missing.map(item => item.componentId).join('、')} 缺少可核验的安装制品摘要` : undefined
}

export function checkIsolatedMembers(host: FrozenHostPlan): void {
  if (host.isolated === undefined) return
  if (!Array.isArray(host.isolated) || host.isolated.length > 1024) throw new Error('invalid isolated deployment members')
  const ids = new Set(host.components.map(item => item.release.componentId))
  for (const item of host.isolated) {
    if (!item || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(item.componentId) || ids.has(item.componentId) || typeof item.reason !== 'string' || !item.reason
      || typeof item.version !== 'string' || item.installed && (item.installed.id !== item.componentId || item.installed.version !== item.version)) throw new Error('invalid isolated deployment member')
    if (item.installed?.installation) checkInstallation(item.installed.installation)
    if (item.retainedProvider !== undefined && typeof item.retainedProvider !== 'boolean') throw new Error('invalid retained provider marker')
    if (item.retainedProvider) retainedPlatformProvider(host, item.componentId)
    ids.add(item.componentId)
  }
}

export function retainedPlatformProvider(host: Pick<FrozenHostPlan, 'nodeId' | 'role' | 'isolated'>, componentId: string) {
  const item = host.isolated?.find(member => member.componentId === componentId && member.retainedProvider)
  if (!item) return undefined
  const installed = item.installed
  const validRetainedType = installed?.type === 'platform'
    ? isClientPlatformId(componentId)
    : installed?.type === 'feature' || installed?.type === 'skill'
  if (host.role !== 'client' || !installed || !validRetainedType
    || installed.id !== componentId || installed.version !== item.version || installed.dependencies === undefined
    || !installed.installation?.artifactSha256 || installed.installation.version !== item.version
    || item.blockedBy?.nodeId !== host.nodeId || item.blockedBy.componentId !== componentId) throw new Error('invalid retained platform provider')
  checkInstallation(installed.installation)
  return { installation: installed.installation, dependencies: checkedCatalogDependencyDeclarations(installed.dependencies, componentId) }
}

export function verifyIsolatedMembers(host: FrozenHostPlan, actual: Array<Pick<ComponentState, 'id' | 'version' | 'installation'>>): void {
  checkIsolatedMembers(host)
  for (const item of host.isolated ?? []) {
    const current = actual.find(component => component.id === item.componentId)
    if (item.installed ? !current || current.version !== item.version || !isDeepStrictEqual(current.installation, item.installed.installation) : current !== undefined) throw new Error(`isolated installation changed: ${host.nodeId}/${item.componentId}`)
  }
}
