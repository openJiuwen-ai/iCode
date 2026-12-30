// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { basename } from 'node:path'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { clientInstallSupportsPlatform } from '../../../../engineering/release/contracts/client-install.js'
import { checkPluginReleaseMetadata } from '../../../../engineering/release/contracts/plugin-release-validation.js'
import { bundleFiles, type BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { PreparedBundleRelease } from '../../../shared/installation-contracts/bundle-installation.js'
import { BundleArchive } from './bundle-archive.js'
import { RejectedBundleRelease } from './rejected-bundle-release.js'

export class BundleReleasePreparation {
  constructor(private readonly artifactRoot: string, private readonly archive: BundleArchive,
    private readonly checkedManifest: (value: FeatureBundleManifest) => BundleManifest) {}

  checkedSource(release: ReleaseManifest, artifactBytes?: Buffer): { url: URL; supplied?: Buffer } {
    if (!release || typeof release.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(release.componentId) || typeof release.version !== 'string' || !/^[\w.+-]+$/.test(release.version) || release.version === '..'
      || typeof release.artifact !== 'string' || typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(release.sha256)) throw new RejectedBundleRelease('invalid bundle release')
    let url: URL
    try { url = checkedArtifactDownloadUrl(release.artifact) } catch { throw new RejectedBundleRelease('invalid artifact URL') }
    return { url, supplied: artifactBytes === undefined ? undefined : Buffer.from(artifactBytes) }
  }

  async prepare(release: ReleaseManifest, url: URL, supplied: Buffer | undefined, signal: AbortSignal | undefined,
    event: (phase: string) => void): Promise<PreparedBundleRelease> {
    event('downloading')
    const download = async () => {
      const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000) })
      if (!response.ok) {
        const ErrorType = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status) ? RejectedBundleRelease : Error
        throw new ErrorType(`artifact download failed: ${response.status}`)
      }
      const chunks: Buffer[] = []
      let size = 0
      if (!response.body) throw new RejectedBundleRelease('empty bundle artifact')
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 50 * 1024 * 1024) throw new RejectedBundleRelease('oversized bundle artifact')
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    }
    const bytes = supplied === undefined ? await download() : supplied
    if (!bytes.length || bytes.length > 50 * 1024 * 1024) throw new RejectedBundleRelease('empty or oversized bundle artifact')
    event('downloaded')
    if (sha256(bytes) !== release.sha256.toLowerCase()) throw new RejectedBundleRelease('artifact sha256 mismatch')
    event('verified')
    if (release.tools?.length) throw new RejectedBundleRelease('declared tools are not supported by the client host')
    let artifact: { manifest: FeatureBundleManifest; files: Record<string, string> }
    try {
      artifact = JSON.parse(bytes.toString('utf8'))
      const manifest = this.checkedManifest(artifact.manifest)
      checkPluginReleaseMetadata(manifest, release)
      const platform = `${process.platform}-${process.arch}`
      if (manifest.runtimePlatform !== undefined && manifest.runtimePlatform !== platform) throw new Error(`plugin ${manifest.id} requires ${manifest.runtimePlatform}`)
      for (const policy of [release.clientInstall, manifest.clientInstall]) {
        if (policy !== undefined && !clientInstallSupportsPlatform(policy, platform)) throw new Error(`plugin ${manifest.id} does not support ${platform}`)
      }
      if (manifest.id !== release.componentId || manifest.version !== release.version || manifest.hostApi !== release.hostApi || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('bundle identity or files mismatch')
      for (const [name, contents] of Object.entries(artifact.files)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.includes('..') || name === 'manifest.json' || typeof contents !== 'string') throw new Error('invalid bundle file')
      }
      if (bundleFiles(manifest).some(name => !Object.hasOwn(artifact.files, name))) throw new Error('bundle is missing a declared file')
    } catch (error) { throw new RejectedBundleRelease(error instanceof Error ? error.message : String(error)) }
    let directory: string
    const checked = this.checkedManifest(artifact.manifest)
    const rawFiles = new Map<string, Buffer>()
    for (const name of bundleFiles(checked)) {
      rawFiles.set(name, Buffer.from(artifact.files[name]!, 'utf8'))
    }
    try { directory = await this.archive.archiveFiles(checked, rawFiles) } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error
      throw new RejectedBundleRelease(error instanceof Error ? error.message : String(error))
    }
    signal?.throwIfAborted()
    await this.archive.retainSourceArtifact(bytes, release.sha256.toLowerCase(), new Set(bundleFiles(checked)))
    event('staged')
    return { manifest: checked, digest: basename(directory), sourceSha256: release.sha256.toLowerCase() }
  }
}
