// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { mkdir, readFile, appendFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedComponentReleasePlan, prepareComponentReleasePlan, type ComponentReleasePlan } from './component-release-plan.js'
import { publishComponentBatchPlan, readComponentBatchPlan } from './component-batch-record.js'
import { originalPublicationExecutor } from './restore-publication-plan.js'
import { assertTrustedPublicationEnvironment, assertPinnedPublicationSource } from './publication-environment.js'
import { fetchNpmReleaseCatalog, type NpmCatalogRevision } from './src/npm-release-catalog.js'
import { checkedFrozenRelease } from './src/release-format.js'
import type { ReleaseManifest } from './contracts/releases.js'
import type { ReleaseRequest } from './src/release-request.js'
import { parseReleaseRequest } from './src/release-request.js'
import type { ComponentBatchOutcome } from './publish-component-batch.js'
import type { NpmArtifactRef, NpmArtifactRegistry } from './src/npm-artifacts.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { writePublicationMetadata } from './execute-component-plan.js'
import { sha256 } from './src/releases.js'

export async function prepareComponentBatch(config: NpmArtifactRegistry, request: ReleaseRequest, sourceCommit: string, buildNumber: string, resume: boolean, frozenFile?: string) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  let plan: ComponentReleasePlan
  let retained: ComponentBatchOutcome[] = []
  let previous: NpmCatalogRevision | undefined
  let planRef: NpmArtifactRef
  if (frozenFile) {
    plan = checkedComponentReleasePlan(JSON.parse(await readFile(frozenFile, 'utf8')))
    const original = await readComponentBatchPlan(config, buildNumber)
    if (!isDeepStrictEqual(original.plan, plan) || plan.sourceCommit !== sourceCommit || !isDeepStrictEqual(plan.request, request)) throw new Error('frozen execution plan differs from its original batch record')
    planRef = original.reference
    if (!resume && plan.new.length) previous = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false })
  } else if (resume) {
    const runId = Number(buildNumber)
    const run = JSON.parse(execFileSync('gh', ['api', `repos/${publicationRepository}/actions/runs/${runId}`], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }))
    originalPublicationExecutor(run, runId)
    const original = await readComponentBatchPlan(config, buildNumber!)
    plan = original.plan; planRef = original.reference
    if (plan.sourceCommit !== sourceCommit || !isDeepStrictEqual(plan.request, request)) throw new Error('original component batch differs from retry source or selection')
  } else {
    plan = await prepareComponentReleasePlan({ request, sourceCommit, registry: config.registry, buildNumber: buildNumber!, readArchived: async targets => {
      previous = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, releases: targets })
      return new Set(targets.filter(item => {
        const release = previous?.catalog.releases[item.componentId]?.[item.version] as ReleaseManifest | undefined
        if (!release) return false
        checkedFrozenRelease(release)
        return true
      }).map(item => item.componentId))
    } })
    if (plan.new.length && !previous) previous = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false })
    planRef = await publishComponentBatchPlan(config, plan)
    if (previous) previous = { ...previous, catalog: { schemaVersion: 2, revision: previous.catalog.revision, releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} } }
  }
  if (resume) {
    previous = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, releases: plan.new })
    retained = plan.new.flatMap(item => {
      const release = previous?.catalog.releases[item.componentId]?.[item.version] as ComponentBatchOutcome['release']
      if (!release) return []
      if (release.source?.commit !== plan.sourceCommit || release.source.ref !== plan.request.ref || release.source.buildNumber !== plan.buildNumber) throw new Error('committed batch target differs from original source')
      return [{ componentId: item.componentId, version: item.version, status: 'retained' as const, release }]
    })
  }
  return { plan, planRef, previous, retained }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, ...raw] = process.argv.slice(2)
  if (!file) throw new Error('fixed component plan output required')
  assertTrustedPublicationEnvironment()
  const resume = raw.includes('--resume-candidates')
  if (raw.filter(value => value === '--resume-candidates').length > 1) throw new Error('duplicate recovery flag')
  const request = parseReleaseRequest(raw.filter(value => value !== '--resume-candidates'))
  const sourceCommit = await assertPinnedPublicationSource(request), buildNumber = process.env.ICODE_RELEASE_BUILD_NUMBER
  if (!/^[1-9]\d*$/.test(buildNumber ?? '')) throw new Error('original batch run required')
  const telemetry = setupTelemetry({ serviceName: 'component-publication-preparation' })
  try {
    const { registry: config, args } = await npmRegistryArguments([], telemetry.observe)
    if (!config || args.length) throw new Error('explicit component registry required')
    if (config.token) console.log(`::add-mask::${config.token}`)
    const prepared = await prepareComponentBatch(config, request, sourceCommit, buildNumber!, resume)
    await mkdir(dirname(resolve(file)), { recursive: true }); await writePublicationMetadata(file, prepared.plan)
    const runtime = prepared.plan.new.find(item => item.componentId === 'server-runtime' && !prepared.retained.some(retained => retained.componentId === item.componentId))
    const x64Runner = request.channel === 'test' ? ['self-hosted', 'Linux', 'X64', 'icode-linux', 'icode-ci-control'] : ['self-hosted', 'Linux', 'X64', 'icode-release']
    const native = runtime ? { include: [{ architecture: 'arm64', platform: 'linux/arm64', machine: 'aarch64', runner: 'ubuntu-24.04-arm', pool: 'hosted' },
      { architecture: 'x64', platform: 'linux/amd64', machine: 'x86_64', runner: x64Runner, pool: 'self-hosted' }] } : { include: [] }
    if (!process.env.GITHUB_OUTPUT) throw new Error('workflow preparation output required')
    await appendFile(process.env.GITHUB_OUTPUT, `component_stage=true\npublish=${prepared.plan.new.length > prepared.retained.length}\nserver=${Boolean(runtime)}\nruntime_version=${runtime?.version ?? ''}\nversion=${prepared.plan.deliveryVersion}\nsha256=${sha256(await readFile(file))}\nartifact=release-plan-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}\nnative=${JSON.stringify(native)}\n`)
  } finally { await telemetry.shutdown() }
}
