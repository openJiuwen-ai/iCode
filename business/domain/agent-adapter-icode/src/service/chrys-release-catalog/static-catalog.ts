// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedChrysArchiveOrigin, checkedChrysArtifactUrl, checkedChrysReleases, type ChrysCatalogStatus, type ChrysRelease } from '../../shared/chrys.js'

const defaultTimeoutMs = 8_000
const maxCatalogBytes = 16 * 1024 * 1024

export interface StaticCatalogEndpoint {
  catalogUrl: string
  baseUrl: string
  origin: string
}

export function checkedStaticCatalogUrl(value: unknown): StaticCatalogEndpoint {
  if (typeof value !== 'string') throw new Error('ICODE_CHRYS_CATALOG_URL must be a valid http(s) URL')
  const trimmed = value.trim()
  if (!trimmed || !URL.canParse(trimmed)) throw new Error(`ICODE_CHRYS_CATALOG_URL is not a valid URL: ${JSON.stringify(trimmed.slice(0, 120))}`)
  const url = new URL(trimmed)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('ICODE_CHRYS_CATALOG_URL must be an http(s) URL')
  if (url.username || url.password || url.search || url.hash) throw new Error('ICODE_CHRYS_CATALOG_URL must not carry credentials, query or fragment')
  const origin = checkedChrysArchiveOrigin(url.origin)
  if (url.pathname.endsWith('.json')) {
    return { catalogUrl: url.href, baseUrl: new URL('./', url).href, origin }
  }
  const baseUrl = url.pathname.endsWith('/') ? url.href : `${url.origin}${url.pathname}/`
  return { catalogUrl: new URL('catalog.json', baseUrl).href, baseUrl, origin }
}

function resolveStaticArtifactUrl(rawUrl: unknown, baseUrl: string, origin: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('iCode static catalog artifact requires a non-empty url')
  const value = rawUrl.trim()
  if (value.startsWith('//')) throw new Error(`iCode static catalog refused protocol-relative artifact URL: ${value}`)
  let resolved: URL
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    if (!URL.canParse(value)) throw new Error(`invalid iCode static catalog artifact URL: ${value}`)
    resolved = new URL(value)
  } else {
    const [pathPart] = value.split(/[?#]/)
    if (pathPart.split('/').includes('..')) throw new Error(`iCode static catalog refused parent-traversal artifact URL: ${value}`)
    resolved = new URL(value, baseUrl)
  }
  if (resolved.origin !== origin || resolved.username || resolved.password || resolved.hash) {
    throw new Error(`iCode static catalog artifact URL must stay on ${origin}: ${resolved.href}`)
  }
  return checkedChrysArtifactUrl(resolved.href, origin).href
}

const compareVersions = (left: string, right: string) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2]
}

export class StaticChrysReleaseCatalog {
  readonly catalogUrl: string
  readonly baseUrl: string
  readonly origin: string
  private currentStatus: ChrysCatalogStatus = { state: 'idle' }

  constructor(url: string, private readonly request: typeof fetch = fetch, private readonly timeoutMs = defaultTimeoutMs) {
    const endpoint = checkedStaticCatalogUrl(url)
    this.catalogUrl = endpoint.catalogUrl
    this.baseUrl = endpoint.baseUrl
    this.origin = endpoint.origin
  }

  status(): ChrysCatalogStatus {
    return { ...this.currentStatus }
  }

  async releases(): Promise<ChrysRelease[]> {
    const lastStartedAt = new Date().toISOString()
    try {
      let response: Response
      try {
        response = await this.request(this.catalogUrl, {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (error) {
        throw new Error(`iCode static catalog request failed at ${this.catalogUrl}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!response.ok || !response.body) {
        throw new Error(`iCode static catalog request failed (${response.status}) at ${this.catalogUrl}`)
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength
        if (size > maxCatalogBytes) throw new Error(`iCode static catalog response is too large at ${this.catalogUrl}`)
        chunks.push(Buffer.from(chunk))
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        throw new Error(`invalid iCode static catalog JSON at ${this.catalogUrl}`)
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { releases?: unknown }).releases)) {
        throw new Error(`invalid iCode static catalog response at ${this.catalogUrl}: expected an object with a releases array`)
      }
      const rawReleases = (parsed as { releases: unknown[] }).releases.map(raw => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid iCode release')
        const release = raw as Record<string, unknown>
        if (!Array.isArray(release.artifacts)) throw new Error('invalid iCode release')
        const artifacts = release.artifacts.map(rawArtifact => {
          if (!rawArtifact || typeof rawArtifact !== 'object' || Array.isArray(rawArtifact)) throw new Error('invalid iCode release artifact')
          const artifact = rawArtifact as Record<string, unknown>
          return { ...artifact, url: resolveStaticArtifactUrl(artifact.url, this.baseUrl, this.origin) }
        })
        return { ...release, artifacts }
      })
      const checked = checkedChrysReleases(rawReleases, this.origin).sort((left, right) => compareVersions(left.version, right.version))
      this.currentStatus = { state: 'idle', lastStartedAt, lastCompletedAt: new Date().toISOString() }
      return checked
    } catch (error) {
      this.currentStatus = {
        state: 'failed',
        lastStartedAt,
        lastCompletedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      }
      throw error
    }
  }
}
