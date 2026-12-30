// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import type { MainCandidate } from '../../../release/contracts/main-candidate.js'
import { checkedMainCandidate, mainCandidateId } from '../../../release/src/main-candidate.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'
import { publishNpmArtifact, type NpmArtifactRegistry } from '../../../release/src/npm-artifacts.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const registry = 'https://registry.example/npm/'

export async function publishDeploymentFixtureReleases(config: NpmArtifactRegistry, root: string, input: ReleaseManifest[], source: NonNullable<ReleaseManifest['source']>, builtAt: string) {
  const releases = [...input], artifacts: Record<string, string> = {}
  for (const componentId of ['server-runtime', 'server-deployment', 'control-host', 'business-host']) {
    if (releases.some(release => release.componentId === componentId)) continue
    const infrastructure = componentId.startsWith('server-'), version = '1.0.0'
    const directory = join(root, 'publication-fixture', componentId); await mkdir(directory, { recursive: true })
    const artifact = infrastructure ? `${componentId}.zip` : 'artifact.json'
    const file = join(directory, artifact)
    const content = JSON.stringify({ componentId, version, files: {}, fixture: 'catalog-contract-only' })
    if (infrastructure) {
      await writeFile(join(directory, 'fixture.json'), content)
      execFileSync('zip', ['-X', '-q', file, 'fixture.json'], { cwd: directory })
    } else await writeFile(file, content)
    const bytes = await readFile(file)
    const release: ReleaseManifest = { componentId, version, type: infrastructure ? 'infrastructure' : 'platform',
      hostApi: infrastructure ? `${componentId}-v1` : 'server-host-v1', artifact, sha256: sha256(bytes), size: bytes.length,
      publisher: 'icode-teams-official', dependencies: [], source, builtAt,
      ...(componentId === 'server-runtime' ? {} : { serverRuntime: 'server-runtime-v1' }) }
    await writeFile(join(directory, 'release.json'), releaseSnapshotBytes(release))
    release.npmArtifact = await publishNpmArtifact(config, { source: infrastructure ? file : directory, metadata: infrastructure
      ? { kind: 'installation', componentId, version, filename: artifact, platform: 'universal' }
      : { kind: 'component', componentId, version, hostApi: release.hostApi, dependencies: [], publication: { source, metadataSha256: sha256(releaseSnapshotBytes(release)) } } })
    releases.push(release); artifacts[componentId] = file
  }
  return { releases, artifacts }
}

export function fixtureRelease(id: string, version = '1.0.0', dependencies: ReleaseManifest['dependencies'] = [], overrides: Partial<Pick<ReleaseManifest, 'hostApi' | 'type' | 'sha256' | 'size' | 'clientUpdateProtocol'>> = {}): ReleaseManifest {
  const raw: ReleaseManifest = { componentId: id, version, hostApi: 'server-v3', type: 'feature', dependencies,
    artifact: 'component.json', sha256: 'a'.repeat(64), size: 1, publisher: 'icode-teams-official',
    source: { ref: 'feature/original', commit: 'b'.repeat(40), buildNumber: '21' }, builtAt: '2026-10-15T00:00:00Z', ...overrides }
  const bytes = releaseSnapshotBytes(raw)
  return { ...raw, npmArtifact: { registry, name: `@icode-teams/component-${id}`, version, tarball: `${registry}${id}.tgz`,
    integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), releaseFormat: 2, description: { sha256: sha256(bytes), size: bytes.length } } }
}
export function fixtureMainCandidate(releases: ReleaseManifest[], installProducts: ReleaseManifest[] = [], scope: 'all' | 'catalog' = 'all'): MainCandidate {
  const registry = releases[0]?.npmArtifact?.registry ?? 'https://registry.example/npm/'
  const combination = { schemaVersion: 2 as const, version: '1.0.0', source: { ref: 'main', commit: 'c'.repeat(40) }, scope, operationKey: 'd'.repeat(64), projectDefault: true, createdAt: '2026-10-15T00:00:00Z', runtimes: [],
    members: [...releases, ...installProducts].map(r => ({ componentId: r.componentId, version: r.version, sha256: ['platform', 'bootstrap'].includes(r.componentId) ? sha256(Buffer.from(JSON.stringify(r))) : r.sha256, metadataSha256: ['platform', 'bootstrap'].includes(r.componentId) ? sha256(Buffer.from(JSON.stringify(r))) : releaseMetadataSha256(r), source: r.source!, builtAt: r.builtAt!, hostApi: r.hostApi, dependencies: r.dependencies ?? [], npmArtifact: r.npmArtifact })) }
  const body: Omit<MainCandidate, 'id'> = { schemaVersion: 1, sourceCommit: 'c'.repeat(40), repository: 'example/teams', createdAt: combination.createdAt,
    ...(scope === 'catalog' ? { versionSelection: { policy: 'declared-versions-v1' as const, components: Object.fromEntries(releases.map(item => [item.componentId, item.version])) } } : {}),
    checks: { runId: 20, attempt: 1, workflowSha: 'c'.repeat(40) },
    publication: { runId: 22, attempt: 1, workflowSha: 'c'.repeat(40), receiptSha256: 'e'.repeat(64), planSha256: 'f'.repeat(64) },
    combination: { ...combination, id: combinationId(combination) }, catalog: { revision: 'f'.repeat(64), reference: { registry, name: '@icode-teams/installation-publication-catalog-v2', version: '0.0.1', integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), tarball: registry + 'catalog.tgz' } },
    components: releases.map(release => ({ release, status: 'reused', inputs: { target: 'a'.repeat(64), original: 'a'.repeat(64), rulesSha256: 'b'.repeat(64) } })) }
  return checkedMainCandidate({ ...body, id: mainCandidateId(body) })
}

