// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { Parser as TarParser } from 'tar'
import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import {
  checkedCatalogCommit,
  readCatalogProjection,
  type CatalogCommit,
  type CatalogCommitPointer,
} from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import {
  catalogArchiveReader,
  catalogTree,
  catalogTreeKey,
} from '../registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { ReleaseCombination } from '../contracts/release-combination.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import type { NpmArtifactRef, NpmArtifactRegistry } from './npm-artifacts.js'
import { checkedNpmRegistry } from './npm-artifacts.js'
import {
  checkedCatalog,
  commitNpmReleaseCatalog,
  fetchNpmReleaseCatalog,
} from './npm-release-catalog.js'
import { combinationId, releaseMetadataSha256 } from './release-combination.js'
import { sha256 } from './releases.js'

const catalogDocumentSha256 = (document: unknown): string => sha256(Buffer.from(JSON.stringify(document)))

const runExecFile = promisify(execFile)

export interface MirrorCatalogAddedCounts {
  releases: number
  platform: number
  bootstrap: number
  features: number
  combinations: number
  withdrawn: number
}

export interface MirrorCatalogMergeResult {
  merged: ReleaseCatalogSnapshot
  added: MirrorCatalogAddedCounts
  preservedLocalComponents: string[]
}

export type RegistryAuthScheme = 'Basic' | 'Bearer'

export interface ResolvedRegistryCredential {
  token: string
  authScheme: RegistryAuthScheme
  authorization: string
}

export interface MirrorSyncFeedSpec {
  scope: string
  upstreamRegistry?: string
  upstreamToken?: string
  upstreamTokenFile?: string
  upstreamAuthScheme?: RegistryAuthScheme
  includePromotions?: boolean
  versions?: string[]
  targetToken?: string
  targetTokenFile?: string
  targetAuthScheme?: RegistryAuthScheme
  targetPluginsToken?: string
  targetPluginsTokenFile?: string
  targetPluginsAuthScheme?: RegistryAuthScheme
  targetPromotionsToken?: string
  targetPromotionsTokenFile?: string
  targetPromotionsAuthScheme?: RegistryAuthScheme
}

export interface MirrorSyncFeedReport {
  scope: string
  packagesChecked: number
  versionsSyncedCount: number
  versionsSkipped: number
  versionsSynced: string[]
}

export interface MirrorSyncOptions {
  upstreamRegistry: string
  targetRegistry: string
  token?: string
  githubOidcToken?: () => Promise<string>
  proxy?: string
  noProxy?: string
  cacheDir?: string
  logDir?: string
  logFile?: string
  packages?: string[]
  feeds?: MirrorSyncFeedSpec[]
  incremental?: boolean
  snapshot?: { head: CatalogCommitPointer; catalog: ReleaseCatalogSnapshot }
  concurrency?: number
  skipCatalog?: boolean
  dryRun?: boolean
  onLog?: (message: string) => void
}

export interface MirrorSyncStep1Report {
  packagesChecked: number
  versionsSyncedCount: number
  versionsPlannedCount: number
  versionsSkipped: number
  failuresCount: number
  versionsSynced: string[]
  versionsPlanned?: string[]
  failures: Array<{ target: string; error: string }>
}

export interface MirrorSyncStep2Report {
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

export interface MirrorSyncReport {
  schemaVersion: 1
  mode?: 'full' | 'incremental'
  startedAt: string
  finishedAt: string
  dryRun: boolean
  upstreamRegistry: string
  targetRegistry: string
  step1: MirrorSyncStep1Report
  step2: MirrorSyncStep2Report
  feedsSynced?: MirrorSyncFeedReport[]
}

export const DEFAULT_SYNC_CONCURRENCY = 6
export const MAX_SYNC_CONCURRENCY = 16

export async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let next = 0
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const item = items[next++]!
      await worker(item)
    }
  }))
}

export function normalizeRegistryUrl(value: string): string {
  return checkedNpmRegistry(value)
}

export function isSkippedUpstreamPackage(name: string): boolean {
  if (!name.startsWith('@icode-teams/')) return true
  const short = name.slice('@icode-teams/'.length)
  if (short.startsWith('installation-catalog-commit-')) return true
  if (short.startsWith('installation-catalog-record-')) return true
  if (short.startsWith('catalog-record-')) return true
  if (short.startsWith('installation-publication-')) return true
  return false
}

export function buildProxyEnv(baseEnv: NodeJS.ProcessEnv, proxy: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/proxy/i.test(key)) continue
    if (value !== undefined) env[key] = value
  }
  if (proxy) {
    env.HTTPS_PROXY = proxy
    env.HTTP_PROXY = proxy
    env.https_proxy = proxy
    env.http_proxy = proxy
  }
  return env
}

export function rewriteRegistryUrl(url: string, upstreamBase: string, targetBase: string): string {
  const normalizedUpstream = normalizeRegistryUrl(upstreamBase)
  const normalizedTarget = normalizeRegistryUrl(targetBase)
  if (url.startsWith(normalizedUpstream)) {
    return normalizedTarget + url.slice(normalizedUpstream.length)
  }
  if (url.startsWith(normalizedTarget)) {
    return url
  }
  throw new Error(`unexpected registry URL while rewriting: ${url}`)
}

function isNpmArtifactRecord(value: unknown): value is Record<string, unknown> & NpmArtifactRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.registry === 'string' &&
    typeof record.name === 'string' &&
    typeof record.version === 'string' &&
    typeof record.integrity === 'string' &&
    typeof record.tarball === 'string'
  )
}

export function rewriteNpmArtifactsDeep(value: unknown, upstreamBase: string, targetBase: string): number {
  const normalizedUpstream = normalizeRegistryUrl(upstreamBase)
  const normalizedTarget = normalizeRegistryUrl(targetBase)
  let count = 0
  if (Array.isArray(value)) {
    for (const item of value) count += rewriteNpmArtifactsDeep(item, normalizedUpstream, normalizedTarget)
    return count
  }
  if (value && typeof value === 'object') {
    if (isNpmArtifactRecord(value)) {
      value.registry = normalizedTarget
      value.tarball = rewriteRegistryUrl(value.tarball, normalizedUpstream, normalizedTarget)
      count++
    }
    for (const child of Object.values(value)) {
      count += rewriteNpmArtifactsDeep(child, normalizedUpstream, normalizedTarget)
    }
  }
  return count
}

