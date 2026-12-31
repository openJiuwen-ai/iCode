// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const chrysPlatforms = ['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-aarch64', 'windows-x86_64'] as const
export type ChrysPlatform = typeof chrysPlatforms[number]

export interface ChrysReleaseArtifact {
  id: string
  platform: ChrysPlatform
  fileName: string
  sha256: string
  size: number
  url?: string
}

export interface ChrysReleaseNotes {
  releaseId: number
  title: string
  publishedAt: string
  updatedAt: string
  body: string
  url: string
}

export interface ChrysRelease {
  version: string
  publishedAt: string
  artifacts: ChrysReleaseArtifact[]
  notes?: ChrysReleaseNotes
}

export interface ChrysCatalogStatus {
  state: 'idle' | 'syncing' | 'failed'
  lastStartedAt?: string
  lastCompletedAt?: string
  releasesAdded?: number
  error?: string
}

export interface ChrysCatalog {
  releases: ChrysRelease[]
  archiveOrigin?: string
}

export type ChrysCatalogRequest = { action: 'catalog' } | { action: 'status' }
export type ChrysCatalogResponse = ChrysCatalog | { status: ChrysCatalogStatus }

export const isChrysPlatform = (value: unknown): value is ChrysPlatform => typeof value === 'string' && (chrysPlatforms as readonly string[]).includes(value)
export const isVersion = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)

export function availableChrysUpdate(releases: ChrysRelease[], platform: ChrysPlatform, current: string): string | undefined {
  if (!isVersion(current)) return undefined
  const compare = (a: string, b: string) => {
    const left = a.split('.').map(Number), right = b.split('.').map(Number)
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
  }
  return releases.filter(release => isVersion(release.version) && release.artifacts.some(artifact => artifact.platform === platform) && compare(release.version, current) > 0)
    .sort((a, b) => compare(b.version, a.version))[0]?.version
}

const chrysFileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const chrysSha256 = /^[0-9a-f]{64}$/

export function checkedChrysArchiveOrigin(value: unknown): string {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('invalid iCode archive origin')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || !['https:', 'http:'].includes(url.protocol)) throw new Error('invalid iCode archive origin')
  return url.origin
}

export function checkedChrysArtifactUrl(value: unknown, archiveOrigin?: string): URL {
  const origin = archiveOrigin === undefined ? undefined : checkedChrysArchiveOrigin(archiveOrigin)
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('invalid iCode artifact URL')
  const url = new URL(value)
  const permittedHttp = url.protocol === 'http:' && origin !== undefined && url.origin === origin
  if (url.username || url.password || url.hash || url.protocol !== 'https:' && !permittedHttp) throw new Error('invalid iCode artifact URL')
  return url
}

export function checkedChrysCatalog(value: unknown): ChrysCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid iCode catalog response')
  const input = value as Record<string, unknown>
  const hasOrigin = Object.hasOwn(input, 'archiveOrigin')
  const archiveOrigin = hasOrigin ? checkedChrysArchiveOrigin(input.archiveOrigin) : undefined
  return structuredClone({ releases: checkedChrysReleases(input.releases, archiveOrigin), ...(hasOrigin ? { archiveOrigin } : {}) })
}

export function checkedChrysReleases(value: unknown, archiveOrigin?: string): ChrysRelease[] {
  const origin = archiveOrigin === undefined ? undefined : checkedChrysArchiveOrigin(archiveOrigin)
  if (!Array.isArray(value)) throw new Error('invalid iCode catalog response')
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid iCode release')
    const release = raw as Partial<ChrysRelease>
    if (!isVersion(release.version) || typeof release.publishedAt !== 'string' || !Number.isFinite(Date.parse(release.publishedAt)) || !Array.isArray(release.artifacts)) throw new Error('invalid iCode release')
    const seen = new Set<ChrysPlatform>()
    const artifacts = release.artifacts.map(rawArtifact => {
      if (!rawArtifact || typeof rawArtifact !== 'object' || Array.isArray(rawArtifact)) throw new Error('invalid iCode release artifact')
      const artifact = rawArtifact as Partial<ChrysReleaseArtifact>
      if (!isChrysPlatform(artifact.platform) || artifact.id !== `${release.version}:${artifact.platform}` || typeof artifact.fileName !== 'string' || !chrysFileName.test(artifact.fileName)
        || typeof artifact.sha256 !== 'string' || !chrysSha256.test(artifact.sha256) || !Number.isSafeInteger(artifact.size) || artifact.size! < 0 || seen.has(artifact.platform)) throw new Error('invalid iCode release artifact')
      if (artifact.url !== undefined) {
        checkedChrysArtifactUrl(artifact.url, origin)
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
