// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { assertProductReleases, type ProductReleases } from '../../../../engineering/release/contracts/product-release.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { selectProductRelease } from '../../../../engineering/release/src/product-release.js'
import { assertArchivedServerReleases, serverReleaseSelectionId } from '../../../../engineering/release/src/server-release-selection.js'
import { validateReleaseSet } from '../../../../engineering/release/validation/release-set.js'

export interface Selection {
  selectionId: string
  products: ProductReleases
  releases: ReleaseManifest[]
}

export function selectStableProducts(source: ReleaseCatalogSnapshot, versions: { client?: string; server?: string } = {}): Selection {
  const products: ProductReleases = {}
  const members = new Map<string, ReleaseManifest>()
  for (const role of ['server', 'client'] as const) {
    const version = versions[role] ?? Object.values(source.combinations)
      .filter(item => item.product?.role === role && item.version && !item.version.includes('-'))
      .map(item => item.version!).sort((a, b) => compareReleaseVersions(b, a))[0]
    const product = version && !version.includes('-') && selectProductRelease(source, role, version)
    if (!product || !product.product.materials?.length) throw new Error('stable published product and installation materials required for ' + role)
    products[role] = product
    for (const member of [...product.members, ...product.product.materials]) {
      if (member.version.includes('-')) throw new Error('test component in stable product')
      if (['bootstrap', 'platform', 'server-install'].includes(member.componentId)) continue
      const release = source.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
      if (!release || release.sha256 !== member.sha256 || members.has(member.componentId)) throw new Error('missing, duplicate or changed product member ' + member.componentId)
      members.set(member.componentId, release)
    }
  }
  const releases = [...members.values()].sort((a, b) => a.componentId.localeCompare(b.componentId))
  assertArchivedServerReleases(releases, source)
  assertProductReleases(products, releases)
  validateReleaseSet(releases)
  return { selectionId: serverReleaseSelectionId(releases), products, releases }
}

type Receipt = { selectionId: string; products: ProductReleases; deploymentId: string; status: string; nodeId: string }
export interface Acceptance {
  origin: string
  target: string
  server: { selectionId: string; products: ProductReleases; deploymentId: string; ready: boolean; serverReady: boolean; publicIngressReady: boolean }
  client: Receipt & { outcome: string; origin: string }
  business: Receipt & { evidenceSha256: string; operations: unknown[] }
}

export function assertAcceptance(selection: Selection, required: string[], results: Acceptance[]) {
  if (!required.length || required.length !== new Set(required).size || results.length !== required.length
    || new Set(results.map(result => result.target)).size !== results.length
    || !required.every(origin => new URL(origin).origin === origin && origin.startsWith('https://') && results.some(result => result.origin === origin))) throw new Error('incomplete or duplicate acceptance environments')
  for (const { origin, server, client, business } of results) {
    if (!server.ready || !server.serverReady || !server.publicIngressReady || !/^[a-f0-9]{64}$/.test(server.deploymentId)
      || new URL(client.origin).origin !== origin || !client.nodeId || business.nodeId !== client.nodeId
      || client.status !== 'verified' || !['already-target', 'completed'].includes(client.outcome)
      || business.status !== 'verified' || !business.operations?.length || !/^[a-f0-9]{64}$/.test(business.evidenceSha256)
      || [server, client, business].some(receipt => receipt.deploymentId !== server.deploymentId
        || receipt.selectionId !== selection.selectionId || !isDeepStrictEqual(receipt.products, selection.products))) throw new Error('inconsistent server, client or business acceptance')
  }
}