export function collectNpmArtifacts(value: unknown, out: NpmArtifactRef[] = []): NpmArtifactRef[] {
  if (Array.isArray(value)) {
    for (const item of value) collectNpmArtifacts(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    if (isNpmArtifactRecord(value)) {
      out.push(value)
    }
    for (const child of Object.values(value)) collectNpmArtifacts(child, out)
  }
  return out
}

export function checkTarballIntegrity(
  bytes: Buffer,
  dist: { integrity?: string; shasum?: string } | undefined,
): { ok: true; sha512: string } | { ok: false; reason: string } {
  const sha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (!dist?.integrity || dist.integrity !== sha512) {
    return { ok: false, reason: 'sha512 integrity mismatch' }
  }
  if (dist.shasum) {
    const sha1 = createHash('sha1').update(bytes).digest('hex')
    if (dist.shasum !== sha1) {
      return { ok: false, reason: 'sha1 shasum mismatch' }
    }
  }
  return { ok: true, sha512 }
}

export function verifyTarballIntegrity(
  bytes: Buffer,
  name: string,
  version: string,
  dist: { integrity?: string; shasum?: string } | undefined,
): string {
  const checked = checkTarballIntegrity(bytes, dist)
  if (!checked.ok) throw new Error(`${name}@${version}: ${checked.reason}`)
  return checked.sha512
}

export function rewriteAndRehashCatalog(
  upstreamCatalog: ReleaseCatalogSnapshot,
  upstreamBase: string,
  targetBase: string,
): ReleaseCatalogSnapshot {
  const normalizedUpstream = normalizeRegistryUrl(upstreamBase)
  const normalizedTarget = normalizeRegistryUrl(targetBase)
  const cloned: ReleaseCatalogSnapshot = structuredClone(upstreamCatalog)
  delete cloned.environmentReleases

  rewriteNpmArtifactsDeep(cloned.releases, normalizedUpstream, normalizedTarget)
  rewriteNpmArtifactsDeep(cloned.platform, normalizedUpstream, normalizedTarget)
  rewriteNpmArtifactsDeep(cloned.bootstrap, normalizedUpstream, normalizedTarget)
  rewriteNpmArtifactsDeep(cloned.features, normalizedUpstream, normalizedTarget)

  const entries = Object.entries(cloned.combinations ?? {}).sort(([, a], [, b]) =>
    String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
  )
  const idMap = new Map<string, string>()
  const nextCombinations: Record<string, ReleaseCombination> = {}

  for (const [oldId, comb] of entries) {
    rewriteNpmArtifactsDeep(comb, normalizedUpstream, normalizedTarget)
    for (const member of [...comb.members, ...(comb.product?.materials ?? [])]) {
      if (member.componentId === 'platform' || member.componentId === 'bootstrap') {
        const section = cloned[member.componentId]
        const doc = Object.hasOwn(section, member.version) ? section[member.version] : undefined
        if (!doc) {
          throw new Error(`combination ${oldId} references missing ${member.componentId}@${member.version}`)
        }
        const digest = catalogDocumentSha256(doc)
        member.sha256 = digest
        member.metadataSha256 = digest
        continue
      }
      const rel = cloned.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
      if (!rel) {
        throw new Error(`combination ${oldId} references missing release ${member.componentId}@${member.version}`)
      }
      member.metadataSha256 = releaseMetadataSha256(rel)
    }
    if (comb.baselineId && idMap.has(comb.baselineId)) {
      comb.baselineId = idMap.get(comb.baselineId)!
    }
    const { id: _old, ...content } = comb
    const newId = combinationId(content)
    const updated: ReleaseCombination = { ...content, id: newId }
    idMap.set(oldId, newId)
    nextCombinations[newId] = updated
  }
  cloned.combinations = nextCombinations
  return cloned
}

export function mergeMirroredCatalog(
  previous: ReleaseCatalogSnapshot | undefined,
  rewritten: ReleaseCatalogSnapshot,
): MirrorCatalogMergeResult {
  const merged: ReleaseCatalogSnapshot = structuredClone(
    previous ?? {
      schemaVersion: 2 as const,
      revision: '0'.repeat(64),
      releases: {},
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
    },
  )

  const added: MirrorCatalogAddedCounts = {
    releases: 0,
    platform: 0,
    bootstrap: 0,
    features: 0,
    combinations: 0,
    withdrawn: 0,
  }

  const preservedLocalComponents: string[] = []
  for (const compId of Object.keys(merged.releases)) {
    if (!Object.hasOwn(rewritten.releases, compId)) {
      preservedLocalComponents.push(compId)
    }
  }
  preservedLocalComponents.sort()

  for (const [compId, versions] of Object.entries(rewritten.releases)) {
    const target = (merged.releases[compId] ??= {})
    for (const [ver, rel] of Object.entries(versions)) {
      if (!Object.hasOwn(target, ver)) {
        target[ver] = rel
        added.releases++
      }
    }
  }

  for (const section of ['platform', 'bootstrap'] as const) {
    for (const [ver, val] of Object.entries(rewritten[section])) {
      if (!Object.hasOwn(merged[section], ver)) {
        merged[section][ver] = val
        added[section]++
      }
    }
  }

  for (const [featId, versions] of Object.entries(rewritten.features ?? {})) {
    const target = (merged.features[featId] ??= {})
    for (const [ver, val] of Object.entries(versions)) {
      if (!Object.hasOwn(target, ver)) {
        target[ver] = val
        added.features++
      }
    }
  }

  for (const [combId, comb] of Object.entries(rewritten.combinations)) {
    if (Object.hasOwn(merged.combinations, combId)) continue
    const alignedComb = structuredClone(comb)
    let memberMismatch = false
    for (const member of [...alignedComb.members, ...(alignedComb.product?.materials ?? [])]) {
      if (member.componentId === 'platform' || member.componentId === 'bootstrap') {
        const section = merged[member.componentId]
        const existingDoc = Object.hasOwn(section, member.version) ? section[member.version] : undefined
        if (!existingDoc) {
          memberMismatch = true
          break
        }
        const digest = catalogDocumentSha256(existingDoc)
        if (member.sha256 !== digest || member.metadataSha256 !== digest) {
          member.sha256 = digest
          member.metadataSha256 = digest
        }
        continue
      }
      const existingRel = merged.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
      if (!existingRel) {
        memberMismatch = true
        break
      }
      if (JSON.stringify(existingRel.npmArtifact) !== JSON.stringify(member.npmArtifact)) {
        member.npmArtifact = structuredClone(existingRel.npmArtifact)
        member.metadataSha256 = releaseMetadataSha256(existingRel)
      }
    }
    if (memberMismatch) continue
    const { id: _cid, ...combBody } = alignedComb
    const finalId = combinationId(combBody)
    if (!Object.hasOwn(merged.combinations, finalId)) {
      merged.combinations[finalId] = { ...combBody, id: finalId }
      added.combinations++
    }
  }

  for (const withdrawal of rewritten.withdrawn ?? []) {
    if (!merged.releases[withdrawal.componentId]?.[withdrawal.version]) continue
    const exists = (merged.withdrawn ?? []).some(item => JSON.stringify(item) === JSON.stringify(withdrawal))
    if (!exists) {
      ;(merged.withdrawn ??= []).push(withdrawal)
      added.withdrawn++
    }
  }

  checkedCatalog(merged)
  return { merged, added, preservedLocalComponents }
}

export const escapedName = (name: string) => name.replace('/', '%2f')

export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, delayMs = 2000): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (i + 1 < attempts) await new Promise(resolve => setTimeout(resolve, delayMs * (i + 1)))
    }
  }
  throw lastError
}

