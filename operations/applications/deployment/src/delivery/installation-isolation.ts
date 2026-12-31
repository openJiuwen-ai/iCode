// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { DeploymentBaseline, DeploymentIsolation } from '../../contracts/deployment-plan.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { isLocalPluginComponent } from '../runtime/deployment-isolation.js'

type Host = Omit<DeploymentBaseline, 'components' | 'unrecorded'> & { components: ComponentState[] }
const facts = (component: ComponentState): NonNullable<DeploymentIsolation['installed']> => ({ id: component.id, type: component.type, version: component.version,
  ...(component.installation ? { installation: structuredClone(component.installation) } : {}),
  ...(component.dependencies ? { dependencies: structuredClone(component.dependencies) } : {}) })

export function isolateInstallations(
  hosts: Host[],
  archived: ReleaseManifest[],
  eligible: ReleaseManifest[],
  dependencyOnlyNodes: ReadonlySet<string> = new Set(),
  candidateIds: ReadonlySet<string> = new Set(),
  candidateClientNodes: ReadonlySet<string> = new Set(),
  options: { replaceClientTargetsWithoutHistory?: boolean; deferredClientComponentIds?: ReadonlySet<string> } = {},
): DeploymentBaseline[] {
  const catalog = new Map(archived.map(release => [`${release.componentId}@${release.version}`, release]))
  type Issue = { reason: string; root: string; independenceUnverified?: boolean; retainedProvider?: boolean }
  const graph = new Map<string, Set<string>>(), issues = new Map<string, Issue>()
  const key = (nodeId: string, id: string) => `${nodeId}/${id}`
  const candidates = eligible.filter(release => candidateIds.has(`${release.componentId}@${release.version}`))
  const selected = (host: Host, id: string) => (host.role === 'server' || candidateClientNodes.has(host.nodeId))
    && candidates.some(candidate => candidate.componentId === id && (releaseHost(candidate.hostApi) === 'service' ? 'server' : 'client') === host.role)
  const disabled = new Set(hosts.flatMap(host => host.components
    .filter(component => component.installation?.enabled === false && !selected(host, component.id))
    .map(component => key(host.nodeId, component.id))))
  const vertex = (id: string) => { if (!graph.has(id)) graph.set(id, new Set()); return graph.get(id)! }
  const depend = (provider: string, consumer: string) => { vertex(provider).add(consumer); vertex(consumer) }
  const declarations = (host: Host, id: string, dependencies: ReleaseManifest['dependencies']) => {
    const owner = key(host.nodeId, id); vertex(owner)
    for (const dependency of checkedCatalogDependencyDeclarations(dependencies, id)) {
      if (host.role === 'server' && dependency.host === 'core') throw new HttpError(409, 'server component cannot depend on an individual client')
      const provider = key(dependency.host === 'service' ? 'server' : host.nodeId, dependency.componentId)
      if (dependency.optional && disabled.has(provider)) continue
      depend(provider, owner)
    }
  }
  const result = hosts.map(host => {
    const components: DeploymentBaseline['components'] = []
    const unrecorded: NonNullable<DeploymentBaseline['unrecorded']> = []
    const localPlugins: NonNullable<DeploymentBaseline['localPlugins']> = []
    for (const component of [...host.components].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!['feature', 'platform', 'skill'].includes(component.type)
        || component.type === 'skill' && !candidateClientNodes.has(host.nodeId)) continue
      if (component.type === 'feature' && component.version === 'uninstalled' && !component.installation && ['critical', 'pending'].includes(component.health)) continue
      const id = key(host.nodeId, component.id), release = catalog.get(`${component.id}@${component.version}`)
      if (component.installation) checkInstallation(component.installation)
      if (host.role === 'client' && isLocalPluginComponent(component)) {
        if (component.installation!.version !== component.version) {
          throw new HttpError(409, `local plugin installation version mismatch: ${id}`)
        }
        const dependencies = checkedCatalogDependencyDeclarations(component.dependencies, component.id)
        localPlugins.push({
          componentId: component.id,
          version: component.version,
          source: component.source!,
          ...(component.hostApi !== undefined ? { hostApi: component.hostApi } : {}),
          ...(component.uiApi !== undefined ? { uiApi: component.uiApi } : {}),
          enabled: component.installation!.enabled,
          dependencies,
          installation: structuredClone(component.installation!),
        })
        continue
      }
      const measuredClientPlatform = host.role === 'client' && component.type === 'platform' && isClientPlatformId(component.id)
        && component.health === 'healthy' && component.dependencies !== undefined
      let retainMissingPlatform = false
      let reason: string | undefined
      if (!component.installation?.artifactSha256) reason = '缺少可核验的安装制品摘要'
      else if (component.installation.version !== component.version || release && component.installation.artifactSha256 !== release.sha256) reason = '制品不一致：安装内容与发布目录不同'
      else if (!release) {
        const targeted = selected(host, component.id)
        const replaceWithoutHistory = Boolean(
          options.replaceClientTargetsWithoutHistory
          && host.role === 'client'
          && targeted
          && (component.type === 'feature'
            || component.type === 'skill'
            || component.type === 'platform' && isClientPlatformId(component.id) && component.health === 'healthy'),
        )
        if (replaceWithoutHistory || (component.type === 'feature' || measuredClientPlatform) && targeted && component.dependencies !== undefined) {
          const dependencies = checkedCatalogDependencyDeclarations(component.dependencies ?? [], component.id)
          unrecorded.push({ componentId: component.id, installation: structuredClone(component.installation), dependencies })
          declarations(host, component.id, dependencies)
          continue
        }
        const retainDeferred = Boolean(
          options.replaceClientTargetsWithoutHistory
          && host.role === 'client'
          && options.deferredClientComponentIds?.has(component.id)
          && component.dependencies !== undefined
          && (component.type === 'feature'
            || component.type === 'skill'
            || component.type === 'platform' && isClientPlatformId(component.id) && component.health === 'healthy'),
        )
        const retainDisabledHistory = Boolean(
          options.replaceClientTargetsWithoutHistory
          && host.role === 'client'
          && component.installation.enabled === false
          && component.dependencies !== undefined
          && (component.type === 'feature' || component.type === 'skill'),
        )
        retainMissingPlatform = measuredClientPlatform || retainDeferred || retainDisabledHistory
        reason = '未发布版本：发布目录中没有当前安装版本'
      }
      if (reason && component.type === 'skill' && !retainMissingPlatform) throw new HttpError(409, `verified skill installation required: ${id}: ${reason}`)
      if (reason && component.type !== 'feature' && !(host.role === 'client' && !component.installation?.artifactSha256) && !retainMissingPlatform && !dependencyOnlyNodes.has(host.nodeId)) throw new HttpError(409, `verified platform installation required: ${id}: ${reason}`)
      if (reason) {
        issues.set(id, { reason, root: id, ...(retainMissingPlatform ? { retainedProvider: true } : {}) })
        if (component.dependencies === undefined) issues.set(id, { reason: `${reason}；未上报安装依赖声明，无法确认该组件的依赖兼容性`, root: id, independenceUnverified: true })

      } else components.push({ release: release!, installation: structuredClone(component.installation!) })
      declarations(host, component.id, reason ? component.dependencies : release!.dependencies)
    }
    for (const release of candidates) if ((release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service' ? 'server' : 'client') === host.role
      && (host.role === 'server' || candidateClientNodes.has(host.nodeId))) declarations(host, release.componentId, release.dependencies)
    return { nodeId: host.nodeId, role: host.role, ...(host.platform ? { platform: host.platform } : {}), components, ...(unrecorded.length ? { unrecorded } : {}), ...(localPlugins.length ? { localPlugins } : {}) }
  })
  const queue = [...issues.keys()].sort().map(id => ({ id, issue: issues.get(id)! }))
  for (const { id, issue } of queue) {
    if (issue.retainedProvider && issues.get(id)?.retainedProvider) continue
    for (const neighbor of vertex(id)) if (!issues.has(neighbor) || issues.get(neighbor)?.retainedProvider) {
    const propagated = { reason: `依赖关联已隔离组件 ${issue.root}`, root: issue.root, ...(issue.independenceUnverified ? { independenceUnverified: true } : {}) }
    issues.set(neighbor, propagated); queue.push({ id: neighbor, issue: propagated })
    }
  }

  return result.map(host => {
    const source = hosts.find(item => item.nodeId === host.nodeId)!
    const isolated = [...issues].filter(([id]) => id.startsWith(`${host.nodeId}/`)).map(([id, issue]) => {
      const componentId = id.slice(host.nodeId.length + 1), component = source.components.find(item => item.id === componentId)
      const split = issue.root.indexOf('/')
      return { componentId, version: component?.version ?? 'uninstalled', reason: issue.reason,
        blockedBy: { nodeId: issue.root.slice(0, split), componentId: issue.root.slice(split + 1) },
        ...(issue.independenceUnverified ? { independenceUnverified: true } : {}), ...(issue.retainedProvider ? { retainedProvider: true } : {}), ...(component ? { installed: facts(component) } : {}) }
    }).sort((a, b) => a.componentId.localeCompare(b.componentId))
    return { ...host, components: host.components.filter(item => !issues.has(key(host.nodeId, item.release.componentId))), ...(isolated.length ? { isolated } : {}) }
  })
}
