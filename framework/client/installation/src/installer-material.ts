// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { atomicWrite, ensureRealDirectoryChain, writeImmutableFile } from '../../../shared/atomic-file/atomic-file.js'
import {
  ARTIFACT_ENVELOPE_FILE,
  ARTIFACT_OMITTED_FILE,
  buildArtifactEnvelope,
  parseEnvelopeMetadata,
  readEnvelopeFileChecked,
  validateArtifactEnvelope,
  verifyEnvelopeContents,
  type ArtifactEnvelopePartFile,
} from '../../../shared/installation/artifact-envelope.js'

export class PinnedInstallerIntegrityError extends Error {}
export function darwinRunnerBundle(arch: string = process.arch) {
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`unsupported macOS architecture: ${arch}`)
  return `deploy/darwin-${arch}/ProcessRunner.app` as const
}
export const darwinRunnerBinary = (arch: string = process.arch) => `${darwinRunnerBundle(arch)}/Contents/MacOS/process-runner` as const
export function linuxRunnerBinary(arch: string = process.arch): 'deploy/linux-x64/process-runner' | 'deploy/linux-arm64/process-runner' {
  if (arch === 'x64') return 'deploy/linux-x64/process-runner'
  if (arch === 'arm64') return 'deploy/linux-arm64/process-runner'
  throw new Error(`unsupported Linux architecture: ${arch}`)
}
export const installerNativeExecutable = (name: string) =>
  name === 'deploy/linux-x64/process-runner' || name === 'deploy/linux-arm64/process-runner'
  || name === darwinRunnerBinary('x64') || name === darwinRunnerBinary('arm64')
const platformRunnerPrefix = /^deploy\/(linux|win32|darwin)-(x64|arm64)\//
export function shouldMaterializeInstallerFile(name: string, platform: NodeJS.Platform = process.platform, arch?: string): boolean {
  const match = platformRunnerPrefix.exec(name)
  if (!match) return true
  if (match[1] !== platform) return false
  const targetArch = arch ?? (platform === process.platform ? process.arch : undefined)
  return targetArch === undefined ? true : match[2] === targetArch
}
export const isCurrentPlatformInstallerFile = shouldMaterializeInstallerFile
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const artifactLimit = 100 * 1024 * 1024
const reservedInstallerFiles = new Set(['node', 'node.exe', 'artifact.json', ARTIFACT_ENVELOPE_FILE, ARTIFACT_OMITTED_FILE, 'executor.json'])
export const executorDirectory = (root: string, reference: { sha256: string; nodeSha256: string }) => join(root, 'installation', 'executors', `${reference.sha256}-${reference.nodeSha256}`)

function validateInstallerPath(name: string) {
  if (name.length > 240 || name.includes('\\') || posix.isAbsolute(name) || posix.normalize(name) !== name
    || name.split('/').some(part => !part || part === '.' || part === '..') || reservedInstallerFiles.has(name)) {
    throw new Error('invalid installer program path or encoding')
  }
}

export function installerProgramFiles(bytes: Buffer) {
  const artifact = JSON.parse(bytes.toString()) as { componentId: string; files: Record<string, string> }
  if (artifact.componentId !== 'client-installer' || !artifact.files || Array.isArray(artifact.files)
    || typeof artifact.files !== 'object' || !Object.hasOwn(artifact.files, 'deploy/client-update.js') || Object.keys(artifact.files).length > 1000) throw new Error('invalid installer program envelope')
  const files = new Map<string, Buffer>()
  for (const [name, encoded] of Object.entries(artifact.files)) {
    validateInstallerPath(name)
    if (typeof encoded !== 'string') throw new Error('invalid installer program path or encoding')
    const content = Buffer.from(encoded, 'base64')
    if (content.toString('base64') !== encoded) throw new Error('invalid installer program encoding')
    files.set(name, content)
  }
  return files
}

export async function stageInstallerMaterial(
  directory: string,
  bytes: Buffer,
  options: { signal?: AbortSignal; platform?: NodeJS.Platform; arch?: string } = {},
) {
  const files = installerProgramFiles(bytes)
  const storedFiles = new Set<string>()
  const omittedFiles = new Set<string>()
  for (const name of files.keys()) {
    if (isCurrentPlatformInstallerFile(name, options.platform, options.arch)) storedFiles.add(name)
    else omittedFiles.add(name)
  }
  const built = buildArtifactEnvelope(bytes, { encoding: 'base64', storedFiles, omittedFiles })
  await ensureRealDirectoryChain(directory, directory, 'pinned installer directory', 0o700)
  for (const [name, content] of files) {
    if (!storedFiles.has(name)) continue
    options.signal?.throwIfAborted()
    await writeImmutableFile(
      join(directory, name),
      content,
      name.endsWith('.sh') || installerNativeExecutable(name) ? 0o700 : 0o600,
      { trustedRoot: directory, directoryLabel: 'pinned installer subdirectory' },
    )
  }
  if (built.omittedGzipBytes) {
    await writeImmutableFile(
      join(directory, ARTIFACT_OMITTED_FILE),
      built.omittedGzipBytes,
      0o600,
      { trustedRoot: directory, directoryLabel: 'pinned installer directory' },
    )
  }
  await atomicWrite(join(directory, ARTIFACT_ENVELOPE_FILE), built.envelopeBytes, 0o600)
}

