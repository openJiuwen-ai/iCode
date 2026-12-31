// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { atomicWrite } from '../../framework/shared/atomic-file/atomic-file.js'
import { assertProductReleases, type ProductReleases } from './contracts/product-release.js'
import { fileURLToPath } from 'node:url'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildReleaseCatalog } from './src/release-catalog.js'
import { checkedPublicationBatch } from './src/publication-batch.js'
import { checkedReleaseCombination } from './src/release-combination.js'
import type { ReleaseCombination } from './contracts/release-combination.js'
import { assertFrozenReleaseMember } from './src/release-combination.js'
import { checkedFrozenRelease } from './src/release-format.js'
import type { ReleaseManifest } from './contracts/releases.js'
import type { IncrementalPlan } from './incremental-plan.js'
import { fetchNpmReleaseCatalog, type NpmCatalogRevision } from './src/npm-release-catalog.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseWithdrawal } from './contracts/artifacts.js'

export function archivedCombination(plan: IncrementalPlan, combination: ReleaseCombination, withdrawals: ReleaseWithdrawal[] = []): ReleaseCombination {
  const checked = checkedReleaseCombination(combination)
  if (checked.members.some(member => withdrawals.some(item => item.channel === plan.request.channel && item.componentId === member.componentId && item.version === member.version))) throw new Error('selected published combination contains a withdrawn component')
  if (plan.existingCombinationId !== undefined) {
    if (checked.id !== plan.existingCombinationId || checked.schemaVersion === 1 && plan.request.channel === 'prod' && checked.channel !== 'prod') throw new Error('reused published combination identity does not match this release plan')
    const proofs = plan.verificationMembers ?? plan.reuse.map(item => item.reuse)
    if (proofs.length !== checked.members.length) throw new Error('reused published combination is missing frozen member proofs')
    for (const member of checked.members) {
      const proof = proofs.find(item => item?.componentId === member.componentId)
      if (!proof) throw new Error('reused published combination is missing a frozen member')
      const { publicationBatch: _proofBatch, ...expected } = proof
      const { publicationBatch: _memberBatch, ...actual } = member
      if (!isDeepStrictEqual(expected, actual)) throw new Error('reused published component source, reference or digest differs from frozen plan')
    }
  } else if (checked.operationKey !== plan.operationKey || checked.source.commit !== plan.sourceCommit || checked.scope !== plan.request.scope
    || checked.schemaVersion === 1 && checked.channel !== plan.request.channel || checked.source.ref !== plan.request.ref) throw new Error('archived combination does not match this release plan')
  return checked
}

