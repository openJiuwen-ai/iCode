// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { shareInFlightCatalog, shareInFlightCatalogRequests } from '../../../../../engineering/release/src/release-catalog.js'
import { readCatalogSelection } from '../../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { npmRegistryFixture } from '../../../../../engineering/tests/support/release/npm-registry.js'
import { commitNpmReleaseCatalog, createVerifiedNpmCatalogReader, fetchNpmReleaseCatalog, eligibleCatalogReleases } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { publishNpmArtifact, fetchNpmArtifact } from '../../../../../engineering/release/src/npm-artifacts.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { StoredDeploymentPreview, StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { NodeRegistration, HeartbeatResponse } from '../../../../devices/contracts/device.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { loadDeploymentState } from '../../../../../console/src/persistence.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { businessRuntimeIdentity } from '../../../../../engineering/tests/support/release/business-runtime-identity.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import type { ClientBootstrapPlan } from '../../../../../framework/client/installation/contracts/install-plan.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'

import { createServer } from 'node:http'
import { productionConfirmationId, productionPackageUrl } from '../../../../../engineering/release/src/production-archive.js'
import type { ProductionConfirmation } from '../../../../../engineering/release/contracts/production-confirmation.js'

const emptyCatalog = (): ReleaseCatalogSnapshot => ({ schemaVersion: 2, revision: 'a'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })

