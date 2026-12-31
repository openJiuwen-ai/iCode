// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createServer, request, type Server } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { caseTest, type Flow } from '../../../testing/flow-test.js'
import { projectionArchives } from '../../support/release/catalog-archives.js'
import { seedLegacyCatalog } from '../../support/release/legacy-catalog.js'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { publishNpmArtifact, type NpmArtifactRef } from '../../../release/src/npm-artifacts.js'
import { canonicalCatalogSelectionKey, fetchNpmReleaseCatalog, fetchNpmComponentHistory, commitNpmReleaseCatalog, createVerifiedNpmCatalogReader } from '../../../release/src/npm-release-catalog.js'
import { catalogTree, catalogTreeKey } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { discoverCatalogHead } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-discovery.cjs'
import { checkedPublicationEvidenceRef } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/publication-evidence-ref.cjs'
import type { CatalogCommit, CatalogCommitPointer } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import type { PluginFeed, PluginPublisher } from '../../../release/src/private-plugins.js'
import { releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import { createArtifactDelivery } from '../../../release/src/artifact-delivery.js'
import { sha256 } from '../../../release/src/releases.js'


const run = promisify(execFile)
async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server did not bind')
  return `http://127.0.0.1:${address.port}/`
}
async function close(server: Server) {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

caseTest('24 concurrent artifact downloads read only their exact committed proofs within the original catalog budget', {
  category: 'harness', timeout: 120_000,
  reason: 'Real npm packages, committed radix-tree archives, HTTP reads and production download/export exercise the MAIN failure mechanism. A controlled per-archive cost advances the existing 120s budget without sleeping or increasing it.',
}, async t => {
  const fixture = await npmRegistryFixture({} as Flow, { githubOidc: true })
  const contract = await (await fetch(new URL('-/teams-publication-contract', fixture.config.registry))).json() as Record<string, unknown>
  let head: CatalogCommitPointer | undefined, measured = false, syntheticCost = 0
  const archiveRequests = new Map<string, number>()
  let deniedReads = 0
  const server = createServer((req, res) => {
    if (head && req.url === '/-/teams-publication-contract') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...contract, catalogDiscovery: 'batches-v1' })); return
    }
    if (head && req.url === '/-/teams-publication-head') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ schemaVersion: 1, storage: 'batches-v1', head })); return
    }
    if (req.headers.authorization === 'Bearer denied-reader') { deniedReads++; res.writeHead(403).end(); return }
    const id = /installation-catalog-record-([a-f0-9]{64})/.exec(decodeURIComponent(req.url!))?.[1]
    if (measured && id && req.url!.endsWith('.tgz')) {
      archiveRequests.set(id, (archiveRequests.get(id) ?? 0) + 1)
      syntheticCost += 100
    }
    const upstream = request(new URL(req.url!, fixture.config.registry), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers); response.pipe(res)
    })
    upstream.on('error', error => res.destroy(error)); req.pipe(upstream)
  })
  const registry = await listen(server), config = { ...fixture.config, registry, cache: join(fixture.root, 'reader-cache') }
  const originalNow = Date.now
  try {
    const releases: ReleaseManifest[] = [], current: Record<string, string[]> = {}, entries: Array<{ key: string; value: unknown }> = []
    for (let index = 0; index < 48; index++) {
      const componentId = `digest-fixture-${index}`, version = '1.0.0', source = join(fixture.root, componentId), bytes = Buffer.from(`payload ${componentId}`)
      await mkdir(source)
      const release: ReleaseManifest = { componentId, version, hostApi: '4', publisher: 'icode-teams-official', artifact: 'bundle.json', size: bytes.length,
        sha256: sha256(bytes), dependencies: [], source: { ref: 'fixture', commit: 'a'.repeat(40) } }
      const description = releaseSnapshotBytes(release)
      await writeFile(join(source, release.artifact), bytes); await writeFile(join(source, 'release.json'), description)
      release.npmArtifact = await publishNpmArtifact(config, { source, metadata: { kind: 'component', componentId, version, hostApi: '4', dependencies: [],
        publication: { source: release.source!, metadataSha256: sha256(description) } } })
      releases.push(release)
      const path = ['releases', componentId, version]
      current[`release/${componentId}/stable`] = path
      entries.push({ key: catalogTreeKey(path), value: release }, { key: catalogTreeKey(['$artifactDigests', release.sha256, 'release']), value: { path } })
    }
    const save = async (id: string, bytes: Buffer): Promise<NpmArtifactRef> => {
      const source = join(fixture.root, `${id}.json`); await writeFile(source, bytes)
      return publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-record-${id}`, version: '1.0.0', platform: 'universal', filename: 'records.json' } })
    }
    const tree = catalogTree(async () => { throw new Error('fixture write unexpectedly read an existing archive') }, save)
    const root = await tree.putMany(null, entries)
    const commit: CatalogCommit = { schemaVersion: 4, generation: 1, combinationCount: 0, previous: null, root, current, changes: [] }
    const publishHead = async (value: CatalogCommit) => {
      const bytes = Buffer.from(JSON.stringify(value)), id = sha256(bytes), source = join(fixture.root, 'catalog.json')
      await writeFile(source, bytes)
      const reference = await publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-commit-${id}`, version: `0.0.0-c${id}`, platform: 'universal', filename: 'catalog.json' } })
      return { id, reference, generation: value.generation }
    }
    head = await publishHead(commit)
    const reader = createVerifiedNpmCatalogReader(config), projections: Array<{ releases: string[]; revision: string }> = []
    const delivery = createArtifactDelivery({ npmRegistry: config, options: { artifactArchiveDir: join(fixture.root, 'downloads') },
      archiveOrigin: 'https://control.example/', archiveSigningKey: Buffer.alloc(32, 1).toString('base64url'),
      remoteCatalog: async selection => {
        const selected = await reader(selection)
        if (selected) projections.push({ releases: Object.keys(selected.catalog.releases), revision: selected.catalog.revision })
        return selected?.catalog
      } })
    measured = true
    t.mock.method(Date, 'now', () => originalNow() + syntheticCost)
    const results = await Promise.allSettled(releases.slice(0, 24).map(release => delivery.npmDownload(release.sha256, false)))
    measured = false
    t.mock.restoreAll()
    const errors = results.filter(result => result.status === 'rejected') as PromiseRejectedResult[]
    assert.equal(errors.length, 0, errors.map(result => String(result.reason)).join('\n'))
    assert.equal(projections.length, 24)
    assert.ok(projections.every(value => value.releases.length === 1 && value.revision === head!.id), 'one digest must not load unrelated current or membership facts')
    assert.equal(archiveRequests.get(root!.id), 1, 'concurrent distinct selections share one verified load of the immutable root record')
    assert.ok([...archiveRequests.values()].every(count => count === 1), 'each immutable node is loaded once across concurrent selections')
    assert.ok([...archiveRequests.values()].reduce((a, b) => a + b, 0) < 24 * 25, 'digest reads remain a small proof closure rather than scanning all 48 current releases')
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 'fulfilled')
      if (result.status === 'fulfilled') assert.equal((await readFile(result.value.file)).toString(), `payload digest-fixture-${index}`)
    }
    t.diagnostic(JSON.stringify({ concurrentDigests: 24, archiveLoads: [...archiveRequests.values()].reduce((a, b) => a + b, 0), distinctArchives: archiveRequests.size, syntheticMilliseconds: syntheticCost }))
    const frozenDelivery = createArtifactDelivery({ npmRegistry: config, options: { artifactArchiveDir: join(fixture.root, 'downloads') },
      archiveOrigin: 'https://control.example/', archiveSigningKey: Buffer.alloc(32, 1).toString('base64url'),
      frozenRelease: async digest => releases.find(item => item.sha256 === digest),
      remoteCatalog: async () => { throw new Error('discovery is unavailable') } })
    assert.equal((await frozenDelivery.npmDownload(releases[0]!.sha256, false)).digest, releases[0]!.sha256)
    await assert.rejects(frozenDelivery.npmDownload(releases[0]!.sha256, true), /discovery is unavailable/, 'anonymous installation cannot use an authorized private snapshot')
    await assert.rejects(delivery.npmDownload('not-a-digest', false), /invalid selected artifact digest/)
    await assert.rejects(delivery.npmDownload('e'.repeat(64), false), /published artifact not found/)
    await assert.rejects(delivery.npmDownload(releases[0]!.sha256, true), /published artifact not found/, 'private business artifacts do not become public because they are exactly selected')
    for (const semantic of [{ mainCombinationIds: ['a'.repeat(64)] }, { operationKeys: ['b'.repeat(64)] }, { sourceRefs: [{ ref: 'main', channel: 'prod' as const }] }]) {
      await assert.rejects(reader({ includeCurrent: false, artifactDigests: [releases[0]!.sha256], ...semantic }), /requires fixed fact identities/)
    }
    const originalHead = head
    head = { ...head, reference: { ...head.reference, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } }
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(reader({ includeCurrent: false, artifactDigests: [releases[23]!.sha256] }), /integrity|checksum/i)
    head = originalHead
    assert.ok(await reader({ includeCurrent: false, artifactDigests: [releases[23]!.sha256] }), 'an explicit retry uses the original verified source after failure')
    await assert.rejects(createVerifiedNpmCatalogReader({ ...config, token: 'denied-reader' })({ includeCurrent: false, artifactDigests: [releases[23]!.sha256] }), /403/)
    assert.equal(deniedReads, 1, 'another credential cannot borrow a successful catalog projection')
    const withdrawn = { componentId: releases[23]!.componentId, version: '1.0.0', channel: 'test' as const, reason: 'fixture withdrawal', at: '2026-10-26T00:00:00Z' }
    const nextRoot = await tree.putMany(root, [
      { key: catalogTreeKey(['withdrawn', 'test', withdrawn.componentId, withdrawn.version]), value: withdrawn },
      { key: catalogTreeKey(['$commits', head.id]), value: { pointer: head } },
    ])
    head = await publishHead({ ...commit, root: nextRoot, generation: 2, previous: head })
    const next = await reader({ includeCurrent: false, artifactDigests: [releases[23]!.sha256] })
    assert.equal(next!.catalog.revision, head.id)
    assert.deepEqual(next!.catalog.withdrawn, [withdrawn], 'exact digest reads retain the selected release withdrawal from their captured head')
    const exported = await delivery.npmDownload(releases[23]!.sha256, false)
    const description = `${exported.file}.${sha256(releaseSnapshotBytes(releases[23]!))}.release.json`, originalDescription = await readFile(description)
    await writeFile(description, Buffer.alloc(originalDescription.length, 120))
    await assert.rejects(delivery.npmDownload(releases[23]!.sha256, false), /description differs/)
    await writeFile(description, originalDescription)
    const payload = await readFile(exported.file)
    await writeFile(exported.file, Buffer.alloc(payload.length, 120))
    await assert.rejects(delivery.npmDownload(releases[23]!.sha256, false), /sha256 mismatch/)
  } finally {
    Date.now = originalNow
    await close(server); await fixture.close()
  }
})

