// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { ExtensionManifest } from '../../shared/extension-contracts/extension-manifest.js'
import { ID, VERSION, HOST_APIS, checkedExtensionManifest, object, safePath } from '../../shared/extension-contracts/validation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { CustomExtensionInstallation, CustomExtensionRuntime, InstalledExtension, ExtensionView } from '../contracts/custom-extension.js'

const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_PACKAGE_BYTES = 5 * 1024 * 1024

interface MiniPackage { manifest: ExtensionManifest, files: Record<string, string> }

async function limitedBody(response: Response, limit: number, label: string): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > limit) throw new Error(`${label} is too large`)
  if (!response.body) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error(`${label} is too large`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function checkedRemoteUrl(value: string, allowLoopbackHttp: boolean): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('invalid extension URL') }
  if (url.username || url.password || url.hash) throw new Error('extension URL must not contain credentials or fragment')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(allowLoopbackHttp && loopback && url.protocol === 'http:')) throw new Error('extension URL must use HTTPS')
  return url
}

function checkedReleaseManifest(value: unknown): ReleaseManifest {
  const input = object(value, 'invalid MiniApp release manifest')
  if (Object.keys(input).some(key => !['componentId', 'version', 'artifact', 'sha256', 'publisher', 'hostApi'].includes(key))) throw new Error('unknown MiniApp release field')
  if (!ID.test(String(input.componentId)) || !VERSION.test(String(input.version)) || typeof input.artifact !== 'string' || !input.artifact || typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(input.sha256) || typeof input.publisher !== 'string' || !input.publisher || !HOST_APIS.has(String(input.hostApi))) throw new Error('invalid MiniApp release manifest')
  return { componentId: String(input.componentId), version: String(input.version), artifact: input.artifact, sha256: input.sha256.toLowerCase(), publisher: input.publisher, hostApi: String(input.hostApi) }
}

export class CustomExtensionManager implements CustomExtensionInstallation {
  private installed = new Map<string, InstalledExtension>()
  private persistence = Promise.resolve()
  private readonly changes = new Map<string, Promise<void>>()

  constructor(private runtime: CustomExtensionRuntime, private options: { allowLoopbackHttp?: boolean; dataFile?: string; reportInvalid(error: unknown): void }) {}

  read(id: string): Readonly<InstalledExtension> | undefined { return this.installed.get(id) }
  entries(): Iterable<readonly [string, Readonly<InstalledExtension>]> { return this.installed.entries() }
  values(): Iterable<Readonly<InstalledExtension>> { return this.installed.values() }
  projectNative(id: string, entry: InstalledExtension): void {
    if (entry.manifest.type !== 'native' || !entry.native || entry.manifest.id !== id) throw new Error('invalid native runtime projection')
    this.installed.set(id, entry)
  }
  dropNative(id: string): void {
    const entry = this.installed.get(id)
    if (entry && !entry.native) throw new Error('only native runtime projections can be removed')
    this.installed.delete(id)
  }

