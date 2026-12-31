// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { checkNodeRuntime } from '../../../release/build/check-runtime.js'
import { createTarArchive } from '../../../../framework/shared/archive/safe-tar.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { caseTest } from '../../../testing/flow-test.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import {
  OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE,
  OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME,
  checkedOfflineReleaseBundleManifest,
} from '../../../release/contracts/offline-bundle.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import {
  parseExportReleaseBundleArgs,
  resolveExportReleaseBundleOptions,
} from '../../../release/export-release-bundle.js'
import {
  parseImportReleaseBundleArgs,
  resolveImportReleaseBundleOptions,
} from '../../../release/import-release-bundle.js'
import {
  commitNpmReleaseCatalog,
  fetchNpmReleaseCatalog,
} from '../../../release/src/npm-release-catalog.js'
import {
  OfflineBundleImportError,
  checkPrivatePluginSdkCompatibility,
  exportOfflineReleaseBundle,
  formatSha256Sums,
  importOfflineReleaseBundle,
  verifyOfflineReleaseBundle,
} from '../../../release/src/offline-release-bundle.js'
import { createProductRelease } from '../../../release/src/product-release.js'
import {
  combinationId,
  releaseMetadataSha256,
  releaseSnapshotBytes,
} from '../../../release/src/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'

const runExecFile = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const catalogDocumentSha256 = (document: unknown): string => sha256(Buffer.from(JSON.stringify(document)))

function sampleRelease(
  componentId: string,
  version: string,
  registry: string,
  tarballBytes: Buffer,
  extra: Partial<ReleaseManifest> = {},
): ReleaseManifest {
  const pkgKind = ['server-install', 'server-runtime', 'server-deployment'].includes(componentId) ? 'installation' : 'component'
  const pkgName = `@icode-teams/${pkgKind}-${componentId}`
  const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
  const sha = createHash('sha256').update(tarballBytes).digest('hex')
  const base: ReleaseManifest = {
    componentId,
    version,
    hostApi: '4',
    publisher: 'icode-teams-official',
    artifact: 'bundle.json',
    size: tarballBytes.length,
    sha256: sha,
    builtAt: '2026-12-20T00:00:00.000Z',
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
      tarball: `${registry}${pkgName}/-/${pkgKind}-${componentId}-${version}.tgz`,
      releaseFormat: 2,
      ...(pkgKind === 'component'
        ? {
            description: {
              sha256: createHash('sha256').update(snapshot).digest('hex'),
              size: snapshot.length,
            },
          }
        : {}),
    },
  }
}

function sampleCombination(
  releases: ReleaseManifest[],
  options: { createdAt: string; scope?: string; version?: string },
): ReleaseCombination {
  const body: Omit<ReleaseCombination, 'id'> = {
    schemaVersion: 2,
    ...(options.version ? { version: options.version } : {}),
    scope: options.scope ?? 'offline-fixture',
    source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) },
    operationKey: createHash('sha256').update(`${options.createdAt}:${options.scope ?? 'offline-fixture'}`).digest('hex'),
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

  await new Promise<void>(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address() as { port: number }
  baseUrl = `http://127.0.0.1:${address.port}/npm/`
  let closed = false
  return {
    baseUrl,
    recorded,
    packages,
    tarballs,
    close: () => {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise<void>(resolvePromise => server.close(() => resolvePromise()))
    },
  }
}