caseTest('standalone CLI reads only its bounded committed archives and current withdrawals before verifying installed bytes', {
  category: 'harness', reason: 'Runs the actual Node/npm preparer against an bounded registry and refuses every unrelated archive request; no discovery fixture substitutes the normal discovery entry.', timeout: 120_000,
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow, { githubOidc: true })
  let reading = false, unavailable: string | undefined
  const forbidden = new Set<string>(), archiveRequests: string[] = [], archiveDownloads: string[] = []
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url!), archive = /installation-catalog-record-([a-f0-9]{64})/.exec(path)?.[1]
    if (reading && archive) {
      archiveRequests.push(archive)
      if (archive === unavailable) { res.writeHead(404); res.end('required withdrawal archive is missing'); return }
      if (forbidden.has(archive)) { res.writeHead(503); res.end('unrelated archive read is forbidden'); return }
      if (path.endsWith('.tgz')) archiveDownloads.push(archive)
    }
    const upstream = request(new URL(req.url!, fixture.config.registry), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers); response.pipe(res)
    })
    upstream.on('error', error => res.destroy(error)); req.pipe(upstream)
  })
  const registry = await listen(server), config = { ...fixture.config, registry, cache: join(fixture.root, 'reader-cache') }
  try {
    const { mkdir, readFile } = await import('node:fs/promises')
    const releases: ReleaseManifest[] = []
    for (const version of ['1.0.0', '1.0.1', '9.0.0']) {
      const bytes = Buffer.from(`#!/usr/bin/env node\nconsole.log('${version}')\n`), source = join(fixture.root, `cli-${version}`)
      await mkdir(source)
      const release: ReleaseManifest = { componentId: 'control-cli', version, hostApi: 'operator-cli-v1', publisher: 'icode-teams-official',
        artifact: 'icode-teams-control.js', size: bytes.length, sha256: sha256(bytes), dependencies: [], source: { ref: 'fixture', commit: 'a'.repeat(40) } }
      await writeFile(join(source, release.artifact), bytes)
      const description = releaseSnapshotBytes(release)
      await writeFile(join(source, 'release.json'), description)
      release.npmArtifact = await publishNpmArtifact(config, { source, metadata: { kind: 'component', componentId: release.componentId, version,
        hostApi: release.hostApi!, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
      releases.push(release)
    }
    const catalog = { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: { 'control-cli': Object.fromEntries(releases.slice(0, 2).map(release => [release.version, release])) },
      platform: {}, bootstrap: {}, features: {}, combinations: {} }
    const first = await commitNpmReleaseCatalog(config, { catalog })
    const unrelatedVersions = ['5.0.0', '5.0.1', '5.0.2', '5.0.3']
    const withUnrelated = await commitNpmReleaseCatalog(config, { previous: first, catalog: { ...first.catalog,
      bootstrap: { ...first.catalog.bootstrap, ...Object.fromEntries(unrelatedVersions.map(version => [version, { content: 'unrelated installer history' }])) } } })
    const cliArchives = await projectionArchives(config, withUnrelated.bounded!, [['releases', 'control-cli', '1.0.0'], ['releases', 'control-cli', '1.0.1']], false, ['control-cli'])
    const sdkArchives = await projectionArchives(config, withUnrelated.bounded!, [['releases', 'control-cli', '1.0.0'], ['releases', 'absent', '9.0.0']])
    const unrelatedArchives = await projectionArchives(config, withUnrelated.bounded!, unrelatedVersions.map(version => ['bootstrap', version]))
    for (const id of unrelatedArchives.keys()) if (!cliArchives.has(id) && !sdkArchives.has(id)) forbidden.add(id)
    assert.ok(forbidden.size > 0)
    reading = true
    const sdk = await fetchNpmReleaseCatalog({ ...config, cache: join(fixture.root, 'sdk-cache') }, undefined,
      { includeCurrent: false, releases: [{ componentId: 'control-cli', version: '1.0.0' }, { componentId: 'absent', version: '9.0.0' }] })
    reading = false
    assert.deepEqual(sdk!.catalog.releases, { 'control-cli': { '1.0.0': releases[0] } })
    assert.deepEqual(sdk!.catalog.bootstrap, {})
    for (const semantic of [{ mainCombinationIds: ['a'.repeat(64)] },
      { operationKeys: ['b'.repeat(64)] }, { sourceRefs: [{ ref: 'main', channel: 'prod' as const }] }]) {
      await assert.rejects(fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, ...semantic }), /requires fixed fact identities/)
    }

    assert.equal(sdk!.catalog.revision, withUnrelated.catalog.revision)
    assert.ok(archiveDownloads.every(id => sdkArchives.has(id)), 'exact SDK reads remain inside the requested positive and absence-proof closure')
    assert.deepEqual(Object.keys((await fetchNpmReleaseCatalog(config, undefined, {}))!.catalog.releases['control-cli']!), ['1.0.1'], 'default discovery selects current facts')
    await commitNpmReleaseCatalog(config, { previous: sdk, catalog: sdk!.catalog })
    assert.equal((await fetchNpmReleaseCatalog(config))!.catalog.revision, withUnrelated.catalog.revision, 'an unchanged projected commit retains the existing head')

    const prefix = join(fixture.root, 'installed'), installer = join(process.cwd(), 'engineering/release/install-control-cli.mjs')
    const prepare = async (version?: string) => {
      reading = true; archiveRequests.length = 0; archiveDownloads.length = 0
      try {
        const result = await run(process.execPath, [installer, '--registry', registry, '--prefix', prefix, ...(version ? ['--version', version] : [])],
          { env: { ...process.env, NPM_CONFIG_CACHE: join(fixture.root, 'npm-cache') } })
        return JSON.parse(result.stdout) as { version: string; executable: string; catalogRevision: string; reused: boolean }
      } finally {
        reading = false
        assert.ok(archiveRequests.length > 0, 'the real CLI must read original record packages')
        assert.ok(archiveRequests.every(id => !forbidden.has(id)), 'unrelated history must never be requested')
      }
    }
    const latest = await prepare()
    assert.equal(latest.version, '1.0.1'); assert.equal(latest.catalogRevision, withUnrelated.catalog.revision)
    assert.equal(new Set(archiveDownloads).size, archiveDownloads.length, 'each required tree archive is downloaded once')
    const withdrawn = await commitNpmReleaseCatalog(config, { previous: withUnrelated, catalog: { ...withUnrelated.catalog,
      withdrawn: [{ componentId: 'control-cli', version: '1.0.1', channel: 'prod', reason: 'fixture withdrawal', at: '2026-10-24T00:00:00Z' }] } })
    reading = true
    const sdkWithdrawn = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, releases: [{ componentId: 'control-cli', version: '1.0.1' }] })
    reading = false
    assert.deepEqual(sdkWithdrawn!.catalog.withdrawn, withdrawn.catalog.withdrawn)
    const sdkOriginal = await fetchNpmReleaseCatalog(config, first.reference.version, { includeCurrent: false, releases: [{ componentId: 'control-cli', version: '1.0.1' }] })
    assert.equal(sdkOriginal!.catalog.withdrawn, undefined, 'pinned history retains its original revocation state')
    assert.equal(sdkOriginal!.catalog.revision, first.catalog.revision)
    const withdrawalArchives = await projectionArchives(config, withdrawn.bounded!, [['releases', 'control-cli', '1.0.0'], ['releases', 'control-cli', '1.0.1']], false, ['control-cli'])
    for (const id of withdrawalArchives.keys()) forbidden.delete(id)
    unavailable = [...withdrawalArchives.keys()].find(id => !cliArchives.has(id))
    assert.ok(unavailable, 'withdrawal changes the required closure')
    reading = true
    try {
      await assert.rejects(fetchNpmReleaseCatalog({ ...config, cache: join(fixture.root, 'missing-withdrawal-cache') }, undefined,
        { includeCurrent: false, releases: [{ componentId: 'control-cli', version: '1.0.0' }] }), /404/)
    } finally { reading = false; unavailable = undefined }

    const selected = await prepare()
    assert.equal(selected.version, '1.0.0'); assert.equal(selected.catalogRevision, withdrawn.catalog.revision)
    assert.equal((await run(process.execPath, [selected.executable])).stdout.trim(), '1.0.0')
    assert.equal(new Set(archiveDownloads).size, archiveDownloads.length)
    assert.ok(archiveDownloads.every(id => withdrawalArchives.has(id)), 'current withdrawal and CLI history reads stay within the required closure')
    const exact = await prepare('1.0.0')
    assert.equal(exact.version, '1.0.0'); assert.equal(exact.reused, true); assert.equal(exact.catalogRevision, withdrawn.catalog.revision)
    await assert.rejects(prepare('1.0.1'), /no eligible committed Control CLI release/)
    await assert.rejects(prepare('9.0.0'), /no eligible committed Control CLI release/, 'uploaded but uncommitted CLI is not selectable')
    const installed = join(prefix, sha256(Buffer.from(registry)), '1.0.0/node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
    assert.match(await readFile(installed, 'utf8'), /1\.0\.0/)
    await writeFile(installed, '#!/usr/bin/env node\nconsole.log("tampered")\n')
    await assert.rejects(prepare('1.0.0'), /installed CLI payload differs from the committed release/)
  } finally { await close(server); await fixture.close() }
})