export async function curlDownload(
  url: string,
  proxy: string | undefined,
  dest: string,
  maxTimeSec: number,
  authorization?: string,
): Promise<number> {
  const args = ['-sS', '--max-time', String(maxTimeSec), '-o', dest, '-w', '%{http_code}']
  let authDir: string | undefined
  if (authorization !== undefined) {
    if (!authorization || /[\r\n\0"]/.test(authorization)) {
      throw new Error('invalid upstream authorization header')
    }
    authDir = await mkdtemp(join(tmpdir(), 'mirror-sync-auth-'))
    const configPath = join(authDir, 'curl.cfg')
    await writeFile(configPath, `header = "Authorization: ${authorization}"\n`, { mode: 0o600 })
    args.push('-K', configPath)
  }
  args.push(url)
  try {
    const { stdout } = await runExecFile('curl', args, {
      env: buildProxyEnv(process.env, proxy),
      timeout: (maxTimeSec + 20) * 1000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const code = Number(stdout.trim())
    if (!Number.isInteger(code) || code < 100) {
      throw new Error(`curl did not return a valid HTTP status for ${url}`)
    }
    return code
  } finally {
    if (authDir) await rm(authDir, { recursive: true, force: true })
  }
}

export async function curlGetBytes(
  url: string,
  proxy: string | undefined,
  maxTimeSec = 90,
  authorization?: string,
): Promise<{ status: number; bytes: Buffer }> {
  const dir = await mkdtemp(join(tmpdir(), 'mirror-sync-curl-'))
  const file = join(dir, 'body')
  try {
    const status = await curlDownload(url, proxy, file, maxTimeSec, authorization)
    return { status, bytes: status === 200 ? await readFile(file) : Buffer.alloc(0) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function curlGetJson(
  url: string,
  proxy: string | undefined,
  maxTimeSec = 120,
  authorization?: string,
): Promise<unknown> {
  const { status, bytes } = await withRetry(() => curlGetBytes(url, proxy, maxTimeSec, authorization), 3, 2000)
  if (status !== 200) throw new Error(`upstream GET ${url} failed with HTTP ${status}`)
  return JSON.parse(bytes.toString('utf8'))
}

export function formatAuthorizationHeader(
  token: string | undefined,
  authScheme: RegistryAuthScheme = 'Bearer',
): string | undefined {
  if (authScheme !== 'Basic' && authScheme !== 'Bearer') {
    throw new Error(`invalid registry authScheme: ${String(authScheme)}`)
  }
  if (token === undefined) return undefined
  const trimmed = token.trim()
  if (!trimmed || /[\r\n\0"]/.test(trimmed)) {
    throw new Error('invalid registry authorization token')
  }
  return `${authScheme} ${trimmed}`
}

export async function resolveRegistryCredential(input: {
  token?: string
  tokenFile?: string
  authScheme?: RegistryAuthScheme
  label: string
}): Promise<ResolvedRegistryCredential | undefined> {
  const authScheme = input.authScheme ?? 'Bearer'
  if (authScheme !== 'Basic' && authScheme !== 'Bearer') {
    throw new Error(`invalid authScheme for ${input.label}`)
  }
  if (input.token !== undefined && input.tokenFile !== undefined) {
    throw new Error(`specify either token or tokenFile for ${input.label}`)
  }
  if (input.tokenFile !== undefined) {
    const resolvedFile = resolve(input.tokenFile)
    const info = await lstat(resolvedFile)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`tokenFile for ${input.label} must be a regular file: ${resolvedFile}`)
    }
    const raw = (await readFile(resolvedFile, 'utf8')).trim()
    if (!raw || /[\r\n\0"]/.test(raw)) {
      throw new Error(`invalid tokenFile content for ${input.label}: ${resolvedFile}`)
    }
    return { token: raw, authScheme, authorization: `${authScheme} ${raw}` }
  }
  if (input.token !== undefined) {
    const raw = input.token.trim()
    if (!raw || /[\r\n\0"]/.test(raw)) {
      throw new Error(`invalid token for ${input.label}`)
    }
    return { token: raw, authScheme, authorization: `${authScheme} ${raw}` }
  }
  return undefined
}

export async function targetJson(
  url: string,
  token: string | undefined,
  method: 'GET' | 'PUT',
  body?: unknown,
  timeoutMs = 180_000,
  githubOidcToken?: () => Promise<string>,
  authScheme: RegistryAuthScheme = 'Bearer',
): Promise<{ status: number; body: unknown }> {
  const reqUrl = method === 'GET' ? `${url}${url.includes('?') ? '&' : '?'}syncbust=${Date.now()}` : url
  const oidcToken = method === 'PUT' && githubOidcToken ? await githubOidcToken() : undefined
  if (method === 'PUT' && githubOidcToken && !oidcToken) {
    throw new Error('empty GitHub Actions OIDC token')
  }
  const authorization = formatAuthorizationHeader(token, authScheme)
  const resp = await fetch(reqUrl, {
    method,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'content-type': 'application/json',
      ...(authorization ? { authorization } : {}),
      ...(oidcToken ? { 'x-teams-github-oidc': oidcToken } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await resp.text()
  const contentType = resp.headers.get('content-type') ?? ''
  const parsed = text.length
    ? contentType.includes('json') || text.trimStart().startsWith('{') || text.trimStart().startsWith('[')
      ? JSON.parse(text)
      : { raw: text.slice(0, 400) }
    : undefined
  return { status: resp.status, body: parsed }
}

export async function targetPackumentVersions(
  registry: string,
  name: string,
  token?: string,
  authScheme: RegistryAuthScheme = 'Bearer',
): Promise<Record<string, { dist?: { integrity?: string } }>> {
  const { status, body } = await targetJson(
    new URL(escapedName(name), registry).href,
    token,
    'GET',
    undefined,
    60_000,
    undefined,
    authScheme,
  )
  if (status === 404) return {}
  if (status !== 200) throw new Error(`target packument GET ${name} failed (${status})`)
  const record = body as { versions?: Record<string, { dist?: { integrity?: string } }> } | undefined
  if (!record?.versions || typeof record.versions !== 'object') return {}
  return record.versions
}

export interface PublishPackageVersionInput {
  targetRegistry: string
  token?: string
  authScheme?: RegistryAuthScheme
  githubOidcToken?: () => Promise<string>
  name: string
  version: string
  filename: string
  tarballBytes: Buffer
  packumentVersion: Record<string, unknown>
  distTags?: string[]
  expectedIntegrity: string
}

export async function publishPackageVersion(
  input: PublishPackageVersionInput,
): Promise<{ status: 'published' | 'already-present' }> {
  const targetBase = normalizeRegistryUrl(input.targetRegistry)
  const authScheme: RegistryAuthScheme = input.authScheme ?? 'Bearer'
  const existingDist = (input.packumentVersion?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
  const rewrittenEntry = structuredClone(input.packumentVersion)
  rewrittenEntry.dist = {
    ...existingDist,
    integrity: input.expectedIntegrity,
    tarball: `${targetBase}${input.name}/-/${input.filename}`,
  }

  const putBody: Record<string, unknown> = {
    _id: input.name,
    name: input.name,
    versions: { [input.version]: rewrittenEntry },
    _attachments: {
      [input.filename]: {
        content_type: 'application/octet-stream',
        data: input.tarballBytes.toString('base64'),
        length: input.tarballBytes.length,
      },
    },
  }
  if (input.distTags?.length) {
    putBody['dist-tags'] = Object.fromEntries(input.distTags.map(tag => [tag, input.version]))
  }

  const putResp = await withRetry(
    () => targetJson(
      new URL(escapedName(input.name), targetBase).href,
      input.token,
      'PUT',
      putBody,
      300_000,
      input.githubOidcToken,
      authScheme,
    ),
    3,
    3000,
  )

  if (putResp.status === 409) {
    const fresh = (await targetPackumentVersions(targetBase, input.name, input.token, authScheme))[input.version]
    if (fresh?.dist?.integrity === input.expectedIntegrity) {
      return { status: 'already-present' }
    }
    throw new Error(`PUT HTTP 409: ${JSON.stringify(putResp.body).slice(0, 300)}`)
  }
  if (![200, 201].includes(putResp.status)) {
    throw new Error(`PUT HTTP ${putResp.status}: ${JSON.stringify(putResp.body).slice(0, 300)}`)
  }
  return { status: 'published' }
}

function extractTarFile(archive: Buffer, wantedPath: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  let found = false
  let capturing = false
  const parser = new TarParser({ strict: true })
  parser.push(gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 }))
  parser.end()
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type === 'entry') {
      if (event.entry.path === wantedPath && event.entry.type === 'File') {
        found = true
        capturing = true
      } else {
        capturing = false
        event.entry.ignore = true
      }
    } else if (event.type === 'body' && capturing) {
      chunks.push(Buffer.from(event.data))
    } else if (event.type === 'entryEnd') {
      capturing = false
    }
  }
  return found ? Promise.resolve(Buffer.concat(chunks)) : Promise.reject(new Error(`tar missing ${wantedPath}`))
}

export interface FetchUpstreamCatalogSnapshotOptions {
  releaseVersion?: string
  pruneToReleaseVersion?: boolean
  clientVersion?: string
  serverVersion?: string
}

function isCatalogFactPath(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((part): part is string => typeof part === 'string')
}

function compareCombinationRecency(a: ReleaseCombination, b: ReleaseCombination): number {
  if (a.version && b.version) {
    const versionOrder = compareReleaseVersions(a.version, b.version)
    if (versionOrder !== 0) return versionOrder
  }
  const timeOrder = String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
  if (timeOrder !== 0) return timeOrder
  return a.id.localeCompare(b.id)
}

async function resolvePrunedReleaseRoots(
  commit: CatalogCommit,
  tree: ReturnType<typeof catalogTree>,
  targetReleaseVersion: string,
  options?: { clientVersion?: string; serverVersion?: string },
): Promise<string[][] | undefined> {
  const lookupProductPath = async (role: 'client' | 'server', version: string): Promise<string[] | undefined> => {
    const entry = (await tree.get(
      commit.root,
      catalogTreeKey(['$productVersions', role, version]),
    )) as { path?: unknown } | undefined
    return isCatalogFactPath(entry?.path) ? entry.path : undefined
  }

  const readCombination = async (path: string[]): Promise<ReleaseCombination | undefined> => {
    const value = await tree.get(commit.root, catalogTreeKey(path))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const candidate = value as ReleaseCombination
    return typeof candidate.id === 'string' && Array.isArray(candidate.members) ? candidate : undefined
  }

  let scannedCombinationsCache: Array<{ path: string[]; combination: ReleaseCombination }> | undefined
  const scanAllCombinations = async (): Promise<Array<{ path: string[]; combination: ReleaseCombination }>> => {
    if (scannedCombinationsCache) return scannedCombinationsCache
    const results: Array<{ path: string[]; combination: ReleaseCombination }> = []
    const sequences: number[] = []
    for (let seq = commit.combinationCount; seq >= 1; seq--) sequences.push(seq)
    await runBounded(sequences, 16, async seq => {
      const entry = (await tree.get(
        commit.root,
        catalogTreeKey(['$combinations', String(seq)]),
      )) as { path?: unknown } | undefined
      if (!isCatalogFactPath(entry?.path)) return
      const combination = await readCombination(entry.path)
      if (combination) results.push({ path: entry.path, combination })
    })
    scannedCombinationsCache = results
    return results
  }

  const findLatestProductPathAtOrBelow = async (
    role: 'client' | 'server',
    maxVersion: string,
  ): Promise<string[] | undefined> => {
    const slotPrefix = `combination/scoped/${role}-product/`
    const currentCandidates: Array<{ path: string[]; combination: ReleaseCombination }> = []
    for (const [slot, path] of Object.entries(commit.current)) {
      if (!slot.startsWith(slotPrefix) || !isCatalogFactPath(path)) continue
      const combination = await readCombination(path)
      if (
        combination?.product?.role === role &&
        typeof combination.version === 'string' &&
        compareReleaseVersions(combination.version, maxVersion) <= 0
      ) {
        currentCandidates.push({ path, combination })
      }
    }
    if (currentCandidates.length) {
      currentCandidates.sort((a, b) => compareCombinationRecency(b.combination, a.combination))
      return currentCandidates[0]!.path
    }
    const all = await scanAllCombinations()
    const eligible = all.filter(
      item =>
        item.combination.product?.role === role &&
        typeof item.combination.version === 'string' &&
        compareReleaseVersions(item.combination.version, maxVersion) <= 0,
    )
    if (!eligible.length) return undefined
    eligible.sort((a, b) => compareCombinationRecency(b.combination, a.combination))
    return eligible[0]!.path
  }

  const findVersionedNonProductCombinationPaths = async (version: string): Promise<string[][]> => {
    const matched = new Map<string, { path: string[]; combination: ReleaseCombination }>()
    for (const path of Object.values(commit.current)) {
      if (path[0] !== 'combinations' || !isCatalogFactPath(path)) continue
      const combination = await readCombination(path)
      if (combination && !combination.product && combination.version === version) {
        matched.set(combination.id, { path, combination })
      }
    }
    if (!matched.size && commit.combinationCount > 0) {
      const all = await scanAllCombinations()
      for (const item of all) {
        if (!item.combination.product && item.combination.version === version) {
          matched.set(item.combination.id, item)
        }
      }
    }
    if (!matched.size) return []
    const entries = [...matched.values()]
    const completeAll = entries.filter(item => item.combination.scope === 'all')
    if (completeAll.length) {
      completeAll.sort((a, b) => compareCombinationRecency(b.combination, a.combination))
      return [completeAll[0]!.path]
    }
    entries.sort((a, b) => a.combination.id.localeCompare(b.combination.id))
    return entries.map(item => item.path)
  }

  const explicitServerVersion = options?.serverVersion?.trim()
  const explicitClientVersion = options?.clientVersion?.trim()

  if (explicitServerVersion || explicitClientVersion) {
    let serverPath: string[] | undefined
    let clientPath: string[] | undefined
    if (explicitServerVersion) {
      serverPath = await lookupProductPath('server', explicitServerVersion)
      if (!serverPath) {
        throw new Error(`requested serverVersion ${explicitServerVersion} not found in upstream catalog`)
      }
    } else {
      serverPath =
        (await lookupProductPath('server', targetReleaseVersion)) ??
        (await findLatestProductPathAtOrBelow('server', targetReleaseVersion))
    }
    if (explicitClientVersion) {
      clientPath = await lookupProductPath('client', explicitClientVersion)
      if (!clientPath) {
        throw new Error(`requested clientVersion ${explicitClientVersion} not found in upstream catalog`)
      }
    } else {
      clientPath =
        (await lookupProductPath('client', targetReleaseVersion)) ??
        (await findLatestProductPathAtOrBelow('client', targetReleaseVersion))
    }
    const roots: string[][] = []
    if (serverPath) roots.push(serverPath)
    if (clientPath) roots.push(clientPath)
    return roots
  }

  const exactServerPath = await lookupProductPath('server', targetReleaseVersion)
  const exactClientPath = await lookupProductPath('client', targetReleaseVersion)

  if (exactServerPath && exactClientPath) {
    return [exactServerPath, exactClientPath]
  }

  if (exactServerPath || exactClientPath) {
    const missingRole: 'client' | 'server' = exactServerPath ? 'client' : 'server'
    const companionPath = await findLatestProductPathAtOrBelow(missingRole, targetReleaseVersion)
    if (companionPath) {
      return exactServerPath ? [exactServerPath, companionPath] : [companionPath, exactClientPath!]
    }
    return undefined
  }

  const versionedPaths = await findVersionedNonProductCombinationPaths(targetReleaseVersion)
  if (versionedPaths.length) {
    return [...versionedPaths, ['platform', targetReleaseVersion], ['bootstrap', targetReleaseVersion]]
  }

  return undefined
}

export async function fetchUpstreamCatalogSnapshot(
  upstreamBase: string,
  proxy: string | undefined,
  recordCacheDir: string,
  options?: FetchUpstreamCatalogSnapshotOptions,
): Promise<{ head: CatalogCommitPointer; catalog: ReleaseCatalogSnapshot }> {
  await mkdir(recordCacheDir, { recursive: true })
  const headResp = (await curlGetJson(`${upstreamBase}-/teams-publication-head`, proxy, 60)) as {
    schemaVersion?: number
    storage?: string
    head?: CatalogCommitPointer
  }
  if (headResp?.schemaVersion !== 1 || headResp?.storage !== 'batches-v1' || !headResp?.head) {
    throw new Error('unexpected upstream catalog head response')
  }
  const head = headResp.head
  const commitTar = await withRetry(() => curlGetBytes(head.reference.tarball, proxy, 120), 3, 2000)
  if (commitTar.status !== 200) {
    throw new Error(`failed to download upstream catalog commit tarball (HTTP ${commitTar.status})`)
  }
  const commitSha512 = `sha512-${createHash('sha512').update(commitTar.bytes).digest('base64')}`
  if (commitSha512 !== head.reference.integrity) {
    throw new Error('upstream catalog commit tarball integrity mismatch')
  }
  const commitJsonBytes = await extractTarFile(commitTar.bytes, 'package/payload/catalog.json')
  const commit = checkedCatalogCommit(head, commitJsonBytes)

  const readRecord = catalogArchiveReader(async (id: string, reference: NpmArtifactRef) => {
    const cachedFile = join(recordCacheDir, `${id}.json`)
    if (existsSync(cachedFile)) {
      const cached = await readFile(cachedFile)
      if (createHash('sha256').update(cached).digest('hex') === id) {
        return cached
      }
    }
    const { status, bytes } = await withRetry(() => curlGetBytes(reference.tarball, proxy, 120), 3, 2000)
    if (status !== 200) throw new Error(`upstream catalog record ${id} download failed (HTTP ${status})`)
    const actualSha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    if (actualSha512 !== reference.integrity) throw new Error(`upstream catalog record ${id} sha512 mismatch`)
    const recordBytes = await extractTarFile(bytes, 'package/payload/records.json')
    if (createHash('sha256').update(recordBytes).digest('hex') !== id) {
      throw new Error(`upstream catalog record ${id} sha256 mismatch`)
    }
    const tmp = `${cachedFile}.${process.pid}.tmp`
    await writeFile(tmp, recordBytes)
    await rename(tmp, cachedFile)
    return recordBytes
  })

  const targetReleaseVersion = options?.releaseVersion?.trim()
  if (options?.pruneToReleaseVersion) {
    if (!targetReleaseVersion) {
      throw new Error('releaseVersion is required when pruneToReleaseVersion is enabled')
    }
    const tree = catalogTree(readRecord)
    const prunedRoots = await resolvePrunedReleaseRoots(commit, tree, targetReleaseVersion, {
      clientVersion: options.clientVersion,
      serverVersion: options.serverVersion,
    })
    if (prunedRoots) {
      const catalog = (await readCatalogProjection(
        { ...commit, current: {} },
        head.id,
        readRecord,
        prunedRoots,
      )) as ReleaseCatalogSnapshot
      checkedCatalog(catalog)
      return { head, catalog }
    }
  }

  const requested: string[][] = []
  if (targetReleaseVersion) {
    const tree = catalogTree(readRecord)
    for (const role of ['client', 'server'] as const) {
      const entry = (await tree.get(
        commit.root,
        catalogTreeKey(['$productVersions', role, targetReleaseVersion]),
      )) as { path?: unknown } | undefined
      if (isCatalogFactPath(entry?.path)) {
        requested.push(entry.path)
      }
    }
    requested.push(['platform', targetReleaseVersion], ['bootstrap', targetReleaseVersion])
    const componentIds = new Set<string>()
    for (const path of Object.values(commit.current)) {
      if (path[0] === 'releases' && typeof path[1] === 'string') componentIds.add(path[1])
    }
    for (const componentId of componentIds) {
      requested.push(['releases', componentId, targetReleaseVersion])
    }
  }

  const catalog = (await readCatalogProjection(commit, head.id, readRecord, requested)) as ReleaseCatalogSnapshot
  checkedCatalog(catalog)
  return { head, catalog }
}

export async function syncMirrorRegistry(options: MirrorSyncOptions): Promise<MirrorSyncReport> {
  const startedAt = new Date().toISOString()
  const dryRun = Boolean(options.dryRun)
  const incremental = Boolean(options.incremental || options.snapshot)
  const concurrency = options.concurrency ?? DEFAULT_SYNC_CONCURRENCY
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_SYNC_CONCURRENCY) {
    throw new Error(`mirror sync concurrency must be an integer between 1 and ${MAX_SYNC_CONCURRENCY}`)
  }
  if (incremental && options.skipCatalog) {
    throw new Error('incremental mirror sync requires catalog discovery and cannot be combined with skipCatalog')
  }
  const upstreamBase = normalizeRegistryUrl(options.upstreamRegistry)
  const targetBase = normalizeRegistryUrl(options.targetRegistry)
  if (upstreamBase === targetBase) {
    throw new Error('upstream and target registries must differ')
  }
  if (!dryRun && !options.token) {
    throw new Error('target registry token is required when not running in --dry-run mode')
  }
  const defaultTargetCred = options.token
    ? await resolveRegistryCredential({ token: options.token, authScheme: 'Bearer', label: 'target registry' })
    : undefined

  interface ResolvedMirrorFeed {
    scope: string
    upstreamBase: string
    upstreamCred?: ResolvedRegistryCredential
    includePromotions?: boolean
    versions?: string[]
    pluginsTarget?: ResolvedRegistryCredential
    promotionsTarget?: ResolvedRegistryCredential
  }

  const resolvedFeeds: ResolvedMirrorFeed[] = []
  if (options.feeds?.length) {
    const seenScopes = new Set<string>()
    for (const feedSpec of options.feeds) {
      if (!feedSpec || typeof feedSpec.scope !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(feedSpec.scope)) {
        throw new Error(`invalid mirror sync feed scope: ${String(feedSpec?.scope)}`)
      }
      if (seenScopes.has(feedSpec.scope)) {
        throw new Error(`duplicate mirror sync feed scope: ${feedSpec.scope}`)
      }
      seenScopes.add(feedSpec.scope)
      const feedUpstreamBase = feedSpec.upstreamRegistry ? normalizeRegistryUrl(feedSpec.upstreamRegistry) : upstreamBase
      if (feedUpstreamBase === targetBase) {
        throw new Error(`feed upstream and target registries must differ for scope ${feedSpec.scope}`)
      }
      const upstreamCred = await resolveRegistryCredential({
        token: feedSpec.upstreamToken,
        tokenFile: feedSpec.upstreamTokenFile,
        authScheme: feedSpec.upstreamAuthScheme,
        label: `feed ${feedSpec.scope} upstream`,
      })
      const sharedTargetCred = await resolveRegistryCredential({
        token: feedSpec.targetToken,
        tokenFile: feedSpec.targetTokenFile,
        authScheme: feedSpec.targetAuthScheme,
        label: `feed ${feedSpec.scope} target`,
      })
      const pluginsTargetCred = await resolveRegistryCredential({
        token: feedSpec.targetPluginsToken,
        tokenFile: feedSpec.targetPluginsTokenFile,
        authScheme: feedSpec.targetPluginsAuthScheme,
        label: `feed ${feedSpec.scope} target plugins`,
      })
      const promotionsTargetCred = await resolveRegistryCredential({
        token: feedSpec.targetPromotionsToken,
        tokenFile: feedSpec.targetPromotionsTokenFile,
        authScheme: feedSpec.targetPromotionsAuthScheme,
        label: `feed ${feedSpec.scope} target promotions`,
      })
      resolvedFeeds.push({
        scope: feedSpec.scope,
        upstreamBase: feedUpstreamBase,
        upstreamCred,
        includePromotions: feedSpec.includePromotions,
        versions: feedSpec.versions,
        pluginsTarget: pluginsTargetCred ?? sharedTargetCred ?? defaultTargetCred,
        promotionsTarget: promotionsTargetCred ?? sharedTargetCred ?? defaultTargetCred,
      })
    }
    resolvedFeeds.sort((a, b) => a.scope.localeCompare(b.scope))
  }

  const log = (message: string) => options.onLog?.(message)

  let ownedTempCache: string | undefined
  const cacheDir = options.cacheDir ?? (ownedTempCache = await mkdtemp(join(tmpdir(), 'mirror-sync-cache-')))
  const telemetry = setupTelemetry({ serviceName: 'registry-mirror-sync' })

  try {
    log(`mirror sync starting (mode=${incremental ? 'incremental' : 'full'}, concurrency=${concurrency}, dryRun=${dryRun}, upstream=${upstreamBase}, target=${targetBase})`)

    const tarballCacheDir = join(cacheDir, 'tarballs')
    await mkdir(tarballCacheDir, { recursive: true })
    const recordCacheDir = join(cacheDir, 'catalog-records')

    const step1State = {
      packagesChecked: 0,
      versionsSynced: [] as string[],
      versionsPlanned: [] as string[],
      versionsSkipped: 0,
      failures: [] as Array<{ target: string; error: string }>,
    }

    const localIndex = new Map<string, Map<string, string>>()

    const syncOneVersion = async (
      name: string,
      version: string,
      entry: Record<string, unknown>,
      latestTag: string | undefined,
      verMap: Map<string, string>,
      auth?: {
        upstreamAuthorization?: string
        targetToken?: string
        targetAuthScheme?: RegistryAuthScheme
      },
    ): Promise<'synced' | 'skipped' | 'planned' | 'failed'> => {
      const dist = (entry?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
      const upIntegrity = dist.integrity
      const upTarballUrl = dist.tarball
      if (!upIntegrity || !upTarballUrl) {
        step1State.failures.push({ target: `${name}@${version}`, error: 'missing upstream dist.integrity or dist.tarball' })
        return 'failed'
      }

      step1State.versionsPlanned.push(`${name}@${version}`)
      if (dryRun) {
        verMap.set(version, upIntegrity)
        return 'planned'
      }

      try {
        const filename = upTarballUrl.split('/').pop()!
        const safeDigest = createHash('sha256').update(upIntegrity).digest('hex').slice(0, 16)
        const cachedTgz = join(tarballCacheDir, `${safeDigest}-${filename}`)
        let tarballBytes: Buffer = Buffer.alloc(0)

        if (existsSync(cachedTgz)) {
          const candidate = await readFile(cachedTgz)
          if (checkTarballIntegrity(candidate, dist).ok) {
            tarballBytes = candidate
          }
        }

        if (!tarballBytes.length) {
          const tmpFile = `${cachedTgz}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
          const status = await withRetry(
            () => curlDownload(upTarballUrl, options.proxy, tmpFile, 300, auth?.upstreamAuthorization),
            3,
            2000,
          )
          if (status !== 200) {
            await rm(tmpFile, { force: true })
            throw new Error(`tarball download HTTP ${status}`)
          }
          const downloaded = await readFile(tmpFile)
          verifyTarballIntegrity(downloaded, name, version, dist)
          await rename(tmpFile, cachedTgz)
          tarballBytes = downloaded
        }

        const result = await publishPackageVersion({
          targetRegistry: targetBase,
          token: auth?.targetToken ?? options.token,
          authScheme: auth?.targetAuthScheme ?? 'Bearer',
          githubOidcToken: options.githubOidcToken,
          name,
          version,
          filename,
          tarballBytes,
          packumentVersion: entry,
          distTags: version === latestTag ? ['latest'] : undefined,
          expectedIntegrity: upIntegrity,
        })

        if (result.status === 'already-present') {
          verMap.set(version, upIntegrity)
          step1State.versionsSkipped++
          log(`step1: ~ ${name}@${version} already present (409, integrity verified)`)
          return 'skipped'
        }

        verMap.set(version, upIntegrity)
        step1State.versionsSynced.push(`${name}@${version}`)
        log(`step1: + synced ${name}@${version}`)
        return 'synced'
      } catch (err) {
        const msg = String((err as Error)?.message ?? err)
        step1State.failures.push({ target: `${name}@${version}`, error: msg })
        log(`step1: FAILED ${name}@${version}: ${msg}`)
        return 'failed'
      }
    }

    let prefetchedUpstreamCatalog: { head: CatalogCommitPointer; catalog: ReleaseCatalogSnapshot } | undefined

    if (incremental) {
      log('step1 (incremental): fetching upstream bounded catalog snapshot to determine active artifacts...')
      if (options.snapshot) {
        checkedCatalog(options.snapshot.catalog)
        if (options.snapshot.head.id !== options.snapshot.catalog.revision) throw new Error('mirror snapshot revision mismatch')
        prefetchedUpstreamCatalog = options.snapshot
      } else {
        prefetchedUpstreamCatalog = await fetchUpstreamCatalogSnapshot(upstreamBase, options.proxy, recordCacheDir)
      }
      const upstreamRefs = collectNpmArtifacts({
        releases: prefetchedUpstreamCatalog.catalog.releases,
        platform: prefetchedUpstreamCatalog.catalog.platform,
        bootstrap: prefetchedUpstreamCatalog.catalog.bootstrap,
      })

      const wantedFilter = options.packages?.length ? new Set(options.packages) : undefined
      const wantedByPackage = new Map<string, Map<string, NpmArtifactRef>>()
      for (const ref of upstreamRefs) {
        if (isSkippedUpstreamPackage(ref.name)) continue
        if (wantedFilter && !wantedFilter.has(ref.name)) continue
        let pkgVersions = wantedByPackage.get(ref.name)
        if (!pkgVersions) {
          pkgVersions = new Map<string, NpmArtifactRef>()
          wantedByPackage.set(ref.name, pkgVersions)
        }
        pkgVersions.set(ref.version, ref)
      }

      const targetPackages = [...wantedByPackage.keys()].sort()
      step1State.packagesChecked = targetPackages.length
      log(`step1 (incremental): checking ${targetPackages.length} catalog-referenced packages (${[...wantedByPackage.values()].reduce((sum, map) => sum + map.size, 0)} active versions)`)

      await runBounded(targetPackages, concurrency, async name => {
        let localVersions: Record<string, { dist?: { integrity?: string } }>
        try {
          localVersions = await targetPackumentVersions(targetBase, name, options.token)
        } catch (err) {
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: name, error: `metadata: ${msg}` })
          log(`step1: FAILED ${name}: metadata: ${msg}`)
          return
        }

        const verMap = new Map<string, string>()
        for (const [v, meta] of Object.entries(localVersions)) {
          if (meta?.dist?.integrity) verMap.set(v, String(meta.dist.integrity))
        }
        localIndex.set(name, verMap)

        const wantedVersions = wantedByPackage.get(name)!
        const missing: Array<{ version: string; ref: NpmArtifactRef }> = []
        for (const version of [...wantedVersions.keys()].sort()) {
          const ref = wantedVersions.get(version)!
          if (verMap.has(version)) {
            if (verMap.get(version) !== ref.integrity) {
              step1State.failures.push({ target: `${name}@${version}`, error: 'local integrity differs from upstream' })
              log(`step1: FAILED ${name}@${version}: local integrity differs from upstream`)
            } else {
              step1State.versionsSkipped++
            }
            continue
          }
          missing.push({ version, ref })
        }

        if (!missing.length) return

        if (dryRun) {
          for (const { version, ref } of missing) {
            step1State.versionsPlanned.push(`${name}@${version}`)
            verMap.set(version, ref.integrity)
          }
          return
        }

        let upstreamPack: { versions?: Record<string, Record<string, unknown>>; 'dist-tags'?: Record<string, string> }
        try {
          upstreamPack = (await curlGetJson(`${upstreamBase}${escapedName(name)}`, options.proxy, 90)) as typeof upstreamPack
        } catch (err) {
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: name, error: `metadata: ${msg}` })
          log(`step1: FAILED ${name}: metadata: ${msg}`)
          return
        }

        const latestTag = upstreamPack?.['dist-tags']?.latest
        for (const { version, ref } of missing) {
          const entry = upstreamPack?.versions?.[version]
          const dist = (entry?.dist ?? {}) as { integrity?: string; tarball?: string }
          if (!entry || !dist.integrity || !dist.tarball) {
            step1State.failures.push({ target: `${name}@${version}`, error: 'missing upstream packument version or dist metadata' })
            log(`step1: FAILED ${name}@${version}: missing upstream packument version or dist metadata`)
            continue
          }
          if (dist.integrity !== ref.integrity) {
            step1State.failures.push({ target: `${name}@${version}`, error: 'upstream packument integrity differs from catalog reference' })
            log(`step1: FAILED ${name}@${version}: upstream packument integrity differs from catalog reference`)
            continue
          }
          await syncOneVersion(name, version, entry, latestTag, verMap)
        }
      })
    } else {
      const rawListing = await curlGetJson(`${upstreamBase}-/verdaccio/data/packages`, options.proxy, 180)
      if (!Array.isArray(rawListing)) throw new Error('upstream package listing is not an array')

      let targetPackages = rawListing
        .map(item => String((item as { name?: unknown })?.name ?? ''))
        .filter(name => name && !isSkippedUpstreamPackage(name))
        .sort()

      if (options.packages?.length) {
        const wanted = new Set(options.packages)
        targetPackages = targetPackages.filter(name => wanted.has(name))
      }

      step1State.packagesChecked = targetPackages.length
      log(`step1: discovered ${targetPackages.length} target packages (skipped ${rawListing.length - targetPackages.length} internal/other packages)`)

      await runBounded(targetPackages, concurrency, async name => {
        let upstreamPack: { versions?: Record<string, Record<string, unknown>>; 'dist-tags'?: Record<string, string> }
        let localVersions: Record<string, { dist?: { integrity?: string } }>
        try {
          ;[upstreamPack, localVersions] = await Promise.all([
            curlGetJson(`${upstreamBase}${escapedName(name)}`, options.proxy, 90) as Promise<typeof upstreamPack>,
            targetPackumentVersions(targetBase, name, options.token),
          ])
        } catch (err) {
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: name, error: `metadata: ${msg}` })
          log(`step1: FAILED ${name}: metadata: ${msg}`)
          return
        }

        const verMap = new Map<string, string>()
        for (const [v, meta] of Object.entries(localVersions)) {
          if (meta?.dist?.integrity) verMap.set(v, String(meta.dist.integrity))
        }
        localIndex.set(name, verMap)

        const upVersions = Object.keys(upstreamPack?.versions ?? {}).sort()
        const latestTag = upstreamPack?.['dist-tags']?.latest

        for (const version of upVersions) {
          const entry = upstreamPack.versions![version]!
          const dist = (entry?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
          const upIntegrity = dist.integrity
          const upTarballUrl = dist.tarball
          if (!upIntegrity || !upTarballUrl) {
            step1State.failures.push({ target: `${name}@${version}`, error: 'missing upstream dist.integrity or dist.tarball' })
            continue
          }

          if (verMap.has(version)) {
            if (verMap.get(version) !== upIntegrity) {
              step1State.failures.push({ target: `${name}@${version}`, error: 'local integrity differs from upstream' })
              log(`step1: FAILED ${name}@${version}: local integrity differs from upstream`)
            } else {
              step1State.versionsSkipped++
            }
            continue
          }

          await syncOneVersion(name, version, entry, latestTag, verMap)
        }
      })
    }

    const feedsSynced: MirrorSyncFeedReport[] = []
    for (const feed of resolvedFeeds) {
      const feedVersionsSynced: string[] = []
      let feedPackagesChecked = 0
      let feedVersionsSkipped = 0

      const syncFeedPackage = async (
        pkgName: string,
        targetCred: ResolvedRegistryCredential | undefined,
        optional: boolean,
      ): Promise<void> => {
        let upstreamPack: { versions?: Record<string, Record<string, unknown>>; 'dist-tags'?: Record<string, string> }
        try {
          const { status, bytes } = await withRetry(
            () => curlGetBytes(`${feed.upstreamBase}${escapedName(pkgName)}`, options.proxy, 90, feed.upstreamCred?.authorization),
            3,
            2000,
          )
          if (status === 404 && optional) return
          if (status !== 200) {
            throw new Error(`upstream GET ${feed.upstreamBase}${escapedName(pkgName)} failed with HTTP ${status}`)
          }
          upstreamPack = JSON.parse(bytes.toString('utf8')) as typeof upstreamPack
        } catch (err) {
          step1State.packagesChecked++
          feedPackagesChecked++
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: pkgName, error: `metadata: ${msg}` })
          log(`step1: FAILED feed ${pkgName}: metadata: ${msg}`)
          return
        }

        step1State.packagesChecked++
        feedPackagesChecked++

        let localVersions: Record<string, { dist?: { integrity?: string } }>
        try {
          localVersions = await targetPackumentVersions(
            targetBase,
            pkgName,
            targetCred?.token,
            targetCred?.authScheme ?? 'Bearer',
          )
        } catch (err) {
          const msg = String((err as Error)?.message ?? err)
          step1State.failures.push({ target: pkgName, error: `metadata: ${msg}` })
          log(`step1: FAILED feed ${pkgName}: metadata: ${msg}`)
          return
        }

        const verMap = new Map<string, string>()
        for (const [v, meta] of Object.entries(localVersions)) {
          if (meta?.dist?.integrity) verMap.set(v, String(meta.dist.integrity))
        }
        localIndex.set(pkgName, verMap)

        const allVersions = Object.keys(upstreamPack?.versions ?? {}).sort()
        const selectedVersions = feed.versions?.length
          ? allVersions.filter(v => feed.versions!.includes(v))
          : allVersions
        const latestTag = upstreamPack?.['dist-tags']?.latest

        for (const version of selectedVersions) {
          const entry = upstreamPack.versions![version]!
          const dist = (entry?.dist ?? {}) as { integrity?: string; shasum?: string; tarball?: string }
          const upIntegrity = dist.integrity
          const upTarballUrl = dist.tarball
          if (!upIntegrity || !upTarballUrl) {
            step1State.failures.push({ target: `${pkgName}@${version}`, error: 'missing upstream dist.integrity or dist.tarball' })
            continue
          }

          if (verMap.has(version)) {
            if (verMap.get(version) !== upIntegrity) {
              step1State.failures.push({ target: `${pkgName}@${version}`, error: 'local integrity differs from upstream' })
              log(`step1: FAILED feed ${pkgName}@${version}: local integrity differs from upstream`)
            } else {
              step1State.versionsSkipped++
              feedVersionsSkipped++
            }
            continue
          }

          const outcome = await syncOneVersion(pkgName, version, entry, latestTag, verMap, {
            upstreamAuthorization: feed.upstreamCred?.authorization,
            targetToken: targetCred?.token,
            targetAuthScheme: targetCred?.authScheme,
          })
          if (outcome === 'synced') feedVersionsSynced.push(`${pkgName}@${version}`)
          else if (outcome === 'skipped') feedVersionsSkipped++
        }
      }

      await syncFeedPackage(`@${feed.scope}/plugins`, feed.pluginsTarget, false)
      if (feed.includePromotions !== false) {
        await syncFeedPackage(`@${feed.scope}/promotions`, feed.promotionsTarget, feed.includePromotions !== true)
      }
      feedVersionsSynced.sort()
      feedsSynced.push({
        scope: feed.scope,
        packagesChecked: feedPackagesChecked,
        versionsSyncedCount: feedVersionsSynced.length,
        versionsSkipped: feedVersionsSkipped,
        versionsSynced: feedVersionsSynced,
      })
    }

    step1State.versionsSynced.sort()
    step1State.versionsPlanned.sort()
    step1State.failures.sort((a, b) => a.target.localeCompare(b.target))

    log(`step1 done: synced=${step1State.versionsSynced.length}, planned=${step1State.versionsPlanned.length}, skipped=${step1State.versionsSkipped}, failures=${step1State.failures.length}`)

    const step2: MirrorSyncStep2Report = {
      skipped: Boolean(options.skipCatalog),
      committed: false,
      missingArtifacts: [],
      added: { releases: 0, platform: 0, bootstrap: 0, features: 0, combinations: 0, withdrawn: 0 },
      preservedLocalComponents: [],
    }

    if (!options.skipCatalog) {
      try {
        let upHead: CatalogCommitPointer
        let upCatalog: ReleaseCatalogSnapshot
        if (prefetchedUpstreamCatalog) {
          upHead = prefetchedUpstreamCatalog.head
          upCatalog = prefetchedUpstreamCatalog.catalog
        } else {
          log('step2: fetching upstream bounded catalog snapshot...')
          const fetched = await fetchUpstreamCatalogSnapshot(upstreamBase, options.proxy, recordCacheDir)
          upHead = fetched.head
          upCatalog = fetched.catalog
        }
        step2.upstreamGeneration = upHead.generation
        step2.upstreamCommitId = upHead.id
        log(`step2: upstream catalog generation=${upHead.generation} (${Object.keys(upCatalog.releases).length} components, ${Object.keys(upCatalog.combinations).length} combinations)`)

        const rewritten = rewriteAndRehashCatalog(upCatalog, upstreamBase, targetBase)
        checkedCatalog(rewritten)

        const referenced = collectNpmArtifacts({
          releases: rewritten.releases,
          platform: rewritten.platform,
          bootstrap: rewritten.bootstrap,
        })
        const uniqueRefs = new Map<string, NpmArtifactRef>()
        for (const ref of referenced) {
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
          const msg = `aborting catalog commit: ${step2.missingArtifacts.length} referenced artifact(s) missing or mismatched`
          step2.error = msg
          log(`step2: ABORTED: ${msg}`)
        } else {
          const targetHost = new URL(targetBase).hostname
          const targetConfig: NpmArtifactRegistry = {
            registry: targetBase,
            cache: join(cacheDir, 'npm-cache'),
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
            log('step2: [dry-run] would commit merged catalog via commitNpmReleaseCatalog(..., { mergeUnrelated: true })')
          } else {
            const result = await commitNpmReleaseCatalog(targetConfig, {
              previous,
              catalog: merged,
              mergeUnrelated: true,
            })
            step2.committed = !previous || result.generation !== previous.generation
            step2.localGenerationAfter = result.generation
            step2.localCommitId = result.bounded?.pointer.id ?? result.reference.version
            log(`step2: committed catalog generation ${step2.localGenerationBefore} -> ${result.generation} (${step2.localCommitId})`)
          }
        }
      } catch (err) {
        const msg = String((err as Error)?.message ?? err)
        step2.error = msg
        log(`step2: FAILED: ${msg}`)
      }
    }

    const finishedAt = new Date().toISOString()
    const report: MirrorSyncReport = {
      schemaVersion: 1,
      mode: incremental ? 'incremental' : 'full',
      startedAt,
      finishedAt,
      dryRun,
      upstreamRegistry: upstreamBase,
      targetRegistry: targetBase,
      step1: {
        packagesChecked: step1State.packagesChecked,
        versionsSyncedCount: step1State.versionsSynced.length,
        versionsPlannedCount: step1State.versionsPlanned.length,
        versionsSkipped: step1State.versionsSkipped,
        failuresCount: step1State.failures.length,
        versionsSynced: step1State.versionsSynced,
        ...(dryRun ? { versionsPlanned: step1State.versionsPlanned } : {}),
        failures: step1State.failures,
      },
      step2,
      ...(feedsSynced.length ? { feedsSynced } : {}),
    }

    const logPath =
      options.logFile ??
      (options.logDir
        ? join(options.logDir, `${startedAt.replace(/[:.]/g, '-')}${dryRun ? '-dry-run' : ''}.json`)
        : undefined)
    if (logPath) {
      await mkdir(dirname(logPath), { recursive: true })
      await atomicWrite(logPath, JSON.stringify(report, null, 2) + '\n', 0o644)
      log(`done (log: ${logPath})`)
    } else {
      log('done')
    }

    return report
  } finally {
    await telemetry.shutdown()
    if (ownedTempCache) {
      await rm(ownedTempCache, { recursive: true, force: true })
    }
  }
}
