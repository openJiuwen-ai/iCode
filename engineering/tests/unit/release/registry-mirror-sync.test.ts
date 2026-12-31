// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { checkedCatalog, commitNpmReleaseCatalog } from '../../../release/src/npm-release-catalog.js'
import { createProductRelease } from '../../../release/src/product-release.js'
import {
  combinationId,
  releaseMetadataSha256,
  releaseSnapshotBytes,
} from '../../../release/src/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'
import {
  buildProxyEnv,
  formatAuthorizationHeader,
  isSkippedUpstreamPackage,
  mergeMirroredCatalog,
  rewriteAndRehashCatalog,
  rewriteRegistryUrl,
  syncMirrorRegistry,
  verifyTarballIntegrity,
} from '../../../release/src/registry-mirror-sync.js'
import { parseMirrorSyncArgs, resolveMirrorSyncOptions } from '../../../release/sync-mirror-registry.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { bootstrapInstallPlan } from '../../../../operations/applications/deployment/src/runtime/bootstrap-install-plan.js'

const UPSTREAM = 'https://upstream.example.test/npm/'
const TARGET = 'https://mirror.example.test/npm/'
const catalogDocumentSha256 = (document: unknown): string => sha256(Buffer.from(JSON.stringify(document)))

function sampleRelease(
  componentId: string,
  version: string,
  registry: string,
  extra: Partial<ReleaseManifest> = {},
): ReleaseManifest {
  const pkgName = `@icode-teams/component-${componentId}`
  const integrity = `sha512-${createHash('sha512').update(`${componentId}@${version}`).digest('base64')}`
  const sha = createHash('sha256').update(`${componentId}@${version}`).digest('hex')
  const base: ReleaseManifest = {
    componentId,
    version,
    hostApi: '4',
    publisher: 'icode-teams-official',
    artifact: 'bundle.json',
    size: 128,
    sha256: sha,
    builtAt: '2026-10-20T00:00:00.000Z',
    dependencies: [],
    source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) },
    ...extra,
  }
  const snapshot = releaseSnapshotBytes(base)
  return {
    ...base,
    npmArtifact: {
      registry,
      name: pkgName,
      version,
      integrity,
      tarball: `${registry}${pkgName}/-/component-${componentId}-${version}.tgz`,
      releaseFormat: 2,
      description: {
        sha256: createHash('sha256').update(snapshot).digest('hex'),
        size: snapshot.length,
      },
    },
  }
}

function sampleCombination(
  releases: ReleaseManifest[],
  options: { createdAt: string; baselineId?: string; scope?: string; version?: string },
): ReleaseCombination {
  const body: Omit<ReleaseCombination, 'id'> = {
    schemaVersion: 2,
    ...(options.version ? { version: options.version } : {}),
    scope: options.scope ?? 'mirror-fixture',
    source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) },
    ...(options.baselineId ? { baselineId: options.baselineId } : {}),
    operationKey: createHash('sha256').update(`${options.createdAt}:${options.scope ?? 'mirror-fixture'}`).digest('hex'),
    createdAt: options.createdAt,
    projectDefault: false,
    runtimes: [],
    members: releases.map(rel => ({
      componentId: rel.componentId,
      version: rel.version,
      sha256: rel.sha256,
      metadataSha256: releaseMetadataSha256(rel),
      source: rel.source!,
      builtAt: rel.builtAt!,
      hostApi: rel.hostApi,
      dependencies: rel.dependencies ?? [],
      npmArtifact: structuredClone(rel.npmArtifact!),
    })),
  }
  return { ...body, id: combinationId(body) }
}

caseTest('upstream package filter keeps components and installers while skipping internal catalog and publication packages', {
  category: 'harness',
  reason: 'Verifies mirror sync package filtering boundary without requiring a live upstream registry.',
}, () => {
  for (const included of [
    '@icode-teams/component-client-core',
    '@icode-teams/component-business-host',
    '@icode-teams/component-team-collaboration',
    '@icode-teams/installation-bootstrap-darwin-arm64',
    '@icode-teams/installation-server-install',
    '@icode-teams/installation-server-runtime',
    '@icode-teams/installation-server-deployment',
  ]) {
    assert.equal(isSkippedUpstreamPackage(included), false, `expected included: ${included}`)
  }

  for (const skipped of [
    '@icode-teams/installation-catalog-commit-abcdef',
    '@icode-teams/installation-catalog-record-abcdef',
    '@icode-teams/catalog-record-abcdef',
    '@icode-teams/installation-publication-catalog-v2',
    '@icode-teams/installation-publication-batch-123',
    '@other-scope/component-foo',
    'plain-package',
  ]) {
    assert.equal(isSkippedUpstreamPackage(skipped), true, `expected skipped: ${skipped}`)
  }
})

caseTest('proxy env builder strips ambient proxy variables and injects explicit proxy only via environment', {
  category: 'harness',
  reason: 'Verifies proxy credentials flow exclusively through child env rather than command arguments.',
}, () => {
  const base = { PATH: '/usr/bin', HTTP_PROXY: 'http://ambient.invalid:8080', https_proxy: 'http://ambient.invalid:8080', KEEP: '1' }
  const direct = buildProxyEnv(base, undefined)
  assert.equal(direct.KEEP, '1')
  assert.equal(direct.HTTP_PROXY, undefined)
  assert.equal(direct.https_proxy, undefined)

  const proxied = buildProxyEnv(base, 'http://proxy.example.test:3128')
  assert.equal(proxied.HTTPS_PROXY, 'http://proxy.example.test:3128')
  assert.equal(proxied.HTTP_PROXY, 'http://proxy.example.test:3128')
  assert.equal(proxied.https_proxy, 'http://proxy.example.test:3128')
  assert.equal(proxied.http_proxy, 'http://proxy.example.test:3128')
})

