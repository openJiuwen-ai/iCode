// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { removeContainedPath } from '../../../framework/shared/atomic-file/permissions.js'

const chrysPlatforms = ['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-aarch64', 'windows-x86_64'] as const
type ChrysPlatform = typeof chrysPlatforms[number]

interface ChrysReleaseArtifact {
  id: string
  platform: ChrysPlatform
  fileName: string
  sha256: string
  size: number
  url?: string
}

interface ChrysReleaseNotes {
  releaseId: number
  title: string
  publishedAt: string
  updatedAt: string
  body: string
  url: string
}

interface ChrysRelease {
  version: string
  publishedAt: string
  artifacts: ChrysReleaseArtifact[]
  notes?: ChrysReleaseNotes
}

interface ChrysCatalogStatus {
  state: 'idle' | 'syncing' | 'failed'
  lastStartedAt?: string
  lastCompletedAt?: string
  releasesAdded?: number
  error?: string
}

const chrysSha256 = /^[0-9a-f]{64}$/
const isChrysPlatform = (value: unknown): value is ChrysPlatform => typeof value === 'string' && (chrysPlatforms as readonly string[]).includes(value)
const isVersion = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)

function checkedChrysReleases(value: unknown): ChrysRelease[] {
  if (!Array.isArray(value)) throw new Error('invalid iCode catalog response')
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid iCode release')
    const release = raw as Partial<ChrysRelease>
    if (!isVersion(release.version) || typeof release.publishedAt !== 'string' || !Number.isFinite(Date.parse(release.publishedAt)) || !Array.isArray(release.artifacts)) throw new Error('invalid iCode release')
    const seen = new Set<ChrysPlatform>()
    const artifacts = release.artifacts.map(rawArtifact => {
      if (!rawArtifact || typeof rawArtifact !== 'object' || Array.isArray(rawArtifact)) throw new Error('invalid iCode release artifact')
      const artifact = rawArtifact as Partial<ChrysReleaseArtifact>
      if (!isChrysPlatform(artifact.platform) || artifact.id !== `${release.version}:${artifact.platform}` || typeof artifact.fileName !== 'string' || !fileName.test(artifact.fileName)
        || typeof artifact.sha256 !== 'string' || !chrysSha256.test(artifact.sha256) || !Number.isSafeInteger(artifact.size) || artifact.size! < 0 || seen.has(artifact.platform)) throw new Error('invalid iCode release artifact')
      if (artifact.url !== undefined) {
        if (typeof artifact.url !== 'string' || !URL.canParse(artifact.url)) throw new Error('invalid iCode artifact URL')
        const url = new URL(artifact.url)
        if (url.username || url.password || url.hash || url.protocol !== 'https:') throw new Error('invalid iCode artifact URL')
      }
      seen.add(artifact.platform)
      return artifact as ChrysReleaseArtifact
    })
    let notes: ChrysReleaseNotes | undefined
    if (release.notes !== undefined) {
      const value = release.notes as Partial<ChrysReleaseNotes>
      if (!value || !Number.isSafeInteger(value.releaseId) || value.releaseId! <= 0 || typeof value.title !== 'string' || value.title.length > 512
        || typeof value.publishedAt !== 'string' || !Number.isFinite(Date.parse(value.publishedAt))
        || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
        || typeof value.body !== 'string' || value.body.length > 1024 * 1024 || typeof value.url !== 'string' || !URL.canParse(value.url)) throw new Error('invalid iCode release notes')
      const url = new URL(value.url)
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.hash) throw new Error('invalid iCode release notes URL')
      notes = value as ChrysReleaseNotes
    }
    return { version: release.version, publishedAt: release.publishedAt, artifacts, ...(notes ? { notes } : {}) }
  })
}

interface GithubAsset { name: string; url: string; size: number }
interface GithubRelease { id: number; name: string; body: string; html_url: string; updated_at: string; tag_name: string; draft: boolean; prerelease: boolean; published_at: string; assets: GithubAsset[] }