export function componentPublicationResult(plan: IncrementalPlan, current: NpmCatalogRevision, registry: string) {
  if (plan.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(plan.sourceCommit)
    || ['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope)) throw new Error('invalid component release plan')
  const components = [...plan.new, ...plan.reuse].map(item => {
    const release = current.catalog.releases[item.componentId]?.[item.version] as ReleaseManifest | undefined
    if (!release) throw new Error(`component publication is not committed: ${item.componentId}@${item.version}`)
    checkedFrozenRelease(release)
    if ((current.catalog.withdrawn ?? []).some(value => value.channel === plan.request.channel && value.componentId === item.componentId && value.version === item.version)) throw new Error(`component publication is withdrawn: ${item.componentId}`)
    if (item.reuse) {
      assertFrozenReleaseMember(release, item.reuse)
    } else if (release.source?.commit !== plan.sourceCommit || release.source?.ref !== plan.request.ref) throw new Error(`published component source differs from frozen plan: ${item.componentId}`)
    return { componentId: item.componentId, version: item.version, status: item.reuse ? 'reused' : 'published', release }
  })
  return { schemaVersion: 2 as const, runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    requested: { source: { ref: plan.request.ref, commit: plan.sourceCommit }, scope: plan.request.scope, channel: plan.request.channel, operationKey: plan.operationKey },
    npmRegistry: registry, catalogRevision: current.catalog.revision, catalogVersion: current.reference.version, catalogRef: current.reference, components }
}

export async function verifyComponentPublications(plans: IncrementalPlan[], args: string[] = [], readCatalog = fetchNpmReleaseCatalog) {
  const telemetry = setupTelemetry({ serviceName: 'npm-release-result' })
  try {
    const input = await npmRegistryArguments(args, telemetry.observe)
    if (input.args.length || !input.registry) throw new Error('component verification requires an explicit publication registry')
    const current = await readCatalog(input.registry, undefined, { releases: plans.flatMap(plan => [...plan.new, ...plan.reuse]), operationKeys: plans.map(plan => plan.operationKey) })
    if (!current) throw new Error('npm publication catalog is missing')
    return plans.map(plan => {
      try { return { result: componentPublicationResult(plan, current, input.registry!.registry) } }
      catch (error) { return { error: error instanceof Error ? error : new Error(String(error)) } }
    })
  } finally { await telemetry.shutdown() }
}

const [planFile, root, output, ...args] = process.argv.slice(2)
if (process.argv[1] === fileURLToPath(import.meta.url) && planFile && root && output) {
  const telemetry = setupTelemetry({ serviceName: 'npm-release-result' })
  try {
    const input = await npmRegistryArguments(args, telemetry.observe)
    if (input.args.length) throw new Error('unexpected release result arguments')
    const plan = JSON.parse(await readFile(planFile, 'utf8')) as IncrementalPlan
    if (plan.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(plan.sourceCommit)) throw new Error('invalid release plan')
    let combination: ReleaseCombination | undefined
    let applications: { products: ProductReleases; installationCombinationId: string; catalogRevision: string } | undefined
    if (input.registry && ['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope)) applications = JSON.parse(await readFile(`${planFile}.products.json`, 'utf8'))
    let npmRegistry: string | undefined
    let catalogRevision: string | undefined
    let catalogVersion: string | undefined
    let catalogRef: import('./contracts/artifacts.js').NpmArtifactRef | undefined
    let withdrawals: ReleaseWithdrawal[] = []
    if (input.registry) {
      const current = await fetchNpmReleaseCatalog(input.registry, undefined, { releases: [...plan.new, ...plan.reuse],
        combinationIds: [...(plan.existingCombinationId ? [plan.existingCombinationId] : []), ...Object.values(applications?.products ?? {}).map(product => product.id)], operationKeys: [plan.operationKey] })
      if (!current) throw new Error('npm publication catalog is missing')
      if (!['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope)) {
        await writeFile(output, JSON.stringify(componentPublicationResult(plan, current, input.registry.registry), null, 2), { flag: 'wx' })
      } else {
      const found = Object.values(current.catalog.combinations).filter(item => plan.existingCombinationId ? item.id === plan.existingCombinationId : item.operationKey === plan.operationKey)
      if (found.length !== 1) throw new Error('npm publication has no unique committed combination for this plan')
      combination = found[0]!
      if (!applications || applications.installationCombinationId !== combination.id) throw new Error('application receipt differs from the published installation combination')
      const releases = combination.members.filter(member => !['platform', 'bootstrap'].includes(member.componentId)).map(member => current.catalog.releases[member.componentId]?.[member.version] as ReleaseManifest)
      assertProductReleases(applications.products, releases)
      for (const product of Object.values(applications.products)) if (!isDeepStrictEqual(current.catalog.combinations[product.id], product)) throw new Error('application receipt differs from its immutable publication')
      npmRegistry = input.registry.registry; catalogVersion = current.reference.version; catalogRef = current.reference; catalogRevision = current.catalog.revision; withdrawals = current.catalog.withdrawn ?? []
      }
    } else if (plan.existingCombinationId) {
      const catalog = await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: true })
      const found = catalog.combinations[plan.existingCombinationId]
      if (!found) throw new Error('reused archived combination is missing')
      combination = found
    } else {
      const batch = checkedPublicationBatch(JSON.parse(await readFile(join(root, 'publication-batch.json'), 'utf8')))
      if (!batch.combination) throw new Error('committed publication has no combination')
      combination = batch.combination
    }
    if (combination) {
      const selected = new Map<string, { version: string; status: 'published' | 'reused' }>([...plan.new.map(item => [item.componentId, { version: item.version, status: 'published' as const }] as const),
        ...plan.reuse.map(item => [item.componentId, { version: item.version, status: 'reused' as const }] as const),
        ...(plan.verificationMembers ?? []).map(item => [item.componentId, { version: item.version, status: 'reused' as const }] as const)])
      const memberResults = combination.members.map(member => {
        const planned = selected.get(member.componentId)
        if (!planned || planned.version !== member.version) throw new Error(`published combination member is absent from frozen plan: ${member.componentId}`)
        return { componentId: member.componentId, version: member.version, status: plan.existingCombinationId ? 'reused' : planned.status,
          source: member.source, sha256: member.sha256 }
      })
      await writeFile(output, JSON.stringify({ schemaVersion: 1, runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      requested: { source: { ref: plan.request.ref, commit: plan.sourceCommit }, scope: plan.request.scope, channel: plan.request.channel, operationKey: plan.operationKey },
      ...(npmRegistry ? { npmRegistry, catalogRevision, catalogVersion, catalogRef, installation: { status: 'published', ...applications } } : {}), reused: Boolean(plan.existingCombinationId), memberResults,
      combination: archivedCombination(plan, combination, withdrawals) }, null, 2), { flag: 'wx' })
      if (applications) await atomicWrite(`${output}.products.json`, JSON.stringify(applications.products, null, 2), 0o600)
    }
  } finally { await telemetry.shutdown() }
} else if (process.argv[1]?.endsWith('release-result.ts')) throw new Error('usage: release-result PLAN WORK_DIRECTORY OUTPUT --registry REGISTRY | --assemble-only')