caseTest('URL rewrite and tarball integrity verification reject unexpected origins and corrupted bytes', {
  category: 'harness',
  reason: 'Verifies mirror URL rewriting and sha512/sha1 integrity checks fail closed on mismatch.',
}, () => {
  assert.equal(
    rewriteRegistryUrl(`${UPSTREAM}@icode-teams/component-a/-/a-1.0.0.tgz`, UPSTREAM, TARGET),
    `${TARGET}@icode-teams/component-a/-/a-1.0.0.tgz`,
  )
  assert.equal(
    rewriteRegistryUrl(`${TARGET}@icode-teams/component-a/-/a-1.0.0.tgz`, UPSTREAM, TARGET),
    `${TARGET}@icode-teams/component-a/-/a-1.0.0.tgz`,
  )
  assert.throws(
    () => rewriteRegistryUrl('https://other.example.test/npm/pkg.tgz', UPSTREAM, TARGET),
    /unexpected registry URL/,
  )

  const bytes = Buffer.from('mirror-tarball-payload')
  const sha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const sha1 = createHash('sha1').update(bytes).digest('hex')
  assert.equal(verifyTarballIntegrity(bytes, '@icode-teams/component-a', '1.0.0', { integrity: sha512, shasum: sha1 }), sha512)
  assert.throws(
    () => verifyTarballIntegrity(bytes, '@icode-teams/component-a', '1.0.0', { integrity: 'sha512-wrong', shasum: sha1 }),
    /sha512 integrity mismatch/,
  )
  assert.throws(
    () => verifyTarballIntegrity(bytes, '@icode-teams/component-a', '1.0.0', { integrity: sha512, shasum: '0'.repeat(40) }),
    /sha1 shasum mismatch/,
  )
})

caseTest('catalog rewrite rewrites npmArtifact URLs, recomputes metadataSha256 and combination IDs, and remaps baselineId', {
  category: 'harness',
  reason: 'Verifies rewritten mirrored catalogs pass checkedCatalog with updated digests and parent combination references.',
}, () => {
  const relA = sampleRelease('alpha', '1.0.0', UPSTREAM)
  const relB = sampleRelease('beta', '2.0.0', UPSTREAM)
  const parentComb = sampleCombination([relA], { createdAt: '2026-10-20T01:00:00.000Z', scope: 'first' })
  const childComb = sampleCombination([relA, relB], {
    createdAt: '2026-10-20T02:00:00.000Z',
    baselineId: parentComb.id,
    scope: 'second',
  })

  const upstreamCatalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '1'.repeat(64),
    releases: {
      alpha: { '1.0.0': relA },
      beta: { '2.0.0': relB },
    },
    platform: {
      '1.0.0': {
        version: '1.0.0',
        npmArtifact: {
          registry: UPSTREAM,
          name: '@icode-teams/installation-platform',
          version: '1.0.0',
          integrity: `sha512-${createHash('sha512').update('platform').digest('base64')}`,
          tarball: `${UPSTREAM}@icode-teams/installation-platform/-/platform-1.0.0.tgz`,
          releaseFormat: 2,
        },
      },
    },
    bootstrap: {
      '1.0.0': {
        version: '1.0.0',
        npmArtifact: {
          registry: UPSTREAM,
          name: '@icode-teams/installation-bootstrap',
          version: '1.0.0',
          integrity: `sha512-${createHash('sha512').update('bootstrap').digest('base64')}`,
          tarball: `${UPSTREAM}@icode-teams/installation-bootstrap/-/bootstrap-1.0.0.tgz`,
          releaseFormat: 2,
        },
      },
    },
    features: {},
    combinations: {
      [parentComb.id]: parentComb,
      [childComb.id]: childComb,
    },
    environmentReleases: { main: {}, prod: {} },
  }

  const rewritten = rewriteAndRehashCatalog(upstreamCatalog, UPSTREAM, TARGET)
  checkedCatalog(rewritten)

  assert.equal(rewritten.environmentReleases, undefined)
  const rewrittenA = rewritten.releases.alpha['1.0.0'] as ReleaseManifest
  assert.equal(rewrittenA.npmArtifact?.registry, TARGET)
  assert.ok(rewrittenA.npmArtifact?.tarball.startsWith(TARGET))

  const combs = Object.values(rewritten.combinations)
  assert.equal(combs.length, 2)
  const newParent = combs.find(item => item.scope === 'first')!
  const newChild = combs.find(item => item.scope === 'second')!
  assert.notEqual(newParent.id, parentComb.id)
  assert.notEqual(newChild.id, childComb.id)
  assert.equal(newChild.baselineId, newParent.id)
  assert.equal(newParent.members[0]!.metadataSha256, releaseMetadataSha256(rewrittenA))
})

caseTest('catalog merge preserves target-only local plugins and immutable history while adding upstream entries', {
  category: 'harness',
  reason: 'Verifies mirror catalog merging never drops mirror-only plugins or overwrites previously published local versions.',
}, () => {
  const localOnly = sampleRelease('local-custom-plugin', '1.0.0', TARGET)
  const existingShared = sampleRelease('alpha', '1.0.0', TARGET)
  const newUpstream = sampleRelease('beta', '1.1.0', TARGET)
  const comb = sampleCombination([existingShared, newUpstream], { createdAt: '2026-10-21T00:00:00.000Z' })

  const previous: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '2'.repeat(64),
    releases: {
      'local-custom-plugin': { '1.0.0': localOnly },
      alpha: { '1.0.0': existingShared },
    },
    platform: {},
    bootstrap: {},
    features: {},
    combinations: {},
  }

  const rewritten: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '3'.repeat(64),
    releases: {
      alpha: { '1.0.0': existingShared },
      beta: { '1.1.0': newUpstream },
    },
    platform: {},
    bootstrap: {},
    features: {},
    combinations: { [comb.id]: comb },
  }

  const { merged, added, preservedLocalComponents } = mergeMirroredCatalog(previous, rewritten)
  assert.deepEqual(preservedLocalComponents, ['local-custom-plugin'])
  assert.equal(added.releases, 1)
  assert.equal(added.combinations, 1)
  assert.ok(merged.releases['local-custom-plugin']?.['1.0.0'])
  assert.ok(merged.releases.alpha?.['1.0.0'])
  assert.ok(merged.releases.beta?.['1.1.0'])
  assert.ok(merged.combinations[comb.id])
})

