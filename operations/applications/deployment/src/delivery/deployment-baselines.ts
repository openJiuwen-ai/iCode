// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import type { ServerUpgradeOption } from '../../contracts/admin-deployment.js'
import type { DeploymentBaseline } from '../../contracts/deployment-plan.js'
import type { DeploymentSelection, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import type { ServerComponentQuery } from '../../contracts/server-component-view.js'
import type { ServiceDeploymentClient } from '../../contracts/service-runtime.js'
import { assertEnvironmentDeploymentAllowed } from '../environment-plugins.js'
import { analyzeDeploymentPlan } from '../runtime/deployment-plan.js'
import { isLocalPluginComponent } from '../runtime/deployment-isolation.js'
import {
  asConflictError,
  buildServerComponentQuery,
  candidateReleaseIds,
  computePreviewImpact,
  dependencyOnlyNodes,
  deploymentBaselineNodes,
  errorMessage,
  isServerRelease,
  type CatalogReleaseReference,
} from './deployment-analysis.js'
import { deploymentServiceRequirements } from './deployment-execution.js'
import { deploymentReleaseSnapshotId } from './deployment-history.js'
import { isolateInstallations } from './installation-isolation.js'

export interface BaselineReader {
  serverComponents(query?: ServerComponentQuery): Promise<Array<ComponentState & { previousVersion?: string; previousSha256?: string }>>
}

export async function resolveDeploymentBaselines(
  reader: BaselineReader,
  nodes: StoredNode[],
  releases: ReleaseManifest[],
  candidates: ReleaseManifest[] = releases,
  dependencyOnly: ReadonlySet<string> = new Set(),
  selectedCandidates: ReadonlySet<string> = new Set(),
  selection?: DeploymentSelection,
  capturedServer?: ComponentState[],
  options?: { replaceClientTargetsWithoutHistory?: boolean; deferredClientComponentIds?: ReadonlySet<string> },
): Promise<DeploymentBaseline[]> {
  if (selection?.clientValidationMode === 'version') {
    const catalog = new Map(releases.map(release => [`${release.componentId}@${release.version}`, release]))
    return [{ nodeId: 'server', role: 'server', components: [] }, ...nodes.map(node => {
      const components: DeploymentBaseline['components'] = []
      const isolated: NonNullable<DeploymentBaseline['isolated']> = []
      const localPlugins: NonNullable<DeploymentBaseline['localPlugins']> = []
      for (const component of node.components.filter(item => ['platform', 'feature', 'skill'].includes(item.type) && item.installation)) {
        checkInstallation(component.installation!)
        if (isLocalPluginComponent(component)) {
          localPlugins.push({
            componentId: component.id,
            version: component.version,
            source: component.source!,
            ...(component.hostApi !== undefined ? { hostApi: component.hostApi } : {}),
            ...(component.uiApi !== undefined ? { uiApi: component.uiApi } : {}),
            enabled: component.installation!.enabled,
            dependencies: checkedCatalogDependencyDeclarations(component.dependencies, component.id),
            installation: structuredClone(component.installation!),
          })
          continue
        }
        const release = catalog.get(`${component.id}@${component.version}`)
        if (release) components.push({ release, installation: structuredClone(component.installation!) })
        else {
          isolated.push({
            componentId: component.id,
            version: component.version,
            reason: '未发布版本（当前目录无历史记录）；保留本地安装，不阻塞升级',
            installed: {
              id: component.id,
              type: component.type,
              version: component.version,
              installation: structuredClone(component.installation!),
              ...(component.dependencies ? { dependencies: component.dependencies } : {}),
            },
          })
        }
      }
      return { nodeId: node.id, role: 'client' as const, platform: node.platform, components, ...(isolated.length ? { isolated } : {}), ...(localPlugins.length ? { localPlugins } : {}) }
    })]
  }
  let server = structuredClone(
    capturedServer ?? await reader.serverComponents(
      selection?.disableTargets?.length
        ? undefined
        : selection ? buildServerComponentQuery(nodes, [...releases, ...candidates], selectedCandidates) : undefined,
    ),
  )
  const serverTarget = candidates.some(release => selectedCandidates.has(`${release.componentId}@${release.version}`)
    && (release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service'))
  if (selection && !selection.disableTargets?.length && !serverTarget && (!selection.allLatest || selection.scope === 'client')) {
    const releasesById = new Map(releases.map(release => [`${release.componentId}@${release.version}`, release]))
    const required = new Set<string>()
    const addService = (owner: string, dependencies: ReleaseManifest['dependencies']) => {
      for (const dependency of checkedCatalogDependencyDeclarations(dependencies, owner)) if (dependency.host === 'service') required.add(dependency.componentId)
    }
    const addProvider = (owner: string, dependencies: ReleaseManifest['dependencies']) => {
      for (const dependency of checkedCatalogDependencyDeclarations(dependencies, owner)) if (dependency.host !== 'core') required.add(dependency.componentId)
    }
    for (const node of nodes) {
      for (const component of node.components) {
        const installed = releasesById.get(`${component.id}@${component.version}`)
        addService(component.id, installed?.dependencies ?? component.dependencies)
      }
    }
    for (const release of candidates) {
      if (selectedCandidates.has(`${release.componentId}@${release.version}`)
        && release.hostApi !== 'server-host-v1' && releaseHost(release.hostApi) !== 'service') {
        addService(release.componentId, release.dependencies)
      }
    }
    let before: number
    do {
      before = required.size
      for (const component of server) {
        if (required.has(component.id)) {
          const installed = releasesById.get(`${component.id}@${component.version}`)
          addProvider(component.id, installed?.dependencies ?? component.dependencies)
        }
      }
    } while (required.size !== before)
    server = server.filter(component => required.has(component.id))
  }
  const candidateClientNodes = new Set(selection ? nodes.filter(node => !dependencyOnly.has(node.id)).map(node => node.id) : [])
  return isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: server },
      ...nodes.map(node => ({ nodeId: node.id, role: 'client' as const, platform: node.platform, components: node.components })),
    ],
    releases,
    candidates,
    dependencyOnly,
    selectedCandidates,
    candidateClientNodes,
    options,
  )
}

