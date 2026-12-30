// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertEnvironmentCandidate } from '../../../../engineering/release/src/environment-releases.js'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'
import { selectProductRelease } from '../../../../engineering/release/src/product-release.js'
import { checkedMainCandidate, assertCandidateRelease, assertCurrentMainCandidate } from '../../../../engineering/release/src/main-candidate.js'
import type { DeploymentPolicy } from '../contracts/deployment-policy.js'

export async function loadDeploymentCandidate(policy: DeploymentPolicy): Promise<MainCandidate | undefined> {
  return policy.candidateFile ? checkedMainCandidate(JSON.parse(await readFile(policy.candidateFile!, 'utf8'))) : undefined
}

export async function createInstallationCatalog(capabilities: {
  policy: DeploymentPolicy
  assertMainAccepted?(candidate: MainCandidate): Promise<void>
  hasNpmRegistry: boolean
  catalogVersion?: string
  clientProductReleaseId?: string
  remoteCatalog(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>
}) {
  const { clientProductReleaseId, catalogVersion } = capabilities
  if (clientProductReleaseId !== undefined && (capabilities.policy.purpose !== 'dev' || !capabilities.hasNpmRegistry
    || !catalogVersion || !/^0\.0\.0-c[a-f0-9]{64}$/.test(catalogVersion) || !/^[a-f0-9]{64}$/.test(clientProductReleaseId))) {
    throw new Error('a pinned client product requires a fixed TEST npm catalog and an immutable product ID')
  }
  if (capabilities.policy.purpose !== 'dev') {
    if (!capabilities.hasNpmRegistry) throw new Error('main requires the shared npm registry')
    await loadDeploymentCandidate(capabilities.policy)
  }
  return async (selection?: CatalogSelection) => {
    if (clientProductReleaseId !== undefined && selection === undefined) {
      const captured = await capabilities.remoteCatalog({ includeCurrent: false, combinationIds: [clientProductReleaseId] })
      if (!captured || `0.0.0-c${captured.revision}` !== catalogVersion
        || selectProductRelease(captured, 'client')?.id !== clientProductReleaseId) throw new Error('pinned client product differs from its fixed catalog')
      return captured
    }
    const candidate = await loadDeploymentCandidate(capabilities.policy)
    const captured = await capabilities.remoteCatalog(candidate ? { ...selection, mainCandidateIds: [...new Set([...selection?.mainCandidateIds ?? [], candidate.id])], promotionIds: [...new Set([...selection?.promotionIds ?? [], candidate.id])] } : selection)
    if (!candidate) {
      if (capabilities.policy.purpose === 'main') {
        if (!captured) throw new Error('main requires a trusted npm catalog')
        const stable = <T>(versions: Record<string, T>) => Object.fromEntries(Object.entries(versions).filter(([version]) => !version.includes('-')))
        return { ...captured, releases: Object.fromEntries(Object.entries(captured.releases).map(([id, versions]) => [id, stable(versions)])),
          platform: stable(captured.platform), bootstrap: stable(captured.bootstrap),
          features: Object.fromEntries(Object.entries(captured.features).map(([id, versions]) => [id, stable(versions)])) }
      }
      if (capabilities.policy.purpose === 'prod' && (!captured?.productionConfirmation || !capabilities.policy.productionArchive?.endsWith(`/${captured.productionConfirmation.id}/confirmation.json`))) throw new Error('production installation requires the configured MAIN confirmation')
      return captured
    }
    if (capabilities.policy.purpose === 'main') {
      if (!capabilities.assertMainAccepted) throw new Error('MAIN acceptance verifier is required for ordinary installation selection')
      await capabilities.assertMainAccepted(candidate)
    }
    if (!captured) throw new Error('main requires a trusted npm catalog')
    return candidateCatalog(candidate, captured, capabilities.policy.purpose as 'main' | 'prod')
  }
}

export function assertDeploymentCandidateRelease(candidate: MainCandidate, release: ReleaseManifest): void {
  const selected = release && candidate.components.find(item => item.release.componentId === release.componentId)?.release
  assertCandidateRelease(candidate, selected ? deploymentPublicationManifest(selected, release) : release)
}

export function assertDeploymentRelease(selected: ReleaseManifest, release: ReleaseManifest): void {
  if (!isDeepStrictEqual(selected, deploymentPublicationManifest(selected, release))) throw new Error(`deployment publication changed: ${selected.componentId}@${selected.version}`)
}

function deploymentPublicationManifest(selected: ReleaseManifest, release: ReleaseManifest): ReleaseManifest {
  let compared = release
  if (selected && release.artifact !== selected.artifact) {
    const url = new URL(release.artifact)
    if (url.username || url.password || url.hash || url.pathname !== `/artifacts/sha256/${selected.sha256}`
      || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('invalid main deployment artifact transport')
    compared = { ...release, artifact: selected.artifact }
  }
  return compared
}

export function candidateCatalog(candidate: MainCandidate, catalog: ReleaseCatalogSnapshot, environment: 'main' | 'prod' = 'main'): ReleaseCatalogSnapshot {
  assertEnvironmentCandidate(candidate, catalog, environment)
  assertCurrentMainCandidate(candidate)
  const releases: ReleaseCatalogSnapshot['releases'] = {}
  for (const { release } of candidate.components) {
    const current = catalog.releases[release.componentId]?.[release.version] as ReleaseManifest | undefined
    if (!current || catalog.withdrawn?.some(item => item.channel === 'test' && item.componentId === release.componentId && item.version === release.version)) throw new Error(`main candidate member missing or withdrawn: ${release.componentId}`)
    assertCandidateRelease(candidate, current)
    releases[release.componentId] = { [release.version]: current }
  }
  if (candidate.combination.scope === 'catalog') return { ...catalog,
    selectedRelease: { candidateId: candidate.id, combinationId: candidate.combination.id },
    install: undefined, features: {}, releases, platform: {}, bootstrap: {}, combinations: { [candidate.combination.id]: candidate.combination } }
  const platform = candidate.combination.members.find(member => member.componentId === 'platform')
  const bootstrap = candidate.combination.members.find(member => member.componentId === 'bootstrap')
  if (!platform || !bootstrap || !catalog.platform[platform.version] || !catalog.bootstrap[bootstrap.version]
    || !isDeepStrictEqual(catalog.combinations[candidate.combination.id], candidate.combination)) throw new Error('main client bootstrap combination is unavailable')
  return { ...catalog, selectedRelease: { candidateId: candidate.id, combinationId: candidate.combination.id }, install: undefined, features: {}, releases, platform: { [platform.version]: catalog.platform[platform.version] },
    bootstrap: { [bootstrap.version]: catalog.bootstrap[bootstrap.version] }, combinations: { [candidate.combination.id]: candidate.combination } }
}