caseTest('mirror sync CLI argument parser reads flags and environment defaults without requiring hardcoded values', {
  category: 'harness',
  reason: 'Verifies mirror sync CLI configuration is fully parameterized through arguments and environment variables.',
}, () => {
  const parsed = parseMirrorSyncArgs(
    ['--dry-run', '--json', '--package', '@icode-teams/component-alpha', '--skip-catalog'],
    {
      UPSTREAM_REGISTRY: UPSTREAM,
      TARGET_REGISTRY: TARGET,
      SYNC_PROXY: 'http://proxy.example.test:8080',
      TARGET_NPM_TOKEN_FILE: '/tmp/token',
    },
  )
  assert.equal(parsed.upstreamRegistry, UPSTREAM)
  assert.equal(parsed.targetRegistry, TARGET)
  assert.equal(parsed.proxy, 'http://proxy.example.test:8080')
  assert.equal(parsed.tokenFile, '/tmp/token')
  assert.deepEqual(parsed.packages, ['@icode-teams/component-alpha'])
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.json, true)
  assert.equal(parsed.skipCatalog, true)
})

function sampleClientProductCatalog(registry: string) {
  const version = '1.0.0'
  const payload = Buffer.from('mirror-bootstrap-payload')
  const payloadSha = createHash('sha256').update(payload).digest('hex')
  const releases = clientPlatformIds.map(componentId =>
    sampleRelease(componentId, version, registry, {
      type: 'platform',
      hostApi: 'component-v1',
      size: payload.length,
      sha256: payloadSha,
    }),
  )
  const platformDoc = {
    product: 'icode-teams-client',
    version,
    components: clientPlatformIds.map(componentId => ({ componentId, version })),
    bootstrap: { hostApis: ['5'], requiredCapabilities: ['account'], requiredRuntimes: [] },
    npmArtifact: {
      registry,
      name: '@icode-teams/installation-platform',
      version,
      integrity: `sha512-${createHash('sha512').update('platform-doc').digest('base64')}`,
      tarball: `${registry}@icode-teams/installation-platform/-/installation-platform-${version}.tgz`,
      releaseFormat: 2,
    },
  }
  const bootstrapDoc = {
    schemaVersion: 1,
    version,
    maturity: 'stable',
    nodeVersion: '24.14.1',
    bom: platformDoc,
    platforms: {
      'win32-x64': {
        files: {
          'app.zip': {
            sha256: payloadSha,
            size: payload.length,
            npmArtifact: {
              registry,
              name: '@icode-teams/installation-bootstrap-win32-x64',
              version,
              integrity: `sha512-${createHash('sha512').update('win32-app').digest('base64')}`,
              tarball: `${registry}@icode-teams/installation-bootstrap-win32-x64/-/app-${version}.tgz`,
              releaseFormat: 2,
            },
          },
          'runtime.zip': {
            sha256: payloadSha,
            size: payload.length,
            npmArtifact: {
              registry,
              name: '@icode-teams/installation-node-win32-x64',
              version: '24.14.1',
              integrity: `sha512-${createHash('sha512').update('win32-node').digest('base64')}`,
              tarball: `${registry}@icode-teams/installation-node-win32-x64/-/node-24.14.1.tgz`,
              releaseFormat: 2,
            },
          },
          'SHA256SUMS.txt': {
            sha256: payloadSha,
            size: payload.length,
          },
        },
      },
    },
  }
  const platformDigest = catalogDocumentSha256(platformDoc)
  const bootstrapDigest = catalogDocumentSha256(bootstrapDoc)
  const source = { ref: 'refs/heads/main', commit: 'a'.repeat(40) }
  const installationBody: Omit<ReleaseCombination, 'id'> = {
    schemaVersion: 2,
    version,
    scope: 'client-full',
    source,
    operationKey: createHash('sha256').update('client-full-fixture').digest('hex'),
    createdAt: '2026-10-20T01:00:00.000Z',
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
        npmArtifact: structuredClone(rel.npmArtifact!),
      })),
      {
        componentId: 'platform',
        version,
        sha256: platformDigest,
        metadataSha256: platformDigest,
        source,
        builtAt: '2026-10-20T00:00:00.000Z',
        hostApi: 'package-v1',
        dependencies: [],
      },
      {
        componentId: 'bootstrap',
        version,
        sha256: bootstrapDigest,
        metadataSha256: bootstrapDigest,
        source,
        builtAt: '2026-10-20T00:00:00.000Z',
        hostApi: 'package-v1',
        dependencies: [],
      },
    ],
  }
  const installation: ReleaseCombination = { ...installationBody, id: combinationId(installationBody) }
  const product = createProductRelease('client', '2.0.0', releases, '2026-10-20T02:00:00.000Z', {
    combination: installation,
    assemblyInputSha256: 'c'.repeat(64),
    source,
  })
  const catalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '1'.repeat(64),
    releases: Object.fromEntries(releases.map(rel => [rel.componentId, { [version]: rel }])),
    platform: { [version]: platformDoc },
    bootstrap: { [version]: bootstrapDoc },
    features: {},
    combinations: {
      [installation.id]: installation,
      [product.id]: product,
    },
  }
  return { catalog, installation, product, payload, payloadSha, platformDigest, bootstrapDigest }
}

caseTest('catalog rewrite recomputes platform and bootstrap material digests so mirrored catalogs pass bootstrapInstallPlan', {
  category: 'unit',
  reason: 'Regression test for mirror sync rewriting platform/bootstrap URLs without updating frozen material digests, which caused bootstrapInstallPlan to fail.',
}, async () => {
  const { catalog: upstreamCatalog, payload, payloadSha, platformDigest, bootstrapDigest } = sampleClientProductCatalog(UPSTREAM)

  const rewritten = rewriteAndRehashCatalog(upstreamCatalog, UPSTREAM, TARGET)
  checkedCatalog(rewritten)

  const expectedPlatformDigest = catalogDocumentSha256(rewritten.platform['1.0.0'])
  const expectedBootstrapDigest = catalogDocumentSha256(rewritten.bootstrap['1.0.0'])
  assert.notEqual(expectedPlatformDigest, platformDigest)
  assert.notEqual(expectedBootstrapDigest, bootstrapDigest)

  const rewrittenProduct = Object.values(rewritten.combinations).find(item => item.product?.role === 'client')!
  const rewrittenInstallation = Object.values(rewritten.combinations).find(item => item.scope === 'client-full')!
  for (const materials of [rewrittenProduct.product!.materials!, rewrittenInstallation.members]) {
    const platformMaterial = materials.find(item => item.componentId === 'platform')!
    const bootstrapMaterial = materials.find(item => item.componentId === 'bootstrap')!
    assert.equal(platformMaterial.sha256, expectedPlatformDigest)
    assert.equal(platformMaterial.metadataSha256, expectedPlatformDigest)
    assert.equal(bootstrapMaterial.sha256, expectedBootstrapDigest)
    assert.equal(bootstrapMaterial.metadataSha256, expectedBootstrapDigest)
  }

  const telemetry = setupTelemetry({ serviceName: 'mirror-sync-bootstrap-test' })
  try {
    const installSnapshot: ReleaseCatalogSnapshot = {
      ...structuredClone(rewritten),
      install: {
        runtimes: [],
        artifacts: { [payloadSha]: { size: payload.length } },
      },
    }
    const plan = await bootstrapInstallPlan(
      installSnapshot,
      'test',
      'win32-x64',
      'https://mirror.example.test',
      telemetry.observe,
      { disabled: [], config: {} },
      undefined,
      true,
    )
    assert.equal(plan.productRelease?.id, rewrittenProduct.id)
    assert.equal(plan.version, '1.0.0')
  } finally {
    await telemetry.shutdown()
  }
})

