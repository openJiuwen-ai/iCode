// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION = 1 as const
export const OFFLINE_RELEASE_BUNDLE_KIND = 'release-bundle' as const
export const OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE = 'bundle-manifest.json' as const
export const OFFLINE_RELEASE_BUNDLE_CATALOG_FILE = 'catalog.json' as const
export const OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME = '@icode-teams/plugin-sdk' as const

export interface OfflineReleaseBundleProductRef {
  version: string
  combinationId: string
}

export interface OfflineReleaseBundleProducts {
  server?: OfflineReleaseBundleProductRef
  client?: OfflineReleaseBundleProductRef
}

export interface OfflineReleaseBundleSdkEntry {
  name: typeof OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME
  version: string
  file: string
  sha256: string
  integrity: string
  shasum: string
  size: number
}

export interface OfflineReleaseBundleCatalogEntry {
  file: string
  sha256: string
  size: number
  upstreamCommitId?: string
  generation?: number
}

export interface OfflineReleaseBundlePackageEntry {
  name: string
  version: string
  file: string
  sha256: string
  integrity: string
  shasum?: string
  size: number
  distTags?: string[]
  packumentVersion: Record<string, unknown>
}

export interface OfflineReleaseBundleFileEntry {
  sha256: string
  size: number
}

export interface OfflineReleaseBundleFeedKeyEntry {
  file: string
  sha256: string
  size: number
}

export interface OfflineReleaseBundleFeedEntry {
  id?: string
  scope: string
  sourceKind?: 'teams' | 'third-party'
  pluginsPackage: string
  promotionsPackage?: string
  publisherKey?: OfflineReleaseBundleFeedKeyEntry
  promotionKey?: OfflineReleaseBundleFeedKeyEntry
  packages: OfflineReleaseBundlePackageEntry[]
}

export interface OfflineReleaseBundleManifest {
  schemaVersion: typeof OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION
  kind: typeof OFFLINE_RELEASE_BUNDLE_KIND
  releaseVersion: string
  createdAt: string
  sourceRegistry: string
  sourceCommit?: string
  products?: OfflineReleaseBundleProducts
  sdk?: OfflineReleaseBundleSdkEntry
  catalog: OfflineReleaseBundleCatalogEntry
  packages: OfflineReleaseBundlePackageEntry[]
  feeds?: OfflineReleaseBundleFeedEntry[]
  files: Record<string, OfflineReleaseBundleFileEntry>
}

const RELEASE_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const SHA1_HEX_PATTERN = /^[a-f0-9]{40}$/
const COMMIT_HEX_PATTERN = /^[a-f0-9]{40}$/
const SHA512_INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+=*$/
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const REGISTRY_URL_PATTERN = /^https?:\/\/[^/?#@\s]+\/(?:[^\s?#]*\/)?$/

const ALLOWED_MANIFEST_KEYS = new Set([
  'schemaVersion',
  'kind',
  'releaseVersion',
  'createdAt',
  'sourceRegistry',
  'sourceCommit',
  'products',
  'sdk',
  'catalog',
  'packages',
  'feeds',
  'files',
])

const ALLOWED_FEED_KEYS = new Set([
  'id',
  'scope',
  'sourceKind',
  'pluginsPackage',
  'promotionsPackage',
  'publisherKey',
  'promotionKey',
  'packages',
])
const ALLOWED_FEED_KEY_ENTRY_KEYS = new Set(['file', 'sha256', 'size'])
const FEED_SCOPE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

const ALLOWED_PRODUCTS_KEYS = new Set(['server', 'client'])
const ALLOWED_PRODUCT_REF_KEYS = new Set(['version', 'combinationId'])
const ALLOWED_SDK_KEYS = new Set(['name', 'version', 'file', 'sha256', 'integrity', 'shasum', 'size'])
const ALLOWED_CATALOG_KEYS = new Set(['file', 'sha256', 'size', 'upstreamCommitId', 'generation'])
const ALLOWED_PACKAGE_KEYS = new Set([
  'name',
  'version',
  'file',
  'sha256',
  'integrity',
  'shasum',
  'size',
  'distTags',
  'packumentVersion',
])
const ALLOWED_FILE_KEYS = new Set(['sha256', 'size'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`${label} contains unexpected key: ${key}`)
  }
}