flowTest('public installation and reinstall verify archived running services after independent publication', { category: 'business' }, async flow => {
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    const catalog = emptyCatalog()
    const publish = async (componentId: string, version: string, dependencies: ReleaseManifest['dependencies'] = []) => {
      const source = join(registry.root, componentId, version), bytes = Buffer.from(JSON.stringify({ componentId, version }))
      await mkdir(source, { recursive: true })
      const release: ReleaseManifest = { componentId, version, dependencies, artifact: 'artifact.json', sha256: sha256(bytes), size: bytes.length,
        type: componentId.startsWith('client-') ? 'platform' : 'feature', publisher: 'icode-teams-official',
        hostApi: componentId.startsWith('client-') ? 'component-v1' : componentId.startsWith('shared-') ? 'server-v3' : '5',
        source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-10-22T00:00:00Z',
        ...(componentId === 'hook-management' ? { clientInstall: { default: true, platforms: ['linux-x64'], capabilities: ['account'] } } : {}) }
      await writeFile(join(source, release.artifact), bytes)
      const description = releaseSnapshotBytes(release)
      await writeFile(join(source, 'release.json'), description)
      release.npmArtifact = await publishNpmArtifact(registry.config, { source, metadata: { kind: 'component', componentId, version,
        hostApi: release.hostApi, dependencies: dependencies ?? [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
      ;(catalog.releases[componentId] ??= {})[version] = release
      return release
    }
    for (const id of clientPlatformIds) await publish(id, '1.0.0')
    const old = await publish('hook-management', '1.0.0', [{ componentId: 'shared-account', host: 'service', range: '>=1.0.0 <2.0.0-0' }])
    await publish('hook-management', '2.0.0', [{ componentId: 'shared-account', host: 'service', range: '>=2.0.0 <3.0.0-0' }])
    const running = await publish('shared-account', '2.0.0')
    await publish('shared-account', '2.1.0')
    const files: Record<string, unknown> = {}
    for (const filename of ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt']) {
      const source = join(registry.root, 'bootstrap', filename), bytes = Buffer.from(filename)
      await mkdir(source, { recursive: true }); await writeFile(join(source, filename), bytes)
      const npmArtifact = await publishNpmArtifact(registry.config, { source: join(source, filename),
        metadata: { kind: 'installation', componentId: `bootstrap-${filename.toLowerCase().replaceAll('.', '-')}`, version: '1.0.0', platform: 'linux-x64', filename } })
      files[filename] = { size: bytes.length, sha256: sha256(bytes), npmArtifact }
    }
    catalog.bootstrap['1.0.0'] = { schemaVersion: 1, version: '1.0.0', maturity: 'stable', nodeVersion: '24.14.1',
      bom: { bootstrap: { hostApis: ['5'], requiredCapabilities: ['account'], requiredRuntimes: [] } }, platforms: { 'linux-x64': { files } } }
    let publication = await commitNpmReleaseCatalog(registry.config, { catalog })
    const services: ComponentState[] = [{ id: running.componentId, type: 'feature', version: running.version, dependencies: running.dependencies, health: 'healthy',
      installation: { version: running.version, digest: running.sha256, artifactSha256: running.sha256, enabled: true } },
    { id: 'unrelated-local-service', type: 'feature', version: '9.0.0', health: 'healthy',
      installation: { version: '9.0.0', digest: 'f'.repeat(64), artifactSha256: 'f'.repeat(64), enabled: true } }]
    const runtime = businessRuntimeIdentity('1.0.0', 'a'.repeat(64))
    let advanceOnRead = false
    runtime.components = async () => {
      if (advanceOnRead) {
        advanceOnRead = false
        const changed = structuredClone(publication.catalog)
        changed.bootstrap['1.0.1'] = { ...changed.bootstrap['1.0.0'] as object, version: '1.0.1' }
        publication = await commitNpmReleaseCatalog(registry.config, { previous: publication, catalog: changed })
      }
      return services.map(item => ({ ...item, featureId: 'shared-account' }))
    }
    control = await createTeamsServer({ dataFile: join(registry.root, 'control.json'), businessRuntime: runtime,
      environmentPlugins: { defaults: ['hook-management'], disabled: [], config: {} }, deploymentEnvironment: 'test',
      artifactArchiveDir: join(registry.root, 'archive'), artifactArchiveOrigin: 'http://127.0.0.1:18089', artifactArchiveSigningKey: 'a'.repeat(43),
      npmRegistry: { registry: registry.config.registry, cache: join(registry.root, 'control-cache'), noProxy: '127.0.0.1' } })
    const http = controlFlow(flow, () => control!)
    const path = '/api/bootstrap/install-plan.json?platform=linux-x64'
    await flow.precondition('ordinary discovery omits the healthy running service version', async (assert: Assertions) => {
      const current = await fetchNpmReleaseCatalog(registry.config)
      assert.deepEqual(Object.keys(current!.catalog.releases['shared-account']), ['2.1.0'])
    })
    const verify = async (assert: Assertions, response: Response) => {
      const plan = await response.json() as ClientBootstrapPlan
      assert.equal(plan.catalogRevision, publication.catalog.revision)
      assert.equal(plan.artifacts.find(item => item.componentId === old.componentId)?.version, '2.0.0')
      assert.equal(plan.artifacts.some(item => item.componentId === running.componentId), false)
      return plan
    }
    await http.request(path, {}, { status: 200, event: 'control.bootstrap.plan', attributes: { platform: 'linux-x64', environment: 'test' } }, verify)
    const baseline = { components: [{ componentId: old.componentId, version: old.version, enabled: true, dependencies: old.dependencies! }], inventorySha256: 'b'.repeat(64) }
    const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await http.request(path, post(baseline), { status: 200 }, async (assert: Assertions, response) => {
      assert.equal((await verify(assert, response)).reinstallBaseline, baseline.inventorySha256)
    })
    advanceOnRead = true
    await http.request(path, {}, { status: 409 }, async (assert: Assertions, response) => {
      assert.match(await response.text(), /installation catalog changed/)
    })
    await http.request(path, {}, { status: 200 }, verify)
    const rejected = async (assert: Assertions, response: Response) => { assert.match(await response.text(), /Shared service is not ready: shared-account/) }
    await http.request(path, post({ ...baseline, components: [...baseline.components,
      { componentId: 'local-account-consumer', version: '1.0.0', enabled: true, dependencies: old.dependencies! }] }), { status: 503 }, rejected)
    services[0]!.health = 'critical'
    await http.request(path, {}, { status: 503 }, rejected)
    services[0]!.health = 'healthy'; services[0]!.installation!.artifactSha256 = 'f'.repeat(64)
    await http.request(path, {}, { status: 503 }, rejected)
    services[0]!.installation!.artifactSha256 = running.sha256
    services[0]!.installation!.enabled = false
    await http.request(path, {}, { status: 503 }, rejected)
    services[0]!.installation!.enabled = true
    const withdrawn = structuredClone(publication.catalog)
    withdrawn.withdrawn = [{ componentId: running.componentId, version: running.version, channel: 'test', reason: 'running service recalled', at: new Date().toISOString() }]
    publication = await commitNpmReleaseCatalog(registry.config, { previous: publication, catalog: withdrawn })
    await http.request(path, {}, { status: 503 }, rejected)
    await http.request(path + '&transport=1', {}, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json() as ClientBootstrapPlan
      assert.equal(plan.bootstrapOnly, true); assert.deepEqual(plan.artifacts, [])
    })
  } finally { await control?.close(); await registry.close() }
})

caseTest('catalog projection bounds fact prefetch while retaining ordered validation', {
  category: 'unit', reason: 'The fact window keeps the archive reader supplied without starting the whole projection; concurrent failures cannot hide an earlier missing required fact.',
}, async () => {
  const current = Array.from({ length: 40 }, (_, index) => ['platform', `1.0.${index}`])
  const waiting: Array<() => void> = []
  let active = 0, maximum = 0
  const reading = readCatalogSelection('a'.repeat(64), (path: string[]) => new Promise(resolve => {
    active++; maximum = Math.max(maximum, active)
    waiting.push(() => { active--; resolve({ version: path[1] }) })
  }), current)
  await new Promise(resolve => setImmediate(resolve))
  checkpoint.equal(waiting.length, 32)
  waiting.splice(0, 1).forEach(complete => complete())
  await new Promise(resolve => setImmediate(resolve))
  checkpoint.equal(waiting.length, 32)
  waiting.splice(0).forEach(complete => complete())
  await new Promise(resolve => setImmediate(resolve))
  checkpoint.equal(waiting.length, 7)
  waiting.splice(0).forEach(complete => complete())
  const catalog = await reading
  checkpoint.equal(maximum, 32)
  checkpoint.equal(Object.keys(catalog.platform).length, current.length)

  await checkpoint.rejects(readCatalogSelection('a'.repeat(64), (path: string[]) => path[1] === 'missing'
    ? Promise.resolve(undefined) : Promise.reject(new Error('later registry failure')),
  [['platform', 'missing'], ['platform', 'later']]), /required catalog fact is missing/)
  await checkpoint.rejects(readCatalogSelection('a'.repeat(64), () => Promise.reject(new Error('registry unavailable')),
    [['platform', 'current']]), /registry unavailable/)
})

caseTest('Concurrent catalog readers share one in-flight archive fetch and stay fresh afterwards', {
  category: 'unit', reason: 'Isolated verification that the Control catalog loader merges concurrent fetches without caching stale snapshots.',
}, async () => {
  let fetches = 0
  const loader = shareInFlightCatalog(() => new Promise<ReleaseCatalogSnapshot>(resolve => {
    fetches++
    setTimeout(() => resolve(emptyCatalog()), 50)
  }))
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => loader()))
  checkpoint.ok(concurrent.every(snapshot => snapshot.revision === 'a'.repeat(64)))
  checkpoint.equal(fetches, 1)
  const fresh = await loader()
  checkpoint.equal(fresh.revision, 'a'.repeat(64))
  checkpoint.equal(fetches, 2)
})

