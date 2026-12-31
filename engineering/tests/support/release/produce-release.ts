// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { freemem, totalmem } from 'node:os'
import { randomUUID } from 'node:crypto'
import { proveConsecutivePublications, type PublishedPhase } from './publication-proof.js'
import { startClientUpdateRegistry, verifyPublicationCatalog, verifyStoredPublication } from '../../../../operations/tests/support/applications/deployment/client-update-publication.js'
import { githubOidcFixture } from './github-oidc.js'
import { acceptanceHarnessCommit, acceptanceRegistry, consecutiveSources, pinnedCommit, requireDisposableRunner, treeDigests } from './release-input.js'
import { packAcceptanceOwnerComponent, type AcceptanceOwnerComponent } from '../../fixtures/release/owner-graph-pack.js'
import { publishNpmArtifact } from '../../../release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog } from '../../../release/src/npm-release-catalog.js'
import { releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'

requireDisposableRunner()
const [outputArgument, baselineArgument, targetArgument] = process.argv.slice(2)
if (!outputArgument || !baselineArgument || !targetArgument) throw new Error('usage: produce-release OUTPUT BASELINE_CHECKOUT TARGET_CHECKOUT')
consecutiveSources(process.env.BASELINE_COMMIT!, process.env.TARGET_COMMIT!)
const output = resolve(outputArgument), storage = join(output, 'working-registry')
await mkdir(output)
const imageRegistryName = `icode-acceptance-images-${randomUUID()}`
const execute = promisify(execFile)
const diagnostic = (entry: Record<string, unknown>) => console.error(JSON.stringify({ ...entry, at: new Date().toISOString() }))
let commands = 0
const run = async (command: string, args: string[], cwd?: string, extra: NodeJS.ProcessEnv = {}) => {
  const id = ++commands, started = performance.now()
  diagnostic({ event: 'publication.command.started', id, command: basename(command), operation: basename(args.find(arg => arg.endsWith('.ts')) ?? args[0] ?? ''), checkout: cwd && basename(cwd) })
  try {
    const result = await execute(command, args, { cwd, env: { ...process.env, ...extra }, timeout: 1_800_000, maxBuffer: 32 * 1024 * 1024 })
    diagnostic({ event: 'publication.command.finished', id, code: 0, elapsedMs: Math.round(performance.now() - started) })
    return result.stdout.trim()
  } catch (error) {
    const failure = error as { code?: string | number; signal?: string; killed?: boolean }
    diagnostic({ event: 'publication.command.failed', id, code: failure.code, signal: failure.signal, killed: failure.killed, elapsedMs: Math.round(performance.now() - started) })
    throw error
  }
}
let registry: Awaited<ReturnType<typeof startClientUpdateRegistry>> | undefined
let imageRegistryCreated = false
const oidc = await githubOidcFixture()
const publicationTelemetry = setupTelemetry({ serviceName: 'acceptance-publication-readback' })
const publicationIdentity = {
  ACTIONS_ID_TOKEN_REQUEST_URL: oidc.requestUrl,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc.requestToken,
}
const npmConfig = {
  observe: publicationTelemetry.observe,
  registry: acceptanceRegistry,
  cache: join(output, 'npm-cache'),
  noProxy: '127.0.0.1',
  githubOidcToken: async () => oidc.token(),
}
const isolatedPublisher = resolve('engineering/tests/support/release/isolated-publication.ts')
const phases: PublishedPhase[] = []
const inventories: Record<'baseline' | 'target', string[]> = { baseline: [], target: [] }
const allowFullRebuild = process.env.ICODE_ALLOW_FULL_REBUILD_TARGET === 'true'
const runId = process.env.GITHUB_RUN_ID
if (!runId || !/^[1-9]\d*$/.test(runId)) throw new Error('isolated publication requires a positive GitHub run ID')
const buildNumber = (sequence: 1 | 2 | 3 | 4 | 5) => {
  const number = BigInt(runId) * 10n + BigInt(sequence)
  if (number > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('isolated publication build number exceeds the supported range')
  return String(number)
}
const fullPublicationRef = 'main'
const scenarioRef = 'acceptance/isolated-plugin-chain'
const ownerRef = 'acceptance/owner-graph'
const dependency = (componentId: string, major: number, host: 'core' | 'service') => ({ componentId, range: `>=${major}.0.0 <${major + 1}.0.0-0`, host })
const ownerComponents: AcceptanceOwnerComponent[] = [
  { componentId: 'acceptance-health-a', version: '1.0.0', role: 'client', dependencies: [] },
  { componentId: 'acceptance-health-a', version: '2.0.0', role: 'client', dependencies: [] },
  { componentId: 'acceptance-health-b', version: '1.0.0', role: 'client', dependencies: [] },
  ...[1, 2].flatMap(major => [
    { componentId: 'acceptance-ee04-leaf', version: `${major}.0.0`, role: 'server' as const, dependencies: [] },
    { componentId: 'acceptance-ee04-provider', version: `${major}.0.0`, role: 'server' as const, dependencies: [dependency('acceptance-ee04-leaf', major, 'service')] },
    { componentId: 'acceptance-ee04-a', version: `${major}.0.0`, role: 'client' as const, dependencies: [dependency('acceptance-ee04-provider', major, 'service')] },
    { componentId: 'acceptance-ee04-b', version: `${major}.0.0`, role: 'client' as const, dependencies: [dependency('acceptance-ee04-provider', major, 'service')] },
  ]),
  ...[1, 2, 3].flatMap(major => [
    { componentId: 'acceptance-ee05-provider', version: `${major}.0.0`, role: 'server' as const, dependencies: [] },
    { componentId: 'acceptance-ee05-requester', version: `${major}.0.0`, role: 'client' as const, dependencies: [dependency('acceptance-ee05-provider', major, 'service')] },
    { componentId: 'acceptance-ee05-consumer', version: `${major}.0.0`, role: 'client' as const, dependencies: [dependency('acceptance-ee05-provider', major, 'service')] },
    { componentId: 'acceptance-ee05-unsolved-provider', version: `${major}.0.0`, role: 'server' as const, dependencies: [] },
    { componentId: 'acceptance-ee05-unsolved-requester', version: `${major}.0.0`, role: 'client' as const, dependencies: [dependency('acceptance-ee05-unsolved-provider', major, 'service')] },
  ]),
  ...[1, 3].map(major => ({ componentId: 'acceptance-ee05-blocker', version: `${major}.0.0`, role: 'client' as const,
    dependencies: [dependency('acceptance-ee05-unsolved-provider', major, 'service')] })),
  ...[1, 2].map(major => ({ componentId: 'acceptance-legacy-provider', version: `${major}.0.0`, role: 'server' as const, dependencies: [] })),
  { componentId: 'acceptance-legacy-consumer', version: '1.0.0', role: 'client' as const,
    dependencies: [{ componentId: 'acceptance-legacy-provider', range: '>=1.0.0 <3.0.0-0', host: 'service' as const }] },
]
try {
  await run('git', ['merge-base', '--is-ancestor', process.env.BASELINE_COMMIT!, process.env.TARGET_COMMIT!], resolve(targetArgument))
  await run('docker', ['run', '-d', '--name', imageRegistryName, '-p', '127.0.0.1:18750:5000', 'registry:2'])
  imageRegistryCreated = true
  registry = await startClientUpdateRegistry(storage, acceptanceRegistry, {
    publish: true,
    plugins: join(resolve(targetArgument), 'engineering/release/registry/plugins'),
    githubJwksUrl: oidc.jwksUrl,
    diagnostic,
  })
  for (const [phase, checkoutArgument] of [['baseline', baselineArgument], ['target', targetArgument]] as const) {
    const checkout = resolve(checkoutArgument)
    const commit = pinnedCommit(process.env[`${phase.toUpperCase()}_COMMIT`] ?? '')
    if (await run('git', ['rev-parse', 'HEAD'], checkout) !== commit) throw new Error(`${phase} checkout differs from requested source`)
    const inventory = JSON.parse(await readFile(join(checkout, 'engineering/release/release-components.json'), 'utf8'))
    if (inventory.schemaVersion !== 1 || !inventory.components || !Array.isArray(inventory.derived)) throw new Error('source has no explicit component inventory')
    const declared = [...Object.keys(inventory.components), ...inventory.derived].sort()
    inventories[phase] = declared
    const directory = join(output, phase), work = join(directory, 'publication-work'), plan = join(directory, 'plan.json')
    await mkdir(directory)
    const env = { ...publicationIdentity, ICODE_RELEASE_BUILD_NUMBER: buildNumber(phase === 'baseline' ? 1 : 2), ICODE_NPM_REGISTRY: acceptanceRegistry, ICODE_NPM_TOKEN_FILE: '', ICODE_NPM_CACHE: join(output, 'npm-cache'),
      NO_PROXY: '127.0.0.1,localhost', ICODE_GIT_COMMIT: commit, ICODE_GIT_REF: fullPublicationRef, ICODE_RELEASE_PLAN_FILE: plan,
      ICODE_RELEASE_LOG_DIR: join(directory, 'publication-operations') }
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/incremental-plan-cli.ts', 'plan', work, plan,
      '--metadata-only', '--ref', fullPublicationRef, '--channel', 'test', '--scope', 'all'], checkout, env)
    const planned = JSON.parse(await readFile(plan, 'utf8'))
    if (planned.existingCombinationId) throw new Error('requested acceptance candidate produced no new release; a controlled build input change is required')
    if (phase === 'baseline' && (planned.baselineId || planned.reuse.length)) throw new Error('first publication must have no historical baseline or reuse')
    if (phase === 'target' && (!planned.new.length || (!planned.reuse.length && !allowFullRebuild))) throw new Error('second publication requires both new and reuse before building')
    await run('npm', ['run', 'package', '--', '--quiet'], checkout,
      env)
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/materialize-reused.ts', work, plan], checkout, env)
    const imageInputs: NodeJS.ProcessEnv = {}
    if (planned.new.some((item: { componentId: string }) => item.componentId === 'server-runtime')) {
      const image = `localhost:18750/icode-acceptance:${planned.new.find((item: { componentId: string }) => item.componentId === 'server-runtime').version}`
      await run('docker', ['build', '--platform', 'linux/amd64', '--label', `org.opencontainers.image.revision=${commit}`,
        '-f', 'operations/applications/deployment/install/server/Dockerfile.prebuilt', '-t', image, '.'], checkout)
      await run('docker', ['push', image])
      const digest = await run('docker', ['buildx', 'imagetools', 'inspect', image, '--format', '{{.Manifest.Digest}}'])
      if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('image registry did not provide an immutable digest')
      const reference = `localhost:18750/icode-acceptance@${digest}`
      const archiveTag = reference.replace('@sha256:', ':archive-sha256-'), archive = join(directory, 'image.tar')
      await run('docker', ['tag', image, archiveTag])
      await run('docker', ['save', '-o', archive, archiveTag])
      const arm64Image = `${image}-arm64`
      await run('docker', ['build', '--platform', 'linux/arm64', '--label', `org.opencontainers.image.revision=${commit}`,
        '-f', 'operations/applications/deployment/install/server/Dockerfile.prebuilt', '-t', arm64Image, '.'], checkout)
      await run('docker', ['push', arm64Image])
      const arm64Digest = await run('docker', ['buildx', 'imagetools', 'inspect', arm64Image, '--format', '{{.Manifest.Digest}}'])
      if (!/^sha256:[a-f0-9]{64}$/.test(arm64Digest)) throw new Error('ARM64 image registry did not provide an immutable digest')
      const arm64Reference = `localhost:18750/icode-acceptance@${arm64Digest}`
      const arm64ArchiveTag = arm64Reference.replace('@sha256:', ':archive-sha256-'), arm64Archive = join(directory, 'image-arm64.tar')
      await run('docker', ['tag', arm64Image, arm64ArchiveTag])
      await run('docker', ['save', '-o', arm64Archive, arm64ArchiveTag])
      Object.assign(imageInputs, { ICODE_SERVER_IMAGE: reference, ICODE_SERVER_IMAGE_ARCHIVE: archive, ICODE_SERVER_ARM64_IMAGE: arm64Reference, ICODE_SERVER_ARM64_IMAGE_ARCHIVE: arm64Archive })
    }
    await run(process.execPath, ['--import', 'tsx', isolatedPublisher, plan], checkout,
      { ...env, ...imageInputs, ICODE_RELEASE_PUBLISH: '1' })
    if (imageInputs.ICODE_SERVER_IMAGE_ARCHIVE) await rm(imageInputs.ICODE_SERVER_IMAGE_ARCHIVE, { force: true })
    if (imageInputs.ICODE_SERVER_ARM64_IMAGE_ARCHIVE) await rm(imageInputs.ICODE_SERVER_ARM64_IMAGE_ARCHIVE, { force: true })
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/release-result.ts', plan, work, join(directory, 'release-result.json')], checkout, env)
    const result = JSON.parse(await readFile(join(directory, 'release-result.json'), 'utf8'))
    if (result.requested.source.commit !== commit || result.npmRegistry !== acceptanceRegistry) throw new Error('publisher receipt identity mismatch')
    verifyPublicationCatalog(await fetchNpmReleaseCatalog(npmConfig, result.catalogVersion), {
      registry: acceptanceRegistry, catalogVersion: result.catalogVersion, catalogRevision: result.catalogRevision,
    })
    await registry.close(); registry = undefined
    await verifyStoredPublication(storage, { registry: acceptanceRegistry, catalogVersion: result.catalogVersion, catalogRevision: result.catalogRevision })
    await writeFile(join(directory, 'transport.json'), JSON.stringify({ schema: 1, sourceCommit: commit,
      version: planned.deliveryVersion, catalogVersion: result.catalogVersion, registry: acceptanceRegistry, catalogRevision: result.catalogRevision,
      producer: { run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, harness: process.env.GITHUB_SHA },
      files: await treeDigests(storage) }, null, 2))
    phases.push({ plan: planned, combination: result.combination })
    console.log(`${phase}: ${planned.deliveryVersion}, source ${commit}, catalog ${result.catalogRevision}`)
    registry = await startClientUpdateRegistry(storage, acceptanceRegistry, {
      publish: true,
      plugins: join(resolve(targetArgument), 'engineering/release/registry/plugins'),
      githubJwksUrl: oidc.jwksUrl,
      diagnostic,
    })
  }
  const proof = proveConsecutivePublications(phases[0]!, phases[1]!, inventories, { allowFullRebuild })
  const sourceChanges = (await run('git', ['diff', '--name-only', process.env.BASELINE_COMMIT!, process.env.TARGET_COMMIT!], resolve(targetArgument))).split('\n').filter(Boolean)
  await writeFile(join(output, 'consecutive-publication-proof.json'), JSON.stringify({ ...proof, sourceChanges }, null, 2))
  const targetCheckout = resolve(targetArgument), targetCommit = pinnedCommit(process.env.TARGET_COMMIT!)
  for (const scenario of [
    { name: 'ee02-b', componentId: 'agent-adapter-opencode', iteration: buildNumber(3) },
    { name: 'ee02-a', componentId: 'account-access', iteration: buildNumber(4) },
    { name: 'ee06-peer', componentId: 'agent-adapter-opencode', iteration: buildNumber(5) },
  ] as const) {
    const directory = join(output, scenario.name), work = join(directory, 'publication-work'), plan = join(directory, 'plan.json')
    await mkdir(directory)
    const env = { ...publicationIdentity, ICODE_NPM_REGISTRY: acceptanceRegistry, ICODE_NPM_TOKEN_FILE: '', ICODE_NPM_CACHE: join(output, 'npm-cache'),
      NO_PROXY: '127.0.0.1,localhost', ICODE_GIT_COMMIT: targetCommit, ICODE_GIT_REF: scenarioRef, ICODE_RELEASE_PLAN_FILE: plan,
      ICODE_RELEASE_LOG_DIR: join(directory, 'publication-operations') }
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/incremental-plan-cli.ts', 'plan', work, plan,
      '--metadata-only', '--ref', scenarioRef, '--channel', 'test', '--scope', scenario.componentId, '--test-iteration', scenario.iteration], targetCheckout, env)
    const planned = JSON.parse(await readFile(plan, 'utf8'))
    if (planned.existingCombinationId || planned.projectDefault || planned.new.length !== 1
      || planned.new[0]?.componentId !== scenario.componentId
      || planned.new[0]?.version !== `${JSON.parse(await readFile(join(targetCheckout, 'engineering/release/versions.json'), 'utf8')).components[scenario.componentId]}-test.${scenario.iteration}`) {
      throw new Error(`${scenario.name} did not plan exactly one controlled nondefault plugin release`)
    }
    await run('npm', ['run', 'package', '--', '--quiet'], targetCheckout,
      env)
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/materialize-reused.ts', work, plan], targetCheckout, env)
    await run(process.execPath, ['--import', 'tsx', isolatedPublisher, plan], targetCheckout,
      { ...env, ICODE_RELEASE_PUBLISH: '1' })
    await run(process.execPath, ['--import', 'tsx', 'engineering/release/release-result.ts', plan, work, join(directory, 'release-result.json')], targetCheckout, env)
    const result = JSON.parse(await readFile(join(directory, 'release-result.json'), 'utf8'))
    if (result.requested.source.commit !== targetCommit || result.npmRegistry !== acceptanceRegistry) throw new Error('scenario publisher receipt identity mismatch')
    verifyPublicationCatalog(await fetchNpmReleaseCatalog(npmConfig, result.catalogVersion), {
      registry: acceptanceRegistry, catalogVersion: result.catalogVersion, catalogRevision: result.catalogRevision,
    })
    await registry.close(); registry = undefined
    await verifyStoredPublication(storage, { registry: acceptanceRegistry, catalogVersion: result.catalogVersion, catalogRevision: result.catalogRevision })
    await writeFile(join(directory, 'transport.json'), JSON.stringify({ schema: 1, sourceCommit: targetCommit,
      version: planned.deliveryVersion, catalogVersion: result.catalogVersion, registry: acceptanceRegistry, catalogRevision: result.catalogRevision,
      producer: { run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, harness: process.env.GITHUB_SHA },
      scenario: { id: scenario.name, ref: scenarioRef, iteration: scenario.iteration, componentId: scenario.componentId,
        componentVersion: planned.new[0].version, new: planned.new.map((item: any) => item.componentId), reuse: planned.reuse.map((item: any) => item.componentId) },
      files: await treeDigests(storage) }, null, 2))
    console.log(`${scenario.name}: ${scenario.componentId}@${planned.new[0].version}, source ${targetCommit}, catalog ${result.catalogRevision}`)
    registry = await startClientUpdateRegistry(storage, acceptanceRegistry, {
      publish: true,
      plugins: join(targetCheckout, 'engineering/release/registry/plugins'),
      githubJwksUrl: oidc.jwksUrl,
      diagnostic,
    })
  }
  const ownerDirectory = join(output, 'ee04-ee05'), ownerWork = join(ownerDirectory, 'publication-work')
  const ownerReleaseRoot = join(ownerWork, 'releases'), ownerArchiveRoot = join(ownerWork, 'archive')
  await mkdir(ownerDirectory); await mkdir(ownerWork, { recursive: true })
  const harnessCommit = await acceptanceHarnessCommit()
  const workflowCommit = pinnedCommit(process.env.GITHUB_SHA!)
  const telemetry = setupTelemetry({ serviceName: 'acceptance-owner-graph-publication' })
  try {
    const previous = await fetchNpmReleaseCatalog({ ...npmConfig, observe: telemetry.observe })
    if (!previous) throw new Error('owner graph publication requires the committed target catalog')
    const catalog = structuredClone(previous.catalog)
    const published: Array<{ componentId: string; version: string; sha256: string; hostApi: string; dependencies: unknown[] }> = []
    for (const component of ownerComponents) {
      const artifact = join(ownerWork, `${component.componentId}-${component.version}.json`)
      await packAcceptanceOwnerComponent(component, artifact)
      await run(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', component.version, artifact, component.componentId], resolve('.'), {
        ICODE_GIT_COMMIT: harnessCommit, ICODE_GIT_REF: ownerRef, ICODE_RELEASE_DIR: ownerReleaseRoot,
        ICODE_ARTIFACT_ARCHIVE_DIR: ownerArchiveRoot, ICODE_RELEASE_PUBLISHER: 'Acceptance Owner', ICODE_RELEASE_TYPE: 'feature',
      })
      const directory = join(ownerReleaseRoot, component.componentId, component.version)
      const release = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as ReleaseManifest
      if (release.source?.commit !== harnessCommit || release.source.ref !== ownerRef || release.componentId !== component.componentId
        || release.version !== component.version || JSON.stringify(release.dependencies ?? []) !== JSON.stringify(component.dependencies)) {
        throw new Error(`owner graph assembled identity mismatch: ${component.componentId}@${component.version}`)
      }
      const description = releaseSnapshotBytes(release), payload = join(ownerWork, 'payloads', component.componentId, component.version)
      await mkdir(payload, { recursive: true })
      await cp(join(directory, release.artifact), join(payload, release.artifact))
      await writeFile(join(payload, 'release.json'), description)
      const npmArtifact = await publishNpmArtifact({ ...npmConfig, observe: telemetry.observe }, {
        source: payload, metadata: { publication: { source: release.source, metadataSha256: sha256(description) }, kind: 'component',
          componentId: release.componentId, version: release.version, hostApi: release.hostApi!, dependencies: release.dependencies ?? [] },
      })
      ;(catalog.releases[release.componentId] ??= {})[release.version] = { ...release, npmArtifact }
      published.push({ componentId: release.componentId, version: release.version, sha256: release.sha256, hostApi: release.hostApi!, dependencies: release.dependencies ?? [] })
    }
    const committed = await commitNpmReleaseCatalog({ ...npmConfig, observe: telemetry.observe }, { previous, catalog })
    verifyPublicationCatalog(await fetchNpmReleaseCatalog(npmConfig, committed.reference.version), {
      registry: acceptanceRegistry, catalogVersion: committed.reference.version, catalogRevision: committed.catalog.revision,
    })
    await registry.close(); registry = undefined
    await verifyStoredPublication(storage, { registry: acceptanceRegistry, catalogVersion: committed.reference.version, catalogRevision: committed.catalog.revision })
    await rename(storage, join(ownerDirectory, 'registry-storage'))
    await writeFile(join(ownerDirectory, 'transport.json'), JSON.stringify({ schema: 1, sourceCommit: harnessCommit,
      productCommit: targetCommit, catalogVersion: committed.reference.version, registry: acceptanceRegistry, catalogRevision: committed.catalog.revision,
      producer: { run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, harness: workflowCommit },
      scenario: { id: 'ee04-ee05', ref: ownerRef, components: published }, files: await treeDigests(join(ownerDirectory, 'registry-storage')) }, null, 2))
    console.log(`ee04-ee05: ${published.length} owner releases, product ${targetCommit}, harness ${harnessCommit}, catalog ${committed.catalog.revision}`)
  } finally { await telemetry.shutdown() }
} catch (error) {
  diagnostic({ event: 'publication.failed', producerMemory: process.memoryUsage(), producerResources: process.resourceUsage(), hostMemory: { free: freemem(), total: totalmem() } })
  throw error
} finally {
  const cleanup: Promise<unknown>[] = []
  if (registry) cleanup.push(registry.close())
  if (imageRegistryCreated) cleanup.push(run('docker', ['rm', '-f', imageRegistryName]))
  cleanup.push(oidc.close())
  cleanup.push(publicationTelemetry.shutdown())
  const results = await Promise.allSettled(cleanup)
  const failed = results.filter(item => item.status === 'rejected')
  if (failed.length) throw new AggregateError(failed.map(item => (item as PromiseRejectedResult).reason), 'acceptance producer cleanup failed')
}
