// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deliveryPolicy } from '../../security/delivery-dependencies.js'
import { execFile } from 'node:child_process'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import { satisfies, valid, validRange } from 'semver'
import {
  assertWithinRoot,
  createTarArchive,
  extractTarSafely,
} from '../../../framework/shared/archive/safe-tar.js'
import { visitTar } from '../../../framework/shared/archive/tar-reader.js'
import { atomicRename, atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import type { ComponentDependency } from '../../../framework/shared/plugin-contracts/declarations.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import type { CatalogCommitPointer } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import {
  OFFLINE_RELEASE_BUNDLE_CATALOG_FILE,
  OFFLINE_RELEASE_BUNDLE_KIND,
  OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE,
  OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION,
  OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME,
  checkedOfflineReleaseBundleManifest,
  isOfflineBundleReleaseVersion,
  isSafeBundleRelativePath,
  type OfflineReleaseBundleFeedEntry,
  type OfflineReleaseBundleFeedKeyEntry,
  type OfflineReleaseBundleFileEntry,
  type OfflineReleaseBundleManifest,
  type OfflineReleaseBundlePackageEntry,
  type OfflineReleaseBundleProducts,
  type OfflineReleaseBundleSdkEntry,
} from '../contracts/offline-bundle.js'
import { releaseHost } from '../contracts/release-dependencies.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import type { NpmArtifactRef, NpmArtifactRegistry } from './npm-artifacts.js'
import {
  checkedCatalog,
  commitNpmReleaseCatalog,
  fetchNpmReleaseCatalog,
} from './npm-release-catalog.js'
import {
  DEFAULT_SYNC_CONCURRENCY,
  MAX_SYNC_CONCURRENCY,
  checkTarballIntegrity,
  collectNpmArtifacts,
  curlDownload,
  curlGetJson,
  escapedName,
  fetchUpstreamCatalogSnapshot,
  isSkippedUpstreamPackage,
  mergeMirroredCatalog,
  normalizeRegistryUrl,
  publishPackageVersion,
  resolveRegistryCredential,
  rewriteAndRehashCatalog,
  runBounded,
  targetPackumentVersions,
  verifyTarballIntegrity,
  withRetry,
  type MirrorCatalogAddedCounts,
  type RegistryAuthScheme,
  type ResolvedRegistryCredential,
} from './registry-mirror-sync.js'

const runExecFile = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PACK_SDK_SCRIPT = resolve(REPO_ROOT, 'packages/plugin-sdk/scripts/pack-sdk.ts')
const DEFAULT_BUNDLE_MAX_ENTRIES = 50_000
const DEFAULT_BUNDLE_MAX_EXTRACTED_BYTES = 8 * 1024 * 1024 * 1024
const DEFAULT_SDK_MAX_EXTRACTED_BYTES = 128 * 1024 * 1024

export interface ExportOfflineReleaseBundleFeedSpec {
  id?: string
  scope: string
  sourceKind?: 'teams' | 'third-party'
  registry?: string
  includePromotions?: boolean
  publisherKeyFile?: string
  promotionKeyFile?: string
  token?: string
  tokenFile?: string
  authScheme?: 'Basic' | 'Bearer'
  versions?: string[]
}

export interface ExportOfflineReleaseBundleOptions {
  upstreamRegistry: string
  outputFile: string
  releaseVersion: string
  clientVersion?: string
  serverVersion?: string
  checksumsFile?: string
  incremental?: boolean
  packages?: string[]
  feeds?: ExportOfflineReleaseBundleFeedSpec[]
  sdkTarball?: string
  packSdk?: boolean
  proxy?: string
  cacheDir?: string
  concurrency?: number
  snapshot?: { head: CatalogCommitPointer; catalog: ReleaseCatalogSnapshot }
  onLog?: (message: string) => void
}

export interface OfflineBundleExportReport {
  schemaVersion: 1
  releaseVersion: string
  startedAt: string
  finishedAt: string
  mode: 'incremental' | 'full'
  upstreamRegistry: string
  outputFile: string
  checksumsFile: string
  bundleSha256: string
  bundleSize: number
  catalog: {
    sha256: string
    size: number
    upstreamCommitId?: string
    generation?: number
    componentsCount: number
    combinationsCount: number
  }
  packagesCount: number
  packages: Array<{ name: string; version: string; file: string; sha256: string; size: number }>
  feedsCount?: number
  feeds?: Array<{
    id?: string
    scope: string
    packagesCount: number
    hasPublisherKey: boolean
    hasPromotionKey: boolean
  }>
  sdk?: { name: typeof OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME; version: string; file: string; sha256: string; size: number }
  products?: OfflineReleaseBundleProducts
}

export interface VerifyOfflineReleaseBundleOptions {
  bundleFile: string
  checksumsFile?: string
  requireChecksums?: boolean
  extractDir?: string
  maxEntries?: number
  maxExtractedBytes?: number
  onLog?: (message: string) => void
}

export interface OfflineBundleVerifyResult {
  bundleFile: string
  bundleSha256: string
  bundleSize: number
  checksumsVerified: boolean
  checksumsFile?: string
  extractDir?: string
  manifest: OfflineReleaseBundleManifest
  catalog: ReleaseCatalogSnapshot
  verifiedFiles: number
  verifiedPackages: number
  verifiedFeeds: number
  verifiedSdk: boolean
}

export interface PrivatePluginCompatibilityIssue {
  componentId: string
  version: string
  reason: string
}

export interface PrivatePluginCompatibilityReport {
  compatible: string[]
  incompatible: PrivatePluginCompatibilityIssue[]
  unchecked: string[]
}

export interface ImportOfflineReleaseBundleFeedAuthSpec {
  scope: string
  token?: string
  tokenFile?: string
  authScheme?: RegistryAuthScheme
  pluginsToken?: string
  pluginsTokenFile?: string
  pluginsAuthScheme?: RegistryAuthScheme
  promotionsToken?: string
  promotionsTokenFile?: string
  promotionsAuthScheme?: RegistryAuthScheme
}

export interface ImportOfflineReleaseBundleOptions {
  bundleFile: string
  checksumsFile?: string
  requireChecksums?: boolean
  targetRegistry: string
  token?: string
  githubOidcToken?: () => Promise<string>
  noProxy?: string
  dryRun?: boolean
  skipCatalog?: boolean
  feedKeysDir?: string
  feedAuth?: ImportOfflineReleaseBundleFeedAuthSpec[]
  concurrency?: number
  onLog?: (message: string) => void
}

export interface OfflineBundleImportStep1Report {
  packagesChecked: number
  versionsImportedCount: number
  versionsPlannedCount: number
  versionsSkipped: number
  failuresCount: number
  versionsImported: string[]
  versionsPlanned?: string[]
  failures: Array<{ target: string; error: string }>
}

export interface OfflineBundleImportStep2Report {
  skipped: boolean
  committed: boolean
  wouldCommit?: boolean
  upstreamGeneration?: number
  upstreamCommitId?: string
  localGenerationBefore?: number
  localGenerationAfter?: number
  localCommitId?: string
  missingArtifacts: string[]
  added: MirrorCatalogAddedCounts
  preservedLocalComponents: string[]
  error?: string
}

export interface OfflineBundleImportReport {
  schemaVersion: 1
  startedAt: string
  finishedAt: string
  dryRun: boolean
  bundleFile: string
  bundleSha256: string
  checksumsVerified: boolean
  releaseVersion: string
  sourceRegistry: string
  targetRegistry: string
  sdkImported?: {
    name: typeof OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME
    version: string
    status: 'imported' | 'skipped' | 'planned' | 'failed'
  }
  step1: OfflineBundleImportStep1Report
  step2: OfflineBundleImportStep2Report
  feedsImported?: Array<{ scope: string; packagesImported: number; keysWritten: string[] }>
  preservedLocalComponents: string[]
  privatePluginCompatibility: PrivatePluginCompatibilityReport
}

export class OfflineBundleImportError extends Error {
  readonly report: OfflineBundleImportReport

  constructor(message: string, report: OfflineBundleImportReport) {
    super(message)
    this.name = 'OfflineBundleImportError'
    this.report = report
  }
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha1Buffer(bytes: Buffer): string {
  return createHash('sha1').update(bytes).digest('hex')
}

function sha512Integrity(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`expected a regular file: ${filePath}`)
  }
  const hash = createHash('sha256')
  let size = 0
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buf.length
      hash.update(buf)
    })
    stream.on('error', rejectPromise)
    stream.on('end', () => resolvePromise())
  })
  return { sha256: hash.digest('hex'), size }
}

export function formatSha256Sums(entries: ReadonlyArray<{ sha256: string; filename: string }>): string {
  return entries.map(entry => `${entry.sha256}  ${entry.filename}\n`).join('')
}