caseTest('A failed shared catalog fetch clears the in-flight slot for the next reader', {
  category: 'unit', reason: 'Isolated verification that archive fetch failures are surfaced to every caller and never cached.',
}, async () => {
  let fetches = 0
  const loader = shareInFlightCatalog(() => new Promise<ReleaseCatalogSnapshot>((_, reject) => {
    fetches++
    setTimeout(() => reject(new Error('archive unavailable')), 5)
  }))
  const first = Promise.all(Array.from({ length: 5 }, () => loader()))
  await checkpoint.rejects(first, /archive unavailable/)
  checkpoint.equal(fetches, 1)
  await checkpoint.rejects(loader(), /archive unavailable/)
  checkpoint.equal(fetches, 2)
})

caseTest('A committed catalog change separates later readers from pre-commit fetches', {
  category: 'unit', reason: 'Reproduces withdrawal followed by a read while an older catalog fetch is still in flight.',
}, async () => {
  const pending: Array<(value: ReleaseCatalogSnapshot) => void> = []
  const loader = shareInFlightCatalog(() => new Promise(resolve => pending.push(resolve)))
  const before = loader()
  loader.invalidate()
  const after = loader()
  checkpoint.notEqual(before, after)
  checkpoint.equal(pending.length, 2)
  pending[0]!(emptyCatalog())
  await before
  checkpoint.equal(loader(), after, 'an old completion must not clear the new shared fetch')
  const committed = { ...emptyCatalog(), revision: 'b'.repeat(64) }
  pending[1]!(committed)
  checkpoint.equal((await after).revision, committed.revision)
})