export interface ChrysReleaseCatalogOptions {
  root: string
  observe: Context['observe']
  tokenFile: string
  retention: number
  releasesUrl?: string
  fetch?: typeof fetch
}

const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const syncLockGraceMs = 60_000
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
function checkedGithubRelease(value: unknown): GithubRelease | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid GitHub release')
  const release = value as Partial<GithubRelease>
  if (typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') throw new Error('invalid GitHub release')
  if (release.draft || release.prerelease) return undefined
  if (typeof release.tag_name !== 'string' || typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean'
    || !Number.isSafeInteger(release.id) || release.id! <= 0 || release.name !== null && typeof release.name !== 'string' || (release.name?.length ?? 0) > 512
    || release.body !== null && typeof release.body !== 'string' || (release.body?.length ?? 0) > 1024 * 1024 || typeof release.html_url !== 'string' || !URL.canParse(release.html_url)
    || typeof release.updated_at !== 'string' || !Number.isFinite(Date.parse(release.updated_at))
    || typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at)) || !Array.isArray(release.assets)) throw new Error('invalid GitHub release')
  const page = new URL(release.html_url)
  if (page.protocol !== 'https:' || page.hostname !== 'github.com' || page.username || page.password || page.hash) throw new Error('invalid GitHub release page')
  const assets = release.assets.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid GitHub release asset')
    const asset = value as Partial<GithubAsset>
    if (typeof asset.name !== 'string' || !fileName.test(asset.name) || typeof asset.url !== 'string'
      || !URL.canParse(asset.url) || !Number.isSafeInteger(asset.size) || asset.size! < 0) throw new Error('invalid GitHub release asset')
    return asset as GithubAsset
  })
  return { id: release.id!, name: release.name ?? '', body: release.body ?? '', html_url: release.html_url, updated_at: release.updated_at, tag_name: release.tag_name, draft: release.draft, prerelease: release.prerelease, published_at: release.published_at, assets }
}

function releaseNotes(release: GithubRelease): ChrysReleaseNotes {
  return { releaseId: release.id, title: release.name, publishedAt: release.published_at, updatedAt: release.updated_at, body: release.body, url: release.html_url }
}

function checkedCatalog(value: unknown): ChrysRelease {
  const [release] = checkedChrysReleases([value])
  if (!release.artifacts.length) throw new Error('incomplete iCode release catalog')
  return release
}

const versionFromTag = (tag: string) => {
  const version = tag.startsWith('v') ? tag.slice(1) : tag
  if (!isVersion(version)) throw new Error(`invalid iCode release tag: ${tag}`)
  return version
}

function checksums(text: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?([^/\\]+)$/)
    if (!match || !fileName.test(match[2])) throw new Error('invalid SHA256SUMS.txt')
    result.set(match[2], match[1].toLowerCase())
  }
  return result
}

function platformAsset(name: string, version: string): ChrysPlatform | undefined {
  const match = name.match(new RegExp(`^(?:icode|chrys)-(linux|macos|windows)-(aarch64|x86_64)-v${version.replaceAll('.', '\\.')}-(?:offline|pip)\\.(?:tar\\.gz|zip)$`))
  const platform = match && `${match[1]}-${match[2]}`
  return isChrysPlatform(platform) ? platform : undefined
}

export class ChrysReleaseCatalog {
  private readonly request: typeof fetch
  private syncing?: Promise<number>
  private currentStatus: ChrysCatalogStatus = { state: 'idle' }

  constructor(private readonly options: ChrysReleaseCatalogOptions) {
    this.request = options.observe.runSync('chrys.catalog.configure', {}, operation => {
      if (!Number.isSafeInteger(options.retention) || options.retention < 1) {
        operation.event('chrys.catalog.configure.rejected', { reason: 'invalid-retention' })
        throw new Error('iCode release retention must be a positive integer')
      }
      operation.event('chrys.catalog.configured', { retention: options.retention })
      return options.fetch ?? fetch
    })
  }

