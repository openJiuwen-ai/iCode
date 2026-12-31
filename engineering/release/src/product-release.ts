// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseCombination } from '../contracts/release-combination.js'
import type { ReleaseManifest, ReleaseSource } from '../contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { ProductRelease } from '../contracts/product-release.js'
import { productMember } from '../contracts/product-release.js'
import { clientPlatformIds } from '../contracts/client-platform.js'
import { compareReleaseVersions, isReleaseVersion } from '../contracts/release-versions.js'
import { checkedReleaseCombination, combinationId, releaseMetadataSha256 } from './release-combination.js'
import { sha256 } from './releases.js'

export function createProductRelease(role: 'client' | 'server', version: string, releases: ReleaseManifest[], createdAt: string, installation?: { combination: ReleaseCombination; assemblyInputSha256: string; source: ReleaseSource }): ProductRelease {
  if (!['client', 'server'].includes(role) || !isReleaseVersion(version) || !releases.length
    || releases.some(release => !release.source || !release.builtAt || !release.npmArtifact || release.publisher !== 'icode-teams-official')) throw new Error('verified official product releases required')
  const requiredComponentIds = role === 'client' ? [...clientPlatformIds] : ['control-host', 'business-host']
  const owned = releases.filter(release => productMember(role, release))
  const members = [...owned].sort((a, b) => a.componentId.localeCompare(b.componentId)).map(release => ({ componentId: release.componentId,
    version: release.version, sha256: release.sha256, metadataSha256: releaseMetadataSha256(release), source: release.source!, builtAt: release.builtAt!,
    hostApi: release.hostApi, dependencies: release.dependencies ?? [], npmArtifact: release.npmArtifact }))
  if (requiredComponentIds.some(id => !members.some(member => member.componentId === id && productMember(role, member)))) throw new Error('product required platform is incomplete')
  if (!version.includes('-') && members.some(member => member.version.includes('-'))) throw new Error('stable product cannot contain test components')
  const source = installation?.source ?? [...owned].sort((a, b) => b.builtAt!.localeCompare(a.builtAt!) || a.componentId.localeCompare(b.componentId))[0]!.source!
  const content = { schemaVersion: 2 as const, version, product: { role, requiredComponentIds, ...(installation ? { assemblyInputSha256: installation.assemblyInputSha256, materials: installation.combination.members.filter(member => (role === 'client' ? ['platform', 'bootstrap'] : ['server-runtime', 'server-install', 'server-deployment', 'control-cli']).includes(member.componentId)).map(({ publicationBatch: _batch, ...member }) => member) } : {}) }, source, scope: `${role}-product`, projectDefault: false,
    operationKey: sha256(Buffer.from(JSON.stringify({ role, version, members }))), createdAt, members, runtimes: role === 'client' ? installation?.combination.runtimes ?? [] : [] }
  return checkedReleaseCombination({ ...content, id: combinationId(content) }) as ProductRelease
}

export function selectProductRelease(catalog: ReleaseCatalogSnapshot, role: 'client' | 'server', version?: string): ProductRelease | undefined {
  const matches = Object.values(catalog.combinations).filter((release): release is ProductRelease => release.product?.role === role && !!release.version
    && (version === undefined || release.version === version))
  if (version !== undefined && matches.length > 1) throw new Error('ambiguous product version')
  const selected = matches.sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
  if (!selected) return
  checkedReleaseCombination(selected)
  if ([...selected.members, ...(selected.product.materials ?? [])].some(member => catalog.withdrawn?.some(item => item.componentId === member.componentId && item.version === member.version))) throw new Error('product contains a withdrawn release')
  return selected
}

export function sameProductContent(left: ProductRelease, right: ProductRelease): boolean {
  const content = (release: ProductRelease) => ({ role: release.product.role, members: release.members,
    assemblyInputSha256: release.product.assemblyInputSha256, runtimes: release.runtimes,
    materials: release.product.role === 'server' ? release.product.materials : undefined })
  return JSON.stringify(content(left)) === JSON.stringify(content(right))
}

export function productsForReleases(catalog: ReleaseCatalogSnapshot, releases: readonly ReleaseManifest[]) {
  const products: import('../contracts/product-release.js').ProductReleases = {}
  for (const role of ['client', 'server'] as const) {
    const matches = Object.values(catalog.combinations).filter((item): item is ProductRelease => item.product?.role === role && !!item.version
      && item.members.every(member => releases.some(release => release.componentId === member.componentId && release.version === member.version && release.sha256 === member.sha256))
      && (item.product.materials ?? []).filter(member => !['platform', 'bootstrap'].includes(member.componentId)).every(member => !releases.some(release => release.componentId === member.componentId) || releases.some(release => release.componentId === member.componentId && release.version === member.version && release.sha256 === member.sha256)))
    const selected = matches.sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
    if (!selected) throw new Error(`frozen selection has no published ${role} application version`)
    products[role] = selected
  }
  return products
}