caseTest('catalog discovery rejects legacy explicitly and never hides an unavailable or foreign committed head', {
  category: 'unit', reason: 'Exercises the HTTP reader protocol with malformed, failed and registry-substituted discovery responses.',
}, async () => {
  let status = 200, contract: unknown = { schemaVersion: 1, catalogStorage: 'records-v1' }, head: unknown
  const server = createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url?.endsWith('contract') ? contract : head))
  })
  const registry = await listen(server)
  try {
    await assert.rejects(discoverCatalogHead(registry), /unsupported/)
    contract = { schemaVersion: 1, catalogStorage: 'records-v1', catalogDiscovery: 'batches-v1' }
    head = { schemaVersion: 1, storage: 'legacy', head: null }
    await assert.rejects(discoverCatalogHead(registry), /one-time migration/)
    status = 503
    await assert.rejects(discoverCatalogHead(registry), /unavailable/)
    status = 200; head = { schemaVersion: 1, storage: 'batches-v1', head: null }
    assert.equal(await discoverCatalogHead(registry), undefined)
    contract = { schemaVersion: 1, catalogStorage: 'records-v1', catalogDiscovery: 'unknown' }
    await assert.rejects(discoverCatalogHead(registry), /unsupported/)
    contract = { schemaVersion: 1, catalogStorage: 'records-v1', catalogDiscovery: 'batches-v1' }
    const id = 'a'.repeat(64)
    head = { schemaVersion: 1, storage: 'batches-v1', head: { id, generation: 1, reference: {
      registry: 'https://foreign.invalid/', name: `@icode-teams/installation-catalog-commit-${id}`, version: `0.0.0-c${id}`,
    } } }
    await assert.rejects(discoverCatalogHead(registry), /registry|pointer/)
    const ref = { sha256: id, reference: { name: `@icode-teams/installation-catalog-record-${id}`, version: '1.0.0', releaseFormat: 2, registry } }
    assert.equal(checkedPublicationEvidenceRef(ref, registry), ref)
    assert.throws(() => checkedPublicationEvidenceRef({ ...ref, ignored: true }, registry), /invalid/)
    assert.throws(() => checkedPublicationEvidenceRef(ref, 'https://foreign.invalid/'), /invalid/)
    assert.throws(() => checkedPublicationEvidenceRef({ ...ref, sha256: 'b'.repeat(64) }, registry), /invalid/)
  } finally { await close(server) }
})

