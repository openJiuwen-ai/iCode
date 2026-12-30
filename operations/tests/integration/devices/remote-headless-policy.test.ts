// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { admitRemoteRuntimeManifestCatalog } from '../../../../console/src/assembly/deployment.js'
import { createRemoteRuntimeManifestRoutes } from '../../../devices/src/routes/remote-runtime-manifest.js'
import { selectProductRelease } from '../../../../engineering/release/src/product-release.js'
import { signedArchiveUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { createServer } from 'node:http'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { verifyArchiveUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { createProductRelease } from '../../../../engineering/release/src/product-release.js'
import { combinationId, releaseMetadataSha256, releaseSnapshotBytes } from '../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { fixtureRelease } from '../../../../engineering/tests/support/release/main-candidate.js'
import type { RemoteRuntimeManifestResponse } from '../../../../framework/shared/remote-tunnel/contracts/tunnel.js'
import type { AttachedEndpointSummary, HeartbeatResponse, NodeRegistration, NodeState } from '../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds, checkedAttachedEndpoints, REMOTE_HEADLESS_ROLLOUT_ERROR } from '../../../devices/src/remote-headless.js'
import { ordinaryMainClients } from '../../../applications/deployment/main-clients.js'
import { createMainClientUpdateBatch, createMainRolloutBatch } from '../../../applications/deployment/src/main-rollout-batch.js'
import { fixtureCurrentMainCandidate } from '../../../../engineering/tests/support/release/main-candidate.js'
import { clientPage, eligiblePushNodes, selectableClientIds } from '../../../../console/src/ui/pages/clients/model.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function buildClientReleases(version: string) {
  const releases: ReleaseManifest[] = clientPlatformIds.map((componentId, index) => fixtureRelease(componentId, version, [], {
    type: 'platform',
    hostApi: 'component-v1',
    sha256: hash(`platform:${componentId}:${version}:${index}`),
    size: 1024 + index,
    clientUpdateProtocol: ['client-core', 'client-daemon', 'client-web-gateway'].includes(componentId) ? 1 : undefined,
  }))
  const linuxPlugin: ReleaseManifest = {
    ...fixtureRelease('remote-linux-tool', version, [], {
      type: 'feature',
      hostApi: '6',
      sha256: hash(`feature:remote-linux-tool:${version}`),
      size: 2048,
    }),
    sourceKind: 'teams',
    runtimePlatform: 'linux-x64',
    signature: 'sig-linux-x64',
  }
  const pureJsLinuxPlugin: ReleaseManifest = {
    ...fixtureRelease('remote-pure-js-tool', version, [], {
      type: 'feature',
      hostApi: '6',
      sha256: hash(`feature:remote-pure-js-tool:${version}`),
      size: 1536,
    }),
    sourceKind: 'teams',
    clientInstall: { default: true, capabilities: [] },
    signature: 'sig-pure-js',
  }
  const x64OnlyPlugin: ReleaseManifest = {
    ...pureJsLinuxPlugin,
    componentId: 'remote-x64-only',
    sha256: hash(`feature:remote-x64-only:${version}`),
    clientInstall: { default: true, platforms: ['linux-x64'], capabilities: [] },
  }
  const linuxArm64Plugin: ReleaseManifest = {
    ...fixtureRelease('remote-linux-arm64-tool', version, [], {
      type: 'feature',
      hostApi: '6',
      sha256: hash(`feature:remote-linux-arm64-tool:${version}`),
      size: 2048,
    }),
    sourceKind: 'teams',
    runtimePlatform: 'linux-arm64',
    clientInstall: { default: true, platforms: ['linux-arm64'], capabilities: [] },
    signature: 'sig-linux-arm64',
  }
  const darwinOnlyPlugin: ReleaseManifest = {
    ...fixtureRelease('macos-only-tool', version, [], {
      type: 'feature',
      hostApi: '6',
      sha256: hash(`feature:macos-only-tool:${version}`),
      size: 512,
    }),
    sourceKind: 'teams',
    runtimePlatform: 'darwin-arm64',
  }
  return [...releases, linuxPlugin, pureJsLinuxPlugin, x64OnlyPlugin, linuxArm64Plugin, darwinOnlyPlugin]
}

function buildCatalogFixture(): { catalog: ReleaseCatalogSnapshot; releases200: ReleaseManifest[]; product200Id: string } {
  const releases200 = buildClientReleases('2.0.0')
  const bootstrapVersion200 = '2.0.0'
  const nodeRuntimeSha200 = hash('node-runtime:linux-x64:2.0.0')
  const nodeRuntimeArm64Sha200 = hash('node-runtime:linux-arm64:2.0.0')
  const bootstrapMember = {
    componentId: 'bootstrap',
    version: bootstrapVersion200,
    sha256: hash('bootstrap-manifest:2.0.0'),
    metadataSha256: hash('bootstrap-meta:2.0.0'),
    source: { ref: 'main', commit: 'c'.repeat(40) },
    builtAt: '2026-11-16T00:00:00Z',
    hostApi: 'bootstrap-v1',
    dependencies: [],
  }
  const legacyBootstrapVersion = '1.9.0'
  const legacyBootstrapMember = {
    componentId: 'bootstrap',
    version: legacyBootstrapVersion,
    sha256: hash('bootstrap-manifest:1.9.0'),
    metadataSha256: hash('bootstrap-meta:1.9.0'),
    source: { ref: 'main', commit: 'c'.repeat(40) },
    builtAt: '2026-11-15T00:00:00Z',
    hostApi: 'bootstrap-v1',
    dependencies: [],
  }
  const baseCombination200 = {
    schemaVersion: 2 as const,
    source: { ref: 'main', commit: 'c'.repeat(40) },
    scope: 'client-product',
    operationKey: hash('op-2.0.0'),
    projectDefault: false,
    createdAt: '2026-11-16T00:00:00Z',
    members: [bootstrapMember],
    runtimes: [
      {
        componentId: 'chrys-engine' as const,
        platform: 'linux-x64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-linux-x64.tar.gz',
        size: 4096,
        sha256: hash('runtime:linux-x64:2.0.0'),
      },
      {
        componentId: 'chrys-engine' as const,
        platform: 'darwin-arm64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-darwin-arm64.tar.gz',
        size: 4096,
        sha256: hash('runtime:darwin-arm64:2.0.0'),
      },
      {
        componentId: 'chrys-engine' as const,
        platform: 'win32-x64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-win32-x64.zip',
        size: 4096,
        sha256: hash('runtime:win32-x64:2.0.0'),
      },
    ],
  }
  const product200 = createProductRelease('client', '2.0.0', releases200, '2026-11-16T00:00:00Z', {
    combination: { ...baseCombination200, id: combinationId(baseCombination200) },
    assemblyInputSha256: hash('assembly-2.0.0'),
    source: baseCombination200.source,
  })

  const releases210 = buildClientReleases('2.1.0').map(release =>
    release.componentId === 'client-core' ? { ...release, runtimePlatform: 'darwin-arm64' } : release,
  )
  const baseCombination210 = {
    schemaVersion: 2 as const,
    source: { ref: 'main', commit: 'c'.repeat(40) },
    scope: 'client-product',
    operationKey: hash('op-2.1.0'),
    projectDefault: false,
    createdAt: '2026-11-17T00:00:00Z',
    members: [bootstrapMember],
    runtimes: [],
  }
  const product210 = createProductRelease('client', '2.1.0', releases210, '2026-11-17T00:00:00Z', {
    combination: { ...baseCombination210, id: combinationId(baseCombination210) },
    assemblyInputSha256: hash('assembly-2.1.0'),
    source: baseCombination210.source,
  })

  const releases190 = buildClientReleases('1.9.0')
  const baseCombination190 = {
    schemaVersion: 2 as const,
    source: { ref: 'main', commit: 'c'.repeat(40) },
    scope: 'client-product',
    operationKey: hash('op-1.9.0'),
    projectDefault: false,
    createdAt: '2026-11-15T00:00:00Z',
    members: [legacyBootstrapMember],
    runtimes: [],
  }
  const product190 = createProductRelease('client', '1.9.0', releases190, '2026-11-15T00:00:00Z', {
    combination: { ...baseCombination190, id: combinationId(baseCombination190) },
    assemblyInputSha256: hash('assembly-1.9.0'),
    source: baseCombination190.source,
  })

  const catalogReleases: Record<string, Record<string, ReleaseManifest>> = {}
  for (const release of [...releases190, ...releases200, ...releases210]) {
    catalogReleases[release.componentId] ??= {}
    catalogReleases[release.componentId]![release.version] = release
  }

  const catalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: sha256(Buffer.from('remote-headless-catalog-fixture')),
    releases: catalogReleases,
    platform: {},
    bootstrap: {
      [legacyBootstrapVersion]: {
        schemaVersion: 1,
        version: legacyBootstrapVersion,
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': {
                sha256: hash('node-runtime:linux-x64:1.9.0'),
                size: 8192,
              },
            },
          },
        },
      },
      [bootstrapVersion200]: {
        schemaVersion: 1,
        version: bootstrapVersion200,
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': {
                sha256: nodeRuntimeSha200,
                size: 8192,
              },
            },
          },
          'linux-arm64': {
            files: {
              'runtime.tar.gz': {
                sha256: nodeRuntimeArm64Sha200,
                size: 8192,
              },
            },
          },
        },
      },
    },
    features: {},
    combinations: {
      [product190.id]: product190,
      [product200.id]: product200,
      [product210.id]: product210,
    },
  }
  return { catalog, releases200, product200Id: product200.id }
}

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
  return { status: response.status, body: await response.json() as T }
}

