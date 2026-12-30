// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { assertRealDirectoryChainOrMissing, atomicWrite, ensureRealDirectoryChain, serializeImmutablePath, writeImmutableFile } from '../../../shared/atomic-file/atomic-file.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { bundleFiles, type BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { PreparedBundleRelease } from '../../../shared/installation-contracts/bundle-installation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkPluginReleaseDependencies } from '../../../../engineering/release/contracts/plugin-release-validation.js'
import {
  buildArtifactEnvelope,
  isArtifactEnvelope,
  parseEnvelopeMetadata,
  validateArtifactEnvelope,
  verifyEnvelopeContents,
} from '../../../shared/installation/artifact-envelope.js'

export class BundleArchive {
  constructor(private readonly artifactRoot?: string) {}
  directory(digest: string): string {
    if (!this.artifactRoot || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid native bundle address')
    return resolve(this.artifactRoot, digest)
  }

  async verifyPreparedRelease(revision: PreparedBundleRelease, release: Pick<ReleaseManifest, 'componentId' | 'version' | 'hostApi' | 'dependencies' | 'sha256'>, checkedManifest: (value: FeatureBundleManifest) => BundleManifest): Promise<void> {
    if (revision.sourceSha256 !== release.sha256) throw new Error('prepared plugin source does not match the confirmed release')
    const bytes = await this.readArtifactFile(this.sourceArtifact(release.sha256), 50 * 1024 * 1024)
    let parsed: unknown
    try { parsed = JSON.parse(bytes.toString('utf8')) }
    catch { throw new Error('prepared plugin source checksum mismatch') }

    if (isArtifactEnvelope(parsed)) {
      let envelope: ReturnType<typeof validateArtifactEnvelope>
      let metadata: ReturnType<typeof parseEnvelopeMetadata>
      try {
        envelope = validateArtifactEnvelope(parsed, release.sha256, 50 * 1024 * 1024)
        if (bytes.toString('utf8') !== JSON.stringify(envelope)) throw new Error('non-canonical artifact envelope')
        metadata = parseEnvelopeMetadata(envelope)
      } catch {
        throw new Error('prepared plugin source checksum mismatch')
      }
      const original = metadata.artifact as { manifest: FeatureBundleManifest; files?: Record<string, unknown> }
      const manifest = checkedManifest(original.manifest)
      if (manifest.id !== release.componentId || manifest.version !== release.version || manifest.hostApi !== release.hostApi
        || JSON.stringify(manifest) !== JSON.stringify(revision.manifest)) throw new Error('prepared plugin metadata differs from the confirmed release')
      checkPluginReleaseDependencies(manifest.dependencies, release)
      if (!original.files || typeof original.files !== 'object' || Array.isArray(original.files)) {
        throw new Error('prepared plugin source checksum mismatch')
      }
      let matchedSentinels = 0
      for (const [name, value] of Object.entries(original.files)) {
        if (typeof value !== 'string') throw new Error('prepared plugin source checksum mismatch')
        const part = metadata.partBySentinel.get(value)
        if (part) {
          if (part.kind !== 'file' || part.name !== name) throw new Error('prepared plugin source checksum mismatch')
          matchedSentinels++
        }
      }
      if (matchedSentinels !== metadata.partBySentinel.size) {
        throw new Error('prepared plugin source checksum mismatch')
      }
      const directory = this.directory(revision.digest)
      const dirInfo = await lstat(directory)
      if (!dirInfo.isDirectory()) throw new Error('invalid archived bundle directory')
      const files: Record<string, string> = {}
      const readCache = new Map<string, Buffer>()
      let total = 0
      for (const name of [...new Set(bundleFiles(manifest))].sort()) {
        const fileBytes = await this.readArtifactFile(resolve(directory, name), 20 * 1024 * 1024)
        const expected = original.files[name]
        if (typeof expected !== 'string') throw new Error('prepared plugin archive differs from the confirmed release bytes')
        if (!metadata.partBySentinel.has(expected) && !fileBytes.equals(Buffer.from(expected))) {
          throw new Error('prepared plugin archive differs from the confirmed release bytes')
        }
        if ((total += fileBytes.length) > 50 * 1024 * 1024) throw new Error('oversized bundle artifact')
        readCache.set(name, fileBytes)
        files[name] = fileBytes.toString('base64')
      }
      await verifyEnvelopeContents({
        envelope,
        directory,
        expectedDigest: release.sha256,
        readUtf8File: async name => readCache.get(name) ?? this.readArtifactFile(resolve(directory, name), 20 * 1024 * 1024),
        fileMismatchError: () => new Error('prepared plugin archive differs from the confirmed release bytes'),
        checksumMismatchError: () => new Error('prepared plugin source checksum mismatch'),
      })
      const archivedManifest = await this.readArtifactFile(resolve(directory, 'manifest.json'), 20 * 1024 * 1024)
      if (archivedManifest.toString('utf8') !== JSON.stringify(manifest)) throw new Error('archived bundle manifest is corrupt')
      const expectedDirectory = resolve(this.artifactRoot!, sha256(Buffer.from(JSON.stringify({ manifest, files }))))
      if (expectedDirectory !== directory) throw new Error('prepared plugin archive address changed')
      return
    }

    if (sha256(bytes) !== release.sha256) throw new Error('prepared plugin source checksum mismatch')
    const original = parsed as { manifest: FeatureBundleManifest; files: Record<string, string> }
    const manifest = checkedManifest(original.manifest)
    if (manifest.id !== release.componentId || manifest.version !== release.version || manifest.hostApi !== release.hostApi
      || JSON.stringify(manifest) !== JSON.stringify(revision.manifest)) throw new Error('prepared plugin metadata differs from the confirmed release')
    checkPluginReleaseDependencies(manifest.dependencies, release)
    const directory = this.directory(revision.digest)
    const dirInfo = await lstat(directory)
    if (!dirInfo.isDirectory()) throw new Error('invalid archived bundle directory')
    const files: Record<string, string> = {}
    let total = 0
    for (const name of [...new Set(bundleFiles(manifest))].sort()) {
      const fileBytes = await this.readArtifactFile(resolve(directory, name), 20 * 1024 * 1024)
      if (typeof original.files?.[name] !== 'string' || !fileBytes.equals(Buffer.from(original.files[name]))) {
        throw new Error('prepared plugin archive differs from the confirmed release bytes')
      }
      if ((total += fileBytes.length) > 50 * 1024 * 1024) throw new Error('oversized bundle artifact')
      files[name] = fileBytes.toString('base64')
    }
    const archivedManifest = await this.readArtifactFile(resolve(directory, 'manifest.json'), 20 * 1024 * 1024)
    if (archivedManifest.toString('utf8') !== JSON.stringify(manifest)) throw new Error('archived bundle manifest is corrupt')
    const expectedDirectory = resolve(this.artifactRoot!, sha256(Buffer.from(JSON.stringify({ manifest, files }))))
    if (expectedDirectory !== directory) throw new Error('prepared plugin archive address changed')
  }

  sourceArtifact(sha: string): string {
    if (!this.artifactRoot || typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) throw new Error('invalid prepared plugin source address')
    return resolve(dirname(this.artifactRoot), 'native-release-artifacts', `${sha}.json`)
  }

  async readArtifactFile(file: string, limit: number): Promise<Buffer> {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > limit) throw new Error('invalid or oversized bundle file')
      const bytes = await handle.readFile()
      if (bytes.length !== info.size) throw new Error('bundle file changed while being read')
      return bytes
    } finally { await handle.close() }
  }

  async retainSourceArtifact(bytes: Buffer, digest: string, storedFiles?: ReadonlySet<string>): Promise<void> {
    const built = buildArtifactEnvelope(bytes, { encoding: 'utf8', storedFiles: storedFiles ?? new Set() })
    const file = this.sourceArtifact(digest)
    const stateRoot = dirname(this.artifactRoot!)
    await serializeImmutablePath(file, async () => {
      await assertRealDirectoryChainOrMissing(stateRoot, dirname(file), 'prepared plugin source directory')
      try {
        const existing = await this.readArtifactFile(file, 50 * 1024 * 1024)
        if (!existing.equals(built.envelopeBytes) && !existing.equals(bytes)) {
          throw new Error('prepared plugin source artifact is corrupt')
        }
        return
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      await ensureRealDirectoryChain(stateRoot, dirname(file), 'prepared plugin source directory', 0o700)
      await atomicWrite(file, built.envelopeBytes, 0o600)
    })
  }

  async archive(manifest: BundleManifest, source: string, market = false): Promise<string> {
    if (!this.artifactRoot) return source
    const readRegularFile = async (directory: string, name: string) => {
      const handle = await open(resolve(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > (market ? 256 : 20) * 1024 * 1024) throw new Error('invalid or oversized bundle file')
        const bytes = await handle.readFile()
        if (bytes.length !== info.size) throw new Error('bundle file changed while being archived')
        return bytes
      } finally { await handle.close() }
    }
    const rawFiles = new Map<string, Buffer>()
    let total = 0
    for (const name of [...new Set(bundleFiles(manifest))].sort()) {
      const bytes = await readRegularFile(source, name)
      if ((total += bytes.length) > (market ? 512 : 50) * 1024 * 1024) throw new Error('oversized bundle artifact')
      rawFiles.set(name, bytes)
    }
    return this.archiveFiles(manifest, rawFiles, market, source)
  }

  async archiveFiles(manifest: BundleManifest, rawFiles: ReadonlyMap<string, Buffer>, market = false, source?: string): Promise<string> {
    if (!this.artifactRoot) return source ?? ''
    const readRegularFile = async (directory: string, name: string) => {
      const handle = await open(resolve(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > (market ? 256 : 20) * 1024 * 1024) throw new Error('invalid or oversized bundle file')
        const bytes = await handle.readFile()
        if (bytes.length !== info.size) throw new Error('bundle file changed while being archived')
        return bytes
      } finally { await handle.close() }
    }
    const files: Record<string, string> = {}
    const ordered = new Map<string, Buffer>()
    let total = 0
    for (const name of [...new Set(bundleFiles(manifest))].sort()) {
      const bytes = rawFiles.get(name)
      if (!bytes || bytes.length > (market ? 256 : 20) * 1024 * 1024) throw new Error('invalid or oversized bundle file')
      if ((total += bytes.length) > (market ? 512 : 50) * 1024 * 1024) throw new Error('oversized bundle artifact')
      ordered.set(name, bytes)
      files[name] = bytes.toString('base64')
    }
    const contents = JSON.stringify({ manifest, files })
    const directory = resolve(this.artifactRoot, sha256(Buffer.from(contents)))
    const root = resolve(this.artifactRoot)
    const resolvedSource = source ? resolve(source) : undefined
    if (resolvedSource && resolvedSource.startsWith(root + sep) && resolvedSource !== directory) throw new Error('archived bundle content does not match its address')
    return serializeImmutablePath(directory, async () => {
      await assertRealDirectoryChainOrMissing(root, directory, 'archived bundle directory')
      let committed = false
      try {
        const info = await lstat(resolve(directory, 'manifest.json'))
        if (!info.isFile()) throw new Error('invalid archived bundle manifest')
        committed = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (committed) {
        if ((await readRegularFile(directory, 'manifest.json')).toString('utf8') !== JSON.stringify(manifest)) throw new Error('archived bundle manifest is corrupt')
        if (resolvedSource !== directory) {
          for (const [name, expected] of ordered) {
            if (!(await readRegularFile(directory, name)).equals(expected)) throw new Error('archived bundle file is corrupt')
          }
        }
        return directory
      }
      await ensureRealDirectoryChain(root, directory, 'archived bundle directory', 0o700)
      for (const [name, bytes] of ordered) {
        await writeImmutableFile(resolve(directory, name), bytes, 0o600, { trustedRoot: directory, directoryLabel: 'archived bundle directory' })
      }
      await atomicWrite(resolve(directory, 'manifest.json'), JSON.stringify(manifest), 0o600)
      return directory
    })
  }

}