export function isOfflineBundleReleaseVersion(value: unknown): value is string {
  return typeof value === 'string' && RELEASE_VERSION_PATTERN.test(value)
}

export function isSafeBundleRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 512) return false
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.endsWith('/')) return false
  const segments = value.split('/')
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..' && !segment.includes(':'))
}

function assertPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive safe integer`)
  }
  return value
}

function checkedProductRef(value: unknown, label: string): OfflineReleaseBundleProductRef {
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`)
  assertAllowedKeys(value, ALLOWED_PRODUCT_REF_KEYS, label)
  if (!isOfflineBundleReleaseVersion(value.version)) throw new Error(`${label}.version must be a valid release version`)
  if (typeof value.combinationId !== 'string' || !SHA256_HEX_PATTERN.test(value.combinationId)) {
    throw new Error(`${label}.combinationId must be a 64-character hex digest`)
  }
  return { version: value.version, combinationId: value.combinationId }
}

function checkedProducts(value: unknown): OfflineReleaseBundleProducts {
  if (!isPlainRecord(value)) throw new Error('offline release bundle products must be an object')
  assertAllowedKeys(value, ALLOWED_PRODUCTS_KEYS, 'offline release bundle products')
  const products: OfflineReleaseBundleProducts = {}
  if (value.server !== undefined) products.server = checkedProductRef(value.server, 'products.server')
  if (value.client !== undefined) products.client = checkedProductRef(value.client, 'products.client')
  return products
}

function checkedSdkEntry(value: unknown): OfflineReleaseBundleSdkEntry {
  if (!isPlainRecord(value)) throw new Error('offline release bundle sdk entry must be an object')
  assertAllowedKeys(value, ALLOWED_SDK_KEYS, 'offline release bundle sdk')
  if (value.name !== OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME) {
    throw new Error(`offline release bundle sdk.name must be ${OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME}`)
  }
  if (!isOfflineBundleReleaseVersion(value.version)) throw new Error('offline release bundle sdk.version must be a valid release version')
  if (!isSafeBundleRelativePath(value.file) || !value.file.startsWith('sdk/') || !value.file.endsWith('.tgz')) {
    throw new Error('offline release bundle sdk.file must be a safe sdk/*.tgz path')
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
    throw new Error('offline release bundle sdk.sha256 must be a 64-character hex digest')
  }
  if (typeof value.integrity !== 'string' || !SHA512_INTEGRITY_PATTERN.test(value.integrity)) {
    throw new Error('offline release bundle sdk.integrity must be a valid sha512 integrity string')
  }
  if (typeof value.shasum !== 'string' || !SHA1_HEX_PATTERN.test(value.shasum)) {
    throw new Error('offline release bundle sdk.shasum must be a 40-character hex sha1 digest')
  }
  const size = assertPositiveInteger(value.size, 'offline release bundle sdk.size')
  return {
    name: OFFLINE_RELEASE_BUNDLE_SDK_PACKAGE_NAME,
    version: value.version,
    file: value.file,
    sha256: value.sha256,
    integrity: value.integrity,
    shasum: value.shasum,
    size,
  }
}

function checkedCatalogEntry(value: unknown): OfflineReleaseBundleCatalogEntry {
  if (!isPlainRecord(value)) throw new Error('offline release bundle catalog entry must be an object')
  assertAllowedKeys(value, ALLOWED_CATALOG_KEYS, 'offline release bundle catalog')
  if (!isSafeBundleRelativePath(value.file) || value.file !== OFFLINE_RELEASE_BUNDLE_CATALOG_FILE) {
    throw new Error(`offline release bundle catalog.file must be ${OFFLINE_RELEASE_BUNDLE_CATALOG_FILE}`)
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
    throw new Error('offline release bundle catalog.sha256 must be a 64-character hex digest')
  }
  const size = assertPositiveInteger(value.size, 'offline release bundle catalog.size')
  if (value.upstreamCommitId !== undefined && (typeof value.upstreamCommitId !== 'string' || !SHA256_HEX_PATTERN.test(value.upstreamCommitId))) {
    throw new Error('offline release bundle catalog.upstreamCommitId must be a 64-character hex digest')
  }
  if (value.generation !== undefined) {
    assertPositiveInteger(value.generation, 'offline release bundle catalog.generation')
  }
  return {
    file: value.file,
    sha256: value.sha256,
    size,
    ...(value.upstreamCommitId !== undefined ? { upstreamCommitId: value.upstreamCommitId } : {}),
    ...(value.generation !== undefined ? { generation: value.generation as number } : {}),
  }
}