caseTest('catalog merge realigns platform and bootstrap digests against preserved local documents and skips missing versions', {
  category: 'unit',
  reason: 'Verifies mergeMirroredCatalog keeps immutable local platform/bootstrap history consistent with combination material digests and rejects missing material versions.',
}, async () => {
  const { catalog: upstreamCatalog, payload, payloadSha } = sampleClientProductCatalog(UPSTREAM)
  const rewritten = rewriteAndRehashCatalog(upstreamCatalog, UPSTREAM, TARGET)

  const localPlatform = { ...(structuredClone(rewritten.platform['1.0.0']) as Record<string, unknown>), localTag: 'preserved' }
  const localBootstrap = { ...(structuredClone(rewritten.bootstrap['1.0.0']) as Record<string, unknown>), localTag: 'preserved' }
  const previous: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: '2'.repeat(64),
    releases: {},
    platform: { '1.0.0': localPlatform },
    bootstrap: { '1.0.0': localBootstrap },
    features: {},
    combinations: {},
  }

  const { merged, added } = mergeMirroredCatalog(previous, rewritten)
  assert.equal(added.platform, 0)
  assert.equal(added.bootstrap, 0)
  assert.equal(added.combinations, 2)

  const expectedPlatformDigest = catalogDocumentSha256(localPlatform)
  const expectedBootstrapDigest = catalogDocumentSha256(localBootstrap)
  const mergedProduct = Object.values(merged.combinations).find(item => item.product?.role === 'client')!
  assert.equal(mergedProduct.product!.materials!.find(item => item.componentId === 'platform')!.sha256, expectedPlatformDigest)
  assert.equal(mergedProduct.product!.materials!.find(item => item.componentId === 'platform')!.metadataSha256, expectedPlatformDigest)
  assert.equal(mergedProduct.product!.materials!.find(item => item.componentId === 'bootstrap')!.sha256, expectedBootstrapDigest)
  assert.equal(mergedProduct.product!.materials!.find(item => item.componentId === 'bootstrap')!.metadataSha256, expectedBootstrapDigest)

  const telemetry = setupTelemetry({ serviceName: 'mirror-sync-merge-bootstrap-test' })
  try {
    const plan = await bootstrapInstallPlan(
      {
        ...structuredClone(merged),
        install: { runtimes: [], artifacts: { [payloadSha]: { size: payload.length } } },
      },
      'test',
      'win32-x64',
      'https://mirror.example.test',
      telemetry.observe,
      { disabled: [], config: {} },
      undefined,
      true,
    )
    assert.equal(plan.productRelease?.id, mergedProduct.id)
  } finally {
    await telemetry.shutdown()
  }

  for (const section of ['platform', 'bootstrap'] as const) {
    const brokenUpstream = structuredClone(upstreamCatalog)
    delete brokenUpstream[section]['1.0.0']
    assert.throws(
      () => rewriteAndRehashCatalog(brokenUpstream, UPSTREAM, TARGET),
      new RegExp(`references missing ${section}@1\\.0\\.0`),
    )

    const missingRewritten = structuredClone(rewritten)
    delete missingRewritten[section]['1.0.0']
    const result = mergeMirroredCatalog(undefined, missingRewritten)
    assert.equal(result.added.combinations, 0)
    assert.deepEqual(Object.keys(result.merged.combinations), [])
  }
})

