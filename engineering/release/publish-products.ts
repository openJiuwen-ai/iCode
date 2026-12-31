// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { clientPlatformIds } from './contracts/client-platform.js'
import type { IncrementalPlan } from './incremental-plan.js'
import { sourceInputs, sourceVersionDeclarations } from './incremental-plan.js'
import type { NpmArtifactRegistry } from './src/npm-artifacts.js'
import { fetchNpmReleaseCatalog, commitNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { createProductRelease, sameProductContent, selectProductRelease } from './src/product-release.js'
import type { ProductReleases } from './contracts/product-release.js'
import type { ReleaseManifest } from './contracts/releases.js'

export function applicationPublicationVersion(base: string, channel: 'test' | 'prod', buildNumber?: string): string {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(base)) throw new Error('application publication requires a stable source declaration')
  if (channel === 'test' && !/^[1-9]\d*$/.test(buildNumber ?? '')) throw new Error('test application versions require the original publication run')
  return channel === 'test' ? `${base}-test.${buildNumber}` : base
}

export function applicationPublicationRoles(scope: string, members: readonly { componentId: string }[]) {
  const ids = new Set(members.map(member => member.componentId))
  const required = { client: [...clientPlatformIds, 'platform', 'bootstrap'], server: ['control-host', 'business-host', 'server-runtime', 'server-deployment', 'server-install'] }
  const roles = (['client', 'server'] as const).filter(role => required[role].every(id => ids.has(id)))
  for (const role of ['client', 'server'] as const) if ((scope === 'all' || scope === `${role}-full`) && !roles.includes(role)) throw new Error(`complete ${role} publication is missing installation materials`)
  return roles
}

export async function publishApplicationVersions(config: NpmArtifactRegistry, plan: Pick<IncrementalPlan, 'sourceCommit' | 'createdAt' | 'buildNumber'> & { request: Pick<IncrementalPlan['request'], 'scope' | 'channel' | 'ref'> }, combinationId: string) {
  const declarations = await sourceVersionDeclarations(plan.sourceCommit)
  if (!declarations.clientVersion || !declarations.serverVersion) throw new Error('publication source must declare both application versions')
  const versions = { client: declarations.clientVersion, server: declarations.serverVersion }
  const previous = await fetchNpmReleaseCatalog(config, undefined, { combinationIds: [combinationId],
    productVersions: (['client', 'server'] as const).flatMap(role => [{ role, version: versions[role] }, ...(plan.request.channel === 'test' && plan.buildNumber ? [{ role, version: `${versions[role]}-test.${plan.buildNumber}` }] : [])]) })
  if (!previous) throw new Error('application registration requires the published installation catalog')
  const combination = previous.catalog.combinations[combinationId]
  if (!combination || combination.product) throw new Error('published installation combination is missing')
  const roles = applicationPublicationRoles(plan.request.scope, combination.members)
  if (!roles.length) return { products: {} as ProductReleases, installationCombinationId: combinationId, catalogRevision: previous.catalog.revision }
  const releases = combination.members.filter(member => !['platform', 'bootstrap'].includes(member.componentId)).map(member => {
    const release = previous.catalog.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
    if (!release || release.sha256 !== member.sha256) throw new Error(`installation member unavailable: ${member.componentId}`)
    return release
  })
  const inputs = await sourceInputs(plan.sourceCommit, roles.map(role => role === 'client' ? 'bootstrap' : 'server-install'))
  const catalog = structuredClone(previous.catalog), products: ProductReleases = {}
  for (const role of roles) {
    const input = inputs[role === 'client' ? 'bootstrap' : 'server-install']
    if (!input) throw new Error(`missing ${role} assembly inputs`)
    const version = applicationPublicationVersion(versions[role], plan.request.channel, plan.buildNumber)
    const source = { ref: plan.request.ref, commit: plan.sourceCommit, ...(plan.buildNumber ? { buildNumber: plan.buildNumber, workflowUrl: `https://github.com/${publicationRepository}/actions/runs/${plan.buildNumber}` } : {}) }
    const candidate = createProductRelease(role, version, releases, plan.createdAt, { combination, assemblyInputSha256: input.sha256, source })
    const retained = selectProductRelease(previous.catalog, role, version)
    if (retained) {
      if (!sameProductContent(retained, candidate)) throw new Error(`application version already identifies different published content: ${role}@${version}; increment its declaration`)
      products[role] = retained
      continue
    }
    const latest = selectProductRelease(previous.catalog, role)
    if (plan.request.channel === 'test' && latest && sameProductContent(latest, candidate)) {
      products[role] = latest
      continue
    }
    products[role] = candidate
    catalog.combinations[candidate.id] = candidate
  }
  const added = Object.keys(catalog.combinations).some(id => !previous.catalog.combinations[id])
  const committed = added ? await commitNpmReleaseCatalog(config, { previous, catalog, mergeUnrelated: true }) : previous
  return { products, installationCombinationId: combinationId, catalogRevision: committed.catalog.revision }
}