function checkedPackageEntry(value: unknown, index: number, pathPrefix = 'packages/'): OfflineReleaseBundlePackageEntry {
  const label = `offline release bundle packages[${index}]`
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`)
  assertAllowedKeys(value, ALLOWED_PACKAGE_KEYS, label)
  if (typeof value.name !== 'string' || !PACKAGE_NAME_PATTERN.test(value.name)) {
    throw new Error(`${label}.name must be a valid npm package name`)
  }
  if (!isOfflineBundleReleaseVersion(value.version)) {
    throw new Error(`${label}.version must be a valid release version`)
  }
  if (!isSafeBundleRelativePath(value.file) || !value.file.startsWith(pathPrefix) || !value.file.endsWith('.tgz')) {
    throw new Error(`${label}.file must be a safe ${pathPrefix}**/*.tgz path`)
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
    throw new Error(`${label}.sha256 must be a 64-character hex digest`)
  }
  if (typeof value.integrity !== 'string' || !SHA512_INTEGRITY_PATTERN.test(value.integrity)) {
    throw new Error(`${label}.integrity must be a valid sha512 integrity string`)
  }
  if (value.shasum !== undefined && (typeof value.shasum !== 'string' || !SHA1_HEX_PATTERN.test(value.shasum))) {
    throw new Error(`${label}.shasum must be a 40-character hex sha1 digest`)
  }
  const size = assertPositiveInteger(value.size, `${label}.size`)
  let distTags: string[] | undefined
  if (value.distTags !== undefined) {
    if (
      !Array.isArray(value.distTags) ||
      value.distTags.some(tag => typeof tag !== 'string' || !tag.trim()) ||
      new Set(value.distTags).size !== value.distTags.length
    ) {
      throw new Error(`${label}.distTags must be an array of unique non-empty strings`)
    }
    distTags = [...value.distTags]
  }
  if (!isPlainRecord(value.packumentVersion)) {
    throw new Error(`${label}.packumentVersion must be an object`)
  }
  return {
    name: value.name,
    version: value.version,
    file: value.file,
    sha256: value.sha256,
    integrity: value.integrity,
    ...(value.shasum !== undefined ? { shasum: value.shasum } : {}),
    size,
    ...(distTags !== undefined ? { distTags } : {}),
    packumentVersion: value.packumentVersion,
  }
}

function checkedFeedKeyEntry(value: unknown, expectedFile: string, label: string): OfflineReleaseBundleFeedKeyEntry {
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`)
  assertAllowedKeys(value, ALLOWED_FEED_KEY_ENTRY_KEYS, label)
  if (!isSafeBundleRelativePath(value.file) || value.file !== expectedFile) {
    throw new Error(`${label}.file must be ${expectedFile}`)
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
    throw new Error(`${label}.sha256 must be a 64-character hex digest`)
  }
  const size = assertPositiveInteger(value.size, `${label}.size`)
  return { file: value.file, sha256: value.sha256, size }
}

function checkedFeedEntry(value: unknown, index: number): OfflineReleaseBundleFeedEntry {
  const label = `offline release bundle feeds[${index}]`
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`)
  assertAllowedKeys(value, ALLOWED_FEED_KEYS, label)
  if (value.id !== undefined && (typeof value.id !== 'string' || !FEED_SCOPE_PATTERN.test(value.id))) {
    throw new Error(`${label}.id must be a valid feed identifier`)
  }
  if (typeof value.scope !== 'string' || !FEED_SCOPE_PATTERN.test(value.scope)) {
    throw new Error(`${label}.scope must be a valid feed scope`)
  }
  if (value.sourceKind !== undefined && value.sourceKind !== 'teams' && value.sourceKind !== 'third-party') {
    throw new Error(`${label}.sourceKind must be teams or third-party`)
  }
  const expectedPlugins = `@${value.scope}/plugins`
  const expectedPromotions = `@${value.scope}/promotions`
  if (value.pluginsPackage !== expectedPlugins) {
    throw new Error(`${label}.pluginsPackage must be ${expectedPlugins}`)
  }
  if (value.promotionsPackage !== undefined && value.promotionsPackage !== expectedPromotions) {
    throw new Error(`${label}.promotionsPackage must be ${expectedPromotions}`)
  }
  const publisherKey = value.publisherKey !== undefined
    ? checkedFeedKeyEntry(value.publisherKey, `feeds/${value.scope}/publisher.pub`, `${label}.publisherKey`)
    : undefined
  const promotionKey = value.promotionKey !== undefined
    ? checkedFeedKeyEntry(value.promotionKey, `feeds/${value.scope}/promoter.pub`, `${label}.promotionKey`)
    : undefined
  if (!Array.isArray(value.packages)) throw new Error(`${label}.packages must be an array`)
  const allowedPackageNames = new Set<string>([expectedPlugins, ...(value.promotionsPackage ? [expectedPromotions] : [])])
  const packages: OfflineReleaseBundlePackageEntry[] = []
  for (let i = 0; i < value.packages.length; i++) {
    const pkg = checkedPackageEntry(value.packages[i], i, `feeds/${value.scope}/packages/`)
    if (!allowedPackageNames.has(pkg.name)) {
      throw new Error(`${label}.packages[${i}].name must match feed packages`)
    }
    packages.push(pkg)
  }
  return {
    ...(value.id !== undefined ? { id: value.id } : {}),
    scope: value.scope,
    ...(value.sourceKind !== undefined ? { sourceKind: value.sourceKind } : {}),
    pluginsPackage: expectedPlugins,
    ...(value.promotionsPackage !== undefined ? { promotionsPackage: expectedPromotions } : {}),
    ...(publisherKey !== undefined ? { publisherKey } : {}),
    ...(promotionKey !== undefined ? { promotionKey } : {}),
    packages,
  }
}

function checkedFilesMap(value: unknown): Record<string, OfflineReleaseBundleFileEntry> {
  if (!isPlainRecord(value)) throw new Error('offline release bundle files must be an object')
  const entries: Record<string, OfflineReleaseBundleFileEntry> = {}
  for (const [filePath, rawEntry] of Object.entries(value)) {
    if (!isSafeBundleRelativePath(filePath) || filePath === OFFLINE_RELEASE_BUNDLE_MANIFEST_FILE) {
      throw new Error(`offline release bundle files contains invalid path: ${filePath}`)
    }
    if (!isPlainRecord(rawEntry)) throw new Error(`offline release bundle files[${filePath}] must be an object`)
    assertAllowedKeys(rawEntry, ALLOWED_FILE_KEYS, `offline release bundle files[${filePath}]`)
    if (typeof rawEntry.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(rawEntry.sha256)) {
      throw new Error(`offline release bundle files[${filePath}].sha256 must be a 64-character hex digest`)
    }
    const size = assertPositiveInteger(rawEntry.size, `offline release bundle files[${filePath}].size`)
    entries[filePath] = { sha256: rawEntry.sha256, size }
  }
  return entries
}

export function checkedOfflineReleaseBundleManifest(value: unknown): OfflineReleaseBundleManifest {
  if (!isPlainRecord(value)) throw new Error('offline release bundle manifest must be an object')
  assertAllowedKeys(value, ALLOWED_MANIFEST_KEYS, 'offline release bundle manifest')
  if (value.schemaVersion !== OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`unsupported offline release bundle schemaVersion: ${String(value.schemaVersion)}`)
  }
  if (value.kind !== OFFLINE_RELEASE_BUNDLE_KIND) {
    throw new Error(`unsupported offline release bundle kind: ${String(value.kind)}`)
  }
  if (!isOfflineBundleReleaseVersion(value.releaseVersion)) {
    throw new Error(`invalid offline release bundle releaseVersion: ${String(value.releaseVersion)}`)
  }
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new Error('offline release bundle createdAt must be a valid ISO timestamp')
  }
  if (typeof value.sourceRegistry !== 'string' || !REGISTRY_URL_PATTERN.test(value.sourceRegistry)) {
    throw new Error('offline release bundle sourceRegistry must be a normalized HTTP(S) registry URL')
  }
  if (value.sourceCommit !== undefined && (typeof value.sourceCommit !== 'string' || !COMMIT_HEX_PATTERN.test(value.sourceCommit))) {
    throw new Error('offline release bundle sourceCommit must be a 40-character git commit SHA')
  }
  const products = value.products !== undefined ? checkedProducts(value.products) : undefined
  const sdk = value.sdk !== undefined ? checkedSdkEntry(value.sdk) : undefined
  const catalog = checkedCatalogEntry(value.catalog)
  if (!Array.isArray(value.packages)) {
    throw new Error('offline release bundle packages must be an array')
  }
  const packages: OfflineReleaseBundlePackageEntry[] = []
  const seenPackageVersions = new Set<string>()
  const seenFiles = new Map<string, OfflineReleaseBundleFileEntry>()
  seenFiles.set(catalog.file, { sha256: catalog.sha256, size: catalog.size })

  for (let i = 0; i < value.packages.length; i++) {
    const pkg = checkedPackageEntry(value.packages[i], i)
    const key = `${pkg.name}@${pkg.version}`
    if (seenPackageVersions.has(key)) throw new Error(`duplicate package version in offline release bundle: ${key}`)
    seenPackageVersions.add(key)
    if (seenFiles.has(pkg.file)) throw new Error(`duplicate file path in offline release bundle: ${pkg.file}`)
    seenFiles.set(pkg.file, { sha256: pkg.sha256, size: pkg.size })
    packages.push(pkg)
  }

  if (sdk) {
    if (seenFiles.has(sdk.file)) throw new Error(`duplicate file path in offline release bundle: ${sdk.file}`)
    seenFiles.set(sdk.file, { sha256: sdk.sha256, size: sdk.size })
  }

  let feeds: OfflineReleaseBundleFeedEntry[] | undefined
  if (value.feeds !== undefined) {
    if (!Array.isArray(value.feeds)) throw new Error('offline release bundle feeds must be an array')
    feeds = []
    const seenScopes = new Set<string>()
    for (let i = 0; i < value.feeds.length; i++) {
      const feed = checkedFeedEntry(value.feeds[i], i)
      if (seenScopes.has(feed.scope)) throw new Error(`duplicate feed scope in offline release bundle: ${feed.scope}`)
      seenScopes.add(feed.scope)
      for (const pkg of feed.packages) {
        const key = `${pkg.name}@${pkg.version}`
        if (seenPackageVersions.has(key)) throw new Error(`duplicate package version in offline release bundle: ${key}`)
        seenPackageVersions.add(key)
        if (seenFiles.has(pkg.file)) throw new Error(`duplicate file path in offline release bundle: ${pkg.file}`)
        seenFiles.set(pkg.file, { sha256: pkg.sha256, size: pkg.size })
      }
      if (feed.publisherKey) {
        if (seenFiles.has(feed.publisherKey.file)) throw new Error(`duplicate file path in offline release bundle: ${feed.publisherKey.file}`)
        seenFiles.set(feed.publisherKey.file, { sha256: feed.publisherKey.sha256, size: feed.publisherKey.size })
      }
      if (feed.promotionKey) {
        if (seenFiles.has(feed.promotionKey.file)) throw new Error(`duplicate file path in offline release bundle: ${feed.promotionKey.file}`)
        seenFiles.set(feed.promotionKey.file, { sha256: feed.promotionKey.sha256, size: feed.promotionKey.size })
      }
      feeds.push(feed)
    }
  }

  const files = checkedFilesMap(value.files)
  for (const [expectedFile, expectedMeta] of seenFiles) {
    const listed = files[expectedFile]
    if (!listed) throw new Error(`offline release bundle files missing declared entry: ${expectedFile}`)
    if (listed.sha256 !== expectedMeta.sha256 || listed.size !== expectedMeta.size) {
      throw new Error(`offline release bundle files digest/size mismatch for ${expectedFile}`)
    }
  }
  for (const listedFile of Object.keys(files)) {
    if (!seenFiles.has(listedFile)) {
      throw new Error(`offline release bundle files contains undeclared entry: ${listedFile}`)
    }
  }

  return {
    schemaVersion: OFFLINE_RELEASE_BUNDLE_SCHEMA_VERSION,
    kind: OFFLINE_RELEASE_BUNDLE_KIND,
    releaseVersion: value.releaseVersion,
    createdAt: value.createdAt,
    sourceRegistry: value.sourceRegistry,
    ...(value.sourceCommit !== undefined ? { sourceCommit: value.sourceCommit } : {}),
    ...(products !== undefined ? { products } : {}),
    ...(sdk !== undefined ? { sdk } : {}),
    catalog,
    packages,
    ...(feeds !== undefined ? { feeds } : {}),
    files,
  }
}
