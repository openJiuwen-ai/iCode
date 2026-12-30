// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { npmRegistryFixture } from '../../../../../engineering/tests/support/release/npm-registry.js'
import { commitNpmReleaseCatalog, eligibleCatalogReleases } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { npmClientInstallCatalog } from '../../../../../engineering/release/src/npm-client-install-catalog.js'
import { productionConfirmationId } from '../../../../../engineering/release/src/production-archive.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { PluginFeed } from '../../../../../engineering/release/src/private-plugins.js'
import { promotedCatalog } from '../../../support/applications/deployment/promoted-catalog.js'
import { candidateCatalog, createInstallationCatalog } from '../../../../applications/deployment/src/candidate-admission.js'
import { after } from 'node:test'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { publishedOperation } from '../../../support/applications/deployment/published-operation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { caseTest, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { writeCommittedCatalogFixture } from '../../../../../engineering/tests/support/release/committed-catalog.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'

import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { bootstrapInstallPlan } from '../../../../applications/deployment/src/runtime/bootstrap-install-plan.js'
import { buildReleaseCatalog } from '../../../../../engineering/release/src/release-catalog.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { verifyClientInstallCatalog } from '../../../../../engineering/release/src/client-install-catalog.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { combinationId, releaseMetadataSha256 } from '../../../../../engineering/release/src/release-combination.js'
import { clientInstallPlatforms } from '../../../../../engineering/release/contracts/client-install.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReinstallComponent } from '../../../../../framework/client/installation/contracts/install-plan.js'
import { createProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { candidateClientInstallation, publicationCombinationIds } from '../../../../../engineering/tests/support/release/candidate-installation.js'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'

caseTest('a published product baseline pins runtime and installation materials despite newer independent archives', {
  category: 'unit', reason: 'Runs the real bootstrap planner against one captured catalog, proves runtime and transport remain bound, and rejects missing or altered frozen materials.',
}, async () => {
  const catalog = snapshot()
  const releases = Object.values(catalog.releases).flatMap(versions => Object.values(versions)) as import('../../../../../engineering/release/contracts/releases.js').ReleaseManifest[]
  for (const release of releases) release.npmArtifact = fixtureRelease(release.componentId, release.version).npmArtifact
  const installation = Object.values(catalog.combinations)[0]!
  const product = createProductRelease('client', '2.0.0', releases, '2026-11-16T00:00:00Z', {
    combination: installation, assemblyInputSha256: 'c'.repeat(64), source: installation.source,
  })
  catalog.combinations[product.id] = product
  const newer = { ...catalog.releases['client-ui']['1.0.0'] as import('../../../../../engineering/release/contracts/releases.js').ReleaseManifest, version: '2.0.0' }
  catalog.releases['client-ui']['2.0.0'] = newer
  catalog.bootstrap['3.0.0'] = { ...catalog.bootstrap['1.0.0'] as object, version: '3.0.0' }
  const plan = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
  checkpoint.equal(plan.productRelease!.id, product.id)
  checkpoint.equal(plan.artifacts.find(item => item.componentId === 'client-ui')!.version, '1.0.0')
  checkpoint.equal(plan.version, '1.0.0', 'bootstrap transport retains its own independent identity')
  checkpoint.equal(plan.productRelease!.product.materials!.find(member => member.componentId === 'bootstrap')!.version, '1.0.0')
  for (const componentId of ['bootstrap', 'platform'] as const) {
    const material = catalog[componentId]['1.0.0']
    delete catalog[componentId]['1.0.0']
    await checkpoint.rejects(bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins), /material is unavailable/)
    catalog[componentId]['1.0.0'] = { ...material as object, corrupted: true }
    await checkpoint.rejects(bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins), /material differs from its frozen identity/)
    catalog[componentId]['1.0.0'] = material
  }
})

caseTest('a TEST publication selects its exact product while ordinary installs retain stable precedence', {
  category: 'harness', reason: 'Checks receipt binding, bounded catalog reads, and real bootstrap and full plans without a registry or installed hosts.',
}, async () => {
  const catalog = snapshot()
  const releases = Object.values(catalog.releases).flatMap(versions => Object.values(versions)) as ReleaseManifest[]
  for (const release of releases) release.npmArtifact = fixtureRelease(release.componentId, release.version).npmArtifact
  const installation = Object.values(catalog.combinations)[0]!
  const product = (version: string) => createProductRelease('client', version, releases, installation.createdAt, {
    combination: installation, assemblyInputSha256: 'c'.repeat(64), source: installation.source,
  })
  const stable = product('2.0.0'), client = product('2.0.0-test.123')
  catalog.combinations = { [stable.id]: stable, [client.id]: client }
  const combination = { ...installation, version: '3.0.0-test.123', members: [...client.members, ...client.product.materials!] }
  const receipt = { requested: { channel: 'test' }, catalogRevision: catalog.revision, combination,
    installation: { status: 'published', installationCombinationId: combination.id, catalogRevision: catalog.revision, products: { client } } }
  const clientInstallation = candidateClientInstallation(receipt)!
  checkpoint.deepEqual(clientInstallation, { productReleaseId: client.id, bootstrapVersion: '1.0.0' })
  checkpoint.deepEqual(publicationCombinationIds({ combinationId: combination.id, clientInstallation }), [combination.id, client.id])
  checkpoint.equal(candidateClientInstallation({ ...receipt, requested: { channel: 'prod' } }), undefined)
  checkpoint.throws(() => candidateClientInstallation({ ...receipt, installation: undefined }), /installation receipt/)
  checkpoint.throws(() => candidateClientInstallation({ ...receipt, catalogRevision: 'b'.repeat(64) }), /installation receipt/)
  checkpoint.throws(() => candidateClientInstallation({ ...receipt, combination: { ...combination, members: combination.members.slice(1) } }), /frozen combination/)
  const ordinary = { policy: { purpose: 'dev' as const }, hasNpmRegistry: true, catalogVersion: `0.0.0-c${catalog.revision}`, remoteCatalog: async () => catalog }
  const latest = await createInstallationCatalog(ordinary)
  const plan = (source: ReleaseCatalogSnapshot, transport = false) =>
    bootstrapInstallPlan(source, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, transport)
  checkpoint.equal((await plan((await latest())!)).productRelease!.id, stable.id)
  const pinned = { ...ordinary, clientProductReleaseId: clientInstallation.productReleaseId }
  const exact = { ...catalog, combinations: { [client.id]: client } }
  const service = { includeCurrent: false, releases: [{ componentId: 'service', version: '1.0.0' }] }
  const read = await createInstallationCatalog({ ...pinned, remoteCatalog: async selection => {
    if (selection === service) return catalog
    checkpoint.deepEqual(selection, { includeCurrent: false, combinationIds: [client.id] })
    return exact
  } })
  for (const transport of [true, false]) {
    const result = await plan((await read())!, transport)
    checkpoint.equal(result.productRelease!.id, client.id)
    checkpoint.equal(result.version, clientInstallation.bootstrapVersion)
  }
  checkpoint.equal(await read(service), catalog)
  for (const policy of [{ purpose: 'main' }, { purpose: 'prod' }] as const) {
    await checkpoint.rejects(createInstallationCatalog({ ...pinned, policy }), /fixed TEST npm catalog/)
  }
  for (const bad of [{ hasNpmRegistry: false }, { catalogVersion: undefined }, { catalogVersion: 'latest' }, { clientProductReleaseId: 'invalid' }]) {
    await checkpoint.rejects(createInstallationCatalog({ ...pinned, ...bad }), /fixed TEST npm catalog/)
  }
  for (const invalid of [undefined, catalog, { ...exact, revision: 'b'.repeat(64) }, { ...exact, combinations: {} }]) {
    const invalidRead = await createInstallationCatalog({ ...pinned, remoteCatalog: async () => invalid })
    await checkpoint.rejects(invalidRead(), /differs from its fixed catalog/)
  }
  exact.withdrawn = [{ channel: 'test', componentId: 'bootstrap', version: '1.0.0' } as NonNullable<ReleaseCatalogSnapshot['withdrawn']>[number]]
  await checkpoint.rejects(read(), /withdrawn release/)
})

const plugins = { defaults: ['hook-management'], disabled: [], config: {} }
const planRecords: TelemetryRecord[] = []
const planTelemetry = setupTelemetry({ serviceName: 'install-plan', record: record => planRecords.push(record) })
after(() => planTelemetry.shutdown())

const bytes = Buffer.from('archived bytes')
const metadata = { size: bytes.length, sha256: sha256(bytes) }
function snapshot(): ReleaseCatalogSnapshot {
  const version = '1.0.0'
  const bom = { product: 'icode-teams-client', version, components: clientPlatformIds.map(componentId => ({ componentId, version })),
    bootstrap: { hostApis: ['5'], requiredCapabilities: ['account'], requiredRuntimes: [] } }
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'a'.repeat(64), platform: { [version]: bom }, features: {}, combinations: {},
    releases: Object.fromEntries([...clientPlatformIds, 'hook-management'].map(componentId => [componentId, { [version]: {
      componentId, version, type: componentId.startsWith('client-') ? 'platform' : 'feature', publisher: 'icode-teams-official', hostApi: componentId.startsWith('client-') ? 'component-v1' : '5', artifact: 'artifact.json', ...metadata,
      ...(componentId === 'hook-management' ? { clientInstall: { default: true, platforms: ['linux-x64', 'linux-arm64'], capabilities: ['account'] } } : {}),
    } }])),
    bootstrap: { [version]: { schemaVersion: 1, version, maturity: 'stable', bom, nodeVersion: '22.22.3', platforms: {
      'linux-x64': { files: { 'app.zip': metadata, 'runtime.tar.gz': metadata, 'SHA256SUMS.txt': metadata } },
      'linux-arm64': { files: { 'app.tar.gz': metadata, 'runtime.tar.gz': metadata, 'SHA256SUMS.txt': metadata } },
    } } },
    install: { artifacts: { [metadata.sha256]: { size: metadata.size } }, runtimes: [{ componentId: 'chrys-engine', version: '2.0.0', platform: 'linux-x64', fileName: 'chrys-offline.tar.gz', ...metadata }] },
  }
  const source = { ref: 'main', commit: 'a'.repeat(40) }, builtAt = '2026-09-10T00:00:00Z'
  for (const versions of Object.values(catalog.releases)) for (const raw of Object.values(versions)) Object.assign(raw as object, { source, builtAt })
  Object.assign(catalog.bootstrap[version] as object, { source, builtAt })
  const members = Object.entries(catalog.releases).map(([componentId, versions]) => {
    const release = versions[version] as { hostApi: string }
    return { componentId, version, sha256: metadata.sha256, metadataSha256: sha256(Buffer.from(JSON.stringify(release))), source, builtAt,
      hostApi: release.hostApi, dependencies: [] }
  })
  members.push({ componentId: 'platform', version, sha256: sha256(Buffer.from(JSON.stringify(bom))), metadataSha256: sha256(Buffer.from(JSON.stringify(bom))), source, builtAt, hostApi: 'package-v1', dependencies: [] })
  const bootstrap = catalog.bootstrap[version]
  members.push({ componentId: 'bootstrap', version, sha256: sha256(Buffer.from(JSON.stringify(bootstrap))), metadataSha256: sha256(Buffer.from(JSON.stringify(bootstrap))), source, builtAt, hostApi: 'package-v1', dependencies: [] })
  const content = { schemaVersion: 1 as const, channel: 'prod' as const, source, version, scope: 'client-full',
    operationKey: 'b'.repeat(64), projectDefault: true, createdAt: builtAt, members,
    runtimes: clientInstallPlatforms.map(platform => ({ componentId: 'chrys-engine' as const, platform, version: '2.0.0', fileName: 'chrys-offline.tar.gz', ...metadata })) }
  const combination = { ...content, id: combinationId(content) }
  catalog.combinations[combination.id] = combination
  return catalog
}

caseTest('Mac bootstrap and reinstall select the exact Node runtime and reject an absent architecture', {
  category: 'unit', reason: 'Exercises architecture-specific transport proofs, default plugins and reinstall selection in the real planner.',
}, async () => {
  const catalog = snapshot()
  const platforms = (catalog.bootstrap['1.0.0'] as { platforms: Record<string, unknown> }).platforms
  const plugin = catalog.releases['hook-management']['1.0.0'] as ReleaseManifest
  const macs = ['darwin-x64', 'darwin-arm64'] as const
  plugin.clientInstall!.platforms = [...macs]
  for (const platform of macs) {
    const node = { size: 100, sha256: sha256(Buffer.from(platform)) }
    catalog.install!.artifacts[node.sha256] = { size: node.size }
    platforms[platform] = { files: { 'app.zip': metadata, 'runtime.tar.gz': node, 'SHA256SUMS.txt': metadata } }
  }
  for (const platform of macs) {
    for (const baseline of [undefined, { components: [], inventorySha256: 'a'.repeat(64) }]) {
      const plan = await bootstrapInstallPlan(catalog, 'test', platform, 'https://archive.example', planTelemetry.observe, plugins, baseline)
      checkpoint.equal(plan.platform, platform)
      checkpoint.equal(plan.transport.app.fileName, 'app.zip')
      checkpoint.equal(plan.transport.node.sha256, sha256(Buffer.from(platform)))
      checkpoint.ok(plan.artifacts.some(item => item.componentId === plugin.componentId))
    }
  }
  delete platforms['darwin-x64']
  await checkpoint.rejects(bootstrapInstallPlan(catalog, 'test', 'darwin-x64', 'https://archive.example', planTelemetry.observe, plugins), /does not support darwin-x64/)
})