export function parseSha256Sums(content: string): Map<string, string> {
  const entries = new Map<string, string>()
  const lines = content.split(/\r?\n/).filter(line => line.trim().length > 0)
  if (!lines.length) throw new Error('checksums file is empty')
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) [ *]([^\r\n/\\]+)$/.exec(line)
    if (!match) throw new Error(`malformed checksums line: ${line}`)
    const [, digest, filename] = match
    if (entries.has(filename!)) throw new Error(`duplicate checksum entry for ${filename}`)
    entries.set(filename!, digest!)
  }
  return entries
}

function safePackageSegment(name: string): string {
  return name.startsWith('@') ? name.slice(1).replace('/', '__') : name
}

function tarballAttachmentFilename(name: string, version: string, packumentVersion: Record<string, unknown>): string {
  const dist = (packumentVersion.dist ?? {}) as { tarball?: unknown }
  if (typeof dist.tarball === 'string' && dist.tarball.trim()) {
    const candidate = dist.tarball.split('/').pop()?.split('?')[0] ?? ''
    if (candidate && candidate.endsWith('.tgz') && !candidate.includes('..') && !candidate.includes('\\')) {
      return candidate
    }
  }
  const shortName = name.includes('/') ? name.split('/')[1]! : name
  return `${shortName}-${version}.tgz`
}

function extractProductsFromCatalog(
  catalog: ReleaseCatalogSnapshot,
  preferredVersion?: string,
): {
  products?: OfflineReleaseBundleProducts
  sourceCommit?: string
} {
  const combinations = Object.values(catalog.combinations ?? {})
  const pickRole = (role: 'server' | 'client') => {
    const matches = combinations.filter(
      comb => comb.product?.role === role && isOfflineBundleReleaseVersion(comb.version),
    )
    if (!matches.length) return undefined
    const exact = preferredVersion ? matches.filter(comb => comb.version === preferredVersion) : []
    const pool = exact.length ? exact : matches
    pool.sort(
      (a, b) =>
        compareReleaseVersions(b.version!, a.version!) ||
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) ||
        b.id.localeCompare(a.id),
    )
    return pool[0]!
  }
  const server = pickRole('server')
  const client = pickRole('client')
  const products: OfflineReleaseBundleProducts = {}
  if (server) products.server = { version: server.version!, combinationId: server.id }
  if (client) products.client = { version: client.version!, combinationId: client.id }

  let sourceCommit: string | undefined
  for (const candidate of [server, client, ...combinations]) {
    const commit = candidate?.source?.commit
    if (typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit)) {
      sourceCommit = commit
      break
    }
  }
  return {
    ...(Object.keys(products).length ? { products } : {}),
    ...(sourceCommit ? { sourceCommit } : {}),
  }
}

async function readSdkPackageMetadata(tarballPath: string): Promise<{
  packageJson: Record<string, unknown>
  version: string
}> {
  const files = new Map<string, Buffer[]>()
  await visitTar(tarballPath, {
    label: 'plugin-sdk tarball',
    maxEntries: DEFAULT_BUNDLE_MAX_ENTRIES,
    maxExtractedBytes: DEFAULT_SDK_MAX_EXTRACTED_BYTES,
  }, ({ path, directory }) => {
    if (directory && path === 'package') return
    if (!path.startsWith('package/')) throw new Error('invalid archive member')
    if (directory || !path.endsWith('/package.json')) return
    const chunks: Buffer[] = []
    files.set(path, chunks)
    return chunk => { chunks.push(chunk) }
  })
  const manifests = new Map([...files].map(([path, chunks]) => [path, Buffer.concat(chunks).toString('utf8')]))
  const manifest = manifests.get('package/package.json')
  if (manifest === undefined) throw new Error('package.json is missing')
  const raw: unknown = JSON.parse(manifest)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('plugin-sdk tarball package.json must be an object')
  }
  const pkg = raw as Record<string, unknown>
  if (pkg.name !== OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME) {
    throw new Error(`plugin-sdk tarball package.json name must be ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME}`)
  }
  if (!isOfflineBundleReleaseVersion(pkg.version)) {
    throw new Error(`plugin-sdk tarball package.json has invalid version: ${String(pkg.version)}`)
  }
  deliveryPolicy(REPO_ROOT).checkManifests(manifests)
  return { packageJson: pkg, version: pkg.version }
}

async function packSdkIntoDir(outDir: string): Promise<string> {
  await mkdir(outDir, { recursive: true })
  const { stdout } = await runExecFile(
    process.execPath,
    ['--import', 'tsx', PACK_SDK_SCRIPT, '--out', outDir],
    {
      cwd: REPO_ROOT,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 300_000,
    },
  )
  const trimmed = stdout.trim()
  const lastLine = trimmed.split(/\r?\n/).pop() ?? ''
  const parsed = JSON.parse(lastLine) as { tarballPath?: unknown }
  if (typeof parsed.tarballPath !== 'string' || !parsed.tarballPath) {
    throw new Error('pack-sdk did not output a valid tarballPath')
  }
  return resolve(parsed.tarballPath)
}

async function listRegularFilesRelative(rootDir: string, prefix = ''): Promise<string[]> {
  const current = prefix ? join(rootDir, prefix) : rootDir
  const entries = await readdir(current, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relPath = prefix ? posix.join(prefix, entry.name) : entry.name
    const fullPath = join(rootDir, relPath)
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      throw new Error(`offline release bundle extracted unexpected symbolic link: ${relPath}`)
    }
    if (info.isDirectory()) {
      files.push(...(await listRegularFilesRelative(rootDir, relPath)))
    } else if (info.isFile()) {
      files.push(relPath)
    } else {
      throw new Error(`offline release bundle extracted non-regular entry: ${relPath}`)
    }
  }
  return files
}

