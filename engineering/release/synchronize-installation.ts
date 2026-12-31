// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { publishApplicationVersions } from './publish-products.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { createIncrementalPlan, sourceComponentIds, type IncrementalPlan } from './incremental-plan.js'
import type { ComponentReleasePlan } from './component-release-plan.js'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import type { ReleaseManifest } from './contracts/releases.js'
import { compareReleaseVersions } from './contracts/release-versions.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { readNpmArtifactReference, publishNpmArtifact, readNpmInstallationArtifact, type NpmArtifactRegistry } from './src/npm-artifacts.js'
import { sha256 } from './src/releases.js'
import { publishNpmRelease, materializeNpmRelease } from './npm-publication.js'
import { forEachReleaseItem } from './src/bounded-work.js'
import { runPublicationCommand } from './publication-command.js'
import { writePublicationMetadata } from './execute-component-plan.js'
import { assertReusedHostsMatchSharedContracts } from './shared-contract-guard.js'

export class ApplicationRegistrationError extends Error {
  constructor(readonly installation: { planFile: string; resultFile: string; operationKey: string; result: unknown }, cause: unknown) {
    super('installation materials are published; application registration failed; retry the original publication', { cause })
  }
}

export function installationVersions(batch: ComponentReleasePlan, catalog: ReleaseCatalogSnapshot, ids: string[]) {
  const versions: Record<string, string> = {}
  for (const id of ids) {
    const target = batch.new.find(item => item.componentId === id)
    const eligible = Object.keys(catalog.releases[id] ?? {}).filter(version =>
      (batch.request.channel === 'test' || !version.includes('-'))
      && !catalog.withdrawn?.some(item => item.componentId === id && item.version === version && item.channel === batch.request.channel))
    const version = target?.version ?? eligible.sort((a, b) => compareReleaseVersions(b, a))[0]
    if (!version || !eligible.includes(version)) throw new Error(`installation materials require a published baseline: ${id}`)
    const release = catalog.releases[id]![version] as ReleaseManifest
    if (target && (release.source?.commit !== batch.sourceCommit || release.source.ref !== batch.request.ref)) throw new Error(`installation target differs from component batch: ${id}`)
    versions[id] = version
  }
  return versions
}

export function checkedInstallationPlan(plan: IncrementalPlan, batch: ComponentReleasePlan) {
  if (plan.schemaVersion !== 1 || plan.sourceCommit !== batch.sourceCommit || plan.buildNumber !== batch.buildNumber
    || plan.request.scope !== 'all' || plan.request.ref !== batch.request.ref || plan.request.channel !== batch.request.channel
    || plan.operationKey !== sha256(Buffer.from(`installation:${batch.operationKey}`))
    || plan.new.some(item => !['platform', 'bootstrap', 'server-install'].includes(item.componentId))) throw new Error('installation plan differs from its component batch')
  const members = plan.existingCombinationId ? plan.verificationMembers ?? plan.reuse.map(item => item.reuse!) : plan.reuse.map(item => item.reuse!)
  for (const item of batch.new) if (!members.some(member => member.componentId === item.componentId && member.version === item.version)) throw new Error(`installation plan lost batch member: ${item.componentId}`)
  return plan
}