export function buildFrozenDeploymentPlan(
  preview: Pick<StoredDeploymentPreview, 'createdBy' | 'catalogRevision' | 'releaseSnapshotId' | 'selection' | 'hostTargets' | 'candidateId' | 'retirementTargets'>,
  actual: DeploymentBaseline[],
  releases: ReleaseManifest[],
  options: {
    candidate?: MainCandidate
    createdAt: string
    prepareTimeoutMs: number
    environmentPlugins: EnvironmentPlugins
  },
) {
  try {
    const result = analyzeDeploymentPlan({
      ...preview.selection,
      ...(preview.selection.mainRollout && preview.hostTargets.length ? { allLatest: false } : {}),
      hostTargets: preview.hostTargets,
      retirementTargets: preview.retirementTargets?.map(({ nodeId, ...retirement }) => ({ nodeId, retirement })),
      baselines: actual,
      releases,
      candidate: options.candidate,
      catalogRevision: preview.catalogRevision,
      createdBy: preview.createdBy,
      createdAt: options.createdAt,
      prepareTimeoutMs: options.prepareTimeoutMs,
    })
    assertEnvironmentDeploymentAllowed(result.plan, options.environmentPlugins)
    for (const host of result.plan.hosts) deploymentServiceRequirements(result.plan, host)
    return result
  } catch (error) {
    return asConflictError(error)
  }
}

export async function readDeploymentIsolation(deps: {
  serverComponents: BaselineReader['serverComponents']
  catalog(references?: CatalogReleaseReference[]): Promise<{ releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }>
  snapshotNodes(): Promise<StoredNode[]>
  observe: ObserveService
}) {
  const server = await deps.serverComponents()
  const catalog = await deps.catalog(server.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version })))
  const actual = await resolveDeploymentBaselines(deps, await deps.snapshotNodes(), catalog.baselineReleases, catalog.releases, undefined, undefined, undefined, server)
  const isolated = actual.flatMap(host => (host.isolated ?? []).map(item => ({ nodeId: host.nodeId, ...item })))
  deps.observe.event('control.deployment.isolation.read', { isolated: isolated.length, hosts: actual.length })
  return isolated
}