function seedMockPackage(
  reg: Awaited<ReturnType<typeof startMockRegistry>>,
  pkgName: string,
  versions: Array<{ version: string; bytes: Buffer; filename?: string }>,
  latest: string,
): void {
  const versionMap: Record<string, any> = {}
  for (const item of versions) {
    const integrity = `sha512-${createHash('sha512').update(item.bytes).digest('base64')}`
    const shasum = createHash('sha1').update(item.bytes).digest('hex')
    const filename = item.filename ?? `${pkgName.split('/').pop()}-${item.version}.tgz`
    reg.tarballs.set(`${pkgName}/-/${filename}`, item.bytes)
    versionMap[item.version] = {
      name: pkgName,
      version: item.version,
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

async function createSyntheticSdkTarball(workDir: string, version = '1.1.0'): Promise<string> {
  const stageDir = join(workDir, `sdk-src-${version}`)
  await mkdir(join(stageDir, 'package', 'dist', 'host'), { recursive: true })
  await writeFile(
    join(stageDir, 'package', 'package.json'),
    JSON.stringify({
      name: OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME,
      version,
      type: 'module',
      sideEffects: false,
      files: ['dist'],
      exports: { './host': './dist/host/index.js' },
      peerDependencies: { react: '^19.0.0', antd: '^6.0.0' },
    }, null, 2) + '\n',
  )
  await writeFile(join(stageDir, 'package', 'dist', 'host', 'index.js'), 'export const sdkMarker = true\n')
  const tgzPath = join(workDir, `icode-teams-plugin-sdk-${version}.tgz`)
  await createTarArchive(
    { file: tgzPath, cwd: stageDir, gzip: true, portable: true, mtime: new Date(0) },
    ['package/package.json', 'package/dist/host/index.js'],
  )
  return tgzPath
}

function buildRawUstarTarGz(entries: Array<{ name: string; typeflag: string; content?: Buffer; linkname?: string }>): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0)
    const content = entry.content ?? Buffer.alloc(0)
    header.write(entry.name, 0, Math.min(100, entry.name.length), 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write(entry.typeflag, 156, 1, 'ascii')
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(100, entry.linkname.length), 'utf8')
    }
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let checksum = 0
    for (let i = 0; i < 512; i++) checksum += header[i]!
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (content.length > 0) {
      blocks.push(content)
      const remainder = content.length % 512
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

caseTest('client runtime archive checks cover copied packages inside npm on Windows and Unix', {
  category: 'unit', reason: 'Checks actual nested manifests without unpacking or executing runtime code.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-archive-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const npm = 'node_modules/npm'
  const nested = npm + '/node_modules/path-scurry'
  const archive = join(root, 'runtime.tar.gz')
  const zip = join(root, 'runtime.zip')
  await mkdir(join(root, 'node/lib', nested), { recursive: true })
  const check = async (dependencies: Record<string, string>) => {
    const contents = {
      [npm + '/package.json']: Buffer.from(JSON.stringify({ name: 'npm', version: '1.0.0', dependencies })),
      [nested + '/package.json']: Buffer.from(JSON.stringify({ name: 'path-scurry', version: '3.0.3' })),
    }
    for (const [name, bytes] of Object.entries(contents)) await writeFile(join(root, 'node/lib', name), bytes)
    await writeFile(zip, zipSync(contents))
    await createTarArchive({ file: archive, cwd: root, gzip: true }, ['node'])
  }
  await check({ 'path-scurry': '3.0.3' })
  for (const file of [archive, zip]) await checkNodeRuntime(file)
  await check({})
  for (const file of [archive, zip]) await assert.rejects(checkNodeRuntime(file), /Development dependency.*path-scurry/)
})

caseTest('offline release bundle exports from upstream, verifies checksums, imports offline with SDK, and skips unchanged versions on re-import', {
  category: 'unit',
  caseId: 'dlv-airgap-release-bundle-roundtrip',
  quality: {
    title: '离线发布包导出校验、含 SDK 离线导入与幂等复导',
    summary: '验证上游导出离线包与 SHA256SUMS 后关闭上游，执行干跑与离线导入（含 plugin-sdk 与运行时）及二次幂等跳过。',
    domainKey: 'eng-release',
    relatedDomainKeys: ['ops-deployment-devices', 'plat-control'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
    actors: ['admin', 'system'],
    steps: [
      '从上游导出目标版本离线发布包、SDK 与 SHA256SUMS 后关闭上游仓库',
      '校验离线包完整性并执行 dry-run 确认零写入，再正式导入目标内网仓库',
      '二次重导同一离线包，核验已导入版本与 SDK 全部跳过且目录零重复提交',
    ],
  },
  reason: 'Exercises full air-gapped export, SHA256SUMS verification, offline import after upstream shutdown (including plugin-sdk and bootstrap runtimes), dry-run, and idempotent re-import.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const dryRunTarget = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-e2e-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-e2e-test' })

  try {
    const version = '2.0.0'
    const alphaOldBytes = Buffer.from('alpha-1.0.0-unreferenced')
    const alphaBytes = Buffer.from('alpha-2.0.0-active')
    const serverInstallBytes = Buffer.from('server-install-2.0.0')
    const platformDocBytes = Buffer.from('installation-platform-2.0.0')
    const winAppBytes = Buffer.from('win32-app-2.0.0')
    const winNodeBytes = Buffer.from('win32-node-24.14.1')

    const clientReleases = clientPlatformIds.map(componentId => {
      const bytes = Buffer.from(`client-${componentId}-${version}`)
      seedMockPackage(upstream, `@icode-teams/component-${componentId}`, [{ version, bytes }], version)
      return sampleRelease(componentId, version, upstream.baseUrl, bytes, { type: 'platform', hostApi: 'component-v1' })
    })

    seedMockPackage(upstream, '@icode-teams/component-alpha', [
      { version: '1.0.0', bytes: alphaOldBytes },
      { version, bytes: alphaBytes },
    ], version)
    seedMockPackage(upstream, '@icode-teams/installation-server-install', [{ version, bytes: serverInstallBytes }], version)
    seedMockPackage(upstream, '@icode-teams/installation-platform', [{ version, bytes: platformDocBytes }], version)
    seedMockPackage(upstream, '@icode-teams/installation-bootstrap-win32-x64', [{ version, bytes: winAppBytes, filename: `app-${version}.tgz` }], version)
    seedMockPackage(upstream, '@icode-teams/installation-node-win32-x64', [{ version: '24.14.1', bytes: winNodeBytes, filename: 'node-24.14.1.tgz' }], '24.14.1')

    const relAlpha = sampleRelease('alpha', version, upstream.baseUrl, alphaBytes, { hostApi: '6', sourceKind: 'teams' })
    const relServerInstall = sampleRelease('server-install', version, upstream.baseUrl, serverInstallBytes, { hostApi: 'package-v1' })
    const platformDoc = {
      product: 'icode-teams-client',
      version,
      components: clientPlatformIds.map(componentId => ({ componentId, version })),
      bootstrap: { hostApis: ['4', '5', '6'], requiredCapabilities: ['account'], requiredRuntimes: [] },
      npmArtifact: {
        registry: upstream.baseUrl,
        name: '@icode-teams/installation-platform',
        version,
        integrity: `sha512-${createHash('sha512').update(platformDocBytes).digest('base64')}`,
        tarball: `${upstream.baseUrl}@icode-teams/installation-platform/-/installation-platform-${version}.tgz`,
        releaseFormat: 2 as const,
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
              sha256: sha256(winAppBytes),
              size: winAppBytes.length,
              npmArtifact: {
                registry: upstream.baseUrl,
                name: '@icode-teams/installation-bootstrap-win32-x64',
                version,
                integrity: `sha512-${createHash('sha512').update(winAppBytes).digest('base64')}`,
                tarball: `${upstream.baseUrl}@icode-teams/installation-bootstrap-win32-x64/-/app-${version}.tgz`,
                releaseFormat: 2 as const,
              },
            },
            'runtime.zip': {
              sha256: sha256(winNodeBytes),
              size: winNodeBytes.length,
              npmArtifact: {
                registry: upstream.baseUrl,
                name: '@icode-teams/installation-node-win32-x64',
                version: '24.14.1',
                integrity: `sha512-${createHash('sha512').update(winNodeBytes).digest('base64')}`,
                tarball: `${upstream.baseUrl}@icode-teams/installation-node-win32-x64/-/node-24.14.1.tgz`,
                releaseFormat: 2 as const,
              },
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
      operationKey: createHash('sha256').update('offline-client-install').digest('hex'),
      createdAt: '2026-12-20T01:00:00.000Z',
      projectDefault: false,
      runtimes: [],
      members: [
        ...clientReleases.map(rel => ({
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
          builtAt: '2026-12-20T00:00:00.000Z',
          hostApi: 'package-v1',
          dependencies: [],
        },
        {
          componentId: 'bootstrap',
          version,
          sha256: bootstrapDigest,
          metadataSha256: bootstrapDigest,
          source,
          builtAt: '2026-12-20T00:00:00.000Z',
          hostApi: 'package-v1',
          dependencies: [],
        },
      ],
    }
    const installation: ReleaseCombination = { ...installationBody, id: combinationId(installationBody) }
    const clientProduct = createProductRelease('client', '0.3.0-corp.1', clientReleases, '2026-12-20T02:00:00.000Z', {
      combination: installation,
      assemblyInputSha256: 'b'.repeat(64),
      source,
    })
    const featureComb = sampleCombination([relAlpha, relServerInstall], { createdAt: '2026-12-20T03:00:00.000Z' })

    const upstreamCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '1'.repeat(64),
      releases: {
        ...Object.fromEntries(clientReleases.map(rel => [rel.componentId, { [version]: rel }])),
        alpha: { [version]: relAlpha },
        'server-install': { [version]: relServerInstall },
      },
      platform: { [version]: platformDoc },
      bootstrap: { [version]: bootstrapDoc },
      features: {},
      combinations: {
        [installation.id]: installation,
        [clientProduct.id]: clientProduct,
        [featureComb.id]: featureComb,
      },
    }

    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      { catalog: upstreamCatalog },
    )

    const sdkTarball = await createSyntheticSdkTarball(workDir, '1.1.0')
    const bundlePath = join(workDir, 'release', 'icode-teams-0.3.0-corp.1-release.tar.gz')
    const exportReport = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundlePath,
      releaseVersion: '0.3.0-corp.1',
      sdkTarball,
      cacheDir: join(workDir, 'export-cache'),
      concurrency: 4,
    })

    assert.equal(exportReport.releaseVersion, '0.3.0-corp.1')
    assert.equal(exportReport.mode, 'incremental')
    assert.equal(exportReport.checksumsFile, join(dirname(bundlePath), 'SHA256SUMS.txt'))
    assert.equal(exportReport.sdk?.name, OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME)
    assert.equal(exportReport.sdk?.version, '1.1.0')
    assert.equal(exportReport.products?.client?.version, '0.3.0-corp.1')
    assert.equal(exportReport.packages.some(p => p.name === '@icode-teams/component-alpha' && p.version === '1.0.0'), false)
    assert.equal(exportReport.packages.some(p => p.name === '@icode-teams/component-alpha' && p.version === version), true)
    assert.equal(exportReport.packages.some(p => p.name === '@icode-teams/installation-node-win32-x64' && p.version === '24.14.1'), true)

    await upstream.close()

    const verifyResult = await verifyOfflineReleaseBundle({ bundleFile: bundlePath })
    assert.equal(verifyResult.checksumsVerified, true)
    assert.equal(verifyResult.bundleSha256, exportReport.bundleSha256)
    assert.equal(verifyResult.verifiedSdk, true)
    assert.equal(verifyResult.verifiedPackages, exportReport.packagesCount)

    const dryRunReport = await importOfflineReleaseBundle({
      bundleFile: bundlePath,
      targetRegistry: dryRunTarget.baseUrl,
      dryRun: true,
      noProxy: '127.0.0.1,localhost',
    })
    assert.equal(dryRunReport.dryRun, true)
    assert.equal(dryRunReport.step1.versionsImportedCount, 0)
    assert.equal(dryRunReport.step1.versionsPlannedCount, exportReport.packagesCount + 1)
    assert.equal(dryRunReport.sdkImported?.status, 'planned')
    assert.equal(dryRunReport.step2.wouldCommit, true)
    assert.equal(dryRunTarget.recorded.some(req => req.method === 'PUT' || req.method === 'POST'), false)

    const importReport = await importOfflineReleaseBundle({
      bundleFile: bundlePath,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
      concurrency: 4,
    })

    assert.equal(importReport.bundleSha256, exportReport.bundleSha256)
    assert.equal(importReport.checksumsVerified, true)
    assert.equal(importReport.releaseVersion, '0.3.0-corp.1')
    assert.equal(importReport.sdkImported?.name, OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME)
    assert.equal(importReport.sdkImported?.version, '1.1.0')
    assert.equal(importReport.sdkImported?.status, 'imported')
    assert.equal(importReport.step1.failuresCount, 0)
    assert.equal(importReport.step1.versionsImportedCount, exportReport.packagesCount + 1)
    assert.equal(importReport.step1.versionsSkipped, 0)
    assert.equal(importReport.step2.committed, true)
    assert.equal(importReport.step2.error, undefined)

    const targetSdk = target.packages.get(OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME)
    assert.ok(targetSdk?.versions['1.1.0'])
    assert.equal(targetSdk?.['dist-tags']?.latest, '1.1.0')
    assert.ok(target.packages.get('@icode-teams/installation-node-win32-x64')?.versions['24.14.1'])

    const fetchedTarget = await fetchNpmReleaseCatalog({
      registry: target.baseUrl,
      cache: join(workDir, 'target-verify-cache'),
      noProxy: '127.0.0.1,localhost',
      observe: telemetry.observe,
    })
    assert.ok(fetchedTarget)
    const targetAlpha = fetchedTarget.catalog.releases.alpha?.[version] as ReleaseManifest | undefined
    assert.equal(targetAlpha?.npmArtifact?.registry, target.baseUrl)
    assert.ok(targetAlpha?.npmArtifact?.tarball.startsWith(target.baseUrl))

    const reimportReport = await importOfflineReleaseBundle({
      bundleFile: bundlePath,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
    })
    assert.equal(reimportReport.step1.versionsImportedCount, 0)
    assert.equal(reimportReport.step1.versionsSkipped, exportReport.packagesCount + 1)
    assert.equal(reimportReport.sdkImported?.status, 'skipped')
    assert.equal(reimportReport.step2.committed, false)
    assert.equal(reimportReport.step2.added.releases, 0)
    assert.equal(reimportReport.step2.added.combinations, 0)
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await dryRunTarget.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('offline release bundle verification rejects 1-byte archive tamper, inner tarball tamper, extra files, path traversal, and symlinks', {
  category: 'unit',
  caseId: 'dlv-airgap-release-bundle-tamper-reject',
  quality: {
    title: '离线发布包单字节篡改、夹带文件、路径穿越与符号链接拒收',
    summary: '验证离线发布包在 SHA256SUMS、内层 sha256/sha512、未声明文件、路径穿越及符号链接异常下严格 fail-closed。',
    domainKey: 'eng-release',
    relatedDomainKeys: ['ops-deployment-devices', 'plat-observability'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'airgap-isolation' },
    ],
    actors: ['admin', 'system'],
    steps: [
      '对归档外层与内层制品分别执行单字节篡改并校验，验证显式拒绝且不触达目标仓库',
      '构造夹带额外文件、相对/绝对路径穿越及符号链接归档并验证全部拒收',
      '校验非支持 schemaVersion 与缺失文件声明清单均触发显式校验失败',
    ],
  },
  reason: 'Verifies fail-closed tamper resistance across SHA256SUMS, manifest file digests, sha512 tarball integrity, archive smuggling, traversal, and symlink attacks.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-tamper-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-tamper-test' })

  try {
    const pkgBytes = Buffer.from('tamper-test-package-payload')
    seedMockPackage(upstream, '@icode-teams/component-alpha', [{ version: '1.0.0', bytes: pkgBytes }], '1.0.0')
    const relA = sampleRelease('alpha', '1.0.0', upstream.baseUrl, pkgBytes)
    const comb = sampleCombination([relA], { createdAt: '2026-12-20T01:00:00.000Z' })
    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      {
        catalog: {
          schemaVersion: 2,
          revision: '1'.repeat(64),
          releases: { alpha: { '1.0.0': relA } },
          platform: {},
          bootstrap: {},
          features: {},
          combinations: { [comb.id]: comb },
        },
      },
    )

    const bundlePath = join(workDir, 'good', 'icode-teams-1.0.0-release.tar.gz')
    const exportReport = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundlePath,
      releaseVersion: '1.0.0',
    })

    const flippedPath = join(workDir, 'flipped', basename(bundlePath))
    await mkdir(dirname(flippedPath), { recursive: true })
    const rawArchive = Buffer.from(await readFile(bundlePath))
    rawArchive[Math.floor(rawArchive.length / 2)]! ^= 0x01
    await writeFile(flippedPath, rawArchive)
    await writeFile(join(dirname(flippedPath), 'SHA256SUMS.txt'), await readFile(exportReport.checksumsFile))

    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: flippedPath }),
      /SHA-256 mismatch/,
    )
    await assert.rejects(
      () => importOfflineReleaseBundle({ bundleFile: flippedPath, targetRegistry: target.baseUrl, token: 'tok' }),
      /SHA-256 mismatch/,
    )
    assert.equal(target.recorded.length, 0)

    const extractedDir = join(workDir, 'extracted-good')
    const verified = await verifyOfflineReleaseBundle({ bundleFile: bundlePath, extractDir: extractedDir })
    const pkgEntry = verified.manifest.packages[0]!

    const tamperedInnerDir = join(workDir, 'tampered-inner-sha256')
    await mkdir(dirname(join(tamperedInnerDir, pkgEntry.file)), { recursive: true })
    await writeFile(join(tamperedInnerDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE), await readFile(join(extractedDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE)))
    await writeFile(join(tamperedInnerDir, verified.manifest.catalog.file), await readFile(join(extractedDir, verified.manifest.catalog.file)))
    const corruptedPkg = Buffer.from(await readFile(join(extractedDir, pkgEntry.file)))
    corruptedPkg[0]! ^= 0xff
    await writeFile(join(tamperedInnerDir, pkgEntry.file), corruptedPkg)

    const tamperedInnerBundle = join(workDir, 'tampered-inner.tar.gz')
    await createTarArchive(
      { file: tamperedInnerBundle, cwd: tamperedInnerDir, gzip: true, portable: true },
      [OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE, verified.manifest.catalog.file, pkgEntry.file],
    )
    const tamperedInnerSha = sha256(await readFile(tamperedInnerBundle))
    const tamperedInnerSums = join(workDir, 'tampered-inner.sha256')
    await writeFile(tamperedInnerSums, formatSha256Sums([{ sha256: tamperedInnerSha, filename: basename(tamperedInnerBundle) }]))

    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: tamperedInnerBundle, checksumsFile: tamperedInnerSums }),
      /file SHA-256 mismatch/,
    )

    const updatedManifest = structuredClone(verified.manifest)
    const corruptedSha256 = sha256(corruptedPkg)
    updatedManifest.packages[0]!.sha256 = corruptedSha256
    updatedManifest.files[pkgEntry.file]!.sha256 = corruptedSha256
    await writeFile(join(tamperedInnerDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE), JSON.stringify(updatedManifest, null, 2))
    const tamperedSha512Bundle = join(workDir, 'tampered-sha512.tar.gz')
    await createTarArchive(
      { file: tamperedSha512Bundle, cwd: tamperedInnerDir, gzip: true, portable: true },
      [OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE, verified.manifest.catalog.file, pkgEntry.file],
    )
    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: tamperedSha512Bundle, requireChecksums: false }),
      /sha512 integrity mismatch/,
    )

    const extraFileDir = join(workDir, 'extra-file-stage')
    await mkdir(dirname(join(extraFileDir, pkgEntry.file)), { recursive: true })
    await writeFile(join(extraFileDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE), await readFile(join(extractedDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE)))
    await writeFile(join(extraFileDir, verified.manifest.catalog.file), await readFile(join(extractedDir, verified.manifest.catalog.file)))
    await writeFile(join(extraFileDir, pkgEntry.file), await readFile(join(extractedDir, pkgEntry.file)))
    await writeFile(join(extraFileDir, 'smuggled.txt'), 'unexpected')
    const smuggledBundle = join(workDir, 'smuggled.tar.gz')
    await createTarArchive(
      { file: smuggledBundle, cwd: extraFileDir, gzip: true, portable: true },
      [OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE, verified.manifest.catalog.file, pkgEntry.file, 'smuggled.txt'],
    )
    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: smuggledBundle, requireChecksums: false }),
      /unexpected file: smuggled\.txt/,
    )

    const traversalBundle = join(workDir, 'traversal.tar.gz')
    await writeFile(
      traversalBundle,
      buildRawUstarTarGz([{ name: '../escape.txt', typeflag: '0', content: Buffer.from('escape') }]),
    )
    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: traversalBundle, requireChecksums: false }),
      /escapes|warning|invalid|path/i,
    )

    const absoluteBundle = join(workDir, 'absolute.tar.gz')
    await writeFile(
      absoluteBundle,
      buildRawUstarTarGz([{ name: '/etc/evil.txt', typeflag: '0', content: Buffer.from('evil') }]),
    )
    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: absoluteBundle, requireChecksums: false }),
      /escapes|warning|absolute|root/i,
    )

    const symlinkBundle = join(workDir, 'symlink.tar.gz')
    await writeFile(
      symlinkBundle,
      buildRawUstarTarGz([{ name: 'packages/link.tgz', typeflag: '2', linkname: '/etc/passwd' }]),
    )
    await assert.rejects(
      () => verifyOfflineReleaseBundle({ bundleFile: symlinkBundle, requireChecksums: false }),
      /unsupported entry type|symlink/i,
    )

    assert.throws(
      () => checkedOfflineReleaseBundleManifest({ ...verified.manifest, schemaVersion: 2 }),
      /unsupported offline release bundle schemaVersion/,
    )
    assert.throws(
      () => checkedOfflineReleaseBundleManifest({ ...verified.manifest, files: {} }),
      /files missing declared entry/,
    )
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('offline bundle import preserves local enterprise private plugins and checks SDK compatibility across compatible, incompatible, and unchecked cases', {
  category: 'unit',
  caseId: 'dlv-airgap-release-bundle-private-plugin-preserve',
  quality: {
    title: '离线导入保留企业本地私有插件并校验 SDK/hostApi 兼容性',
    summary: '验证导入官方离线发布包后目标内网既有企业私有插件保持完好，并准确分类私有插件的 hostApi、SDK 与依赖兼容性。',
    domainKey: 'plat-framework-shared',
    relatedDomainKeys: ['eng-release', 'ops-deployment-devices'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'offline-upgrade-plugins' }],
    actors: ['admin', 'system'],
    steps: [
      '在目标内网预置企业私有插件后导入官方离线发布包',
      '核验合并后的目标目录保留原有企业私有插件版本与归档引用',
      '运行 checkPrivatePluginSdkCompatibility 验证兼容、不兼容与未检查三类判定',
    ],
  },
  reason: 'Verifies target-only private plugins survive official release bundle import intact and checkPrivatePluginSdkCompatibility accurately classifies hostApi, SDK range, and dependency compatibility.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-private-plugins-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-private-plugins-test' })

  try {
    const corpBytes = Buffer.from('corp-hello-1.0.0')
    seedMockPackage(target, '@icode-teams/component-corp-hello', [{ version: '1.0.0', bytes: corpBytes }], '1.0.0')
    const relCorpHello = sampleRelease('corp-hello', '1.0.0', target.baseUrl, corpBytes, {
      type: 'feature',
      hostApi: '6',
      sourceKind: 'third-party',
      publisher: '@teams-private-corp/plugins',
      dependencies: [{ componentId: 'account-access', range: '>=1.0.0 <2.0.0-0' }],
    })
    const initialTargetCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '9'.repeat(64),
      releases: {
        'corp-hello': { '1.0.0': relCorpHello },
      },
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
    }
    await commitNpmReleaseCatalog(
      {
        registry: target.baseUrl,
        cache: join(workDir, 'target-seed-cache'),
        token: 'target-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      { catalog: initialTargetCatalog },
    )

    const accountBytes = Buffer.from('account-access-1.2.0')
    const platformBytes = Buffer.from('platform-2.0.0')
    seedMockPackage(upstream, '@icode-teams/component-account-access', [{ version: '1.2.0', bytes: accountBytes }], '1.2.0')
    seedMockPackage(upstream, '@icode-teams/installation-platform', [{ version: '2.0.0', bytes: platformBytes }], '2.0.0')
    const relAccount = sampleRelease('account-access', '1.2.0', upstream.baseUrl, accountBytes, { hostApi: '5' })
    const comb = sampleCombination([relAccount], { createdAt: '2026-12-20T01:00:00.000Z', version: '2.0.0' })
    const upstreamCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '2'.repeat(64),
      releases: {
        'account-access': { '1.2.0': relAccount },
      },
      platform: {
        '2.0.0': {
          product: 'icode-teams-client',
          version: '2.0.0',
          components: [],
          bootstrap: { hostApis: ['5', '6'], requiredCapabilities: ['account'], requiredRuntimes: [] },
          npmArtifact: {
            registry: upstream.baseUrl,
            name: '@icode-teams/installation-platform',
            version: '2.0.0',
            integrity: `sha512-${createHash('sha512').update(platformBytes).digest('base64')}`,
            tarball: `${upstream.baseUrl}@icode-teams/installation-platform/-/installation-platform-2.0.0.tgz`,
            releaseFormat: 2,
          },
        },
      },
      bootstrap: {},
      features: {},
      combinations: { [comb.id]: comb },
    }
    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      { catalog: upstreamCatalog },
    )

    const sdkTarball = await createSyntheticSdkTarball(workDir, '1.1.0')
    const bundlePath = join(workDir, 'icode-teams-2.0.0-release.tar.gz')
    await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundlePath,
      releaseVersion: '2.0.0',
      sdkTarball,
    })

    const importReport = await importOfflineReleaseBundle({
      bundleFile: bundlePath,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
    })

    assert.deepEqual(importReport.preservedLocalComponents, ['corp-hello'])
    assert.deepEqual(importReport.privatePluginCompatibility.compatible, ['corp-hello'])
    assert.deepEqual(importReport.privatePluginCompatibility.incompatible, [])
    assert.deepEqual(importReport.privatePluginCompatibility.unchecked, [])

    const committed = await fetchNpmReleaseCatalog({
      registry: target.baseUrl,
      cache: join(workDir, 'target-verify-cache'),
      noProxy: '127.0.0.1,localhost',
      observe: telemetry.observe,
    })
    assert.ok(committed)
    assert.deepEqual(committed.catalog.releases['corp-hello']?.['1.0.0'], relCorpHello)
    assert.ok(committed.catalog.releases['account-access']?.['1.2.0'])

    const syntheticCatalog: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: '3'.repeat(64),
      releases: {
        'account-access': { '2.0.0': sampleRelease('account-access', '2.0.0', target.baseUrl, accountBytes) },
        'corp-good': {
          '1.0.0': {
            ...sampleRelease('corp-good', '1.0.0', target.baseUrl, corpBytes, {
              hostApi: '6',
              sourceKind: 'third-party',
              dependencies: [{ componentId: 'account-access', range: '>=2.0.0 <3.0.0-0' }],
            }),
            peerDependencies: { [OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME]: '^1.0.0' },
          },
        },
        'corp-bad-host': {
          '1.0.0': sampleRelease('corp-bad-host', '1.0.0', target.baseUrl, corpBytes, { hostApi: '3' }),
        },
        'corp-bad-sdk': {
          '1.0.0': {
            ...sampleRelease('corp-bad-sdk', '1.0.0', target.baseUrl, corpBytes, { hostApi: '6', sourceKind: 'third-party' }),
            sdkVersion: '^2.0.0',
          },
        },
        'corp-bad-dep': {
          '1.0.0': sampleRelease('corp-bad-dep', '1.0.0', target.baseUrl, corpBytes, {
            hostApi: '6',
            sourceKind: 'third-party',
            dependencies: [{ componentId: 'account-access', range: '>=1.0.0 <2.0.0-0' }],
          }),
        },
      },
      platform: {
        '2.0.0': {
          product: 'icode-teams-client',
          version: '2.0.0',
          components: [],
          bootstrap: { hostApis: ['5', '6'], requiredCapabilities: ['account'], requiredRuntimes: [] },
        },
      },
      bootstrap: {},
      features: {},
      combinations: {},
    }

    const compat = checkPrivatePluginSdkCompatibility(
      syntheticCatalog,
      '1.1.0',
      ['corp-good', 'corp-bad-host', 'corp-bad-sdk', 'corp-bad-dep', 'corp-missing'],
    )
    assert.deepEqual(compat.compatible, ['corp-good'])
    assert.deepEqual(compat.unchecked, ['corp-missing'])
    assert.equal(compat.incompatible.length, 3)
    assert.match(compat.incompatible.find(i => i.componentId === 'corp-bad-host')!.reason, /hostApi "3"/)
    assert.match(compat.incompatible.find(i => i.componentId === 'corp-bad-sdk')!.reason, /requires @icode-teams\/plugin-sdk "\^2\.0\.0"/)
    assert.match(compat.incompatible.find(i => i.componentId === 'corp-bad-dep')!.reason, /dependency account-access/)

    const withoutSdk = checkPrivatePluginSdkCompatibility(syntheticCatalog, undefined, ['corp-good'])
    assert.deepEqual(withoutSdk.unchecked, ['corp-good'])
    assert.deepEqual(withoutSdk.incompatible, [])
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('offline bundle import fails explicitly on immutable version conflict without overwriting target registry or committing catalog', {
  category: 'unit',
  reason: 'Verifies target registry versions with mismatched sha512 integrity fail closed, never overwrite existing tarballs, skip catalog commit, and return structured failure report via OfflineBundleImportError and CLI.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-conflict-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-conflict-test' })

  try {
    const pkgName = '@icode-teams/component-alpha'
    const upstreamBytes = Buffer.from('upstream-alpha-2.0.0-bytes')
    const targetConflictBytes = Buffer.from('target-existing-different-2.0.0-bytes')

    seedMockPackage(upstream, pkgName, [{ version: '2.0.0', bytes: upstreamBytes }], '2.0.0')
    seedMockPackage(target, pkgName, [{ version: '2.0.0', bytes: targetConflictBytes }], '2.0.0')

    const relA = sampleRelease('alpha', '2.0.0', upstream.baseUrl, upstreamBytes)
    const comb = sampleCombination([relA], { createdAt: '2026-12-20T01:00:00.000Z' })
    await commitNpmReleaseCatalog(
      {
        registry: upstream.baseUrl,
        cache: join(workDir, 'upstream-cache'),
        token: 'upstream-token',
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      {
        catalog: {
          schemaVersion: 2,
          revision: '4'.repeat(64),
          releases: { alpha: { '2.0.0': relA } },
          platform: {},
          bootstrap: {},
          features: {},
          combinations: { [comb.id]: comb },
        },
      },
    )

    const bundlePath = join(workDir, 'icode-teams-2.0.0-release.tar.gz')
    await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundlePath,
      releaseVersion: '2.0.0',
    })

    const originalTargetIntegrity = target.packages.get(pkgName)!.versions['2.0.0'].dist.integrity
    target.recorded.length = 0

    let caughtError: unknown
    try {
      await importOfflineReleaseBundle({
        bundleFile: bundlePath,
        targetRegistry: target.baseUrl,
        token: 'target-token',
        noProxy: '127.0.0.1,localhost',
      })
    } catch (error) {
      caughtError = error
    }

    assert.ok(caughtError instanceof OfflineBundleImportError)
    assert.equal(caughtError.report.step1.failuresCount, 1)
    assert.equal(caughtError.report.step1.failures[0]!.target, `${pkgName}@2.0.0`)
    assert.match(caughtError.report.step1.failures[0]!.error, /immutable version conflict/)
    assert.equal(caughtError.report.step2.skipped, true)
    assert.equal(caughtError.report.step2.committed, false)
    assert.equal(target.packages.get(pkgName)!.versions['2.0.0'].dist.integrity, originalTargetIntegrity)
    assert.equal(target.recorded.some(req => req.method === 'PUT' || req.method === 'POST'), false)

    const tokenFile = join(workDir, 'token')
    await writeFile(tokenFile, 'target-token\n', { mode: 0o600 })
    await chmod(tokenFile, 0o600)
    let cliExitCode = 0
    let cliStdout = ''
    try {
      await runExecFile(
        process.execPath,
        [
          '--import',
          'tsx',
          resolve(REPO_ROOT, 'engineering/release/import-release-bundle.ts'),
          '--bundle',
          bundlePath,
          '--target-registry',
          target.baseUrl,
          '--token-file',
          tokenFile,
          '--no-proxy',
          '127.0.0.1,localhost',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      )
    } catch (error) {
      const execErr = error as { code?: number; stdout?: string }
      cliExitCode = execErr.code ?? 1
      cliStdout = execErr.stdout ?? ''
    }
    assert.equal(cliExitCode, 1)
    const cliReport = JSON.parse(cliStdout) as { step1: { failuresCount: number }; step2: { committed: boolean } }
    assert.equal(cliReport.step1.failuresCount, 1)
    assert.equal(cliReport.step2.committed, false)
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('export and import release bundle CLI argument parsers validate required options and mutual exclusions', {
  category: 'harness',
  reason: 'Verifies CLI flags, environment defaults, token file reading, and strict rejection of invalid or conflicting options.',
}, async () => {
  const exportParsed = parseExportReleaseBundleArgs(
    [
      '--output', './out/bundle.tar.gz',
      '--release-version', '0.3.0-corp.1',
      '--pack-sdk',
      '--full',
      '--concurrency', '8',
      '--json',
    ],
    {
      UPSTREAM_REGISTRY: 'https://upstream.example.test/npm/',
      SYNC_PROXY: 'http://proxy.example.test:3128',
      SYNC_CACHE_DIR: './cache',
    },
  )
  const exportOpts = resolveExportReleaseBundleOptions(exportParsed)
  assert.equal(exportOpts.upstreamRegistry, 'https://upstream.example.test/npm/')
  assert.equal(exportOpts.releaseVersion, '0.3.0-corp.1')
  assert.equal(exportOpts.packSdk, true)
  assert.equal(exportOpts.incremental, false)
  assert.equal(exportOpts.concurrency, 8)
  assert.equal(exportOpts.proxy, 'http://proxy.example.test:3128')

  assert.throws(
    () => resolveExportReleaseBundleOptions(
      parseExportReleaseBundleArgs([
        '--upstream-registry', 'https://upstream.example.test/npm/',
        '--output', './out.tar.gz',
        '--release-version', '0.3.0',
        '--sdk-tarball', './sdk.tgz',
        '--pack-sdk',
      ], {}),
    ),
    /either --sdk-tarball or --pack-sdk/,
  )
  assert.throws(
    () => parseExportReleaseBundleArgs(['--concurrency', '99'], {}),
    /between 1 and 16/,
  )
  const pinnedExport = resolveExportReleaseBundleOptions(
    parseExportReleaseBundleArgs([
      '--upstream-registry', 'https://upstream.example.test/npm/',
      '--output', './out.tar.gz',
      '--release-version', '1.1.75',
      '--client-version', '1.1.71',
      '--server-version', '1.1.75',
    ], {}),
  )
  assert.equal(pinnedExport.clientVersion, '1.1.71')
  assert.equal(pinnedExport.serverVersion, '1.1.75')
  assert.throws(
    () => resolveExportReleaseBundleOptions(
      parseExportReleaseBundleArgs([
        '--upstream-registry', 'https://upstream.example.test/npm/',
        '--output', './out.tar.gz',
        '--release-version', '1.1.75',
        '--client-version', '1.1.71',
        '--full',
      ], {}),
    ),
    /cannot be combined with --full/,
  )

  const dir = await mkdtemp(join(tmpdir(), 'offline-bundle-cli-'))
  try {
    const tokenFile = join(dir, 'token')
    await writeFile(tokenFile, 'secret-token\n', { mode: 0o600 })
    const importParsed = parseImportReleaseBundleArgs(
      [
        '--bundle', join(dir, 'release.tar.gz'),
        '--checksums', join(dir, 'SHA256SUMS.txt'),
        '--token-file', tokenFile,
        '--skip-catalog',
        '--dry-run',
        '--concurrency', '4',
        '--json',
      ],
      {
        TARGET_REGISTRY: 'https://airgap.corp.internal/npm/',
        TARGET_NO_PROXY: 'airgap.corp.internal',
      },
    )
    const importOpts = await resolveImportReleaseBundleOptions(importParsed, {})
    assert.equal(importOpts.targetRegistry, 'https://airgap.corp.internal/npm/')
    assert.equal(importOpts.token, 'secret-token')
    assert.equal(importOpts.noProxy, 'airgap.corp.internal')
    assert.equal(importOpts.skipCatalog, true)
    assert.equal(importOpts.dryRun, true)
    assert.equal(importOpts.concurrency, 4)

    await assert.rejects(
      () => resolveImportReleaseBundleOptions(
        parseImportReleaseBundleArgs(['--bundle', './b.tar.gz', '--target-registry', 'https://airgap.corp.internal/npm/', '--token-env', 'MISSING_VAR'], {}),
        {},
      ),
      /missing target npm token in env var MISSING_VAR/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('offline bundle export includes requested prerelease fork version even when higher stable version exists in upstream', {
  category: 'unit',
  reason: 'Verifies fetchUpstreamCatalogSnapshot and exportOfflineReleaseBundle materialize requested prerelease/fork versions (e.g. 1.2.0-corp.1 below 1.2.0 in SemVer) and import them onto a target already at 1.2.0.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-fork-prerelease-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-fork-prerelease-test' })

  try {
    const stableBytes = Buffer.from('alpha-1.2.0-stable')
    const forkBytes = Buffer.from('alpha-1.2.0-corp.1-fork')
    seedMockPackage(upstream, '@icode-teams/component-alpha', [
      { version: '1.2.0', bytes: stableBytes },
      { version: '1.2.0-corp.1', bytes: forkBytes },
    ], '1.2.0')
    const relStable = sampleRelease('alpha', '1.2.0', upstream.baseUrl, stableBytes)
    const relFork = sampleRelease('alpha', '1.2.0-corp.1', upstream.baseUrl, forkBytes)
    const combStable = sampleCombination([relStable], { createdAt: '2026-12-20T00:00:00.000Z', version: '1.2.0' })
    const combFork = sampleCombination([relFork], { createdAt: '2026-12-21T00:00:00.000Z', version: '1.2.0-corp.1' })

    const upstreamConfig = {
      registry: upstream.baseUrl,
      cache: join(workDir, 'upstream-cache'),
      token: 'upstream-token',
      noProxy: '127.0.0.1,localhost',
      observe: telemetry.observe,
    }
    const gen1 = await commitNpmReleaseCatalog(upstreamConfig, {
      catalog: {
        schemaVersion: 2,
        revision: '1'.repeat(64),
        releases: { alpha: { '1.2.0': relStable } },
        platform: {},
        bootstrap: {},
        features: {},
        combinations: { [combStable.id]: combStable },
      },
    })
    const stableBundle = join(workDir, 'stable', 'icode-teams-1.2.0-release.tar.gz')
    await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: stableBundle,
      releaseVersion: '1.2.0',
    })

    await commitNpmReleaseCatalog(upstreamConfig, {
      previous: gen1,
      catalog: {
        schemaVersion: 2,
        revision: '2'.repeat(64),
        releases: { alpha: { '1.2.0': relStable, '1.2.0-corp.1': relFork } },
        platform: {},
        bootstrap: {},
        features: {},
        combinations: { [combStable.id]: combStable, [combFork.id]: combFork },
      },
    })
    const forkBundle = join(workDir, 'fork', 'icode-teams-1.2.0-corp.1-release.tar.gz')
    const forkExport = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: forkBundle,
      releaseVersion: '1.2.0-corp.1',
    })
    assert.ok(
      forkExport.packages.some(pkg => pkg.name === '@icode-teams/component-alpha' && pkg.version === '1.2.0-corp.1'),
      'fork bundle must export 1.2.0-corp.1 tarball',
    )

    await importOfflineReleaseBundle({
      bundleFile: stableBundle,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
    })
    const forkImport = await importOfflineReleaseBundle({
      bundleFile: forkBundle,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
    })
    assert.equal(forkImport.step1.failuresCount, 0)
    assert.ok(forkImport.step1.versionsImported.includes('@icode-teams/component-alpha@1.2.0-corp.1'))
    assert.equal(forkImport.step2.committed, true)
    assert.ok(forkImport.step2.added.releases >= 1)

    const targetCatalog = await fetchNpmReleaseCatalog(
      {
        registry: target.baseUrl,
        cache: join(workDir, 'target-verify-cache'),
        noProxy: '127.0.0.1,localhost',
        observe: telemetry.observe,
      },
      undefined,
      { releases: [{ componentId: 'alpha', version: '1.2.0-corp.1' }] },
    )
    assert.ok(targetCatalog?.catalog.releases.alpha?.['1.2.0-corp.1'])
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('offline release bundle exports, verifies, and idempotently imports signed external plugin feeds and Ed25519 public keys', {
  category: 'unit',
  caseId: 'dlv-airgap-release-bundle-signed-feeds',
  quality: {
    title: '双仓离线发布包打包并幂等导入签名外部插件源与 Ed25519 公钥',
    summary: '验证离线发布包将主仓目录与 @<scope>/plugins、@<scope>/promotions 及 Ed25519 公钥整体打包、验签并幂等导入。',
    domainKey: 'eng-release',
    relatedDomainKeys: ['ops-deployment-devices', 'plat-control'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
    actors: ['admin', 'system'],
    steps: [
      '配置外部签名插件源、推广记录与 Ed25519 公钥执行双仓离线包导出',
      '校验归档内扩展源与公钥摘要后导入目标内网并落盘公钥目录',
      '再次导入验证扩展包与主仓目录均幂等跳过无重复发布',
    ],
  },
  reason: 'Verifies air-gapped dual-repo bundles package main catalog + external @<scope>/plugins + @<scope>/promotions + Ed25519 public keys with SHA256 verification and idempotent import.',
}, async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-dual-repo-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-dual-repo-test' })

  try {
    const pubKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const promKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const keysDir = join(workDir, 'keys')
    await mkdir(keysDir, { recursive: true })
    const publisherKeyFile = join(keysDir, 'publisher.pub')
    const promotionKeyFile = join(keysDir, 'promoter.pub')
    await writeFile(publisherKeyFile, pubKeys.publicKey, { mode: 0o644 })
    await writeFile(promotionKeyFile, promKeys.publicKey, { mode: 0o644 })

    const mainBytes = Buffer.from('main-alpha-1.3.0')
    seedMockPackage(upstream, '@icode-teams/component-alpha', [{ version: '1.3.0', bytes: mainBytes }], '1.3.0')
    const relMain = sampleRelease('alpha', '1.3.0', upstream.baseUrl, mainBytes)
    const combMain = sampleCombination([relMain], { createdAt: '2026-12-28T00:00:00.000Z', version: '1.3.0' })

    const feedPluginBytes = Buffer.from('ext-plugin-tarball-bytes')
    const feedPromoBytes = Buffer.from('ext-promo-tarball-bytes')
    const pluginPkgName = '@teams-private-extensions/plugins'
    const promoPkgName = '@teams-private-extensions/promotions'
    const pluginVer = '1.0.0-ext.1'
    const feedIntegrity = `sha512-${createHash('sha512').update(feedPluginBytes).digest('base64')}`
    const promoIntegrity = `sha512-${createHash('sha512').update(feedPromoBytes).digest('base64')}`
    upstream.tarballs.set(`${pluginPkgName}/-/plugins-${pluginVer}.tgz`, feedPluginBytes)
    upstream.packages.set(pluginPkgName, {
      name: pluginPkgName,
      versions: {
        [pluginVer]: {
          name: pluginPkgName,
          version: pluginVer,
          teamsPlugin: { payload: 'signed-plugin-payload', signature: 'sig-plugin' },
          dist: {
            integrity: feedIntegrity,
            shasum: createHash('sha1').update(feedPluginBytes).digest('hex'),
            tarball: `${upstream.baseUrl}${pluginPkgName}/-/plugins-${pluginVer}.tgz`,
          },
        },
      },
      'dist-tags': { latest: pluginVer },
    })
    upstream.tarballs.set(`${promoPkgName}/-/promotions-${pluginVer}.tgz`, feedPromoBytes)
    upstream.packages.set(promoPkgName, {
      name: promoPkgName,
      versions: {
        [pluginVer]: {
          name: promoPkgName,
          version: pluginVer,
          teamsPromotion: { payload: 'signed-promo-payload', signature: 'sig-promo' },
          dist: {
            integrity: promoIntegrity,
            shasum: createHash('sha1').update(feedPromoBytes).digest('hex'),
            tarball: `${upstream.baseUrl}${promoPkgName}/-/promotions-${pluginVer}.tgz`,
          },
        },
      },
      'dist-tags': { latest: pluginVer },
    })

    await commitNpmReleaseCatalog({
      registry: upstream.baseUrl,
      cache: join(workDir, 'upstream-cache'),
      token: 'upstream-token',
      noProxy: '127.0.0.1,localhost',
      observe: telemetry.observe,
    }, {
      catalog: {
        schemaVersion: 2,
        revision: '3'.repeat(64),
        releases: { alpha: { '1.3.0': relMain } },
        platform: {},
        bootstrap: {},
        features: {},
        combinations: { [combMain.id]: combMain },
      },
    })

    const bundleFile = join(workDir, 'out', 'dual-repo-1.3.0.tar.gz')
    const exportReport = await (exportOfflineReleaseBundle as any)({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundleFile,
      releaseVersion: '1.3.0',
      feeds: [{
        id: 'extensions',
        scope: 'teams-private-extensions',
        sourceKind: 'teams',
        includePromotions: true,
        publisherKeyFile,
        promotionKeyFile,
      }],
    })
    assert.equal(exportReport.feedsCount, 1)
    assert.equal(exportReport.feeds[0].scope, 'teams-private-extensions')
    assert.equal(exportReport.feeds[0].packagesCount, 2)

    const verified = await verifyOfflineReleaseBundle({ bundleFile, requireChecksums: true }) as any
    assert.equal(verified.verifiedFeeds, 1)
    assert.equal(verified.manifest.feeds.length, 1)
    assert.equal(verified.manifest.feeds[0].scope, 'teams-private-extensions')
    assert.ok(verified.manifest.files[verified.manifest.feeds[0].publisherKey.file])
    assert.ok(verified.manifest.files[verified.manifest.feeds[0].promotionKey.file])

    const importedKeysDir = join(workDir, 'imported-keys')
    const firstImport = await (importOfflineReleaseBundle as any)({
      bundleFile,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
      feedKeysDir: importedKeysDir,
    })
    assert.equal(firstImport.step1.failuresCount, 0)
    assert.ok(firstImport.step1.versionsImported.includes(`${pluginPkgName}@${pluginVer}`))
    assert.ok(firstImport.step1.versionsImported.includes(`${promoPkgName}@${pluginVer}`))
    assert.deepEqual(target.packages.get(pluginPkgName)?.versions[pluginVer]?.teamsPlugin, {
      payload: 'signed-plugin-payload',
      signature: 'sig-plugin',
    })
    assert.deepEqual(target.packages.get(promoPkgName)?.versions[pluginVer]?.teamsPromotion, {
      payload: 'signed-promo-payload',
      signature: 'sig-promo',
    })
    assert.equal(
      await readFile(join(importedKeysDir, 'teams-private-extensions', 'publisher.pub'), 'utf8'),
      pubKeys.publicKey,
    )
    assert.equal(
      await readFile(join(importedKeysDir, 'teams-private-extensions', 'promoter.pub'), 'utf8'),
      promKeys.publicKey,
    )

    const secondImport = await (importOfflineReleaseBundle as any)({
      bundleFile,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
      feedKeysDir: importedKeysDir,
    })
    assert.equal(secondImport.step1.versionsImportedCount, 0)
    assert.ok(secondImport.step1.versionsSkipped >= 3)

    const feedConfigFile = join(workDir, 'feeds.json')
    await writeFile(feedConfigFile, JSON.stringify({
      feeds: [{ scope: 'teams-private-extensions', includePromotions: true, publisherKeyFile, promotionKeyFile }],
    }))
    const parsedExport = parseExportReleaseBundleArgs([
      '--upstream-registry', upstream.baseUrl,
      '--output', bundleFile,
      '--release-version', '1.3.0',
      '--feed-config', feedConfigFile,
    ]) as any
    const resolvedExport = resolveExportReleaseBundleOptions(parsedExport) as any
    assert.equal(resolvedExport.feeds.length, 1)
    assert.equal(resolvedExport.feeds[0].scope, 'teams-private-extensions')

    const parsedImport = parseImportReleaseBundleArgs([
      '--bundle', bundleFile,
      '--target-registry', target.baseUrl,
      '--feed-keys-dir', importedKeysDir,
      '--dry-run',
    ]) as any
    const resolvedImport = await resolveImportReleaseBundleOptions(parsedImport, {}) as any
    assert.equal(resolvedImport.feedKeysDir, importedKeysDir)

    const authToken = Buffer.from('ext-reader:secret-pass').toString('base64')
    const tokenFile = join(keysDir, 'feed-reader.tok')
    await writeFile(tokenFile, authToken + '\n', { mode: 0o600 })
    const authServer = await new Promise<{ baseUrl: string; close: () => Promise<void> }>(resolveServer => {
      const server = createServer((req, res) => {
        const reqPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
        if (reqPath.includes('@teams-private-extensions/')) {
          if (req.headers.authorization !== `Basic ${authToken}`) {
            res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
            return
          }
          const clean = reqPath.replace(/^\//, '')
          const pkg = upstream.packages.get(clean)
          if (pkg) {
            const rewrittenPkg = structuredClone(pkg)
            for (const verEntry of Object.values((rewrittenPkg as { versions?: Record<string, { dist?: { tarball?: string } }> }).versions ?? {})) {
              if (verEntry.dist?.tarball) verEntry.dist.tarball = verEntry.dist.tarball.replace(upstream.baseUrl, baseUrl)
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(rewrittenPkg))
            return
          }
          const tb = upstream.tarballs.get(clean)
          if (tb) {
            res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tb)
            return
          }
          res.writeHead(404).end()
          return
        }
        res.writeHead(404).end()
      })
      let baseUrl = ''
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number }
        baseUrl = `http://127.0.0.1:${addr.port}/`
        resolveServer({
          baseUrl,
          close: () => new Promise<void>(done => server.close(() => done())),
        })
      })
    })
    try {
      const unauthBundle = join(workDir, 'out', 'dual-repo-unauth.tar.gz')
      await assert.rejects(
        exportOfflineReleaseBundle({
          upstreamRegistry: upstream.baseUrl,
          outputFile: unauthBundle,
          releaseVersion: '1.3.0',
          feeds: [{
            id: 'extensions',
            scope: 'teams-private-extensions',
            sourceKind: 'teams',
            registry: authServer.baseUrl,
            includePromotions: true,
            publisherKeyFile,
            promotionKeyFile,
          }],
        }),
        /HTTP 401/,
      )
      const authBundle = join(workDir, 'out', 'dual-repo-auth.tar.gz')
      const authFeedConfig = join(workDir, 'auth-feeds.json')
      await writeFile(authFeedConfig, JSON.stringify({
        feeds: [{
          id: 'extensions',
          scope: 'teams-private-extensions',
          sourceKind: 'teams',
          registry: authServer.baseUrl,
          includePromotions: true,
          publisherKeyFile: 'keys/publisher.pub',
          promotionKeyFile: 'keys/promoter.pub',
          tokenFile: 'keys/feed-reader.tok',
          authScheme: 'Basic',
        }],
      }))
      const authResolved = resolveExportReleaseBundleOptions(parseExportReleaseBundleArgs([
        '--upstream-registry', upstream.baseUrl,
        '--output', authBundle,
        '--release-version', '1.3.0',
        '--feed-config', authFeedConfig,
      ]))
      const authReport = await exportOfflineReleaseBundle(authResolved)
      assert.equal(authReport.feedsCount, 1)
      assert.equal(authReport.feeds?.[0]?.packagesCount, 2)
      const authVerified = await verifyOfflineReleaseBundle({ bundleFile: authBundle, requireChecksums: true })
      assert.ok(!JSON.stringify(authVerified.manifest).includes(authToken))

      const feedAuthDir = join(workDir, 'import-auth')
      await mkdir(join(feedAuthDir, 'creds'), { recursive: true })
      await writeFile(join(feedAuthDir, 'creds', 'pub.tok'), 'cHViOnBhc3M=\n', { mode: 0o600 })
      await writeFile(join(feedAuthDir, 'creds', 'prom.tok'), 'cHJvbTpwYXNz\n', { mode: 0o600 })
      const feedAuthConfigPath = join(feedAuthDir, 'feed-auth.json')
      await writeFile(feedAuthConfigPath, JSON.stringify({
        feedAuth: [{
          scope: 'teams-private-extensions',
          pluginsTokenFile: 'creds/pub.tok',
          pluginsAuthScheme: 'Basic',
          promotionsTokenFile: 'creds/prom.tok',
          promotionsAuthScheme: 'Basic',
        }],
      }))
      const importResolved = await resolveImportReleaseBundleOptions(
        parseImportReleaseBundleArgs([
          '--bundle', authBundle,
          '--target-registry', target.baseUrl,
          '--token-env', 'TARGET_NPM_TOKEN',
          '--feed-auth-config', feedAuthConfigPath,
        ], {}),
        { TARGET_NPM_TOKEN: 'main-bearer-token' },
      )
      assert.equal(importResolved.feedAuth?.length, 1)
      assert.equal(importResolved.feedAuth?.[0]?.pluginsTokenFile, join(feedAuthDir, 'creds', 'pub.tok'))
      assert.equal(importResolved.feedAuth?.[0]?.promotionsTokenFile, join(feedAuthDir, 'creds', 'prom.tok'))

      await assert.rejects(
        importOfflineReleaseBundle({
          bundleFile: authBundle,
          targetRegistry: target.baseUrl,
          token: 'main-bearer-token',
          feedAuth: [
            { scope: 'teams-private-extensions', token: 'a' },
            { scope: 'teams-private-extensions', token: 'b' },
          ],
        }),
        /duplicate offline bundle import feedAuth scope/,
      )
      await assert.rejects(
        importOfflineReleaseBundle({
          bundleFile: authBundle,
          targetRegistry: target.baseUrl,
          token: 'main-bearer-token',
          feedAuth: [
            { scope: 'teams-private-extensions', pluginsToken: 'a', pluginsTokenFile: join(feedAuthDir, 'creds', 'pub.tok') },
          ],
        }),
        /specify either token or tokenFile/,
      )
    } finally {
      await authServer.close()
    }
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('offline release bundle prunes catalog to target release product pair and excludes stale scopes, duplicate bootstraps, and retired components', {
  category: 'unit',
  reason: 'Verifies default incremental offline export projects only the target release product pair (pairing companion role at or below target version), excluding stale server-full/catalog combinations, duplicate bootstrap versions, and retired components.',
}, async () => {
  const upstream = await startMockRegistry()
  const target = await startMockRegistry()
  const workDir = await mkdtemp(join(tmpdir(), 'offline-bundle-pruning-'))
  const telemetry = setupTelemetry({ serviceName: 'offline-bundle-pruning-test' })

  try {
    const source = { ref: 'refs/heads/main', commit: 'a'.repeat(40) }
    const makeBootstrap = (ver: string) => {
      const platformBytes = Buffer.from(`platform-${ver}`)
      const runtimeBytes = Buffer.from(`runtime-${ver}`)
      const appBytes = Buffer.from(`app-${ver}`)
      seedMockPackage(upstream, '@icode-teams/installation-platform', [{ version: ver, bytes: platformBytes }], ver)
      seedMockPackage(upstream, '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz', [{ version: ver, bytes: runtimeBytes }], ver)
      seedMockPackage(upstream, '@icode-teams/installation-bootstrap-linux-x64-app-tar-gz', [{ version: ver, bytes: appBytes }], ver)
      const platformDoc = {
        product: 'icode-teams-client',
        version: ver,
        components: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0' })),
        bootstrap: { hostApis: ['4', '5', '6'], requiredCapabilities: [], requiredRuntimes: [] },
        npmArtifact: {
          registry: upstream.baseUrl,
          name: '@icode-teams/installation-platform',
          version: ver,
          integrity: `sha512-${createHash('sha512').update(platformBytes).digest('base64')}`,
          tarball: `${upstream.baseUrl}@icode-teams/installation-platform/-/installation-platform-${ver}.tgz`,
          releaseFormat: 2 as const,
        },
      }
      const bootstrapDoc = {
        schemaVersion: 1,
        version: ver,
        maturity: 'stable',
        nodeVersion: '22.22.3',
        bom: platformDoc,
        platforms: {
          'linux-x64': {
            files: {
              'runtime.tar.gz': {
                sha256: sha256(runtimeBytes),
                size: runtimeBytes.length,
                npmArtifact: {
                  registry: upstream.baseUrl,
                  name: '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz',
                  version: ver,
                  integrity: `sha512-${createHash('sha512').update(runtimeBytes).digest('base64')}`,
                  tarball: `${upstream.baseUrl}@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz/-/installation-bootstrap-linux-x64-runtime-tar-gz-${ver}.tgz`,
                  releaseFormat: 2 as const,
                },
              },
              'app.tar.gz': {
                sha256: sha256(appBytes),
                size: appBytes.length,
                npmArtifact: {
                  registry: upstream.baseUrl,
                  name: '@icode-teams/installation-bootstrap-linux-x64-app-tar-gz',
                  version: ver,
                  integrity: `sha512-${createHash('sha512').update(appBytes).digest('base64')}`,
                  tarball: `${upstream.baseUrl}@icode-teams/installation-bootstrap-linux-x64-app-tar-gz/-/installation-bootstrap-linux-x64-app-tar-gz-${ver}.tgz`,
                  releaseFormat: 2 as const,
                },
              },
            },
          },
        },
      }
      return { platformDoc, bootstrapDoc }
    }

    const seedMultiVersionPkg = (pkgName: string, versions: Array<{ version: string; bytes: Buffer }>, latest: string) => {
      seedMockPackage(upstream, pkgName, versions, latest)
    }

    const clientReleases = clientPlatformIds.map(componentId => {
      const bytes = Buffer.from(`client-${componentId}-1.0.0`)
      seedMultiVersionPkg(`@icode-teams/component-${componentId}`, [{ version: '1.0.0', bytes }], '1.0.0')
      return sampleRelease(componentId, '1.0.0', upstream.baseUrl, bytes, { type: 'platform', hostApi: 'component-v1' })
    })

    const controlHostBytes = Buffer.from('control-host-2.1.114')
    const businessHostBytes = Buffer.from('business-host-2.1.81')
    const serverInstallOldBytes = Buffer.from('server-install-1.0.17-stale')
    const serverInstallNewBytes = Buffer.from('server-install-1.0.82-active')
    const serverRuntimeOldBytes = Buffer.from('server-runtime-1.0.1-stale')
    const serverRuntimeNewBytes = Buffer.from('server-runtime-1.0.4-active')
    const retiredOldBytes = Buffer.from('requirement-intake-server-1.2.30-stale')
    const retiredLatestBytes = Buffer.from('requirement-intake-server-2.0.19-retired')

    seedMultiVersionPkg('@icode-teams/component-control-host', [{ version: '2.1.114', bytes: controlHostBytes }], '2.1.114')
    seedMultiVersionPkg('@icode-teams/component-business-host', [{ version: '2.1.81', bytes: businessHostBytes }], '2.1.81')
    seedMultiVersionPkg('@icode-teams/installation-server-install', [
      { version: '1.0.17', bytes: serverInstallOldBytes },
      { version: '1.0.82', bytes: serverInstallNewBytes },
    ], '1.0.82')
    seedMultiVersionPkg('@icode-teams/installation-server-runtime', [
      { version: '1.0.1', bytes: serverRuntimeOldBytes },
      { version: '1.0.4', bytes: serverRuntimeNewBytes },
    ], '1.0.4')
    seedMultiVersionPkg('@icode-teams/component-requirement-intake-server', [
      { version: '1.2.30', bytes: retiredOldBytes },
      { version: '2.0.19', bytes: retiredLatestBytes },
    ], '2.0.19')

    const bootVersions = ['1.1.75', '1.1.77', '1.1.78', '1.1.79'] as const
    const platformDocs: Record<string, any> = {}
    const bootstrapDocs: Record<string, any> = {}
    const platformEntries: Array<{ version: string; bytes: Buffer }> = []
    const runtimeEntries: Array<{ version: string; bytes: Buffer }> = []
    const appEntries: Array<{ version: string; bytes: Buffer }> = []
    for (const ver of bootVersions) {
      const built = makeBootstrap(ver)
      platformDocs[ver] = built.platformDoc
      bootstrapDocs[ver] = built.bootstrapDoc
      platformEntries.push({ version: ver, bytes: Buffer.from(`platform-${ver}`) })
      runtimeEntries.push({ version: ver, bytes: Buffer.from(`runtime-${ver}`) })
      appEntries.push({ version: ver, bytes: Buffer.from(`app-${ver}`) })
    }
    seedMultiVersionPkg('@icode-teams/installation-platform', platformEntries, '1.1.79')
    seedMultiVersionPkg('@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz', runtimeEntries, '1.1.79')
    seedMultiVersionPkg('@icode-teams/installation-bootstrap-linux-x64-app-tar-gz', appEntries, '1.1.79')

    const relControlHost = sampleRelease('control-host', '2.1.114', upstream.baseUrl, controlHostBytes, { hostApi: 'server-host-v1' })
    const relBusinessHost = sampleRelease('business-host', '2.1.81', upstream.baseUrl, businessHostBytes, { hostApi: 'server-host-v1' })
    const relServerInstallOld = sampleRelease('server-install', '1.0.17', upstream.baseUrl, serverInstallOldBytes, { type: 'infrastructure', hostApi: 'server-install-v1' })
    const relServerInstallNew = sampleRelease('server-install', '1.0.82', upstream.baseUrl, serverInstallNewBytes, { type: 'infrastructure', hostApi: 'server-install-v1' })
    const relServerRuntimeOld = sampleRelease('server-runtime', '1.0.1', upstream.baseUrl, serverRuntimeOldBytes, { type: 'infrastructure', hostApi: 'server-runtime-v1' })
    const relServerRuntimeNew = sampleRelease('server-runtime', '1.0.4', upstream.baseUrl, serverRuntimeNewBytes, { type: 'infrastructure', hostApi: 'server-runtime-v1' })
    const relRetiredOld = sampleRelease('requirement-intake-server', '1.2.30', upstream.baseUrl, retiredOldBytes, { hostApi: 'server-v2' })
    const relRetiredLatest = sampleRelease('requirement-intake-server', '2.0.19', upstream.baseUrl, retiredLatestBytes, { hostApi: 'server-v2' })

    const makeAllCombination = (ver: string, createdAt: string, serverRels: ReleaseManifest[]): ReleaseCombination => {
      const pDigest = catalogDocumentSha256(platformDocs[ver])
      const bDigest = catalogDocumentSha256(bootstrapDocs[ver])
      const body: Omit<ReleaseCombination, 'id'> = {
        schemaVersion: 2,
        version: ver,
        scope: 'all',
        source,
        operationKey: createHash('sha256').update(`all-${ver}`).digest('hex'),
        createdAt,
        projectDefault: true,
        runtimes: [],
        members: [
          ...[...clientReleases, ...serverRels].map(rel => ({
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
            version: ver,
            sha256: pDigest,
            metadataSha256: pDigest,
            source,
            builtAt: createdAt,
            hostApi: 'package-v1',
            dependencies: [],
          },
          {
            componentId: 'bootstrap',
            version: ver,
            sha256: bDigest,
            metadataSha256: bDigest,
            source,
            builtAt: createdAt,
            hostApi: 'package-v1',
            dependencies: [],
          },
        ],
      }
      return { ...body, id: combinationId(body) }
    }

    const activeServerRels = [relControlHost, relBusinessHost, relServerInstallNew, relServerRuntimeNew]
    const staleServerFull = sampleCombination(
      [relControlHost, relBusinessHost, relServerInstallOld, relServerRuntimeOld, relRetiredOld],
      { createdAt: '2026-11-16T12:48:43.830Z', scope: 'server-full', version: '1.0.92' },
    )
    const all1177 = makeAllCombination('1.1.77', '2026-12-28T00:00:00.000Z', activeServerRels)
    const all1179 = makeAllCombination('1.1.79', '2026-12-29T07:16:22.791Z', activeServerRels)
    const clientProduct1171 = createProductRelease('client', '1.1.71', clientReleases, '2026-12-29T00:43:40.295Z', {
      combination: all1177,
      assemblyInputSha256: 'c'.repeat(64),
      source,
    })
    const serverProduct1175 = createProductRelease('server', '1.1.75', activeServerRels, '2026-12-29T07:16:22.791Z', {
      combination: all1179,
      assemblyInputSha256: 'd'.repeat(64),
      source,
    })

    const upstreamConfig = {
      registry: upstream.baseUrl,
      cache: join(workDir, 'upstream-cache'),
      token: 'upstream-token',
      noProxy: '127.0.0.1,localhost',
      observe: telemetry.observe,
    }

    const gen1 = await commitNpmReleaseCatalog(upstreamConfig, {
      catalog: {
        schemaVersion: 2,
        revision: '1'.repeat(64),
        releases: {
          ...Object.fromEntries(clientReleases.map(rel => [rel.componentId, { [rel.version]: rel }])),
          'control-host': { '2.1.114': relControlHost },
          'business-host': { '2.1.81': relBusinessHost },
          'server-install': { '1.0.17': relServerInstallOld, '1.0.82': relServerInstallNew },
          'server-runtime': { '1.0.1': relServerRuntimeOld, '1.0.4': relServerRuntimeNew },
          'requirement-intake-server': { '1.2.30': relRetiredOld, '2.0.19': relRetiredLatest },
        },
        platform: { '1.1.75': platformDocs['1.1.75'], '1.1.77': platformDocs['1.1.77'], '1.1.79': platformDocs['1.1.79'] },
        bootstrap: { '1.1.75': bootstrapDocs['1.1.75'], '1.1.77': bootstrapDocs['1.1.77'], '1.1.79': bootstrapDocs['1.1.79'] },
        features: {},
        combinations: {
          [staleServerFull.id]: staleServerFull,
          [all1179.id]: all1179,
          [clientProduct1171.id]: clientProduct1171,
          [serverProduct1175.id]: serverProduct1175,
        },
      },
    })

    const bundle1175 = join(workDir, 'out-1175', 'icode-teams-1.1.75-release.tar.gz')
    const report1175 = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundle1175,
      releaseVersion: '1.1.75',
    })

    assert.equal(report1175.catalog.combinationsCount, 2)
    assert.equal(report1175.products?.server?.version, '1.1.75')
    assert.equal(report1175.products?.client?.version, '1.1.71')
    const pkgKeys1175 = new Set(report1175.packages.map(pkg => `${pkg.name}@${pkg.version}`))
    assert.ok(pkgKeys1175.has('@icode-teams/installation-server-install@1.0.82'))
    assert.ok(pkgKeys1175.has('@icode-teams/installation-server-runtime@1.0.4'))
    assert.ok(pkgKeys1175.has('@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz@1.1.77'))
    assert.ok(pkgKeys1175.has('@icode-teams/installation-bootstrap-linux-x64-app-tar-gz@1.1.77'))
    assert.equal(pkgKeys1175.has('@icode-teams/installation-server-install@1.0.17'), false)
    assert.equal(pkgKeys1175.has('@icode-teams/installation-server-runtime@1.0.1'), false)
    assert.equal(pkgKeys1175.has('@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz@1.1.75'), false)
    assert.equal(pkgKeys1175.has('@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz@1.1.79'), false)
    assert.equal(report1175.packages.some(pkg => pkg.name.includes('requirement-intake-server')), false)

    const verified1175 = await verifyOfflineReleaseBundle({ bundleFile: bundle1175, requireChecksums: true })
    assert.deepEqual(Object.keys(verified1175.catalog.bootstrap), ['1.1.77'])
    assert.deepEqual(Object.keys(verified1175.catalog.platform), ['1.1.77'])
    assert.equal(Object.keys(verified1175.catalog.releases).includes('requirement-intake-server'), false)

    const import1175 = await importOfflineReleaseBundle({
      bundleFile: bundle1175,
      requireChecksums: true,
      targetRegistry: target.baseUrl,
      token: 'target-token',
      noProxy: '127.0.0.1,localhost',
    })
    assert.equal(import1175.step1.failuresCount, 0)
    assert.equal(import1175.step2.committed, true)

    const all1178 = makeAllCombination('1.1.78', '2026-12-30T00:00:00.000Z', activeServerRels)
    const clientProduct1178 = createProductRelease('client', '1.1.78', clientReleases, '2026-12-30T00:00:00.000Z', {
      combination: all1178,
      assemblyInputSha256: 'e'.repeat(64),
      source,
    })
    await commitNpmReleaseCatalog(upstreamConfig, {
      previous: gen1,
      catalog: {
        ...gen1.catalog,
        revision: '2'.repeat(64),
        platform: { ...gen1.catalog.platform, '1.1.78': platformDocs['1.1.78'] },
        bootstrap: { ...gen1.catalog.bootstrap, '1.1.78': bootstrapDocs['1.1.78'] },
        combinations: {
          ...gen1.catalog.combinations,
          [clientProduct1178.id]: clientProduct1178,
        },
      },
    })

    const historicalBundle = join(workDir, 'out-1175-historical', 'icode-teams-1.1.75-release.tar.gz')
    const historicalReport = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: historicalBundle,
      releaseVersion: '1.1.75',
    })
    assert.equal(historicalReport.products?.server?.version, '1.1.75')
    assert.equal(historicalReport.products?.client?.version, '1.1.71')
    assert.equal(
      historicalReport.packages.some(pkg => pkg.name === '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz' && pkg.version === '1.1.78'),
      false,
    )

    const pinnedBundle = join(workDir, 'out-pinned', 'icode-teams-1.1.75-pinned.tar.gz')
    const pinnedReport = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: pinnedBundle,
      releaseVersion: '1.1.75',
      clientVersion: '1.1.78',
    })
    assert.equal(pinnedReport.products?.server?.version, '1.1.75')
    assert.equal(pinnedReport.products?.client?.version, '1.1.78')
    assert.ok(
      pinnedReport.packages.some(pkg => pkg.name === '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz' && pkg.version === '1.1.78'),
    )

    await assert.rejects(
      () => exportOfflineReleaseBundle({
        upstreamRegistry: upstream.baseUrl,
        outputFile: join(workDir, 'out-bad', 'bad.tar.gz'),
        releaseVersion: '1.1.75',
        clientVersion: '9.9.9',
      }),
      /requested clientVersion 9\.9\.9 not found/,
    )

    const bundle1179 = join(workDir, 'out-1179', 'icode-teams-1.1.79-release.tar.gz')
    const report1179 = await exportOfflineReleaseBundle({
      upstreamRegistry: upstream.baseUrl,
      outputFile: bundle1179,
      releaseVersion: '1.1.79',
    })
    assert.equal(report1179.catalog.combinationsCount, 1)
    assert.ok(
      report1179.packages.some(pkg => pkg.name === '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz' && pkg.version === '1.1.79'),
    )
    assert.equal(
      report1179.packages.some(pkg => pkg.name === '@icode-teams/installation-bootstrap-linux-x64-runtime-tar-gz' && pkg.version === '1.1.77'),
      false,
    )
    assert.equal(report1179.packages.some(pkg => pkg.name.includes('requirement-intake-server')), false)
  } finally {
    await telemetry.shutdown()
    await upstream.close()
    await target.close()
    await rm(workDir, { recursive: true, force: true })
  }
})
