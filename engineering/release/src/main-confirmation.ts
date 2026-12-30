// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository } from '../registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { assertMainRunEvidence, type MainRunEvidence } from '../../../operations/applications/deployment/src/main-run-evidence.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { ProductionConfirmation } from '../contracts/production-confirmation.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { checkedProductionConfirmation, productionConfirmationId } from './production-archive.js'
import { assertArchivedServerReleases, serverReleaseSelectionId } from './server-release-selection.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import { checkedCatalog } from './npm-release-catalog.js'
import { assertProductReleases, type ProductReleases } from '../contracts/product-release.js'
import { isDeepStrictEqual } from 'node:util'

interface ValidationResult { selectionId: string; deploymentId?: string; ready?: boolean; serverReady?: boolean; status?: string }
export interface MainConfirmationInput {
  run: { id: number; run_attempt: number; path: string; head_branch: string; event: string; status: string; conclusion: string | null; repository: { full_name: string } }
  jobs: Array<{ name: string; conclusion: string | null; status: string }>
  products: ProductReleases
  releases: ReleaseManifest[]
  server: ValidationResult
  client: ValidationResult
  business: ValidationResult
  actorId: string
  confirmedAt: string
}

export function confirmMainDeployment(input: MainConfirmationInput, source: ReleaseCatalogSnapshot): ProductionConfirmation {
  const { run } = input
  if (!publicationEnabled || run.repository.full_name !== publicationRepository || run.path !== '.github/workflows/deploy-main.yml' || run.head_branch !== 'main'
    || run.event !== 'workflow_dispatch' || run.status !== 'completed' || run.conclusion !== 'success') throw new Error('confirmation requires a successful original MAIN deployment')
  for (const name of ['deploy-archived', 'client-validation', 'business-validation']) {
    if (!input.jobs.some(job => job.name === name && job.status === 'completed' && job.conclusion === 'success')) throw new Error(`MAIN validation has not passed: ${name}`)
  }
  return buildConfirmation(input, source, { runId: run.id, attempt: run.run_attempt })
}

export function confirmMainEvidence(evidence: MainRunEvidence, runId: number, source: ReleaseCatalogSnapshot, actorId: string, confirmedAt: string): ProductionConfirmation {
  assertMainRunEvidence(evidence, runId)
  return buildConfirmation({ ...evidence, actorId, confirmedAt }, source,
    { runId, attempt: evidence.source.original?.attempt ?? evidence.source.run.run_attempt })
}

export type DeploymentEvidence = Pick<MainConfirmationInput, 'releases' | 'products' | 'server' | 'client' | 'business' | 'actorId' | 'confirmedAt'>

export function confirmVerifiedDeployment(input: DeploymentEvidence, source: ReleaseCatalogSnapshot, runId: number) {
  if (!input.products.server || !input.products.client || input.server.deploymentId !== input.client.deploymentId
    || Object.values(input.products).some(product => product.version.includes('-'))) throw new Error('verified stable application identities and original server deployment required')
  return buildConfirmation(input, source, { runId, attempt: 1 })
}

function buildConfirmation(input: DeploymentEvidence, source: ReleaseCatalogSnapshot, main: { runId: number; attempt: number }): ProductionConfirmation {
  const { selectionId, catalog } = prepareProductionCatalog(input, source)
  const body: Omit<ProductionConfirmation, 'id'> = { schemaVersion: 1, main: { ...main, selectionId, deploymentId: input.client.deploymentId! },
    confirmedBy: input.actorId, confirmedAt: input.confirmedAt, catalog }
  return checkedProductionConfirmation({ ...body, id: productionConfirmationId(body) })
}

export function prepareProductionCatalog(input: Omit<DeploymentEvidence, 'actorId' | 'confirmedAt'>, source: ReleaseCatalogSnapshot) {
  const { releases, server, client, business } = input
  assertArchivedServerReleases(releases, source)
  if (releases.some(release => source.withdrawn?.some(w => w.componentId === release.componentId && w.version === release.version))) throw new Error('MAIN contains a withdrawn production component')
  const selectionId = serverReleaseSelectionId(releases)
  if (server.selectionId !== selectionId || !server.ready || !server.serverReady || client.selectionId !== selectionId || business.selectionId !== selectionId
    || client.status !== 'verified' || business.status !== 'verified' || !/^[a-f0-9]{64}$/.test(client.deploymentId ?? '') || client.deploymentId !== business.deploymentId) throw new Error('MAIN results do not prove the same installed selection and deployment')
  const products = assertProductReleases(input.products, releases)
  const selected = new Map(releases.map(release => [release.componentId, release]))
  if (releases.some(release => release.version.includes('-'))) throw new Error('production confirmation requires stable MAIN versions')
  const installation = (Object.values(source.releases['server-install'] ?? {}) as ReleaseManifest[])
    .sort((a, b) => compareReleaseVersions(b.version, a.version)).find(release => (!products.server || products.server.product.materials?.some(member => member.componentId === 'server-install' && member.version === release.version && member.sha256 === release.sha256)) && !release.version.includes('-') && release.serverInstallation
      && release.serverInstallation.runtime.version === selected.get('server-runtime')?.version
      && release.serverInstallation.runtime.sha256 === selected.get('server-runtime')?.sha256
      && Object.entries(release.serverInstallation.components).every(([id, version]) => !selected.has(id) || selected.get(id)?.version === version)
      && !source.withdrawn?.some(w => w.componentId === release.componentId && w.version === release.version))
  if (!installation) throw new Error('MAIN has no matching published first-installation baseline; prepare its installation materials in MAIN before confirmation')
  const installer = selected.get('client-installer')
  if (!installer) throw new Error('MAIN is missing its validated client installer')
  const bootstrapVersion = Object.keys(source.bootstrap).filter(version => {
    const bootstrap = source.bootstrap[version] as { bom?: { components?: Array<{ componentId: string; version: string }> } }
    return (!products.client || products.client.product.materials?.some(member => member.componentId === 'bootstrap' && member.version === version)) && !version.includes('-') && source.platform[version] && bootstrap.bom?.components?.some(member => member.componentId === 'client-installer' && member.version === installer.version)
  })
    .sort((a, b) => compareReleaseVersions(b, a))[0]
  if (!bootstrapVersion) throw new Error('MAIN has no published client bootstrap matching its validated installer')
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: source.revision,
    releases: Object.fromEntries([...releases, installation].map(release => [release.componentId, { [release.version]: release }])),
    platform: { [bootstrapVersion]: source.platform[bootstrapVersion] }, bootstrap: { [bootstrapVersion]: source.bootstrap[bootstrapVersion] }, features: {}, combinations: {} }
  for (const product of Object.values(products)) {
    if (!isDeepStrictEqual(source.combinations[product.id], product)) throw new Error('MAIN application version differs from its frozen publication')
    catalog.combinations[product.id] = product
    for (const member of [...product.members, ...(product.product.materials ?? [])]) {
      if (member.componentId === 'bootstrap' || member.componentId === 'platform') {
        catalog[member.componentId][member.version] = source[member.componentId][member.version]
      } else {
        const release = source.releases[member.componentId]?.[member.version]
        if (!release) throw new Error('frozen application material is missing')
        ;(catalog.releases[member.componentId] ??= {})[member.version] = release
      }
    }
  }
  checkedCatalog(catalog)
  return { selectionId, catalog }
}
