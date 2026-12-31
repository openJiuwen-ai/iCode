// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentArchiveStore } from '../contracts/deployment-history.js'
import { deploymentOwnerStates } from './delivery/deployment-archive.js'
import type { StoredDeploymentExecution } from '../contracts/deployment-records.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { HostDeploymentState } from '../contracts/host-state.js'
import { reconcileHostDeployment } from './host-deployment-lifecycle.js'


interface HostDeploymentStore {
  readonly current: DeploymentArchiveStore & { hostDeployments: HostDeploymentState[] }
}

export async function reconcilePendingHostDeployments(state: HostDeploymentStore, save: () => Promise<void>) {
  let reconciled = false
  for (const item of state.current.hostDeployments) reconciled = reconcileHostDeployment(item, deploymentOwnerStates(state.current)) || reconciled
  if (reconciled) await save()
}

export function createHostDeploymentCoordinator(capabilities: {
  state: HostDeploymentStore
  withStore<T>(work: () => Promise<T>): Promise<T>
  save(): Promise<void>
  remoteCatalog(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>
  currentHostReleases(catalog?: ReleaseCatalogSnapshot): Promise<{ control: ReleaseManifest; business: ReleaseManifest }>
  lastUpdaterPoll(): number
  now(): number
}) {
  const { state, withStore, save, remoteCatalog, currentHostReleases, lastUpdaterPoll, now } = capabilities
  return {
    async prepareHosts(execution: StoredDeploymentExecution) {
      let deployment = await withStore(async () => structuredClone(state.current.hostDeployments.find(item => item.id === execution.hostDeploymentId)))
      if (execution.hostDeploymentId && !deployment) throw new HttpError(409, 'frozen Host deployment record is missing')
      if (!deployment) {
        const waiting = await withStore(async () => {
          const active = state.current.hostDeployments.find(item => item.coordinated && ['pending', 'ready', 'applying'].includes(item.status))
          if (!active) return false
          if (reconcileHostDeployment(active, deploymentOwnerStates(state.current))) await save()
          return true
        })
        if (waiting) return 'pending'
        if (Date.now() - lastUpdaterPoll() >= 60_000) throw new HttpError(409, 'coordinated Host updater has not checked in')
        const host = execution.plan.hosts.find(item => item.role === 'server')!
        const changes = host.components.filter(item => item.change && ['control-host', 'business-host'].includes(item.release.componentId))
        if (!changes.length) throw new HttpError(409, 'frozen Host upgrade has no participating component')
        const observed = await currentHostReleases()
        const captured = await remoteCatalog({ includeCurrent: false, releases: [...Object.values(observed).map(item => ({ componentId: item.componentId, version: item.version })),
          ...host.components.flatMap(item => [{ componentId: item.release.componentId, version: item.release.version }, ...(item.baseline ? [{ componentId: item.release.componentId, version: item.baseline.version }] : [])])] })
        if (!captured) throw new HttpError(409, 'Host upgrade requires a committed component catalog')
        const previous = await currentHostReleases(captured)
        const components = changes.map(item => {
          const componentId = item.release.componentId as 'control-host' | 'business-host'
          const from = componentId === 'control-host' ? previous.control : previous.business
          if (!item.baseline || item.baseline.version !== from.version || item.baseline.artifactSha256 !== from.sha256) throw new HttpError(409, `installed ${componentId} differs from frozen baseline`)
          return { componentId, from, to: item.release }
        })
        deployment = await withStore(async () => {
          const current = state.current.deployments!.find(item => item.plan.id === execution.plan.id)!
          if (current.hostDeploymentId) return structuredClone(state.current.hostDeployments.find(item => item.id === current.hostDeploymentId)!)
          if (state.current.hostDeployments.some(item => item.coordinated && ['pending', 'ready', 'applying'].includes(item.status))) return undefined
          const deployment = { id: `${execution.plan.id}.host`, coordinated: { planId: execution.plan.id, preparationId: execution.hosts.find(host => host.nodeId === 'server')!.preparationId, action: 'prepare' as const }, action: 'upgrade' as const, contractVersion: 3 as const,
            components, status: 'pending' as const, createdAt: new Date(now()).toISOString() }
          current.hostDeploymentId = deployment.id; state.current.hostDeployments.push(deployment); await save(); return structuredClone(deployment)
        })
      }
      if (!deployment) return 'pending'
      if (deployment.status === 'ready') return 'ready'
      if (deployment.status === 'pending') return 'pending'
      return deployment.error ? { outcome: 'failed' as const, error: deployment.error } : 'failed'
    },
    async advanceHosts(execution: StoredDeploymentExecution) {
      const deployment = await withStore(async () => {
        const current = state.current.hostDeployments.find(item => item.id === execution.hostDeploymentId)
        if (!current?.coordinated || current.coordinated.planId !== execution.plan.id || current.coordinated.preparationId !== execution.hosts.find(host => host.nodeId === 'server')!.preparationId) throw new HttpError(409, 'Host preparation identity is missing or changed')
        const owner = deploymentOwnerStates(state.current).find(item => item.plan.id === execution.plan.id)
        if (!owner) throw new HttpError(409, 'Host deployment owner is missing')
        if (reconcileHostDeployment(current, deploymentOwnerStates(state.current))) await save()
        if (!owner.withdrawnAt && !['failed', 'rolled-back', 'revoked', 'superseded'].includes(owner.hosts.find(item => item.nodeId === 'server')!.phase) && current.status === 'ready' && current.coordinated.action === 'prepare') {
          current.coordinated.action = 'execute'; await save()
        }
        return structuredClone(current)
      })
      if (['ready', 'applying'].includes(deployment.status)) return 'pending'
      if (deployment.status === 'cancelled') return deployment.error ? { outcome: 'cancelled' as const, error: deployment.error } : 'cancelled'
      if (deployment.status !== 'completed') return deployment.error ? { outcome: 'failed' as const, error: deployment.error } : 'failed'
      const installed = await currentHostReleases()
      if (deployment.components.some(component => {
        const actual = component.componentId === 'control-host' ? installed.control : installed.business
        return actual.version !== component.to.version || actual.sha256 !== component.to.sha256
      })) return 'pending'
      return 'completed'
    },
  }
}