export async function computeServerUpgradeOptions(deps: {
  serverComponents: BaselineReader['serverComponents']
  catalog(references?: CatalogReleaseReference[]): Promise<{ candidate?: MainCandidate; revision: string; releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }>
  snapshotNodes(): Promise<StoredNode[]>
  environmentPlugins(): EnvironmentPlugins
  prepareTimeoutMs: number
  offlineAfterMs: number
  now(): number
  timestamp(): string
  observe: ObserveService
}): Promise<ServerUpgradeOption[]> {
  const [nodes, server] = await Promise.all([deps.snapshotNodes(), deps.serverComponents()])
  const catalog = await deps.catalog(server.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version })))
  const latest = new Map(latestComponentReleases(catalog.releases.filter(isServerRelease), compareReleaseVersions).map(release => [release.componentId, release]))
  const options: ServerUpgradeOption[] = []
  for (const component of [...server].sort((a, b) => a.id.localeCompare(b.id))) {
    const target = latest.get(component.id)
    if (!target) {
      options.push({ componentId: component.id, currentVersion: component.version, status: 'unavailable', reason: '发布目录没有可用目标版本' })
      continue
    }
    if (component.version === target.version && component.installation?.artifactSha256 === target.sha256) {
      options.push({ componentId: component.id, currentVersion: component.version, targetVersion: target.version, status: 'current' })
      continue
    }
    const selection: DeploymentSelection = { nodeIds: [], targets: [{ componentId: target.componentId, version: target.version }], scope: 'server' }
    const relevantNodes = deploymentBaselineNodes(selection, catalog.baselineReleases, nodes)
    let actual: DeploymentBaseline[] | undefined
    try {
      actual = await resolveDeploymentBaselines(deps, relevantNodes, catalog.baselineReleases, catalog.releases, dependencyOnlyNodes(selection, relevantNodes), candidateReleaseIds(selection, catalog.releases), selection, server)
      const previewValue = {
        createdBy: 'server-options',
        catalogRevision: catalog.revision,
        releaseSnapshotId: deploymentReleaseSnapshotId(catalog.revision, catalog.releases, catalog.baselineReleases),
        ...(catalog.candidate ? { candidateId: catalog.candidate.id } : {}),
        selection,
        hostTargets: [],
      }
      const { plan, compatibilityWarnings } = buildFrozenDeploymentPlan(previewValue, actual, catalog.releases, {
        candidate: catalog.candidate,
        createdAt: deps.timestamp(),
        prepareTimeoutMs: deps.prepareTimeoutMs,
        environmentPlugins: deps.environmentPlugins(),
      })
      const impact = computePreviewImpact(selection, catalog.releases, server, relevantNodes, actual, plan, compatibilityWarnings, { now: deps.now, offlineAfterMs: deps.offlineAfterMs })
      const blocked = impact.server.blocked.find(item => item.componentId === component.id)
      if (blocked) {
        options.push({
          componentId: component.id,
          currentVersion: component.version,
          targetVersion: target.version,
          status: 'blocked',
          reason: blocked.reasons.map(item => item.reason).join('；'),
          blockers: blocked.reasons.map(item => ({
            ...item,
            ...(nodes.find(node => node.id === item.nodeId)?.hostname ? { nodeName: nodes.find(node => node.id === item.nodeId)!.hostname } : {}),
          })),
        })
      } else {
        options.push({ componentId: component.id, currentVersion: component.version, targetVersion: target.version, status: 'available' })
      }
    } catch (error) {
      const blocked = actual
        ? computePreviewImpact(selection, catalog.releases, server, relevantNodes, actual, undefined, [], { now: deps.now, offlineAfterMs: deps.offlineAfterMs }, [errorMessage(error)]).server.blocked[0]
        : undefined
      options.push({
        componentId: component.id,
        currentVersion: component.version,
        targetVersion: target.version,
        status: 'blocked',
        reason: errorMessage(error),
        ...(blocked?.reasons.length ? {
          blockers: blocked.reasons.map(item => ({
            ...item,
            ...(nodes.find(node => node.id === item.nodeId)?.hostname ? { nodeName: nodes.find(node => node.id === item.nodeId)!.hostname } : {}),
          })),
        } : {}),
      })
    }
  }
  deps.observe.event('control.deployment.server-options.read', { components: options.length, blocked: options.filter(option => option.status === 'blocked').length })
  return options
}

export async function stageDeploymentToolPayload(
  dataDir: string,
  fetchToolArtifact: (release: ReleaseManifest, payload: { tarball: string; sha256: string }) => Promise<Buffer>,
  release: ReleaseManifest,
  payload: { tarball: string; sha256: string },
): Promise<Buffer> {
  const destination = join(dataDir, 'deployment-tools', payload.sha256)
  const fetchPayload = async (): Promise<Buffer> => {
    const bytes = await fetchToolArtifact(release, payload)
    if (sha256(bytes) !== payload.sha256) throw new Error('prepared tool payload digest differs from the declared tool')
    await mkdir(dirname(destination), { recursive: true })
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flush: true })
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true })
    }
    return bytes
  }
  try {
    const staged = await readFile(destination)
    if (sha256(staged) === payload.sha256) return staged
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return fetchPayload()
}

export async function pushReleaseTools(
  dataDir: string,
  business: ServiceDeploymentClient,
  fetchToolArtifact: (release: ReleaseManifest, payload: { tarball: string; sha256: string }) => Promise<Buffer>,
  release: ReleaseManifest,
): Promise<void> {
  if (!release.tools?.length) return
  if (!business.applyTool) throw new Error(`Service does not support declared tool delivery: ${release.componentId}`)
  for (const tool of release.tools) {
    for (const [platform, payload] of Object.entries(tool.platforms)) {
      await business.applyTool(
        { name: tool.name, version: tool.version, platform, sha256: payload.sha256 },
        await stageDeploymentToolPayload(dataDir, fetchToolArtifact, release, payload),
      )
    }
  }
}
