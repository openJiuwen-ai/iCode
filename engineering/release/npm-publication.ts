// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertServerDeploymentSet } from './src/server-deployment.js'
import { releaseSource } from './release-source.js'
import { recoverComponentCandidates } from './recover-component-candidates.js'
import { checkedFrozenRelease } from './src/release-format.js'
import { load, JSON_SCHEMA } from 'js-yaml'
import { execFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import { runPublicationCommand } from './publication-command.js'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ReleaseManifest } from './contracts/releases.js'
import { checkedDependencyDeclarations } from '../../framework/shared/plugin-validation/declarations.js'
import { fetchNpmArtifact, readNpmArtifactReference, publishNpmArtifact, resumeNpmCandidate, type NpmArtifactRef, type NpmArtifactRegistry } from './src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog, eligibleCatalogReleases } from './src/npm-release-catalog.js'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import { assertFrozenReleaseMember, combinationId, checkedReleaseCombination, releaseMetadataSha256, releaseSnapshotBytes } from './src/release-combination.js'
import type { CombinationMember, ReleaseCombination } from './contracts/release-combination.js'
import { releaseHost, latestComponentReleases } from './contracts/release-dependencies.js'
import { validateReleaseSet } from './validation/release-set.js'
import { resolveReleaseDependencies } from './src/release-plan.js'
import { compareReleaseVersions } from './contracts/release-versions.js'
import { sha256 } from './src/releases.js'
import { sourceInputs, type IncrementalPlan } from './incremental-plan.js'
import { archivedCombination, componentPublicationResult } from './release-result.js'
import { serverInstallationPlatform } from './src/docker-image-archive.js'
import { clientPlatformIds } from './contracts/client-platform.js'
import { forEachReleaseItem } from './src/bounded-work.js'

const run = promisify(execFile)
type NpmRelease = ReleaseManifest & { npmArtifact: NpmArtifactRef }
const empty = (): ReleaseCatalogSnapshot => ({ schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })

export function verifyHistoricalNpmEvidence(combination: ReleaseCombination) {
  for (const lock of combination.npmLocks ?? []) {
    const document = load(lock.lockfile, { schema: JSON_SCHEMA, maxAliases: 0, maxDepth: 32 }) as {
      importers?: Record<string, { dependencies?: Record<string, { specifier: string; version: string }> }>
      packages?: Record<string, { resolution?: { integrity?: string; tarball?: string } }>
    }
    const roots = document?.importers?.['.']?.dependencies
    if (!roots || Object.keys(roots).length !== lock.roots.length || !document.packages || Object.keys(document.packages).length !== lock.roots.length) {
      throw new Error('historical npm resolution differs from frozen roots')
    }
    for (const ref of lock.roots) {
      const root = roots[ref.name], resolution = document.packages[ref.name + '@' + ref.version]?.resolution
      if (root?.specifier !== ref.version || typeof root.version !== 'string' || root.version.split('(')[0] !== ref.version
        || resolution?.integrity !== ref.integrity || resolution.tarball !== undefined && resolution.tarball !== ref.tarball) {
        throw new Error('historical npm resolution differs from frozen reference')
      }
    }
  }
}