  async restore(): Promise<void> {
    if (!this.options.dataFile) return
    let values: unknown
    try { values = JSON.parse(await readFile(this.options.dataFile, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (!Array.isArray(values)) throw new Error('invalid extension inventory')
    for (const value of values) {
      try {
        const stored = object(value, 'invalid stored extension')
        const manifest = checkedExtensionManifest(stored.manifest)
        if (manifest.type === 'native' || typeof stored.source !== 'string' || typeof stored.enabled !== 'boolean') continue
        if (manifest.type === 'h5') {
          const source = checkedRemoteUrl(stored.source, Boolean(this.options.allowLoopbackHttp))
          const entry = checkedRemoteUrl(String(stored.entry), Boolean(this.options.allowLoopbackHttp))
          if (source.origin !== entry.origin) continue
          this.installed.set(manifest.id, { manifest, source: source.href, entry: entry.href, origin: entry.origin, enabled: stored.enabled, health: stored.enabled ? 'healthy' : 'offline', lifecycle: stored.enabled ? 'active' : 'unloaded' })
          continue
        }
        const files = object(stored.files, 'invalid stored MiniApp files')
        const checkedFiles: Record<string, string> = Object.create(null) as Record<string, string>
        for (const [path, content] of Object.entries(files)) {
          safePath(path, 'stored package path')
          if (typeof content !== 'string' || Buffer.byteLength(content) > 1_048_576) throw new Error('invalid stored MiniApp resource')
          checkedFiles[path] = content
        }
        if (!(manifest.entry! in checkedFiles)) continue
        this.installed.set(manifest.id, {
          manifest, source: stored.source, entry: `/api/extensions/${manifest.id}/content/${manifest.entry}`, origin: 'null', files: checkedFiles,
          enabled: stored.enabled, health: stored.enabled ? 'healthy' : 'offline', lifecycle: stored.enabled ? 'active' : 'unloaded',
        })
      } catch (error) {
        // fallback-reviewed: corrupt-extension
        this.options.reportInvalid(error)
      }
    }
  }

  private async change<T>(id: string, work: () => Promise<T>): Promise<T> {
    const preceding = this.changes.get(id)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    this.changes.set(id, pending)
    await preceding
    try { return await work() } finally {
      if (this.changes.get(id) === pending) this.changes.delete(id)
      release()
    }
  }

  private async commit(candidate: InstalledExtension): Promise<void> {
    const preceding = this.persistence
    let release!: () => void
    this.persistence = new Promise<void>(resolve => { release = resolve })
    await preceding
    try {
      if (this.options.dataFile && candidate.manifest.type !== 'native') {
        const installed = new Map(this.installed)
        installed.set(candidate.manifest.id, candidate)
        const snapshot = JSON.stringify([...installed.values()].filter(item => item.manifest.type !== 'native').map(item => ({
          manifest: item.manifest, source: item.source, entry: item.entry, enabled: item.enabled, ...(item.files ? { files: item.files } : {}),
        })), null, 2)
        const file = this.options.dataFile
        await mkdir(dirname(file), { recursive: true })
        const temporary = `${file}.tmp-${process.pid}`
        await writeFile(temporary, snapshot, { mode: 0o600 })
        await rename(temporary, file)
      }
      this.installed.set(candidate.manifest.id, candidate)
    } finally {
      release()
    }
  }

  async install(input: unknown): Promise<ExtensionView> {
    const request = object(input, 'invalid extension install request')
    if (request.type === 'h5') return this.installH5(request.source)
    if (request.type === 'miniapp') return this.installMiniApp(request)
    throw new Error('unsupported extension type')
  }

  private async fetchManifest(source: unknown): Promise<{ manifest: ExtensionManifest, source: string, entry: string, origin: string }> {
    if (typeof source !== 'string') throw new Error('H5 manifest source is required')
    const sourceUrl = checkedRemoteUrl(source, Boolean(this.options.allowLoopbackHttp))
    const response = await fetch(sourceUrl, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000) })
    if (!response.ok) throw new Error(`H5 manifest fetch failed (${response.status})`)
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Error('H5 manifest must be JSON')
    const text = (await limitedBody(response, MAX_MANIFEST_BYTES, 'H5 manifest')).toString('utf8')
    const manifest = checkedExtensionManifest(JSON.parse(text), 'h5')
    const entry = checkedRemoteUrl(new URL(manifest.entry!, sourceUrl).href, Boolean(this.options.allowLoopbackHttp))
    if (entry.origin !== sourceUrl.origin) throw new Error('H5 entry must use the manifest origin')
    return { manifest, source: sourceUrl.href, entry: entry.href, origin: entry.origin }
  }

  private async installH5(source: unknown, expectedId?: string): Promise<ExtensionView> {
    const candidate = await this.fetchManifest(source)
    if (expectedId && candidate.manifest.id !== expectedId) throw new Error('extension source changed identity')
    await this.change(candidate.manifest.id, () => this.commit({ ...candidate, enabled: true, health: 'healthy', lifecycle: 'active' }))
    return this.runtime.view(candidate.manifest.id)
  }

  private async fetchMiniRelease(source: unknown): Promise<{ sourceUrl: URL, release: ReleaseManifest }> {
    if (typeof source !== 'string') throw new Error('invalid MiniApp source')
    const sourceUrl = checkedRemoteUrl(source, Boolean(this.options.allowLoopbackHttp))
    const response = await fetch(sourceUrl, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000) })
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Error(`MiniApp release fetch failed (${response.status})`)
    const text = (await limitedBody(response, MAX_MANIFEST_BYTES, 'MiniApp release manifest')).toString('utf8')
    return { sourceUrl, release: checkedReleaseManifest(JSON.parse(text)) }
  }

  private async installMiniApp(request: Record<string, unknown>, installedId?: string): Promise<ExtensionView> {
    let source: string
    let expectedId: string | undefined
    let expectedVersion: string | undefined
    let expectedDigest: string
    let bytes: Buffer
    if (request.source !== undefined) {
      const { sourceUrl, release } = await this.fetchMiniRelease(request.source)
      const artifactUrl = checkedRemoteUrl(new URL(release.artifact, sourceUrl).href, Boolean(this.options.allowLoopbackHttp))
      if (artifactUrl.origin !== sourceUrl.origin) throw new Error('MiniApp artifact must use the release origin')
      const artifactResponse = await fetch(artifactUrl, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!artifactResponse.ok || !artifactResponse.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Error(`MiniApp artifact fetch failed (${artifactResponse.status})`)
      bytes = await limitedBody(artifactResponse, MAX_PACKAGE_BYTES, 'MiniApp package')
      source = sourceUrl.href
      expectedId = release.componentId
      expectedVersion = release.version
      expectedDigest = release.sha256
    } else {
      if (!this.options.allowLoopbackHttp || typeof request.artifactPath !== 'string' || !isAbsolute(request.artifactPath) || typeof request.sha256 !== 'string') throw new Error('local MiniApp source is required')
      source = resolve(request.artifactPath)
      bytes = await readFile(source)
      expectedDigest = request.sha256.toLowerCase()
    }
    if (bytes.length > MAX_PACKAGE_BYTES) throw new Error('MiniApp package is too large')
    const digest = sha256(bytes)
    if (digest !== expectedDigest) throw new Error('MiniApp package digest mismatch')
    const pack = object(JSON.parse(bytes.toString('utf8')), 'invalid MiniApp package') as unknown as MiniPackage
    const manifest = checkedExtensionManifest(pack.manifest, 'miniapp')
    if (installedId && manifest.id !== installedId) throw new Error('extension source changed identity')
    if (expectedId && (manifest.id !== expectedId || manifest.version !== expectedVersion)) throw new Error('MiniApp package does not match its release')
    const files = object(pack.files, 'invalid MiniApp files') as Record<string, unknown>
    const checkedFiles: Record<string, string> = Object.create(null) as Record<string, string>
    for (const [path, content] of Object.entries(files)) {
      safePath(path, 'package path')
      if (typeof content !== 'string' || Buffer.byteLength(content) > 1_048_576) throw new Error('invalid MiniApp resource')
      checkedFiles[path] = content
    }
    if (!(manifest.entry! in checkedFiles)) throw new Error('MiniApp entry is missing')
    for (const page of manifest.contributions.pages ?? []) if (page.path && !(page.path in checkedFiles)) throw new Error(`MiniApp page is missing: ${page.path}`)
    await this.change(manifest.id, () => this.commit({
      manifest, source, entry: `/api/extensions/${manifest.id}/content/${manifest.entry}`, origin: 'null',
      enabled: true, health: 'healthy', lifecycle: 'active', files: checkedFiles, artifact: { path: source, sha256: digest },
    }))
    return this.runtime.view(manifest.id)
  }

  async enable(id: string): Promise<ExtensionView> {
    return this.change(id, async () => {
      this.runtime.refresh()
      const current = this.installed.get(id)
      const item = current && { ...current }
      if (!item) throw new Error(`extension ${id} is not installed`)
      if (item.native && !this.runtime.nativeLoaded(id)) {
        if (this.runtime.nativePersistent) await this.runtime.enableNative(id)
        else await this.runtime.applyNative(item.native.manifest, item.native.artifactPath)
      }
      item.enabled = true
      item.health = 'healthy'
      item.lastError = undefined
      item.lifecycle = 'active'
      await this.commit(item)
      return this.runtime.view(id)
    })
  }

  async disable(id: string): Promise<ExtensionView> {
    return this.change(id, async () => {
      this.runtime.refresh()
      const current = this.installed.get(id)
      const item = current && { ...current }
      if (!item) throw new Error(`extension ${id} is not installed`)
      if (item.manifest.type === 'native') await this.runtime.disableNative(id)
      item.enabled = false
      item.health = 'offline'
      item.lifecycle = 'unloaded'
      await this.commit(item)
      return this.runtime.view(id)
    })
  }

  async checkUpdate(id: string): Promise<{ extension: ExtensionView, update: { available: boolean, version?: string } }> {
    const item = this.installed.get(id)
    if (!item) throw new Error(`extension ${id} is not installed`)
    if (item.manifest.type === 'h5') {
      const candidate = await this.fetchManifest(item.source)
      if (candidate.manifest.id !== id) throw new Error('extension source changed identity')
      return { extension: this.runtime.view(id), update: { available: candidate.manifest.version !== item.manifest.version, ...(candidate.manifest.version !== item.manifest.version ? { version: candidate.manifest.version } : {}) } }
    }
    if (item.manifest.type === 'miniapp' && item.source.startsWith('http')) {
      const { release } = await this.fetchMiniRelease(item.source)
      if (release.componentId !== id) throw new Error('extension source changed identity')
      return { extension: this.runtime.view(id), update: { available: release.version !== item.manifest.version, ...(release.version !== item.manifest.version ? { version: release.version } : {}) } }
    }
    return { extension: this.runtime.view(id), update: { available: false } }
  }

  async update(id: string): Promise<ExtensionView> {
    const item = this.installed.get(id)
    if (!item) throw new Error(`extension ${id} is not installed`)
    if (item.manifest.type === 'h5') return this.installH5(item.source, id)
    if (item.manifest.type === 'miniapp' && item.source.startsWith('http')) return this.installMiniApp({ source: item.source }, id)
    throw new Error('native extensions update through signed Release rollout')
  }

  async setLifecycle(id: string, lifecycle: 'shown' | 'hidden'): Promise<ExtensionView> {
    return this.change(id, async () => {
      const current = this.installed.get(id)
      const item = current && { ...current }
      if (!item || !item.enabled) throw new Error(`extension ${id} is not enabled`)
      item.lifecycle = lifecycle
      await this.commit(item)
      return this.runtime.view(id)
    })
  }
}
