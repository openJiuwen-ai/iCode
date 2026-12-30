// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { legacyCoreArtifact, legacyCoreSource, legacyCoreVersion } from './legacy-core.js'
import { compatibleDependencyRange } from '../../../../framework/shared/dependencies/dependencies.js'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { createFrozenNpmLock, publishNpmArtifact, verifyFrozenNpmLock, type FrozenNpmLock } from '../../../release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog, eligibleCatalogReleases } from '../../../release/src/npm-release-catalog.js'
import { latestComponentReleases, releaseHost } from '../../../release/contracts/release-dependencies.js'
import { validateReleaseSet } from '../../../release/validation/release-set.js'
import { checkedReleaseCombination, releaseMetadataSha256, releaseSnapshotBytes, combinationId } from '../../../release/src/release-combination.js'
import type { CombinationMember, ReleaseCombination } from '../../../release/contracts/release-combination.js'
import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { sha256 } from '../../../release/src/releases.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../../observability/telemetry/src/operation-journal.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { exportClientUpdatePublication, startClientUpdateRegistry, verifyPublicationCatalog } from '../../../../operations/tests/support/applications/deployment/client-update-publication.js'
import { clientUpdateArtifacts, updatePluginArtifact } from '../../../../framework/tests/support/client/client-update-artifacts.js'
import { githubOidcFixture } from './github-oidc.js'
import { forEachReleaseItem } from '../../../release/src/bounded-work.js'
import { publicationPlatformComponentIds } from './publication-platform.js'

export interface PublicationMember { componentId: string; version: string; bytes: Buffer; sourceCommit?: string }

export async function publishFixtureMembers(members: readonly PublicationMember[], publish: (member: PublicationMember) => Promise<void>) {
  const packages = new Map<string, PublicationMember[]>()
  for (const member of members) {
    const versions = packages.get(member.componentId) ?? []
    versions.push(member); packages.set(member.componentId, versions)
  }
  let failed = false
  await forEachReleaseItem([...packages.values()], async versions => {
    for (const member of versions) {
      if (failed) return
      try { await publish(member) } catch (error) { failed = true; throw error }
    }
  })
}