  status(): ChrysCatalogStatus { return { ...this.currentStatus } }

  async releases(): Promise<ChrysRelease[]> {
    return this.options.observe.run('chrys.catalog.releases', {}, async operation => {
      await mkdir(this.options.root, { recursive: true })
      const entries = await readdir(this.options.root, { withFileTypes: true })
      const archived = await Promise.all(entries.filter(entry => entry.isDirectory() && isVersion(entry.name)).map(async entry => {
        return checkedCatalog(JSON.parse(await readFile(join(this.options.root, entry.name, 'catalog.json'), 'utf8')))
      }))
      const sorted = archived.sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }))
      operation.event('chrys.catalog.releases.read', { count: sorted.length })
      return sorted
    })
  }

  sync(): Promise<number> {
    if (this.syncing) return this.syncing
    const lastStartedAt = new Date().toISOString()
    this.currentStatus = { state: 'syncing', lastStartedAt }
    this.syncing = this.options.observe.run('chrys.catalog.sync', { retention: this.options.retention }, async operation => this.performSync().then(releasesAdded => {
      this.currentStatus = { state: 'idle', lastStartedAt, lastCompletedAt: new Date().toISOString(), releasesAdded }
      operation.event('chrys.catalog.sync.result', { releasesAdded, state: 'idle' })
      return releasesAdded
    }, error => {
      this.currentStatus = { state: 'failed', lastStartedAt, lastCompletedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }
      operation.event('chrys.catalog.sync.rejected', { state: 'failed' })
      throw error
    })).finally(() => { this.syncing = undefined })
    return this.syncing
  }

  private async performSync(): Promise<number> {
    await mkdir(this.options.root, { recursive: true })
    const lock = join(this.options.root, '.sync.lock')
    await this.acquireSyncLock(lock)
    try {
      await this.cleanupParts()
      const token = (await readFile(this.options.tokenFile, 'utf8')).trim()
      if (!token) throw new Error('iCode GitHub token is empty')
      const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'icode-teams-chrys-archive', 'x-github-api-version': '2022-11-28' }
      const response = await this.request(this.options.releasesUrl ?? 'https://api.github.com/repos/openJiuwen-ai/iCode/releases?per_page=100', { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`GitHub releases request failed (${response.status})`)
      const body = await response.json()
      if (!Array.isArray(body)) throw new Error('invalid GitHub releases response')
      const stable = body.map(checkedGithubRelease).filter((release): release is GithubRelease => release !== undefined)
        .map(release => ({ release, version: versionFromTag(release.tag_name) }))
        .sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }))
      if (new Set(stable.map(({ version }) => version)).size !== stable.length) throw new Error('duplicate iCode release version')
      if (!stable.length) {
        const archived = (await readdir(this.options.root, { withFileTypes: true })).filter(entry => entry.isDirectory() && isVersion(entry.name))
        if (archived.length) throw new Error(`GitHub releases response lists no published iCode release; keeping ${archived.length} archived version(s) instead of pruning them`)
      }
      const retained = stable.slice(0, this.options.retention)
      let added = 0
      for (const { release, version } of retained) {
        if (await this.isPublished(version)) await this.refreshNotes(release, version)
        else { await this.archive(release, version, headers); added++ }
      }
      for (const { version } of retained) {
        if (!await this.isPublished(version)) throw new Error(`iCode ${version} was not published`)
        const release = checkedCatalog(JSON.parse(await readFile(join(this.options.root, version, 'catalog.json'), 'utf8')))
        for (const artifact of release.artifacts) await this.artifact(artifact.id)
      }
      await this.prune(new Set(retained.map(({ version }) => version)), new Set(stable.map(({ version }) => version)))
      return added
    } finally {
      await rm(lock, { recursive: true })
    }
  }

  private async acquireSyncLock(lock: string): Promise<void> {
    try {
      await mkdir(lock)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!await this.abandonedSyncLock(lock)) throw error
      await rm(lock, { recursive: true, force: true })
      this.options.observe.event('chrys.catalog.lock.reclaimed', {})
      await mkdir(lock)
    }
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o644, flag: 'wx' })
  }

  private async abandonedSyncLock(lock: string): Promise<boolean> {
    const age = async () => Date.now() - (await stat(lock)).mtimeMs
    let owner: unknown
    try {
      owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      return await age() > syncLockGraceMs
    }
    const { pid } = owner as { pid?: unknown }
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return await age() > syncLockGraceMs
    return !processAlive(pid)
  }

  private async archive(release: GithubRelease, version: string, headers: Record<string, string>): Promise<void> {
    const checksumAsset = release.assets.find(asset => asset.name === 'SHA256SUMS.txt' || asset.name === 'SHA256SUMS')
    if (!checksumAsset) throw new Error(`iCode ${version} has no SHA256SUMS.txt`)
    const checksumResponse = await this.request(checksumAsset.url, { headers: { ...headers, accept: 'application/octet-stream' }, signal: AbortSignal.timeout(30_000) })
    if (!checksumResponse.ok || !checksumResponse.body) throw new Error(`iCode ${version} checksum download failed (${checksumResponse.status})`)
    const checksumText = await this.limitedText(checksumResponse.body, 1024 * 1024)
    const expected = checksums(checksumText)
    const byPlatform = new Map<ChrysPlatform, GithubAsset>()
    for (const asset of release.assets) {
      const platform = platformAsset(asset.name, version)
      if (platform) byPlatform.set(platform, asset)
    }
    const missing = chrysPlatforms.filter(platform => !byPlatform.has(platform))
    if (missing.length) throw new Error(`iCode ${version} is missing platforms: ${missing.join(', ')}`)

    const staging = join(this.options.root, `${version}.part-${randomUUID()}`)
    await mkdir(staging, { recursive: true })
    try {
      const artifacts: ChrysReleaseArtifact[] = []
      for (const platform of chrysPlatforms) {
        const asset = byPlatform.get(platform)!
        const digest = expected.get(asset.name)
        if (!digest) throw new Error(`iCode ${version} checksum is missing ${asset.name}`)
        const target = join(staging, asset.name)
        const downloaded = await this.download(asset, target, headers)
        if (downloaded.sha256 !== digest) throw new Error(`iCode ${version} checksum mismatch: ${asset.name}`)
        artifacts.push({ id: `${version}:${platform}`, platform, fileName: asset.name, sha256: digest, size: downloaded.size })
      }
      const catalog: ChrysRelease = { version, publishedAt: release.published_at, artifacts, notes: releaseNotes(release) }
      await writeFile(join(staging, 'catalog.json'), JSON.stringify(catalog, null, 2), { mode: 0o644 })
      await rename(staging, join(this.options.root, version))
      this.options.observe.event('chrys.catalog.published', { releaseVersion: version, artifacts: artifacts.length })
    } catch (error) {
      await removeContainedPath(this.options.root, staging, { force: true })
      this.options.observe.event('chrys.catalog.staging.removed', { releaseVersion: version })
      throw error
    }
  }

  private async refreshNotes(release: GithubRelease, version: string): Promise<void> {
    const file = join(this.options.root, version, 'catalog.json')
    const current = checkedCatalog(JSON.parse(await readFile(file, 'utf8')))
    const notes = releaseNotes(release)
    if (current.notes && current.notes.releaseId !== notes.releaseId) throw new Error(`iCode ${version} release identity changed`)
    if (JSON.stringify(current.notes) === JSON.stringify(notes)) return
    const staged = join(this.options.root, version, `catalog.part-${randomUUID()}.json`)
    try {
      await writeFile(staged, JSON.stringify({ ...current, notes }, null, 2), { mode: 0o644 })
      await rename(staged, file)
      this.options.observe.event('chrys.catalog.notes.refreshed', { releaseVersion: version, releaseId: notes.releaseId })
    } finally { await rm(staged, { force: true }) }
  }

  private async download(asset: GithubAsset, target: string, headers: Record<string, string>): Promise<{ size: number; sha256: string }> {
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      await rm(target, { force: true })
      try {
        const response = await this.request(asset.url, { headers: { ...headers, accept: 'application/octet-stream' }, signal: AbortSignal.timeout(10 * 60_000) })
        if (!response.ok || !response.body) throw new Error(`iCode artifact download failed (${response.status}): ${asset.name}`)
        const hash = createHash('sha256')
        let size = 0
        const meter = new Transform({ transform(chunk: Buffer, _encoding, done) { size += chunk.length; hash.update(chunk); done(null, chunk) } })
        await pipeline(Readable.from(response.body as AsyncIterable<Uint8Array>), meter, createWriteStream(target, { flags: 'wx', mode: 0o644 }))
        if (size !== asset.size) throw new Error(`iCode artifact size mismatch: ${asset.name}`)
        this.options.observe.event('chrys.catalog.download.completed', { asset: asset.name, attempt: attempt + 1, size })
        return { size, sha256: hash.digest('hex') }
      } catch (error) {
        lastError = error
        this.options.observe.event('chrys.catalog.download.failed', { asset: asset.name, attempt: attempt + 1, retry: attempt < 2 })
      }
    }
    throw lastError
  }

  private async limitedText(body: ReadableStream<Uint8Array>, limit: number): Promise<string> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > limit) throw new Error('SHA256SUMS.txt is too large')
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private async isPublished(version: string): Promise<boolean> {
    try {
      await lstat(join(this.options.root, version))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    checkedCatalog(JSON.parse(await readFile(join(this.options.root, version, 'catalog.json'), 'utf8')))
    return true
  }

  private async cleanupParts(): Promise<void> {
    let removed = 0
    for (const entry of await readdir(this.options.root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d+\.\d+\.\d+\.part-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.name)) {
        await removeContainedPath(this.options.root, join(this.options.root, entry.name), { force: true })
        removed++
      }
    }
    this.options.observe.event('chrys.catalog.parts.cleaned', { removed })
  }

  private async prune(keep: Set<string>, offered: Set<string>): Promise<void> {
    for (const entry of await readdir(this.options.root, { withFileTypes: true })) {
      if (entry.isDirectory() && isVersion(entry.name) && !keep.has(entry.name) && offered.has(entry.name)) await removeContainedPath(this.options.root, join(this.options.root, entry.name))
    }
  }

  async artifact(artifactId: string): Promise<{ path: string; fileName: string; sha256: string; contentType: string }> {
    return this.options.observe.run('chrys.catalog.artifact', {}, async operation => {
      const match = artifactId.match(/^(\d+\.\d+\.\d+):(linux-aarch64|linux-x86_64|macos-aarch64|macos-x86_64|windows-aarch64|windows-x86_64)$/)
      if (!match) throw new Error('invalid iCode artifact id')
      const catalog = checkedCatalog(JSON.parse(await readFile(join(this.options.root, match[1], 'catalog.json'), 'utf8')))
      const artifact = catalog.artifacts.find(value => value.id === artifactId)
      if (!artifact) throw new Error('iCode artifact is not published')
      const path = join(this.options.root, catalog.version, artifact.fileName)
      const [root, actual, link, info] = await Promise.all([realpath(this.options.root), realpath(path), lstat(path), stat(path)])
      if (!actual.startsWith(root + sep) || link.isSymbolicLink() || !info.isFile() || info.size !== artifact.size || basename(actual) !== artifact.fileName) throw new Error('unsafe iCode artifact')
      operation.event('chrys.catalog.artifact.resolved', { artifactId: artifact.id, releaseVersion: catalog.version, platform: artifact.platform })
      return { path: resolve(actual), fileName: artifact.fileName, sha256: artifact.sha256, contentType: artifact.fileName.endsWith('.zip') ? 'application/zip' : 'application/gzip' }
    })
  }
}
