// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCatalogDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'
import type { DeploymentArchiveStore } from '../contracts/deployment-history.js'
import { deploymentOwnerStates } from './delivery/deployment-archive.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { HostDeploymentState, ServerComponentState, ServerDeploymentState } from '../contracts/host-state.js'
import type { ServerComponentQuery, ServerComponentSnapshot } from '../contracts/server-component-view.js'


export function serverComponentSnapshot(state: DeploymentArchiveStore & {
  hostDeployments: HostDeploymentState[]
  serverDeployments: ServerDeploymentState[]
}): ServerComponentSnapshot {
  const planIds = new Set(state.hostDeployments.slice(-10).flatMap(item => item.coordinated ? [item.coordinated.planId] : []))
  return structuredClone({ hostDeployments: state.hostDeployments, serverDeployments: state.serverDeployments,
    hostDeploymentOwners: deploymentOwnerStates(state).filter(item => planIds.has(item.plan.id)).map(item => {
      const server = item.hosts.find(host => host.nodeId === 'server')
      if (!server) throw new Error('Host deployment owner has no server phase')
      return { planId: item.plan.id, phase: server.phase, error: server.error ?? item.error }
    }) })
}

export function createServerComponentView(capabilities: {
  listReleases(): Promise<ReleaseManifest[]>
  currentHostReleases(): Promise<{ control: ReleaseManifest; business: ReleaseManifest }>
  businessIdentity(): Promise<{ componentId: 'business-host'; version: string; sha256: string }>
  businessHealth(): Promise<{ ok: boolean; database?: { reachable?: boolean }; pg?: { reachable?: boolean } }> | undefined
  businessComponents(): Promise<Array<ComponentState & { previousVersion?: string; previousSha256?: string }>> | Array<ComponentState & { previousVersion?: string; previousSha256?: string }>
  installedControl(): { version?: string; sha256?: string }
}) {
  const platformComponentStates = async (): Promise<ComponentState[]> => {
    const readHost = async (id: 'control-host' | 'business-host'): Promise<ComponentState> => {
      let identity: { version?: string; sha256?: string }
      try {
        identity = id === 'control-host' ? capabilities.installedControl() : await capabilities.businessIdentity()
        if (id === 'business-host' && (!('componentId' in identity) || identity.componentId !== id)
          || !identity.version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(identity.version)
          || !identity.sha256 || !/^[a-f0-9]{64}$/.test(identity.sha256)) throw new Error(`installed ${id} identity is unavailable or invalid`)
      } catch (error) {
        return { id, type: 'platform', version: 'unavailable', health: 'critical', lastError: error instanceof Error ? error.message : String(error) }
      }
      const state: ComponentState = { id, type: 'platform', version: identity.version!, health: 'healthy',
        installation: { version: identity.version!, digest: identity.sha256!, artifactSha256: identity.sha256!, enabled: true } }
      if (id === 'business-host') {
        try {
          const health = await capabilities.businessHealth()
          if (!health) return { ...state, health: 'pending', lastError: 'Business Host health has not been reported' }
          if (typeof health.ok !== 'boolean' || health.database !== undefined && typeof health.database.reachable !== 'boolean' || health.pg?.reachable !== undefined && typeof health.pg.reachable !== 'boolean') throw new Error('Business Host health response is invalid')
          if (!health.ok || health.database?.reachable === false || health.pg?.reachable === false) return { ...state, health: 'critical',
            lastError: health.database?.reachable === false ? 'Business Host database is unreachable' : health.pg?.reachable === false ? 'Business Host PostgreSQL is unreachable' : 'Business Host health check failed' }
        } catch (error) {
          return { ...state, health: 'critical', lastError: error instanceof Error ? error.message : String(error) }
        }
      }
      return state
    }
    return Promise.all([readHost('control-host'), readHost('business-host')])
  }
  const serverComponentStates = async (snapshot: ServerComponentSnapshot, capturedReleases?: ReleaseManifest[], verifyCatalog = true): Promise<ServerComponentState[]> => {
    const releases = capturedReleases ?? await capabilities.listReleases()
    let installed: Awaited<ReturnType<typeof capabilities.currentHostReleases>> | undefined
    let identityError: string | undefined
    try {
      const { version, sha256 } = capabilities.installedControl()
      const business = await capabilities.businessIdentity()
      if (!version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256))
        throw new Error('installed Control Host identity is unavailable')
      if (business.componentId !== 'business-host' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(business.version) || !/^[a-f0-9]{64}$/.test(business.sha256))
        throw new Error('installed Business Host identity is invalid')
      const runtime = {
        control: { componentId: 'control-host' as const, version, sha256, artifact: 'runtime-identity', publisher: 'installed', hostApi: 'server-host-v1' },
        business: { componentId: 'business-host' as const, version: business.version, sha256: business.sha256, artifact: 'runtime-identity', publisher: 'installed', hostApi: 'server-host-v1' },
      }
      if (!verifyCatalog) installed = runtime
      else {
        const exact = (identity: ReleaseManifest) => releases.find(release => release.componentId === identity.componentId
          && release.version === identity.version && release.sha256 === identity.sha256 && release.hostApi === 'server-host-v1')
        const control = exact(runtime.control), verifiedBusiness = exact(runtime.business)
        if (!control || !verifiedBusiness) throw new Error('installed Host identity does not match the captured catalog')
        installed = { control, business: verifiedBusiness }
      }
    }
    catch (error) { identityError = error instanceof Error ? error.message : String(error) }
    const businessHealth = await capabilities.businessHealth()
    const businessStatus = !businessHealth ? 'pending' as const
      : businessHealth.ok && businessHealth.database?.reachable !== false && businessHealth.pg?.reachable !== false ? 'healthy' as const : 'critical' as const
    return [...(['control-host', 'business-host'] as const).map(id => {
      const release = installed?.[id === 'control-host' ? 'control' : 'business']
      const previous = snapshot.hostDeployments.findLast(item => item.status === 'completed' && item.components.some(component => component.componentId === id))
        ?.components.find(component => component.componentId === id)?.from
      return { id, type: 'platform' as const, version: release?.version ?? 'unavailable',
        ...(release ? { installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } } : {}),
        ...(previous ? { previousVersion: previous.version, previousSha256: previous.sha256 } : {}),
        health: !release ? 'critical' as const : id === 'control-host' ? 'healthy' as const : businessStatus, ...(identityError && !release ? { lastError: identityError } : {}), scope: 'server' as const,
        dependents: [...new Set(releases.filter(release => release.dependencies?.some(item => item.componentId === id)).map(release => release.componentId))],
        deployments: snapshot.hostDeployments.slice(-10).filter(item => item.components.some(component => component.componentId === id)).map(item => {
          const owner = item.coordinated && snapshot.hostDeploymentOwners.find(execution => execution.planId === item.coordinated!.planId)
          const component = item.components.find(component => component.componentId === id)!
          return { id: item.id, componentId: id,
            fromVersion: component.from.version, toVersion: component.to.version,
            status: item.status, createdAt: item.createdAt, error: item.error,
            ...(owner ? { parentPhase: owner.phase, parentError: owner.error } : {}) }
        }) }
    }), ...(await capabilities.businessComponents()).map(component => ({
      ...component, scope: 'server' as const, previousVersion: component.previousVersion, previousSha256: component.previousSha256,
      dependents: [...new Set(releases.filter(release => release.dependencies?.some(item => item.componentId === component.id)).map(release => release.componentId))],
      deployments: snapshot.serverDeployments.filter(item => item.componentId === component.id).slice(-10),
    }))]
  }
  const coordinatedServerComponents = async (query?: ServerComponentQuery): Promise<ComponentState[]> => {
    if (query) {
      const required = new Set(query.componentIds)
      const components: ComponentState[] = []
      let businessRead = false
      let before: number
      do {
        before = required.size
        if (!businessRead && [...required].some(id => id !== 'control-host')) {
          components.push(...structuredClone(await capabilities.businessComponents()))
          businessRead = true
          const layout = capabilities.installedControl()
          if (layout.version || layout.sha256) required.add('business-host')
        }
        for (const id of ['control-host', 'business-host'] as const) if (required.has(id) && !components.some(component => component.id === id)) {
          const identity = id === 'control-host' ? capabilities.installedControl() : await capabilities.businessIdentity()
          if (!identity.version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(identity.version)
            || !identity.sha256 || !/^[a-f0-9]{64}$/.test(identity.sha256)
            || id === 'business-host' && ('componentId' in identity ? identity.componentId : undefined) !== id) throw new Error(`installed ${id} identity is unavailable or invalid`)
          const release = query.releases?.find(member => member.componentId === id && member.version === identity.version)
          if (query.releases && (!release || release.sha256 !== identity.sha256 || release.hostApi !== 'server-host-v1')) throw new Error(`installed ${id} identity does not match the captured catalog`)
          components.push({ id, type: 'platform', version: identity.version, health: 'healthy',
            dependencies: release?.dependencies ?? [], installation: { version: identity.version, digest: identity.sha256, artifactSha256: identity.sha256, enabled: true } })
        }
        for (const component of components) if (required.has(component.id)) {
          const release = query.releases?.find(member => member.componentId === component.id && member.version === component.version)
          for (const dependency of checkedCatalogDependencyDeclarations(release?.dependencies ?? component.dependencies, component.id)) required.add(dependency.componentId)
        }
      } while (before !== required.size)
      return components
    }
    const components: ComponentState[] = structuredClone(await capabilities.businessComponents())
    const { version, sha256 } = capabilities.installedControl()
    if (version || sha256) {
      const pair = await capabilities.currentHostReleases()
      for (const release of [pair.control, pair.business]) components.push({ id: release.componentId, type: 'platform', version: release.version, health: 'healthy',
        installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })
    }
    return components
  }
  return { platformComponentStates, serverComponentStates, coordinatedServerComponents }
}
