// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CatalogSelection } from './npm-release-catalog.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ArtifactDelivery, NpmExportFile } from '../contracts/artifact-delivery.js'
import type { NpmArtifactRef } from '../contracts/artifacts.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { NpmArtifactRegistry } from './npm-artifacts.js'
import { isClientPlatformId } from '../contracts/client-platform.js'
import { signedArchiveUrl } from './artifact-archive.js'
import { exportNpmArtifact, exportNpmToolPayload, npmReleaseExportFile } from './npm-artifact-export.js'
import { HttpError, object } from '../../../framework/shared/http/request-contract.js'

export function artifactTransportError(error: unknown): unknown {
  const codes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'])
  let cause = error
  for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
    const code = String((cause as NodeJS.ErrnoException).code ?? '')
    if (codes.has(code) || cause.name === 'TimeoutError') {
      const failure = new HttpError(503, `artifact source temporarily unavailable (${codes.has(code) ? code : 'TimeoutError'})`)
      failure.cause = error
      return failure
    }
    cause = cause.cause
  }
  return error
}

export function createArtifactDelivery(capabilities: {
  options: { artifactArchiveDir?: string }
  archiveOrigin?: string
  archiveSigningKey?: string
  npmRegistry?: NpmArtifactRegistry
  privatePlugins?: Pick<import('./plugin-feed.js').PrivatePluginFeed, 'file'>
  frozenRelease?(digest: string): Promise<ReleaseManifest | undefined>
  pinnedClientCatalog?(): Promise<ReleaseCatalogSnapshot | undefined>
  remoteCatalog(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>
}): ArtifactDelivery {
  const { options, archiveOrigin, archiveSigningKey, npmRegistry, remoteCatalog } = capabilities
  const npmExport = async (proof: NpmExportFile) => {
    if (!npmRegistry || !options.artifactArchiveDir || !archiveOrigin || !archiveSigningKey) throw new HttpError(503, 'npm artifact download is not configured')
    const file = await exportNpmArtifact(npmRegistry, proof, options.artifactArchiveDir)
    return { file, url: signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${proof.sha256}`), digest: proof.sha256 }
  }
  const download = async (digest: string, publicOnly: boolean) => {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid selected artifact digest')
    if (!publicOnly && capabilities.frozenRelease) {
      const release = await capabilities.frozenRelease(digest)
      if (release) {
        if (release.sha256 !== digest) throw new Error('frozen download identity differs')
        if (release.npmArtifact || !capabilities.privatePlugins) return npmExport(npmReleaseExportFile(release))
      }
    }
    if (!publicOnly && capabilities.privatePlugins) {
      const file = await capabilities.privatePlugins.file(digest)
      if (file) return { file, digest, url: signedArchiveUrl(archiveOrigin!, archiveSigningKey!, '/artifacts/sha256/' + digest) }
    }
    const snapshot = publicOnly && capabilities.pinnedClientCatalog
      ? await capabilities.pinnedClientCatalog()
      : await remoteCatalog({ includeCurrent: false, artifactDigests: [digest] })
    if (!snapshot || (!npmRegistry && !capabilities.privatePlugins)) throw new HttpError(503, 'npm artifact download is not configured')
    const isTrustedTeamsFeedPublisher = (release: ReleaseManifest) =>
      release.sourceKind === 'teams'
      && typeof release.publisher === 'string'
      && /^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(release.publisher)
    for (const versions of Object.values(snapshot.releases)) for (const raw of Object.values(versions)) {
      const release = raw as ReleaseManifest
      if (release.sha256 !== digest) continue
      const isPublicTeamsFeed = isTrustedTeamsFeedPublisher(release) && Boolean(release.clientInstall)
      if (publicOnly && ((release.publisher !== 'icode-teams-official' && !isPublicTeamsFeed) || !release.clientInstall && !isClientPlatformId(release.componentId))) continue
      if (!release.npmArtifact) {
        if (isPublicTeamsFeed && capabilities.privatePlugins) {
          const file = await capabilities.privatePlugins.file(digest)
          if (file) {
            if (!archiveOrigin || !archiveSigningKey) throw new HttpError(503, 'npm artifact download is not configured')
            return { file, digest, url: signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${digest}`) }
          }
        }
        throw new HttpError(422, 'release is missing its npm artifact identity')
      }
      return npmExport(npmReleaseExportFile(release))
    }
    for (const raw of Object.values(snapshot.bootstrap)) {
      const bootstrap = object(raw)
      for (const platform of Object.values(object(bootstrap.platforms))) for (const [filename, value] of Object.entries(object(object(platform).files))) {
        const proof = object(value)
        if (proof.sha256 !== digest) continue
        return npmExport({ npmArtifact: proof.npmArtifact as NpmArtifactRef, filename, sha256: digest, size: Number(proof.size) })
      }
    }
    throw new HttpError(404, 'published artifact not found')
  }
  const npmDownload = async (digest: string, publicOnly: boolean) => {
    try { return await download(digest, publicOnly) }
    catch (error) { throw artifactTransportError(error) }
  }
  const fileSha256 = async (file: string) => {
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(file)) digest.update(chunk)
    return digest.digest('hex')
  }
  const archiveArtifact = async (source: string, expectedDigest?: string): Promise<{ file?: string; url: string; digest: string }> => {
    if (!options.artifactArchiveDir || !archiveOrigin || !archiveSigningKey) throw new HttpError(503, 'artifact archive is not configured')
    if (expectedDigest) {
      const existing = join(options.artifactArchiveDir, expectedDigest)
      try {
        if (!(await lstat(existing)).isFile()) throw new Error('artifact archive entry is not a file')
        return { file: existing, url: signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${expectedDigest}`), digest: expectedDigest }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (!(await lstat(source)).isFile()) throw new HttpError(422, 'release artifact is not a regular file')
    await mkdir(options.artifactArchiveDir, { recursive: true })
    const temporary = join(options.artifactArchiveDir, `.upload-${randomUUID()}`)
    let digest = ''
    let target = ''
    try {
      await copyFile(source, temporary, fsConstants.COPYFILE_EXCL)
      await chmod(temporary, 0o644)
      digest = await fileSha256(temporary)
      if (expectedDigest && digest !== expectedDigest) throw new HttpError(422, 'release artifact sha256 mismatch')
      target = join(options.artifactArchiveDir, digest)
      try {
        await link(temporary, target)
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError
      }
    } finally {
      await rm(temporary, { force: true })
    }
    if (!(await lstat(target)).isFile()) throw new Error('artifact archive entry is not a file')
    return { file: target, url: signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${digest}`), digest }
  }
  return {
    signedDownloadsAvailable: Boolean(archiveOrigin && archiveSigningKey),
    toolArchiveConfigured: Boolean(options.artifactArchiveDir),
    signArtifactUrl: digest => signedArchiveUrl(archiveOrigin!, archiveSigningKey!, `/artifacts/sha256/${digest}`),
    npmExport, npmDownload, archiveArtifact,
    async exportTool(proof) {
      if (!npmRegistry || !options.artifactArchiveDir) throw new HttpError(503, 'npm artifact download is not configured')
      return exportNpmToolPayload(npmRegistry, proof, options.artifactArchiveDir)
    },
  }
}
