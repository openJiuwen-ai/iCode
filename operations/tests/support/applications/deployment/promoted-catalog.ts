// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fixtureCurrentMainCandidate } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { archivePublicationEvidence } from '../../../../../engineering/release/src/publication-archive-evidence.js'
import type { Server } from 'node:http'
import { runServer } from 'verdaccio'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { CombinationMember } from '../../../../../engineering/release/contracts/release-combination.js'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { checkedMainCandidate, mainCandidateId } from '../../../../../engineering/release/src/main-candidate.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { registerMainRelease, promoteRelease } from '../../../../../engineering/release/src/environment-release-store.js'
import { githubOidcFixture } from '../../../../../engineering/tests/support/release/github-oidc.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'

const rType = (id: string): 'platform' | 'feature' => id.startsWith('client-') ? 'platform' : 'feature'

export async function promotedCatalog(root: string, input: ReleaseCatalogSnapshot, versions: Record<string, string>, productVersion?: string, scope: 'all' | 'catalog' = 'all') {
  const directory = join(root, 'promoted-registry'); await mkdir(directory, { recursive: true })
  const oidc = await githubOidcFixture(), telemetry = setupTelemetry({ serviceName: 'promoted-catalog-fixture' })
  const server: Server = await runServer({ self_path: join(directory, 'config.yaml'), storage: join(directory, 'storage'), store: { 'teams-local-storage': {} }, secret: randomBytes(16).toString('hex'), auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 },
    teams_trusted_github_ids: ['990000001'], teams_promotion_github_ids: ['990000002'], teams_github_jwks_url: oidc.jwksUrl,
    packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } }, plugins: oidc.plugins,
    middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, log: { type: 'stdout', format: 'json', level: 'error' } })
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test registry did not bind')
  let role = 'publication'
  const commit = 'a'.repeat(40), time = '2026-10-15T00:00:00Z', registry = `http://127.0.0.1:${address.port}/`
  const config = { registry, cache: join(directory, 'cache'), noProxy: '127.0.0.1', observe: telemetry.observe,
    githubOidcToken: async () => oidc.token(role === 'prod' ? '990000002' : '990000001', { sha: commit, run_id: role === 'main' ? '20' : '99', run_attempt: '1',
      workflow_ref: `example/teams/.github/workflows/${role === 'publication' ? 'publish-release' : role === 'main' ? 'main-integration' : 'promote-release'}.yml@refs/heads/main`,
      ...(role === 'prod' ? { environment: 'production-promotion', sub: 'repo:example@123/teams@456:environment:production-promotion' } : {}) }) }
  const close = async () => { server.closeAllConnections(); await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept())); await telemetry.shutdown(); await oidc.close() }
  try {
    const catalog = structuredClone(input); catalog.combinations = {}; delete catalog.environmentReleases
    const normalize = (raw: unknown, version: string): ReleaseManifest => {
      const r = { ...(raw as ReleaseManifest), publisher: 'icode-teams-official', type: (raw as ReleaseManifest).type ?? (rType((raw as ReleaseManifest).componentId)), size: (raw as ReleaseManifest).size ?? 42, dependencies: (raw as ReleaseManifest).dependencies ?? [], source: { ref: 'main', commit }, builtAt: time }
      delete r.npmArtifact
      const bytes = releaseSnapshotBytes(r)
      r.npmArtifact = { registry, name: `@icode-teams/${['server-install', 'server-runtime', 'server-deployment'].includes(r.componentId) ? 'installation' : 'component'}-${r.componentId}`, version,
        integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), tarball: `${registry}fixture-${r.componentId}-${version}.tgz`, releaseFormat: 2,
        ...(['server-install', 'server-runtime', 'server-deployment'].includes(r.componentId) ? {} : { description: { sha256: sha256(bytes), size: bytes.length } }) }
      return r
    }
    for (const values of Object.values(catalog.releases)) for (const [version, raw] of Object.entries(values)) values[version] = normalize(raw, version)
    const complete = fixtureCurrentMainCandidate(Object.entries(versions).map(([id, version]) => catalog.releases[id]![version] as ReleaseManifest), [], scope)
    const selectedVersions = { ...versions }
    for (const { release } of complete.components) { (catalog.releases[release.componentId] ??= {})[release.version] = normalize(release, release.version); selectedVersions[release.componentId] = release.version }
    const releases = Object.entries(selectedVersions).map(([id, version]) => catalog.releases[id]![version] as ReleaseManifest)
    const members: CombinationMember[] = releases.map(r => ({ componentId: r.componentId, version: r.version, sha256: r.sha256, metadataSha256: releaseMetadataSha256(r), source: r.source!, builtAt: time, hostApi: r.hostApi, dependencies: r.dependencies!, npmArtifact: r.npmArtifact }))
    if (productVersion && !catalog.platform[productVersion]) catalog.platform[productVersion] = { product: 'icode-teams-client', version: productVersion, components: [] }
    if (productVersion) for (const id of ['platform', 'bootstrap'] as const) {
      const value = catalog[id][productVersion]
      if (!value) continue
      const digest = sha256(Buffer.from(JSON.stringify(value)))
      members.push({ componentId: id, version: productVersion, sha256: digest, metadataSha256: digest, source: { ref: 'main', commit }, builtAt: time, hostApi: 'package-v1', dependencies: [] })
    }
    const content = { schemaVersion: 2 as const, source: { ref: 'main', commit }, scope, operationKey: 'd'.repeat(64), projectDefault: true, createdAt: time, members, runtimes: [], version: productVersion ?? '1.0.0' }
    const combination = { ...content, id: combinationId(content) }; catalog.combinations[combination.id] = combination
    const initial = await commitNpmReleaseCatalog(config, { catalog })
    const body: Omit<MainCandidate, 'id'> = { schemaVersion: 1, repository: 'example/teams', sourceCommit: commit, createdAt: time, combination, checks: { runId: 20, attempt: 1, workflowSha: commit },
      publication: { runId: 22, attempt: 1, workflowSha: commit, receiptSha256: 'e'.repeat(64), planSha256: 'f'.repeat(64) }, catalog: { reference: initial.reference, revision: initial.catalog.revision },
      versionSelection: { policy: 'declared-versions-v1', components: Object.fromEntries(releases.filter(r => r.componentId !== 'server-install').map(r => [r.componentId, r.version])) },
      components: releases.map(release => ({ release, status: 'published', inputs: { target: 'a'.repeat(64), original: 'a'.repeat(64), rulesSha256: 'b'.repeat(64) } })) }
    const unit = { key: 'check:fixture', platform: 'linux', fingerprint: 'd'.repeat(64) }
    const files = { 'checks.json': Buffer.from(JSON.stringify({ schema: 1, protocol: 11, status: 'passed', gateScope: 'main-prepublication',
      identity: { head: commit, run: 20, attempt: 1 }, missingOrFailed: [], requiredUnits: [unit],
      results: { 'linux:check:fixture': { status: 'passed', complete: true, fingerprint: unit.fingerprint } } })),
      'plan.json': Buffer.from(JSON.stringify({ sourceCommit: commit, operationKey: combination.operationKey })),
      'receipt.json': Buffer.from(JSON.stringify({ runId: body.publication.runId, attempt: body.publication.attempt, combination })),
      'source.tar.gz': Buffer.from('isolated HTTP/planner source fixture; not a production qualification') }
    body.publication = { ...body.publication, planSha256: sha256(files['plan.json']), receiptSha256: sha256(files['receipt.json']) }
    body.evidence = await archivePublicationEvidence(config, body, files)
    const candidate = checkedMainCandidate({ ...body, id: mainCandidateId(body) })
    role = 'main'; await registerMainRelease(config, candidate)
    role = 'prod'
    await promoteRelease(config, { schemaVersion: 1, candidateId: candidate.id, combinationId: combination.id, target: 'prod', policy: 'main-and-cross-platform-v1', promotedAt: time, deploymentId: 'd'.repeat(64),
      mainAcceptance: { repository: candidate.repository, runId: 20, attempt: 1, workflowSha: commit, artifactId: 101, artifactName: 'main-acceptance-20-1', sha256: 'e'.repeat(64) },
      releaseAcceptance: { repository: candidate.repository, runId: 30, attempt: 1, workflowSha: commit, artifactId: 102, artifactName: 'acceptance-proof-30-1', sha256: 'f'.repeat(64) },
      execution: { runId: 99, attempt: 1, workflowSha: commit, actorId: '990000002' } })
    const candidateFile = join(directory, 'candidate.json'); await writeFile(candidateFile, JSON.stringify(candidate), { mode: 0o600 })
    return { candidate, candidateFile, catalog: (await fetchNpmReleaseCatalog(config))!.catalog, config, server, close, options: { npmRegistry: { registry, cache: config.cache, noProxy: '127.0.0.1' }, localReleaseSource: undefined, deploymentPolicy: { purpose: 'prod' as const, candidateFile } } }
  } catch (error) { await close(); throw error }
}

export async function localCatalogMetadata(releaseDir: string): Promise<ReleaseCatalogSnapshot> {
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, combinations: {}, platform: {}, bootstrap: {}, features: {} }
  for (const id of await readdir(releaseDir)) {
    if (['features', 'platform'].includes(id)) continue
    for (const version of await readdir(join(releaseDir, id))) {
      const raw = JSON.parse(await readFile(join(releaseDir, id, version, 'manifest.json'), 'utf8'))
      if (id === 'bootstrap') catalog.bootstrap[version] = raw
      else (catalog.releases[id] ??= {})[version] = raw
    }
  }
  return catalog
}