async function startMockRegistry() {
  const packages = new Map<string, { name: string; versions: Record<string, any>; 'dist-tags': Record<string, string> }>()
  const tarballs = new Map<string, Buffer>()
  const recorded: Array<{ method: string; path: string; headers: Record<string, string | string[] | undefined> }> = []
  let head: unknown = null
  let baseUrl = ''

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const rawBody = Buffer.concat(chunks)
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    recorded.push({ method: req.method ?? 'GET', path: pathname, headers: { ...req.headers } })

    const sendJson = (status: number, payload: unknown) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(payload))
    }

    if (req.method === 'GET' && pathname === '/npm/-/verdaccio/data/packages') {
      return sendJson(200, [...packages.keys()].map(name => ({ name })))
    }
    if (req.method === 'GET' && pathname === '/npm/-/teams-publication-contract') {
      return sendJson(200, {
        schemaVersion: 1,
        samePackageWrite: 'exclusive',
        storageOwners: 1,
        catalogCommit: 'compare-and-set',
        releaseFormat: 2,
        environmentAdmission: 'workflow-separated-v1',
        catalogStorage: 'batches-v1',
        deploymentMaterials: 'trusted-publication-v1',
        installationPlans: 'trusted-publication-v1',
        catalogDiscovery: 'batches-v1',
      })
    }
    if (req.method === 'GET' && pathname === '/npm/-/teams-publication-head') {
      return sendJson(200, { schemaVersion: 1, storage: 'batches-v1', head })
    }
    if (req.method === 'POST' && pathname === '/npm/-/teams-publication-head') {
      const parsed = JSON.parse(rawBody.toString('utf8')) as { commit?: unknown }
      head = parsed.commit ?? null
      return sendJson(200, { schemaVersion: 1, head })
    }

    const prefix = '/npm/'
    if (!pathname.startsWith(prefix)) return sendJson(404, { error: 'not found' })
    const rest = pathname.slice(prefix.length)

    if (req.method === 'GET' && rest.includes('/-/')) {
      const bytes = tarballs.get(decodeURIComponent(rest))
      if (!bytes) return sendJson(404, { error: 'tarball not found' })
      res.statusCode = 200
      res.setHeader('content-type', 'application/octet-stream')
      res.end(bytes)
      return
    }

    const pkgName = decodeURIComponent(rest)
    if (req.method === 'GET') {
      const packument = packages.get(pkgName)
      if (!packument) return sendJson(404, { error: 'not found' })
      return sendJson(200, packument)
    }
    if (req.method === 'PUT') {
      const body = JSON.parse(rawBody.toString('utf8')) as {
        name: string
        versions: Record<string, Record<string, any>>
        'dist-tags'?: Record<string, string>
        _attachments?: Record<string, { data: string }>
      }
      const existing = packages.get(pkgName) ?? { name: pkgName, versions: {}, 'dist-tags': {} }
      const attachmentEntries = Object.entries(body._attachments ?? {})
      const [rawFilename, attachment] = attachmentEntries[0] ?? []
      const tarballBytes = attachment ? Buffer.from(attachment.data, 'base64') : Buffer.alloc(0)
      const filename = rawFilename ? rawFilename.split('/').pop()! : `${pkgName.split('/').pop()}-1.0.0.tgz`
      tarballs.set(`${pkgName}/-/${filename}`, tarballBytes)
      const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
      const shasum = createHash('sha1').update(tarballBytes).digest('hex')
      for (const [version, versionMeta] of Object.entries(body.versions ?? {})) {
        existing.versions[version] = {
          ...versionMeta,
          dist: {
            ...(versionMeta.dist ?? {}),
            integrity,
            shasum,
            tarball: `${baseUrl}${pkgName}/-/${filename}`,
          },
        }
      }
      if (body['dist-tags']) Object.assign(existing['dist-tags'], body['dist-tags'])
      packages.set(pkgName, existing)
      return sendJson(201, { ok: true })
    }
    return sendJson(405, { error: 'method not allowed' })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  baseUrl = `http://127.0.0.1:${address.port}/npm/`
  return {
    baseUrl,
    recorded,
    packages,
    tarballs,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

caseTest('syncMirrorRegistry attaches x-teams-github-oidc on step 1 PUTs and step 2 catalog commit and fails explicitly on OIDC errors', {
  category: 'harness',
  reason: 'Exercises real syncMirrorRegistry step 1 package upload and step 2 bounded catalog commit against local mock registries to verify OIDC header propagation and fail-closed behavior.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'mirror-sync-oidc-test-'))
  const telemetry = setupTelemetry({ serviceName: 'mirror-sync-oidc-test' })
  try {
    const pkgName = '@icode-teams/component-alpha'
    const version = '1.0.0'
    const tarballBytes = Buffer.from('mock-alpha-tarball-bytes')
    const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
    const shasum = createHash('sha1').update(tarballBytes).digest('hex')
    const filename = `component-alpha-${version}.tgz`
    upstream.tarballs.set(`${pkgName}/-/${filename}`, tarballBytes)
    upstream.packages.set(pkgName, {
      name: pkgName,
      'dist-tags': { latest: version },
      versions: {
        [version]: {
          name: pkgName,
          version,
          dist: {
            integrity,
            shasum,
            tarball: `${upstream.baseUrl}${pkgName}/-/${filename}`,
          },
        },
      },
    })

    const relA = sampleRelease('alpha', version, upstream.baseUrl)
    relA.npmArtifact = {
      ...relA.npmArtifact!,
      integrity,
      tarball: `${upstream.baseUrl}${pkgName}/-/${filename}`,
    }
    const comb = sampleCombination([relA], { createdAt: '2026-10-20T01:00:00.000Z', scope: 'oidc-fixture' })
    const upstreamCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '1'.repeat(64),
      releases: { alpha: { [version]: relA } },
      platform: {},
      bootstrap: {},
      features: {},
      combinations: { [comb.id]: comb },
    }
    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-seed-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      { catalog: upstreamCatalog },
    )

    const expectedOidc = 'header.payload.signature'
    const report = await syncMirrorRegistry({
      upstreamRegistry: upstream.baseUrl,
      targetRegistry: target.baseUrl,
      token: 'target-auth-token',
      githubOidcToken: async () => expectedOidc,
      cacheDir: join(workDir, 'sync-cache'),
      noProxy: '127.0.0.1,localhost',
    })

    assert.equal(report.step1.failuresCount, 0)
    assert.deepEqual(report.step1.versionsSynced, [`${pkgName}@${version}`])
    assert.equal(report.step2.error, undefined)
    assert.equal(report.step2.committed, true)

    const step1Put = target.recorded.find(req => req.method === 'PUT' && decodeURIComponent(req.path) === `/npm/${pkgName}`)
    assert.ok(step1Put, 'expected step 1 PUT to target registry')
    assert.equal(step1Put.headers['x-teams-github-oidc'], expectedOidc)
    assert.equal(step1Put.headers.authorization, 'Bearer target-auth-token')

    const step2Puts = target.recorded.filter(
      req => req.method === 'PUT' && decodeURIComponent(req.path).startsWith('/npm/@icode-teams/installation-catalog-'),
    )
    assert.ok(step2Puts.length >= 2, 'expected step 2 catalog record and commit PUTs')
    for (const put of step2Puts) {
      assert.equal(put.headers['x-teams-github-oidc'], expectedOidc)
    }

    const headPost = target.recorded.find(req => req.method === 'POST' && req.path === '/npm/-/teams-publication-head')
    assert.ok(headPost, 'expected step 2 POST to /-/teams-publication-head')
    assert.equal(headPost.headers['x-teams-github-oidc'], expectedOidc)

    await assert.rejects(
      () => syncMirrorRegistry({
        upstreamRegistry: upstream.baseUrl,
        targetRegistry: upstream.baseUrl,
        token: 'target-auth-token',
      }),
      /upstream and target registries must differ/,
    )

    const failingTarget = await startMockRegistry()
    try {
      const failedReport = await syncMirrorRegistry({
        upstreamRegistry: upstream.baseUrl,
        targetRegistry: failingTarget.baseUrl,
        token: 'target-auth-token',
        githubOidcToken: async () => { throw new Error('oidc provider unavailable') },
        cacheDir: join(workDir, 'sync-cache-fail'),
        noProxy: '127.0.0.1,localhost',
        skipCatalog: true,
      })
      assert.equal(failedReport.step1.failuresCount, 1)
      assert.match(failedReport.step1.failures[0]!.error, /oidc provider unavailable/)
      assert.equal(failingTarget.recorded.some(req => req.method === 'PUT'), false, 'failed OIDC fetch must not send PUT without token')
    } finally {
      await failingTarget.close()
    }
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('mirror sync CLI supports --target-registry-config and --github-oidc with strict validation', {
  category: 'unit',
  reason: 'Verifies CLI argument parsing, strict registry config validation (rejecting productionArchive), and explicit failure when OIDC env is absent.',
}, async () => {
  const parsed = parseMirrorSyncArgs([
    '--upstream-registry', UPSTREAM,
    '--target-registry-config', '/private/npm-registry.json',
    '--github-oidc',
    '--json',
  ], {})
  assert.equal(parsed.upstreamRegistry, UPSTREAM)
  assert.equal(parsed.targetRegistryConfig, '/private/npm-registry.json')
  assert.equal(parsed.githubOidc, true)
  assert.equal(parsed.json, true)

  const dir = await mkdtemp(join(tmpdir(), 'mirror-sync-cli-config-'))
  try {
    const tokenFile = join(dir, 'token')
    const configFile = join(dir, 'npm-registry.json')
    const cacheDir = join(dir, 'cache')
    await writeFile(tokenFile, 'fixture-test-token\n', { mode: 0o600 })
    await chmod(tokenFile, 0o600)
    await writeFile(configFile, JSON.stringify({
      registry: TARGET,
      tokenFile,
      cache: cacheDir,
      noProxy: 'mirror.example.test',
    }))

    const resolved = await resolveMirrorSyncOptions(
      parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', configFile], {}),
      {},
    )
    assert.equal(resolved.upstreamRegistry, UPSTREAM)
    assert.equal(resolved.targetRegistry, TARGET)
    assert.equal(resolved.token, 'fixture-test-token')
    assert.equal(resolved.cacheDir, cacheDir)
    assert.equal(resolved.noProxy, 'mirror.example.test')
    assert.equal(resolved.githubOidcToken, undefined)

    await assert.rejects(
      () => resolveMirrorSyncOptions(
        parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', configFile, '--github-oidc'], {}),
        {},
      ),
      /missing GitHub Actions OIDC environment/,
    )

    await assert.rejects(
      () => resolveMirrorSyncOptions(
        parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', configFile, '--github-oidc'], {}),
        { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc' },
      ),
      /incomplete GitHub Actions OIDC environment/,
    )

    const withOidc = await resolveMirrorSyncOptions(
      parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', configFile, '--github-oidc'], {}),
      {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-bearer-token',
      },
    )
    assert.equal(typeof withOidc.githubOidcToken, 'function')

    const prodArchiveConfig = join(dir, 'prod-archive.json')
    await writeFile(prodArchiveConfig, JSON.stringify({
      registry: TARGET,
      tokenFile,
      productionArchive: 'https://prod.example.test/confirmation.json',
    }))
    await assert.rejects(
      () => resolveMirrorSyncOptions(
        parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', prodArchiveConfig], {}),
        {},
      ),
      /productionArchive/,
    )

    const invalidKeyConfig = join(dir, 'invalid-key.json')
    await writeFile(invalidKeyConfig, JSON.stringify({ registry: TARGET, token: 'inline-secret' }))
    await assert.rejects(
      () => resolveMirrorSyncOptions(
        parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry-config', invalidKeyConfig], {}),
        {},
      ),
      /invalid target npm registry configuration/,
    )

    const incrementalParsed = parseMirrorSyncArgs([
      '--upstream-registry', UPSTREAM,
      '--target-registry-config', configFile,
      '--incremental',
      '--concurrency', '4',
    ], {})
    assert.equal(incrementalParsed.incremental, true)
    assert.equal(incrementalParsed.concurrency, 4)
    const incrementalResolved = await resolveMirrorSyncOptions(incrementalParsed, {})
    assert.equal(incrementalResolved.incremental, true)
    assert.equal(incrementalResolved.concurrency, 4)

    assert.throws(
      () => parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry', TARGET, '--concurrency', '0'], {}),
      /invalid --concurrency/,
    )
    assert.throws(
      () => parseMirrorSyncArgs(['--upstream-registry', UPSTREAM, '--target-registry', TARGET, '--concurrency', '17'], {}),
      /between 1 and 16/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('incremental mirror sync copies only missing current-catalog artifacts without backfilling unreferenced history', {
  category: 'unit',
  reason: 'Verifies --incremental avoids full Verdaccio history scans, skips already-present packages without upstream packument fetches, syncs missing active versions, and commits the merged catalog.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'mirror-sync-incremental-'))
  const telemetry = setupTelemetry({ serviceName: 'mirror-sync-incremental-test' })
  try {
    const seedPkg = (
      reg: Awaited<ReturnType<typeof startMockRegistry>>,
      pkgName: string,
      versions: Array<{ version: string; bytes: Buffer }>,
      latest: string,
    ) => {
      const versionMap: Record<string, any> = {}
      for (const { version, bytes } of versions) {
        const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
        const shasum = createHash('sha1').update(bytes).digest('hex')
        const filename = `${pkgName.split('/')[1]}-${version}.tgz`
        reg.tarballs.set(`${pkgName}/-/${filename}`, bytes)
        versionMap[version] = {
          name: pkgName,
          version,
          dist: {
            integrity,
            shasum,
            tarball: `${reg.baseUrl}${pkgName}/-/${filename}`,
          },
        }
      }
      reg.packages.set(pkgName, {
        name: pkgName,
        'dist-tags': { latest },
        versions: versionMap,
      })
    }

    const alphaOldBytes = Buffer.from('alpha-1.0.0-ancient-history')
    const alphaNewBytes = Buffer.from('alpha-2.0.0-current-release')
    const betaBytes = Buffer.from('beta-1.0.0-already-synced')
    const alphaPkg = '@icode-teams/component-alpha'
    const betaPkg = '@icode-teams/component-beta'

    seedPkg(upstream, alphaPkg, [
      { version: '1.0.0', bytes: alphaOldBytes },
      { version: '2.0.0', bytes: alphaNewBytes },
    ], '2.0.0')
    seedPkg(upstream, betaPkg, [{ version: '1.0.0', bytes: betaBytes }], '1.0.0')
    seedPkg(target, betaPkg, [{ version: '1.0.0', bytes: betaBytes }], '1.0.0')

    const relAlphaNew = sampleRelease('alpha', '2.0.0', upstream.baseUrl)
    relAlphaNew.npmArtifact = {
      ...relAlphaNew.npmArtifact!,
      integrity: `sha512-${createHash('sha512').update(alphaNewBytes).digest('base64')}`,
      tarball: `${upstream.baseUrl}${alphaPkg}/-/component-alpha-2.0.0.tgz`,
    }
    const relBeta = sampleRelease('beta', '1.0.0', upstream.baseUrl)
    relBeta.npmArtifact = {
      ...relBeta.npmArtifact!,
      integrity: `sha512-${createHash('sha512').update(betaBytes).digest('base64')}`,
      tarball: `${upstream.baseUrl}${betaPkg}/-/component-beta-1.0.0.tgz`,
    }
    const comb = sampleCombination([relAlphaNew, relBeta], { createdAt: '2026-12-14T00:00:00.000Z', scope: 'incremental-fixture' })
    const upstreamCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '2'.repeat(64),
      releases: {
        alpha: { '2.0.0': relAlphaNew },
        beta: { '1.0.0': relBeta },
      },
      platform: {},
      bootstrap: {},
      features: {},
      combinations: { [comb.id]: comb },
    }
    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-seed-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      { catalog: upstreamCatalog },
    )

    upstream.recorded.length = 0
    target.recorded.length = 0

    const report = await syncMirrorRegistry({
      upstreamRegistry: upstream.baseUrl,
      targetRegistry: target.baseUrl,
      token: 'target-auth-token',
      cacheDir: join(workDir, 'sync-cache'),
      noProxy: '127.0.0.1,localhost',
      incremental: true,
      concurrency: 4,
    })

    assert.equal(report.mode, 'incremental')
    assert.equal(report.step1.failuresCount, 0)
    assert.equal(report.step1.packagesChecked, 2)
    assert.deepEqual(report.step1.versionsSynced, [`${alphaPkg}@2.0.0`])
    assert.equal(report.step1.versionsSkipped, 1)
    assert.equal(report.step2.error, undefined)
    assert.equal(report.step2.committed, true)
    assert.deepEqual(report.step2.missingArtifacts, [])

    const targetAlphaVersions = Object.keys(target.packages.get(alphaPkg)?.versions ?? {})
    assert.deepEqual(targetAlphaVersions, ['2.0.0'])

    assert.equal(upstream.recorded.some(req => req.path.includes('/-/verdaccio/data/packages')), false)
    assert.equal(
      upstream.recorded.some(req => req.method === 'GET' && decodeURIComponent(req.path) === `/npm/${betaPkg}`),
      false,
    )

    await assert.rejects(
      () => syncMirrorRegistry({
        upstreamRegistry: upstream.baseUrl,
        targetRegistry: target.baseUrl,
        token: 'target-auth-token',
        incremental: true,
        skipCatalog: true,
      }),
      /incremental mirror sync requires catalog discovery/,
    )
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('mirror sync CLI --feed-config and syncMirrorRegistry enforce per-role feed auth and fail closed on 401 promotions', {
  category: 'unit',
  reason: 'Verifies --feed-config relative credential resolution, authenticated external feed syncing across roles, optional 404 promotions skipping, and strict failure on HTTP 401 without silent swallowing.',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mirror-sync-feed-config-'))
  const upCred = Buffer.from('ext-reader:up-secret').toString('base64')
  const targetPubCred = Buffer.from('ext-pub:pub-secret').toString('base64')
  const targetPromCred = Buffer.from('ext-prom:prom-secret').toString('base64')
  const pkgBytes = Buffer.from('signed-ext-tarball')
  const pkgIntegrity = `sha512-${createHash('sha512').update(pkgBytes).digest('base64')}`
  const pkgShasum = createHash('sha1').update(pkgBytes).digest('hex')
  let promotionsMode: 'ok' | '404' | '401' = '404'

  const upstreamFeedServer = createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
    if (req.headers.authorization !== `Basic ${upCred}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const base = `http://127.0.0.1:${(upstreamFeedServer.address() as { port: number }).port}/`
    if (reqPath === '/@teams-private-ext/plugins') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: '@teams-private-ext/plugins',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: '@teams-private-ext/plugins',
            version: '1.0.0',
            dist: { integrity: pkgIntegrity, shasum: pkgShasum, tarball: `${base}@teams-private-ext/plugins/-/plugins-1.0.0.tgz` },
          },
        },
      }))
      return
    }
    if (reqPath === '/@teams-private-ext/promotions') {
      if (promotionsMode === '404') {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
        return
      }
      if (promotionsMode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized promotions' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: '@teams-private-ext/promotions',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: '@teams-private-ext/promotions',
            version: '1.0.0',
            dist: { integrity: pkgIntegrity, shasum: pkgShasum, tarball: `${base}@teams-private-ext/promotions/-/promotions-1.0.0.tgz` },
          },
        },
      }))
      return
    }
    if (reqPath.endsWith('.tgz')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(pkgBytes)
      return
    }
    res.writeHead(404).end()
  })

  const targetRecorded: Array<{ method: string; path: string; auth: string | undefined }> = []
  const targetStored = new Map<string, Record<string, { dist: { integrity: string } }>>()
  const targetFeedServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
    const auth = req.headers.authorization
    targetRecorded.push({ method: req.method ?? 'GET', path: reqPath, auth })
    if (reqPath === '/@teams-private-ext/plugins' && auth !== `Basic ${targetPubCred}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    if (reqPath === '/@teams-private-ext/promotions' && auth !== `Basic ${targetPromCred}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    const pkgName = reqPath.replace(/^\//, '')
    if (req.method === 'GET') {
      const versions = targetStored.get(pkgName)
      if (!versions) {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: pkgName, versions }))
      return
    }
    if (req.method === 'PUT') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { versions: Record<string, { dist: { integrity: string } }> }
      const existing = targetStored.get(pkgName) ?? {}
      Object.assign(existing, body.versions)
      targetStored.set(pkgName, existing)
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(405).end()
  })

  await Promise.all([
    new Promise<void>(resolveListen => upstreamFeedServer.listen(0, '127.0.0.1', resolveListen)),
    new Promise<void>(resolveListen => targetFeedServer.listen(0, '127.0.0.1', resolveListen)),
  ])
  const upstreamMain = await startMockRegistry()
  const upstreamFeedUrl = `http://127.0.0.1:${(upstreamFeedServer.address() as { port: number }).port}/`
  const targetFeedUrl = `http://127.0.0.1:${(targetFeedServer.address() as { port: number }).port}/`

  try {
    await mkdir(join(dir, 'creds'), { recursive: true })
    await writeFile(join(dir, 'creds', 'up.tok'), upCred + '\n', { mode: 0o600 })
    await writeFile(join(dir, 'creds', 'pub.tok'), targetPubCred + '\n', { mode: 0o600 })
    await writeFile(join(dir, 'creds', 'prom.tok'), targetPromCred + '\n', { mode: 0o600 })
    const feedCfg = join(dir, 'mirror-feeds.json')
    await writeFile(feedCfg, JSON.stringify({
      feeds: [{
        scope: 'teams-private-ext',
        upstreamRegistry: upstreamFeedUrl,
        upstreamTokenFile: 'creds/up.tok',
        upstreamAuthScheme: 'Basic',
        targetPluginsTokenFile: 'creds/pub.tok',
        targetPluginsAuthScheme: 'Basic',
        targetPromotionsTokenFile: 'creds/prom.tok',
        targetPromotionsAuthScheme: 'Basic',
      }],
    }))

    const resolved = await resolveMirrorSyncOptions(
      parseMirrorSyncArgs([
        '--upstream-registry', upstreamMain.baseUrl,
        '--target-registry', targetFeedUrl,
        '--token-env', 'TARGET_NPM_TOKEN',
        '--feed-config', feedCfg,
        '--skip-catalog',
      ], {}),
      { TARGET_NPM_TOKEN: 'main-token' },
    )
    assert.equal(resolved.feeds?.length, 1)
    assert.equal(resolved.feeds?.[0]?.upstreamTokenFile, join(dir, 'creds', 'up.tok'))
    assert.equal(resolved.feeds?.[0]?.targetPluginsTokenFile, join(dir, 'creds', 'pub.tok'))
    assert.equal(resolved.feeds?.[0]?.targetPromotionsTokenFile, join(dir, 'creds', 'prom.tok'))

    const reportOptional404 = await syncMirrorRegistry({ ...resolved, cacheDir: join(dir, 'cache-1') })
    assert.equal(reportOptional404.step1.failuresCount, 0)
    assert.deepEqual(reportOptional404.feedsSynced?.[0]?.versionsSynced, ['@teams-private-ext/plugins@1.0.0'])

    promotionsMode = '401'
    const report401NotSwallowed = await syncMirrorRegistry({ ...resolved, cacheDir: join(dir, 'cache-2') })
    assert.equal(report401NotSwallowed.step1.failuresCount, 1)
    assert.equal(report401NotSwallowed.step1.failures[0]?.target, '@teams-private-ext/promotions')
    assert.match(report401NotSwallowed.step1.failures[0]?.error ?? '', /HTTP 401/)

    promotionsMode = 'ok'
    const reportWithPromotions = await syncMirrorRegistry({ ...resolved, cacheDir: join(dir, 'cache-3') })
    assert.equal(reportWithPromotions.step1.failuresCount, 0)
    assert.deepEqual(reportWithPromotions.feedsSynced?.[0]?.versionsSynced, ['@teams-private-ext/promotions@1.0.0'])
    assert.equal(reportWithPromotions.feedsSynced?.[0]?.versionsSkipped, 1)
    assert.ok(targetRecorded.some(r => r.method === 'PUT' && r.path === '/@teams-private-ext/plugins' && r.auth === `Basic ${targetPubCred}`))
    assert.ok(targetRecorded.some(r => r.method === 'PUT' && r.path === '/@teams-private-ext/promotions' && r.auth === `Basic ${targetPromCred}`))

    await assert.rejects(
      () => syncMirrorRegistry({
        upstreamRegistry: upstreamMain.baseUrl,
        targetRegistry: targetFeedUrl,
        token: 'main-token',
        skipCatalog: true,
        feeds: [
          { scope: 'teams-private-ext' },
          { scope: 'teams-private-ext' },
        ],
      }),
      /duplicate mirror sync feed scope/,
    )
  } finally {
    await upstreamMain.close()
    await new Promise<void>(resolveClose => upstreamFeedServer.close(() => resolveClose()))
    await new Promise<void>(resolveClose => targetFeedServer.close(() => resolveClose()))
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('formatAuthorizationHeader allows printable double quotes while rejecting header-injection control bytes', {
  category: 'unit',
  reason: 'Direct HTTP Authorization headers sent by undici must accept Verdaccio tokens containing double quotes (matching libnpmpublish and npm-transfer) while still rejecting empty tokens, CR, LF, and NUL bytes.',
}, () => {
  assert.equal(formatAuthorizationHeader(undefined), undefined)
  assert.equal(formatAuthorizationHeader('tok"en-value'), 'Bearer tok"en-value')
  assert.equal(formatAuthorizationHeader(' "quoted-token" ', 'Bearer'), 'Bearer "quoted-token"')
  assert.equal(formatAuthorizationHeader('abc"def', 'Basic'), 'Basic abc"def')
  assert.throws(() => formatAuthorizationHeader(''), /invalid registry authorization token/)
  assert.throws(() => formatAuthorizationHeader('   '), /invalid registry authorization token/)
  assert.throws(() => formatAuthorizationHeader('tok\ren'), /invalid registry authorization token/)
  assert.throws(() => formatAuthorizationHeader('tok\nen'), /invalid registry authorization token/)
  assert.throws(() => formatAuthorizationHeader('tok\0en'), /invalid registry authorization token/)
  assert.throws(() => formatAuthorizationHeader('token', 'Digest' as never), /invalid registry authScheme/)
})