async function fsyncFile(filePath: string): Promise<void> {
  const handle = await open(filePath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function exportOfflineReleaseBundle(
  options: ExportOfflineReleaseBundleOptions,
): Promise<OfflineBundleExportReport> {
  const startedAt = new Date().toISOString()
  if (!isOfflineBundleReleaseVersion(options.releaseVersion)) {
    throw new Error(`invalid offline release bundle releaseVersion: ${options.releaseVersion}`)
  }
  if (options.clientVersion !== undefined && !isOfflineBundleReleaseVersion(options.clientVersion)) {
    throw new Error(`invalid offline release bundle clientVersion: ${options.clientVersion}`)
  }
  if (options.serverVersion !== undefined && !isOfflineBundleReleaseVersion(options.serverVersion)) {
    throw new Error(`invalid offline release bundle serverVersion: ${options.serverVersion}`)
  }
  if (!options.outputFile?.trim()) {
    throw new Error('outputFile is required for offline release bundle export')
  }
  if (options.sdkTarball && options.packSdk) {
    throw new Error('specify either sdkTarball or packSdk, not both')
  }
  const incremental = options.incremental ?? true
  if (!incremental && (options.clientVersion || options.serverVersion)) {
    throw new Error('clientVersion and serverVersion cannot be combined with full export mode')
  }
  const concurrency = options.concurrency ?? DEFAULT_SYNC_CONCURRENCY
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_SYNC_CONCURRENCY) {
    throw new Error(`offline bundle export concurrency must be an integer between 1 and ${MAX_SYNC_CONCURRENCY}`)
  }
  const upstreamBase = normalizeRegistryUrl(options.upstreamRegistry)
  const resolvedOutputFile = resolve(options.outputFile)
  const resolvedChecksumsFile = options.checksumsFile
    ? resolve(options.checksumsFile)
    : join(dirname(resolvedOutputFile), 'SHA256SUMS.txt')
  const log = (message: string) => options.onLog?.(message)

  const workDir = await mkdtemp(join(tmpdir(), 'offline-release-bundle-export-'))
  const stageDir = join(workDir, 'stage')
  const cacheRoot = options.cacheDir ? resolve(options.cacheDir) : join(workDir, 'cache')
  const tarballCacheDir = join(cacheRoot, 'tarballs')
  const recordCacheDir = join(cacheRoot, 'catalog-records')

  try {
    await mkdir(stageDir, { recursive: true })
    await mkdir(tarballCacheDir, { recursive: true })

    log(`export starting (releaseVersion=${options.releaseVersion}, mode=${incremental ? 'incremental' : 'full'}, upstream=${upstreamBase})`)

    let head: CatalogCommitPointer
    let catalog: ReleaseCatalogSnapshot
    if (options.snapshot) {
      checkedCatalog(options.snapshot.catalog)
      if (options.snapshot.head.id !== options.snapshot.catalog.revision) {
        throw new Error('export snapshot revision mismatch')
      }
      head = options.snapshot.head
      catalog = structuredClone(options.snapshot.catalog)
    } else {
      const fetched = await fetchUpstreamCatalogSnapshot(upstreamBase, options.proxy, recordCacheDir, {
        releaseVersion: options.releaseVersion,
        pruneToReleaseVersion: incremental,
        ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
        ...(options.serverVersion ? { serverVersion: options.serverVersion } : {}),
      })
      head = fetched.head
      catalog = fetched.catalog
    }

    const catalogRefs = collectNpmArtifacts({
      releases: catalog.releases,
      platform: catalog.platform,
      bootstrap: catalog.bootstrap,
      features: catalog.features,
    })

    const wantedFilter = options.packages?.length ? new Set(options.packages) : undefined
    const catalogVersionsByPackage = new Map<string, Map<string, NpmArtifactRef>>()
    for (const ref of catalogRefs) {
      if (isSkippedUpstreamPackage(ref.name)) continue
      if (wantedFilter && !wantedFilter.has(ref.name)) continue
      let pkgMap = catalogVersionsByPackage.get(ref.name)
      if (!pkgMap) {
        pkgMap = new Map<string, NpmArtifactRef>()
        catalogVersionsByPackage.set(ref.name, pkgMap)
      }
      const existingRef = pkgMap.get(ref.version)
      if (existingRef && existingRef.integrity !== ref.integrity) {
        throw new Error(`conflicting integrity in upstream catalog for ${ref.name}@${ref.version}`)
      }
      pkgMap.set(ref.version, ref)
    }

    const packageNamesSet = new Set<string>(catalogVersionsByPackage.keys())
    if (!incremental) {
      const rawListing = await curlGetJson(`${upstreamBase}-/verdaccio/data/packages`, options.proxy, 180)
      if (!Array.isArray(rawListing)) throw new Error('upstream package listing is not an array')
      for (const item of rawListing) {
        const name = String((item as { name?: unknown })?.name ?? '')
        if (!name || isSkippedUpstreamPackage(name)) continue
        if (wantedFilter && !wantedFilter.has(name)) continue
        if ((options.sdkTarball || options.packSdk) && name === OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME) continue
        packageNamesSet.add(name)
      }
    }

    const targetPackages = [...packageNamesSet].sort()
    log(`exporting ${targetPackages.length} package(s) from ${upstreamBase}`)

    const exportedPackages: OfflineReleaseBundlePackageEntry[] = []

    await runBounded(targetPackages, concurrency, async name => {
      const upstreamPack = (await curlGetJson(`${upstreamBase}${escapedName(name)}`, options.proxy, 90)) as {
        versions?: Record<string, Record<string, unknown>>
        'dist-tags'?: Record<string, string>
      }
      const distTagsByVersion = new Map<string, string[]>()
      for (const [tag, ver] of Object.entries(upstreamPack?.['dist-tags'] ?? {})) {
        if (typeof ver !== 'string') continue
        let tags = distTagsByVersion.get(ver)
        if (!tags) {
          tags = []
          distTagsByVersion.set(ver, tags)
        }
        tags.push(tag)
      }

      const catalogVersions = catalogVersionsByPackage.get(name) ?? new Map<string, NpmArtifactRef>()
      const versionsToExport = incremental
        ? [...catalogVersions.keys()].sort()
        : [...new Set([...Object.keys(upstreamPack?.versions ?? {}), ...catalogVersions.keys()])].sort()

      for (const version of versionsToExport) {
        const entry = upstreamPack?.versions?.[version]
        const dist = (entry?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
        if (!entry || !dist.integrity || !dist.tarball) {
          throw new Error(`missing upstream packument version or dist metadata for ${name}@${version}`)
        }
        const catalogRef = catalogVersions.get(version)
        if (catalogRef && dist.integrity !== catalogRef.integrity) {
          throw new Error(`upstream packument integrity differs from catalog reference for ${name}@${version}`)
        }

        const filename = tarballAttachmentFilename(name, version, entry)
        const safeDigest = createHash('sha256').update(dist.integrity).digest('hex').slice(0, 16)
        const cachedTgz = join(tarballCacheDir, `${safeDigest}-${filename}`)
        let tarballBytes: Buffer = Buffer.alloc(0)

        if (existsSync(cachedTgz)) {
          const candidate = await readFile(cachedTgz)
          if (checkTarballIntegrity(candidate, dist).ok) {
            tarballBytes = candidate
          }
        }

        if (!tarballBytes.length) {
          const tmpFile = `${cachedTgz}.${process.pid}.${randomUUID()}.tmp`
          const status = await withRetry(() => curlDownload(dist.tarball!, options.proxy, tmpFile, 300), 3, 2000)
          if (status !== 200) {
            await rm(tmpFile, { force: true })
            throw new Error(`tarball download HTTP ${status} for ${name}@${version}`)
          }
          const downloaded = await readFile(tmpFile)
          verifyTarballIntegrity(downloaded, name, version, dist)
          await fsyncFile(tmpFile)
          await atomicRename(tmpFile, cachedTgz)
          tarballBytes = downloaded
        }

        const verifiedIntegrity = verifyTarballIntegrity(tarballBytes, name, version, dist)
        const relFile = posix.join('packages', safePackageSegment(name), `${version}.tgz`)
        const stagedPath = join(stageDir, relFile)
        await mkdir(dirname(stagedPath), { recursive: true })
        await writeFile(stagedPath, tarballBytes, { flush: true })

        const tags = distTagsByVersion.get(version)?.sort()
        exportedPackages.push({
          name,
          version,
          file: relFile,
          sha256: sha256Buffer(tarballBytes),
          integrity: verifiedIntegrity,
          ...(dist.shasum ? { shasum: dist.shasum } : {}),
          size: tarballBytes.length,
          ...(tags?.length ? { distTags: tags } : {}),
          packumentVersion: structuredClone(entry),
        })
        log(`export: + ${name}@${version} (${tarballBytes.length} bytes)`)
      }
    })

    exportedPackages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

    const exportedFeeds: OfflineReleaseBundleFeedEntry[] = []
    if (options.feeds?.length) {
      const seenScopes = new Set<string>()
      for (const feedSpec of options.feeds) {
        if (!feedSpec || typeof feedSpec.scope !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(feedSpec.scope)) {
          throw new Error(`invalid offline bundle feed scope: ${String(feedSpec?.scope)}`)
        }
        if (seenScopes.has(feedSpec.scope)) {
          throw new Error(`duplicate offline bundle feed scope: ${feedSpec.scope}`)
        }
        seenScopes.add(feedSpec.scope)
        const feedRegistry = feedSpec.registry ? normalizeRegistryUrl(feedSpec.registry) : upstreamBase
        let feedAuthorization: string | undefined
        if (feedSpec.token && feedSpec.tokenFile) {
          throw new Error(`specify either token or tokenFile for feed scope ${feedSpec.scope}`)
        }
        const scheme = feedSpec.authScheme ?? 'Bearer'
        if (scheme !== 'Basic' && scheme !== 'Bearer') {
          throw new Error(`invalid authScheme for feed scope ${feedSpec.scope}`)
        }
        if (feedSpec.tokenFile) {
          const resolvedToken = resolve(feedSpec.tokenFile)
          const tokenInfo = await lstat(resolvedToken)
          if (tokenInfo.isSymbolicLink() || !tokenInfo.isFile()) {
            throw new Error(`feed tokenFile must be a regular file: ${resolvedToken}`)
          }
          const rawToken = (await readFile(resolvedToken, 'utf8')).trim()
          if (!rawToken || /[\r\n\0"]/.test(rawToken)) {
            throw new Error(`invalid feed tokenFile content: ${resolvedToken}`)
          }
          feedAuthorization = `${scheme} ${rawToken}`
        } else if (feedSpec.token !== undefined) {
          const rawToken = feedSpec.token.trim()
          if (!rawToken || /[\r\n\0"]/.test(rawToken)) {
            throw new Error(`invalid feed token for scope ${feedSpec.scope}`)
          }
          feedAuthorization = `${scheme} ${rawToken}`
        }
        const pluginsPackage = `@${feedSpec.scope}/plugins`
        const promotionsPackage = `@${feedSpec.scope}/promotions`
        const feedPackages: OfflineReleaseBundlePackageEntry[] = []
        let hasPromotionsPackage = false

        const exportFeedPackage = async (pkgName: string, optional: boolean): Promise<boolean> => {
          let pack: { versions?: Record<string, Record<string, unknown>>; 'dist-tags'?: Record<string, string> }
          try {
            pack = (await curlGetJson(`${feedRegistry}${escapedName(pkgName)}`, options.proxy, 90, feedAuthorization)) as {
              versions?: Record<string, Record<string, unknown>>
              'dist-tags'?: Record<string, string>
            }
          } catch (error) {
            if (optional) return false
            throw error
          }
          const distTagsByVersion = new Map<string, string[]>()
          for (const [tag, ver] of Object.entries(pack?.['dist-tags'] ?? {})) {
            if (typeof ver !== 'string') continue
            const tags = distTagsByVersion.get(ver) ?? []
            tags.push(tag)
            distTagsByVersion.set(ver, tags)
          }
          const allVersions = Object.keys(pack?.versions ?? {}).sort()
          const selectedVersions = feedSpec.versions?.length
            ? allVersions.filter(v => feedSpec.versions!.includes(v))
            : allVersions
          for (const version of selectedVersions) {
            const entry = pack.versions?.[version]
            const dist = (entry?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
            if (!entry || !dist.integrity || !dist.tarball) {
              throw new Error(`missing feed packument version or dist metadata for ${pkgName}@${version}`)
            }
            const filename = tarballAttachmentFilename(pkgName, version, entry)
            const safeDigest = createHash('sha256').update(dist.integrity).digest('hex').slice(0, 16)
            const cachedTgz = join(tarballCacheDir, `${safeDigest}-${filename}`)
            let tarballBytes: Buffer = Buffer.alloc(0)
            if (existsSync(cachedTgz)) {
              const candidate = await readFile(cachedTgz)
              if (checkTarballIntegrity(candidate, dist).ok) tarballBytes = candidate
            }
            if (!tarballBytes.length) {
              const tmpFile = `${cachedTgz}.${process.pid}.${randomUUID()}.tmp`
              const status = await withRetry(() => curlDownload(dist.tarball!, options.proxy, tmpFile, 300, feedAuthorization), 3, 2000)
              if (status !== 200) {
                await rm(tmpFile, { force: true })
                throw new Error(`feed tarball download HTTP ${status} for ${pkgName}@${version}`)
              }
              const downloaded = await readFile(tmpFile)
              verifyTarballIntegrity(downloaded, pkgName, version, dist)
              await fsyncFile(tmpFile)
              await atomicRename(tmpFile, cachedTgz)
              tarballBytes = downloaded
            }
            const verifiedIntegrity = verifyTarballIntegrity(tarballBytes, pkgName, version, dist)
            const relFile = posix.join('feeds', feedSpec.scope, 'packages', safePackageSegment(pkgName), `${version}.tgz`)
            const stagedPath = join(stageDir, relFile)
            await mkdir(dirname(stagedPath), { recursive: true })
            await writeFile(stagedPath, tarballBytes, { flush: true })
            const tags = distTagsByVersion.get(version)?.sort()
            feedPackages.push({
              name: pkgName,
              version,
              file: relFile,
              sha256: sha256Buffer(tarballBytes),
              integrity: verifiedIntegrity,
              ...(dist.shasum ? { shasum: dist.shasum } : {}),
              size: tarballBytes.length,
              ...(tags?.length ? { distTags: tags } : {}),
              packumentVersion: structuredClone(entry),
            })
            log(`export: + feed ${pkgName}@${version} (${tarballBytes.length} bytes)`)
          }
          return true
        }

        await exportFeedPackage(pluginsPackage, false)
        if (feedSpec.includePromotions !== false) {
          hasPromotionsPackage = await exportFeedPackage(promotionsPackage, feedSpec.includePromotions !== true)
        }
        feedPackages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

        const stagePublicKey = async (keyFile: string, targetRel: string): Promise<OfflineReleaseBundleFeedKeyEntry> => {
          const resolvedKey = resolve(keyFile)
          const keyInfo = await lstat(resolvedKey)
          if (keyInfo.isSymbolicLink() || !keyInfo.isFile()) {
            throw new Error(`feed public key must be a regular file: ${resolvedKey}`)
          }
          const keyBytes = await readFile(resolvedKey)
          const parsedKey = createPublicKey(keyBytes)
          if (parsedKey.type !== 'public') {
            throw new Error(`feed key file is not a public key: ${resolvedKey}`)
          }
          const stagedKeyPath = join(stageDir, targetRel)
          await mkdir(dirname(stagedKeyPath), { recursive: true })
          await writeFile(stagedKeyPath, keyBytes, { flush: true })
          return { file: targetRel, sha256: sha256Buffer(keyBytes), size: keyBytes.length }
        }

        const publisherKey = feedSpec.publisherKeyFile
          ? await stagePublicKey(feedSpec.publisherKeyFile, posix.join('feeds', feedSpec.scope, 'publisher.pub'))
          : undefined
        const promotionKey = feedSpec.promotionKeyFile
          ? await stagePublicKey(feedSpec.promotionKeyFile, posix.join('feeds', feedSpec.scope, 'promoter.pub'))
          : undefined

        exportedFeeds.push({
          ...(feedSpec.id ? { id: feedSpec.id } : {}),
          scope: feedSpec.scope,
          ...(feedSpec.sourceKind ? { sourceKind: feedSpec.sourceKind } : {}),
          pluginsPackage,
          ...(hasPromotionsPackage ? { promotionsPackage } : {}),
          ...(publisherKey ? { publisherKey } : {}),
          ...(promotionKey ? { promotionKey } : {}),
          packages: feedPackages,
        })
      }
      exportedFeeds.sort((a, b) => a.scope.localeCompare(b.scope))
    }

    let sdkEntry: OfflineReleaseBundleSdkEntry | undefined
    if (options.sdkTarball || options.packSdk) {
      const sdkTarballPath = options.packSdk
        ? await packSdkIntoDir(join(workDir, 'sdk-pack'))
        : resolve(options.sdkTarball!)
      const sdkInfo = await lstat(sdkTarballPath)
      if (sdkInfo.isSymbolicLink() || !sdkInfo.isFile()) {
        throw new Error(`sdkTarball must be a regular file: ${sdkTarballPath}`)
      }
      const { version: sdkVersion } = await readSdkPackageMetadata(sdkTarballPath)
      const sdkBytes = await readFile(sdkTarballPath)
      const sdkRelFile = posix.join('sdk', `icode-teams-plugin-sdk-${sdkVersion}.tgz`)
      const stagedSdkPath = join(stageDir, sdkRelFile)
      await mkdir(dirname(stagedSdkPath), { recursive: true })
      await writeFile(stagedSdkPath, sdkBytes, { flush: true })

      sdkEntry = {
        name: OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME,
        version: sdkVersion,
        file: sdkRelFile,
        sha256: sha256Buffer(sdkBytes),
        integrity: sha512Integrity(sdkBytes),
        shasum: sha1Buffer(sdkBytes),
        size: sdkBytes.length,
      }
      log(`export: + ${sdkEntry.name}@${sdkEntry.version} (${sdkEntry.size} bytes)`)
    }

    const catalogBytes = Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8')
    const catalogSha256 = sha256Buffer(catalogBytes)
    await writeFile(join(stageDir, OFFLINE_RELEASE_BUNDLE_CATALOG_FILE), catalogBytes, { flush: true })

    const feedFileEntries: Array<[string, OfflineReleaseBundleFileEntry]> = []
    for (const feed of exportedFeeds) {
      for (const pkg of feed.packages) feedFileEntries.push([pkg.file, { sha256: pkg.sha256, size: pkg.size }])
      if (feed.publisherKey) feedFileEntries.push([feed.publisherKey.file, { sha256: feed.publisherKey.sha256, size: feed.publisherKey.size }])
      if (feed.promotionKey) feedFileEntries.push([feed.promotionKey.file, { sha256: feed.promotionKey.sha256, size: feed.promotionKey.size }])
    }

    const filesEntries: Array<[string, OfflineReleaseBundleFileEntry]> = [
      [OFFLINE_RELEASE_BUNDLE_CATALOG_FILE, { sha256: catalogSha256, size: catalogBytes.length }],
      ...exportedPackages.map(pkg => [pkg.file, { sha256: pkg.sha256, size: pkg.size }] as [string, OfflineReleaseBundleFileEntry]),
      ...feedFileEntries,
      ...(sdkEntry ? [[sdkEntry.file, { sha256: sdkEntry.sha256, size: sdkEntry.size }] as [string, OfflineReleaseBundleFileEntry]] : []),
    ]
    filesEntries.sort(([a], [b]) => a.localeCompare(b))
    const filesMap: Record<string, OfflineReleaseBundleFileEntry> = Object.fromEntries(filesEntries)

    const { products, sourceCommit } = extractProductsFromCatalog(catalog, options.releaseVersion)
    const manifest: OfflineReleaseBundleManifest = checkedOfflineReleaseBundleManifest({
      schemaVersion: OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION,
      kind: OFFLINE_RELEASE_BUNDLE_KIND,
      releaseVersion: options.releaseVersion,
      createdAt: startedAt,
      sourceRegistry: upstreamBase,
      ...(sourceCommit ? { sourceCommit } : {}),
      ...(products ? { products } : {}),
      ...(sdkEntry ? { sdk: sdkEntry } : {}),
      catalog: {
        file: OFFLINE_RELEASE_BUNDLE_CATALOG_FILE,
        sha256: catalogSha256,
        size: catalogBytes.length,
        upstreamCommitId: head.id,
        generation: head.generation,
      },
      packages: exportedPackages,
      ...(exportedFeeds.length ? { feeds: exportedFeeds } : {}),
      files: filesMap,
    })

    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    await writeFile(join(stageDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE), manifestBytes, { flush: true })

    await mkdir(dirname(resolvedOutputFile), { recursive: true })
    const tmpArchivePath = `${resolvedOutputFile}.icode-${randomUUID()}.tmp`
    const archiveEntries = [
      OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE,
      ...filesEntries.map(([filePath]) => filePath),
    ]
    try {
      await createTarArchive(
        {
          file: tmpArchivePath,
          cwd: stageDir,
          gzip: true,
          portable: true,
          mtime: new Date(0),
        },
        archiveEntries,
      )
      await fsyncFile(tmpArchivePath)
      await atomicRename(tmpArchivePath, resolvedOutputFile)
    } catch (error) {
      await rm(tmpArchivePath, { force: true })
      throw error
    }

    const { sha256: bundleSha256, size: bundleSize } = await sha256File(resolvedOutputFile)
    await atomicWrite(
      resolvedChecksumsFile,
      formatSha256Sums([{ sha256: bundleSha256, filename: basename(resolvedOutputFile) }]),
      0o644,
    )

    const finishedAt = new Date().toISOString()
    log(`export complete: ${resolvedOutputFile} (${bundleSize} bytes, sha256=${bundleSha256})`)

    return {
      schemaVersion: 1,
      releaseVersion: manifest.releaseVersion,
      startedAt,
      finishedAt,
      mode: incremental ? 'incremental' : 'full',
      upstreamRegistry: upstreamBase,
      outputFile: resolvedOutputFile,
      checksumsFile: resolvedChecksumsFile,
      bundleSha256,
      bundleSize,
      catalog: {
        sha256: catalogSha256,
        size: catalogBytes.length,
        upstreamCommitId: head.id,
        generation: head.generation,
        componentsCount: Object.keys(catalog.releases).length,
        combinationsCount: Object.keys(catalog.combinations).length,
      },
      packagesCount: exportedPackages.length,
      packages: exportedPackages.map(pkg => ({
        name: pkg.name,
        version: pkg.version,
        file: pkg.file,
        sha256: pkg.sha256,
        size: pkg.size,
      })),
      ...(exportedFeeds.length
        ? {
            feedsCount: exportedFeeds.length,
            feeds: exportedFeeds.map(feed => ({
              ...(feed.id ? { id: feed.id } : {}),
              scope: feed.scope,
              packagesCount: feed.packages.length,
              hasPublisherKey: Boolean(feed.publisherKey),
              hasPromotionKey: Boolean(feed.promotionKey),
            })),
          }
        : {}),
      ...(sdkEntry
        ? {
            sdk: {
              name: sdkEntry.name,
              version: sdkEntry.version,
              file: sdkEntry.file,
              sha256: sdkEntry.sha256,
              size: sdkEntry.size,
            },
          }
        : {}),
      ...(products ? { products } : {}),
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

export async function verifyOfflineReleaseBundle(
  options: VerifyOfflineReleaseBundleOptions,
): Promise<OfflineBundleVerifyResult> {
  if (!options.bundleFile?.trim()) {
    throw new Error('bundleFile is required for offline release bundle verification')
  }
  const resolvedBundleFile = resolve(options.bundleFile)
  const { sha256: bundleSha256, size: bundleSize } = await sha256File(resolvedBundleFile)
  const log = (message: string) => options.onLog?.(message)

  let checksumsVerified = false
  let verifiedChecksumsFile: string | undefined

  const defaultSiblingChecksums = join(dirname(resolvedBundleFile), 'SHA256SUMS.txt')
  let checksumsPathToCheck: string | undefined
  if (options.checksumsFile) {
    checksumsPathToCheck = resolve(options.checksumsFile)
  } else if (options.requireChecksums === true) {
    checksumsPathToCheck = defaultSiblingChecksums
  } else if (options.requireChecksums !== false) {
    try {
      const siblingInfo = await lstat(defaultSiblingChecksums)
      if (!siblingInfo.isFile()) {
        throw new Error(`checksums path must be a regular file: ${defaultSiblingChecksums}`)
      }
      checksumsPathToCheck = defaultSiblingChecksums
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  if (checksumsPathToCheck) {
    const checksumText = await readFile(checksumsPathToCheck, 'utf8')
    const checksumMap = parseSha256Sums(checksumText)
    const bundleName = basename(resolvedBundleFile)
    const expectedSha = checksumMap.get(bundleName)
    if (!expectedSha) {
      throw new Error(`checksums file ${checksumsPathToCheck} is missing entry for ${bundleName}`)
    }
    if (expectedSha !== bundleSha256) {
      throw new Error(
        `offline release bundle SHA-256 mismatch for ${bundleName}: expected ${expectedSha}, actual ${bundleSha256}`,
      )
    }
    checksumsVerified = true
    verifiedChecksumsFile = checksumsPathToCheck
    log(`verify: checksums matched (${bundleName})`)
  }

  let ownedExtractDir: string | undefined
  const targetExtractDir = options.extractDir
    ? resolve(options.extractDir)
    : (ownedExtractDir = await mkdtemp(join(tmpdir(), 'offline-release-bundle-verify-')))

  try {
    await mkdir(targetExtractDir, { recursive: true })
    await extractTarSafely({
      file: resolvedBundleFile,
      cwd: targetExtractDir,
      label: 'offline release bundle',
      maxEntries: options.maxEntries ?? DEFAULT_BUNDLE_MAX_ENTRIES,
      maxExtractedBytes: options.maxExtractedBytes ?? DEFAULT_BUNDLE_MAX_EXTRACTED_BYTES,
    })

    const extractedFiles = await listRegularFilesRelative(targetExtractDir)
    const extractedSet = new Set(extractedFiles)
    if (!extractedSet.has(OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE)) {
      throw new Error(`offline release bundle missing ${OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE}`)
    }

    const manifestPath = join(targetExtractDir, OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE)
    await assertWithinRoot(targetExtractDir, manifestPath, 'offline release bundle manifest')
    const manifest = checkedOfflineReleaseBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')))
    normalizeRegistryUrl(manifest.sourceRegistry)

    const expectedPaths = new Set<string>([
      OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE,
      ...Object.keys(manifest.files),
    ])
    for (const expectedPath of expectedPaths) {
      if (!extractedSet.has(expectedPath)) {
        throw new Error(`offline release bundle missing declared file: ${expectedPath}`)
      }
    }
    for (const actualPath of extractedSet) {
      if (!expectedPaths.has(actualPath)) {
        throw new Error(`offline release bundle contains unexpected file: ${actualPath}`)
      }
    }

    for (const [relPath, expectedMeta] of Object.entries(manifest.files)) {
      if (!isSafeBundleRelativePath(relPath)) {
        throw new Error(`offline release bundle contains unsafe file path: ${relPath}`)
      }
      const fullPath = join(targetExtractDir, relPath)
      await assertWithinRoot(targetExtractDir, fullPath, `offline release bundle file ${relPath}`)
      const actual = await sha256File(fullPath)
      if (actual.size !== expectedMeta.size) {
        throw new Error(
          `offline release bundle file size mismatch for ${relPath}: expected ${expectedMeta.size}, actual ${actual.size}`,
        )
      }
      if (actual.sha256 !== expectedMeta.sha256) {
        throw new Error(
          `offline release bundle file SHA-256 mismatch for ${relPath}: expected ${expectedMeta.sha256}, actual ${actual.sha256}`,
        )
      }
    }

    const catalogPath = join(targetExtractDir, manifest.catalog.file)
    await assertWithinRoot(targetExtractDir, catalogPath, 'offline release bundle catalog')
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as ReleaseCatalogSnapshot
    checkedCatalog(catalog)

    for (const pkg of manifest.packages) {
      const pkgPath = join(targetExtractDir, pkg.file)
      await assertWithinRoot(targetExtractDir, pkgPath, `offline release bundle package ${pkg.name}@${pkg.version}`)
      const bytes = await readFile(pkgPath)
      verifyTarballIntegrity(bytes, pkg.name, pkg.version, {
        integrity: pkg.integrity,
        shasum: pkg.shasum,
      })
    }

    for (const feed of manifest.feeds ?? []) {
      for (const pkg of feed.packages) {
        const pkgPath = join(targetExtractDir, pkg.file)
        await assertWithinRoot(targetExtractDir, pkgPath, `offline release bundle feed package ${pkg.name}@${pkg.version}`)
        const bytes = await readFile(pkgPath)
        verifyTarballIntegrity(bytes, pkg.name, pkg.version, {
          integrity: pkg.integrity,
          shasum: pkg.shasum,
        })
      }
      for (const keyEntry of [feed.publisherKey, feed.promotionKey].filter((entry): entry is OfflineReleaseBundleFeedKeyEntry => entry !== undefined)) {
        const keyPath = join(targetExtractDir, keyEntry.file)
        await assertWithinRoot(targetExtractDir, keyPath, `offline release bundle feed key ${keyEntry.file}`)
        const parsedKey = createPublicKey(await readFile(keyPath))
        if (parsedKey.type !== 'public') {
          throw new Error(`offline release bundle feed key is not a public key: ${keyEntry.file}`)
        }
      }
    }

    if (manifest.sdk) {
      const sdkPath = join(targetExtractDir, manifest.sdk.file)
      await assertWithinRoot(targetExtractDir, sdkPath, 'offline release bundle sdk')
      const sdkBytes = await readFile(sdkPath)
      verifyTarballIntegrity(sdkBytes, manifest.sdk.name, manifest.sdk.version, {
        integrity: manifest.sdk.integrity,
        shasum: manifest.sdk.shasum,
      })
      const { version: actualSdkVersion } = await readSdkPackageMetadata(sdkPath)
      if (actualSdkVersion !== manifest.sdk.version) {
        throw new Error(
          `offline release bundle sdk version mismatch: manifest=${manifest.sdk.version}, tarball=${actualSdkVersion}`,
        )
      }
    }

    log(
      `verify: passed (${Object.keys(manifest.files).length} files, ${manifest.packages.length} packages, sdk=${manifest.sdk ? manifest.sdk.version : 'none'})`,
    )

    return {
      bundleFile: resolvedBundleFile,
      bundleSha256,
      bundleSize,
      checksumsVerified,
      ...(verifiedChecksumsFile ? { checksumsFile: verifiedChecksumsFile } : {}),
      ...(options.extractDir ? { extractDir: targetExtractDir } : {}),
      manifest,
      catalog,
      verifiedFiles: Object.keys(manifest.files).length,
      verifiedPackages: manifest.packages.length,
      verifiedFeeds: manifest.feeds?.length ?? 0,
      verifiedSdk: Boolean(manifest.sdk),
    }
  } finally {
    if (ownedExtractDir) {
      await rm(ownedExtractDir, { recursive: true, force: true })
    }
  }
}

function collectCatalogSupportedClientHostApis(catalog: ReleaseCatalogSnapshot): Set<string> | undefined {
  const extractHostApis = (section: Record<string, unknown>, nestedBom: boolean): string[] | undefined => {
    const versions = Object.keys(section)
    if (!versions.length) return undefined
    versions.sort((a, b) => compareReleaseVersions(b, a))
    const latest = section[versions[0]!] as Record<string, unknown> | undefined
    const bom = nestedBom ? (latest?.bom as Record<string, unknown> | undefined) : latest
    const bootstrap = bom?.bootstrap as { hostApis?: unknown } | undefined
    if (Array.isArray(bootstrap?.hostApis) && bootstrap.hostApis.every(item => typeof item === 'string')) {
      return bootstrap.hostApis
    }
    return undefined
  }
  const hostApis = [
    ...(extractHostApis(catalog.platform, false) ?? []),
    ...(extractHostApis(catalog.bootstrap, true) ?? []),
  ]
  return hostApis.length ? new Set(hostApis) : undefined
}

function activeComponentVersions(catalog: ReleaseCatalogSnapshot, componentId: string): string[] {
  const versions = Object.keys(catalog.releases[componentId] ?? {})
  const withdrawn = new Set(
    (catalog.withdrawn ?? [])
      .filter(item => item.componentId === componentId)
      .map(item => item.version),
  )
  return versions
    .filter(version => !withdrawn.has(version))
    .sort((a, b) => compareReleaseVersions(b, a))
}

export function checkPrivatePluginSdkCompatibility(
  catalog: ReleaseCatalogSnapshot,
  sdkVersion: string | undefined,
  preservedLocalComponents: readonly string[],
): PrivatePluginCompatibilityReport {
  const compatible: string[] = []
  const incompatible: PrivatePluginCompatibilityIssue[] = []
  const unchecked: string[] = []
  const supportedClientHostApis = collectCatalogSupportedClientHostApis(catalog)
  const validSdkVersion = sdkVersion && valid(sdkVersion) === sdkVersion ? sdkVersion : undefined

  for (const componentId of [...new Set(preservedLocalComponents)].sort()) {
    const versionsRecord = catalog.releases[componentId]
    if (!versionsRecord || !Object.keys(versionsRecord).length) {
      unchecked.push(componentId)
      continue
    }
    const sortedVersions = Object.keys(versionsRecord).sort((a, b) => compareReleaseVersions(b, a))
    const latestVersion = sortedVersions[0]!
    const release = versionsRecord[latestVersion] as Record<string, unknown> | undefined
    if (!release || typeof release !== 'object') {
      unchecked.push(componentId)
      continue
    }

    const reasons: string[] = []
    let checkedSignalCount = 0
    let unverifiedSdkConstraint = false

    const hostApi = typeof release.hostApi === 'string' && release.hostApi.trim() ? release.hostApi : undefined
    if (hostApi) {
      checkedSignalCount++
      const hostKind = releaseHost(hostApi)
      if (!hostKind) {
        reasons.push(`unsupported hostApi "${hostApi}"`)
      } else if (
        (hostKind === 'core' || hostKind === 'resource') &&
        supportedClientHostApis &&
        hostApi !== 'component-v1' &&
        !supportedClientHostApis.has(hostApi)
      ) {
        reasons.push(
          `hostApi "${hostApi}" is not supported by imported platform (supported: ${[...supportedClientHostApis].sort().join(', ')})`,
        )
      }
    }

    const sdkConstraints: string[] = []
    if (typeof release.sdkVersion === 'string' && release.sdkVersion.trim()) {
      sdkConstraints.push(release.sdkVersion.trim())
    }
    const peerDeps = release.peerDependencies
    if (peerDeps && typeof peerDeps === 'object' && !Array.isArray(peerDeps)) {
      const peerSdk = (peerDeps as Record<string, unknown>)[OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME]
      if (typeof peerSdk === 'string' && peerSdk.trim()) {
        sdkConstraints.push(peerSdk.trim())
      }
    }

    for (const constraint of sdkConstraints) {
      checkedSignalCount++
      if (!validRange(constraint, { includePrerelease: true })) {
        reasons.push(`invalid ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME} version range "${constraint}"`)
      } else if (!sdkVersion) {
        unverifiedSdkConstraint = true
      } else if (!validSdkVersion) {
        reasons.push(`imported ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME} version "${sdkVersion}" is not valid semver`)
      } else if (!satisfies(validSdkVersion, constraint, { includePrerelease: true })) {
        reasons.push(
          `requires ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME} "${constraint}", but imported SDK is ${validSdkVersion}`,
        )
      }
    }

    const dependencies = Array.isArray(release.dependencies) ? (release.dependencies as ComponentDependency[]) : []
    for (const dep of dependencies) {
      if (!dep || typeof dep !== 'object' || dep.optional) continue
      if (typeof dep.componentId !== 'string' || typeof dep.range !== 'string') continue
      checkedSignalCount++
      if (dep.componentId === OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME) {
        if (!validRange(dep.range, { includePrerelease: true })) {
          reasons.push(`invalid ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME} dependency range "${dep.range}"`)
        } else if (!sdkVersion) {
          unverifiedSdkConstraint = true
        } else if (!validSdkVersion) {
          reasons.push(`imported ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME} version "${sdkVersion}" is not valid semver`)
        } else if (!satisfies(validSdkVersion, dep.range, { includePrerelease: true })) {
          reasons.push(
            `dependency ${dep.componentId} range "${dep.range}" is not satisfied by imported SDK ${validSdkVersion}`,
          )
        }
        continue
      }
      const available = activeComponentVersions(catalog, dep.componentId)
      if (!available.length) {
        reasons.push(`missing required dependency ${dep.componentId} (${dep.range})`)
        continue
      }
      if (!validRange(dep.range, { includePrerelease: true })) {
        reasons.push(`invalid dependency range for ${dep.componentId}: "${dep.range}"`)
        continue
      }
      const satisfied = available.some(ver => satisfies(ver, dep.range, { includePrerelease: true }))
      if (!satisfied) {
        reasons.push(
          `dependency ${dep.componentId} range "${dep.range}" is not satisfied by target catalog (latest: ${available[0]})`,
        )
      }
    }

    if (reasons.length) {
      incompatible.push({
        componentId,
        version: latestVersion,
        reason: reasons.join('; '),
      })
    } else if (unverifiedSdkConstraint || checkedSignalCount === 0) {
      unchecked.push(componentId)
    } else {
      compatible.push(componentId)
    }
  }

  return { compatible, incompatible, unchecked }
}

interface ImportPackageTask {
  name: string
  version: string
  filename: string
  localPath: string
  integrity: string
  shasum?: string
  distTags?: string[]
  packumentVersion: Record<string, unknown>
  isSdk: boolean
}

export async function importOfflineReleaseBundle(
  options: ImportOfflineReleaseBundleOptions,
): Promise<OfflineBundleImportReport> {
  const startedAt = new Date().toISOString()
  const dryRun = Boolean(options.dryRun)
  const concurrency = options.concurrency ?? DEFAULT_SYNC_CONCURRENCY
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_SYNC_CONCURRENCY) {
    throw new Error(`offline bundle import concurrency must be an integer between 1 and ${MAX_SYNC_CONCURRENCY}`)
  }
  const targetBase = normalizeRegistryUrl(options.targetRegistry)
  if (!dryRun && !options.token) {
    throw new Error('target registry token is required when not running in --dry-run mode')
  }
  const feedAuthByPackage = new Map<string, ResolvedRegistryCredential>()
  if (options.feedAuth?.length) {
    const seenScopes = new Set<string>()
    for (const authSpec of options.feedAuth) {
      if (!authSpec || typeof authSpec.scope !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(authSpec.scope)) {
        throw new Error(`invalid offline bundle import feedAuth scope: ${String(authSpec?.scope)}`)
      }
      if (seenScopes.has(authSpec.scope)) {
        throw new Error(`duplicate offline bundle import feedAuth scope: ${authSpec.scope}`)
      }
      seenScopes.add(authSpec.scope)
      const sharedCred = await resolveRegistryCredential({
        token: authSpec.token,
        tokenFile: authSpec.tokenFile,
        authScheme: authSpec.authScheme,
        label: `import feedAuth ${authSpec.scope}`,
      })
      const pluginsCred = await resolveRegistryCredential({
        token: authSpec.pluginsToken,
        tokenFile: authSpec.pluginsTokenFile,
        authScheme: authSpec.pluginsAuthScheme,
        label: `import feedAuth ${authSpec.scope} plugins`,
      })
      const promotionsCred = await resolveRegistryCredential({
        token: authSpec.promotionsToken,
        tokenFile: authSpec.promotionsTokenFile,
        authScheme: authSpec.promotionsAuthScheme,
        label: `import feedAuth ${authSpec.scope} promotions`,
      })
      const resolvedPlugins = pluginsCred ?? sharedCred
      const resolvedPromotions = promotionsCred ?? sharedCred
      if (resolvedPlugins) feedAuthByPackage.set(`@${authSpec.scope}/plugins`, resolvedPlugins)
      if (resolvedPromotions) feedAuthByPackage.set(`@${authSpec.scope}/promotions`, resolvedPromotions)
    }
  }
  const log = (message: string) => options.onLog?.(message)

  const workDir = await mkdtemp(join(tmpdir(), 'offline-release-bundle-import-'))
  const extractDir = join(workDir, 'extracted')
  const npmCacheDir = join(workDir, 'npm-cache')
  const telemetry = setupTelemetry({ serviceName: 'offline-release-bundle-import' })

  try {
    log(`import starting (bundle=${resolve(options.bundleFile)}, target=${targetBase}, dryRun=${dryRun})`)

    const verified = await verifyOfflineReleaseBundle({
      bundleFile: options.bundleFile,
      checksumsFile: options.checksumsFile,
      requireChecksums: options.requireChecksums,
      extractDir,
      onLog: options.onLog,
    })

    const { manifest, catalog } = verified
    const tasksByPackage = new Map<string, ImportPackageTask[]>()
    const addTask = (task: ImportPackageTask) => {
      let list = tasksByPackage.get(task.name)
      if (!list) {
        list = []
        tasksByPackage.set(task.name, list)
      }
      list.push(task)
    }

    for (const pkg of manifest.packages) {
      addTask({
        name: pkg.name,
        version: pkg.version,
        filename: tarballAttachmentFilename(pkg.name, pkg.version, pkg.packumentVersion),
        localPath: join(extractDir, pkg.file),
        integrity: pkg.integrity,
        shasum: pkg.shasum,
        distTags: pkg.distTags,
        packumentVersion: pkg.packumentVersion,
        isSdk: false,
      })
    }

    for (const feed of manifest.feeds ?? []) {
      for (const pkg of feed.packages) {
        addTask({
          name: pkg.name,
          version: pkg.version,
          filename: tarballAttachmentFilename(pkg.name, pkg.version, pkg.packumentVersion),
          localPath: join(extractDir, pkg.file),
          integrity: pkg.integrity,
          shasum: pkg.shasum,
          distTags: pkg.distTags,
          packumentVersion: pkg.packumentVersion,
          isSdk: false,
        })
      }
    }

    let sdkStatus: 'imported' | 'skipped' | 'planned' | 'failed' | undefined
    if (manifest.sdk) {
      const sdkLocalPath = join(extractDir, manifest.sdk.file)
      const { packageJson } = await readSdkPackageMetadata(sdkLocalPath)
      addTask({
        name: manifest.sdk.name,
        version: manifest.sdk.version,
        filename: basename(manifest.sdk.file),
        localPath: sdkLocalPath,
        integrity: manifest.sdk.integrity,
        shasum: manifest.sdk.shasum,
        distTags: ['latest'],
        packumentVersion: {
          ...packageJson,
          name: manifest.sdk.name,
          version: manifest.sdk.version,
          dist: {
            integrity: manifest.sdk.integrity,
            shasum: manifest.sdk.shasum,
          },
        },
        isSdk: true,
      })
    }

    const packageNames = [...tasksByPackage.keys()].sort()
    const step1State = {
      packagesChecked: packageNames.length,
      versionsImported: [] as string[],
      versionsPlanned: [] as string[],
      versionsSkipped: 0,
      failures: [] as Array<{ target: string; error: string }>,
    }
    const localIndex = new Map<string, Map<string, string>>()

    await runBounded(packageNames, concurrency, async name => {
      const pkgAuth = feedAuthByPackage.get(name)
      const effectiveToken = pkgAuth?.token ?? options.token
      const effectiveAuthScheme: RegistryAuthScheme = pkgAuth?.authScheme ?? 'Bearer'
      let localVersions: Record<string, { dist?: { integrity?: string } }>
      try {
        localVersions = await targetPackumentVersions(targetBase, name, effectiveToken, effectiveAuthScheme)
      } catch (err) {
        const msg = String((err as Error)?.message ?? err)
        step1State.failures.push({ target: name, error: `metadata: ${msg}` })
        if (name === OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME && manifest.sdk) sdkStatus = 'failed'
        log(`step1: FAILED ${name}: metadata: ${msg}`)
        return
      }

      const verMap = new Map<string, string>()
      for (const [v, meta] of Object.entries(localVersions)) {
        if (meta?.dist?.integrity) verMap.set(v, String(meta.dist.integrity))
      }
      localIndex.set(name, verMap)

      const tasks = tasksByPackage.get(name)!.sort((a, b) => a.version.localeCompare(b.version))
      for (const task of tasks) {
        if (verMap.has(task.version)) {
          if (verMap.get(task.version) === task.integrity) {
            step1State.versionsSkipped++
            if (task.isSdk) sdkStatus = 'skipped'
            log(`step1: ~ ${task.name}@${task.version} already present (integrity verified)`)
          } else {
            const conflictError = 'immutable version conflict: target registry has different sha512 integrity'
            step1State.failures.push({ target: `${task.name}@${task.version}`, error: conflictError })
            if (task.isSdk) sdkStatus = 'failed'
            log(`step1: FAILED ${task.name}@${task.version}: ${conflictError}`)
          }
          continue
        }

        step1State.versionsPlanned.push(`${task.name}@${task.version}`)
        if (dryRun) {
          verMap.set(task.version, task.integrity)
          if (task.isSdk) sdkStatus = 'planned'
          continue
        }

        try {
          const tarballBytes = await readFile(task.localPath)
          verifyTarballIntegrity(tarballBytes, task.name, task.version, {
            integrity: task.integrity,
            shasum: task.shasum,
          })
          const result = await publishPackageVersion({
            targetRegistry: targetBase,
            token: effectiveToken,
            authScheme: effectiveAuthScheme,
            githubOidcToken: options.githubOidcToken,
            name: task.name,
            version: task.version,
            filename: task.filename,
            tarballBytes,
            packumentVersion: task.packumentVersion,
            distTags: task.distTags,
            expectedIntegrity: task.integrity,
          })
          verMap.set(task.version, task.integrity)
          if (result.status === 'already-present') {
            step1State.versionsSkipped++
            if (task.isSdk) sdkStatus = 'skipped'
            log(`step1: ~ ${task.name}@${task.version} already present (409, integrity verified)`)
          } else {
            step1State.versionsImported.push(`${task.name}@${task.version}`)
            if (task.isSdk) sdkStatus = 'imported'
            log(`step1: + imported ${task.name}@${task.version}`)
          }
        } catch (err) {
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: `${task.name}@${task.version}`, error: msg })
          if (task.isSdk) sdkStatus = 'failed'
          log(`step1: FAILED ${task.name}@${task.version}: ${msg}`)
        }
      }
    })

    step1State.versionsImported.sort()
    step1State.versionsPlanned.sort()
    step1State.failures.sort((a, b) => a.target.localeCompare(b.target))

    const step2: OfflineBundleImportStep2Report = {
      skipped: Boolean(options.skipCatalog) || step1State.failures.length > 0,
      committed: false,
      ...(manifest.catalog.generation !== undefined ? { upstreamGeneration: manifest.catalog.generation } : {}),
      ...(manifest.catalog.upstreamCommitId ? { upstreamCommitId: manifest.catalog.upstreamCommitId } : {}),
      missingArtifacts: [],
      added: { releases: 0, platform: 0, bootstrap: 0, features: 0, combinations: 0, withdrawn: 0 },
      preservedLocalComponents: [],
    }
    let privatePluginCompatibility: PrivatePluginCompatibilityReport = {
      compatible: [],
      incompatible: [],
      unchecked: [],
    }

    if (step1State.failures.length > 0 && !options.skipCatalog) {
      step2.error = `skipped catalog commit because Step 1 reported ${step1State.failures.length} failure(s)`
    } else if (!options.skipCatalog) {
      try {
        const rewritten = rewriteAndRehashCatalog(catalog, manifest.sourceRegistry, targetBase)
        checkedCatalog(rewritten)

        const referenced = collectNpmArtifacts({
          releases: rewritten.releases,
          platform: rewritten.platform,
          bootstrap: rewritten.bootstrap,
          features: rewritten.features,
        })
        const uniqueRefs = new Map<string, NpmArtifactRef>()
        for (const ref of referenced) {
          if (isSkippedUpstreamPackage(ref.name)) continue
          uniqueRefs.set(`${ref.name}@${ref.version}`, ref)
        }

        for (const [key, ref] of uniqueRefs) {
          let verMap = localIndex.get(ref.name)
          if (!verMap) {
            const lv = await targetPackumentVersions(targetBase, ref.name, options.token)
            verMap = new Map()
            for (const [v, m] of Object.entries(lv)) {
              if (m?.dist?.integrity) verMap.set(v, String(m.dist.integrity))
            }
            localIndex.set(ref.name, verMap)
          }
          const localIntegrity = verMap.get(ref.version)
          if (!localIntegrity) {
            step2.missingArtifacts.push(`${key} (missing in target registry)`)
          } else if (localIntegrity !== ref.integrity) {
            step2.missingArtifacts.push(`${key} (integrity mismatch)`)
          }
        }

        if (step2.missingArtifacts.length > 0) {
          step2.error = `aborting catalog commit: ${step2.missingArtifacts.length} referenced artifact(s) missing or mismatched`
          log(`step2: ABORTED: ${step2.error}`)
        } else {
          const targetHost = new URL(targetBase).hostname
          const targetConfig: NpmArtifactRegistry = {
            registry: targetBase,
            cache: npmCacheDir,
            ...(options.token ? { token: options.token } : {}),
            ...(options.githubOidcToken ? { githubOidcToken: options.githubOidcToken } : {}),
            noProxy: options.noProxy ?? `${targetHost},127.0.0.1,localhost`,
            observe: telemetry.observe,
          }

          const requestedReleases: Array<{ componentId: string; version: string }> = []
          for (const [compId, versions] of Object.entries(rewritten.releases)) {
            for (const ver of Object.keys(versions)) requestedReleases.push({ componentId: compId, version: ver })
          }
          for (const ver of Object.keys(rewritten.platform)) requestedReleases.push({ componentId: 'platform', version: ver })
          for (const ver of Object.keys(rewritten.bootstrap)) requestedReleases.push({ componentId: 'bootstrap', version: ver })

          const requestedFeatures: Array<{ featureId: string; version: string }> = []
          for (const [featId, versions] of Object.entries(rewritten.features ?? {})) {
            for (const ver of Object.keys(versions)) requestedFeatures.push({ featureId: featId, version: ver })
          }

          const previous = await fetchNpmReleaseCatalog(targetConfig, undefined, {
            releases: requestedReleases,
            features: requestedFeatures,
            combinationIds: Object.keys(rewritten.combinations),
          })
          step2.localGenerationBefore = previous?.generation ?? 0

          const { merged, added, preservedLocalComponents } = mergeMirroredCatalog(previous?.catalog, rewritten)
          step2.added = added
          step2.preservedLocalComponents = preservedLocalComponents
          privatePluginCompatibility = checkPrivatePluginSdkCompatibility(
            merged,
            manifest.sdk?.version,
            preservedLocalComponents,
          )

          const totalNewFacts =
            added.releases +
            added.platform +
            added.bootstrap +
            added.features +
            added.combinations +
            added.withdrawn

          log(
            `step2: diff vs target gen ${step2.localGenerationBefore}: ` +
              `+${added.releases} releases, +${added.platform} platform, ` +
              `+${added.bootstrap} bootstrap, +${added.features} features, ` +
              `+${added.combinations} combinations, +${added.withdrawn} withdrawn ` +
              `(preserved ${preservedLocalComponents.length} local-only components)`,
          )

          if (totalNewFacts === 0) {
            step2.localGenerationAfter = step2.localGenerationBefore
            log('step2: catalog already up to date; no commit needed')
          } else if (dryRun) {
            step2.wouldCommit = true
            log('step2: [dry-run] would commit merged catalog')
          } else {
            const result = await commitNpmReleaseCatalog(targetConfig, {
              previous,
              catalog: merged,
              mergeUnrelated: true,
            })
            step2.committed = !previous || result.generation !== previous.generation
            step2.localGenerationAfter = result.generation
            step2.localCommitId = result.bounded?.pointer.id ?? result.reference.version
            log(`step2: committed catalog generation ${step2.localGenerationBefore} -> ${result.generation}`)
          }
        }
      } catch (err) {
        const msg = String((err as Error)?.message ?? err)
        step2.error = msg
        log(`step2: FAILED: ${msg}`)
      }
    }

    const feedsImported: Array<{ scope: string; packagesImported: number; keysWritten: string[] }> = []
    if (manifest.feeds?.length) {
      const importedSet = new Set(step1State.versionsImported)
      for (const feed of manifest.feeds) {
        const keysWritten: string[] = []
        if (!dryRun && step1State.failures.length === 0 && options.feedKeysDir) {
          const scopeDir = join(resolve(options.feedKeysDir), feed.scope)
          await mkdir(scopeDir, { recursive: true })
          for (const keyEntry of [feed.publisherKey, feed.promotionKey].filter((entry): entry is OfflineReleaseBundleFeedKeyEntry => entry !== undefined)) {
            const keyBytes = await readFile(join(extractDir, keyEntry.file))
            const destPath = join(scopeDir, basename(keyEntry.file))
            await atomicWrite(destPath, keyBytes, 0o644)
            keysWritten.push(destPath)
          }
        }
        feedsImported.push({
          scope: feed.scope,
          packagesImported: feed.packages.filter(pkg => importedSet.has(`${pkg.name}@${pkg.version}`)).length,
          keysWritten,
        })
      }
    }

    const finishedAt = new Date().toISOString()
    const report: OfflineBundleImportReport = {
      schemaVersion: 1,
      startedAt,
      finishedAt,
      dryRun,
      bundleFile: verified.bundleFile,
      bundleSha256: verified.bundleSha256,
      checksumsVerified: verified.checksumsVerified,
      releaseVersion: manifest.releaseVersion,
      sourceRegistry: manifest.sourceRegistry,
      targetRegistry: targetBase,
      ...(manifest.sdk && sdkStatus
        ? {
            sdkImported: {
              name: manifest.sdk.name,
              version: manifest.sdk.version,
              status: sdkStatus,
            },
          }
        : {}),
      step1: {
        packagesChecked: step1State.packagesChecked,
        versionsImportedCount: step1State.versionsImported.length,
        versionsPlannedCount: step1State.versionsPlanned.length,
        versionsSkipped: step1State.versionsSkipped,
        failuresCount: step1State.failures.length,
        versionsImported: step1State.versionsImported,
        ...(dryRun ? { versionsPlanned: step1State.versionsPlanned } : {}),
        failures: step1State.failures,
      },
      step2,
      ...(feedsImported.length ? { feedsImported } : {}),
      preservedLocalComponents: step2.preservedLocalComponents,
      privatePluginCompatibility,
    }

    if (report.step1.failuresCount > 0 || Boolean(report.step2.error)) {
      const summary = report.step1.failuresCount > 0
        ? `offline release bundle import failed with ${report.step1.failuresCount} package failure(s): ${report.step1.failures.map(f => `${f.target} (${f.error})`).join('; ')}`
        : `offline release bundle catalog import failed: ${report.step2.error}`
      throw new OfflineBundleImportError(summary, report)
    }

    return report
  } finally {
    await telemetry.shutdown()
    await rm(workDir, { recursive: true, force: true })
  }
}