caseTest('complete bootstrap plan binds Node, app and plugins without installing Chrys', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const catalog = snapshot()
  const plan = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
  checkpoint.equal(plan.transport.node.version, '22.22.3')
  checkpoint.equal(plan.transport.app.sha256, metadata.sha256)
  checkpoint.deepEqual(plan.artifacts.map(item => item.componentId), [...clientPlatformIds, 'hook-management'].sort())
  checkpoint.ok(plan.artifacts.every(item => item.url === `https://archive.example/client-artifacts/sha256/${metadata.sha256}`))
  checkpoint.equal(JSON.parse(JSON.stringify(plan)).planId, plan.planId)
  catalog.install!.artifacts = {}
  await checkpoint.rejects(bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins))
  checkpoint.equal(plan.artifacts[0].sha256, metadata.sha256)
})

caseTest('bootstrap verifies the live shared dependency closure before offering a usable client installation', { category: 'harness', reason: 'Exercise the real bootstrap plan against captured publication metadata and measured service facts without mutating shared services.' }, async () => {
  const catalog = snapshot()
  const account = catalog.releases['hook-management']['1.0.0'] as import('../../../../../engineering/release/contracts/releases.js').ReleaseManifest
  account.dependencies = [{ componentId: 'shared-account', host: 'service', range: '>=1.0.0 <2.0.0-0' }]
  const services: ComponentState[] = ['shared-account', 'shared-storage'].map(id => ({ id, type: 'feature', version: '1.0.0', health: 'healthy',
    installation: { version: '1.0.0', digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true } }))
  for (const service of services) catalog.releases[service.id] = { '1.0.0': { ...account, componentId: service.id, hostApi: 'server-v3', clientInstall: undefined,
    dependencies: service.id === 'shared-account' ? [{ componentId: 'shared-storage', range: '>=1.0.0 <2.0.0-0' }] : [] } }
  services[0]!.dependencies = [{ componentId: 'shared-storage', range: '>=1.0.0 <2.0.0-0' }]
  const plan = (facts: ComponentState[]) => bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, false, facts)
  checkpoint.deepEqual((await plan(services)).artifacts.map(item => item.componentId), [...clientPlatformIds, 'hook-management'].sort())
  await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, false, services, async references => {
    checkpoint.deepEqual(references, services.map(item => ({ componentId: item.id, version: item.version })))
    return catalog
  })
  await checkpoint.rejects(bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, false, services,
    async () => { throw new Error('archived service catalog unavailable') }), /archived service catalog unavailable/)
  await checkpoint.rejects(plan([]), /Shared service is not ready: shared-account/)
  await checkpoint.rejects(plan(services.slice(0, 1)), /Shared service is not ready: shared-storage/)
  for (const facts of [services.map(item => ({ ...item, health: 'critical' as const })),
    services.map(item => ({ ...item, installation: { ...item.installation!, enabled: false } })),
    services.map(item => ({ ...item, installation: { ...item.installation!, artifactSha256: 'b'.repeat(64) } }))]) {
    await checkpoint.rejects(plan(facts), /Shared service is not ready/)
  }
  catalog.withdrawn = [{ channel: 'test', componentId: 'shared-storage', version: '1.0.0' } as NonNullable<ReleaseCatalogSnapshot['withdrawn']>[number]]
  await checkpoint.rejects(plan(services), /Shared service is not ready: shared-storage/)
  const transport = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, true)
  checkpoint.equal(transport.bootstrapOnly, true)
  checkpoint.equal(transport.artifacts.length, 0)
})

caseTest('reinstall checks replacement service dependencies and preserves unpublished consumer constraints', { category: 'harness', reason: 'Reproduces TEST rejecting an old client dependency after selecting its published replacement for a healthy new service major.' }, async () => {
  const catalog = snapshot()
  const previousDependencies = [{ componentId: 'shared-account', host: 'service' as const, range: '>=1.2.0-0 <2.0.0-0' }]
  const replacement = { ...(catalog.releases['hook-management']['1.0.0'] as import('../../../../../engineering/release/contracts/releases.js').ReleaseManifest),
    version: '2.0.0', dependencies: [{ componentId: 'shared-account', host: 'service' as const, range: '>=2.0.0-0 <3.0.0-0' }] }
  catalog.releases['hook-management'] = { [replacement.version]: replacement }
  catalog.releases['shared-account'] = { '2.0.0': { ...replacement, componentId: 'shared-account', hostApi: 'server-v3', clientInstall: undefined, dependencies: [] } }
  const services: ComponentState[] = [{ id: 'shared-account', type: 'feature', version: '2.0.0', health: 'healthy',
    installation: { version: '2.0.0', digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true } }]
  const installed: ReinstallComponent[] = [{ componentId: 'hook-management', version: '1.0.0', enabled: true, dependencies: previousDependencies }]
  const plan = (components: ReinstallComponent[]) => bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins,
    { components, inventorySha256: 'b'.repeat(64) }, false, services)
  checkpoint.equal((await plan(installed)).artifacts.find(item => item.componentId === 'hook-management')?.version, '2.0.0')
  await checkpoint.rejects(plan([...installed, { componentId: 'local-account-consumer', version: '1.0.0', enabled: true, dependencies: previousDependencies }]),
    /Shared service is not ready: shared-account@>=1\.2\.0-0 <2\.0\.0-0/)
})

caseTest('cover reinstall resolves a plugin dependency on a published Skill', {
  category: 'harness', reason: 'The upgrade lab legacy reinstall exposed that bootstrap filtered out Skill releases without client install policy before resolving dependencies.',
}, async () => {
  const catalog = snapshot()
  const version = '1.0.0'
  const skillId = 'skill-teams-collaboration'
  const plugin = catalog.releases['hook-management'][version] as ReleaseManifest
  const bootstrap = catalog.bootstrap[version] as { bom: { bootstrap: { hostApis: string[] } } }
  bootstrap.bom.bootstrap.hostApis.push('skill-v1')
  plugin.dependencies = [{ componentId: skillId, host: 'resource', range: '>=1.0.0-0 <2.0.0-0' }]
  const digest = 'd'.repeat(64)
  catalog.releases[skillId] = { [version]: {
    componentId: skillId, version, type: 'skill', hostApi: 'skill-v1', publisher: 'icode-teams-official',
    dependencies: [], artifact: 'artifact.json', sha256: digest, size: metadata.size,
  } }
  const reinstall = {
    components: [{ componentId: plugin.componentId, version, enabled: true, dependencies: [] }],
    inventorySha256: 'b'.repeat(64),
  }
  const plan = () => bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, reinstall)
  await checkpoint.rejects(plan(), /invalid install catalog object/)
  catalog.install!.artifacts[digest] = { size: metadata.size }
  checkpoint.equal((await plan()).artifacts.find(item => item.componentId === skillId)?.sha256, digest)
})

caseTest('confirmed production installation rejects a healthy archived service outside its exact confirmation', { category: 'harness', reason: 'Exact running-version metadata must not admit a different Service version into a confirmed production installation.' }, async () => {
  const catalog = snapshot()
  const account = catalog.releases['hook-management']['1.0.0'] as import('../../../../../engineering/release/contracts/releases.js').ReleaseManifest
  account.dependencies = [{ componentId: 'shared-account', host: 'service', range: '>=1.0.0 <2.0.0-0' }]
  const service = { ...account, componentId: 'shared-account', hostApi: 'server-v3', clientInstall: undefined, dependencies: [] }
  catalog.releases['shared-account'] = { '1.0.0': service, '1.1.0': { ...service, version: '1.1.0' } }
  catalog.productionConfirmation = { id: 'c'.repeat(64), main: { runId: 1, attempt: 1, selectionId: 'd'.repeat(64), deploymentId: 'e'.repeat(64) },
    confirmedBy: '990000001', confirmedAt: '2026-11-11T00:00:00Z', versions: { 'shared-account': '1.1.0' } }
  const services: ComponentState[] = [{ id: 'shared-account', type: 'feature', version: '1.0.0', health: 'healthy',
    installation: { version: '1.0.0', digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true } }]
  const plan = () => bootstrapInstallPlan(catalog, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, undefined, false, services)
  await checkpoint.rejects(plan(), /Shared service is not ready: shared-account/)
  services[0]!.version = '1.1.0'; services[0]!.installation!.version = '1.1.0'
  checkpoint.deepEqual((await plan()).release, { confirmationId: catalog.productionConfirmation.id })
})

caseTest('prod bootstrap refuses stable and prerelease history without a frozen promoted release', { category: 'unit', reason: 'Version maturity and publication snapshots cannot grant production admission.' }, async () => {
  const catalog = snapshot()
  await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
  await checkpoint.rejects(bootstrapInstallPlan(catalog, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins), /frozen promoted release/)
  const original = Object.values(catalog.combinations)[0]!
  const { id: _id, ...content } = original
  const changed = { ...content, channel: 'test' as const, version: '1.0.1-test.1' }
  catalog.combinations = { [combinationId(changed)]: { ...changed, id: combinationId(changed) } }
  await checkpoint.rejects(bootstrapInstallPlan(catalog, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins), /frozen promoted release/)
})

flowTest('Archive verification rejects missing, corrupted and wrong-sized public bytes', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-proof-'))
  const initialization = setupTelemetry({ serviceName: 'archive-publication' })
  const journalDirectory = join(root, 'logs/catalog-operations')
  const catalog = snapshot()
  const verify = () => verifyClientInstallCatalog(catalog, root, catalog.install!.runtimes, { journalDirectory })
  const check = async (terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'publication.install.verify', componentId: 'archive-publication', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'publication.install.verified', attributes: { artifacts: 1, runtimes: 1, catalogRevision: 'a'.repeat(64) } } : { event: 'operation.failed', attributes: { name: 'publication.install.verify' } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try { await body(assert) }
      finally { records = await publishedOperation(journalDirectory, { traceId: headers.traceparent.split('-')[1], name: 'publication.install.verify', componentId: 'archive-publication' }) }
    }))
  }
  try {
    await check('error', async (assert: Assertions) => { await assert.rejects(verify(), { code: 'ENOENT' }) })
    await writeFile(join(root, metadata.sha256), bytes)
    await check('ok', async (assert: Assertions) => { assert.deepEqual((await verify()).artifacts, catalog.install!.artifacts) })
    await writeFile(join(root, metadata.sha256), Buffer.alloc(bytes.length))
    await check('error', async (assert: Assertions) => { await assert.rejects(verify(), /sha256 mismatch/) })
    await writeFile(join(root, metadata.sha256), 'short')
    await check('error', async (assert: Assertions) => { await assert.rejects(verify(), /size mismatch/) })
  } finally { await initialization.shutdown(); await rm(root, { recursive: true, force: true }) }
})

flowTest('unregistered installer obtains one explicit catalog snapshot through Control and cannot inject its source', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-control-'))
  let calls = 0
  const received: Array<string | undefined> = []
  const control = await createTeamsServer({ environmentPlugins: plugins, dataFile: join(root, 'control.json'), artifactArchiveDir: join(root, 'archive'), artifactArchiveOrigin: 'http://127.0.0.1:18089',
    artifactArchiveSigningKey: 'a'.repeat(43), deploymentEnvironment: 'test', localReleaseSource: {
      catalog: async platform => { calls++; received.push(platform); return snapshot() },
      artifact: async () => { throw new Error('plan construction must not download an artifact') },
    } })
  const http = controlFlow(flow, () => control)
  try {
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64', {}, { status: 200, event: 'control.bootstrap.plan', attributes: {
      platform: 'linux-x64', environment: 'test', catalogRevision: 'a'.repeat(64), artifacts: clientPlatformIds.length + 1,
    } }, async (assert: Assertions, response) => {
      const plan = await response.json() as { artifacts: unknown[]; planId: string }
      assert.equal(plan.artifacts.length, clientPlatformIds.length + 1)
      assert.match(plan.planId, /^[a-f0-9]{64}$/)
      assert.equal(calls, 1)
      assert.deepEqual(received, ['linux-x64'])
    })
    await http.request('/api/bootstrap/install-plan.json?platform=linux-arm64', {}, { status: 200, event: 'control.bootstrap.plan', attributes: {
      platform: 'linux-arm64', environment: 'test', catalogRevision: 'a'.repeat(64), artifacts: clientPlatformIds.length + 1,
    } }, async (assert: Assertions, response) => {
      const plan = await response.json() as { platform: string; artifacts: unknown[]; planId: string }
      assert.equal(plan.platform, 'linux-arm64')
      assert.equal(plan.artifacts.length, clientPlatformIds.length + 1)
      assert.match(plan.planId, /^[a-f0-9]{64}$/)
      assert.equal(calls, 2)
      assert.deepEqual(received, ['linux-x64', 'linux-arm64'])
    })
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64&url=https://other.example', {}, { status: 400 }, async (assert: Assertions, invalid) => {
      assert.equal(invalid.status, 400); assert.equal(calls, 2)
    })
    await http.request('/api/releases', {}, { status: 401 }, async (assert: Assertions, denied) => {
      assert.equal(denied.status, 401); assert.equal(calls, 2, 'unregistered installers cannot access the private release catalog')
    })
  } finally { await control.close(); await rm(root, { recursive: true, force: true }) }
})