caseTest('SDK and standalone CLI read committed bounded npm bytes while legacy receipts require explicit audit and staged history is rejected', {
  category: 'harness', reason: 'A read-only head fixture routes immutable artifacts to a real old-format registry; legacy fixture bytes are read solely through the explicit audit API.', timeout: 120_000,
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow, { githubOidc: true })
  const publicationContract = await (await fetch(new URL('-/teams-publication-contract', fixture.config.registry))).json() as Record<string, unknown>
  let head: CatalogCommitPointer | undefined
  const server = createServer((req, res) => {
    if (head && req.url === '/-/teams-publication-contract') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...publicationContract, catalogDiscovery: 'batches-v1' })); return
    }
    if (head && req.url === '/-/teams-publication-head') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ schemaVersion: 1, storage: 'batches-v1', head })); return
    }
    const upstream = request(new URL(req.url!, fixture.config.registry), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers); response.pipe(res)
    })
    upstream.on('error', error => res.destroy(error)); req.pipe(upstream)
  })
  const registry = await listen(server), config = { ...fixture.config, registry, cache: join(fixture.root, 'reader-cache') }
  try {
    const releases: ReleaseManifest[] = []
    for (const version of ['1.0.0', '1.0.1']) {
      const bytes = Buffer.from(`#!/usr/bin/env node\nconsole.log('${version}')\n`)
      const source = join(fixture.root, `cli-${version}`)
      const { mkdir } = await import('node:fs/promises')
      await mkdir(source)
      const release: ReleaseManifest = { componentId: 'control-cli', version, hostApi: 'operator-cli-v1', publisher: 'icode-teams-official',
        artifact: 'icode-teams-control.js', size: bytes.length, sha256: sha256(bytes), dependencies: [], source: { ref: 'fixture', commit: 'a'.repeat(40) } }
      await writeFile(join(source, release.artifact), bytes)
      const description = releaseSnapshotBytes(release)
      await writeFile(join(source, 'release.json'), description)
      release.npmArtifact = await publishNpmArtifact(config, { source, metadata: { kind: 'component', componentId: release.componentId, version,
        hostApi: release.hostApi!, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
      releases.push(release)
    }
    const catalog = { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: { 'control-cli': Object.fromEntries(releases.map(r => [r.version, r])) }, platform: {}, bootstrap: {}, features: {}, combinations: {} }
    const legacy = await seedLegacyCatalog({ root: fixture.root, config }, catalog)
    await assert.rejects(fetchNpmReleaseCatalog(config), /one-time migration/)
    const bodies = new Map<string, Buffer>()
    const save = async (id: string, bytes: Buffer): Promise<NpmArtifactRef> => {
      bodies.set(id, bytes)
      const source = join(fixture.root, `record-${id}.json`)
      await writeFile(source, bytes)
      return publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-record-${id}`, version: '1.0.0', platform: 'universal', filename: 'records.json' } })
    }
    const tree = catalogTree(async id => { const body = bodies.get(id); if (!body) throw new Error('missing fixture archive'); return body }, save)
    const entries: Array<{ key: string; value: unknown }> = releases.flatMap((release, index) => [
      { key: catalogTreeKey(['releases', 'control-cli', release.version]), value: release },
      { key: catalogTreeKey(['$history', 'releases', 'control-cli', String(index + 1)]), value: { path: ['releases', 'control-cli', release.version] } },
      { key: catalogTreeKey(['$artifactDigests', release.sha256, 'release']), value: { path: ['releases', 'control-cli', release.version] } },
    ])
    entries.push({ key: catalogTreeKey(['$historyCounts', 'releases', 'control-cli']), value: 2 })
    const historicalFeature = { featureId: 'historical-feature', version: '1.0.0', members: [] }
    entries.push({ key: catalogTreeKey(['features', 'historical-feature', '1.0.0']), value: historicalFeature })
    const bootstrapBytes = Buffer.from("#!/usr/bin/env node\nconsole.log('1.0.0')\n")
    const bootstrapSource = join(fixture.root, 'app.zip')
    await writeFile(bootstrapSource, bootstrapBytes)
    const bootstrapRef = await publishNpmArtifact(config, { source: bootstrapSource, metadata: { kind: 'installation', componentId: 'bootstrap-linux-x64-app-zip', version: '1.0.0', platform: 'linux-x64', filename: 'app.zip' } })
    const bootstrap = { version: '1.0.0', platforms: { 'linux-x64': { files: { 'app.zip': { sha256: releases[0]!.sha256, size: bootstrapBytes.length, npmArtifact: bootstrapRef } } } } }
    entries.push({ key: catalogTreeKey(['bootstrap', '1.0.0']), value: bootstrap },
      { key: catalogTreeKey(['$artifactDigests', releases[0]!.sha256, 'bootstrap']), value: { path: ['bootstrap', '1.0.0'] } })
    const root = await tree.putMany(null, entries)
    const commit: CatalogCommit = { schemaVersion: 4, generation: 1, combinationCount: 0, previous: null, root, changes: [],
      current: { 'release/control-cli/stable': ['releases', 'control-cli', '1.0.1'] } }
    const bytes = Buffer.from(JSON.stringify(commit)), id = sha256(bytes), source = join(fixture.root, 'catalog.json')
    await writeFile(source, bytes)
    const reference = await publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-commit-${id}`, version: `0.0.0-c${id}`, platform: 'universal', filename: 'catalog.json' } })
    head = { id, reference, generation: 1 }
    const current = await fetchNpmReleaseCatalog(config)
    assert.deepEqual(Object.keys(current!.catalog.releases['control-cli']!), ['1.0.1'])
    const selected = await fetchNpmReleaseCatalog(config, undefined, { releases: [{ componentId: 'control-cli', version: '1.0.0' }] })
    assert.deepEqual(Object.keys(selected!.catalog.releases['control-cli']!).sort(), ['1.0.0', '1.0.1'])
    const exactOnly = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, releases: [{ componentId: 'control-cli', version: '1.0.0' }] })
    assert.deepEqual(Object.keys(exactOnly!.catalog.releases['control-cli']!), ['1.0.0'], 'explicit exact reads also omit bounded current discovery')
    const exactDigest = await fetchNpmReleaseCatalog(config, undefined, { includeCurrent: false, artifactDigests: [releases[0]!.sha256] })
    assert.deepEqual(Object.keys(exactDigest!.catalog.releases['control-cli']!), ['1.0.0'])
    assert.deepEqual(Object.keys(exactDigest!.catalog.bootstrap), ['1.0.0'], 'all committed proofs of the same digest remain available without unrelated current releases')
    const delivery = createArtifactDelivery({ npmRegistry: config, options: { artifactArchiveDir: join(fixture.root, 'download-cache') },
      archiveOrigin: 'https://control.example/', archiveSigningKey: Buffer.alloc(32, 1).toString('base64url'),
      remoteCatalog: async selection => (await fetchNpmReleaseCatalog(config, undefined, selection))?.catalog })
    assert.equal((await delivery.npmDownload(releases[0]!.sha256, false)).digest, releases[0]!.sha256)
    assert.equal((await delivery.npmDownload(releases[0]!.sha256, true)).digest, releases[0]!.sha256, 'a private first reference must not hide an independently public bootstrap')
    await assert.rejects(delivery.npmDownload(releases[1]!.sha256, true), /published artifact not found/)
    await assert.rejects(delivery.npmDownload('e'.repeat(64), false), /published artifact not found/)
    let pinned = exactDigest!.catalog
    let lookups = 0
    const bound = createArtifactDelivery({ npmRegistry: config, options: { artifactArchiveDir: join(fixture.root, 'pinned-download') },
      archiveOrigin: 'https://control.example/', archiveSigningKey: Buffer.alloc(32, 1).toString('base64url'),
      pinnedClientCatalog: async () => pinned,
      remoteCatalog: async selection => { lookups++; assert.deepEqual(selection, { includeCurrent: false, artifactDigests: [releases[0]!.sha256] }); throw new Error('historical publication is offline') } })
    const downloaded = await bound.npmDownload(releases[0]!.sha256, true)
    assert.deepEqual(await readFile(downloaded.file), bootstrapBytes)
    pinned = { ...pinned, bootstrap: {} }
    await assert.rejects(bound.npmDownload(releases[0]!.sha256, true), /published artifact not found/)
    assert.equal(lookups, 0)
    await assert.rejects(bound.npmDownload(releases[0]!.sha256, false), /historical publication is offline/)
    assert.equal(lookups, 1)
    const absent = await fetchNpmReleaseCatalog(config, undefined, { releases: [{ componentId: 'control-cli', version: '9.0.0' }], mainCandidateIds: ['f'.repeat(64)] })
    assert.equal(absent!.catalog.releases['control-cli']!['9.0.0'], undefined)
    assert.equal(absent!.catalog.environmentReleases?.main['f'.repeat(64)], undefined)
    const feature = await fetchNpmReleaseCatalog(config, undefined, { features: [{ featureId: 'historical-feature', version: '1.0.0' }, { featureId: 'absent', version: '1.0.0' }] })
    assert.deepEqual(feature!.catalog.features, { 'historical-feature': { '1.0.0': historicalFeature } })
    const first = await fetchNpmComponentHistory(config, 'control-cli', { limit: 1 })
    assert.deepEqual(Object.keys(first.catalog.releases['control-cli']!), ['1.0.1'])
    const originalHead = head
    const withdrawn = { componentId: 'control-cli', version: '1.0.1', channel: 'prod' as const, reason: 'fixture withdrawn', at: '2026-10-23T00:00:00Z' }
    const nextRoot = await tree.putMany(root, [
      { key: catalogTreeKey(['withdrawn', 'prod', 'control-cli', '1.0.1']), value: withdrawn },
      { key: catalogTreeKey(['$commits', head.id]), value: { pointer: head } },
      { key: catalogTreeKey(['$generations', '1']), value: { pointer: head } },
    ])
    const nextCommit: CatalogCommit = { ...commit, root: nextRoot, previous: head, generation: 2, changes: [{ path: ['withdrawn', 'prod', 'control-cli', '1.0.1'], valueSha256: sha256(Buffer.from(JSON.stringify(withdrawn))) }] }
    const nextBytes = Buffer.from(JSON.stringify(nextCommit)), nextId = sha256(nextBytes)
    await writeFile(source, nextBytes)
    const nextReference = await publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-commit-${nextId}`, version: `0.0.0-c${nextId}`, platform: 'universal', filename: 'catalog.json' } })
    head = { id: nextId, reference: nextReference, generation: 2 }
    const second = await fetchNpmComponentHistory(config, 'control-cli', { limit: 1, cursor: first.next })
    assert.deepEqual(Object.keys(second.catalog.releases['control-cli']!), ['1.0.0'])
    assert.equal(second.snapshot, originalHead.reference.version)
    assert.deepEqual((await fetchNpmReleaseCatalog(config, undefined, { releases: [{ componentId: 'control-cli', version: '1.0.1' }] }))!.catalog.withdrawn, [withdrawn])
    assert.equal((await fetchNpmReleaseCatalog(config, originalHead.reference.version))!.catalog.withdrawn, undefined)
    await assert.rejects(fetchNpmReleaseCatalog(config, `0.0.0-c${'b'.repeat(64)}`), /not part of committed/)
    await assert.rejects(fetchNpmReleaseCatalog(config, legacy.reference.version), /invalid bounded/)
    const installer = join(process.cwd(), 'engineering/release/install-control-cli.mjs')
    const prepared = JSON.parse((await run(process.execPath, [installer, '--registry', registry, '--prefix', join(fixture.root, 'installed')],
      { env: { ...process.env, NPM_CONFIG_CACHE: join(fixture.root, 'npm-cache') } })).stdout)
    assert.equal(prepared.version, '1.0.0')
    assert.equal(prepared.catalogRevision, head.id)
    head = { ...head, id: 'c'.repeat(64), reference: { ...head.reference, name: `@icode-teams/installation-catalog-commit-${'c'.repeat(64)}`, version: `0.0.0-c${'c'.repeat(64)}` } }
    await assert.rejects(fetchNpmReleaseCatalog(config), /downloaded npm artifact identity mismatch/)
    head = { ...head, reference: { ...head.reference, tarball: new URL(`${head.reference.name}/-/absent-catalog.tgz`, registry).href } }
    await assert.rejects(fetchNpmReleaseCatalog(config), /404|not found/)
  } finally { await close(server); await fixture.close() }
})

caseTest('artifact transport failures are resumable without hiding protocol or integrity failures', {
  category: 'unit', reason: 'An upstream connection failure must reach existing clients as 503 rather than permanently failing their frozen installation on 500.',
}, async () => {
  const { artifactTransportError } = await import('../../../release/src/artifact-delivery.js')
  const cause = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
  const failure = new TypeError('fetch failed', { cause })
  const classified = artifactTransportError(failure) as Error & { status: number }
  assert.equal(classified.status, 503)
  assert.match(classified.message, /ECONNRESET/)
  assert.equal(classified.cause, failure)
  for (const error of [new Error('sha256 mismatch'), new TypeError('fetch failed'), Object.assign(new Error('certificate rejected'), { code: 'CERT_HAS_EXPIRED' })]) {
    assert.equal(artifactTransportError(error), error)
  }
  const delivery = createArtifactDelivery({ options: {}, remoteCatalog: async () => { throw failure } })
  await assert.rejects(delivery.npmDownload('a'.repeat(64), false), { status: 503 })
})

caseTest('private TEST catalog verifies the publisher, repository, namespace, package identity and exact bytes', {
  category: 'harness', reason: 'Read real npm tarballs over loopback using signed plugin metadata and verify the Control feed boundary.',
}, async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createPluginFeed, readPluginArchive, readPluginFeedConfig } = await import('../../../release/src/plugin-feed.js')
  const { pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease, verifyPluginPublication } = await import('../../../release/src/private-plugins.js')
  const { validatePluginArtifact } = await import('../../../release/build/plugin.js')
  const root = await mkdtemp(join(tmpdir(), 'private-plugin-test-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'private plugin test cleanup failed')
  })
  const instanceFile = join(root, 'private-plugins.json')
  assert.equal(await readPluginFeedConfig(undefined, instanceFile), undefined)
  await assert.rejects(readPluginFeedConfig(instanceFile, instanceFile), { code: 'ENOENT' })
  await writeFile(instanceFile, 'null')
  await assert.rejects(readPluginFeedConfig(undefined, instanceFile), /invalid private plugin feed/)
  await writeFile(instanceFile, '{')
  await assert.rejects(readPluginFeedConfig(undefined, instanceFile), SyntaxError)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = publicKey.export({ format: 'pem', type: 'spki' }).toString()
  const owner = { repository: 'fixture/plugins', scope: 'teams-private-example', prefix: 'example-' }
  const name = pluginPackageName(owner)
  const source = { manifest: { id: 'example-demo', version: '1.0.0', hostApi: '4', business: 'main.js', contract: 'main.js',
    pluginScope: { layer: 'business', id: 'example-notes' } }, files: { 'main.js': 'export default function demo() {}' } }
  const { artifact } = await validatePluginArtifact(JSON.stringify(source), '1.0.0', 'bundle.json', async () => 'teams')
  const bytes = Buffer.from(JSON.stringify(artifact))
  const commit = 'b'.repeat(40)
  const release = pluginRelease(owner, commit, bytes)
  const version = pluginPackageVersion(release.componentId, release.version)
  const payload = pluginPayload(owner, commit, release)
  const teamsPlugin = { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') }
  await assert.rejects(validatePluginArtifact(bytes.toString(), '1.0.0', 'bundle.json', async () => 'teams'), /must not set sourceKind/)
  assert.throws(() => pluginPackageName({ repository: owner.repository, scope: owner.scope, prefix: '' }), /invalid private plugin publisher/)
  assert.throws(() => pluginPackageName({ repository: owner.repository, scope: owner.scope, prefix: 'invalid' }), /invalid private plugin publisher/)
  assert.throws(() => pluginPackageName({ repository: owner.repository, scope: owner.scope, prefix: null as unknown as string }), /invalid private plugin publisher/)
  const unprefixedOwner = { repository: owner.repository, scope: owner.scope }
  assert.equal(pluginPackageName(unprefixedOwner), name)
  const unprefixedSource = { manifest: { id: 'notebook', version: '1.0.0', hostApi: '4', business: 'main.js', contract: 'main.js',
    pluginScope: { layer: 'business', id: 'notebook' } }, files: { 'main.js': 'export default function notebook() {}' } }
  const { artifact: unprefixedArtifact } = await validatePluginArtifact(JSON.stringify(unprefixedSource), '1.0.0', 'notebook.json', async () => 'teams')
  const unprefixedBytes = Buffer.from(JSON.stringify(unprefixedArtifact))
  const unprefixedRelease = pluginRelease(unprefixedOwner, commit, unprefixedBytes)
  assert.equal(unprefixedRelease.componentId, 'notebook')
  assert.equal(unprefixedRelease.businessScope?.id, 'notebook')
  assert.throws(() => pluginRelease(unprefixedOwner, commit, Buffer.from(unprefixedBytes.toString().replaceAll('"notebook"', '"account-access"'))), /unauthorized/)
  assert.throws(() => pluginRelease(unprefixedOwner, commit, Buffer.from(unprefixedBytes.toString().replace('"business","id"', '"platform","id"'))), /unauthorized/)
  assert.throws(() => pluginRelease({ ...owner, prefix: 'different-' }, commit, bytes), /unauthorized/)
  assert.throws(() => pluginRelease(owner, commit, Buffer.from(bytes.toString().replace('"business","id"', '"platform","id"'))), /unauthorized/)
  assert.throws(() => verifyPluginPublication({ ...owner, repository: 'fixture/other' }, key, version, teamsPlugin), /identity mismatch/)
  assert.throws(() => verifyPluginPublication(owner, key, version, { ...teamsPlugin, payload: payload + ' ' }), /signature/)
  await writeFile(join(root, 'public.pem'), key)
  await writeFile(join(root, 'token'), 'reader')
  await writeFile(join(root, 'package.json'), JSON.stringify({ name, version, teamsPlugin, files: ['artifact.json'] }))
  await writeFile(join(root, 'artifact.json'), bytes)
  const packed = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: root })
  const tarball = await readFile(join(root, packed.stdout.trim()))
  assert.throws(() => readPluginArchive(tarball, 'a'.repeat(64)), /digest mismatch/)
  let downloads = 0
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer reader') return res.writeHead(403).end()
    if (req.url === '/package.tgz') { downloads++; return res.end(tarball) }
    return res.end(JSON.stringify({ name, versions: { [version]: { name, version, teamsPlugin, dist: { tarball: registry + 'package.tgz' } } } }))
  })
  const registry = await listen(server)
  cleanups.push(() => close(server))
  const openFeed = () => createPluginFeed({ ...owner, registry, publicKeyFile: join(root, 'public.pem'), tokenFile: join(root, 'token') }, join(root, 'cache'), { purpose: 'dev' })
  const feed = await openFeed()
  const unprefixedFeed = await createPluginFeed({ ...unprefixedOwner, registry, publicKeyFile: join(root, 'public.pem'), tokenFile: join(root, 'token') }, join(root, 'cache-unprefixed'), { purpose: 'dev' })
  const base = { schemaVersion: 2 as const, revision: '1'.repeat(64), releases: {}, features: {}, combinations: {}, bootstrap: {}, platform: {} }
  const first = await feed.merge(base)
  assert.deepEqual(first.releases[release.componentId][release.version], release)
  assert.deepEqual((await unprefixedFeed.merge(base)).releases[release.componentId][release.version], release)
  assert.deepEqual(base.releases, {})
  assert.equal((await feed.merge(base)).revision, first.revision)
  assert.deepEqual(await (await openFeed()).merge(base), first)
  assert.equal(downloads, 2)
  await assert.rejects(feed.merge({ ...base, releases: { [release.componentId]: {} } }), /conflicting/)
  await assert.rejects(unprefixedFeed.merge({ ...base, releases: { [release.componentId]: {} } }), /conflicting/)
  const file = await feed.file(release.sha256)
  assert.ok(file)
  assert.deepEqual(await readFile(file), bytes)
  await writeFile(file, 'damaged')
  await assert.rejects(feed.file(release.sha256), /digest mismatch/)
  await assert.rejects((await openFeed()).merge(base), /digest mismatch/)
  assert.equal(downloads, 2)
  await writeFile(file, bytes)
  teamsPlugin.signature = ''
  await assert.rejects(feed.merge(base), /signature/)
  await assert.rejects((await openFeed()).merge(base), /signature/)
  assert.equal(downloads, 2)
})

caseTest('MAIN reads stable private candidates and PROD only serves separately confirmed original bytes', {
  category: 'harness', reason: 'Exercise the signed registry, Control cache, production confirmation and rollback identities over real HTTP and npm archives.',
}, async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createPluginFeed } = await import('../../../release/src/plugin-feed.js')
  const { pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../release/src/private-plugins.js')
  const root = await mkdtemp(join(tmpdir(), 'private-promotion-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'private promotion cleanup failed')
  })
  const publisher = generateKeyPairSync('ed25519')
  const promoter = generateKeyPairSync('ed25519')
  const signed = (payload: string, pair: typeof publisher) => ({ payload, signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') })
  const owner = { repository: 'fixture/plugins', scope: 'teams-private-example', prefix: 'example-' }
  const name = pluginPackageName(owner)
  const promotionName = '@' + owner.scope + '/promotions'
  const versions: Record<string, unknown> = {}
  const approvals: Record<string, unknown> = {}
  const archives = new Map<string, Buffer>()
  const downloads: string[] = []
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer reader') return res.writeHead(403).end()
    const path = decodeURIComponent(req.url!.slice(1))
    if (path === name) return res.end(JSON.stringify({ name, versions }))
    if (path === promotionName) return res.end(JSON.stringify({ name: promotionName, versions: approvals }))
    downloads.push(path)
    return res.end(archives.get(path))
  })
  const registry = await listen(server)
  cleanups.push(() => close(server))
  const config = { ...owner, registry, publicKeyFile: join(root, 'main.pem'), tokenFile: join(root, 'token'), promotionPublicKeyFile: join(root, 'production.pem') }
  await writeFile(config.publicKeyFile, publisher.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(config.promotionPublicKeyFile, promoter.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(config.tokenFile, 'reader')
  const componentId = 'example-client'
  const commit = 'b'.repeat(40)
  async function publish(value: string, channel?: string) {
    const bytes = Buffer.from(JSON.stringify({ manifest: { id: componentId, version: value, hostApi: '4', sourceKind: 'teams',
      business: 'main.js', contract: 'main.js', pluginScope: { layer: 'business', id: 'example-notes' } }, files: { 'main.js': 'export default 1' } }))
    const release = pluginRelease(owner, commit, bytes)
    const version = pluginPackageVersion(componentId, value)
    const payload = pluginPayload(owner, commit, release, channel)
    const pkg = { name, version, teamsPlugin: signed(payload, publisher), files: ['artifact.json'] }
    await writeFile(join(root, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(root, 'artifact.json'), bytes)
    const packed = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: root })
    archives.set(version, await readFile(join(root, packed.stdout.trim())))
    versions[version] = { ...pkg, dist: { tarball: registry + version } }
    return { release, version, payload, bytes }
  }
  const confirmation = { id: 'f'.repeat(64), main: { runId: 12, attempt: 1, selectionId: '1'.repeat(64), deploymentId: '2'.repeat(64) },
    confirmedBy: '12', confirmedAt: '2026-01-01T00:00:00Z', versions: {} }
  const base = { schemaVersion: 2 as const, revision: '1'.repeat(64), releases: {}, features: {}, combinations: {}, bootstrap: {}, platform: {} }
  const production = { ...base, productionConfirmation: confirmation }
  const policy = { purpose: 'prod' as const, registry, productionArchive: 'https://example.org/' + confirmation.id + '/confirmation.json' }
  const dir = join(root, 'prod')
  await assert.rejects(createPluginFeed(config, dir, { purpose: 'main', registry: registry + 'other/' }), /match the product registry/)
  await assert.rejects(createPluginFeed({ ...config, promotionPublicKeyFile: undefined }, dir, policy), /promotion key/)
  await assert.rejects(createPluginFeed({ ...config, promotionPublicKeyFile: config.publicKeyFile }, dir, policy), /separate/)
  const main = await createPluginFeed(config, join(root, 'main'), { purpose: 'main', registry })
  const prod = await createPluginFeed(config, dir, policy)
  const test = await publish('1.0.0')
  await assert.rejects(main.merge(base), /identity mismatch/)
  delete versions[test.version]
  const prerelease = await publish('1.0.0-test.1', registry)
  await assert.rejects(main.merge(base), /stable version/)
  delete versions[prerelease.version]
  const first = await publish('1.0.0', registry)
  const next = await publish('1.0.1', registry)
  assert.deepEqual(Object.keys((await main.merge(base)).releases[componentId]), ['1.0.0', '1.0.1'])
  downloads.length = 0
  await assert.rejects(prod.merge(base), /configured MAIN confirmation/)
  assert.deepEqual((await prod.merge(production)).releases, {})
  const approve = (item: typeof first, publication = item.payload, pair = promoter) => {
    const claim = { schemaVersion: 1, channel: 'prod', publication, deploymentId: 'a'.repeat(64), planId: 'b'.repeat(64),
      confirmedBy: '12', runId: '34', confirmedAt: confirmation.confirmedAt, evidence: 'https://example.org/report' }
    approvals[item.version] = { name: promotionName, version: item.version, teamsPromotion: signed(JSON.stringify(claim), pair) }
  }
  approve(first, first.payload, publisher)
  await assert.rejects(prod.merge(production), /signature/)
  approve(first, next.payload)
  await assert.rejects(prod.merge(production), /invalid private plugin MAIN confirmation/)
  assert.deepEqual(downloads, [])
  approve(first)
  const original = await prod.merge(production)
  assert.deepEqual(original.releases[componentId], { '1.0.0': first.release })
  assert.equal(await prod.file(next.release.sha256), undefined)
  assert.deepEqual(downloads, [first.version])
  approve(next)
  const upgraded = await prod.merge(production)
  assert.notEqual(original.revision, upgraded.revision)
  assert.deepEqual(upgraded.releases[componentId], { '1.0.0': first.release, '1.0.1': next.release })
  assert.deepEqual(await readFile((await prod.file(first.release.sha256))!), first.bytes)
  assert.deepEqual(await readFile((await prod.file(next.release.sha256))!), next.bytes)
  delete approvals[next.version]
  assert.equal(await prod.file(next.release.sha256), undefined)
  assert.deepEqual(confirmation.versions, {})
})

caseTest('multi-feed configuration, two-tier trust merge, catalog loading and ownership handoff', {
  category: 'harness', reason: 'Exercise multi-feed config parsing, teams/third-party feed merging, ownership handoff version ordering and Control catalog loading over loopback HTTP and real npm tarballs.',
}, async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createPluginFeeds, readPluginFeedConfig } = await import('../../../release/src/plugin-feed.js')
  const { checkedPluginFeed, isFeedOwnershipHandedOff, normalizePluginFeeds, pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../release/src/private-plugins.js')
  const { createControlCatalog } = await import('../../../../operations/applications/deployment/src/catalog.js')
  const root = await mkdtemp(join(tmpdir(), 'multi-feed-trust-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'multi-feed trust cleanup failed')
  })
  const teamsKeys = generateKeyPairSync('ed25519')
  const partnerKeys = generateKeyPairSync('ed25519')
  const signed = (payload: string, pair: typeof teamsKeys) => ({ payload, signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') })
  const teamsPub = join(root, 'teams.pem')
  const partnerPub = join(root, 'partner.pem')
  const tokenFile = join(root, 'token')
  await writeFile(teamsPub, teamsKeys.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(partnerPub, partnerKeys.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(tokenFile, 'reader')
  const packages = new Map<string, Record<string, unknown>>()
  const archives = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer reader') return res.writeHead(403).end()
    const path = decodeURIComponent(req.url!.slice(1))
    if (packages.has(path)) return res.end(JSON.stringify({ name: path, versions: packages.get(path) }))
    if (archives.has(path)) return res.end(archives.get(path))
    return res.writeHead(404).end()
  })
  const registry = await listen(server)
  cleanups.push(() => close(server))
  const teamsFeed: PluginFeed = {
    id: 'teams-ext',
    repository: 'fixture/teams-extensions',
    scope: 'teams-private-ext',
    sourceKind: 'teams',
    ownershipHandoff: ['user-guide', 'requirement-intake-server'],
    registry,
    publicKeyFile: teamsPub,
    tokenFile,
  }
  const partnerFeed: PluginFeed = {
    id: 'partner-acme',
    repository: 'partner/acme-plugins',
    scope: 'teams-private-acme',
    sourceKind: 'third-party',
    prefix: 'acme-',
    registry,
    publicKeyFile: partnerPub,
    tokenFile,
  }
  const configFile = join(root, 'feeds.json')
  await writeFile(configFile, JSON.stringify(teamsFeed))
  assert.deepEqual(await readPluginFeedConfig(configFile, configFile), teamsFeed)
  await writeFile(configFile, JSON.stringify([teamsFeed, partnerFeed]))
  assert.deepEqual(await readPluginFeedConfig(configFile, configFile), [teamsFeed, partnerFeed])
  await writeFile(configFile, JSON.stringify({ feeds: [teamsFeed, partnerFeed] }))
  assert.deepEqual(await readPluginFeedConfig(configFile, configFile), [teamsFeed, partnerFeed])
  assert.deepEqual(normalizePluginFeeds(undefined), [])
  assert.deepEqual(normalizePluginFeeds(teamsFeed), [teamsFeed])
  assert.deepEqual(normalizePluginFeeds([teamsFeed, partnerFeed]), [teamsFeed, partnerFeed])
  for (const invalid of [
    '[]',
    '123',
    '"bad"',
    '{"feeds":[]}',
    '{"feeds":"bad"}',
    JSON.stringify({ feeds: [teamsFeed], extra: true }),
    JSON.stringify([teamsFeed, { ...partnerFeed, scope: teamsFeed.scope }]),
    JSON.stringify([teamsFeed, { ...partnerFeed, id: teamsFeed.id }]),
    JSON.stringify([teamsFeed, { ...teamsFeed, id: 'teams-ext-2', scope: 'teams-private-ext-2', ownershipHandoff: ['user-guide'] }]),
    JSON.stringify({ ...teamsFeed, sourceKind: 'unknown' }),
  ]) {
    await writeFile(configFile, invalid)
    await assert.rejects(readPluginFeedConfig(configFile, configFile), /invalid private plugin feed/)
  }
  const commit = 'c'.repeat(40)
  let packSeq = 0
  async function publishArtifact(feed: PluginFeed, pair: typeof teamsKeys, artifact: Record<string, unknown>) {
    const name = pluginPackageName(feed)
    const bytes = Buffer.from(JSON.stringify(artifact))
    const release = pluginRelease(feed, commit, bytes)
    const pkgVersion = pluginPackageVersion(release.componentId, release.version)
    const payload = pluginPayload(feed, commit, release)
    const pkg = { name, version: pkgVersion, teamsPlugin: signed(payload, pair), files: ['artifact.json'] }
    const packDir = join(root, `pack-${++packSeq}`)
    await mkdir(packDir, { recursive: true })
    await writeFile(join(packDir, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(packDir, 'artifact.json'), bytes)
    const packed = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: packDir })
    const tarballPath = `tarballs/${feed.scope}-${pkgVersion}.tgz`
    archives.set(tarballPath, await readFile(join(packDir, packed.stdout.trim())))
    const versions = packages.get(name) ?? {}
    versions[pkgVersion] = { ...pkg, dist: { tarball: registry + tarballPath } }
    packages.set(name, versions)
    return { release, bytes }
  }
  const handedOffClient = await publishArtifact(teamsFeed, teamsKeys, {
    manifest: { id: 'user-guide', version: '1.1.0', hostApi: '6', sourceKind: 'teams', business: 'main.js', contract: 'main.js',
      pluginScope: { layer: 'business', id: 'user-guide' } },
    files: { 'main.js': 'export default function guide() {}' },
  })
  const handedOffServer = await publishArtifact(teamsFeed, teamsKeys, {
    componentId: 'requirement-intake-server',
    featureId: 'requirement-intake',
    version: '1.1.0',
    hostApi: 'server-v3',
    sourceKind: 'teams',
    pluginScope: { layer: 'business', id: 'requirement-intake' },
    entry: 'main.js',
    files: { 'main.js': 'export default function server() {}' },
  })
  const teamsExtra = await publishArtifact(teamsFeed, teamsKeys, {
    manifest: { id: 'ext-demo', version: '1.0.0', hostApi: '6', sourceKind: 'teams', business: 'main.js', contract: 'main.js',
      pluginScope: { layer: 'business', id: 'ext-demo' } },
    files: { 'main.js': 'export default function ext() {}' },
  })
  const partnerPlugin = await publishArtifact(partnerFeed, partnerKeys, {
    manifest: { id: 'acme-widget', version: '1.0.0', hostApi: '6', sourceKind: 'third-party', business: 'main.js', contract: 'main.js',
      pluginScope: { layer: 'business', id: 'acme-widget' } },
    files: { 'main.js': 'export default function widget() {}' },
  })
  assert.equal(partnerPlugin.release.sourceKind, 'third-party')
  assert.equal(teamsExtra.release.sourceKind, 'teams')
  const baseUserGuide: ReleaseManifest = {
    componentId: 'user-guide', version: '1.0.0', type: 'feature', hostApi: '6', sourceKind: 'teams',
    publisher: 'icode-teams-official', artifact: 'artifact.json', sha256: '1'.repeat(64), size: 16,
  }
  const baseIntakeServer: ReleaseManifest = {
    componentId: 'requirement-intake-server', version: '1.0.0', type: 'feature', hostApi: 'server-v3', sourceKind: 'teams',
    publisher: 'icode-teams-official', artifact: 'artifact.json', sha256: '2'.repeat(64), size: 16,
  }
  const base = {
    schemaVersion: 2 as const,
    revision: '0'.repeat(64),
    releases: {
      'user-guide': { '1.0.0': baseUserGuide },
      'requirement-intake-server': { '1.0.0': baseIntakeServer },
    },
    features: {}, combinations: {}, bootstrap: {}, platform: {},
  }
  const feeds = await createPluginFeeds([teamsFeed, partnerFeed], join(root, 'multi-cache'), { purpose: 'dev' })
  const merged = await feeds.merge(base)
  assert.deepEqual(Object.keys(merged.releases['user-guide']!).sort(), ['1.0.0', '1.1.0'])
  assert.deepEqual(merged.releases['user-guide']!['1.1.0'], handedOffClient.release)
  assert.deepEqual(Object.keys(base.releases['user-guide']!), ['1.0.0'])
  assert.deepEqual(Object.keys(merged.releases['requirement-intake-server']!).sort(), ['1.0.0', '1.1.0'])
  assert.deepEqual(merged.releases['requirement-intake-server']!['1.1.0'], handedOffServer.release)
  assert.deepEqual(merged.releases['ext-demo']!['1.0.0'], teamsExtra.release)
  assert.deepEqual(merged.releases['acme-widget']!['1.0.0'], partnerPlugin.release)
  assert.equal(feeds.contains(merged.releases['user-guide']!['1.1.0']!), true)
  assert.equal(feeds.contains(merged.releases['acme-widget']!['1.0.0']!), true)
  assert.equal(feeds.contains(handedOffClient.release), false)
  assert.equal(feeds.contains(baseUserGuide), false)
  const { fixtureRelease } = await import('../../support/release/main-candidate.js')
  const { testPluginHistory } = await import('../../../../operations/applications/deployment/environment-validation.js')
  const official = fixtureRelease(baseUserGuide.componentId, baseUserGuide.version, [], { hostApi: '5' })
  const migrated = await feeds.merge({ ...base, releases: { 'user-guide': { '1.0.0': official } } })
  const history = testPluginHistory([handedOffClient.release], [], teamsFeed).verify(migrated, official.npmArtifact!.registry, feeds)
  assert.deepEqual(history.map(item => item.sha256).sort(), [official.sha256, handedOffClient.release.sha256].sort())
  assert.deepEqual(await readFile((await feeds.file(handedOffClient.release.sha256))!), handedOffClient.bytes)
  assert.deepEqual(await readFile((await feeds.file(partnerPlugin.release.sha256))!), partnerPlugin.bytes)
  await assert.rejects(feeds.merge({
    ...base,
    releases: { ...base.releases, 'user-guide': { '1.1.0': { ...baseUserGuide, version: '1.1.0' } } },
  }), /exceed base catalog versions/)
  await assert.rejects(feeds.merge({
    ...base,
    releases: { ...base.releases, 'user-guide': { '2.0.0': { ...baseUserGuide, version: '2.0.0' } } },
  }), /exceed base catalog versions/)
  await assert.rejects(feeds.merge({
    ...base,
    releases: { ...base.releases, 'ext-demo': { '0.9.0': { ...baseUserGuide, componentId: 'ext-demo', version: '0.9.0' } } },
  }), /conflicting private plugin ownership/)
  for (const forbidden of [
    'account-access', 'account-access-server', 'auth-management', 'auth-management-server',
    'team-groups', 'team-groups-server', 'client-configuration', 'project-management',
    'project-management-server', 'control-host', 'business-host', 'client-core',
    'client-web-gateway', 'bootstrap', 'platform', 'server-runtime',
  ]) {
    const candidate: PluginPublisher = { repository: teamsFeed.repository, scope: teamsFeed.scope, sourceKind: 'teams', ownershipHandoff: [forbidden] }
    assert.throws(() => pluginPackageName(candidate), /invalid private plugin publisher/)
    assert.throws(() => checkedPluginFeed({ ...teamsFeed, ownershipHandoff: [forbidden] }), /invalid private plugin feed/)
    assert.equal(isFeedOwnershipHandedOff(candidate, forbidden), false)
  }
  assert.throws(() => pluginRelease(teamsFeed, commit, Buffer.from(JSON.stringify({
    manifest: { id: 'workflow-designer', version: '1.1.0', hostApi: '6', sourceKind: 'teams', business: 'main.js', contract: 'main.js',
      pluginScope: { layer: 'business', id: 'workflow-designer' } },
    files: { 'main.js': 'export default function wd() {}' },
  }))), /unauthorized/)
  const delivery = createArtifactDelivery({
    options: { artifactArchiveDir: join(root, 'archive') },
    archiveOrigin: 'https://control.example/',
    archiveSigningKey: Buffer.alloc(32, 2).toString('base64url'),
    privatePlugins: feeds,
    remoteCatalog: async () => merged,
  })
  const controlCatalog = createControlCatalog({
    options: {},
    releaseDir: join(root, 'releases'),
    deploymentEnvironment: 'test',
    privatePlugins: feeds,
    artifacts: delivery,
    remoteCatalog: async () => merged,
    businessIdentity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: '3'.repeat(64) }),
  })
  const loadedPartner = await controlCatalog.loadRelease('acme-widget', '1.0.0', merged)
  assert.equal(loadedPartner.manifest.sourceKind, 'third-party')
  assert.deepEqual(await loadedPartner.artifact(), partnerPlugin.bytes)
  const unverifiedCatalog = createControlCatalog({
    options: {},
    releaseDir: join(root, 'releases'),
    deploymentEnvironment: 'test',
    artifacts: delivery,
    remoteCatalog: async () => merged,
    businessIdentity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: '3'.repeat(64) }),
  })
  await assert.rejects(unverifiedCatalog.loadRelease('acme-widget', '1.0.0', merged), { status: 410 })
})

caseTest('two-tier private plugin feeds enforce negative security boundaries', {
  category: 'harness', reason: 'Verify rejection of sourceKind spoofing, third-party hijacking, missing/mismatched prefixes, privileged third-party declarations and cross-feed collisions.',
}, async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createPluginFeeds } = await import('../../../release/src/plugin-feed.js')
  const { checkedPluginFeed, isFeedOwnershipHandedOff, pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../release/src/private-plugins.js')
  const root = await mkdtemp(join(tmpdir(), 'multi-feed-security-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'multi-feed security cleanup failed')
  })
  const commit = 'd'.repeat(40)
  const partner: PluginPublisher = { repository: 'partner/acme', scope: 'teams-private-acme', sourceKind: 'third-party', prefix: 'acme-' }
  const clientArtifact = (overrides: Record<string, unknown>) => Buffer.from(JSON.stringify({
    manifest: {
      id: 'acme-plugin',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'third-party',
      business: 'main.js',
      contract: 'main.js',
      pluginScope: { layer: 'business', id: 'acme-plugin' },
      ...overrides,
    },
    files: { 'main.js': 'export default function p() {}' },
  }))
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ sourceKind: 'teams' })), /unauthorized/)
  assert.throws(() => pluginPackageName({ ...partner, ownershipHandoff: ['user-guide'] }), /invalid private plugin publisher/)
  assert.throws(() => pluginPackageName({ ...partner, ownershipHandoff: [] }), /invalid private plugin publisher/)
  assert.equal(isFeedOwnershipHandedOff({ ...partner, ownershipHandoff: ['user-guide'] }, 'user-guide'), false)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ id: 'user-guide', pluginScope: { layer: 'business', id: 'user-guide' } })), /unauthorized/)
  assert.throws(() => pluginPackageName({ repository: 'partner/acme', scope: 'teams-private-acme', sourceKind: 'third-party' }), /invalid private plugin publisher/)
  assert.throws(() => pluginPackageName({ repository: 'partner/acme', scope: 'teams-private-acme', sourceKind: 'third-party', prefix: '' }), /invalid private plugin publisher/)
  assert.throws(() => pluginPackageName({ repository: 'partner/acme', scope: 'teams-private-acme', sourceKind: 'third-party', prefix: 'acme' }), /invalid private plugin publisher/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ id: 'other-plugin' })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ pluginScope: { layer: 'business', id: 'other-scope' } })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ startup: 'required' })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ hostOnlyActions: ['secret'] })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({
    hostIdentity: { contractVersion: 1, statusAction: 'status', contentCredentialAction: 'content', marketCredentialAction: 'market', identityMutationActions: ['mutate'] },
  })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({
    remoteDelegation: { contractVersion: 1, channel: 'account' },
  })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({ remoteDelegatedActions: ['secret'] })), /unauthorized/)
  assert.throws(() => pluginRelease(partner, commit, clientArtifact({
    tools: [{ name: 'cli', version: '1.0.0', entry: 'bin/cli', platforms: {} }],
  })), /unauthorized/)
  assert.throws(() => checkedPluginFeed({
    repository: 'partner/acme', scope: 'teams-private-acme', sourceKind: 'third-party',
    registry: 'https://registry.example/', publicKeyFile: '/tmp/a.pem', tokenFile: '/tmp/tok',
  }), /invalid private plugin feed/)
  const keysA = generateKeyPairSync('ed25519')
  const keysB = generateKeyPairSync('ed25519')
  const signed = (payload: string, pair: typeof keysA) => ({ payload, signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') })
  const pubA = join(root, 'a.pem')
  const pubB = join(root, 'b.pem')
  const tokenFile = join(root, 'token')
  await writeFile(pubA, keysA.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(pubB, keysB.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(tokenFile, 'reader')
  const packages = new Map<string, Record<string, unknown>>()
  const archives = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer reader') return res.writeHead(403).end()
    const path = decodeURIComponent(req.url!.slice(1))
    if (packages.has(path)) return res.end(JSON.stringify({ name: path, versions: packages.get(path) }))
    if (archives.has(path)) return res.end(archives.get(path))
    return res.writeHead(404).end()
  })
  const registry = await listen(server)
  cleanups.push(() => close(server))
  const feedA: PluginFeed = { id: 'feed-a', repository: 'fixture/a', scope: 'teams-private-a', sourceKind: 'teams', registry, publicKeyFile: pubA, tokenFile }
  const feedB: PluginFeed = { id: 'feed-b', repository: 'fixture/b', scope: 'teams-private-b', sourceKind: 'teams', registry, publicKeyFile: pubB, tokenFile }
  await assert.rejects(createPluginFeeds([feedA, { ...feedB, scope: feedA.scope }], join(root, 'dup-scope'), { purpose: 'dev' }), /duplicate scope/)
  await assert.rejects(createPluginFeeds([feedA, { ...feedB, id: feedA.id }], join(root, 'dup-id'), { purpose: 'dev' }), /duplicate id/)
  await assert.rejects(createPluginFeeds([
    { ...feedA, ownershipHandoff: ['user-guide'] },
    { ...feedB, ownershipHandoff: ['user-guide'] },
  ], join(root, 'dup-handoff'), { purpose: 'dev' }), /overlapping ownershipHandoff/)
  let seq = 0
  async function publish(feed: PluginFeed, pair: typeof keysA, componentId: string, scopeId: string, version: string) {
    const name = pluginPackageName(feed)
    const bytes = Buffer.from(JSON.stringify({
      manifest: { id: componentId, version, hostApi: '6', sourceKind: feed.sourceKind ?? 'teams', business: 'main.js', contract: 'main.js',
        pluginScope: { layer: 'business', id: scopeId } },
      files: { 'main.js': `export default '${componentId}@${version}'` },
    }))
    const release = pluginRelease(feed, commit, bytes)
    const pkgVersion = pluginPackageVersion(release.componentId, release.version)
    const payload = pluginPayload(feed, commit, release)
    const pkg = { name, version: pkgVersion, teamsPlugin: signed(payload, pair), files: ['artifact.json'] }
    const packDir = join(root, `sec-pack-${++seq}`)
    await mkdir(packDir, { recursive: true })
    await writeFile(join(packDir, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(packDir, 'artifact.json'), bytes)
    const packed = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: packDir })
    const tarballPath = `tarballs/${feed.scope}-${pkgVersion}.tgz`
    archives.set(tarballPath, await readFile(join(packDir, packed.stdout.trim())))
    packages.set(name, { [pkgVersion]: { ...pkg, dist: { tarball: registry + tarballPath } } })
  }
  const emptyBase = { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: {}, features: {}, combinations: {}, bootstrap: {}, platform: {} }
  await publish(feedA, keysA, 'shared-component', 'shared-component', '1.0.0')
  await publish(feedB, keysB, 'shared-component', 'shared-component', '2.0.0')
  const collidingComponentFeeds = await createPluginFeeds([feedA, feedB], join(root, 'collide-component'), { purpose: 'dev' })
  await assert.rejects(collidingComponentFeeds.merge(emptyBase), /conflicting private plugin ownership/)
  await publish(feedA, keysA, 'comp-alpha', 'shared-scope', '1.0.0')
  await publish(feedB, keysB, 'comp-beta', 'shared-scope', '1.0.0')
  const collidingScopeFeeds = await createPluginFeeds([feedA, feedB], join(root, 'collide-scope'), { purpose: 'dev' })
  await assert.rejects(collidingScopeFeeds.merge(emptyBase), /conflicting private plugin ownership/)
  const partnerFeed: PluginFeed = { ...partner, registry, publicKeyFile: pubB, tokenFile }
  await publish(partnerFeed, keysB, 'acme-existing', 'acme-existing', '2.0.0')
  const partnerRunner = await createPluginFeeds([partnerFeed], join(root, 'partner-hijack'), { purpose: 'dev' })
  await assert.rejects(partnerRunner.merge({
    ...emptyBase,
    releases: {
      'acme-existing': {
        '1.0.0': { componentId: 'acme-existing', version: '1.0.0', hostApi: '6', sourceKind: 'teams', publisher: 'icode-teams-official', artifact: 'artifact.json', sha256: '4'.repeat(64) },
      },
    },
  }), /conflicting private plugin ownership/)

  const feedClientA = { ...feedA }
  const feedServerB = { ...feedB }
  await publish(feedClientA, keysA, 'scope-a-client', 'owned-scope-a', '1.0.0')
  const serverBBytes = Buffer.from(JSON.stringify({
    componentId: 'scope-b-server',
    featureId: 'owned-scope-a',
    version: '1.0.0',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    entry: 'main.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'owned-scope-a' },
    files: { 'main.js': 'export default function() {}', 'contract.js': '' },
  }))
  const serverBRelease = pluginRelease(feedServerB, commit, serverBBytes)
  const serverBPkgVer = pluginPackageVersion(serverBRelease.componentId, serverBRelease.version)
  const serverBPayload = pluginPayload(feedServerB, commit, serverBRelease)
  const serverBPkg = { name: pluginPackageName(feedServerB), version: serverBPkgVer, teamsPlugin: signed(serverBPayload, keysB), files: ['artifact.json'] }
  const serverBDir = join(root, `sec-pack-${++seq}`)
  await mkdir(serverBDir, { recursive: true })
  await writeFile(join(serverBDir, 'package.json'), JSON.stringify(serverBPkg))
  await writeFile(join(serverBDir, 'artifact.json'), serverBBytes)
  const serverBPacked = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: serverBDir })
  const serverBTarball = `tarballs/${feedServerB.scope}-${serverBPkgVer}.tgz`
  archives.set(serverBTarball, await readFile(join(serverBDir, serverBPacked.stdout.trim())))
  packages.set(serverBPkg.name, { [serverBPkgVer]: { ...serverBPkg, dist: { tarball: registry + serverBTarball } } })
  const crossRoleHijack = await createPluginFeeds([feedClientA, feedServerB], join(root, 'cross-role-hijack'), { purpose: 'dev' })
  await assert.rejects(crossRoleHijack.merge(emptyBase), /conflicting private plugin ownership/)

  const baseOwnedScopeRunner = await createPluginFeeds([feedServerB], join(root, 'base-scope-hijack'), { purpose: 'dev' })
  await assert.rejects(baseOwnedScopeRunner.merge({
    ...emptyBase,
    releases: {
      'base-client': {
        '1.0.0': {
          componentId: 'base-client', version: '1.0.0', type: 'feature', hostApi: '6', sourceKind: 'teams',
          businessScope: { id: 'owned-scope-a', role: 'client', owner: 'official/base' },
          publisher: 'icode-teams-official', artifact: 'artifact.json', sha256: '5'.repeat(64),
        },
      },
    },
  }), /conflicting private plugin ownership/)

  await assert.rejects(
    createPluginFeeds([
      { ...partner, scope: 'teams-private-p1', prefix: 'acme-', registry, publicKeyFile: pubA, tokenFile },
      { ...partner, scope: 'teams-private-p2', prefix: 'acme-ext-', registry, publicKeyFile: pubB, tokenFile },
    ], join(root, 'overlap-prefix'), { purpose: 'dev' }),
    /overlapping third-party prefix/,
  )

  for (const reservedFoundation of ['scm-platform', 'scm-platform-server', 'agent-management', 'agent-execution', 'hook-management']) {
    assert.throws(
      () => pluginPackageName({ repository: 'fixture/teams', scope: 'teams-private-fnd', sourceKind: 'teams', ownershipHandoff: [reservedFoundation] }),
      /invalid private plugin publisher/,
    )
  }

  const chrysHandoffOwner: PluginPublisher = {
    repository: 'fixture/teams',
    scope: 'teams-private-chrys',
    sourceKind: 'teams',
    ownershipHandoff: ['chrys-release-catalog-server'],
  }
  const chrysBytes = Buffer.from(JSON.stringify({
    componentId: 'chrys-release-catalog-server',
    featureId: 'agent-adapter-icode',
    version: '4.0.0',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    entry: 'main.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'agent-adapter-icode' },
    files: { 'main.js': 'export default function() {}', 'contract.js': '' },
  }))
  const chrysRelease = pluginRelease(chrysHandoffOwner, commit, chrysBytes)
  assert.equal(chrysRelease.componentId, 'chrys-release-catalog-server')
  assert.equal(chrysRelease.businessScope?.id, 'agent-adapter-icode')

  const baseThirdPartyServer = {
    componentId: 'acme-sec-server',
    featureId: 'acme-sec',
    version: '1.0.0',
    hostApi: 'server-v5',
    sourceKind: 'third-party',
    entry: 'main.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'acme-sec' },
    files: { 'main.js': 'export default function() {}', 'contract.js': '' },
  }
  assert.throws(
    () => pluginRelease(partner, commit, Buffer.from(JSON.stringify({
      ...baseThirdPartyServer,
      apiTokenDelegations: [{ targetComponentId: 'project-management-server', actions: ['project.read'] }],
    }))),
    /unauthorized/,
  )
  assert.throws(
    () => pluginRelease(partner, commit, Buffer.from(JSON.stringify({
      ...baseThirdPartyServer,
      apiTokenScopes: [{
        id: 'acme:read', label: 'Acme', description: 'Acme read', actions: ['acme.read'],
        delegated: [{ targetComponentId: 'project-management-server', actions: ['project.read'], requireProjectIdMatch: false }],
      }],
    }))),
    /unauthorized/,
  )
  assert.throws(
    () => pluginRelease(partner, commit, Buffer.from(JSON.stringify({
      ...baseThirdPartyServer,
      extensions: { consumes: [{ point: 'connection.connector', version: 1 }] },
    }))),
    /unauthorized/,
  )

  const distinctMainPartner = await createPluginFeeds(
    [{ ...partner, registry, publicKeyFile: pubB, tokenFile }],
    join(root, 'distinct-main-partner'),
    { purpose: 'main', registry: 'https://official-product.example/npm/' },
  )
  assert.ok(distinctMainPartner)
})

caseTest('canonicalCatalogSelectionKey normalizes release order and duplicates for projection cache reuse', {
  category: 'unit', reason: 'Multi-device rollout admissions collect installed component refs in arbitrary order with duplicates; canonical keys prevent redundant catalog projections.',
}, async () => {
  const first = canonicalCatalogSelectionKey({
    includeCurrent: false,
    releases: [
      { componentId: 'team-groups', version: '2.0.37' },
      { componentId: 'account-access', version: '1.4.34' },
      { componentId: 'team-groups', version: '2.0.37' },
    ],
  })
  const second = canonicalCatalogSelectionKey({
    includeCurrent: false,
    releases: [
      { componentId: 'account-access', version: '1.4.34' },
      { componentId: 'team-groups', version: '2.0.37' },
    ],
  })
  const distinct = canonicalCatalogSelectionKey({
    includeCurrent: false,
    releases: [
      { componentId: 'account-access', version: '1.4.35' },
      { componentId: 'team-groups', version: '2.0.37' },
    ],
  })
  assert.equal(first, second)
  assert.notEqual(first, distinct)
})

caseTest('mirrored signedRegistry verifies upstream MAIN signatures on intranet dev and prod registries without weakening checks', {
  category: 'harness',
  reason: 'Verifies offline/intranet mirrored feeds signed for an upstream MAIN registry pass Ed25519 verification in dev and prod while rejecting mismatched origins and prereleases.',
}, async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createPluginFeed } = await import('../../../release/src/plugin-feed.js')
  const { pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../release/src/private-plugins.js')
  const root = await mkdtemp(join(tmpdir(), 'mirrored-feed-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    for (const cleanup of [...cleanups].reverse()) await cleanup()
  })
  const publisher = generateKeyPairSync('ed25519')
  const promoter = generateKeyPairSync('ed25519')
  const signed = (payload: string, pair: typeof publisher) => ({ payload, signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') })
  const upstreamSignedOrigin = 'https://upstream-registry.example/npm-v2/'
  const owner = { repository: 'fixture/plugins', scope: 'teams-private-mirror', prefix: 'mirror-' }
  const name = pluginPackageName(owner)
  const promotionName = '@' + owner.scope + '/promotions'
  const versions: Record<string, unknown> = {}
  const approvals: Record<string, unknown> = {}
  const archives = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Basic reader-b64') return res.writeHead(401).end()
    const path = decodeURIComponent(req.url!.slice(1))
    if (path === name) return res.end(JSON.stringify({ name, versions }))
    if (path === promotionName) return res.end(JSON.stringify({ name: promotionName, versions: approvals }))
    return res.end(archives.get(path))
  })
  const mirrorRegistry = await listen(server)
  cleanups.push(() => close(server))
  const pubKeyFile = join(root, 'pub.pem')
  const promoKeyFile = join(root, 'promo.pem')
  const tokFile = join(root, 'tok')
  await writeFile(pubKeyFile, publisher.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(promoKeyFile, promoter.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(tokFile, 'reader-b64')
  const componentId = 'mirror-client'
  const commit = 'c'.repeat(40)
  const publish = async (value: string, signedOrigin: string) => {
    const bytes = Buffer.from(JSON.stringify({
      manifest: { id: componentId, version: value, hostApi: '4', sourceKind: 'teams', business: 'main.js', contract: 'main.js', pluginScope: { layer: 'business', id: 'mirror-notes' } },
      files: { 'main.js': 'export default 1' },
    }))
    const release = pluginRelease(owner, commit, bytes)
    const pkgVer = pluginPackageVersion(componentId, value)
    const payload = pluginPayload(owner, commit, release, signedOrigin)
    const pkg = { name, version: pkgVer, teamsPlugin: signed(payload, publisher), files: ['artifact.json'] }
    await writeFile(join(root, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(root, 'artifact.json'), bytes)
    const packed = await run('npm', ['pack', '--offline', '--ignore-scripts', '--silent'], { cwd: root })
    archives.set(pkgVer, await readFile(join(root, packed.stdout.trim())))
    versions[pkgVer] = { ...pkg, dist: { tarball: mirrorRegistry + pkgVer } }
    return { release, pkgVer, payload }
  }
  const stable = await publish('1.0.0', upstreamSignedOrigin)
  const base = { schemaVersion: 2 as const, revision: '1'.repeat(64), releases: {}, features: {}, combinations: {}, bootstrap: {}, platform: {} }
  const confirmation = {
    id: 'e'.repeat(64),
    main: { runId: 7, attempt: 1, selectionId: '1'.repeat(64), deploymentId: '2'.repeat(64) },
    confirmedBy: '7',
    confirmedAt: '2026-12-29T00:00:00Z',
    versions: {},
  }
  const production = { ...base, productionConfirmation: confirmation }
  const mirroredFeedConfig = {
    ...owner,
    registry: mirrorRegistry,
    signedRegistry: upstreamSignedOrigin,
    publicKeyFile: pubKeyFile,
    promotionPublicKeyFile: promoKeyFile,
    tokenFile: tokFile,
    authScheme: 'Basic' as const,
  }
  const devFeed = await createPluginFeed(mirroredFeedConfig, join(root, 'dev-cache'), { purpose: 'dev', registry: 'http://intranet-plain:18089/' })
  const devMerged = await devFeed.merge(base)
  assert.deepEqual(Object.keys(devMerged.releases[componentId] ?? {}), ['1.0.0'])

  const wrongOriginFeed = await createPluginFeed(
    { ...mirroredFeedConfig, signedRegistry: 'https://other-upstream.example/npm-v2/' },
    join(root, 'wrong-cache'),
    { purpose: 'dev' },
  )
  await assert.rejects(wrongOriginFeed.merge(base), /identity mismatch/)

  await assert.rejects(
    createPluginFeed({ ...mirroredFeedConfig, signedRegistry: 'http://plain-remote.example/npm-v2/' }, join(root, 'plain-cache'), { purpose: 'dev' }),
    /HTTPS/,
  )

  const claim = {
    schemaVersion: 1,
    channel: 'prod',
    publication: stable.payload,
    deploymentId: 'a'.repeat(64),
    planId: 'b'.repeat(64),
    confirmedBy: '7',
    runId: '8',
    confirmedAt: confirmation.confirmedAt,
    evidence: 'https://example.org/report',
  }
  approvals[stable.pkgVer] = { name: promotionName, version: stable.pkgVer, teamsPromotion: signed(JSON.stringify(claim), promoter) }
  const prodFeed = await createPluginFeed(mirroredFeedConfig, join(root, 'prod-cache'), {
    purpose: 'prod',
    registry: 'http://intranet-plain:18089/',
    productionArchive: 'https://intranet.example/' + confirmation.id + '/confirmation.json',
  })
  const prodMerged = await prodFeed.merge(production)
  assert.deepEqual(Object.keys(prodMerged.releases[componentId] ?? {}), ['1.0.0'])

  const pre = await publish('1.0.1-test.1', upstreamSignedOrigin)
  await assert.rejects(devFeed.merge(base), /stable version/)
  delete versions[pre.pkgVer]
})