caseTest('Exact catalog projections share only matching requests and forget completed or failed work', {
  category: 'unit', reason: 'Historical candidate and artifact selectors must not reuse a different projection or a settled withdrawal snapshot.',
}, async () => {
  const pending: Array<{ request: string; resolve: (value: ReleaseCatalogSnapshot) => void; reject: (error: Error) => void }> = []
  const loader = shareInFlightCatalogRequests((request: string) => new Promise<ReleaseCatalogSnapshot>((resolve, reject) => pending.push({ request, resolve, reject })), request => request)
  const first = loader('candidate-a'), shared = loader('candidate-a'), other = loader('artifact-b')
  checkpoint.equal(first, shared)
  checkpoint.notEqual(first, other)
  checkpoint.deepEqual(pending.map(item => item.request), ['candidate-a', 'artifact-b'])
  pending[0]!.resolve(emptyCatalog())
  await first
  const fresh = loader('candidate-a')
  checkpoint.notEqual(first, fresh)
  const rejected = checkpoint.rejects(other, /archive unavailable/)
  pending[1]!.reject(new Error('archive unavailable'))
  await rejected
  const retry = loader('artifact-b')
  checkpoint.notEqual(other, retry)
  loader.invalidate()
  const committed = loader('candidate-a')
  checkpoint.notEqual(fresh, committed)
  pending[2]!.resolve(emptyCatalog())
  await fresh
  checkpoint.equal(loader('candidate-a'), committed, 'old completion cannot clear a newer request after invalidation')
  pending[3]!.resolve(emptyCatalog())
  pending[4]!.resolve({ ...emptyCatalog(), revision: 'b'.repeat(64) })
  await retry
  checkpoint.equal((await committed).revision, 'b'.repeat(64))
})