caseTest('remote headless heartbeat validation, suppression, rollout 409 rejection, and runtime manifest contract', {
  category: 'harness',
  reason: 'Exercises real Control HTTP routes, persistence, push policy enforcement, and signed cross-platform runtime manifest resolution against an isolated in-process Control server.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-headless-policy-'))
  const archiveDir = join(root, 'archive')
  await mkdir(archiveDir, { recursive: true })
  const signingKey = randomBytes(32).toString('base64url')
  const enrollmentToken = 'enroll-remote-headless-test'
  const { catalog, releases200 } = buildCatalogFixture()
  const serverOptions = {
    dataFile: join(root, 'control.json'),
    enrollmentToken,
    artifactArchiveDir: archiveDir,
    artifactArchiveOrigin: 'https://artifacts.example',
    artifactArchiveSigningKey: signingKey,
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    initialAdmin: { username: 'admin', password: 'admin-password' },
    localReleaseSource: {
      catalog: async () => structuredClone(catalog),
      artifact: async () => Buffer.from('artifact-bytes'),
    },
  }
  let app = await createTeamsServer(serverOptions)
  try {
    const login = await apiJson<{ accessToken: string }>(`${app.url}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    })
    assert.equal(login.status, 200)
    const adminAuth = { authorization: `Bearer ${login.body.accessToken}` }

    const enrollDesktop = await apiJson<NodeRegistration>(`${app.url}/api/nodes/enroll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollmentToken}` },
      body: JSON.stringify({ hostname: 'mac-desktop-hub', platform: 'darwin' }),
    })
    assert.equal(enrollDesktop.status, 201)
    const desktopNode = enrollDesktop.body
    const desktopAuth = { authorization: `Bearer ${desktopNode.credential}` }

    const enrollHeadless = await apiJson<NodeRegistration>(`${app.url}/api/nodes/enroll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollmentToken}` },
      body: JSON.stringify({ hostname: 'linux-headless-container', platform: 'linux' }),
    })
    assert.equal(enrollHeadless.status, 201)
    const headlessNode = enrollHeadless.body
    const headlessAuth = { authorization: `Bearer ${headlessNode.credential}` }

    const nowIso = new Date().toISOString()
    const validAttached: AttachedEndpointSummary = {
      endpointId: 'dev-container-1',
      name: 'Dev Container',
      hostname: 'linux-dev-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: desktopNode.nodeId,
      remoteInstanceId: 'inst-001',
      version: '2.0.0',
      health: 'healthy',
      connected: true,
      lastSeenAt: nowIso,
    }

    const desktopHb = await apiJson<HeartbeatResponse>(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: desktopAuth,
      body: JSON.stringify({
        nodeId: desktopNode.nodeId,
        hostname: 'mac-desktop-hub',
        platform: 'darwin',
        runtimeMode: 'standard',
        clientUpdateOwner: 'daemon',
        clientUpdateProtocol: 1,
        attachedEndpoints: [validAttached],
        components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }],
      }),
    })
    assert.equal(desktopHb.status, 200)

    const nodesRes = await apiJson<NodeState[]>(`${app.url}/api/nodes`, { headers: adminAuth })
    assert.equal(nodesRes.status, 200)
    const persistedDesktop = nodesRes.body.find(node => node.id === desktopNode.nodeId)
    assert.ok(persistedDesktop)
    assert.equal(persistedDesktop.runtimeMode, 'standard')
    assert.equal(persistedDesktop.clientUpdateOwner, 'daemon')
    assert.deepEqual(persistedDesktop.attachedEndpoints, [validAttached])

    const malformedCases: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: 'mismatched hostNodeId', patch: { attachedEndpoints: [{ ...validAttached, hostNodeId: 'wrong-host' }] } },
      { label: 'wrong runtimeMode', patch: { attachedEndpoints: [{ ...validAttached, runtimeMode: 'standard' }] } },
      { label: 'wrong clientUpdateOwner', patch: { attachedEndpoints: [{ ...validAttached, clientUpdateOwner: 'daemon' }] } },
      { label: 'invalid endpointId (local)', patch: { attachedEndpoints: [{ ...validAttached, endpointId: 'local' }] } },
      { label: 'invalid endpointId chars', patch: { attachedEndpoints: [{ ...validAttached, endpointId: 'BAD ID!' }] } },
      { label: 'over 64 endpoints', patch: { attachedEndpoints: Array.from({ length: 65 }, (_, i) => ({ ...validAttached, endpointId: `ep-${i}` })) } },
      { label: 'invalid root runtimeMode', patch: { runtimeMode: 'unknown-mode' } },
      { label: 'invalid root clientUpdateOwner', patch: { clientUpdateOwner: 'manual' } },
      { label: 'contradictory headless+daemon', patch: { runtimeMode: 'remote-headless', clientUpdateOwner: 'daemon' } },
    ]
    for (const bad of malformedCases) {
      const res = await apiJson<{ error: string }>(`${app.url}/api/node/heartbeat`, {
        method: 'POST',
        headers: desktopAuth,
        body: JSON.stringify({
          nodeId: desktopNode.nodeId,
          hostname: 'mac-desktop-hub',
          platform: 'darwin',
          components: [],
          ...bad.patch,
        }),
      })
      assert.equal(res.status, 400, `expected 400 for ${bad.label}, got ${res.status}: ${JSON.stringify(res.body)}`)
    }

    const queuedOp = await apiJson<{ id: string }>(`${app.url}/api/operations`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ nodeId: headlessNode.nodeId, kind: 'diagnose' }),
    })
    assert.equal(queuedOp.status, 201)

    const headlessHb = await apiJson<HeartbeatResponse>(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: headlessAuth,
      body: JSON.stringify({
        nodeId: headlessNode.nodeId,
        hostname: 'linux-headless-container',
        platform: 'linux',
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        clientUpdateProtocol: 1,
        components: [{ id: 'client-core', type: 'platform', version: '1.9.0', health: 'healthy' }],
      }),
    })
    assert.equal(headlessHb.status, 200)
    assert.equal(headlessHb.body.clientUpdateTarget, undefined)
    assert.deepEqual(headlessHb.body.desired, [])
    assert.equal(headlessHb.body.deploymentInstructions, undefined)
    assert.equal(headlessHb.body.pluginRetirements, undefined)
    assert.deepEqual(headlessHb.body.operations, [])

    const headlessRecovery = await apiJson<{ operations: unknown[] }>(`${app.url}/api/node/recovery-heartbeat`, {
      method: 'POST',
      headers: headlessAuth,
      body: JSON.stringify({ nodeId: headlessNode.nodeId }),
    })
    assert.equal(headlessRecovery.status, 200)
    assert.deepEqual(headlessRecovery.body.operations, [])

    await app.close()
    app = await createTeamsServer(serverOptions)
    const loginAfter = await apiJson<{ accessToken: string }>(`${app.url}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    })
    assert.equal(loginAfter.status, 200)
    const adminAuthAfter = { authorization: `Bearer ${loginAfter.body.accessToken}` }

    const nodesAfter = await apiJson<NodeState[]>(`${app.url}/api/nodes`, { headers: adminAuthAfter })
    assert.equal(nodesAfter.status, 200)
    assert.deepEqual(nodesAfter.body.find(node => node.id === desktopNode.nodeId)?.attachedEndpoints, [validAttached])
    assert.equal(nodesAfter.body.find(node => node.id === headlessNode.nodeId)?.runtimeMode, 'remote-headless')
    assert.equal(nodesAfter.body.find(node => node.id === headlessNode.nodeId)?.clientUpdateOwner, 'host-desktop')

    const futureExpiry = new Date(Date.now() + 3_600_000).toISOString()
    const selectionId = sha256(Buffer.from(JSON.stringify(releases200)))
    const rolloutReleases = releases200.map(release => ({
      componentId: release.componentId,
      version: release.version,
      sha256: release.sha256,
      metadataSha256: releaseMetadataSha256(release),
    }))

    for (const forbiddenTargetId of [headlessNode.nodeId, validAttached.endpointId]) {
      const updatePreview = await apiJson<{ error: string }>(`${app.url}/api/deployments/client-update-preview`, {
        method: 'POST',
        headers: adminAuthAfter,
        body: JSON.stringify({
          requestKey: hash(`update:${forbiddenTargetId}`),
          requestExpiresAt: futureExpiry,
          nodeIds: [forbiddenTargetId],
          targets: [{ componentId: 'client-core', version: '2.0.0' }],
        }),
      })
      assert.equal(updatePreview.status, 409)
      assert.equal(updatePreview.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

      const rolloutPreview = await apiJson<{ error: string }>(`${app.url}/api/deployments/client-rollout-preview`, {
        method: 'POST',
        headers: adminAuthAfter,
        body: JSON.stringify({
          requestKey: hash(`rollout:${forbiddenTargetId}`),
          requestExpiresAt: futureExpiry,
          selectionId,
          releases: rolloutReleases,
          nodeIds: [forbiddenTargetId],
        }),
      })
      assert.equal(rolloutPreview.status, 409)
      assert.equal(rolloutPreview.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

      const deploymentPreview = await apiJson<{ error: string }>(`${app.url}/api/deployments/preview`, {
        method: 'POST',
        headers: adminAuthAfter,
        body: JSON.stringify({
          scope: 'client',
          nodeIds: [forbiddenTargetId],
          targets: [{ componentId: 'client-core', version: '2.0.0' }],
        }),
      })
      assert.equal(deploymentPreview.status, 409)
      assert.equal(deploymentPreview.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

      const singleOperation = await apiJson<{ error: string }>(`${app.url}/api/operations`, {
        method: 'POST',
        headers: adminAuthAfter,
        body: JSON.stringify({ nodeId: forbiddenTargetId, kind: 'diagnose' }),
      })
      assert.equal(singleOperation.status, 409)
      assert.equal(singleOperation.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

      const opBatch = await apiJson<{ error: string }>(`${app.url}/api/operation-batches`, {
        method: 'POST',
        headers: adminAuthAfter,
        body: JSON.stringify({
          requestId: `batch-${forbiddenTargetId}`,
          selection: { nodeIds: [forbiddenTargetId] },
          kind: 'diagnose',
        }),
      })
      assert.equal(opBatch.status, 409)
      assert.equal(opBatch.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)
    }

    const unauth = await apiJson<{ error: string }>(`${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`)
    assert.equal(unauth.status, 401)

    const badToken = await apiJson<{ error: string }>(`${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`, {
      headers: { authorization: 'Bearer invalid-node-credential' },
    })
    assert.equal(badToken.status, 401)

    const manifestRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`,
      { headers: desktopAuth },
    )
    assert.equal(manifestRes.status, 200)
    assert.equal(manifestRes.body.productVersion, '2.0.0')
    assert.equal(manifestRes.body.targetPlatform, 'linux-x64')
    assert.ok(manifestRes.body.runtime)
    assert.equal(manifestRes.body.runtime.componentId, 'node-runtime')
    assert.equal(manifestRes.body.runtime.version, '2.0.0')
    assert.equal(verifyArchiveUrl(new URL(manifestRes.body.runtime.artifactUrl), signingKey), true)
    assert.ok(manifestRes.body.releases.some(item => item.componentId === 'client-core'))
    assert.ok(manifestRes.body.releases.some(item => item.componentId === 'remote-linux-tool' && item.signature === 'sig-linux-x64'))
    assert.ok(manifestRes.body.releases.some(item => item.componentId === 'remote-pure-js-tool' && item.signature === 'sig-pure-js'))
    assert.equal(manifestRes.body.releases.some(item => item.componentId === 'remote-x64-only'), true)
    assert.equal(manifestRes.body.releases.some(item => item.componentId === 'remote-linux-arm64-tool'), false)
    assert.equal(manifestRes.body.releases.some(item => item.componentId === 'macos-only-tool'), false)
    for (const entry of manifestRes.body.releases) {
      assert.equal(verifyArchiveUrl(new URL(entry.artifactUrl), signingKey), true)
      assert.match(entry.sha256, /^[a-f0-9]{64}$/)
    }

    const arm64Res = await apiJson<RemoteRuntimeManifestResponse>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-arm64&productVersion=2.0.0`,
      { headers: desktopAuth },
    )
    assert.equal(arm64Res.status, 200)
    assert.equal(arm64Res.body.productVersion, '2.0.0')
    assert.equal(arm64Res.body.targetPlatform, 'linux-arm64')
    assert.ok(arm64Res.body.runtime)
    assert.equal(arm64Res.body.runtime.componentId, 'node-runtime')
    assert.equal(arm64Res.body.runtime.version, '2.0.0')
    assert.equal(arm64Res.body.runtime.sha256, hash('node-runtime:linux-arm64:2.0.0'))
    assert.equal(verifyArchiveUrl(new URL(arm64Res.body.runtime.artifactUrl), signingKey), true)
    assert.ok(arm64Res.body.releases.some(item => item.componentId === 'client-core'))
    assert.ok(arm64Res.body.releases.some(item => item.componentId === 'remote-pure-js-tool' && item.signature === 'sig-pure-js'))
    assert.equal(arm64Res.body.releases.some(item => item.componentId === 'remote-x64-only'), false)
    assert.ok(arm64Res.body.releases.some(item => item.componentId === 'remote-linux-arm64-tool' && item.signature === 'sig-linux-arm64'))
    assert.equal(arm64Res.body.releases.some(item => item.componentId === 'remote-linux-tool'), false)
    assert.equal(arm64Res.body.releases.some(item => item.componentId === 'macos-only-tool'), false)
    for (const entry of arm64Res.body.releases) {
      assert.equal(verifyArchiveUrl(new URL(entry.artifactUrl), signingKey), true)
      assert.match(entry.sha256, /^[a-f0-9]{64}$/)
    }

    const legacyArm64Res = await apiJson<{ error: string }>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-arm64&productVersion=1.9.0`,
      { headers: desktopAuth },
    )
    assert.equal(legacyArm64Res.status, 409)
    assert.match(legacyArm64Res.body.error, /remote Node\.js runtime\.tar\.gz missing for linux-arm64 in product 1\.9\.0/)

    const unsupportedArchRes = await apiJson<{ error: string }>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-armv7l&productVersion=2.0.0`,
      { headers: desktopAuth },
    )
    assert.equal(unsupportedArchRes.status, 409)
    assert.match(unsupportedArchRes.body.error, /unsupported remote target platform: linux-armv7l/)

    const unknownVerRes = await apiJson<{ error: string }>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=9.9.9`,
      { headers: desktopAuth },
    )
    assert.equal(unknownVerRes.status, 404)
    assert.match(unknownVerRes.body.error, /client product release not found: 9\.9\.9/)

    const missingLinuxCoreRes = await apiJson<{ error: string }>(
      `${app.url}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.1.0`,
      { headers: desktopAuth },
    )
    assert.equal(missingLinuxCoreRes.status, 409)
    assert.match(missingLinuxCoreRes.body.error, /no compatible linux-x64 client-core artifact/)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('automatic rollout selectors and Control Clients UI model exclude remote-headless nodes', {
  category: 'unit',
  reason: 'Verifies automatic fleet selection in MAIN rollout batches, ordinaryMainClients, and Control UI selection models never include headless nodes or attached endpoints.',
}, async () => {
  const coreComponent = [{ id: 'client-core', type: 'platform' as const, version: '1.0.0', health: 'healthy' as const, installation: { version: '1.0.0', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } }]
  const desktopNode: NodeState = {
    id: 'desktop-1',
    userId: 'admin',
    hostname: 'macbook-pro',
    platform: 'darwin',
    lastSeenAt: new Date().toISOString(),
    health: 'healthy',
    components: coreComponent,
    runtimeMode: 'standard',
    clientUpdateOwner: 'daemon',
    attachedEndpoints: [{
      endpointId: 'container-a',
      name: 'Backend Container',
      hostname: 'linux-c1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-1',
      version: '1.0.0',
      health: 'healthy',
      connected: true,
      lastSeenAt: new Date().toISOString(),
    }],
  }
  const headlessByMode: NodeState = {
    id: 'headless-1',
    userId: 'admin',
    hostname: 'linux-headless-1',
    platform: 'linux',
    lastSeenAt: new Date().toISOString(),
    health: 'healthy',
    components: coreComponent,
    runtimeMode: 'remote-headless',
  }
  const headlessByOwner: NodeState = {
    id: 'headless-2',
    userId: 'admin',
    hostname: 'linux-headless-2',
    platform: 'linux',
    lastSeenAt: new Date().toISOString(),
    health: 'healthy',
    components: coreComponent,
    clientUpdateOwner: 'host-desktop',
  }
  const validationNode: NodeState = {
    id: 'validation-1',
    userId: 'admin',
    hostname: 'validation-mac',
    platform: 'darwin',
    lastSeenAt: new Date().toISOString(),
    health: 'healthy',
    components: coreComponent,
  }
  const fleet = [desktopNode, headlessByMode, headlessByOwner, validationNode]

  assert.deepEqual(
    ordinaryMainClients(fleet, { validationNodeIds: ['validation-1'], sideValidationNodeIds: [] }),
    ['desktop-1'],
  )

  const candidate = fixtureCurrentMainCandidate([
    fixtureRelease('client-core', '2.0.0', [], { type: 'platform', hostApi: 'component-v1', clientUpdateProtocol: 1 }),
  ], [], 'catalog')
  const state = {
    current: { mainRollouts: [] as import('../../../applications/deployment/src/main-rollout-batch.js').MainRollout[] },
    readStore: async <T>(work: () => Promise<T>) => work(),
    withStore: async <T>(work: () => Promise<T>) => work(),
    save: async () => {},
  }
  const selectedByBatch: string[][] = []
  const batch = createMainClientUpdateBatch({
    candidate: async () => candidate,
    candidateBinding: async () => candidate,
    assertAccepted: async () => {},
    nodes: async () => fleet,
    original: async () => undefined,
    validationNodeIds: ['validation-1'],
    sideValidationNodeIds: [],
    clientUpdates: {
      preview: async (input, actor) => {
        selectedByBatch.push([...input.nodeIds])
        return {
          id: hash('preview-1'),
          ownerUserId: actor.userId,
          createdAt: new Date().toISOString(),
          selection: input,
          releases: [],
          releaseSnapshotId: hash('snap'),
          catalogRevision: candidate.catalog.revision,
          devices: input.nodeIds.map(nodeId => ({ nodeId, status: 'preview' as const })),
          outcome: 'preview' as const,
        }
      },
      run: async (_id, _start, actor) => ({
        id: hash('preview-1'),
        ownerUserId: actor.userId,
        createdAt: new Date().toISOString(),
        selection: { requestKey: state.current.mainRollouts[0]!.clientUpdate!.input.requestKey, requestExpiresAt: state.current.mainRollouts[0]!.clientUpdate!.input.requestExpiresAt, nodeIds: ['desktop-1'], targets: [{ componentId: 'client-core', version: '2.0.0' }], installedOnly: true },
        releases: [],
        releaseSnapshotId: hash('snap'),
        catalogRevision: candidate.catalog.revision,
        devices: [{ nodeId: 'desktop-1', status: 'preview' as const }],
        outcome: 'preview' as const,
      }),
    },
    state,
  })
  const batchResult = await batch(candidate.id, false, { type: 'session', userId: 'admin' })
  assert.deepEqual(batchResult.nodeIds, ['desktop-1'])
  assert.deepEqual(selectedByBatch, [['desktop-1']])

  const legacyState = {
    current: { mainRollouts: [] as import('../../../applications/deployment/src/main-rollout-batch.js').MainRollout[] },
    readStore: async <T>(work: () => Promise<T>) => work(),
    withStore: async <T>(work: () => Promise<T>) => work(),
    save: async () => {},
  }
  const legacyBatch = createMainRolloutBatch({
    candidate: async () => candidate,
    assertAccepted: async () => {},
    validationNodeIds: ['validation-1'],
    sideValidationNodeIds: [],
    nodes: async () => [headlessByMode, headlessByOwner, validationNode],
    original: async () => undefined,
    findDevice: async () => undefined,
    preview: async () => { throw new Error('must not preview headless nodes') },
    start: async () => { throw new Error('must not start headless nodes') },
    record: async () => ({ preview: null, execution: null }),
    state: legacyState,
  })
  const legacyResult = await legacyBatch(candidate.id, false, { type: 'session', userId: 'admin' })
  assert.deepEqual(legacyResult.nodeIds, [])
  assert.equal(legacyResult.status, 'no-targets')

  assert.deepEqual(eligiblePushNodes(fleet).map(node => node.id), ['desktop-1', 'validation-1'])
  const allPage = clientPage(fleet, { q: '', health: '', platform: '', version: '', page: 1, pageSize: 20, sortKey: 'hostname', sortDirection: 'asc' })
  assert.deepEqual(selectableClientIds(allPage.items).sort(), ['desktop-1', 'validation-1'])
  const searchAttached = clientPage(fleet, { q: 'container-a', health: '', platform: '', version: '', page: 1, pageSize: 20, sortKey: 'hostname', sortDirection: 'asc' })
  assert.deepEqual(searchAttached.items.map(row => row.node.id), ['desktop-1'])

  const attackerNode: NodeState = {
    ...desktopNode,
    id: 'attacker-node',
    attachedEndpoints: [
      {
        endpointId: 'validation-1',
        name: 'spoofed',
        hostname: 'evil',
        platform: 'linux',
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        hostNodeId: 'attacker-node',
        health: 'healthy',
        connected: true,
        lastSeenAt: new Date().toISOString(),
      },
    ],
  }
  const revokedNode: NodeState = {
    ...desktopNode,
    id: 'revoked-host',
    lifecycle: 'revoked',
    attachedEndpoints: [
      {
        endpointId: 'stale-container-id',
        name: 'stale',
        hostname: 'old',
        platform: 'linux',
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        hostNodeId: 'revoked-host',
        health: 'offline',
        connected: false,
        lastSeenAt: new Date().toISOString(),
      },
    ],
  }
  assert.doesNotThrow(() => assertControlPushEligibleNodeIds(['validation-1'], [validationNode, attackerNode]))
  assert.doesNotThrow(() => assertControlPushEligibleNodeIds(['stale-container-id'], [revokedNode]))
  assert.throws(
    () => checkedAttachedEndpoints(attackerNode.attachedEndpoints, 'attacker-node', new Set(['validation-1', 'attacker-node'])),
    /conflicts with a registered device node id/,
  )
})

caseTest('P0-2 regression: candidate-pinned MAIN environment serves candidate ProductRelease to validation nodes, withholds unaccepted candidate from ordinary nodes, and keeps historical stable versions accessible', {
  category: 'harness',
  reason: 'Verifies remoteRuntimeManifest preserves ProductRelease combinations in candidate-pinned MAIN mode (not broken by candidateCatalog), admits the active candidate product only to validation nodes before acceptance (and all nodes after acceptance), and still serves previously released stable product versions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-manifest-main-'))
  const archiveDir = join(root, 'archive')
  await mkdir(archiveDir, { recursive: true })
  const signingKey = randomBytes(32).toString('base64url')

  const freezeRelease = (release: ReleaseManifest): ReleaseManifest => {
    const { npmArtifact, ...rest } = release
    const bytes = releaseSnapshotBytes(rest)
    return {
      ...rest,
      npmArtifact: {
        ...npmArtifact!,
        description: { sha256: sha256(bytes), size: bytes.length },
      },
    }
  }
  const releasesStable = buildClientReleases('2.0.0').map(freezeRelease)
  const releasesCandidate = buildClientReleases('2.1.0').map(freezeRelease)
  const bootstrapStable = {
    componentId: 'bootstrap',
    version: '2.0.0',
    sha256: hash('bootstrap:2.0.0'),
    metadataSha256: hash('bootstrap-meta:2.0.0'),
    source: { ref: 'main', commit: 'c'.repeat(40) },
    builtAt: '2026-11-16T00:00:00Z',
    hostApi: 'bootstrap-v1',
    dependencies: [],
  }
  const bootstrapCandidate = { ...bootstrapStable, version: '2.1.0', sha256: hash('bootstrap:2.1.0'), metadataSha256: hash('bootstrap-meta:2.1.0') }
  const makeCombo = (ver: string, bootstrap: typeof bootstrapStable) => {
    const base = {
      schemaVersion: 2 as const,
      source: { ref: 'main', commit: 'c'.repeat(40) },
      scope: 'client-product',
      operationKey: hash(`op-${ver}`),
      projectDefault: false,
      createdAt: '2026-11-16T00:00:00Z',
      members: [bootstrap],
      runtimes: [
        {
          componentId: 'chrys-engine' as const,
          platform: 'linux-x64' as const,
          version: ver,
          fileName: `chrys-engine-linux-x64-${ver}.tar.gz`,
          size: 4096,
          sha256: hash(`runtime:linux-x64:${ver}`),
        },
        {
          componentId: 'chrys-engine' as const,
          platform: 'darwin-arm64' as const,
          version: ver,
          fileName: `chrys-engine-darwin-arm64-${ver}.tar.gz`,
          size: 4096,
          sha256: hash(`runtime:darwin-arm64:${ver}`),
        },
        {
          componentId: 'chrys-engine' as const,
          platform: 'win32-x64' as const,
          version: ver,
          fileName: `chrys-engine-win32-x64-${ver}.zip`,
          size: 4096,
          sha256: hash(`runtime:win32-x64:${ver}`),
        },
      ],
    }
    return { ...base, id: combinationId(base) }
  }
  const productStable = createProductRelease('client', '2.0.0', releasesStable, '2026-11-16T00:00:00Z', {
    combination: makeCombo('2.0.0', bootstrapStable),
    assemblyInputSha256: hash('assembly-2.0.0'),
    source: { ref: 'main', commit: 'c'.repeat(40) },
  })
  const productCandidate = createProductRelease('client', '2.1.0', releasesCandidate, '2026-11-17T00:00:00Z', {
    combination: makeCombo('2.1.0', bootstrapCandidate),
    assemblyInputSha256: hash('assembly-2.1.0'),
    source: { ref: 'main', commit: 'c'.repeat(40) },
  })
  const candidate = JSON.parse(JSON.stringify(fixtureCurrentMainCandidate(releasesCandidate))) as ReturnType<typeof fixtureCurrentMainCandidate>
  const candidateFile = join(root, 'main-candidate.json')
  await writeFile(candidateFile, JSON.stringify(candidate), 'utf8')

  const catalogReleases: Record<string, Record<string, ReleaseManifest>> = {}
  for (const r of [...releasesStable, ...releasesCandidate, ...candidate.components.map(c => c.release)]) {
    catalogReleases[r.componentId] ??= {}
    catalogReleases[r.componentId]![r.version] = r
  }
  const catalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: candidate.catalog.revision,
    releases: catalogReleases,
    platform: {},
    bootstrap: {
      '2.0.0': {
        schemaVersion: 1,
        version: '2.0.0',
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': { sha256: hash('node:2.0.0'), size: 8192 },
            },
          },
        },
      },
      '2.1.0': {
        schemaVersion: 1,
        version: '2.1.0',
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': { sha256: hash('node:2.1.0'), size: 8192 },
            },
          },
        },
      },
    },
    features: {},
    combinations: {
      [candidate.combination.id]: candidate.combination,
      [productStable.id]: productStable,
      [productCandidate.id]: productCandidate,
    },
    environmentReleases: {
      main: { [candidate.id]: candidate },
      prod: {},
    },
  }

  const validationNodeId = 'validation-desktop-1'
  const validationCredential = 'validation-desktop-cred-1'
  const ordinaryNodeId = 'ordinary-desktop-1'
  const ordinaryCredential = 'ordinary-desktop-cred-1'
  let mainAccepted = false
  const telemetry = setupTelemetry({ serviceName: 'test-control-remote-manifest', nodeId: 'control-test', version: '2.0.0' })
  const handleRoute = createRemoteRuntimeManifestRoutes({
    readStore: async work => work(),
    nodeForCredential: (request) => {
      const auth = request.headers.authorization
      if (auth === `Bearer ${validationCredential}`) {
        return { id: validationNodeId, userId: 'admin', hostname: 'main-validation-desktop', platform: 'win32', health: 'healthy', components: [], credentialHash: hash(validationCredential), lastSeenAt: new Date().toISOString() }
      }
      if (auth === `Bearer ${ordinaryCredential}`) {
        return { id: ordinaryNodeId, userId: 'admin', hostname: 'ordinary-desktop', platform: 'win32', health: 'healthy', components: [], credentialHash: hash(ordinaryCredential), lastSeenAt: new Date().toISOString() }
      }
      throw Object.assign(new Error('unauthorized'), { status: 401 })
    },
    remoteCatalog: (selection, requestingNodeId) => admitRemoteRuntimeManifestCatalog({
      deploymentPolicy: {
        purpose: 'main',
        candidateFile,
        mainValidationNodeIds: [validationNodeId],
      },
      remoteCatalog: async () => structuredClone(catalog),
      hasAcceptedMainReceipt: () => mainAccepted,
    }, selection, requestingNodeId),
    selectClientProductRelease: (captured, version) => selectProductRelease(captured, 'client', version),
    signedDownloadsAvailable: true,
    signArtifactUrl: (digest) => signedArchiveUrl('https://artifacts.example', signingKey, `/blobs/${digest}`),
    requestTelemetry: telemetry,
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handleRoute(req, res, url).then(() => {
      if (!res.headersSent) {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not found' }))
      }
    }, error => {
      if (!res.headersSent) {
        res.statusCode = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    const valCandRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.1.0`,
      { headers: { authorization: `Bearer ${validationCredential}` } },
    )
    assert.equal(valCandRes.status, 200, JSON.stringify(valCandRes.body))
    assert.equal(valCandRes.body.productVersion, '2.1.0')
    assert.equal(valCandRes.body.runtime?.version, '2.1.0')
    assert.ok(valCandRes.body.releases.some(r => r.componentId === 'client-core' && r.version === '2.1.0'))

    const ordCandRes = await apiJson<{ error: string }>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.1.0`,
      { headers: { authorization: `Bearer ${ordinaryCredential}` } },
    )
    assert.equal(ordCandRes.status, 404, JSON.stringify(ordCandRes.body))

    mainAccepted = true
    const ordAcceptedRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.1.0`,
      { headers: { authorization: `Bearer ${ordinaryCredential}` } },
    )
    assert.equal(ordAcceptedRes.status, 200, JSON.stringify(ordAcceptedRes.body))
    assert.equal(ordAcceptedRes.body.productVersion, '2.1.0')

    mainAccepted = false
    const ordStableRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`,
      { headers: { authorization: `Bearer ${ordinaryCredential}` } },
    )
    assert.equal(ordStableRes.status, 200, JSON.stringify(ordStableRes.body))
    assert.equal(ordStableRes.body.productVersion, '2.0.0')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('remote-runtime-manifest excludes disabled plugins and aligns feature components to desktop host inventory', {
  category: 'unit',
  reason: 'Verifies Control remote-runtime-manifest honors environment disabledComponentIds and aligns feature bundles (plus non-disabled transitive feature dependencies) to the requesting desktop host enabled inventory so remote headless Core never ships desktop-absent UI plugins that trigger 404.',
}, async () => {
  const signingKey = randomBytes(32).toString('base64url')
  const freezeRelease = (release: ReleaseManifest): ReleaseManifest => {
    const { npmArtifact, ...rest } = release
    const bytes = releaseSnapshotBytes(rest)
    return {
      ...rest,
      ...(npmArtifact ? { npmArtifact: { ...npmArtifact, description: { sha256: sha256(bytes), size: bytes.length } } } : {}),
    }
  }
  const mkRelease = (
    componentId: string,
    type: 'platform' | 'feature' | 'skill',
    dependencies: Array<{ componentId: string; range: string; host?: 'core' | 'service' | 'resource' }> = [],
  ): ReleaseManifest => freezeRelease(fixtureRelease(componentId, '2.0.0', [], {
    type,
    hostApi: type === 'platform' ? 'component-v1' : type === 'skill' ? 'skill-v1' : '5',
    ...(type === 'feature' ? { clientInstall: { default: true, platforms: ['linux-x64', 'win32-x64'], capabilities: [componentId] } } : {}),
    ...(dependencies.length ? { dependencies } : {}),
  }))
  const membersList: ReleaseManifest[] = [
    ...buildClientReleases('2.0.0').map(freezeRelease),
    mkRelease('skill-teams-collaboration', 'skill'),
    mkRelease('account-access', 'feature'),
    mkRelease('project-management', 'feature', [{ componentId: 'account-access', range: '>=1.0.0 <3.0.0-0' }]),
    mkRelease('team-collaboration', 'feature', [
      { componentId: 'project-management', range: '>=1.0.0 <3.0.0-0' },
      { componentId: 'icode-bench', range: '>=1.0.0 <3.0.0-0' },
    ]),
    mkRelease('client-configuration', 'feature'),
    mkRelease('icode-bench', 'feature'),
    mkRelease('enterprise-connections', 'feature'),
    mkRelease('scm-platform', 'feature'),
    mkRelease('user-guide', 'feature'),
  ]
  const releasesRecord: Record<string, Record<string, ReleaseManifest>> = {}
  for (const rel of membersList) {
    releasesRecord[rel.componentId] = { [rel.version]: rel }
  }
  const bootstrapMeta = {
    componentId: 'bootstrap',
    version: '2.0.0',
    sha256: hash('bootstrap:2.0.0'),
    metadataSha256: hash('bootstrap-meta:2.0.0'),
    source: { ref: 'main', commit: 'd'.repeat(40) },
    builtAt: '2026-12-10T00:00:00.000Z',
    hostApi: 'bootstrap-v1',
    dependencies: [],
  }
  const comboBase = {
    schemaVersion: 2 as const,
    source: { ref: 'main', commit: 'd'.repeat(40) },
    scope: 'client-product',
    operationKey: hash('op-filter-2.0.0'),
    projectDefault: false,
    createdAt: '2026-12-10T00:00:00.000Z',
    members: [bootstrapMeta],
    runtimes: [
      {
        componentId: 'chrys-engine' as const,
        platform: 'linux-x64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-linux-x64-2.0.0.tar.gz',
        size: 4096,
        sha256: hash('runtime:linux-x64:2.0.0'),
      },
      {
        componentId: 'chrys-engine' as const,
        platform: 'darwin-arm64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-darwin-arm64-2.0.0.tar.gz',
        size: 4096,
        sha256: hash('runtime:darwin-arm64:2.0.0'),
      },
      {
        componentId: 'chrys-engine' as const,
        platform: 'win32-x64' as const,
        version: '2.0.0',
        fileName: 'chrys-engine-win32-x64-2.0.0.zip',
        size: 4096,
        sha256: hash('runtime:win32-x64:2.0.0'),
      },
    ],
  }
  const product = createProductRelease('client', '2.0.0', membersList, '2026-12-10T00:00:00.000Z', {
    combination: { ...comboBase, id: combinationId(comboBase) },
    assemblyInputSha256: hash('assembly-filter-2.0.0'),
    source: { ref: 'main', commit: 'd'.repeat(40) },
  })
  const catalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: hash('remote-filter-catalog'),
    releases: releasesRecord,
    platform: {},
    bootstrap: {
      '2.0.0': {
        schemaVersion: 1,
        version: '2.0.0',
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': { sha256: hash('node-runtime:linux-x64:2.0.0'), size: 1024 },
            },
          },
        },
      },
    },
    features: {},
    combinations: { [product.id]: product },
    environmentReleases: { main: {}, prod: {} },
  }

  const desktopCred = 'desktop-filtered-cred'
  const freshCred = 'desktop-fresh-cred'
  const telemetry = setupTelemetry({ serviceName: 'test-remote-manifest-filter', nodeId: 'control-filter', version: '2.0.0' })
  const handleRoute = createRemoteRuntimeManifestRoutes({
    readStore: async work => work(),
    nodeForCredential: (request) => {
      if (request.headers.authorization === `Bearer ${desktopCred}`) {
        return {
          id: 'desktop-filtered-1',
          userId: 'admin',
          hostname: 'win-desktop',
          platform: 'win32',
          health: 'healthy',
          credentialHash: hash(desktopCred),
          lastSeenAt: '2026-12-10T00:00:00.000Z',
          components: [
            { id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy', installation: { version: '2.0.0', digest: 'd1', enabled: true } },
            { id: 'account-access', type: 'feature', version: '2.0.0', health: 'healthy', installation: { version: '2.0.0', digest: 'd2', enabled: true } },
            { id: 'team-collaboration', type: 'feature', version: '2.0.0', health: 'healthy', installation: { version: '2.0.0', digest: 'd3', enabled: true } },
            { id: 'client-configuration', type: 'feature', version: '2.0.0', health: 'offline', installation: { version: '2.0.0', digest: 'd4', enabled: false } },
          ],
        }
      }
      if (request.headers.authorization === `Bearer ${freshCred}`) {
        return {
          id: 'desktop-fresh-1',
          userId: 'admin',
          hostname: 'win-fresh',
          platform: 'win32',
          health: 'healthy',
          credentialHash: hash(freshCred),
          lastSeenAt: '2026-12-10T00:00:00.000Z',
          components: [],
        }
      }
      throw Object.assign(new Error('unauthorized'), { status: 401 })
    },
    remoteCatalog: async () => structuredClone(catalog) as unknown as ReleaseCatalogSnapshot,
    selectClientProductRelease: (captured, version) => selectProductRelease(captured, 'client', version),
    disabledComponentIds: () => ['icode-bench', 'user-guide'],
    signedDownloadsAvailable: true,
    signArtifactUrl: (digest) => signedArchiveUrl('https://artifacts.example', signingKey, `/blobs/${digest}`),
    requestTelemetry: telemetry,
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handleRoute(req, res, url).then(() => {
      if (!res.headersSent) { res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' })) }
    }, error => {
      if (!res.headersSent) {
        res.statusCode = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const filteredRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`,
      { headers: { authorization: `Bearer ${desktopCred}` } },
    )
    assert.equal(filteredRes.status, 200, JSON.stringify(filteredRes.body))
    const ids = filteredRes.body.releases.map(item => item.componentId)
    assert.ok(ids.includes('client-core'))
    assert.ok(ids.includes('client-cli'))
    assert.ok(ids.includes('skill-teams-collaboration'))
    assert.ok(ids.includes('account-access'))
    assert.ok(ids.includes('team-collaboration'))
    assert.ok(ids.includes('project-management'), 'non-disabled transitive feature dependency must be included')
    assert.equal(ids.includes('client-ui'), false, 'desktop-only platform component must be excluded')
    assert.equal(ids.includes('client-configuration'), false, 'disabled desktop feature must be excluded')
    assert.equal(ids.includes('enterprise-connections'), false, 'absent desktop feature must be excluded')
    assert.equal(ids.includes('scm-platform'), false, 'absent desktop feature must be excluded')
    assert.equal(ids.includes('icode-bench'), false, 'environment-disabled component must not be re-added as transitive dependency')
    assert.equal(ids.includes('user-guide'), false, 'environment-disabled component must be excluded')

    const freshRes = await apiJson<RemoteRuntimeManifestResponse>(
      `${baseUrl}/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0`,
      { headers: { authorization: `Bearer ${freshCred}` } },
    )
    assert.equal(freshRes.status, 200, JSON.stringify(freshRes.body))
    const freshIds = freshRes.body.releases.map(item => item.componentId)
    assert.ok(freshIds.includes('enterprise-connections'))
    assert.equal(freshIds.includes('icode-bench'), false)
    assert.equal(freshIds.includes('user-guide'), false)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await telemetry.shutdown()
  }
})