export function fixtureCurrentMainCandidate(input: ReleaseManifest[], products: ReleaseManifest[] = [], scope: 'all' | 'catalog' = 'all'): MainCandidate {
  const registry = input[0]?.npmArtifact?.registry ?? 'https://registry.example/npm/'
  const freeze = (release: ReleaseManifest) => {
    const { npmArtifact, ...body } = release, bytes = releaseSnapshotBytes(body)
    const { description: _description, ...reference } = npmArtifact!
    return { ...body, npmArtifact: { ...reference!, ...(reference.registry === registry ? {} : { registry, tarball: `${registry}${release.componentId}.tgz` }), name: `@icode-teams/${release.type === 'infrastructure' ? 'installation' : 'component'}-${release.componentId}`,
      ...(release.type === 'infrastructure' ? {} : { description: { sha256: sha256(bytes), size: bytes.length } }) } }
  }
  const releases = input.filter(item => item.componentId !== 'server-install').map(item => ['control-host', 'business-host'].includes(item.componentId)
    ? freeze({ ...item, serverRuntime: 'server-runtime-v1' }) : item)
  const add = (release: ReleaseManifest) => { if (!releases.some(item => item.componentId === release.componentId)) releases.push(freeze(release)) }
  add({ ...fixtureRelease('server-runtime', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-runtime-v1' }), artifact: 'server-runtime.zip' })
  add({ ...fixtureRelease('server-deployment', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-deployment-v1' }), artifact: 'server-deployment.zip', serverRuntime: 'server-runtime-v1' })
  for (const id of ['control-host', 'business-host']) add({ ...fixtureRelease(id, '1.0.0', [], { type: 'platform', hostApi: 'server-host-v1' }), serverRuntime: 'server-runtime-v1' })
  const runtime = releases.find(item => item.componentId === 'server-runtime')!
  if (scope === 'all') releases.push(input.find(item => item.componentId === 'server-install') ?? freeze({ ...fixtureRelease('server-install', '1.0.0', [], { type: 'infrastructure', hostApi: 'server-install-v1' }), artifact: 'server-install.zip',
    serverInstallation: { runtime: { version: runtime.version, sha256: runtime.sha256 }, materialsSha256: 'a'.repeat(64),
      components: Object.fromEntries(releases.filter(item => ['server-host-v1', 'server-v1', 'server-v2', 'server-v3'].includes(item.hostApi)).map(item => [item.componentId, item.version])) } }))
  const candidate = fixtureMainCandidate(releases, products, scope)
  candidate.combination.scope = scope
  const { id: _combination, ...combination } = candidate.combination
  candidate.combination.id = combinationId(combination)
  candidate.versionSelection = { policy: 'declared-versions-v1', components: Object.fromEntries(releases.filter(item => item.componentId !== 'server-install').map(item => [item.componentId, item.version])) }
  candidate.evidence = { sha256: '9'.repeat(64), reference: { ...candidate.catalog.reference, name: '@icode-teams/installation-catalog-record-' + '9'.repeat(64), version: '1.0.0', releaseFormat: 2 } }
  const { id: _candidate, ...body } = candidate
  return checkedMainCandidate({ ...body, id: mainCandidateId(body) })
}