async function hasEnvelopeFile(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, ARTIFACT_ENVELOPE_FILE))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function verifyPinnedEnvelopeArtifact(directory: string, expectedSha256: string) {
  const envelopePath = join(directory, ARTIFACT_ENVELOPE_FILE)
  const { bytes, before, handle } = await readEnvelopeFileChecked(envelopePath)
  try {
    let envelope: ReturnType<typeof validateArtifactEnvelope>
    let metadata: ReturnType<typeof parseEnvelopeMetadata>
    try {
      envelope = validateArtifactEnvelope(JSON.parse(bytes.toString('utf8')), expectedSha256, artifactLimit)
      if (bytes.toString('utf8') !== JSON.stringify(envelope)) throw new Error('non-canonical artifact envelope')
      metadata = parseEnvelopeMetadata(envelope)
    } catch {
      throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
    }
    const artifact = metadata.artifact as { componentId?: unknown; version?: unknown; files?: unknown }
    if (artifact.componentId !== 'client-installer' || typeof artifact.version !== 'string'
      || !artifact.files || Array.isArray(artifact.files) || typeof artifact.files !== 'object'
      || !Object.hasOwn(artifact.files, 'deploy/client-update.js') || Object.keys(artifact.files).length > 1000) {
      throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
    }
    const storedParts = new Map<string, ArtifactEnvelopePartFile>()
    let matchedSentinels = 0
    for (const [name, encoded] of Object.entries(artifact.files as Record<string, unknown>)) {
      validateInstallerPath(name)
      if (typeof encoded !== 'string') throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
      const part = metadata.partBySentinel.get(encoded)
      if (part) {
        if (part.name !== name) throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
        matchedSentinels++
        if (part.kind === 'file') storedParts.set(name, part)
      } else {
        const content = Buffer.from(encoded, 'base64')
        if (content.toString('base64') !== encoded) throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
        if (!content.equals(await readFile(join(directory, name)))) throw new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`)
      }
    }
    if (matchedSentinels !== metadata.partBySentinel.size) {
      throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
    }
    await verifyEnvelopeContents({
      envelope,
      directory,
      expectedDigest: expectedSha256,
      omittedPath: envelope.omittedSize !== undefined ? join(directory, ARTIFACT_OMITTED_FILE) : undefined,
      fileMismatchError: name => new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`),
      checksumMismatchError: () => new PinnedInstallerIntegrityError('pinned installer artifact changed'),
    })
    const after = await handle.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
    }
    return { size: envelope.size, version: artifact.version, storedParts }
  } finally {
    await handle.close()
  }
}

async function pinnedLegacyArtifact(root: string, reference: { sha256: string; nodeSha256: string }) {
  const directory = executorDirectory(root, reference)
  const bytes = await readFile(join(directory, 'artifact.json'))
  if (digest(bytes) !== reference.sha256) throw new PinnedInstallerIntegrityError('pinned installer artifact changed')
  const parsed = JSON.parse(bytes.toString('utf8')) as { version?: unknown }
  return { directory, bytes, size: bytes.length, version: typeof parsed.version === 'string' ? parsed.version : undefined }
}

export async function verifyPinnedInstallerFile(root: string, reference: { sha256: string; nodeSha256: string }, name: string) {
  if (!/^[a-f0-9]{64}$/.test(reference.sha256) || !/^[a-f0-9]{64}$/.test(reference.nodeSha256)) throw new Error('invalid pinned installer reference')
  const directory = executorDirectory(root, reference)
  if (await hasEnvelopeFile(directory)) {
    const verified = await verifyPinnedEnvelopeArtifact(directory, reference.sha256)
    if (!verified.storedParts.has(name)) {
      if (!shouldMaterializeInstallerFile(name)) {
        throw new PinnedInstallerIntegrityError(`pinned installer file is not materialized on ${process.platform}: ${name}`)
      }
      throw new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`)
    }
    return join(directory, name)
  }
  const { bytes } = await pinnedLegacyArtifact(root, reference)
  const content = installerProgramFiles(bytes).get(name)
  const file = join(directory, name)
  if (!content) throw new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`)
  let actual: Buffer
  try { actual = await readFile(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !shouldMaterializeInstallerFile(name)) {
      throw new PinnedInstallerIntegrityError(`pinned installer file is not materialized on ${process.platform}: ${name}`)
    }
    throw error
  }
  if (!content.equals(actual)) throw new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`)
  return file
}

export async function verifyPinnedInstaller(root: string, reference: { sha256: string; nodeSha256: string }) {
  if (!/^[a-f0-9]{64}$/.test(reference.sha256) || !/^[a-f0-9]{64}$/.test(reference.nodeSha256)) throw new Error('invalid pinned installer reference')
  const directory = executorDirectory(root, reference)
  let size: number
  let version: string | undefined
  if (await hasEnvelopeFile(directory)) {
    const verified = await verifyPinnedEnvelopeArtifact(directory, reference.sha256)
    size = verified.size
    version = verified.version
  } else {
    const legacy = await pinnedLegacyArtifact(root, reference)
    for (const [name, content] of installerProgramFiles(legacy.bytes)) {
      if (!shouldMaterializeInstallerFile(name)) continue
      if (!content.equals(await readFile(join(directory, name)))) throw new PinnedInstallerIntegrityError(`pinned installer file changed: ${name}`)
    }
    size = legacy.size
    version = legacy.version
  }
  const node = join(directory, process.platform === 'win32' ? 'node.exe' : 'node')
  if (digest(await readFile(node)) !== reference.nodeSha256) throw new PinnedInstallerIntegrityError('pinned installer runtime changed')
  return { directory, node, entry: join(directory, 'deploy/client-update.js'), size, version }
}