async function archivedTargetFixture(flow: Flow, local = false) {
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  const catalog: ReleaseCatalogSnapshot = { ...emptyCatalog(), revision: '0'.repeat(64) }
  const releases: ReleaseManifest[] = []
  for (const version of ['1.0.0-test.1', '2.0.0-test.1', '3.0.0-test.1']) {
    const source = join(registry.root, version), bytes = Buffer.from(JSON.stringify({ id: 'frozen-target', version }))
    await mkdir(source)
    const release: ReleaseManifest = { componentId: 'frozen-target', version, type: 'feature', hostApi: '4', publisher: 'icode-teams-official',
      artifact: 'artifact.json', sha256: sha256(bytes), size: bytes.length, source: { ref: 'test/frozen-target', commit: 'a'.repeat(40) }, builtAt: '2026-10-24T00:00:00.000Z' }
    await writeFile(join(source, release.artifact), bytes)
    const description = releaseSnapshotBytes(release)
    await writeFile(join(source, 'release.json'), description)
    release.npmArtifact = await publishNpmArtifact(registry.config, { source, metadata: { kind: 'component', componentId: release.componentId,
      version, hostApi: release.hostApi, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
    releases.push(release)
    ;(catalog.releases[release.componentId] ??= {})[version] = release
  }
  const archive = await createArtifactArchive(join(registry.root, 'archive'))
  let publication = await commitNpmReleaseCatalog(registry.config, { catalog })
  let localCatalog = structuredClone(publication.catalog)
  const options = { dataFile: join(registry.root, 'control.json'), baselineComponents: [], environmentPlugins: { defaults: [], disabled: [], config: {} },
    deploymentPrepareTimeoutMs: 0, offlineAfterMs: 300_000, ...archive.options,
    ...(local ? { localReleaseSource: { catalog: async () => structuredClone(localCatalog), artifact: async (digest: string) => {
        const release = releases.find(item => item.sha256 === digest)
        if (!release) throw new Error('fixture artifact is unavailable')
        return readFile(join(registry.root, release.version, release.artifact))
      } } }
      : { npmRegistry: { registry: registry.config.registry, cache: join(registry.root, 'control-cache'), noProxy: '127.0.0.1' } }) }
  let control = await createTeamsServer(options)
  const http = controlFlow(flow, () => control)
  const post = (body: unknown, credential = '') => ({ method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const session = await http.request('/api/admin/bootstrap', post({ username: 'owner', password: 'owner-password' }), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as Session; assert.ok(value.accessToken); return value
  })
  const node = await http.request('/api/nodes/register', post({ hostname: 'frozen-target-client', platform: 'linux' }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as NodeRegistration; assert.ok(value.credential); return value
  })
  const heartbeat = () => http.request('/api/node/heartbeat', post({ nodeId: node.nodeId, hostname: 'frozen-target-client', platform: 'linux', environmentPluginPolicy: true,
    components: [{ id: releases[0]!.componentId, version: releases[0]!.version, type: 'feature', health: 'healthy',
      installation: { version: releases[0]!.version, digest: releases[0]!.sha256, artifactSha256: releases[0]!.sha256, enabled: true } }] }, node.credential),
  { status: 200 }, async (assert: Assertions, response) => { const value = await response.json() as HeartbeatResponse; assert.deepEqual(value.desired, []); return value })
  await heartbeat()
  const preview = (target = releases[1]!) => http.request('/api/deployments/preview', post({ scope: 'client', nodeIds: [node.nodeId],
    targets: [{ componentId: target.componentId, version: target.version }] }, session.accessToken), { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => {
    const value = await response.json() as StoredDeploymentPreview
    assert.deepEqual(value.desiredTargets.find(host => host.nodeId === node.nodeId)?.targets, [{ componentId: target.componentId, version: target.version }])
    assert.deepEqual(value.blockingReasons ?? [], [])
    return value
  })
  const start = (value: StoredDeploymentPreview, status = 200, verify?: (assert: Assertions, response: Response) => Promise<void>) =>
    http.request(`/api/deployments/${value.id}/start`, post({ manual: true }, session.accessToken), { status, ...(status === 200 ? { event: 'control.deployment.started' } : {}) },
      async (assert: Assertions, response) => {
        if (verify) return verify(assert, response)
        const authorized = await response.json() as StoredDeploymentPreview
        assert.equal(authorized.id, value.id); assert.ok(authorized.authorizedAt); assert.equal(authorized.plan?.id, value.plan?.id)
      })
  const record = (value: StoredDeploymentPreview, verify: (assert: Assertions, result: { preview: StoredDeploymentPreview; execution: StoredDeploymentExecution | null }) => Promise<void> | void) =>
    http.request(`/api/deployments/${value.id}/record`, { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => verify(assert, await response.json()))
  return { registry, releases, catalog, preview, start, record, heartbeat, node, dataFile: options.dataFile, revision: publication.catalog.revision,
    listCurrent: (verify: (assert: Assertions, releases: ReleaseManifest[]) => void) => http.request('/api/releases',
      { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => verify(assert, await response.json())),
    async restart() { await control.close(); control = await createTeamsServer(options) },
    async withdraw(target: ReleaseManifest) {
      const next = structuredClone(publication.catalog)
      next.withdrawn = [{ componentId: target.componentId, version: target.version, channel: 'test', reason: 'actual test recall', at: new Date().toISOString() }]
      publication = await commitNpmReleaseCatalog(registry.config, { previous: publication, catalog: next })
    },
    changeLocal(target: ReleaseManifest) { localCatalog = { ...localCatalog, revision: 'e'.repeat(64), releases: { ...localCatalog.releases,
      [target.componentId]: { ...localCatalog.releases[target.componentId], [target.version]: { ...target, sha256: '0'.repeat(64) } } } } },
    async close() { await control.close(); await archive.close(); await registry.close() },
  }
}

flowTest('archived nonlatest deployment targets authorize from the current bounded catalog and survive refresh and restart', { category: 'business' }, async flow => {
  const test = await archivedTargetFixture(flow)
  try {
    const preview = await test.preview()
    await flow.precondition('the untouched preview is cold and ordinary discovery omits its historical target', async (assert: Assertions) => {
      const store = JSON.parse(await readFile(test.dataFile, 'utf8'))
      await loadDeploymentState(test.dataFile, store)
      assert.deepEqual(store.deploymentPreviews, [])
      assert.ok(store.deploymentArchives.some((entry: { id: string }) => entry.id === preview.id))
      const current = await fetchNpmReleaseCatalog(test.registry.config)
      assert.deepEqual(Object.keys(current!.catalog.releases['frozen-target']!), [test.releases[2]!.version])
      assert.equal(preview.plan?.catalogRevision, test.revision)
    })
    await test.listCurrent((assert, releases) => assert.deepEqual(releases.map(item => item.version), [test.releases[2]!.version]))
    await test.restart()
    await test.start(preview)
    await test.heartbeat()
    await test.restart()
    await test.heartbeat()
    await test.record(preview, async (assert: Assertions, value) => {
      assert.equal(value.execution?.plan.id, preview.plan!.id)
      assert.equal(value.execution?.plan.catalogRevision, preview.catalogRevision)
      assert.equal(value.execution?.withdrawnAt, undefined)
      const target = value.execution!.plan.hosts.find(host => host.nodeId === test.node.nodeId)!.components.find(item => item.change)!.release
      assert.equal(target.version, test.releases[1]!.version); assert.equal(target.sha256, test.releases[1]!.sha256)
      assert.ok(value.execution!.hosts.every(host => !['revoked', 'failed'].includes(host.phase)))
    })
  } finally { await test.close() }
})

flowTest('current withdrawal rejects an archived historical deployment without authorizing or replacing its request', { category: 'business' }, async flow => {
  const test = await archivedTargetFixture(flow)
  try {
    const current = createVerifiedNpmCatalogReader(test.registry.config)
    const first = await current()
    const originalSelection = { includeCurrent: false, releases: [{ componentId: test.releases[1]!.componentId, version: test.releases[1]!.version }] }
    const original = await current(originalSelection)
    await flow.precondition('a verified current head is reused until a new publication commits', async (assert: Assertions) => {
      assert.equal(await current(), first)
      assert.equal(await current(originalSelection), original)
      assert.equal(first!.catalog.withdrawn?.length ?? 0, 0)
    })
    const preview = await test.preview()
    await test.withdraw(test.releases[1]!)
    await flow.precondition('a new head makes its withdrawal visible without restart', async (assert: Assertions) => {
      const changed = await current()
      assert.notEqual(changed, first)
      assert.notEqual(changed!.catalog.revision, first!.catalog.revision)
      const historical = await current(originalSelection)
      assert.notEqual(historical, original)
      assert.equal(historical!.catalog.withdrawn?.[0]?.version, test.releases[1]!.version)
    })
    await test.start(preview, 409, async (assert: Assertions, response) => { assert.match(await response.text(), /withdrawn or changed/) })
    await test.record(preview, (assert: Assertions, value) => {
      assert.equal(value.preview.id, preview.id); assert.equal(value.preview.authorizedAt, undefined); assert.equal(value.execution, null)
      assert.deepEqual(value.preview.plan, preview.plan)
    })
  } finally { await test.close() }
})

flowTest('changed current release bytes reject the original archived deployment even when its version remains available', { category: 'business' }, async flow => {
  const test = await archivedTargetFixture(flow, true)
  try {
    const preview = await test.preview()
    test.changeLocal(test.releases[1]!)
    await test.start(preview, 409, async (assert: Assertions, response) => { assert.match(await response.text(), /withdrawn or changed/) })
    await test.record(preview, (assert: Assertions, value) => {
      assert.equal(value.preview.authorizedAt, undefined); assert.equal(value.execution, null)
      assert.deepEqual(value.preview.plan, preview.plan)
    })
  } finally { await test.close() }
})

flowTest('a mismatched current catalog revision cannot authorize an archived historical deployment', { category: 'business' }, async flow => {
  const test = await archivedTargetFixture(flow)
  const pointer = join(test.registry.root, 'storage/.teams-publication/head.json')
  const original = await readFile(pointer)
  try {
    const current = createVerifiedNpmCatalogReader(test.registry.config)
    await current()
    const preview = await test.preview()
    const corrupt = JSON.parse(original.toString('utf8'))
    corrupt.reference.version = `0.0.0-c${'0'.repeat(64)}`
    await writeFile(pointer, JSON.stringify(corrupt))
    await flow.precondition('the current pointer claims a revision different from its immutable commit', async assert => {
      await assert.rejects(fetchNpmReleaseCatalog(test.registry.config), /catalog|publication|pointer/i)
      await assert.rejects(current(), /catalog|publication|pointer/i, 'a cached valid head cannot hide a changed invalid pointer')
    })
    await test.start(preview, 500, async (assert: Assertions, response) => { assert.deepEqual(await response.json(), { error: 'internal server error' }) })
    await writeFile(pointer, original)
    await test.record(preview, (assert: Assertions, value) => {
      assert.equal(value.preview.authorizedAt, undefined); assert.equal(value.execution, null)
      assert.deepEqual(value.preview.plan, preview.plan)
    })
  } finally { await writeFile(pointer, original); await test.close() }
})

caseTest('confirmed production catalog preserves original bytes, rejects mirror failures and observes source withdrawals', {
  category: 'harness', reason: 'An isolated reader/transport harness uses real local npm publication and HTTP archive servers with cold caches; production may consume confirmed original tarballs only, without substituting the MAIN download endpoint.',
}, async () => {
  const test = await npmRegistryFixture({} as Flow, { githubOidc: true, authenticated: true })
  let mode: 'valid' | 'missing' | 'corrupt' | 'tampered' = 'valid', mirrorReads = 0, confirmationReads = 0
  let record: ProductionConfirmation, tarball: Buffer
  const mirror = createServer((request, response) => {
    if (request.url?.endsWith('/confirmation.json')) {
      confirmationReads++
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(mode === 'tampered' ? { ...record, confirmedBy: '9' } : record)); return
    }
    mirrorReads++
    if (request.headers.authorization) { response.writeHead(403); response.end('source credential was forwarded'); return }
    if (mode === 'missing') { response.writeHead(404); response.end(); return }
    response.end(mode === 'corrupt' ? Buffer.from('corrupt tarball') : tarball)
  })
  await new Promise<void>(accept => mirror.listen(0, '127.0.0.1', accept))
  try {
    const source = join(test.root, 'production-feature'); await mkdir(source)
    const bytes = Buffer.from('{"feature":"production-archive-proof"}')
    await writeFile(join(source, 'artifact.json'), bytes)
    const release: ReleaseManifest = { componentId: 'production-feature', version: '1.0.0', type: 'feature', hostApi: '4', publisher: 'icode-teams-official', artifact: 'artifact.json',
      size: bytes.length, sha256: sha256(bytes), dependencies: [], source: { ref: 'main', commit: 'a'.repeat(40) } }
    await writeFile(join(source, 'release.json'), releaseSnapshotBytes(release))
    release.npmArtifact = await publishNpmArtifact(test.config, { source, metadata: { kind: 'component', componentId: release.componentId, version: release.version,
      hostApi: release.hostApi, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(releaseSnapshotBytes(release)) } } })
    const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }; catalog.releases[release.componentId] = { [release.version]: release }
    catalog.bootstrap['1.0.0'] = { fixture: 'archive-reader-only', platforms: {} }
    const committed = await commitNpmReleaseCatalog(test.config, { catalog })
    const body: Omit<ProductionConfirmation, 'id'> = { schemaVersion: 1, main: { runId: 123, attempt: 1, selectionId: 'a'.repeat(64), deploymentId: 'b'.repeat(64) },
      confirmedBy: '990000001', confirmedAt: '2026-11-11T12:00:00Z', catalog: committed.catalog }
    record = { ...body, id: productionConfirmationId(body) }
    tarball = Buffer.from(await (await fetch(release.npmArtifact.tarball, { headers: { authorization: `Bearer ${test.config.token}` } })).arrayBuffer())
    const address = mirror.address() as { port: number }
    const productionArchive = `http://127.0.0.1:${address.port}/prod/releases/${record.id}/confirmation.json`
    const config = { ...test.config, productionArchive }
    const confirmed = await fetchNpmReleaseCatalog(config)
    checkpoint.equal(confirmed!.catalog.productionConfirmation!.id, record.id)
    checkpoint.deepEqual(eligibleCatalogReleases(confirmed!.catalog, 'prod'), [release])
    checkpoint.deepEqual(confirmed!.catalog.releases[release.componentId][release.version], release)
    const recordReads = (from: number) => test.records.slice(from).filter(item => item.kind === 'event' && item.name === 'artifact.npm.prepared'
      && String(item.attributes?.package).startsWith('@icode-teams/installation-catalog-record-')).map(item => String(item.attributes!.package))
    const commitReads = (from: number) => test.records.slice(from).filter(item => item.kind === 'event' && item.name === 'artifact.npm.prepared'
      && String(item.attributes?.package).startsWith('@icode-teams/installation-catalog-commit-')).map(item => String(item.attributes!.package))
    const reader = createVerifiedNpmCatalogReader(config)
    const confirmationsBeforeCold = confirmationReads
    let mark = test.records.length
    const [coldExplicit, coldDefault] = await Promise.all([reader({ includeCurrent: false, releases: [{ componentId: release.componentId, version: release.version }] }), reader()])
    checkpoint.equal(coldExplicit, coldDefault, 'confirmed prod reads covering the same fixed confirmation share a single projection')
    const coldReads = recordReads(mark), coldRecords = new Set(coldReads), coldCommits = commitReads(mark)
    checkpoint.equal(confirmationReads - confirmationsBeforeCold, 1, 'concurrent cold prod reads share one confirmation.json download')
    checkpoint.equal(coldCommits.length, 1, 'concurrent cold prod reads share one verified catalog commit extraction')
    checkpoint.ok(coldRecords.size > 0, 'cold production reads verify actual immutable catalog records')
    checkpoint.equal(coldReads.length, coldRecords.size, 'concurrent projections share each verified record load')
    const confirmationsBeforeWarm = confirmationReads
    mark = test.records.length
    const warmDefault = await reader()
    checkpoint.equal(warmDefault, coldDefault, 'warm prod read hits the cached projection for the same head and selection')
    checkpoint.deepEqual(warmDefault!.catalog.releases, confirmed!.catalog.releases)
    checkpoint.equal(await reader({ includeCurrent: false, releases: [{ componentId: release.componentId, version: release.version }] }), coldExplicit, 'warm prod read reuses cached projection per selection')
    checkpoint.equal(await reader({ includeCurrent: false, releases: [{ componentId: release.componentId, version: release.version }, { componentId: release.componentId, version: release.version }] }), coldExplicit, 'warm prod read deduplicates repeated release references into the same cached projection')
    checkpoint.equal(confirmationReads, confirmationsBeforeWarm, 'warm prod reads do not re-download the content-addressed confirmation.json')
    checkpoint.deepEqual(commitReads(mark), [], 'warm prod reads do not extract installation-catalog-commit-* again')
    checkpoint.deepEqual(recordReads(mark), [], 'warm prod reads do not extract installation-catalog-record-* again')
    const unrelated = structuredClone(committed.catalog)
    unrelated.bootstrap['1.0.1'] = { fixture: 'unrelated-publication', platforms: {} }
    const advanced = await commitNpmReleaseCatalog(test.config, { previous: committed, catalog: unrelated })
    mark = test.records.length
    const refreshed = await reader()
    checkpoint.notEqual(refreshed!.catalog.revision, confirmed!.catalog.revision, 'the current committed head is still rediscovered')
    checkpoint.equal(confirmationReads, confirmationsBeforeWarm, 'head advance reuses the verified content-addressed confirmation.json')
    checkpoint.deepEqual(recordReads(mark).filter(name => coldRecords.has(name)), [], 'a new head must reuse unchanged content-addressed records')
    checkpoint.match(productionPackageUrl(productionArchive, release.npmArtifact), new RegExp(`^http://127.0.0.1:${address.port}/prod/packages/[a-f0-9]{64}\\.tgz$`))
    const prepared = await fetchNpmArtifact({ ...config, cache: join(test.root, 'mirror-valid-cache') }, release.npmArtifact, join(test.root, 'prepared-valid'))
    checkpoint.deepEqual(await readFile(join(prepared.payload, release.artifact)), bytes)
    checkpoint.equal(mirrorReads, 1)
    mode = 'missing'
    await checkpoint.rejects(fetchNpmArtifact({ ...config, cache: join(test.root, 'mirror-missing-cache') }, release.npmArtifact, join(test.root, 'prepared-missing')), /404|Not Found/)
    mode = 'corrupt'
    await checkpoint.rejects(fetchNpmArtifact({ ...config, cache: join(test.root, 'mirror-corrupt-cache') }, release.npmArtifact, join(test.root, 'prepared-corrupt')))
    mode = 'tampered'
    await checkpoint.rejects(fetchNpmReleaseCatalog(config), /confirmation digest differs/)
    await checkpoint.rejects(createVerifiedNpmCatalogReader(config)(), /confirmation digest differs/, 'cold reader must reject a tampered confirmation.json')
    reader.invalidate()
    await checkpoint.rejects(reader(), /confirmation digest differs/, 'invalidated reader must re-verify confirmation.json and reject tampering')
    mode = 'valid'
    await reader()
    const withdrawn = structuredClone(advanced.catalog)
    withdrawn.withdrawn = [{ componentId: release.componentId, version: release.version, channel: 'prod', reason: 'production verification withdrawal', at: new Date().toISOString() }]
    await commitNpmReleaseCatalog(test.config, { previous: advanced, catalog: withdrawn })
    checkpoint.deepEqual(eligibleCatalogReleases((await fetchNpmReleaseCatalog(config))!.catalog, 'prod'), [])
    checkpoint.deepEqual(eligibleCatalogReleases((await reader())!.catalog, 'prod'), [], 'cached projection and confirmation must not hide a new source withdrawal')
    reader.invalidate()
    mark = test.records.length
    await reader()
    checkpoint.ok(commitReads(mark).length > 0, 'explicit invalidation discards the verified commit cache')
    checkpoint.ok(recordReads(mark).length > 0, 'explicit invalidation discards the verified record cache')
  } finally {
    mirror.closeAllConnections(); await new Promise<void>(accept => mirror.close(() => accept())); await test.close()
  }
})
