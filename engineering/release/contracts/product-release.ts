// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from './releases.js'
import type { ReleaseCombination } from './release-combination.js'
import { releaseHost } from './release-dependencies.js'
import { clientPlatformIds } from './client-platform.js'
import { pluginCatalog } from './plugin-catalog.generated.js'

export type ProductRelease = ReleaseCombination & { version: string; product: NonNullable<ReleaseCombination['product']> }
export interface ProductInstallation {
  release: ProductRelease
  deploymentId: string
}
export interface ProductVersionState {
  version?: string
  releaseId?: string
  deploymentId?: string
  status: 'verified' | 'modified' | 'unconfirmed'
  differences: string[]
}
export const productMember = (role: 'client' | 'server', member: { hostApi: string }) => role === 'client'
  ? ['core', 'resource'].includes(releaseHost(member.hostApi) ?? '')
  : member.hostApi === 'server-host-v1' || releaseHost(member.hostApi) === 'service'

export function productVersionState(
  installation: ProductInstallation | undefined,
  components: readonly {
    id: string; version: string; installation?: { version: string; artifactSha256?: string; enabled: boolean }
  }[],
  options?: { disabledComponentIds?: readonly string[] },
): ProductVersionState {
  if (!installation) return { status: 'unconfirmed', differences: [] }
  const { release, deploymentId } = installation
  const differences: string[] = []
  const disabled = new Set(options?.disabledComponentIds ?? [])
  const managed = new Set<string>(release.product.role === 'client'
    ? [...clientPlatformIds, ...pluginCatalog.flatMap(plugin => plugin.client ? [plugin.client] : []), 'skill-teams-collaboration', 'skill-teams-configuration', 'skill-teams-domain-sharing']
    : ['control-host', 'business-host', ...pluginCatalog.flatMap(plugin => plugin.service ? [plugin.service] : [])])
  for (const actual of components) if (actual.installation?.enabled && managed.has(actual.id)
    && !release.members.some(member => member.componentId === actual.id && productMember(release.product.role, member))) differences.push(actual.id)
  for (const member of release.members.filter(member => productMember(release.product.role, member))) {
    if (disabled.has(member.componentId) && !release.product.requiredComponentIds.includes(member.componentId)) continue
    const actual = components.find(component => component.id === member.componentId)
    if (!actual?.installation?.enabled || actual.version !== member.version || actual.installation.version !== member.version
      || actual.installation.artifactSha256 !== member.sha256) differences.push(member.componentId)
  }
  return { version: release.version, releaseId: release.id, deploymentId, status: differences.length ? 'modified' : 'verified', differences }
}

export type ProductReleases = Partial<Record<'client' | 'server', ProductRelease>>

const isExternalSignedFeedRelease = (release: ReleaseManifest) =>
  release.npmArtifact === undefined && release.sourceKind === 'teams' && typeof release.publisher === 'string'

export function assertProductReleases(value: unknown, releases: readonly ReleaseManifest[], options?: { allowExternalFeeds?: boolean }): ProductReleases {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['client', 'server'].includes(key))) throw new Error('invalid frozen application versions')
  const products = value as ProductReleases
  const managedReleases = options?.allowExternalFeeds ? releases.filter(release => !isExternalSignedFeedRelease(release)) : releases
  for (const role of ['client', 'server'] as const) {
    const product = products[role]
    if (!product) continue
    if (product.product?.role !== role || !/^[a-f0-9]{64}$/.test(product.id) || !product.version || !Array.isArray(product.members)) throw new Error('invalid frozen application version')
    for (const material of product.product.materials ?? []) {
      const actual = managedReleases.find(release => release.componentId === material.componentId)
      if (actual && (actual.version !== material.version || actual.sha256 !== material.sha256)) throw new Error(`application material differs from frozen selection: ${role}/${material.componentId}`)
    }
    for (const actual of managedReleases.filter(release => productMember(role, release))) {
      if (!product.members.some(member => member.componentId === actual.componentId && member.version === actual.version && member.sha256 === actual.sha256)) throw new Error(`selected component is outside application version: ${role}/${actual.componentId}`)
    }
    for (const member of product.members) {
      const actual = managedReleases.find(release => release.componentId === member.componentId)
      if (!actual && !product.product.requiredComponentIds.includes(member.componentId)) continue
      if (!actual || actual.version !== member.version || actual.sha256 !== member.sha256) throw new Error(`application version differs from frozen release selection: ${role}/${member.componentId}`)
    }
  }
  return products
}