import { ChrysReleaseCatalog } from '../../../../../engineering/release/archive/chrys-release-catalog.js'
import { chrysPlatforms } from '../../../../../business/domain/agent-adapter-icode/src/shared/chrys-release-catalog.js'
import { clientInstallCatalog } from '../../../../../engineering/release/archive/client-install-catalog.js'

flowTest('Teams installation catalog excludes Chrys artifacts even when Chrys is archived', { category: 'business',  skip: process.platform === 'win32' && 'Archive service requires POSIX flock; Windows client plan selection is covered separately' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-chrys-'))
  const telemetry = setupTelemetry({ serviceName: 'chrys-archive' })
  try {
    const releases = join(root, 'releases'), publicDirectory = join(root, 'client-sha256'), chrysRoot = join(root, 'chrys')
    const fixture = snapshot()
    const engineBytes = Buffer.from('existing Chrys archive engine')
    const original = Object.values(fixture.combinations)[0]
    const { id: _id, ...locked } = original
    const runtimeFiles: Record<string, string> = { 'darwin-arm64': 'chrys-macos-aarch64.zip', 'darwin-x64': 'chrys-macos-x86_64.zip', 'linux-x64': 'chrys-linux-x86_64.zip', 'linux-arm64': 'chrys-linux-aarch64.zip', 'win32-x64': 'chrys-windows-x86_64.zip' }
    const updated = { ...locked, runtimes: locked.runtimes.map(runtime => ({ ...runtime, fileName: runtimeFiles[runtime.platform], size: engineBytes.length, sha256: sha256(engineBytes) })) }
    const combination = { ...updated, id: combinationId(updated) }
    fixture.combinations = { [combination.id]: combination }
    await mkdir(publicDirectory, { recursive: true })
    await writeFile(join(publicDirectory, metadata.sha256), bytes)
    for (const [id, versions] of Object.entries(fixture.releases)) for (const [version, manifest] of Object.entries(versions)) {
      const directory = join(releases, id, version)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    }
    const bootstrapDirectory = join(releases, 'bootstrap', '1.0.0')
    await mkdir(bootstrapDirectory, { recursive: true })
    await writeFile(join(bootstrapDirectory, 'manifest.json'), JSON.stringify(fixture.bootstrap['1.0.0']))
    await mkdir(join(releases, 'platform', '1.0.0'), { recursive: true })
    await writeFile(join(releases, 'platform', '1.0.0', 'bom.json'), JSON.stringify(fixture.platform['1.0.0']))
    for (const version of new Set(Object.values(fixture.releases).flatMap(versions => Object.keys(versions)))) await writeCommittedCatalogFixture(releases, version, [...Object.keys(fixture.releases).filter(id => fixture.releases[id][version]), ...(version === '1.0.0' ? ['platform', 'bootstrap'] : [])], version === '1.0.0' ? combination : undefined)
    const chrysDirectory = join(chrysRoot, '2.0.0')
    await mkdir(chrysDirectory, { recursive: true })
    const artifacts = chrysPlatforms.map(platform => ({ id: `2.0.0:${platform}`, platform, fileName: `chrys-${platform}.zip`, size: engineBytes.length, sha256: sha256(engineBytes) }))
    await writeFile(join(chrysDirectory, 'catalog.json'), JSON.stringify({ version: '2.0.0', publishedAt: '2026-09-10T00:00:00Z', artifacts }))
    for (const artifact of artifacts) await writeFile(join(chrysDirectory, artifact.fileName), engineBytes)
    const catalog = new ChrysReleaseCatalog({ observe: telemetry.observe, root: chrysRoot, tokenFile: join(root, 'unused-token'), retention: 2 })
    await writeFile(join(root, '.publish.lock'), '')
    await writeFile(join(root, 'service-token'), 'archive-secret')
    let records: TelemetryRecord[] = []
    const read = bindObservedOperation(flow, () => records, { name: 'publication.install.catalog', componentId: 'archive-publication', terminal: 'ok', checkpoints: {
      result: { event: 'publication.install.catalog_ready', attributes: { platform: 'linux-x64', runtimes: 0 } },
    } })
    const frozen = await read.checkpoint('result', (assert: Assertions) => read.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      const journalDirectory = join(root, 'logs/catalog-operations')
      try {
        const frozen = await clientInstallCatalog(releases, publicDirectory, 'linux-x64', { journalDirectory })
        assert.equal(frozen.install.runtimes.length, 0)
        return frozen
      } finally { records = await publishedOperation(journalDirectory, { traceId: headers.traceparent.split('-')[1], name: 'publication.install.catalog', componentId: 'archive-publication' }) }
    }))
    const generate = bindObservedOperation(flow, () => planRecords, { name: 'installation.plan.create', componentId: 'install-plan', terminal: 'ok', checkpoints: {
      result: { event: 'installation.plan.created', attributes: { platform: 'linux-x64', catalogRevision: frozen.revision } },
    } })
    await generate.checkpoint('result', (assert: Assertions) => generate.run(async () => {
      const plan = await bootstrapInstallPlan(frozen, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
      assert.equal(plan.artifacts.some(item => item.componentId === 'chrys-engine'), false)
    }))
    await writeFile(join(publicDirectory, sha256(engineBytes)), Buffer.alloc(engineBytes.length))
    let refreshedRecords: TelemetryRecord[] = []
    const refreshed = bindObservedOperation(flow, () => refreshedRecords, { name: 'publication.install.catalog', componentId: 'archive-publication', terminal: 'ok', checkpoints: {
      result: { event: 'publication.install.catalog_ready', attributes: { platform: 'linux-x64', runtimes: 0 } },
    } })
    await refreshed.checkpoint('result', (assert: Assertions) => refreshed.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      const journalDirectory = join(root, 'logs/catalog-operations')
      try { assert.equal((await clientInstallCatalog(releases, publicDirectory, 'linux-x64', { journalDirectory })).install?.runtimes.length, 0) }
      finally { refreshedRecords = await publishedOperation(journalDirectory, { traceId: headers.traceparent.split('-')[1], name: 'publication.install.catalog', componentId: 'archive-publication' }) }
    }))
  } finally {
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('a later committed component publication updates new installation plans while existing plans stay frozen', { category: 'business' }, async flow => {
  const catalog = snapshot()
  const generate = async (revision: string, verify: (assert: Assertions, value: Awaited<ReturnType<typeof bootstrapInstallPlan>>) => void) => {
    const operation = bindObservedOperation(flow, () => planRecords, { name: 'installation.plan.create', componentId: 'install-plan', terminal: 'ok', checkpoints: {
      result: { event: 'installation.plan.created', attributes: { environment: 'test', platform: 'linux-x64', catalogRevision: revision, artifacts: clientPlatformIds.length + 1 } },
    } })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const result = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
      verify(assert, result); return result
    }))
  }
  const first = await generate('a'.repeat(64), (assert: Assertions, value) => {
    assert.equal(value.catalogRevision, 'a'.repeat(64))
    assert.equal(value.artifacts.find(item => item.componentId === 'hook-management')!.version, '1.0.0')
  })
  const frozen = JSON.stringify(first)
  const nextBytes = Buffer.from('next plugin artifact'), nextDigest = sha256(nextBytes)
  catalog.revision = 'b'.repeat(64)
  catalog.install!.artifacts[nextDigest] = { size: nextBytes.length }
  catalog.releases['client-ui']['1.1.0-test.1'] = { ...(catalog.releases['client-ui']['1.0.0'] as object), version: '1.1.0-test.1', sha256: nextDigest, size: nextBytes.length }
  catalog.releases['hook-management']['2.0.0'] = { ...(catalog.releases['hook-management']['1.0.0'] as object), version: '2.0.0', sha256: nextDigest, size: nextBytes.length }
  await generate('b'.repeat(64), (assert: Assertions, second) => {
    assert.equal(JSON.stringify(first), frozen)
    assert.equal(first.catalogRevision, 'a'.repeat(64))
    assert.equal(second.catalogRevision, 'b'.repeat(64))
    assert.equal(first.artifacts.find(item => item.componentId === 'hook-management')!.version, '1.0.0')
    assert.equal(second.artifacts.find(item => item.componentId === 'hook-management')!.version, '2.0.0', 'a committed component release independently updates new plans')
    assert.equal(second.artifacts.find(item => item.componentId === 'client-ui')!.version, '1.1.0-test.1')
    assert.notEqual(first.planId, second.planId)
  })
  const previous = Object.values(catalog.combinations)[0]
  const { id: _id, ...content } = previous
  const updated = { ...content, projectDefault: false, version: '1.1.0', operationKey: 'c'.repeat(64), createdAt: '2026-09-11T00:00:00Z',
    members: content.members.map(member => member.componentId === 'hook-management' ? { ...member, version: '2.0.0', sha256: nextDigest } : member) }
  const combination = { ...updated, id: combinationId(updated) }
  catalog.combinations[combination.id] = combination
  catalog.revision = 'c'.repeat(64)
  await generate('c'.repeat(64), (assert: Assertions, third) => {
    assert.equal(third.version, '1.0.0')
    assert.equal(third.transport.app.sha256, metadata.sha256)
    assert.equal(third.artifacts.find(item => item.componentId === 'hook-management')!.sha256, nextDigest)
    assert.equal(JSON.stringify(first), frozen)
  })
})