export async function produceClientPublication(output: string, assembly: 'platform' | 'product', memberArtifacts: (root: string) => Promise<PublicationMember[]>) {
  if (!output) throw new Error('A new publication output directory is required')
  const root = await mkdtemp(join(tmpdir(), 'icode-publication-'))
  const publicationRoot = join(root, 'publication')
  const sourceCommit = (await promisify(execFile)('git', ['rev-parse', 'HEAD'])).stdout.trim()
  const storage = join(root, 'registry-storage'), registry = 'http://127.0.0.1:18749/'
  let server: Awaited<ReturnType<typeof startClientUpdateRegistry>> | undefined
  let registryClosed = false
  const journal = operationJournal(join(root, 'catalog-operations'))
  const telemetry = setupTelemetry({ serviceName: 'client-publication-fixture', record: record => journal.record(record) })
  const oidc = await githubOidcFixture()
  const config = { registry, cache: join(root, 'npm-cache'), noProxy: '127.0.0.1', observe: telemetry.observe, githubOidcToken: async () => oidc.token() }
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
  try {
    server = await startClientUpdateRegistry(storage, registry, { publish: true, plugins: oidc.plugins, githubJwksUrl: oidc.jwksUrl })
    const preparationStarted = performance.now()
    const { edit, next, daemonNext, gatewayNext, cliNext, installerNext, failedInstaller, coreNext, failingCore, combinedCore, combinedUi, incompatibleCore, coreEight, uiEight, resumedCore, resumedInstaller, pairedDaemon, pairedCore, failureDaemon, failureCore, repairedCore, responseLossDaemon, responseLossCore, interactiveUiVersion, ordinaryDaemon, acceptedCore, backgroundCore } = await clientUpdateArtifacts(assembly)
    const bytes = Buffer.from(JSON.stringify(next))
    const installedCoreBytes = await readFile('dist/components/client-core/artifact.json')
    const installedCore = JSON.parse(installedCoreBytes.toString())
    const queued = new Map<string, PublicationMember>()
    const legacy = await legacyCoreArtifact(root)
    queued.set(`client-core@${legacyCoreVersion}`, { componentId: 'client-core', version: legacyCoreVersion, bytes: legacy, sourceCommit: legacyCoreSource })
    const offer = async (componentId: string, version: string, bytes: Buffer) => {
      const key = `${componentId}@${version}`, existing = queued.get(key)
      if (existing) {
        if (!existing.bytes.equals(bytes)) throw new Error(`fixture has conflicting bytes for ${key}`)
        return
      }
      queued.set(key, { componentId, version, bytes: Buffer.from(bytes) })
    }
    const publishMember = async ({ componentId, version, bytes, sourceCommit: memberSource = sourceCommit }: PublicationMember) => {
      const file = join(root, `${componentId}-${version}.json`)
      await writeFile(file, bytes)
      await promisify(execFile)(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', version, file, componentId], {
        env: { ...process.env, ICODE_RELEASE_PUBLISH: '0', ICODE_GIT_COMMIT: memberSource, ICODE_GIT_REF: `ci/${assembly}-upgrade-fixture`,
          ICODE_RELEASE_LOG_DIR: join(root, 'assembly-operations', `${componentId}-${version}`), ICODE_RELEASE_DIR: join(publicationRoot, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(publicationRoot, 'sha256') },
      })
      const release = JSON.parse(await readFile(join(publicationRoot, 'releases', componentId, version, 'manifest.json'), 'utf8')) as ReleaseManifest
      if (release.sha256 !== sha256(bytes) || release.size !== bytes.length || release.source?.commit !== memberSource) throw new Error('assembled fixture changed bytes or source identity')
      const payload = join(root, 'npm-payloads', componentId, version)
      await mkdir(payload, { recursive: true }); await writeFile(join(payload, release.artifact), bytes)
      await writeFile(join(payload, 'release.json'), releaseSnapshotBytes(release))
      const candidateJournal = operationJournal(join(root, 'candidate-operations', `${componentId}-${version}`))
      const candidateTelemetry = setupTelemetry({ serviceName: 'client-publication-candidate', record: record => candidateJournal.record(record) })
      try {
        release.npmArtifact = await publishNpmArtifact({ ...config, observe: candidateTelemetry.observe }, { source: payload, metadata: {
          kind: 'component', componentId, version, hostApi: release.hostApi!, dependencies: release.dependencies ?? [],
          publication: { source: release.source!, metadataSha256: sha256(Buffer.from(JSON.stringify(release))) },
        } })
      } finally { await candidateTelemetry.shutdown(); await candidateJournal.close() }
      ;(catalog.releases[componentId] ??= {})[version] = release
    }
    for (const componentId of publicationPlatformComponentIds(assembly, clientPlatformIds)) {
      const bytes = await readFile(`dist/components/${componentId}/artifact.json`)
      await offer(componentId, JSON.parse(bytes.toString()).version, bytes)
    }
    for (const member of await memberArtifacts(root)) await offer(member.componentId, member.version, member.bytes)
    await offer('client-web-gateway', gatewayNext.version, Buffer.from(JSON.stringify(gatewayNext)))
    await offer('client-cli', cliNext.version, Buffer.from(JSON.stringify(cliNext)))
    await offer('client-installer', '9.0.0', Buffer.from(JSON.stringify(resumedInstaller)))
    if (assembly === 'platform') {
      await offer('client-ui', next.version, bytes)
      await offer('client-core', installedCore.version, installedCoreBytes)
      await offer('client-daemon', daemonNext.version, Buffer.from(JSON.stringify(daemonNext)))
      await offer('client-installer', installerNext.version, Buffer.from(JSON.stringify(installerNext)))
      await offer('client-installer', failedInstaller.version, Buffer.from(JSON.stringify(failedInstaller)))
      await offer('client-core', coreNext.version, Buffer.from(JSON.stringify(coreNext)))
      await offer('client-core', '4.0.0', Buffer.from(JSON.stringify({ ...coreNext, version: '4.0.0' })))
      await offer('client-core', failingCore.version, Buffer.from(JSON.stringify(failingCore)))
      await offer('client-core', '6.0.0', Buffer.from(JSON.stringify(combinedCore)))
      await offer('client-ui', '6.0.0', Buffer.from(JSON.stringify(combinedUi)))
      await offer('client-core', '7.0.0', Buffer.from(JSON.stringify(incompatibleCore)))
      await offer('client-core', '8.0.0', Buffer.from(JSON.stringify(coreEight)))
      await offer('client-ui', '8.0.0', Buffer.from(JSON.stringify(uiEight)))
      await offer('client-core', '9.0.0', Buffer.from(JSON.stringify(resumedCore)))
      await offer('client-ui', '9.0.0', Buffer.from(JSON.stringify({ ...combinedUi, version: '9.0.0', dependencies: [{ componentId: 'client-core', range: compatibleDependencyRange('9.0.0') }] })))
      await offer('client-daemon', '10.0.0', Buffer.from(JSON.stringify(pairedDaemon)))
      await offer('client-core', '10.0.0', Buffer.from(JSON.stringify(pairedCore)))
      await offer('client-ui', '10.0.0', Buffer.from(JSON.stringify({ ...combinedUi, version: '10.0.0', dependencies: [{ componentId: 'client-core', range: compatibleDependencyRange('10.0.0') }] })))
      await offer('client-daemon', '11.0.0', Buffer.from(JSON.stringify(failureDaemon)))
      await offer('client-core', '11.0.0', Buffer.from(JSON.stringify(failureCore)))
      await offer('client-ui', '11.0.0', Buffer.from(JSON.stringify({ ...combinedUi, version: '11.0.0', dependencies: [{ componentId: 'client-core', range: compatibleDependencyRange('11.0.0') }] })))
      await offer('client-core', '12.0.0', Buffer.from(JSON.stringify(repairedCore)))
      await offer('client-ui', '12.0.0', Buffer.from(JSON.stringify({ ...combinedUi, version: '12.0.0', dependencies: [{ componentId: 'client-core', range: compatibleDependencyRange('12.0.0') }] })))
      await offer('client-daemon', '13.0.0', Buffer.from(JSON.stringify(responseLossDaemon)))
      await offer('client-core', '13.0.0', Buffer.from(JSON.stringify(responseLossCore)))
      await offer('client-ui', '13.0.0', Buffer.from(JSON.stringify(interactiveUiVersion('13.0.0'))))
    }
    await offer('client-daemon', '14.0.0', Buffer.from(JSON.stringify(ordinaryDaemon)))
    await offer('client-core', edit.baseline, Buffer.from(JSON.stringify({ ...pairedCore, version: edit.baseline, dependencies: [{ componentId: 'client-daemon', range: '>=14.0.0 <15.0.0-0' }] })))
    await offer('client-ui', edit.baseline, Buffer.from(JSON.stringify(interactiveUiVersion(edit.baseline))))
    await offer('client-core', edit.retry, Buffer.from(JSON.stringify({ ...pairedCore, version: edit.retry, dependencies: [{ componentId: 'client-daemon', range: '>=14.0.0 <15.0.0-0' }] })))
    await offer('client-ui', edit.retry, Buffer.from(JSON.stringify(interactiveUiVersion(edit.retry))))
    await offer('client-core', edit.accepted, Buffer.from(JSON.stringify(acceptedCore)))
    await offer('client-ui', edit.accepted, Buffer.from(JSON.stringify(interactiveUiVersion(edit.accepted))))
    await offer('client-core', edit.background, Buffer.from(JSON.stringify(backgroundCore)))
    await offer('client-ui', edit.background, Buffer.from(JSON.stringify(interactiveUiVersion(edit.background))))
    await offer('client-core', edit.final, Buffer.from(JSON.stringify({ ...pairedCore, version: edit.final, dependencies: [{ componentId: 'client-daemon', range: '>=14.0.0 <15.0.0-0' }] })))
    await offer('client-ui', edit.final, Buffer.from(JSON.stringify(interactiveUiVersion(edit.final))))
    for (const [version, core, fail] of [
      ['1.1.0'], ['1.2.0', installedCore.version], ['1.3.0', '3.0.0'], ['1.4.0'],
      ['1.5.0', '6.0.0'], ['1.6.0', '8.0.0', true], ['1.7.0', '8.0.0'], ['1.8.0'], ['1.9.0'],
    ] as Array<[string, string?, boolean?]>) {
      if (assembly === 'product' && !['1.8.0', '1.9.0'].includes(version)) continue
      const artifact = await updatePluginArtifact(root, version, core ? [{ componentId: 'client-core', range: compatibleDependencyRange(core) }] : undefined, fail)
      await offer('test-platform-update', version, Buffer.from(JSON.stringify(artifact)))
    }
    const preparationSeconds = (performance.now() - preparationStarted) / 1000
    const publicationStarted = performance.now()
    await publishFixtureMembers([...queued.values()], publishMember)
    queued.clear()
    const publicationSeconds = (performance.now() - publicationStarted) / 1000
    const latest = latestComponentReleases(eligibleCatalogReleases(catalog, 'test'), compareReleaseVersions)
      .sort((left, right) => left.componentId.localeCompare(right.componentId))
    validateReleaseSet(latest)
    const lockStarted = performance.now()
    const locks: Partial<Record<'core' | 'service', FrozenNpmLock>> = {}
    await forEachReleaseItem(['core', 'service'] as const, async host => {
      const roots = latest.filter(release => releaseHost(release.hostApi) === host).map(release => release.npmArtifact!)
      if (roots.length) {
        const lock = await createFrozenNpmLock(config, host, roots, config.cache)
        await verifyFrozenNpmLock(config, lock, config.cache)
        locks[host] = lock
      }
    })
    const lockSeconds = (performance.now() - lockStarted) / 1000
    const npmLocks = [locks.core, locks.service].filter((lock): lock is FrozenNpmLock => lock !== undefined)
    const createdAt = (await promisify(execFile)('git', ['show', '-s', '--format=%cI', sourceCommit])).stdout.trim()
    const members: CombinationMember[] = latest.map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256,
      metadataSha256: releaseMetadataSha256(release), source: release.source!, builtAt: release.builtAt!, hostApi: release.hostApi!,
      dependencies: release.dependencies ?? [], npmArtifact: release.npmArtifact! })).sort((left, right) => left.componentId.localeCompare(right.componentId))
    const content: Omit<ReleaseCombination, 'id'> = { schemaVersion: 1, channel: 'test', version: '18.0.0-test.1', source: { ref: `ci/${assembly}-upgrade-fixture`, commit: sourceCommit },
      scope: `${assembly}-upgrade-fixture`, operationKey: sha256(Buffer.from(JSON.stringify({ sourceCommit, members }))), projectDefault: false, createdAt, members, runtimes: [], npmLocks }
    const combination = checkedReleaseCombination({ ...content, id: combinationId(content) })
    catalog.combinations[combination.id] = combination
    const committed = await commitNpmReleaseCatalog(config, { catalog })
    const verified = await fetchNpmReleaseCatalog(config)
    verifyPublicationCatalog(verified, { registry, catalogRevision: committed.catalog.revision, catalogVersion: committed.reference.version })
    await server.close(); registryClosed = true
    const exportStarted = performance.now()
    await exportClientUpdatePublication(storage, output, sourceCommit, { registry, catalogRevision: committed.catalog.revision, catalogVersion: committed.reference.version })
    console.log(JSON.stringify({ registry, catalogRevision: committed.catalog.revision, components: Object.keys(catalog.releases).length,
      artifacts: Object.values(catalog.releases).reduce((count, versions) => count + Object.keys(versions).length, 0), locks: npmLocks.length,
      timing: { preparationSeconds, publicationSeconds, lockSeconds, exportSeconds: (performance.now() - exportStarted) / 1000 }, output }))
  } finally {
    if (!registryClosed) await server?.close()
    await oidc.close()
    await telemetry.shutdown(); await journal.close()
    await rm(root, { recursive: true, force: true })
  }
}
