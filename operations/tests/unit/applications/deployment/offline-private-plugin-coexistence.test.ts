// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { productVersionState } from '../../../../../engineering/release/contracts/product-release.js'
import type { ReleaseCombination } from '../../../../../engineering/release/contracts/release-combination.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { createProductRelease, selectProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { mergeMirroredCatalog } from '../../../../../engineering/release/src/registry-mirror-sync.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import {
  assertEnvironmentDeploymentAllowed,
  dynamicPluginCatalogFromReleases,
  resolveRuntimeEnvironmentPlugins,
} from '../../../../applications/deployment/src/environment-plugins.js'
import { isolateInstallations } from '../../../../applications/deployment/src/delivery/installation-isolation.js'
import { bootstrapInstallPlan } from '../../../../applications/deployment/src/runtime/bootstrap-install-plan.js'
import { analyzeDeploymentPlan, createDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'

const REGISTRY = 'https://registry.example.com/npm/'
const SOURCE_COMMIT = 'a'.repeat(40)
const BUILT_AT = '2026-12-20T00:00:00.000Z'
const CREATED_AT = '2026-12-27T00:00:00.000Z'

function catalogRelease(
  componentId: string,
  version: string,
  extra: Partial<ReleaseManifest> = {},
): ReleaseManifest {
  const pkgName = `@icode-teams/component-${componentId}`
  const payloadSha = createHash('sha256').update(`${componentId}@${version}:${extra.publisher ?? 'icode-teams-official'}:${extra.hostApi ?? '5'}`).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(`${pkgName}@${version}:${payloadSha}`).digest('base64')}`
  const base: ReleaseManifest = {
    componentId,
    version,
    type: 'feature',
    hostApi: '5',
    publisher: 'icode-teams-official',
    artifact: 'artifact.json',
    size: 256,
    sha256: payloadSha,
    builtAt: BUILT_AT,
    dependencies: [],
    source: { ref: 'refs/heads/main', commit: SOURCE_COMMIT },
    ...extra,
  }
  const snapshot = releaseSnapshotBytes(base)
  return {
    ...base,
    npmArtifact: {
      registry: REGISTRY,
      name: pkgName,
      version,
      integrity,
      tarball: `${REGISTRY}${pkgName}/-/component-${componentId}-${version}.tgz`,
      releaseFormat: 2,
      description: {
        sha256: createHash('sha256').update(snapshot).digest('hex'),
        size: snapshot.length,
      },
    },
  }
}

function makeCombination(
  releases: ReleaseManifest[],
  options: { createdAt: string; scope: string; version?: string; extraMembers?: ReleaseCombination['members'] },
): ReleaseCombination {
  const body: Omit<ReleaseCombination, 'id'> = {
    schemaVersion: 2,
    ...(options.version ? { version: options.version } : {}),
    scope: options.scope,
    source: { ref: 'refs/heads/main', commit: SOURCE_COMMIT },
    operationKey: sha256(Buffer.from(`${options.scope}:${options.version ?? ''}:${options.createdAt}`)),
    createdAt: options.createdAt,
    projectDefault: false,
    runtimes: [],
    members: [
      ...releases.map(rel => ({
        componentId: rel.componentId,
        version: rel.version,
        sha256: rel.sha256,
        metadataSha256: releaseMetadataSha256(rel),
        source: rel.source!,
        builtAt: rel.builtAt!,
        hostApi: rel.hostApi,
        dependencies: rel.dependencies ?? [],
        ...(rel.npmArtifact ? { npmArtifact: structuredClone(rel.npmArtifact) } : {}),
      })),
      ...(options.extraMembers ?? []),
    ],
  }
  return { ...body, id: combinationId(body) }
}

function installedComponent(release: ReleaseManifest): ComponentState {
  return {
    id: release.componentId,
    type: release.type === 'platform' || release.type === 'skill' ? release.type : 'feature',
    version: release.version,
    hostApi: release.hostApi,
    ...(release.uiApi !== undefined ? { uiApi: release.uiApi } : {}),
    health: 'healthy',
    dependencies: release.dependencies ?? [],
    installation: {
      version: release.version,
      digest: release.sha256,
      artifactSha256: release.sha256,
      enabled: true,
    },
  }
}

function officialReleaseSet(version: string) {
  const platformReleases = clientPlatformIds.map(id =>
    catalogRelease(id, version, {
      type: 'platform',
      hostApi: 'component-v1',
      ...(id === 'client-cli'
        ? { supportedUiApis: ['9', '10', '11', '12', '13'] }
        : id === 'client-core' || id === 'client-ui' || id === 'client-installer' || id === 'client-web-gateway'
          ? { supportedUiApis: ['5', '6', '7', '8', '9', '10', '11', '12', '13'] }
          : {}),
      ...(id === 'client-core' || id === 'client-web-gateway' ? { clientHostContractVersion: 1 } : {}),
      ...(id === 'client-installer' ? { windowsEnvHelperProtocol: 1 } : {}),
    }),
  )
  const controlHost = catalogRelease('control-host', version, { type: 'platform', hostApi: 'server-host-v1' })
  const businessHost = catalogRelease('business-host', version, { type: 'platform', hostApi: 'server-host-v1' })
  const accountServer = catalogRelease('account-access-server', version, {
    type: 'feature',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    businessScope: { id: 'account-access', role: 'server', owner: 'icode-teams/official' },
  })
  const accountClient = catalogRelease('account-access', version, {
    type: 'feature',
    hostApi: '6',
    uiApi: '8',
    sourceKind: 'teams',
    businessScope: { id: 'account-access', role: 'client', owner: 'icode-teams/official' },
    dependencies: [{ componentId: 'account-access-server', range: `>=${version} <${Number(version.split('.')[0]) + 1}.0.0-0`, host: 'service' }],
    clientInstall: { default: true, capabilities: ['account'] },
    hostContracts: ['host-identity', 'remote-delegation:account'],
  })
  const bootstrapBytes = { size: 256, sha256: sha256(Buffer.from(`bootstrap-transport-${version}`)) }
  const bom = {
    product: 'icode-teams-client',
    version,
    components: clientPlatformIds.map(componentId => ({ componentId, version })),
    bootstrap: { hostApis: ['5', '6'], requiredCapabilities: ['account'], requiredRuntimes: [] },
  }
  const bootstrapDoc = {
    schemaVersion: 1,
    version,
    maturity: 'stable',
    bom,
    nodeVersion: '24.14.1',
    platforms: {
      'linux-x64': {
        files: {
          'app.tar.gz': bootstrapBytes,
          'runtime.tar.gz': bootstrapBytes,
          'SHA256SUMS.txt': bootstrapBytes,
        },
      },
    },
  }
  const clientReleases = [...platformReleases, accountClient]
  const serverReleases = [controlHost, businessHost, accountServer]
  const platformDigest = sha256(Buffer.from(JSON.stringify(bom)))
  const bootstrapDigest = sha256(Buffer.from(JSON.stringify(bootstrapDoc)))
  const installation = makeCombination(clientReleases, {
    createdAt: BUILT_AT,
    scope: 'client-full',
    version,
    extraMembers: [
      {
        componentId: 'platform',
        version,
        sha256: platformDigest,
        metadataSha256: platformDigest,
        source: { ref: 'refs/heads/main', commit: SOURCE_COMMIT },
        builtAt: BUILT_AT,
        hostApi: 'package-v1',
        dependencies: [],
      },
      {
        componentId: 'bootstrap',
        version,
        sha256: bootstrapDigest,
        metadataSha256: bootstrapDigest,
        source: { ref: 'refs/heads/main', commit: SOURCE_COMMIT },
        builtAt: BUILT_AT,
        hostApi: 'package-v1',
        dependencies: [],
      },
    ],
  })
  const clientProduct = createProductRelease('client', version, clientReleases, BUILT_AT, {
    combination: installation,
    assemblyInputSha256: sha256(Buffer.from(`assembly-${version}`)),
    source: { ref: 'refs/heads/main', commit: SOURCE_COMMIT },
  })
  const serverProduct = createProductRelease('server', version, serverReleases, BUILT_AT)
  return {
    platformReleases,
    controlHost,
    businessHost,
    accountServer,
    accountClient,
    clientReleases,
    serverReleases,
    allReleases: [...clientReleases, ...serverReleases],
    bom,
    bootstrapDoc,
    bootstrapBytes,
    clientProduct,
    serverProduct,
  }
}

caseTest('merging an official v3 catalog onto a local enterprise registry preserves private plugin releases, features, and combinations', {
  category: 'unit',
  reason: 'Verifies offline catalog import via mergeMirroredCatalog never drops or mutates enterprise-owned private plugins.',
}, () => {
  const v2 = officialReleaseSet('2.0.0')
  const v3 = officialReleaseSet('3.0.0')
  const corpHelloClient = catalogRelease('corp-hello', '1.0.0', {
    type: 'feature',
    hostApi: '6',
    uiApi: '8',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    businessScope: { id: 'corp-hello', role: 'client', owner: 'corp/plugins' },
    dependencies: [
      { componentId: 'account-access', range: '>=2.0.0 <4.0.0-0' },
      { componentId: 'corp-hello-server', range: '>=1.0.0 <2.0.0-0', host: 'service' },
    ],
    clientInstall: { default: true, capabilities: [] },
  })
  const corpHelloServer = catalogRelease('corp-hello-server', '1.0.0', {
    type: 'feature',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    businessScope: { id: 'corp-hello', role: 'server', owner: 'corp/plugins' },
    dependencies: [{ componentId: 'account-access-server', range: '>=2.0.0 <4.0.0-0', host: 'service' }],
  })
  const corpCombination = makeCombination([v2.accountClient, v2.accountServer, corpHelloClient, corpHelloServer], {
    createdAt: '2026-12-21T00:00:00.000Z',
    scope: 'corp-private',
  })
  const corpFeature = {
    featureId: 'corp-hello',
    version: '1.0.0',
    contract: { artifact: 'contract.json', sha256: sha256(Buffer.from('corp-hello-contract')) },
  }

  const localCatalogV2: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '2'.repeat(64),
    releases: {
      ...Object.fromEntries(v2.allReleases.map(rel => [rel.componentId, { [rel.version]: rel }])),
      'corp-hello': { '1.0.0': corpHelloClient },
      'corp-hello-server': { '1.0.0': corpHelloServer },
    },
    platform: { '2.0.0': v2.bom },
    bootstrap: { '2.0.0': v2.bootstrapDoc },
    features: { 'corp-hello': { '1.0.0': corpFeature } },
    combinations: {
      [v2.clientProduct.id]: v2.clientProduct,
      [v2.serverProduct.id]: v2.serverProduct,
      [corpCombination.id]: corpCombination,
    },
  }

  const officialCatalogV3: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '3'.repeat(64),
    releases: Object.fromEntries(v3.allReleases.map(rel => [rel.componentId, { [rel.version]: rel }])),
    platform: { '3.0.0': v3.bom },
    bootstrap: { '3.0.0': v3.bootstrapDoc },
    features: {},
    combinations: {
      [v3.clientProduct.id]: v3.clientProduct,
      [v3.serverProduct.id]: v3.serverProduct,
    },
  }

  const { merged, added, preservedLocalComponents } = mergeMirroredCatalog(localCatalogV2, officialCatalogV3)
  checkedCatalog(merged)

  assert.deepEqual(preservedLocalComponents, ['corp-hello', 'corp-hello-server'])
  assert.equal(added.releases, v3.allReleases.length)
  assert.equal(added.combinations, 2)
  assert.deepEqual(merged.releases['corp-hello']?.['1.0.0'], corpHelloClient)
  assert.deepEqual(merged.releases['corp-hello-server']?.['1.0.0'], corpHelloServer)
  assert.deepEqual(merged.features['corp-hello']?.['1.0.0'], corpFeature)
  assert.deepEqual(merged.combinations[corpCombination.id], corpCombination)
  assert.equal(selectProductRelease(merged, 'client')?.version, '3.0.0')
  assert.equal(selectProductRelease(merged, 'server')?.version, '3.0.0')
})

caseTest('official v2 to v3 server, client, bootstrap, and npm-market upgrades retain enabled private plugins alongside upgraded official components', {
  category: 'unit',
  reason: 'Verifies environment plugin resolution, deployment planning, product verification, bootstrap installation, and npm-market coexistence across an official v2 to v3 upgrade.',
}, async () => {
  const v2 = officialReleaseSet('2.0.0')
  const v3 = officialReleaseSet('3.0.0')
  const corpHelloClient = catalogRelease('corp-hello', '1.0.0', {
    type: 'feature',
    hostApi: '6',
    uiApi: '8',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    businessScope: { id: 'corp-hello', role: 'client', owner: 'corp/plugins' },
    dependencies: [
      { componentId: 'account-access', range: '>=2.0.0 <4.0.0-0' },
      { componentId: 'corp-hello-server', range: '>=1.0.0 <2.0.0-0', host: 'service' },
    ],
    clientInstall: { default: true, capabilities: [] },
  })
  const corpHelloServer = catalogRelease('corp-hello-server', '1.0.0', {
    type: 'feature',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    businessScope: { id: 'corp-hello', role: 'server', owner: 'corp/plugins' },
    dependencies: [{ componentId: 'account-access-server', range: '>=2.0.0 <4.0.0-0', host: 'service' }],
  })
  const mergedReleases = [...v2.allReleases, ...v3.allReleases, corpHelloClient, corpHelloServer]
  const environmentPolicy = {
    defaults: ['account-access', 'corp-hello'],
    disabled: [],
    config: { 'corp-hello': { endpoint: 'https://corp.example.com/api' } },
    secrets: { 'corp-hello-server': { apiKey: 'corp-secret-value' } },
  }

  const dynamicCatalog = dynamicPluginCatalogFromReleases(mergedReleases)
  assert.ok(dynamicCatalog.some(entry => entry.id === 'corp-hello' && entry.client === 'corp-hello' && entry.service === 'corp-hello-server'))
  const resolved = resolveRuntimeEnvironmentPlugins(environmentPolicy, mergedReleases)
  assert.deepEqual(resolved.retiredPluginIds, [])
  assert.ok(resolved.defaultComponents.includes('corp-hello'))
  assert.ok(resolved.defaultComponents.includes('corp-hello-server'))
  assert.ok(resolved.defaultClientComponents.includes('corp-hello'))
  assert.ok(resolved.defaultServiceComponents.includes('corp-hello-server'))

  const serverInstalled = [...v2.serverReleases, corpHelloServer].map(installedComponent)
  const clientInstalled = [...v2.clientReleases, corpHelloClient].map(installedComponent)
  const upgradeTargets = [...v3.serverReleases, ...v3.clientReleases].map(rel => ({ componentId: rel.componentId, version: rel.version }))
  const baselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: serverInstalled },
      { nodeId: 'client-1', role: 'client', platform: 'linux', components: clientInstalled },
    ],
    mergedReleases,
    mergedReleases,
    new Set(),
    new Set(upgradeTargets.map(item => `${item.componentId}@${item.version}`)),
    new Set(['client-1']),
  )

  const { plan, compatibilityWarnings } = analyzeDeploymentPlan({
    catalogRevision: '3'.repeat(64),
    releases: mergedReleases,
    baselines,
    nodeIds: ['client-1'],
    targets: upgradeTargets,
    scope: 'all',
    createdBy: 'admin',
    createdAt: CREATED_AT,
    prepareTimeoutMs: 60_000,
  })
  assert.deepEqual(compatibilityWarnings, [])
  assertEnvironmentDeploymentAllowed(plan, environmentPolicy)

  const serverPlan = plan.hosts.find(host => host.nodeId === 'server')!
  const retainedServerPrivate = serverPlan.components.find(item => item.release.componentId === 'corp-hello-server')
  assert.ok(retainedServerPrivate)
  assert.equal(retainedServerPrivate.enabled, true)
  assert.equal(retainedServerPrivate.change, false)
  assert.equal(retainedServerPrivate.release.version, '1.0.0')
  assert.equal(serverPlan.components.find(item => item.release.componentId === 'business-host')?.release.version, '3.0.0')
  assert.equal(serverPlan.components.find(item => item.release.componentId === 'account-access-server')?.release.version, '3.0.0')

  const clientPlan = plan.hosts.find(host => host.nodeId === 'client-1')!
  const retainedClientPrivate = clientPlan.components.find(item => item.release.componentId === 'corp-hello')
  assert.ok(retainedClientPrivate)
  assert.equal(retainedClientPrivate.enabled, true)
  assert.equal(retainedClientPrivate.change, false)
  assert.equal(retainedClientPrivate.release.version, '1.0.0')
  assert.equal(clientPlan.components.find(item => item.release.componentId === 'client-core')?.release.version, '3.0.0')
  assert.equal(clientPlan.components.find(item => item.release.componentId === 'account-access')?.release.version, '3.0.0')

  const upgradedServerStates = [...v3.serverReleases, corpHelloServer].map(installedComponent)
  const upgradedClientStates = [...v3.clientReleases, corpHelloClient].map(installedComponent)
  assert.equal(productVersionState({ release: v3.serverProduct, deploymentId: plan.id }, upgradedServerStates).status, 'verified')
  assert.equal(productVersionState({ release: v3.clientProduct, deploymentId: plan.id }, upgradedClientStates).status, 'verified')

  const telemetry = setupTelemetry({ serviceName: 'offline-coexistence-test', enabled: false })
  try {
    const strayOfficialV4Ui = catalogRelease('client-ui', '4.0.0', {
      type: 'platform',
      hostApi: 'component-v1',
      supportedUiApis: ['5', '6', '7', '8', '9', '10', '11', '12', '13'],
    })
    const installArtifacts: Record<string, { size: number }> = {
      [v3.bootstrapBytes.sha256]: { size: v3.bootstrapBytes.size },
    }
    for (const rel of [...v3.allReleases, strayOfficialV4Ui, corpHelloClient, corpHelloServer]) {
      installArtifacts[rel.sha256] = { size: rel.size! }
    }
    const bootstrapCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '4'.repeat(64),
      releases: {
        ...Object.fromEntries(v3.allReleases.map(rel => [rel.componentId, { [rel.version]: rel }])),
        'client-ui': { '3.0.0': v3.platformReleases.find(item => item.componentId === 'client-ui')!, '4.0.0': strayOfficialV4Ui },
        'corp-hello': { '1.0.0': corpHelloClient },
        'corp-hello-server': { '1.0.0': corpHelloServer },
      },
      platform: { '3.0.0': v3.bom },
      bootstrap: { '3.0.0': v3.bootstrapDoc },
      features: {},
      combinations: { [v3.clientProduct.id]: v3.clientProduct },
      install: { artifacts: installArtifacts, runtimes: [] },
    }
    const installPlan = await bootstrapInstallPlan(
      bootstrapCatalog,
      'test',
      'linux-x64',
      'https://teams.example.com',
      telemetry.observe,
      environmentPolicy,
      undefined,
      false,
      upgradedServerStates,
    )
    assert.equal(installPlan.productRelease?.id, v3.clientProduct.id)
    assert.equal(installPlan.artifacts.find(item => item.componentId === 'client-ui')?.version, '3.0.0')
    assert.equal(installPlan.artifacts.find(item => item.componentId === 'corp-hello')?.version, '1.0.0')
  } finally {
    await telemetry.shutdown()
  }

  const marketPrivatePlugin: ComponentState = {
    id: 'corp-market-hello',
    type: 'feature',
    version: '1.0.0',
    hostApi: '6',
    uiApi: '8',
    source: 'npm:https://registry.example.com/npm/@teams-group-11111111-2222-3333-4444-555555555555/corp-market-hello',
    dependencies: [{ componentId: 'account-access', range: '>=2.0.0 <4.0.0-0' }],
    health: 'healthy',
    installation: { version: '1.0.0', digest: 'e'.repeat(64), enabled: true },
  }
  const marketClientBaselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: [...v3.serverReleases].map(installedComponent) },
      { nodeId: 'client-market', role: 'client', platform: 'linux', components: [...v2.clientReleases.map(installedComponent), marketPrivatePlugin] },
    ],
    [...v2.allReleases, ...v3.allReleases],
    [...v2.allReleases, ...v3.allReleases],
    new Set(),
    new Set(v3.clientReleases.map(rel => `${rel.componentId}@${rel.version}`)),
    new Set(['client-market']),
  )
  const marketBaseline = marketClientBaselines.find(host => host.nodeId === 'client-market')!
  assert.equal(marketBaseline.isolated, undefined)
  assert.equal(marketBaseline.localPlugins?.length, 1)
  assert.equal(marketBaseline.localPlugins![0]!.componentId, 'corp-market-hello')
  const marketUpgradePlan = createDeploymentPlan({
    catalogRevision: '5'.repeat(64),
    releases: [...v2.allReleases, ...v3.allReleases],
    baselines: marketClientBaselines,
    nodeIds: ['client-market'],
    targets: v3.clientReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
    scope: 'client',
    createdBy: 'admin',
    createdAt: CREATED_AT,
    prepareTimeoutMs: 60_000,
  })
  const marketHost = marketUpgradePlan.hosts.find(host => host.nodeId === 'client-market')!
  assert.ok(marketHost)
  assert.equal(marketHost.components.find(item => item.release.componentId === 'client-core')?.release.version, '3.0.0')
})

caseTest('incompatible private plugins fail explicitly on v3 upgrades for hostApi and dependency mismatches', {
  category: 'unit',
  reason: 'Verifies incompatible preserved private plugins never silently drop or pass planning when official platform or plugins upgrade to v3.',
}, async () => {
  const v2 = officialReleaseSet('2.0.0')
  const v3 = officialReleaseSet('3.0.0')

  const incompatibleServerDep = catalogRelease('corp-hello-server', '1.0.0', {
    type: 'feature',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    dependencies: [{ componentId: 'account-access-server', range: '>=2.0.0 <3.0.0-0', host: 'service' }],
  })
  const serverDepReleases = [...v2.allReleases, ...v3.allReleases, incompatibleServerDep]
  const serverDepBaselines = isolateInstallations(
    [{ nodeId: 'server', role: 'server', components: [...v2.serverReleases, incompatibleServerDep].map(installedComponent) }],
    serverDepReleases,
    serverDepReleases,
    new Set(),
    new Set(v3.serverReleases.map(rel => `${rel.componentId}@${rel.version}`)),
  )
  assert.throws(() => createDeploymentPlan({
    catalogRevision: '6'.repeat(64),
    releases: serverDepReleases,
    baselines: serverDepBaselines,
    nodeIds: [],
    targets: v3.serverReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
    scope: 'server',
    createdBy: 'admin',
    createdAt: CREATED_AT,
    prepareTimeoutMs: 60_000,
  }), /corp-hello-server@1\.0\.0 requires account-access-server@>=2\.0\.0 <3\.0\.0-0/)

  const incompatibleClientDep = catalogRelease('corp-hello', '1.0.0', {
    type: 'feature',
    hostApi: '6',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    dependencies: [{ componentId: 'account-access', range: '>=2.0.0 <3.0.0-0' }],
    clientInstall: { default: true, capabilities: [] },
  })
  const clientDepReleases = [...v2.allReleases, ...v3.allReleases, incompatibleClientDep]
  const clientDepBaselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: v3.serverReleases.map(installedComponent) },
      { nodeId: 'client-1', role: 'client', platform: 'linux', components: [...v2.clientReleases, incompatibleClientDep].map(installedComponent) },
    ],
    clientDepReleases,
    clientDepReleases,
    new Set(),
    new Set(v3.clientReleases.map(rel => `${rel.componentId}@${rel.version}`)),
    new Set(['client-1']),
  )
  assert.throws(() => createDeploymentPlan({
    catalogRevision: '7'.repeat(64),
    releases: clientDepReleases,
    baselines: clientDepBaselines,
    nodeIds: ['client-1'],
    targets: v3.clientReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
    scope: 'client',
    createdBy: 'admin',
    createdAt: CREATED_AT,
    prepareTimeoutMs: 60_000,
  }), /corp-hello@1\.0\.0 requires account-access@>=2\.0\.0 <3\.0\.0-0/)

  const unsupportedClientHostApi = catalogRelease('corp-hello', '1.0.0', {
    type: 'feature',
    hostApi: '7',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
    dependencies: [{ componentId: 'account-access', range: '>=2.0.0 <4.0.0-0' }],
  })
  const unsupportedClientReleases = [...v2.allReleases, ...v3.allReleases, unsupportedClientHostApi]
  const unsupportedClientBaselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: v3.serverReleases.map(installedComponent) },
      { nodeId: 'client-1', role: 'client', platform: 'linux', components: [...v2.clientReleases, unsupportedClientHostApi].map(installedComponent) },
    ],
    unsupportedClientReleases,
    unsupportedClientReleases,
    new Set(),
    new Set(v3.clientReleases.map(rel => `${rel.componentId}@${rel.version}`)),
    new Set(['client-1']),
  )
  for (const mode of [undefined, 'version' as const]) {
    assert.throws(() => createDeploymentPlan({
      catalogRevision: '8'.repeat(64),
      releases: unsupportedClientReleases,
      baselines: unsupportedClientBaselines,
      nodeIds: ['client-1'],
      targets: v3.clientReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
      scope: 'client',
      ...(mode ? { clientValidationMode: mode } : {}),
      createdBy: 'admin',
      createdAt: CREATED_AT,
      prepareTimeoutMs: 60_000,
    }), /unsupported host API: corp-hello\/7/)
  }

  const unsupportedServerHostApi = catalogRelease('corp-hello-server', '1.0.0', {
    type: 'feature',
    hostApi: 'server-v6',
    sourceKind: 'teams',
    publisher: '@teams-private-corp/plugins',
  })
  const unsupportedServerReleases = [...v2.allReleases, ...v3.allReleases, unsupportedServerHostApi]
  const unsupportedServerBaselines = isolateInstallations(
    [{ nodeId: 'server', role: 'server', components: [...v2.serverReleases, unsupportedServerHostApi].map(installedComponent) }],
    unsupportedServerReleases,
    unsupportedServerReleases,
    new Set(),
    new Set(v3.serverReleases.map(rel => `${rel.componentId}@${rel.version}`)),
  )
  assert.throws(() => createDeploymentPlan({
    catalogRevision: '9'.repeat(64),
    releases: unsupportedServerReleases,
    baselines: unsupportedServerBaselines,
    nodeIds: [],
    targets: v3.serverReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
    scope: 'server',
    createdBy: 'admin',
    createdAt: CREATED_AT,
    prepareTimeoutMs: 60_000,
  }), /unsupported host API: corp-hello-server\/server-v6/)

  const badMarketHostApi: ComponentState = {
    id: 'corp-market-hello',
    type: 'feature',
    version: '1.0.0',
    hostApi: '99',
    source: 'npm:https://registry.example.com/npm/@teams-group-11111111-2222-3333-4444-555555555555/corp-market-hello',
    dependencies: [],
    health: 'healthy',
    installation: { version: '1.0.0', digest: 'f'.repeat(64), enabled: true },
  }
  const badMarketDep: ComponentState = {
    ...badMarketHostApi,
    hostApi: '6',
    dependencies: [{ componentId: 'account-access', range: '>=2.0.0 <3.0.0-0' }],
  }
  for (const [plugin, pattern] of [
    [badMarketHostApi, /corp-market-hello.*hostApi/],
    [badMarketDep, /corp-market-hello.*account-access/],
  ] as const) {
    const marketBaselines = isolateInstallations(
      [
        { nodeId: 'server', role: 'server', components: v3.serverReleases.map(installedComponent) },
        { nodeId: 'client-market', role: 'client', platform: 'linux', components: [...v2.clientReleases.map(installedComponent), plugin] },
      ],
      [...v2.allReleases, ...v3.allReleases],
      [...v2.allReleases, ...v3.allReleases],
      new Set(),
      new Set(v3.clientReleases.map(rel => `${rel.componentId}@${rel.version}`)),
      new Set(['client-market']),
    )
    assert.throws(() => createDeploymentPlan({
      catalogRevision: 'a'.repeat(64),
      releases: [...v2.allReleases, ...v3.allReleases],
      baselines: marketBaselines,
      nodeIds: ['client-market'],
      targets: v3.clientReleases.map(rel => ({ componentId: rel.componentId, version: rel.version })),
      scope: 'client',
      createdBy: 'admin',
      createdAt: CREATED_AT,
      prepareTimeoutMs: 60_000,
    }), pattern)
  }

  const telemetry = setupTelemetry({ serviceName: 'offline-coexistence-mismatch', enabled: false })
  try {
    const installArtifacts: Record<string, { size: number }> = {
      [v3.bootstrapBytes.sha256]: { size: v3.bootstrapBytes.size },
    }
    for (const rel of [...v3.allReleases, incompatibleClientDep]) {
      installArtifacts[rel.sha256] = { size: rel.size! }
    }
    const incompatibleBootstrapCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: 'b'.repeat(64),
      releases: {
        ...Object.fromEntries(v3.allReleases.map(rel => [rel.componentId, { [rel.version]: rel }])),
        'corp-hello': { '1.0.0': incompatibleClientDep },
      },
      platform: { '3.0.0': v3.bom },
      bootstrap: { '3.0.0': v3.bootstrapDoc },
      features: {},
      combinations: { [v3.clientProduct.id]: v3.clientProduct },
      install: { artifacts: installArtifacts, runtimes: [] },
    }
    await assert.rejects(
      bootstrapInstallPlan(
        incompatibleBootstrapCatalog,
        'test',
        'linux-x64',
        'https://teams.example.com',
        telemetry.observe,
        { defaults: ['account-access', 'corp-hello'], disabled: [], config: {} },
        undefined,
        false,
        v3.serverReleases.map(installedComponent),
      ),
      /corp-hello@1\.0\.0 requires account-access@>=2\.0\.0 <3\.0\.0-0/,
    )
  } finally {
    await telemetry.shutdown()
  }
})