async function completedPublication(config: NpmArtifactRegistry, plan: IncrementalPlan,
  current: NonNullable<Awaited<ReturnType<typeof fetchNpmReleaseCatalog>>>) {
  const catalog = current.catalog, combined = ['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope)
  const matches = Object.values(catalog.combinations).filter(item => plan.existingCombinationId
    ? item.id === plan.existingCombinationId : item.operationKey === plan.operationKey)
  if (matches.length > 1) throw new Error('publication plan has ambiguous committed batches')
  if (combined && !matches.length) return undefined
  if (!combined && (!plan.new.length || !plan.new.every(item => catalog.releases[item.componentId]?.[item.version]))) return undefined
  const combination = combined ? archivedCombination(plan, matches[0]!, catalog.withdrawn) : undefined
  if (combination) verifyHistoricalNpmEvidence(combination)
  const selected = plan.existingCombinationId ? plan.verificationMembers ?? plan.reuse.map(item => item.reuse!) : [...plan.new, ...plan.reuse]
  if (combination && !plan.existingCombinationId && (combination.version !== plan.deliveryVersion || combination.baselineId !== plan.baselineId
    || combination.createdAt !== plan.createdAt || combination.projectDefault !== plan.projectDefault || !isDeepStrictEqual(combination.runtimes, plan.runtimes)
    || combination.members.length !== selected.length || combination.members.some(member => !selected.some(item => item.componentId === member.componentId && item.version === member.version)))) {
    throw new Error('committed publication differs from the original frozen plan')
  }
  const sourceItems = plan.new.filter(item => !['platform', 'bootstrap', 'server-install'].includes(item.componentId))
  const inputs = await sourceInputs(plan.sourceCommit, sourceItems.map(item => item.componentId))
  for (const item of sourceItems) if (inputs[item.componentId]?.sha256 !== item.inputSha256) throw new Error(`planned component version is already published with different frozen inputs: ${item.componentId}`)
  if (!combined) componentPublicationResult(plan, current, config.registry)
  const scratch = await mkdtemp(join(tmpdir(), 'teams-publication-retry-'))
  try {
    await forEachReleaseItem(selected.filter(item => !['platform', 'bootstrap'].includes(item.componentId)), async item => {
      const release = catalog.releases[item.componentId]?.[item.version] as NpmRelease | undefined
      if (!release) throw new Error('committed publication member is missing')
      const member = combination?.members.find(value => value.componentId === item.componentId)
      if (member) assertFrozenReleaseMember(release, member)
      const reused = plan.reuse.find(value => value.componentId === item.componentId)?.reuse
      if (reused) assertFrozenReleaseMember(release, reused)
      if (plan.new.some(value => value.componentId === item.componentId) && (release.source?.commit !== plan.sourceCommit || release.source.ref !== plan.request.ref)) throw new Error('committed publication source differs from the frozen plan')
      await materializeNpmRelease(config, release, join(scratch, item.componentId, release.artifact))
    })
    for (const item of selected.filter(item => ['platform', 'bootstrap'].includes(item.componentId))) {
      const metadata = (item.componentId === 'platform' ? catalog.platform : catalog.bootstrap)[item.version] as {
        source?: ReleaseManifest['source']; platforms?: Record<string, { files: Record<string, { sha256: string; size: number; npmArtifact?: NpmArtifactRef }> }>
      } | undefined
      const member = combination?.members.find(value => value.componentId === item.componentId)
      const reused = plan.reuse.find(value => value.componentId === item.componentId)?.reuse
      const digest = metadata && sha256(Buffer.from(JSON.stringify(metadata)))
      if (!member || !metadata || member.sha256 !== digest || member.metadataSha256 !== digest
        || reused && !isDeepStrictEqual(reused, member)
        || metadata.source && !isDeepStrictEqual(metadata.source, member.source)) throw new Error('committed installation metadata differs from the original plan')
      if (item.componentId === 'bootstrap') {
        const files = Object.entries(metadata.platforms ?? {}).flatMap(([platform, info]) => Object.entries(info.files).map(([filename, proof]) => ({ platform, filename, proof })))
        if (!files.length) throw new Error('committed bootstrap has no installation archives')
        await forEachReleaseItem(files, async ({ platform, filename, proof }) => {
          if (!proof.npmArtifact) throw new Error('committed bootstrap artifact reference is missing')
          const artifact = await fetchNpmArtifact(config, proof.npmArtifact, config.cache)
          try {
            const expected = `bootstrap-${platform}-${filename.toLowerCase().replaceAll('.', '-')}`
            if (artifact.metadata.kind !== 'installation' || artifact.metadata.componentId !== expected || artifact.metadata.version !== item.version
              || artifact.metadata.platform !== platform || artifact.metadata.filename !== filename) throw new Error('committed bootstrap artifact identity differs')
            const bytes = await readFile(join(artifact.payload, filename))
            if (sha256(bytes) !== proof.sha256 || bytes.length !== proof.size) throw new Error('committed bootstrap archive bytes differ')
          } finally { await rm(artifact.directory, { recursive: true, force: true }) }
        })
      }
    }
    return { ok: true, registry: config.registry, generation: current.generation, revision: catalog.revision,
      ...(combination ? { combinationId: combination.id } : {}), components: selected.map(item => ({ componentId: item.componentId, version: item.version })) }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

export async function verifyNpmCombination(config: NpmArtifactRegistry, combination: ReleaseCombination, catalog: ReleaseCatalogSnapshot, directory: string) {
  const { members } = checkedReleaseCombination(combination)
  verifyHistoricalNpmEvidence(combination)
  await forEachReleaseItem(members.filter(member => !['platform', 'bootstrap'].includes(member.componentId)), async member => {
    const release = catalog.releases[member.componentId]?.[member.version] as NpmRelease | undefined
    if (!release || !member.npmArtifact) throw new Error('missing frozen npm combination member')
    assertFrozenReleaseMember(release, member)
    await materializeNpmRelease(config, release, join(directory, member.componentId, release.artifact))
  })
}

export async function materializeNpmRelease(config: NpmArtifactRegistry, release: NpmRelease, target: string): Promise<void> {
  checkedFrozenRelease(release)
  if (!release.npmArtifact) throw new Error(`published component has no npm artifact: ${release.componentId}`)
  const indexed = await readNpmArtifactReference(config, release.npmArtifact.name, release.npmArtifact.version)
  if (indexed.name !== release.npmArtifact.name || indexed.version !== release.npmArtifact.version) throw new Error('downloaded npm artifact identity mismatch')
  if (indexed.integrity !== release.npmArtifact.integrity || indexed.tarball !== release.npmArtifact.tarball) throw new Error('npm artifact reference differs from frozen publication')
  const prepared = await fetchNpmArtifact(config, release.npmArtifact, config.cache)
  try {
    if (prepared.metadata.componentId !== release.componentId || prepared.metadata.version !== release.version) throw new Error('npm artifact does not match release identity')
    if (prepared.metadata.kind === 'component') {
      const description = await readFile(join(prepared.payload, 'release.json'))
      if (!description.equals(releaseSnapshotBytes(release))
        || prepared.metadata.publication?.metadataSha256 !== sha256(description)) throw new Error('npm release description differs from frozen catalog')
    }
    const filename = prepared.metadata.kind === 'installation' ? prepared.metadata.filename : release.artifact
    const bytes = await readFile(join(prepared.payload, filename))
    if (sha256(bytes) !== release.sha256 || bytes.length !== release.size) throw new Error('npm artifact does not match release digest or size')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes, { flag: 'wx' })
    const copied = new Map<string, string>()
    for (const tool of release.tools ?? []) for (const entry of Object.values(tool.platforms)) {
      if (copied.has(entry.tarball)) {
        if (copied.get(entry.tarball) !== entry.sha256) throw new Error('conflicting frozen tool archive identities')
        continue
      }
      const toolBytes = await readFile(join(prepared.payload, 'tools', entry.tarball))
      if (sha256(toolBytes) !== entry.sha256) throw new Error('reused tool payload differs from frozen release')
      const output = join(dirname(target), 'tools', entry.tarball)
      await mkdir(dirname(output), { recursive: true })
      await writeFile(output, toolBytes, { flag: 'wx' })
      copied.set(entry.tarball, entry.sha256)
    }
  } finally { await rm(prepared.directory, { recursive: true, force: true }) }
}

async function assembledMetadata(root: string): Promise<Array<{ id: string; version: string; path: string; value: any }>> {
  const result: Array<{ id: string; version: string; path: string; value: any }> = []
  for (const id of await readdir(root)) for (const version of await readdir(join(root, id))) {
    const path = join(root, id, version, id === 'platform' ? 'bom.json' : 'manifest.json')
    result.push({ id, version, path, value: JSON.parse(await readFile(path, 'utf8')) })
  }
  return result
}

export async function uploadPreparedComponent(config: NpmArtifactRegistry, release: ReleaseManifest, directory: string, scratch: string, resume = false): Promise<NpmRelease> {
  const publish = resume ? resumeNpmCandidate : publishNpmArtifact
  if (release.npmArtifact || typeof release.artifact !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(release.artifact)
    || release.artifact.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(release.sha256)
    || !Number.isSafeInteger(release.size) || release.size! < 0) throw new Error('invalid assembled component payload metadata')
  const publication = { source: release.source!, metadataSha256: sha256(releaseSnapshotBytes(release)) }
  const source = join(directory, release.artifact), bytes = await readFile(source)
  if (sha256(bytes) !== release.sha256 || bytes.length !== release.size) throw new Error('assembled component does not match manifest')
  if (['server-install', 'server-runtime', 'server-deployment'].includes(release.componentId)) {
    release.npmArtifact = await publish(config, { source, metadata: { publication, kind: 'installation', componentId: release.componentId, version: release.version, platform: serverInstallationPlatform, filename: release.artifact } })
  } else {
    if (release.artifact === 'release.json') throw new Error('release.json is reserved for the frozen release description')
    const payload = join(scratch, 'payloads', release.componentId)
    await mkdir(payload, { recursive: true }); await writeFile(join(payload, release.artifact), bytes)
    for (const tool of release.tools ?? []) for (const entry of Object.values(tool.platforms)) {
      const toolBytes = await readFile(join(directory, 'tools', entry.tarball))
      if (sha256(toolBytes) !== entry.sha256) throw new Error(`assembled tool payload does not match manifest: ${release.componentId} ${entry.tarball}`)
      await mkdir(join(payload, 'tools'), { recursive: true }); await writeFile(join(payload, 'tools', entry.tarball), toolBytes)
    }
    await writeFile(join(payload, 'release.json'), releaseSnapshotBytes(release))
    release.npmArtifact = await publish(config, { source: payload, metadata: { publication, kind: 'component', componentId: release.componentId, version: release.version,
      hostApi: release.hostApi, dependencies: checkedDependencyDeclarations(release.dependencies, release.componentId) } })
  }
  checkedFrozenRelease(release)
  return release as NpmRelease
}

export async function publishNpmRelease(config: NpmArtifactRegistry, args: string[], options: { resumeCandidates?: boolean; reusedReleaseRoot?: string } = {}) {
  const publishCandidate = options.resumeCandidates ? resumeNpmCandidate : publishNpmArtifact
  return config.observe.run('release.npm.publish', {}, async operation => {
    const plan = args[0] === '--plan' ? JSON.parse(await readFile(resolve(args[1]!), 'utf8')) as IncrementalPlan & { npmCatalogRevision?: string } : undefined
    const selection = plan ? { releases: [...plan.new, ...plan.reuse], combinationIds: [plan.baselineId, plan.existingCombinationId].filter((id): id is string => !!id), operationKeys: [plan.operationKey] } : {}
    const previous = await fetchNpmReleaseCatalog(config, undefined, selection)
    const catalog = structuredClone(previous?.catalog ?? empty())
    for (const versions of Object.values(catalog.releases)) for (const raw of Object.values(versions)) checkedFrozenRelease(raw as ReleaseManifest)
    if (plan && (await run('git', ['rev-parse', 'HEAD'])).stdout.trim() !== plan.sourceCommit) throw new Error('publication plan source commit differs from checkout')
    if (plan && previous) {
      const completed = await completedPublication(config, plan, previous)
      if (completed) {
        operation.event('release.npm.published', { revision: completed.revision, generation: completed.generation, components: completed.components.length })
        return completed
      }
    }
    if (!plan && ['--client-full', '--server-full', '--components'].includes(args[0]!)) {
      const ref = process.env.ICODE_GIT_REF ?? (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
      if (ref === 'main' || ref === 'refs/heads/main') throw new Error('main full publication requires a pinned incremental plan and source input proof')
    }
    if (plan) for (const item of plan.new) if (catalog.releases[item.componentId]?.[item.version]
      || item.componentId === 'platform' && catalog.platform[item.version]
      || item.componentId === 'bootstrap' && catalog.bootstrap[item.version]) {
      throw new Error(`planned component version is already published: ${item.componentId}@${item.version}; refresh the frozen publication plan`)
    }
    if (plan) for (const item of plan.reuse) {
      if (['platform', 'bootstrap'].includes(item.componentId)) continue
      const release = catalog.releases[item.componentId]?.[item.version] as ReleaseManifest | undefined
      if (!release || !item.reuse) throw new Error(`catalog has no frozen reused component: ${item.componentId}`)
      assertFrozenReleaseMember(release, item.reuse)
    }
    if (options.resumeCandidates && plan?.new.length && !['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope) && await recoverComponentCandidates(config, plan)) {
      const committed = await fetchNpmReleaseCatalog(config, undefined, selection)
      if (!committed) throw new Error('recovered candidate has no catalog')
      operation.event('release.npm.published', { revision: committed.catalog.revision, generation: committed.generation, components: plan.new.length })
      return { ok: true, registry: config.registry, generation: committed.generation, revision: committed.catalog.revision, components: [...plan.new, ...plan.reuse].map(item => ({ componentId: item.componentId, version: item.version })) }
    }
    const scratch = await mkdtemp(join(tmpdir(), 'teams-npm-release-'))
    const releaseRoot = join(scratch, 'releases')
    try {
      if (plan?.new.length) await forEachReleaseItem(plan.reuse.filter(item => !['platform', 'bootstrap', 'server-install'].includes(item.componentId)), async item => {
        const release = catalog.releases[item.componentId]?.[item.version] as NpmRelease | undefined
        if (!release || release.sha256 !== item.reuse?.sha256) throw new Error(`catalog has no frozen reused component: ${item.componentId}`)
        const directory = join(releaseRoot, item.componentId, item.version)
        if (options.reusedReleaseRoot) {
          const sourceDir = join(options.reusedReleaseRoot, item.componentId, item.version)
          const bytes = await readFile(join(sourceDir, release.artifact))
          if (sha256(bytes) !== release.sha256 || bytes.length !== release.size) throw new Error(`pre-materialized reused artifact digest mismatch: ${item.componentId}`)
          await mkdir(dirname(join(directory, release.artifact)), { recursive: true })
          await writeFile(join(directory, release.artifact), bytes, { flag: 'wx' })
          const copied = new Map<string, string>()
          for (const tool of release.tools ?? []) for (const entry of Object.values(tool.platforms)) {
            if (copied.has(entry.tarball)) {
              if (copied.get(entry.tarball) !== entry.sha256) throw new Error('conflicting frozen tool archive identities')
              continue
            }
            const toolBytes = await readFile(join(sourceDir, 'tools', entry.tarball))
            if (sha256(toolBytes) !== entry.sha256) throw new Error(`pre-materialized reused tool payload mismatch: ${item.componentId} ${entry.tarball}`)
            const output = join(directory, 'tools', entry.tarball)
            await mkdir(dirname(output), { recursive: true })
            await writeFile(output, toolBytes, { flag: 'wx' })
            copied.set(entry.tarball, entry.sha256)
          }
        } else {
          await materializeNpmRelease(config, release, join(directory, release.artifact))
        }
        await writeFile(join(directory, 'manifest.json'), JSON.stringify(release, null, 2))
      }, 8)
      await mkdir(releaseRoot, { recursive: true })
      await mkdir(join(scratch, 'install'), { recursive: true })
      if (!plan || plan.new.length) await runPublicationCommand(process.execPath, ['--import', 'tsx', plan ? resolve('engineering/release/assemble-release.ts') : fileURLToPath(new URL('./assemble-release.ts', import.meta.url)), ...args],
        { env: { ...process.env, ICODE_RELEASE_PUBLISH: '1', ICODE_RELEASE_ASSEMBLY_ONLY: '1', ICODE_RELEASE_DIR: releaseRoot, ICODE_ARTIFACT_ARCHIVE_DIR: join(scratch, 'sha256') }, maxBuffer: 16 * 1024 * 1024 })
      const assembled = (await assembledMetadata(releaseRoot)).filter(item => !plan || plan.new.some(candidate => candidate.componentId === item.id && candidate.version === item.version))
      const proposed = structuredClone(catalog)
      for (const item of assembled) if (!['platform', 'bootstrap'].includes(item.id)) (proposed.releases[item.id] ??= {})[item.version] = item.value
      const channel = plan?.request.channel ?? (assembled.some(item => item.version.includes('-')) ? 'test' : 'prod')
      const fullPublication = !plan && ['--client-full', '--server-full'].includes(args[0]!)
      const combinationPublication = plan ? ['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope) : fullPublication
      const sourceInventory = !plan && fullPublication ? JSON.parse(await readFile('engineering/release/release-components.json', 'utf8')) as {
        components: Record<string, unknown>; excluded: string[] } : undefined
      const fullCandidates = eligibleCatalogReleases(proposed, channel)
      const fullIds = sourceInventory && new Set(Object.keys(sourceInventory.components).filter(id => !sourceInventory.excluded.includes(id)))
      const fullRoots = fullIds ? latestComponentReleases(fullCandidates.filter(release => fullIds.has(release.componentId)
        && (args[0] === '--components' || args[0] === '--client-full'
          ? args[0] === '--components' || clientPlatformIds.includes(release.componentId as typeof clientPlatformIds[number]) || ['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')
          : ['control-host', 'business-host', 'server-install'].includes(release.componentId) || releaseHost(release.hostApi) === 'service')),
      compareReleaseVersions) : []
      const publicationMembers = plan ? [...plan.new, ...plan.reuse].filter(item => !['platform', 'bootstrap'].includes(item.componentId))
        .map(item => proposed.releases[item.componentId]?.[item.version] as ReleaseManifest)
        : fullPublication ? resolveReleaseDependencies(fullRoots, fullCandidates.sort((a, b) => compareReleaseVersions(b.version, a.version)))
        : assembled.filter(item => !['platform', 'bootstrap'].includes(item.id)).map(item => item.value as ReleaseManifest)
      if (publicationMembers.some(item => !item)) throw new Error('planned publication member missing')
      if (combinationPublication) validateReleaseSet(publicationMembers)
      if (plan?.request.scope === 'catalog') assertServerDeploymentSet(publicationMembers)
      const uploads: Array<() => Promise<void>> = []
      for (const item of assembled) {
        if (item.id === 'platform') { catalog.platform[item.version] = item.value; continue }
        if (item.id === 'bootstrap') {
          const publication = { source: item.value.source, metadataSha256: sha256(Buffer.from(JSON.stringify(item.value))) }
          for (const [platform, info] of Object.entries(item.value.platforms) as Array<[string, { files: Record<string, { sha256: string; size: number; npmArtifact?: NpmArtifactRef }> }]>) {
            for (const [filename, proof] of Object.entries(info.files)) uploads.push(async () => {
              const source = join(dirname(item.path), platform, filename)
              const bytes = await readFile(source)
              if (sha256(bytes) !== proof.sha256 || bytes.length !== proof.size) throw new Error('assembled bootstrap payload does not match manifest')
              proof.npmArtifact = await publishCandidate(config, { source, metadata: { publication, kind: 'installation', componentId: `bootstrap-${platform}-${filename.toLowerCase().replaceAll('.', '-')}`,
                version: item.version, platform, filename } })
            })
          }
          catalog.bootstrap[item.version] = item.value
          continue
        }
        uploads.push(async () => {
          const release = item.value as NpmRelease
          const publication = { source: release.source!, metadataSha256: sha256(releaseSnapshotBytes(release)) }
          const prior = catalog.releases[item.id]?.[item.version] as NpmRelease | undefined
          if (prior) {
            const { npmArtifact, ...metadata } = prior
            if (JSON.stringify(metadata) !== JSON.stringify(release)) throw new Error(`release is immutable: ${item.id}@${item.version}`)
            release.npmArtifact = npmArtifact
          } else {
            await uploadPreparedComponent(config, release, dirname(item.path), scratch, options.resumeCandidates)
          }
          ;(catalog.releases[item.id] ??= {})[item.version] = release
        })
      }
      await forEachReleaseItem(uploads, upload => upload(), 8)
      const latest = plan ? [...plan.new, ...plan.reuse].filter(item => !['platform', 'bootstrap'].includes(item.componentId))
        .map(item => {
          const release = catalog.releases[item.componentId]?.[item.version] as NpmRelease | undefined
          if (!release) throw new Error(`planned publication member missing: ${item.componentId}@${item.version}`)
          checkedFrozenRelease(release)
          return release
        }) : publicationMembers.map(item => catalog.releases[item.componentId]![item.version] as NpmRelease)
      if (!combinationPublication) {
        await forEachReleaseItem(latest, async release => { await materializeNpmRelease(config, release, join(scratch, 'verified', release.componentId, release.artifact)) })
        const committed = assembled.length ? await commitNpmReleaseCatalog(config, { previous, catalog, mergeUnrelated: true }) : previous
        if (!committed) throw new Error('component publication has no committed catalog')
        operation.event('release.npm.published', { revision: committed.catalog.revision, generation: committed.generation, components: assembled.length })
        return { ok: true, registry: config.registry, generation: committed.generation, revision: committed.catalog.revision,
          components: latest.map(item => ({ componentId: item.componentId, version: item.version })) }
      }
      const members: CombinationMember[] = latest.map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256,
        metadataSha256: releaseMetadataSha256(release), source: release.source!, builtAt: release.builtAt!, hostApi: release.hostApi!, dependencies: release.dependencies ?? [], npmArtifact: release.npmArtifact }))
      for (const item of assembled.filter(item => ['platform', 'bootstrap'].includes(item.id))) {
        const metadata = item.value, digest = sha256(Buffer.from(JSON.stringify(metadata)))
        const source = metadata.source ?? releaseSource(plan?.request.ref ?? process.env.ICODE_GIT_REF ?? 'main',
          plan?.sourceCommit ?? process.env.ICODE_GIT_COMMIT ?? (await run('git', ['rev-parse', 'HEAD'])).stdout.trim())
        members.push({ componentId: item.id, version: item.version, sha256: digest, metadataSha256: digest, source, builtAt: metadata.builtAt ?? new Date().toISOString(), hostApi: 'package-v1', dependencies: [] })
      }
      for (const id of ['platform', 'bootstrap']) {
        if (members.some(member => member.componentId === id)) continue
        const retained = plan?.reuse.find(item => item.componentId === id)?.reuse
          ?? (fullPublication ? Object.values(catalog.combinations).filter(item => channel === 'test' || item.channel === 'prod')
            .flatMap(item => item.members).filter(member => member.componentId === id)
            .sort((a, b) => compareReleaseVersions(b.version, a.version))[0] : undefined)
        if (retained) members.push(retained)
      }
      if (!members.length || !assembled.length && !plan?.reuse.length) throw new Error('publication produced no components')
      const publicationSource = assembled.find(item => item.value.source)?.value.source ?? { ref: process.env.ICODE_GIT_REF ?? (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), commit: process.env.ICODE_GIT_COMMIT ?? (await run('git', ['rev-parse', 'HEAD'])).stdout.trim() }
      const versionedPublication = combinationPublication
      const content: Omit<ReleaseCombination, 'id'> = {
        schemaVersion: 2, source: plan ? releaseSource(plan.request.ref, plan.sourceCommit) : publicationSource,
        ...(versionedPublication && plan?.baselineId ? { baselineId: plan.baselineId } : {}), ...(versionedPublication ? { version: plan?.deliveryVersion ?? assembled[0]!.version } : {}),
        scope: plan?.request.scope ?? (args[0]?.startsWith('--') ? args[0].slice(2) : assembled.map(item => item.id).join(',')),
        operationKey: plan?.operationKey ?? sha256(Buffer.from(JSON.stringify({ args, before: previous?.catalog.revision, members }))),
        projectDefault: plan?.projectDefault ?? ((publicationSource.ref === 'main' || publicationSource.ref === 'refs/heads/main')
          && fullPublication && assembled.some(item => item.id === 'bootstrap')), createdAt: plan?.createdAt ?? new Date().toISOString(),
        members: members.sort((a, b) => a.componentId.localeCompare(b.componentId)), runtimes: [],
      }
      const combination = { ...content, id: combinationId(content) }
      await verifyNpmCombination(config, combination, catalog, join(scratch, 'verified'))
      catalog.combinations[combination.id] = combination
      let committed: Awaited<ReturnType<typeof commitNpmReleaseCatalog>> | undefined
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          committed = await commitNpmReleaseCatalog(config, { previous, catalog, mergeUnrelated: true })
          break
        } catch (error) {
          if (attempt === 4 || !/catalog base changed/.test(String(error))) throw error
        }
      }
      if (!committed) throw new Error('publication catalog CAS retry exhausted')
      operation.event('release.npm.published', { revision: committed.catalog.revision, generation: committed.generation, components: assembled.length })
      return { ok: true, registry: config.registry, generation: committed.generation, revision: committed.catalog.revision, combinationId: combination.id, components: assembled.map(item => ({ componentId: item.id, version: item.version })) }
    } finally { await rm(scratch, { recursive: true, force: true }) }
  })
}