export async function synchronizeInstallation(batch: ComponentReleasePlan, config: NpmArtifactRegistry, outputDirectory: string, resume: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'icode-installation-sync-'))
  const identity = { kind: 'installation' as const, componentId: `publication-installation-${batch.buildNumber}`, version: '1.0.0', platform: 'universal', filename: 'release-plan.json' }
  const source = { ref: batch.request.ref, commit: batch.sourceCommit, buildNumber: batch.buildNumber,
    workflowUrl: `https://github.com/${publicationRepository}/actions/runs/${batch.buildNumber}` }
  try {
    const response = await fetch(new URL('-/teams-publication-contract', config.registry), { redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok || (await response.json() as { installationPlans?: unknown }).installationPlans !== 'trusted-publication-v1') throw new Error('registry requires the installation plan authorization guard upgrade')
    let manifest
    try { manifest = await readNpmArtifactReference(config, `@icode-teams/installation-${identity.componentId}`, identity.version) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'E404') throw error }
    let plan: IncrementalPlan
    let catalogForReuse: ReleaseCatalogSnapshot | undefined
    if (manifest) {
      const record = await readNpmInstallationArtifact(config, { ...manifest, releaseFormat: 2 }, 8 * 1024 * 1024)
      if (!isDeepStrictEqual(record.metadata, { ...identity, publication: { source, metadataSha256: sha256(record.bytes) } })) throw new Error('installation record provenance differs')
      plan = checkedInstallationPlan(JSON.parse(record.bytes.toString('utf8')), batch)
    } else {
      const current = await fetchNpmReleaseCatalog(config, undefined, { releases: batch.new,
        sourceRefs: [{ ref: batch.request.ref, channel: batch.request.channel }] })
      if (!current) throw new Error('installation materials require a committed component catalog')
      catalogForReuse = current.catalog
      const versions = installationVersions(batch, current.catalog, sourceComponentIds(batch.sourceCommit))
      await assertReusedHostsMatchSharedContracts({
        sourceCommit: batch.sourceCommit,
        rebuiltIds: new Set(batch.new.map(item => item.componentId)),
        versions,
        catalog: current.catalog,
      })
      plan = checkedInstallationPlan(await createIncrementalPlan(root, { ...batch.request, scope: 'all', components: [] }, batch.sourceCommit, {
        catalog: current.catalog, buildNumber: batch.buildNumber,
        installationBatch: { operationKey: batch.operationKey, versions },
      }), batch)
      const bytes = Buffer.from(JSON.stringify(plan)), file = join(root, 'release-plan.json')
      await writeFile(file, bytes)
      await publishNpmArtifact(config, { source: file, metadata: { ...identity, publication: { source, metadataSha256: sha256(bytes) } } })
    }
    const file = join(outputDirectory, 'installation-plan.json')
    await writePublicationMetadata(file, plan)
    let reusedReleaseRoot: string | undefined
    if (plan.new.length) {
      const reusedItems = plan.reuse.filter(item => !['platform', 'bootstrap', 'server-install'].includes(item.componentId))
      if (reusedItems.length) {
        const reuseCatalog = catalogForReuse ?? (await fetchNpmReleaseCatalog(config, undefined, { releases: reusedItems }))?.catalog
        if (!reuseCatalog) throw new Error('installation materialization requires a committed component catalog')
        reusedReleaseRoot = join(root, 'releases')
        await forEachReleaseItem(reusedItems, async item => {
          const release = reuseCatalog.releases[item.componentId]?.[item.version] as (ReleaseManifest & { npmArtifact: NonNullable<ReleaseManifest['npmArtifact']> }) | undefined
          if (!release || release.sha256 !== item.reuse?.sha256) throw new Error(`catalog has no frozen reused component: ${item.componentId}`)
          const directory = join(reusedReleaseRoot!, item.componentId, item.version)
          await materializeNpmRelease(config, release, join(directory, release.artifact))
          await writeFile(join(directory, 'manifest.json'), JSON.stringify(release, null, 2))
        }, 8)
      }
      const env = { ...process.env, ICODE_RELEASE_PLAN_FILE: resolve(file), ICODE_GIT_COMMIT: batch.sourceCommit, ICODE_GIT_REF: batch.request.ref }
      await runPublicationCommand(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts', '--quiet'], { env, maxBuffer: 16 * 1024 * 1024 })
      await runPublicationCommand(process.execPath, ['--import', 'tsx', 'engineering/release/materialize-reused.ts', root, file, '--assemble-only'], { env, maxBuffer: 16 * 1024 * 1024 })
    }
    const result = await publishNpmRelease(config, ['--plan', file], { resumeCandidates: resume, reusedReleaseRoot })
    if (!('combinationId' in result) || !result.combinationId) throw new Error('installation publication did not return its frozen combination')
    await writePublicationMetadata(join(outputDirectory, 'installation-result.json'), result)
    let applications
    try { applications = await publishApplicationVersions(config, plan, result.combinationId) }
    catch (error) { throw new ApplicationRegistrationError({ planFile: 'installation-plan.json', resultFile: 'installation-result.json', operationKey: plan.operationKey, result }, error) }
    await writePublicationMetadata(join(outputDirectory, 'installation-result.json'), { ...result, ...applications })
    await writePublicationMetadata(join(outputDirectory, 'products.json'), applications.products)
    return { planFile: 'installation-plan.json', resultFile: 'installation-result.json', operationKey: plan.operationKey, result, ...applications }
  } finally { await rm(root, { recursive: true, force: true }) }
}
