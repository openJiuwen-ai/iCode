// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentDependency } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { DeploymentBaseline, FrozenDeploymentPlan } from '../../contracts/deployment-plan.js'
import { releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { checkDependencies } from '../../../../../framework/shared/plugin-validation/runtime-policy.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { dependencyOrder } from '../../../../../framework/shared/plugin-validation/dependency-order.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { checkReleaseUiMetadata, checkUiHostCompatibility, uiApiPlatformComponentIds } from '../../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility, checkReleaseClientHostContracts, clientHostContractComponentIds } from '../../../../../engineering/release/contracts/client-host-contracts.js'

interface Fact {
  id: string
  version: string
  enabled: boolean
  host: 'core' | 'resource' | 'service'
  dependencies?: ComponentDependency[]
  release?: ReleaseManifest
  health?: string
}

export function assertClientVersionCompatibility(
  plan: FrozenDeploymentPlan,
  nodes: readonly { id: string; components: ComponentState[] }[],
  archived: readonly ReleaseManifest[],
  service: DeploymentBaseline,
  serviceStates: readonly ComponentState[],
): void {
  const descriptions = new Map(archived.map(item => [`${item.componentId}@${item.version}`, item]))
  const services = new Map(service.components.map(item => [item.release.componentId, {
    id: item.release.componentId, version: item.release.version, enabled: item.installation.enabled,
    host: 'service' as const, dependencies: item.release.dependencies, release: item.release,
    health: serviceStates.find(state => state.id === item.release.componentId)?.health,
  } satisfies Fact]))
  const declarations = (fact: Fact) => checkedCatalogDependencyDeclarations(fact.dependencies, fact.id)
  const requireProvider = (owner: Fact, dependency: ComponentDependency, provider: Fact | undefined) => {
    checkDependencies([dependency], provider?.enabled ? [{ id: provider.id, version: provider.version, health: provider.health }] : [], owner.id)
    if (provider?.enabled && provider.host !== (dependency.host ?? owner.host)) throw new Error(`deployment host mismatch: ${owner.id}/${dependency.componentId}`)
  }
  const serviceClosure = new Map<string, Fact>()
  const visitService = (fact: Fact) => {
    if (serviceClosure.has(fact.id)) return
    serviceClosure.set(fact.id, fact)
    for (const dependency of declarations(fact)) {
      const provider = services.get(dependency.componentId)
      requireProvider(fact, dependency, provider)
      if (provider?.enabled) visitService(provider)
    }
  }
  for (const host of plan.hosts.filter(item => item.role === 'client')) {
    const node = nodes.find(item => item.id === host.nodeId)
    if (!node) throw new Error(`deployment device disappeared: ${host.nodeId}`)
    const clients = new Map<string, Fact>()
    for (const component of node.components) {
      if (!component.installation) continue
      checkInstallation(component.installation)
      if (clients.has(component.id)) throw new Error(`duplicate client component: ${host.nodeId}/${component.id}`)
      const version = component.installation.version
      const release = descriptions.get(`${component.id}@${version}`)
      clients.set(component.id, { id: component.id, version, enabled: component.installation.enabled,
        host: component.type === 'skill' ? 'resource' : 'core', release,
        dependencies: release ? release.dependencies : component.dependencies })
    }
    const changed = new Set<string>()
    for (const item of host.components.filter(item => item.change)) {
      const role = releaseHost(item.release.hostApi)
      if (role !== 'core' && role !== 'resource') throw new Error(`deployment host mismatch: ${host.nodeId}/${item.release.componentId}`)
      checkReleaseUiMetadata(item.release)
      checkReleaseClientHostContracts(item.release)
      changed.add(item.release.componentId)
      clients.set(item.release.componentId, { id: item.release.componentId, version: item.release.version,
        enabled: item.enabled, host: role, dependencies: item.release.dependencies, release: item.release })
    }
    for (const id of Object.keys(host.retirement?.installations ?? {})) {
      changed.add(id)
      const previous = clients.get(id)
      if (previous) clients.set(id, { ...previous, enabled: false })
    }
    const closure = new Map<string, Fact>()
    const visit = (fact: Fact) => {
      if (closure.has(fact.id)) return
      closure.set(fact.id, fact)
      for (const dependency of declarations(fact)) {
        const provider = dependency.host === 'service' ? services.get(dependency.componentId) : clients.get(dependency.componentId)
        requireProvider(fact, dependency, provider)
        if (provider?.enabled) {
          if (dependency.host === 'service') visitService(provider)
          else visit(provider)
        }
      }
    }
    for (const fact of clients.values()) if (fact.enabled && (changed.has(fact.id)
      || declarations(fact).some(dependency => dependency.host !== 'service' && changed.has(dependency.componentId)))) visit(fact)
    dependencyOrder([...closure.values()], fact => fact.id, fact => declarations(fact).filter(dependency => dependency.host !== 'service').map(dependency => dependency.componentId))
    const uiHostsChanged = uiApiPlatformComponentIds.some(id => changed.has(id))
    const uiPlugins = [...clients.values()].filter(fact => fact.enabled && fact.release?.uiApi
      && Number(fact.release.uiApi) >= 5 && (changed.has(fact.id) || uiHostsChanged)).map(fact => fact.release!)
    if (uiPlugins.length) checkUiHostCompatibility([...uiPlugins, ...[...clients.values()].filter(fact => fact.enabled
      && uiApiPlatformComponentIds.some(id => id === fact.id)).map(fact => fact.release ?? { componentId: fact.id, version: fact.version })])
    const hostContractsChanged = [...clients.values()].some(fact => changed.has(fact.id) && (
      clientHostContractComponentIds.some(id => id === fact.id)
      || fact.id === 'client-installer'
      || Boolean(fact.release?.windowsEnvHelperProtocol)
      || Boolean(fact.release?.requiresWindowsEnvHelperProtocol)
      || Boolean(fact.release?.hostContracts?.length)
      || (fact.release?.clientInstall?.capabilities ?? []).some(capability => capability === 'account' || capability === 'auth')
    ))
    if (hostContractsChanged) checkClientHostContractCompatibility([...clients.values()]
      .filter(fact => fact.enabled)
      .map(fact => fact.release ?? { componentId: fact.id, version: fact.version }))
  }
  dependencyOrder([...serviceClosure.values()], fact => fact.id, fact => declarations(fact).map(dependency => dependency.componentId))
}