flowTest('installation sees a newer independent UI only after its publication marker is committed', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-ui-publication-'))
  const releases = join(root, 'releases'), publicDirectory = join(root, 'client-sha256')
  const journalDirectory = join(root, 'logs/catalog-operations')
  const fixture = snapshot()
  try {
    await mkdir(publicDirectory, { recursive: true })
    await writeFile(join(publicDirectory, metadata.sha256), bytes)
    for (const [id, versions] of Object.entries(fixture.releases)) {
      await mkdir(join(releases, id, '1.0.0'), { recursive: true })
      await writeFile(join(releases, id, '1.0.0', 'manifest.json'), JSON.stringify(versions['1.0.0']))
    }
    for (const id of ['platform', 'bootstrap']) {
      await mkdir(join(releases, id, '1.0.0'), { recursive: true })
      await writeFile(join(releases, id, '1.0.0', id === 'platform' ? 'bom.json' : 'manifest.json'), JSON.stringify(id === 'platform' ? fixture.platform['1.0.0'] : fixture.bootstrap['1.0.0']))
    }
    const originalBatch = await writeCommittedCatalogFixture(releases, '1.0.0', [...Object.keys(fixture.releases), 'platform', 'bootstrap'], Object.values(fixture.combinations)[0])
    const read = async (expectedUi: string) => {
      let records: TelemetryRecord[] = []
      const operation = bindObservedOperation(flow, () => records, { name: 'publication.install.catalog', componentId: 'archive-publication', terminal: 'ok', checkpoints: {
        result: { event: 'publication.install.catalog_ready', attributes: { platform: 'linux-x64', runtimes: 0 } },
      } })
      return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
        const headers: Record<string, string> = {}; traceHeaders(headers)
        try {
          const captured = await clientInstallCatalog(releases, publicDirectory, 'linux-x64', { journalDirectory }, await buildReleaseCatalog(releases, { journalDirectory, metadataOnly: true }))
          assert.equal(Object.hasOwn(captured.releases['client-ui'], '1.1.0-test.1'), expectedUi === '1.1.0-test.1')
          return captured
        } finally { records = await publishedOperation(journalDirectory, { traceId: headers.traceparent.split('-')[1], name: 'publication.install.catalog', componentId: 'archive-publication' }) }
      }))
    }
    let frozenPlan: { plan: unknown; json: string } | undefined
    const generate = async (catalog: ReleaseCatalogSnapshot, environment: 'test' | 'prod', expectedUi: string) => {
      const operation = bindObservedOperation(flow, () => planRecords, { name: 'installation.plan.create', componentId: 'install-plan', terminal: 'ok', checkpoints: {
        result: { event: 'installation.plan.created', attributes: { environment, platform: 'linux-x64', catalogRevision: catalog.revision } },
      } })
      return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
        const plan = await bootstrapInstallPlan(catalog, environment, 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
        assert.equal(plan.artifacts.find(item => item.componentId === 'client-ui')!.version, expectedUi)
        if (frozenPlan) assert.equal(JSON.stringify(frozenPlan.plan), frozenPlan.json)
        return plan
      }))
    }
    const initial = await read('1.0.0')
    const first = await generate(initial, 'test', '1.0.0')
    frozenPlan = { plan: first, json: JSON.stringify(first) }
    const newVersion = '1.1.0-test.1'
    await mkdir(join(releases, 'client-ui', newVersion), { recursive: true })
    await writeFile(join(releases, 'client-ui', newVersion, 'manifest.json'), JSON.stringify({ ...(fixture.releases['client-ui']['1.0.0'] as object), version: newVersion }))
    await generate(await read('1.0.0'), 'test', '1.0.0')
    const { id: oldId, ...previous } = Object.values(fixture.combinations)[0]!
    const updated = { ...previous, channel: 'test' as const, version: newVersion, createdAt: '2026-09-12T00:00:00Z',
      members: previous.members.map(member => member.componentId === 'client-ui' ? { ...member, version: newVersion } : { ...member, publicationBatch: originalBatch }) }
    await writeCommittedCatalogFixture(releases, newVersion, ['client-ui'], { ...updated, id: combinationId(updated) })
    const committed = await read(newVersion)
    await generate(committed, 'test', newVersion)
    const rejected = bindObservedOperation(flow, () => planRecords, { name: 'installation.plan.create', componentId: 'install-plan', terminal: 'error', checkpoints: { rejected: { event: 'operation.failed', attributes: { name: 'installation.plan.create' } } } })
    await rejected.checkpoint('rejected', (assert: Assertions) => rejected.run(async () => {
      await assert.rejects(bootstrapInstallPlan(committed, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins), /frozen promoted release/)
    }))
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('public installation entry responds completely and missing packages have actionable diagnostics', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-public-install-'))
  let catalog = snapshot()
  const installerDir = join(root, 'installer')
  await mkdir(installerDir)
  const control = await createTeamsServer({ environmentPlugins: plugins, dataFile: join(root, 'control.json'), installerDir,
    artifactArchiveDir: join(root, 'archive'), artifactArchiveSigningKey: 'a'.repeat(43),
    artifactArchiveOrigin: 'http://127.0.0.1:18089', deploymentEnvironment: 'test', localReleaseSource: {
      catalog: async () => catalog, artifact: async () => { throw new Error('unexpected download') },
    } })
  const http = controlFlow(flow, () => control)
  try {
    await http.request('/install.sh', { signal: AbortSignal.timeout(5000) }, { status: 404 }, async (assert: Assertions, response) => {
      assert.match(await response.text(), /ENOENT/)
    })
    for (const name of ['install.sh', 'install.ps1']) {
      await writeFile(join(installerDir, name), `official ${name}`)
      await http.request(`/${name}`, {}, { status: 200 }, async (assert: Assertions, response) => {
        assert.equal(await response.text(), `official ${name}`)
      })
    }
    catalog.releases['hook-management']['1.0.0'] = { ...catalog.releases['hook-management']['1.0.0'] as object, dependencies: [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }] }
    catalog.releases['client-ui']['2.0.0'] = { ...catalog.releases['client-ui']['1.0.0'] as object, version: '2.0.0' }
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64&transport=1', {}, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json() as Awaited<ReturnType<typeof bootstrapInstallPlan>>
      assert.equal(plan.bootstrapOnly, true)
      assert.deepEqual(plan.artifacts, [])
      assert.equal(plan.transport.node.version, '22.22.3')
    })
    const baseline = { components: [{ componentId: 'hook-management', version: '1.0.0', enabled: true, dependencies: [] }], inventorySha256: 'c'.repeat(64) }
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baseline) }, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json() as Awaited<ReturnType<typeof bootstrapInstallPlan>>
      assert.equal(plan.reinstallBaseline, baseline.inventorySha256)
      assert.equal(plan.artifacts.find(item => item.componentId === 'client-ui')!.version, '1.0.0')
      assert.equal(plan.artifacts.find(item => item.componentId === 'hook-management')!.version, '1.0.0')
      const { planId, ...content } = plan
      assert.equal(planId, sha256(Buffer.from(JSON.stringify(content))))
    })
    for (const components of [[null], [{ ...baseline.components[0], enabled: 'true' }], [...baseline.components, ...baseline.components]]) {
      await http.request('/api/bootstrap/install-plan.json?platform=linux-x64', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...baseline, components }) }, { status: 400 }, async (assert: Assertions, response) => {
        assert.match(await response.text(), /invalid reinstall/)
      })
    }
    catalog.bootstrap = {}
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64', {}, { status: 503 }, async (assert: Assertions, response) => {
      assert.match(await response.text(), /publish client-full/)
    })
    catalog = snapshot()
    await http.request('/api/bootstrap/install-plan.json?platform=win32-x64', {}, { status: 503 }, async (assert: Assertions, response) => {
      assert.match(await response.text(), /does not support win32-x64/)
    })
    catalog.bootstrap['1.0.0'] = { ...catalog.bootstrap['1.0.0'] as object, platforms: null }
    await http.request('/api/bootstrap/install-plan.json?platform=linux-x64', {}, { status: 500 }, async (assert: Assertions, response) => {
      assert.doesNotMatch(await response.text(), /publish client-full/)
    })
  } finally { await control.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('prod client plan freezes the same admitted stable members and combination identity as main', { category: 'unit', reason: 'Combines a synthetic signed stable admission with the real client plan producer, without installing or claiming real business acceptance.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'prod-bootstrap-view-'))
  const catalog = snapshot(), version = '1.1.0'
  catalog.releases['client-ui'][version] = { ...(catalog.releases['client-ui']['1.0.0'] as object), version }
  const versions = Object.fromEntries(Object.keys(catalog.releases).map(id => [id, id === 'client-ui' ? version : '1.0.0']))
  const fixture = await promotedCatalog(root, catalog, versions, '1.0.0')
  try {
    const selected = candidateCatalog(fixture.candidate, fixture.catalog, 'prod')
    selected.install = catalog.install
    const plan = await bootstrapInstallPlan(selected, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
    checkpoint.equal(plan.artifacts.find(a => a.componentId === 'client-ui')!.version, version)
    checkpoint.deepEqual(plan.release, { candidateId: fixture.candidate.id, combinationId: fixture.candidate.combination.id })
    const main = candidateCatalog(fixture.candidate, fixture.catalog, 'main'); main.install = catalog.install
    const mainPlan = await bootstrapInstallPlan(main, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
    checkpoint.deepEqual(plan.artifacts, mainPlan.artifacts)
    checkpoint.deepEqual(plan.release, mainPlan.release)
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('prod reinstall rejects enabled plugins outside the promoted plan and replaces admitted installed versions', { category: 'unit', reason: 'Exercises the real production plan producer with isolated admission and retained inventory; no actual installation is performed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'prod-reinstall-admission-')), catalog = snapshot()
  const fixture = await promotedCatalog(root, catalog, Object.fromEntries(Object.keys(catalog.releases).map(id => [id, '1.0.0'])), '1.0.0')
  try {
    const selected = candidateCatalog(fixture.candidate, fixture.catalog, 'prod'); selected.install = catalog.install
    const installed = [...clientPlatformIds, 'hook-management'].map(componentId => ({ componentId, version: '0.9.0', enabled: true, dependencies: [] }))
    const generate = (components: typeof installed) => bootstrapInstallPlan(selected, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins, { components, inventorySha256: 'b'.repeat(64) })
    const plan = await generate(installed)
    checkpoint.ok(plan.artifacts.every(item => item.version === '1.0.0'))
    checkpoint.deepEqual(plan.release, { candidateId: fixture.candidate.id, combinationId: fixture.candidate.combination.id })
    const foreign = { componentId: 'never-promoted-plugin', version: '99.0.0-test.1', hostApi: '5', enabled: true, dependencies: [] }
    await checkpoint.rejects(generate([...installed, foreign]), /outside the promoted release: never-promoted-plugin/)
    const disabled = await generate([...installed, { ...foreign, enabled: false }])
    checkpoint.deepEqual(disabled.artifacts, plan.artifacts)
    checkpoint.equal(foreign.enabled, true, 'rejection does not mutate the supplied installation inventory')
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('archived MAIN serves transport fresh and reinstall plans without candidate acceptance', { category: 'business' }, async flow => {
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    const catalog = snapshot()
    catalog.combinations = {}
    delete catalog.install
    const npmRef = (name: string, version: string) => ({ registry: registry.config.registry, name, version,
      integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), tarball: `${registry.config.registry}fixture.tgz`, releaseFormat: 2 as const })
    for (const [id, versions] of Object.entries(catalog.releases)) {
      const release = versions['1.0.0'] as ReleaseManifest
      release.dependencies = id === 'hook-management' ? [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }] : []
      const bytes = releaseSnapshotBytes(release)
      release.npmArtifact = { ...npmRef(`@icode-teams/component-${id}`, '1.0.0'), description: { sha256: sha256(bytes), size: bytes.length } }
    }
    const bootstrap = catalog.bootstrap['1.0.0'] as { platforms: Record<string, { files: Record<string, object> }> }
    for (const platform of Object.values(bootstrap.platforms)) for (const [name, file] of Object.entries(platform.files)) {
      Object.assign(file, { npmArtifact: npmRef(`@icode-teams/installation-bootstrap-${name.toLowerCase().replaceAll('.', '-')}`, '1.0.0') })
    }
    catalog.bootstrap['9.0.0-test.1'] = { ...bootstrap, version: '9.0.0-test.1', maturity: 'prerelease', nodeVersion: '99.0.0' }
    await commitNpmReleaseCatalog(registry.config, { catalog })
    control = await createTeamsServer({ npmRegistry: registry.config, deploymentEnvironment: 'test', deploymentPolicy: { purpose: 'main' },
      environmentPlugins: plugins, dataFile: join(registry.root, 'control.json'),
      artifactArchiveDir: join(registry.root, 'archive'), artifactArchiveSigningKey: 'a'.repeat(43), artifactArchiveOrigin: 'http://127.0.0.1:18089' })
    const http = controlFlow(flow, () => control!)
    const baseline = { components: [{ componentId: 'hook-management', version: '1.0.0', enabled: true, dependencies: [] }], inventorySha256: 'c'.repeat(64) }
    for (const mode of ['transport', 'fresh', 'reinstall']) {
      await http.request(`/api/bootstrap/install-plan.json?platform=linux-x64${mode === 'transport' ? '&transport=1' : ''}`,
        mode === 'reinstall' ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baseline) } : {},
        { status: 200 }, async (assert: Assertions, response) => {
          const plan = await response.json() as Awaited<ReturnType<typeof bootstrapInstallPlan>>
          assert.equal(plan.release, undefined)
          assert.equal(plan.transport.app.sha256, metadata.sha256)
          assert.equal(plan.transport.node.version, '22.22.3')
          if (mode === 'transport') { assert.equal(plan.bootstrapOnly, true); assert.deepEqual(plan.artifacts, []) }
          else {
            assert.deepEqual(plan.artifacts.map(item => item.componentId).sort(), [...clientPlatformIds, 'hook-management'].sort())
            assert.ok(plan.artifacts.every(item => item.version === '1.0.0'))
          }
          if (mode === 'reinstall') assert.equal(plan.reinstallBaseline, baseline.inventorySha256)
          const { planId, ...content } = plan
          assert.equal(planId, sha256(Buffer.from(JSON.stringify(content))))
        })
    }
  } finally { await control?.close(); await registry.close() }
})

caseTest('t1-like legacy reinstall replenishes workflow-designer and retires chrys-runtime against 3.x shared catalog service', {
  category: 'harness',
  reason: 'Reproduces t1 legacy client reinstall missing workflow-designer while retaining chrys-runtime (1.x service dep) and disabled optional plugins against a 3.x service release.',
}, async () => {
  const catalog = snapshot()
  const version = '1.0.0'
  const bootstrap = catalog.bootstrap[version] as { bom: { bootstrap: { hostApis: string[]; requiredCapabilities: string[] } } }
  bootstrap.bom.bootstrap.hostApis = ['4', '5']
  bootstrap.bom.bootstrap.requiredCapabilities = ['account', 'groups', 'agents', 'chrys', 'auth', 'workflow']
  const feature = (componentId: string, releaseVersion: string, capabilities: string[], dependencies: ReleaseManifest['dependencies'] = [], hostApi = '5'): ReleaseManifest => ({
    componentId, version: releaseVersion, type: 'feature', publisher: 'icode-teams-official', hostApi,
    artifact: 'artifact.json', ...metadata, dependencies,
    clientInstall: { default: true, platforms: ['linux-x64'], capabilities },
  })
  const serviceRelease = (componentId: string, releaseVersion: string): ReleaseManifest => ({
    componentId, version: releaseVersion, type: 'feature', publisher: 'icode-teams-official', hostApi: 'server-v3',
    artifact: 'artifact.json', ...metadata, dependencies: [],
  })
  catalog.releases['account-access'] = { [version]: feature('account-access', version, ['account']) }
  catalog.releases['team-groups'] = { [version]: feature('team-groups', version, ['groups']) }
  catalog.releases['auth-management'] = { [version]: feature('auth-management', version, ['auth']) }
  catalog.releases['agent-management'] = {
    [version]: feature('agent-management', version, ['agents'], [{ componentId: 'agent-resources', range: '>=1.0.0-0 <2.0.0-0' }]),
  }
  catalog.releases['agent-resources'] = {
    [version]: feature('agent-resources', version, []),
  }
  catalog.releases['agent-adapter-icode'] = {
    [version]: feature('agent-adapter-icode', version, ['chrys'], [
      { componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' },
      { componentId: 'chrys-release-catalog-server', range: '>=3.0.0-0 <4.0.0-0', host: 'service' },
    ]),
  }
  catalog.releases['workflow-designer'] = {
    '1.0.36': feature('workflow-designer', '1.0.36', ['workflow'], [{ componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0' }], '4'),
  }
  catalog.releases['scheduled-tasks'] = { [version]: feature('scheduled-tasks', version, []) }
  catalog.releases['mcp-market'] = { [version]: feature('mcp-market', version, []) }
  catalog.releases['chrys-release-catalog-server'] = {
    '1.2.0': serviceRelease('chrys-release-catalog-server', '1.2.0'),
    '3.1.0': serviceRelease('chrys-release-catalog-server', '3.1.0'),
  }
  for (const id of ['account-access-server', 'team-groups-server', 'auth-management-server', 'agent-resources-server']) {
    catalog.releases[id] = { [version]: serviceRelease(id, version) }
  }
  const envPlugins = {
    defaults: ['account-access', 'team-groups', 'auth-management', 'agent-management', 'agent-adapter-icode', 'workflow-designer', 'scheduled-tasks', 'mcp-market'],
    disabled: [],
    config: {},
  }
  const makeServices = (catalogVersion: string): ComponentState[] => [
    ...['account-access-server', 'team-groups-server', 'auth-management-server', 'agent-resources-server'].map(id => ({
      id, type: 'feature' as const, version, health: 'healthy' as const,
      installation: { version, digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true },
    })),
    {
      id: 'chrys-release-catalog-server', type: 'feature' as const, version: catalogVersion, health: 'healthy' as const,
      installation: { version: catalogVersion, digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true },
    },
  ]
  const legacyInventory: ReinstallComponent[] = [
    { componentId: 'account-access', version, enabled: true, dependencies: [] },
    { componentId: 'team-groups', version, enabled: true, dependencies: [] },
    { componentId: 'auth-management', version, enabled: true, dependencies: [] },
    { componentId: 'agent-management', version, enabled: true, dependencies: [] },
    {
      componentId: 'chrys-runtime', version: '1.0.0', enabled: true, hostApi: '5', uiApi: '2',
      dependencies: [{ componentId: 'chrys-release-catalog-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' }],
    },
    { componentId: 'mcp-market', version, enabled: true, dependencies: [] },
    { componentId: 'scheduled-tasks', version, enabled: false, dependencies: [] },
  ]

  const fresh = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, envPlugins, undefined, false, makeServices('3.1.0'))
  checkpoint.equal(fresh.retirements, undefined)
  checkpoint.ok(fresh.artifacts.some(item => item.componentId === 'workflow-designer' && item.version === '1.0.36'))
  checkpoint.ok(fresh.artifacts.some(item => item.componentId === 'agent-adapter-icode'))
  checkpoint.ok(fresh.artifacts.some(item => item.componentId === 'scheduled-tasks'))

  const reinstall = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, envPlugins,
    { components: legacyInventory, inventorySha256: 'e'.repeat(64) }, false, makeServices('3.1.0'))
  checkpoint.ok(reinstall.artifacts.some(item => item.componentId === 'workflow-designer' && item.version === '1.0.36'))
  checkpoint.ok(reinstall.artifacts.some(item => item.componentId === 'agent-adapter-icode'))
  checkpoint.ok(reinstall.artifacts.some(item => item.componentId === 'agent-resources'))
  checkpoint.ok(reinstall.artifacts.some(item => item.componentId === 'mcp-market'))
  checkpoint.equal(reinstall.artifacts.some(item => item.componentId === 'chrys-runtime'), false)
  checkpoint.equal(reinstall.artifacts.some(item => item.componentId === 'scheduled-tasks'), false)
  checkpoint.deepEqual(reinstall.retirements?.map(item => ({ componentId: item.componentId, host: item.host, action: item.action })), [
    { componentId: 'chrys-runtime', host: 'core', action: 'disable' },
  ])
  const { planId, ...reinstallContent } = reinstall
  checkpoint.equal(planId, sha256(Buffer.from(JSON.stringify(reinstallContent))))

  await checkpoint.rejects(
    bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, envPlugins,
      { components: legacyInventory, inventorySha256: 'e'.repeat(64) }, false, makeServices('1.2.0')),
    /Shared service is not ready: chrys-release-catalog-server@>=3\.0\.0-0 <4\.0\.0-0/,
  )
})

caseTest('teams feed handoff client plugin with clientInstall succeeds in bootstrapInstallPlan and publicOnly artifact delivery while third-party feed is excluded and denied', {
  category: 'harness',
  reason: 'Verifies end-to-end P1-4 cold install for teams feed handoff client plugins through pluginRelease, createPluginFeeds.merge, bootstrapInstallPlan, and createArtifactDelivery publicOnly download while enforcing third-party exclusion.',
}, async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { gzipSync } = await import('node:zlib')
  const { createPluginFeeds } = await import('../../../../../engineering/release/src/plugin-feed.js')
  const { pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../../../engineering/release/src/private-plugins.js')
  const { createArtifactDelivery } = await import('../../../../../engineering/release/src/artifact-delivery.js')

  const tarEntry = (name: string, content: Buffer) => {
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
    const pad = (512 - (content.length % 512)) % 512
    return Buffer.concat([header, content, Buffer.alloc(pad)])
  }
  const makeTarGz = (files: Record<string, Buffer>) =>
    gzipSync(Buffer.concat([...Object.entries(files).map(([name, buf]) => tarEntry(name, buf)), Buffer.alloc(1024)]))

  const root = await mkdtemp(join(tmpdir(), 'teams-feed-cold-install-'))
  const teamsKey = generateKeyPairSync('ed25519')
  const partnerKey = generateKeyPairSync('ed25519')
  const teamsPub = join(root, 'teams.pub.pem')
  const partnerPub = join(root, 'partner.pub.pem')
  const tokenFile = join(root, 'feed-token')
  await writeFile(teamsPub, teamsKey.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(partnerPub, partnerKey.publicKey.export({ format: 'pem', type: 'spki' }))
  await writeFile(tokenFile, 'feed-secret-token\n', { mode: 0o600 })

  const commit = 'a'.repeat(40)
  const teamsArtifactBytes = Buffer.from(JSON.stringify({
    manifest: {
      id: 'user-guide',
      version: '2.0.0',
      hostApi: '5',
      uiApi: '3',
      sourceKind: 'teams',
      startup: 'optional',
      clientInstall: { default: true, capabilities: [] },
      pluginScope: { layer: 'business', id: 'user-guide' },
      dependencies: [],
    },
    files: { 'business.js': 'export default function() {}', 'contract.js': '' },
  }))
  const partnerArtifactWithClientInstall = Buffer.from(JSON.stringify({
    manifest: {
      id: 'acme-widget',
      version: '1.0.0',
      hostApi: '5',
      uiApi: '3',
      sourceKind: 'third-party',
      startup: 'optional',
      clientInstall: { default: true, capabilities: [] },
      pluginScope: { layer: 'business', id: 'acme-widget' },
      dependencies: [],
    },
    files: { 'business.js': 'export default function() {}', 'contract.js': '' },
  }))
  const partnerArtifactBytes = Buffer.from(JSON.stringify({
    manifest: {
      id: 'acme-widget',
      version: '1.0.0',
      hostApi: '5',
      uiApi: '3',
      sourceKind: 'third-party',
      startup: 'optional',
      pluginScope: { layer: 'business', id: 'acme-widget' },
      dependencies: [],
    },
    files: { 'business.js': 'export default function() {}', 'contract.js': '' },
  }))

  const packages = new Map<string, Record<string, unknown>>()
  const tarballs = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (tarballs.has(url)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(tarballs.get(url))
      return
    }
    const pkg = packages.get(url)
    if (pkg) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(pkg))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address() as { port: number }
  const registry = `http://127.0.0.1:${address.port}/`
  try {
    const teamsFeed: PluginFeed = {
      id: 'teams-handoff',
      repository: 'icode/plugins-handoff',
      scope: 'teams-private-handoff',
      sourceKind: 'teams',
      ownershipHandoff: ['user-guide'],
      registry,
      publicKeyFile: teamsPub,
      tokenFile,
    }
    const partnerFeed: PluginFeed = {
      id: 'acme',
      repository: 'acme/plugins',
      scope: 'teams-private-acme',
      sourceKind: 'third-party',
      prefix: 'acme-',
      registry,
      publicKeyFile: partnerPub,
      tokenFile,
    }
    const publishFeed = (feed: PluginFeed, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], bytes: Buffer) => {
      const rel = pluginRelease(feed, commit, bytes)
      const pkgName = pluginPackageName(feed)
      const pkgVersion = pluginPackageVersion(rel.componentId, rel.version)
      const payload = pluginPayload(feed, commit, rel)
      const signature = sign(null, Buffer.from(payload), privateKey).toString('base64')
      const tarballPath = `/tarballs/${feed.scope}-${pkgVersion}.tgz`
      tarballs.set(tarballPath, makeTarGz({
        'package/package.json': Buffer.from(JSON.stringify({ name: pkgName, version: pkgVersion })),
        'package/artifact.json': bytes,
      }))
      packages.set(`/${pkgName.replace('/', '%2f')}`, {
        name: pkgName,
        versions: {
          [pkgVersion]: {
            name: pkgName,
            version: pkgVersion,
            teamsPlugin: { payload, signature },
            dist: { tarball: `${registry.slice(0, -1)}${tarballPath}` },
          },
        },
      })
      return rel
    }
    checkpoint.throws(() => pluginRelease(partnerFeed, commit, partnerArtifactWithClientInstall), /unauthorized/)
    const teamsRelease = publishFeed(teamsFeed, teamsKey.privateKey, teamsArtifactBytes)
    const partnerRelease = publishFeed(partnerFeed, partnerKey.privateKey, partnerArtifactBytes)
    checkpoint.deepEqual(teamsRelease.clientInstall, { default: true, capabilities: [] })
    checkpoint.equal(partnerRelease.clientInstall, undefined)

    const version = '1.0.0'
    const base = snapshot()
    const bootstrap = base.bootstrap[version] as { bom: { bootstrap: { hostApis: string[]; requiredCapabilities: string[] } } }
    bootstrap.bom.bootstrap.hostApis = ['4', '5']
    bootstrap.bom.bootstrap.requiredCapabilities = ['account', 'groups', 'agents', 'chrys', 'auth', 'workflow']
    const meta = { size: 64, sha256: sha256(Buffer.from('client-official')) }
    base.install!.artifacts[meta.sha256] = { size: meta.size }
    const officialClient = (id: string, capabilities: string[]) => ({
      componentId: id,
      version,
      type: 'feature' as const,
      hostApi: '5',
      uiApi: '3',
      publisher: 'icode-teams-official',
      artifact: `${id}.json`,
      sha256: meta.sha256,
      size: meta.size,
      clientInstall: { default: true, capabilities },
      dependencies: [],
    })
    base.releases['account-access'] = { [version]: officialClient('account-access', ['account']) }
    base.releases['team-groups'] = { [version]: officialClient('team-groups', ['groups']) }
    base.releases['auth-management'] = { [version]: officialClient('auth-management', ['auth']) }
    base.releases['agent-management'] = { [version]: officialClient('agent-management', ['agents']) }
    base.releases['agent-adapter-icode'] = { [version]: officialClient('agent-adapter-icode', ['chrys']) }
    base.releases['workflow-designer'] = { [version]: officialClient('workflow-designer', ['workflow']) }
    base.releases['user-guide'] = { '1.0.0': officialClient('user-guide', []) }

    const feeds = await createPluginFeeds([teamsFeed, partnerFeed], join(root, 'feed-cache'), { purpose: 'dev', registry })
    const merged = await feeds.merge(base)
    checkpoint.deepEqual(merged.install!.artifacts[teamsRelease.sha256], { size: teamsRelease.size })
    checkpoint.equal(merged.install!.artifacts[partnerRelease.sha256], undefined)

    await checkpoint.rejects(
      bootstrapInstallPlan(
        merged,
        'test',
        'linux-x64',
        'https://archive.example',
        planTelemetry.observe,
        {
          defaults: ['account-access', 'team-groups', 'auth-management', 'agent-management', 'agent-adapter-icode', 'workflow-designer', 'user-guide', 'acme-widget'],
          disabled: [],
          config: {},
        },
      ),
      /unavailable in the eligible catalog: acme-widget/,
    )
    const plan = await bootstrapInstallPlan(
      merged,
      'test',
      'linux-x64',
      'https://archive.example',
      planTelemetry.observe,
      {
        defaults: ['account-access', 'team-groups', 'auth-management', 'agent-management', 'agent-adapter-icode', 'workflow-designer', 'user-guide'],
        disabled: [],
        config: {},
      },
    )
    checkpoint.ok(plan.artifacts.some(item => item.componentId === 'user-guide' && item.version === '2.0.0' && item.sha256 === teamsRelease.sha256))
    checkpoint.equal(plan.artifacts.some(item => item.componentId === 'acme-widget'), false)

    const delivery = createArtifactDelivery({
      options: {},
      archiveOrigin: 'https://archive.example',
      archiveSigningKey: 's'.repeat(43),
      privatePlugins: feeds,
      remoteCatalog: async () => merged,
    })
    const publicTeams = await delivery.npmDownload(teamsRelease.sha256, true)
    checkpoint.equal(publicTeams.digest, teamsRelease.sha256)
    checkpoint.equal(sha256(await readFile(publicTeams.file)), teamsRelease.sha256)
    await checkpoint.rejects(delivery.npmDownload(partnerRelease.sha256, true), /published artifact not found/)
    const authedPartner = await delivery.npmDownload(partnerRelease.sha256, false)
    checkpoint.equal(authedPartner.digest, partnerRelease.sha256)
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('fresh TEST install plan ignores historical retired dependencies and non-product newer client releases', {
  category: 'unit',
  reason: 'Regression for TEST bootstrap install-plan HTTP 500 when historical releases depended on retired agent-adapter-gemini or when a newer standalone client release outside client-product adds a dependency absent from the frozen product.',
}, async () => {
  const catalog = snapshot()
  const baseReleases = Object.values(catalog.releases).flatMap(versions => Object.values(versions)) as ReleaseManifest[]
  for (const item of baseReleases) item.npmArtifact = fixtureRelease(item.componentId, item.version).npmArtifact
  const installation = Object.values(catalog.combinations)[0]!
  const product = createProductRelease('client', '2.0.0', baseReleases, '2026-12-28T00:00:00Z', {
    combination: installation,
    assemblyInputSha256: 'c'.repeat(64),
    source: installation.source,
  })
  catalog.combinations[product.id] = product
  const baseHook = catalog.releases['hook-management']['1.0.0'] as ReleaseManifest
  catalog.releases['agent-adapter-gemini'] = {
    '2.0.5-test.49246999183': {
      ...baseHook,
      componentId: 'agent-adapter-gemini',
      version: '2.0.5-test.49246999183',
      clientInstall: { default: true, platforms: ['linux-x64'], capabilities: [] },
      dependencies: [],
    },
  }
  catalog.releases['hook-management']['0.9.0-test.49246999183'] = {
    ...baseHook,
    version: '0.9.0-test.49246999183',
    dependencies: [{ componentId: 'agent-adapter-gemini', range: '>=1.0.0-0 <3.0.0-0' }],
  }
  catalog.releases['extra-companion'] = {
    '1.0.0-test.99999999999': {
      ...baseHook,
      componentId: 'extra-companion',
      version: '1.0.0-test.99999999999',
      clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] },
      dependencies: [],
    },
  }
  catalog.releases['hook-management']['1.1.0-test.99999999999'] = {
    ...baseHook,
    version: '1.1.0-test.99999999999',
    dependencies: [{ componentId: 'extra-companion', range: '>=1.0.0-0 <2.0.0-0' }],
  }

  const plan = await bootstrapInstallPlan(catalog, 'test', 'linux-x64', 'https://archive.example', planTelemetry.observe, plugins)
  checkpoint.equal(plan.productRelease!.id, product.id)
  checkpoint.equal(plan.artifacts.find(item => item.componentId === 'hook-management')!.version, '1.0.0')
  checkpoint.equal(plan.artifacts.some(item => item.componentId === 'agent-adapter-gemini'), false)
  checkpoint.equal(plan.artifacts.some(item => item.componentId === 'extra-companion'), false)
})

caseTest('checkedInstallationTarget accepts verified teams feed client plugins alongside a frozen productRelease while rejecting escaped or third-party releases', {
  category: 'unit',
  reason: 'Verifies client-side bootstrap and update target validation allows trusted teams-feed extensions outside the main-repo productRelease while rejecting tampered official or third-party releases.',
}, async () => {
  const { checkedInstallationTarget } = await import('../../../../../framework/client/updates/src/installation-state.js')
  const { installArtifactRelease } = await import('../../../../../framework/client/installation/src/install-plan.js')
  const catalog = snapshot()
  const baseReleases = Object.values(catalog.releases).flatMap(versions => Object.values(versions)) as ReleaseManifest[]
  for (const item of baseReleases) item.npmArtifact = fixtureRelease(item.componentId, item.version).npmArtifact
  const installation = Object.values(catalog.combinations)[0]!
  const product = createProductRelease('client', '2.0.0', baseReleases, '2026-12-28T00:00:00Z', {
    combination: installation,
    assemblyInputSha256: 'c'.repeat(64),
    source: installation.source,
  })
  catalog.combinations[product.id] = product
  const teamsDigest = sha256(Buffer.from('client-target-teams-ext'))
  const partnerDigest = sha256(Buffer.from('client-target-partner-ext'))
  catalog.releases['environment-management'] = {
    '1.0.54': {
      componentId: 'environment-management',
      version: '1.0.54',
      type: 'feature',
      hostApi: '5',
      publisher: '@teams-private-extensions/plugins',
      sourceKind: 'teams',
      artifact: 'artifact.json',
      sha256: teamsDigest,
      size: 128,
      clientInstall: { default: true, platforms: ['linux-x64'], capabilities: [] },
      dependencies: [],
    },
  }
  catalog.install!.artifacts[teamsDigest] = { size: 128 }
  const plan = await bootstrapInstallPlan(
    catalog,
    'test',
    'linux-x64',
    'https://archive.example',
    planTelemetry.observe,
    { defaults: ['hook-management', 'environment-management'], disabled: [], config: {} },
  )
  const releases = plan.artifacts
    .filter(item => item.type !== 'runtime')
    .map(item => installArtifactRelease(item.type === 'platform' ? { ...item, publisher: 'icode-teams-official' } : item))
  const executor = releases.find(item => item.componentId === 'client-installer')!
  const target = {
    id: 'a'.repeat(64),
    revision: 1,
    nodeId: 'local-bootstrap',
    releases,
    executor,
    productRelease: plan.productRelease!,
    artifactUrls: Object.fromEntries(releases.map(release => [release.sha256, release.artifact])),
  }
  checkpoint.equal(checkedInstallationTarget(target, 'local-bootstrap', true).releases.some(item => item.componentId === 'environment-management'), true)

  const partnerRelease: ReleaseManifest = {
    componentId: 'acme-widget',
    version: '1.0.0',
    type: 'feature',
    hostApi: '5',
    publisher: '@teams-private-acme/plugins',
    sourceKind: 'third-party',
    artifact: `https://archive.example/client-artifacts/sha256/${partnerDigest}`,
    sha256: partnerDigest,
    size: 64,
    dependencies: [],
  }
  checkpoint.throws(() => checkedInstallationTarget({
    ...target,
    releases: [...releases, partnerRelease],
    artifactUrls: { ...target.artifactUrls, [partnerDigest]: partnerRelease.artifact },
  }, 'local-bootstrap', true), /installation target escaped its product baseline/)

  const tamperedOfficial = releases.map(item => item.componentId === 'hook-management' ? { ...item, version: '9.9.9' } : item)
  checkpoint.throws(() => checkedInstallationTarget({
    ...target,
    releases: tamperedOfficial,
  }, 'local-bootstrap', true), /installation target escaped its product baseline/)
})

caseTest('npmClientInstallCatalog accepts verified teams feed releases without npmArtifact while rejecting unverified proofs', {
  category: 'unit',
  reason: 'Verifies npmClientInstallCatalog allows verified teams-feed client plugins without npmArtifact while strictly requiring npmArtifact for official releases and bootstrap files and excluding third-party feeds.',
}, async () => {
  const catalog = snapshot()
  for (const versions of Object.values(catalog.releases)) for (const raw of Object.values(versions)) {
    const release = raw as ReleaseManifest
    release.npmArtifact = fixtureRelease(release.componentId, release.version).npmArtifact
  }
  const bootstrap = catalog.bootstrap['1.0.0'] as { platforms: Record<string, { files: Record<string, Record<string, unknown>> }> }
  for (const platform of Object.values(bootstrap.platforms)) for (const [name, file] of Object.entries(platform.files)) {
    file.npmArtifact = fixtureRelease(`bootstrap-${name.toLowerCase().replaceAll('.', '-')}`, '1.0.0').npmArtifact
  }
  const teamsDigest = sha256(Buffer.from('verified-teams-feed-client'))
  const partnerDigest = sha256(Buffer.from('third-party-feed-client'))
  catalog.releases['environment-management'] = {
    '1.0.54': {
      componentId: 'environment-management',
      version: '1.0.54',
      type: 'feature',
      hostApi: '4',
      publisher: '@teams-private-extensions/plugins',
      sourceKind: 'teams',
      artifact: 'artifact.json',
      sha256: teamsDigest,
      size: 256,
      clientInstall: { default: true, capabilities: [] },
      dependencies: [],
    },
  }
  catalog.releases['acme-widget'] = {
    '1.0.0': {
      componentId: 'acme-widget',
      version: '1.0.0',
      type: 'feature',
      hostApi: '5',
      publisher: '@teams-private-acme/plugins',
      sourceKind: 'third-party',
      artifact: 'artifact.json',
      sha256: partnerDigest,
      size: 128,
      clientInstall: { default: true, capabilities: [] },
      dependencies: [],
    },
  }

  const install = npmClientInstallCatalog(catalog)
  checkpoint.deepEqual(install.artifacts[teamsDigest], { size: 256 })
  checkpoint.equal(install.artifacts[partnerDigest], undefined)

  const missingOfficialProof = structuredClone(catalog)
  delete (missingOfficialProof.releases['hook-management']['1.0.0'] as ReleaseManifest).npmArtifact
  checkpoint.throws(() => npmClientInstallCatalog(missingOfficialProof), /invalid npm installation proof/)

  const missingBootstrapProof = structuredClone(catalog)
  const linuxFiles = (missingBootstrapProof.bootstrap['1.0.0'] as { platforms: { 'linux-x64': { files: Record<string, Record<string, unknown>> } } }).platforms['linux-x64'].files
  delete Object.values(linuxFiles)[0]!.npmArtifact
  checkpoint.throws(() => npmClientInstallCatalog(missingBootstrapProof), /invalid npm installation proof/)
})

caseTest('PROD bootstrap install plan and eligibleCatalogReleases accept promoted teams feed releases outside MAIN productionConfirmation', {
  category: 'unit',
  reason: 'Verifies PROD eligibleCatalogReleases retains promoted signed feed releases while excluding unconfirmed npm or prerelease entries, and PROD bootstrapInstallPlan accepts healthy promoted teams-feed server dependencies absent from MAIN productionConfirmation.versions.',
}, async () => {
  const catalog = snapshot()
  for (const versions of Object.values(catalog.releases)) for (const raw of Object.values(versions)) {
    const release = raw as ReleaseManifest
    release.npmArtifact = fixtureRelease(release.componentId, release.version).npmArtifact
  }
  const confirmedServiceDigest = sha256(Buffer.from('account-access-server-1.0.0'))
  const unconfirmedServiceDigest = sha256(Buffer.from('account-access-server-1.0.1'))
  const teamsClientDigest = sha256(Buffer.from('environment-management-1.0.54'))
  const teamsServerDigest = sha256(Buffer.from('environment-management-server-1.0.43'))
  const teamsPrereleaseDigest = sha256(Buffer.from('environment-management-1.0.55-test.1'))
  catalog.releases['account-access-server'] = {
    '1.0.0': {
      componentId: 'account-access-server',
      version: '1.0.0',
      type: 'feature',
      hostApi: 'server-v3',
      publisher: 'icode-teams-official',
      artifact: 'artifact.json',
      sha256: confirmedServiceDigest,
      size: 64,
      dependencies: [],
      npmArtifact: fixtureRelease('account-access-server', '1.0.0').npmArtifact,
    },
    '1.0.1': {
      componentId: 'account-access-server',
      version: '1.0.1',
      type: 'feature',
      hostApi: 'server-v3',
      publisher: 'icode-teams-official',
      artifact: 'artifact.json',
      sha256: unconfirmedServiceDigest,
      size: 64,
      dependencies: [],
      npmArtifact: fixtureRelease('account-access-server', '1.0.1').npmArtifact,
    },
  }
  catalog.releases['environment-management'] = {
    '1.0.54': {
      componentId: 'environment-management',
      version: '1.0.54',
      type: 'feature',
      hostApi: '5',
      publisher: '@teams-private-extensions/plugins',
      sourceKind: 'teams',
      artifact: 'artifact.json',
      sha256: teamsClientDigest,
      size: 96,
      clientInstall: { default: true, capabilities: [] },
      dependencies: [{ componentId: 'environment-management-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }],
    },
    '1.0.55-test.1': {
      componentId: 'environment-management',
      version: '1.0.55-test.1',
      type: 'feature',
      hostApi: '5',
      publisher: '@teams-private-extensions/plugins',
      sourceKind: 'teams',
      artifact: 'artifact.json',
      sha256: teamsPrereleaseDigest,
      size: 96,
      clientInstall: { default: true, capabilities: [] },
      dependencies: [],
    },
  }
  catalog.releases['environment-management-server'] = {
    '1.0.43': {
      componentId: 'environment-management-server',
      version: '1.0.43',
      type: 'feature',
      hostApi: 'server-v2',
      publisher: '@teams-private-extensions/plugins',
      sourceKind: 'teams',
      artifact: 'artifact.json',
      sha256: teamsServerDigest,
      size: 80,
      dependencies: [{ componentId: 'account-access-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }],
    },
  }
  catalog.install!.artifacts[teamsClientDigest] = { size: 96 }
  catalog.productionConfirmation = {
    id: 'c'.repeat(64),
    main: { runId: 10, attempt: 1, selectionId: 'd'.repeat(64), deploymentId: 'e'.repeat(64) },
    confirmedBy: '10',
    confirmedAt: '2026-12-28T00:00:00Z',
    versions: {
      ...Object.fromEntries(clientPlatformIds.map(id => [id, '1.0.0'])),
      'hook-management': '1.0.0',
      'account-access-server': '1.0.0',
    },
  }

  const eligible = eligibleCatalogReleases(catalog, 'prod')
  checkpoint.ok(eligible.some(item => item.componentId === 'environment-management' && item.version === '1.0.54'))
  checkpoint.ok(eligible.some(item => item.componentId === 'environment-management-server' && item.version === '1.0.43'))
  checkpoint.equal(eligible.some(item => item.componentId === 'account-access-server' && item.version === '1.0.1'), false)
  checkpoint.equal(eligible.some(item => item.componentId === 'environment-management' && item.version === '1.0.55-test.1'), false)

  delete catalog.releases['environment-management']['1.0.55-test.1']
  const runningServices: ComponentState[] = [
    {
      id: 'account-access-server',
      type: 'feature',
      version: '1.0.0',
      health: 'healthy',
      dependencies: [],
      installation: { version: '1.0.0', digest: confirmedServiceDigest, artifactSha256: confirmedServiceDigest, enabled: true },
    },
    {
      id: 'environment-management-server',
      type: 'feature',
      version: '1.0.43',
      health: 'healthy',
      dependencies: [{ componentId: 'account-access-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }],
      installation: { version: '1.0.43', digest: teamsServerDigest, artifactSha256: teamsServerDigest, enabled: true },
    },
  ]
  const prodPlugins = { defaults: ['hook-management', 'environment-management'], disabled: [], config: {} }
  const plan = await bootstrapInstallPlan(catalog, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, prodPlugins, undefined, false, runningServices)
  checkpoint.ok(plan.artifacts.some(item => item.componentId === 'environment-management' && item.version === '1.0.54' && item.sha256 === teamsClientDigest))

  const unconfirmedRunning: ComponentState[] = [
    { ...runningServices[0]!, version: '1.0.1', installation: { version: '1.0.1', digest: unconfirmedServiceDigest, artifactSha256: unconfirmedServiceDigest, enabled: true } },
    runningServices[1]!,
  ]
  await checkpoint.rejects(
    bootstrapInstallPlan(catalog, 'prod', 'linux-x64', 'https://archive.example', planTelemetry.observe, prodPlugins, undefined, false, unconfirmedRunning),
    /Shared service is not ready: account-access-server/,
  )
})

flowTest('Control end-to-end TEST and PROD HTTP cold install, public download, and client rollout work with npmRegistry and signed teams plugin feeds', { category: 'business' }, async flow => {
  const { generateKeyPairSync, sign } = await import('node:crypto')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { request: httpRequest } = await import('node:http')
  const { createServer: createHttpsServer } = await import('node:https')
  const tls = await import('node:tls')
  const { gzipSync } = await import('node:zlib')
  const { pluginPackageName, pluginPackageVersion, pluginPayload, pluginRelease } = await import('../../../../../engineering/release/src/private-plugins.js')
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  let testControl: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let prodControl: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let confirmationServer: ReturnType<typeof createHttpsServer> | undefined
  const previousCAs = tls.getCACertificates('default')

  const tarEntry = (name: string, content: Buffer) => {
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
    const pad = (512 - (content.length % 512)) % 512
    return Buffer.concat([header, content, Buffer.alloc(pad)])
  }
  const makeTarGz = (files: Record<string, Buffer>) =>
    gzipSync(Buffer.concat([...Object.entries(files).map(([name, buf]) => tarEntry(name, buf)), Buffer.alloc(1024)]))

  const packages = new Map<string, Record<string, unknown>>()
  const tarballs = new Map<string, Buffer>()
  let confirmationJson = ''
  let confirmationPath = ''
  let proxyOrigin = ''
  const upstreamUrl = new URL(registry.config.registry)

  const proxy = createServer(async (req, res) => {
    try {
      const url = req.url ?? '/'
      if (tarballs.has(url)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(tarballs.get(url))
        return
      }
      const pkg = packages.get(url)
      if (pkg) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(pkg))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const reqBody = Buffer.concat(chunks)
      const upstream = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolveUpstream, rejectUpstream) => {
        const { 'accept-encoding': _acceptEncoding, ...forwardHeaders } = req.headers
        const forwarded = httpRequest({
          hostname: upstreamUrl.hostname,
          port: Number(upstreamUrl.port),
          path: url,
          method: req.method,
          headers: { ...forwardHeaders, host: `127.0.0.1:${proxyPort}` },
        }, upstreamRes => {
          const responseChunks: Buffer[] = []
          upstreamRes.on('data', chunk => responseChunks.push(Buffer.from(chunk)))
          upstreamRes.on('end', () => resolveUpstream({
            status: upstreamRes.statusCode ?? 502,
            headers: upstreamRes.headers,
            body: Buffer.concat(responseChunks),
          }))
          upstreamRes.on('error', rejectUpstream)
        })
        forwarded.on('error', rejectUpstream)
        if (reqBody.length) forwarded.write(reqBody)
        forwarded.end()
      })
      const contentType = String(upstream.headers['content-type'] ?? 'application/octet-stream')
      res.writeHead(upstream.status, { 'content-type': contentType })
      res.end(upstream.body)
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  })
  await new Promise<void>(resolveListen => proxy.listen(0, '127.0.0.1', resolveListen))
  const proxyPort = (proxy.address() as { port: number }).port
  proxyOrigin = `http://127.0.0.1:${proxyPort}`
  const proxyRegistry = `${proxyOrigin}/`
  const proxyConfig = { ...registry.config, registry: proxyRegistry }

  try {
    const tlsKeyFile = join(registry.root, 'loopback-key.pem')
    const tlsCertFile = join(registry.root, 'loopback-cert.pem')
    await promisify(execFile)('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', tlsKeyFile, '-out', tlsCertFile,
      '-days', '1', '-nodes',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ])
    const [tlsKey, tlsCert] = await Promise.all([readFile(tlsKeyFile, 'utf8'), readFile(tlsCertFile, 'utf8')])
    const setDefaultCAs = (tls as unknown as { setDefaultCACertificates: (certs: readonly string[]) => void }).setDefaultCACertificates
    setDefaultCAs([...previousCAs, tlsCert])
    confirmationServer = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
      if (confirmationPath && req.url === confirmationPath) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(confirmationJson)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolveListen => confirmationServer!.listen(0, '127.0.0.1', resolveListen))
    const confirmationPort = (confirmationServer.address() as { port: number }).port

    const publisher = generateKeyPairSync('ed25519')
    const promoter = generateKeyPairSync('ed25519')
    const partnerKey = generateKeyPairSync('ed25519')
    const teamsPub = join(registry.root, 'teams.pub.pem')
    const teamsPromoPub = join(registry.root, 'teams-promo.pub.pem')
    const partnerPub = join(registry.root, 'partner.pub.pem')
    const feedTokenFile = join(registry.root, 'feed.token')
    await writeFile(teamsPub, publisher.publicKey.export({ format: 'pem', type: 'spki' }))
    await writeFile(teamsPromoPub, promoter.publicKey.export({ format: 'pem', type: 'spki' }))
    await writeFile(partnerPub, partnerKey.publicKey.export({ format: 'pem', type: 'spki' }))
    await writeFile(feedTokenFile, 'feed-token\n', { mode: 0o600 })

    const teamsFeedBase: PluginFeed = {
      id: 'official-extensions',
      repository: 'example-org/teams-plugins',
      scope: 'teams-private-extensions',
      sourceKind: 'teams',
      ownershipHandoff: ['environment-management', 'environment-management-server'],
      registry: proxyRegistry,
      publicKeyFile: teamsPub,
      tokenFile: feedTokenFile,
    }
    const partnerFeed: PluginFeed = {
      id: 'acme',
      repository: 'acme/plugins',
      scope: 'teams-private-acme',
      sourceKind: 'third-party',
      prefix: 'acme-',
      registry: proxyRegistry,
      publicKeyFile: partnerPub,
      tokenFile: feedTokenFile,
    }

    const commit = 'a'.repeat(40)
    const teamsClientBytes = Buffer.from(JSON.stringify({
      manifest: {
        id: 'environment-management',
        version: '1.0.54',
        hostApi: '5',
        uiApi: '3',
        sourceKind: 'teams',
        startup: 'optional',
        clientInstall: { default: true, capabilities: [] },
        pluginScope: { layer: 'business', id: 'environment-management' },
        dependencies: [{ componentId: 'environment-management-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }],
      },
      files: { 'business.js': 'export default function() {}', 'contract.js': '' },
    }))
    const unpromotedTeamsClientBytes = Buffer.from(JSON.stringify({
      manifest: {
        id: 'environment-management',
        version: '1.0.55',
        hostApi: '5',
        uiApi: '3',
        sourceKind: 'teams',
        startup: 'optional',
        clientInstall: { default: true, capabilities: [] },
        pluginScope: { layer: 'business', id: 'environment-management' },
        dependencies: [],
      },
      files: { 'business.js': 'export default function() {}', 'contract.js': '' },
    }))
    const teamsServerBytes = Buffer.from(JSON.stringify({
      componentId: 'environment-management-server',
      featureId: 'environment-management',
      version: '1.0.43',
      hostApi: 'server-v2',
      sourceKind: 'teams',
      startup: 'optional',
      pluginScope: { layer: 'business', id: 'environment-management', role: 'server' },
      dependencies: [],
      files: { 'service.js': 'export default function() {}', 'contract.js': '' },
    }))
    const partnerClientBytes = Buffer.from(JSON.stringify({
      manifest: {
        id: 'acme-widget',
        version: '1.0.0',
        hostApi: '4',
        uiApi: '3',
        sourceKind: 'third-party',
        startup: 'optional',
        pluginScope: { layer: 'business', id: 'acme-widget' },
        dependencies: [],
      },
      files: { 'business.js': 'export default function() {}', 'contract.js': '' },
    }))

    const registerFeedEntries = (
      feed: PluginFeed,
      key: typeof publisher,
      items: Array<{ bytes: Buffer; promote?: boolean }>,
      channel?: string,
    ) => {
      const pkgName = pluginPackageName(feed)
      const promoName = `@${feed.scope}/promotions`
      const versions: Record<string, unknown> = {}
      const promotions: Record<string, unknown> = {}
      const releases: ReleaseManifest[] = []
      for (const item of items) {
        const rel = pluginRelease(feed, commit, item.bytes)
        const pkgVersion = pluginPackageVersion(rel.componentId, rel.version)
        const payload = pluginPayload(feed, commit, rel, channel)
        const signature = sign(null, Buffer.from(payload), key.privateKey).toString('base64')
        const tarballPath = `/tarballs/${feed.scope}-${channel ? 'prod' : 'test'}-${pkgVersion}.tgz`
        tarballs.set(tarballPath, makeTarGz({
          'package/package.json': Buffer.from(JSON.stringify({ name: pkgName, version: pkgVersion })),
          'package/artifact.json': item.bytes,
        }))
        versions[pkgVersion] = {
          name: pkgName,
          version: pkgVersion,
          teamsPlugin: { payload, signature },
          dist: { tarball: `${proxyOrigin}${tarballPath}` },
        }
        if (item.promote) {
          const claim = JSON.stringify({
            schemaVersion: 1,
            channel: 'prod',
            publication: payload,
            deploymentId: 'a'.repeat(64),
            planId: 'b'.repeat(64),
            confirmedBy: '12',
            runId: '34',
            confirmedAt: '2026-12-28T00:00:00Z',
            evidence: 'https://example.org/report',
          })
          promotions[pkgVersion] = {
            name: promoName,
            version: pkgVersion,
            teamsPromotion: {
              payload: claim,
              signature: sign(null, Buffer.from(claim), promoter.privateKey).toString('base64'),
            },
          }
        }
        releases.push(rel)
      }
      packages.set(`/${pkgName.replace('/', '%2f')}`, { name: pkgName, versions })
      if (Object.keys(promotions).length) packages.set(`/${promoName.replace('/', '%2f')}`, { name: promoName, versions: promotions })
      return releases
    }

    const catalog = snapshot()
    catalog.combinations = {}
    delete catalog.install
    const npmRef = (name: string, version: string) => ({
      registry: proxyRegistry,
      name,
      version,
      integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
      tarball: `${proxyRegistry}fixture.tgz`,
      releaseFormat: 2 as const,
    })
    for (const [id, versions] of Object.entries(catalog.releases)) {
      const release = versions['1.0.0'] as ReleaseManifest
      release.dependencies = id === 'hook-management' ? [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }] : []
      const bytes = releaseSnapshotBytes(release)
      release.npmArtifact = { ...npmRef(`@icode-teams/component-${id}`, '1.0.0'), description: { sha256: sha256(bytes), size: bytes.length } }
    }
    const extraUnconfirmedHook = structuredClone(catalog.releases['hook-management']['1.0.0'] as ReleaseManifest)
    extraUnconfirmedHook.version = '1.0.1'
    const extraHookBytes = releaseSnapshotBytes(extraUnconfirmedHook)
    extraUnconfirmedHook.npmArtifact = { ...npmRef('@icode-teams/component-hook-management', '1.0.1'), description: { sha256: sha256(extraHookBytes), size: extraHookBytes.length } }
    catalog.releases['hook-management']['1.0.1'] = extraUnconfirmedHook

    const bootstrap = catalog.bootstrap['1.0.0'] as { platforms: Record<string, { files: Record<string, object> }> }
    for (const platform of Object.values(bootstrap.platforms)) for (const [name, file] of Object.entries(platform.files)) {
      Object.assign(file, { npmArtifact: npmRef(`@icode-teams/installation-bootstrap-${name.toLowerCase().replaceAll('.', '-')}`, '1.0.0') })
    }
    const committed = await commitNpmReleaseCatalog(proxyConfig, { catalog })

    const [testTeamsClient, testTeamsServer] = registerFeedEntries(teamsFeedBase, publisher, [{ bytes: teamsClientBytes }, { bytes: teamsServerBytes }])
    const [testPartnerClient] = registerFeedEntries(partnerFeed, partnerKey, [{ bytes: partnerClientBytes }])

    const testRuntimeComponents = [
      {
        id: 'environment-management-server',
        featureId: 'environment-management-server',
        type: 'feature' as const,
        version: '1.0.43',
        health: 'healthy' as const,
        dependencies: [],
        installation: { version: '1.0.43', digest: testTeamsServer!.sha256, artifactSha256: testTeamsServer!.sha256, enabled: true },
      },
    ]
    const stubBusinessRuntime = {
      components: async () => testRuntimeComponents,
      revision: async () => { throw new Error('unused') },
      operation: async () => { throw new Error('unused') },
      executeOperation: async () => { throw new Error('unused') },
      apply: async () => { throw new Error('unused') },
      rollback: async () => { throw new Error('unused') },
      disable: async () => {},
      close: async () => {},
    }

    const envPlugins = { defaults: ['hook-management', 'environment-management'], disabled: [], config: {} }
    testControl = await createTeamsServer({
      npmRegistry: proxyConfig,
      deploymentEnvironment: 'test',
      deploymentPolicy: { purpose: 'dev' },
      environmentPlugins: envPlugins,
      pluginFeeds: [teamsFeedBase, partnerFeed],
      businessRuntime: stubBusinessRuntime,
      dataFile: join(registry.root, 'test-control.json'),
      artifactArchiveDir: join(registry.root, 'test-archive'),
      artifactArchiveSigningKey: 'a'.repeat(43),
      artifactArchiveOrigin: 'http://127.0.0.1:18089',
    })
    const testHttp = controlFlow(flow, () => testControl!)
    await testHttp.request('/api/bootstrap/install-plan.json?platform=linux-x64', {}, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json() as Awaited<ReturnType<typeof bootstrapInstallPlan>>
      assert.ok(plan.artifacts.some(item => item.componentId === 'environment-management' && item.version === '1.0.54' && item.sha256 === testTeamsClient!.sha256))
      assert.equal(plan.artifacts.some(item => item.componentId === 'acme-widget'), false)
    })
    await testHttp.request(`/client-artifacts/sha256/${testTeamsClient!.sha256}`, {}, { status: 200 }, async (assert: Assertions, response) => {
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), teamsClientBytes)
    })
    await testHttp.request(`/client-artifacts/sha256/${testPartnerClient!.sha256}`, {}, { status: 404 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 404)
    })
    await testControl.close()
    testControl = undefined

    const [prodTeamsClient, prodTeamsServer, unpromotedTeamsClient] = registerFeedEntries(
      teamsFeedBase,
      publisher,
      [
        { bytes: teamsClientBytes, promote: true },
        { bytes: teamsServerBytes, promote: true },
        { bytes: unpromotedTeamsClientBytes, promote: false },
      ],
      proxyRegistry,
    )
    const [prodPartnerClient] = registerFeedEntries(partnerFeed, partnerKey, [{ bytes: partnerClientBytes, promote: true }], proxyRegistry)

    const confirmedReleases = Object.fromEntries(
      Object.entries(committed.catalog.releases).map(([id, versions]) => [id, { '1.0.0': versions['1.0.0']! }]),
    )
    const confirmationBody = {
      schemaVersion: 1 as const,
      main: { runId: 42, attempt: 1, selectionId: 'd'.repeat(64), deploymentId: 'e'.repeat(64) },
      confirmedBy: '42',
      confirmedAt: '2026-12-28T00:00:00Z',
      catalog: {
        schemaVersion: 2 as const,
        revision: committed.catalog.revision,
        releases: confirmedReleases,
        platform: committed.catalog.platform,
        bootstrap: committed.catalog.bootstrap,
        features: {},
        combinations: {},
      },
    }
    const confirmationId = productionConfirmationId(confirmationBody)
    confirmationJson = JSON.stringify({ ...confirmationBody, id: confirmationId })
    confirmationPath = `/prod/releases/${confirmationId}/confirmation.json`
    const productionArchive = `https://127.0.0.1:${confirmationPort}${confirmationPath}`

    const prodTeamsFeed: PluginFeed = { ...teamsFeedBase, promotionPublicKeyFile: teamsPromoPub }
    const prodPartnerFeed: PluginFeed = { ...partnerFeed, promotionPublicKeyFile: teamsPromoPub }
    prodControl = await createTeamsServer({
      npmRegistry: proxyConfig,
      deploymentEnvironment: 'prod',
      deploymentPolicy: { purpose: 'prod', productionArchive },
      environmentPlugins: envPlugins,
      pluginFeeds: [prodTeamsFeed, prodPartnerFeed],
      businessRuntime: stubBusinessRuntime,
      dataFile: join(registry.root, 'prod-control.json'),
      artifactArchiveDir: join(registry.root, 'prod-archive'),
      artifactArchiveSigningKey: 'b'.repeat(43),
      artifactArchiveOrigin: 'http://127.0.0.1:18089',
      initialAdmin: { username: 'admin', password: 'prod-feed-admin-password' },
    })
    const prodHttp = controlFlow(flow, () => prodControl!)
    await prodHttp.request('/api/bootstrap/install-plan.json?platform=linux-x64', {}, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json() as Awaited<ReturnType<typeof bootstrapInstallPlan>>
      assert.deepEqual(plan.release, { confirmationId })
      assert.ok(plan.artifacts.some(item => item.componentId === 'environment-management' && item.version === '1.0.54' && item.sha256 === prodTeamsClient!.sha256))
      assert.equal(plan.artifacts.some(item => item.componentId === 'acme-widget'), false)
    })
    await prodHttp.request(`/client-artifacts/sha256/${prodTeamsClient!.sha256}`, {}, { status: 200 }, async (assert: Assertions, response) => {
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), teamsClientBytes)
    })
    await prodHttp.request(`/client-artifacts/sha256/${prodPartnerClient!.sha256}`, {}, { status: 404 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 404)
    })
    await prodHttp.request(`/client-artifacts/sha256/${prodTeamsServer!.sha256}`, {}, { status: 404 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 404)
    })

    const session = await prodHttp.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'prod-feed-admin-password' }),
    }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as { accessToken: string }
      assert.equal(typeof value.accessToken, 'string')
      return value
    })
    const authHeaders = { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }
    const node = await prodHttp.request('/api/nodes/register', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ hostname: 'prod-rollout-client', platform: 'linux' }),
    }, { status: 201 }, async (assert: Assertions, response) => {
      const value = await response.json() as { nodeId: string; credential: string }
      assert.equal(typeof value.nodeId, 'string')
      return value
    })
    await prodHttp.request('/api/node/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${node.credential}` },
      body: JSON.stringify({
        nodeId: node.nodeId,
        hostname: 'prod-rollout-client',
        platform: 'linux',
        components: [
          {
            id: 'client-core',
            type: 'platform',
            version: '1.0.0',
            health: 'healthy',
            dependencies: [],
            installation: { version: '1.0.0', digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true },
          },
          {
            id: 'client-ui',
            type: 'platform',
            version: '1.0.0',
            health: 'healthy',
            dependencies: [],
            installation: { version: '1.0.0', digest: metadata.sha256, artifactSha256: metadata.sha256, enabled: true },
          },
        ],
      }),
    }, { status: 200 }, async (assert: Assertions, response) => assert.equal(response.status, 200))

    const rolloutPayload = (selectedReleases: ReleaseManifest[], keySeed: string) => JSON.stringify({
      selectionId: sha256(Buffer.from(JSON.stringify(selectedReleases))),
      releases: selectedReleases.map(item => ({
        componentId: item.componentId,
        version: item.version,
        sha256: item.sha256,
        metadataSha256: releaseMetadataSha256(item),
      })),
      nodeIds: [node.nodeId],
      requestKey: sha256(Buffer.from(keySeed)),
      requestExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    })

    const confirmedClientCore = confirmedReleases['client-core']['1.0.0'] as ReleaseManifest
    const confirmedClientUi = confirmedReleases['client-ui']['1.0.0'] as ReleaseManifest
    const confirmedHook = confirmedReleases['hook-management']['1.0.0'] as ReleaseManifest
    await prodHttp.request('/api/deployments/client-rollout-preview', {
      method: 'POST',
      headers: authHeaders,
      body: rolloutPayload([confirmedClientCore, confirmedClientUi, confirmedHook, prodTeamsClient!], 'prod-rollout-promoted'),
    }, { status: 200 }, async (assert: Assertions, response) => {
      const preview = await response.json() as { deploymentId: string }
      assert.match(preview.deploymentId, /^[a-f0-9]{64}$/)
    })

    await prodHttp.request('/api/deployments/client-rollout-preview', {
      method: 'POST',
      headers: authHeaders,
      body: rolloutPayload([confirmedClientCore, extraUnconfirmedHook], 'prod-rollout-unconfirmed-official'),
    }, { status: 409 }, async (assert: Assertions, response) => {
      const body = await response.json() as { error: string }
      assert.match(body.error, /outside the confirmed production release/)
    })

    await prodHttp.request('/api/deployments/client-rollout-preview', {
      method: 'POST',
      headers: authHeaders,
      body: rolloutPayload([confirmedClientCore, unpromotedTeamsClient!], 'prod-rollout-unpromoted-feed'),
    }, { status: 409 }, async (assert: Assertions, response) => {
      const body = await response.json() as { error: string }
      assert.match(body.error, /outside the confirmed production release/)
    })
  } finally {
    await prodControl?.close()
    await testControl?.close()
    if (confirmationServer) await new Promise<void>(resolveClose => confirmationServer!.close(() => resolveClose()))
    await new Promise<void>(resolveClose => proxy.close(() => resolveClose()))
    const setDefaultCAs = (tls as unknown as { setDefaultCACertificates: (certs: readonly string[]) => void }).setDefaultCACertificates
    setDefaultCAs(previousCAs)
    await registry.close()
  }
})
