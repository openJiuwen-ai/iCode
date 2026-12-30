// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'
import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve, sep, toNamespacedPath } from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertRealDirectoryChainOrMissing, atomicRemoveIfPresent, atomicWrite, ensureRealDirectoryChain, serializeImmutablePath, writeImmutableFile } from '../../../shared/atomic-file/atomic-file.js'
import { storedArtifactJson } from './stored-artifact-json.js'
import { storedBase64Chunks } from './stored-base64.js'
import { checkedClientPlatformArtifactPaths, clientPlatformIds, isClientPlatformId, type ClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { checkPlatformUiApiMetadata, checkReleaseUiMetadata, uiApiHostIdsFor } from '../../../../engineering/release/contracts/ui-api.js'
import { checkPlatformClientHostContractMetadata, checkReleaseClientHostContracts, type ClientHostContractVersion, type WindowsEnvHelperProtocol } from '../../../../engineering/release/contracts/client-host-contracts.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { installerNativeExecutable, shouldMaterializeInstallerFile } from './installer-material.js'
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

export interface PlatformComponentReference {
  componentId: ClientPlatformId
  version: string
  sha256: string
}
export interface PlatformComponentInventory {
  schema: 1
  components: PlatformComponentReference[]
}

export class PlatformComponentUnavailableError extends Error {}

export class InvalidPlatformInventoryError extends Error {
  constructor(cause: unknown) { super(cause instanceof Error ? cause.message : String(cause), { cause }) }
}

function checkedReference(value: unknown): PlatformComponentReference {
  const item = value as Partial<PlatformComponentReference> | null
  if (!item || typeof item.componentId !== 'string' || !isClientPlatformId(item.componentId)
    || typeof item.version !== 'string' || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) {
    throw new Error('invalid platform component reference')
  }
  compareReleaseVersions(item.version, item.version)
  return { componentId: item.componentId, version: item.version, sha256: item.sha256 }
}

function checkedInventory(value: unknown): PlatformComponentInventory {
  const inventory = value as Partial<PlatformComponentInventory> | null
  if (!inventory || inventory.schema !== 1 || !Array.isArray(inventory.components)) throw new Error('invalid platform component inventory')
  const components = inventory.components.map(checkedReference)
  if (components.length !== clientPlatformIds.length || clientPlatformIds.some(id => components.filter(item => item.componentId === id).length !== 1)) {
    throw new Error('platform component inventory is incomplete or duplicated')
  }
  return { schema: 1, components }
}

export function checkedPlatformDependencies(value: unknown, componentId: string) {
  return checkedCatalogDependencyDeclarations(value, componentId).sort((a, b) => a.componentId.localeCompare(b.componentId))
}

const artifactLimit = 100 * 1024 * 1024
const encodedChunkSize = 256 * 1024
const decodedChunkSize = encodedChunkSize / 4 * 3

function checkedEncoding(encoded: string) {
  if (!encoded.length || encoded.length % 4 !== 0) throw new Error('invalid platform component encoding')
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  const payloadLength = encoded.length - padding
  for (let offset = 0; offset < payloadLength; offset += encodedChunkSize) {
    if (/[^A-Za-z0-9+/]/.test(encoded.slice(offset, Math.min(offset + encodedChunkSize, payloadLength)))) throw new Error('invalid platform component encoding')
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  if (padding && alphabet.indexOf(encoded[encoded.length - padding - 1]) % (padding === 2 ? 16 : 4) !== 0) throw new Error('invalid platform component encoding')
}

function* decodedChunks(encoded: string) {
  const contents = Buffer.allocUnsafe(decodedChunkSize)
  for (let offset = 0; offset < encoded.length; offset += encodedChunkSize) {
    const length = contents.write(encoded.slice(offset, offset + encodedChunkSize), 'base64')
    yield contents.subarray(0, length)
  }
}

function parseArtifact(componentId: ClientPlatformId, digest: string, json: string, version?: string) {
  const artifact = JSON.parse(json) as { componentId?: string; version?: string; dependencies?: unknown; supportedUiApis?: string[]; clientHostContractVersion?: ClientHostContractVersion; windowsEnvHelperProtocol?: WindowsEnvHelperProtocol; requiresWindowsEnvHelperProtocol?: WindowsEnvHelperProtocol; files?: Record<string, unknown> }
  if (!artifact || artifact.componentId !== componentId || (version !== undefined && artifact.version !== version)
    || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('platform component artifact identity mismatch')
  const reference = checkedReference({ componentId, version: artifact.version, sha256: digest })
  checkReleaseUiMetadata({ componentId, hostApi: 'component-v1', supportedUiApis: artifact.supportedUiApis })
  checkReleaseClientHostContracts({
    componentId,
    hostApi: 'component-v1',
    clientHostContractVersion: artifact.clientHostContractVersion,
    windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol,
    requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol,
  })
  checkedClientPlatformArtifactPaths(componentId, artifact.files)
  const files = new Map<string, string>()
  for (const [name, encoded] of Object.entries(artifact.files)) {
    if (typeof encoded !== 'string') throw new Error('invalid platform component encoding')
    checkedEncoding(encoded)
    files.set(name, encoded)
  }
  return {
    reference,
    files,
    dependencies: checkedPlatformDependencies(artifact.dependencies, componentId),
    supportedUiApis: artifact.supportedUiApis,
    clientHostContractVersion: artifact.clientHostContractVersion,
    windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol,
    requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol,
  }
}

async function verifyStoredChecksum(handle: import('node:fs/promises').FileHandle, size: number, digest: string) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(encodedChunkSize)
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
    if (!bytesRead) throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  if ((await handle.read(buffer, 0, 1, size)).bytesRead || hash.digest('hex') !== digest) throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
}

async function readStoredArtifact(handle: import('node:fs/promises').FileHandle, size: number, componentId: ClientPlatformId, digest: string, version?: string) {
  const hash = createHash('sha256')
  let json: Awaited<ReturnType<typeof storedArtifactJson>>
  try {
    json = await storedArtifactJson(handle, size, chunk => { hash.update(chunk) })
  } catch (error) {
    await verifyStoredChecksum(handle, size, digest)
    throw error
  }
  const trailing = Buffer.allocUnsafe(1)
  if ((await handle.read(trailing, 0, 1, size)).bytesRead || hash.digest('hex') !== digest) {
    throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
  }
  const artifact = json.value
  const artifactVersion = await json.text(artifact?.version)
  if (!artifact || await json.text(artifact.componentId) !== componentId || (version !== undefined && artifactVersion !== version)
    || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('platform component artifact identity mismatch')
  const reference = checkedReference({ componentId, version: artifactVersion, sha256: digest })
  const supportedUiApis = await json.hydrate(artifact.supportedUiApis) as string[] | undefined
  const clientHostContractVersion = await json.hydrate(artifact.clientHostContractVersion) as ClientHostContractVersion | undefined
  const windowsEnvHelperProtocol = await json.hydrate(artifact.windowsEnvHelperProtocol) as WindowsEnvHelperProtocol | undefined
  const requiresWindowsEnvHelperProtocol = await json.hydrate(artifact.requiresWindowsEnvHelperProtocol) as WindowsEnvHelperProtocol | undefined
  checkReleaseUiMetadata({ componentId, hostApi: 'component-v1', supportedUiApis })
  checkReleaseClientHostContracts({ componentId, hostApi: 'component-v1', clientHostContractVersion, windowsEnvHelperProtocol, requiresWindowsEnvHelperProtocol })
  checkedClientPlatformArtifactPaths(componentId, artifact.files)
  const files = new Map<string, { start: number; end: number }>()
  for (const [name, encoded] of Object.entries(artifact.files)) {
    const range = json.range(encoded)
    if (!range) throw new Error('invalid platform component encoding')
    files.set(name, range)
  }
  return { reference, files, dependencies: checkedPlatformDependencies(await json.hydrate(artifact.dependencies), componentId), supportedUiApis, clientHostContractVersion, windowsEnvHelperProtocol, requiresWindowsEnvHelperProtocol }
}


const componentDirectory = (dataDir: string, reference: PlatformComponentReference) => join(dataDir, 'platform-artifacts', reference.componentId, reference.sha256)

export async function readPlatformInventory(dataDir: string): Promise<PlatformComponentInventory> {
  const contents = await readFile(join(dataDir, 'platform-components.json'), 'utf8')
  try { return checkedInventory(JSON.parse(contents)) }
  catch (error) { throw new InvalidPlatformInventoryError(error) }
}

export async function verifyPlatformComponent(dataDir: string, input: PlatformComponentReference, requiredFile?: string) {
  const reference = checkedReference(input)
  return verifyStoredComponent(dataDir, reference.componentId, reference.sha256, reference.version, requiredFile)
}

async function verifyEnvelopeStoredComponent(
  directory: string,
  componentId: ClientPlatformId,
  digest: string,
  version?: string,
  requiredFile?: string,
) {
  const envelopePath = join(directory, ARTIFACT_ENVELOPE_FILE)
  const { bytes, before, handle } = await readEnvelopeFileChecked(envelopePath)
  try {
    let envelope: ReturnType<typeof validateArtifactEnvelope>
    let metadata: ReturnType<typeof parseEnvelopeMetadata>
    try {
      envelope = validateArtifactEnvelope(JSON.parse(bytes.toString('utf8')), digest, artifactLimit)
      if (bytes.toString('utf8') !== JSON.stringify(envelope)) throw new Error('non-canonical artifact envelope')
      metadata = parseEnvelopeMetadata(envelope)
    } catch {
      throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    }
    const artifact = metadata.artifact as {
      componentId?: unknown
      version?: unknown
      dependencies?: unknown
      supportedUiApis?: unknown
      clientHostContractVersion?: unknown
      windowsEnvHelperProtocol?: unknown
      requiresWindowsEnvHelperProtocol?: unknown
      files?: unknown
    }
    if (artifact.componentId !== componentId || (version !== undefined && artifact.version !== version)
      || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) {
      throw new Error('platform component artifact identity mismatch')
    }
    const reference = checkedReference({ componentId, version: artifact.version as string, sha256: digest })
    const supportedUiApis = artifact.supportedUiApis as string[] | undefined
    const clientHostContractVersion = artifact.clientHostContractVersion as ClientHostContractVersion | undefined
    const windowsEnvHelperProtocol = artifact.windowsEnvHelperProtocol as WindowsEnvHelperProtocol | undefined
    const requiresWindowsEnvHelperProtocol = artifact.requiresWindowsEnvHelperProtocol as WindowsEnvHelperProtocol | undefined
    checkReleaseUiMetadata({ componentId, hostApi: 'component-v1', supportedUiApis })
    checkReleaseClientHostContracts({ componentId, hostApi: 'component-v1', clientHostContractVersion, windowsEnvHelperProtocol, requiresWindowsEnvHelperProtocol })
    checkedClientPlatformArtifactPaths(componentId, artifact.files as Record<string, unknown>)
    const dependencies = checkedPlatformDependencies(artifact.dependencies, componentId)

    const storedParts = new Map<string, ArtifactEnvelopePartFile>()
    const inlineFiles = new Map<string, string>()
    let matchedSentinels = 0
    for (const [name, encoded] of Object.entries(artifact.files as Record<string, unknown>)) {
      if (typeof encoded !== 'string') throw new Error('invalid platform component encoding')
      const part = metadata.partBySentinel.get(encoded)
      if (part) {
        if (part.name !== name) throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
        matchedSentinels++
        if (part.kind === 'file') storedParts.set(name, part)
      } else {
        checkedEncoding(encoded)
        inlineFiles.set(name, encoded)
      }
    }
    if (matchedSentinels !== metadata.partBySentinel.size) {
      throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    }
    if (requiredFile && !storedParts.has(requiredFile) && !inlineFiles.has(requiredFile)) {
      throw new PlatformComponentUnavailableError(`stored platform component is missing required file: ${requiredFile}`)
    }
    for (const [name, encoded] of inlineFiles) {
      const filePath = join(directory, name)
      const fileInfo = await lstat(filePath)
      if (!fileInfo.isFile() || await realpath(filePath) !== filePath) {
        throw new Error(`stored platform component file mismatch: ${name}`)
      }
      const actual = await readFile(filePath)
      if (!actual.equals(Buffer.from(encoded, 'base64'))) {
        throw new PlatformComponentUnavailableError(`stored platform component file mismatch: ${name}`)
      }
    }
    await verifyEnvelopeContents({
      envelope,
      directory,
      expectedDigest: digest,
      omittedPath: envelope.omittedSize !== undefined ? join(directory, ARTIFACT_OMITTED_FILE) : undefined,
      fileMismatchError: (name, cause) => cause instanceof Error && (cause as NodeJS.ErrnoException).code
        ? cause
        : new PlatformComponentUnavailableError(`stored platform component file mismatch: ${name}`),
      checksumMismatchError: () => new PlatformComponentUnavailableError('platform component artifact checksum mismatch'),
    })
    const after = await handle.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    }
    const recheck = Buffer.allocUnsafe(bytes.length)
    let reread = 0
    while (reread < recheck.length) {
      const { bytesRead } = await handle.read(recheck, reread, recheck.length - reread, reread)
      if (!bytesRead) throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
      reread += bytesRead
    }
    const trailing = Buffer.allocUnsafe(1)
    if ((await handle.read(trailing, 0, 1, bytes.length)).bytesRead || !recheck.equals(bytes)) {
      throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    }
    return {
      ...reference,
      size: envelope.size,
      directory,
      dependencies,
      ...(supportedUiApis === undefined ? {} : { supportedUiApis }),
      ...(clientHostContractVersion === undefined ? {} : { clientHostContractVersion }),
      ...(windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol }),
      ...(requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol }),
    }
  } finally {
    await handle.close()
  }
}

async function verifyStoredComponent(dataDir: string, componentId: ClientPlatformId, digest: string, version?: string, requiredFile?: string) {
  const dataRoot = await realpath(dataDir)
  const directory = join(dataRoot, 'platform-artifacts', componentId, digest)
  const actual = await realpath(directory)
  const suffix = relative(dataRoot, actual)
  if (suffix === '..' || suffix.startsWith(`..${sep}`) || resolve(dataRoot, 'platform-artifacts', componentId, digest) !== actual) {
    throw new Error('platform component directory is redirected')
  }
  let hasEnvelope = false
  try {
    await lstat(join(directory, ARTIFACT_ENVELOPE_FILE))
    hasEnvelope = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (hasEnvelope) return verifyEnvelopeStoredComponent(directory, componentId, digest, version, requiredFile)

  const artifactPath = join(directory, 'artifact.json')
  const info = await lstat(artifactPath, { bigint: true })
  if (!info.isFile() || info.size > BigInt(artifactLimit)) throw new Error('invalid stored platform artifact')
  const artifactHandle = await open(artifactPath, 'r')
  try {
    const before = await artifactHandle.stat({ bigint: true })
    if (!before.isFile() || before.size !== info.size || before.ino !== info.ino || before.dev !== info.dev) throw new Error('invalid stored platform artifact')
    const { reference, files, dependencies, supportedUiApis, clientHostContractVersion, windowsEnvHelperProtocol, requiresWindowsEnvHelperProtocol } = await readStoredArtifact(artifactHandle, Number(info.size), componentId, digest, version)
    if (requiredFile && (!files.has(requiredFile) || componentId === 'client-installer' && !shouldMaterializeInstallerFile(requiredFile))) {
      throw new PlatformComponentUnavailableError(`stored platform component is missing required file: ${requiredFile}`)
    }
    let fileMismatch: Error | undefined
    const actualBuffer = Buffer.allocUnsafe(decodedChunkSize)
    for (const [name, range] of files) {
      if (componentId === 'client-installer' && !shouldMaterializeInstallerFile(name)) {
        for await (const chunk of storedBase64Chunks(artifactHandle, range)) { void chunk }
        continue
      }
      const file = join(directory, name)
      let fileInfo: import('node:fs').Stats | undefined
      let filePathMismatch: Error | undefined
      try {
        fileInfo = await lstat(file)
        if (!fileInfo.isFile() || await realpath(file) !== file) {
          filePathMismatch = new Error(`stored platform component file mismatch: ${name}`)
        }
      } catch (error) {
        filePathMismatch = error as Error
      }
      if (filePathMismatch) {
        fileMismatch ??= filePathMismatch
        for await (const chunk of storedBase64Chunks(artifactHandle, range)) { void chunk }
        continue
      }
      const handle = await open(file, 'r')
      try {
        let position = 0
        let currentMismatch: Error | undefined
        for await (const expected of storedBase64Chunks(artifactHandle, range)) {
          if (currentMismatch) continue
          let read = 0
          while (read < expected.length) {
            const { bytesRead } = await handle.read(actualBuffer, read, expected.length - read, position + read)
            if (!bytesRead) { currentMismatch = new PlatformComponentUnavailableError(`stored platform component file mismatch: ${name}`); break }
            read += bytesRead
          }
          if (!currentMismatch && !actualBuffer.subarray(0, read).equals(expected)) {
            currentMismatch = new PlatformComponentUnavailableError(`stored platform component file mismatch: ${name}`)
          }
          position += read
        }
        if (!currentMismatch && (fileInfo!.size !== position || (await handle.read(actualBuffer, 0, 1, position)).bytesRead)) {
          currentMismatch = new PlatformComponentUnavailableError(`stored platform component file mismatch: ${name}`)
        }
        if (currentMismatch) fileMismatch ??= currentMismatch
      } finally { await handle.close() }
    }
    if (fileMismatch) throw fileMismatch
    await verifyStoredChecksum(artifactHandle, Number(info.size), digest)
    const after = await artifactHandle.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new PlatformComponentUnavailableError('platform component artifact checksum mismatch')
    return {
      ...reference,
      size: Number(info.size),
      directory,
      dependencies,
      ...(supportedUiApis === undefined ? {} : { supportedUiApis }),
      ...(clientHostContractVersion === undefined ? {} : { clientHostContractVersion }),
      ...(windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol }),
      ...(requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol }),
    }
  } finally { await artifactHandle.close() }
}

export interface StagePlatformOptions {
  legacyClientInstaller?: boolean
}

async function hasLegacyInstallerLayout(directory: string, files: Map<string, string>): Promise<boolean> {
  try {
    if (!(await lstat(toNamespacedPath(join(directory, 'artifact.json')))).isFile()) return false
    for (const name of files.keys()) {
      if (!(await lstat(toNamespacedPath(join(directory, name)))).isFile()) return false
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function stagePlatformComponent(
  dataDir: string,
  input: PlatformComponentReference,
  bytes: Buffer,
  options: StagePlatformOptions = {},
) {
  const reference = checkedReference(input)
  if (bytes.length > artifactLimit || sha256(bytes) !== reference.sha256) throw new Error('platform component artifact checksum mismatch')
  const { files } = parseArtifact(reference.componentId, reference.sha256, bytes.toString('utf8'), reference.version)
  const destination = componentDirectory(dataDir, reference)
  const useLegacyInstaller = options.legacyClientInstaller === true && reference.componentId === 'client-installer'
  return serializeImmutablePath(destination, async () => {
    await assertRealDirectoryChainOrMissing(toNamespacedPath(dataDir), toNamespacedPath(destination), 'platform component directory')
    const commitMarker = join(destination, useLegacyInstaller ? 'artifact.json' : ARTIFACT_ENVELOPE_FILE)
    let committed = false
    try {
      const markerInfo = await lstat(toNamespacedPath(commitMarker))
      committed = markerInfo.isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (committed && (!useLegacyInstaller || await hasLegacyInstallerLayout(destination, files))) {
      return verifyPlatformComponent(dataDir, reference)
    }
    const storedFiles = new Set<string>()
    const omittedFiles = new Set<string>()
    for (const name of files.keys()) {
      if (!useLegacyInstaller && reference.componentId === 'client-installer' && !shouldMaterializeInstallerFile(name)) omittedFiles.add(name)
      else storedFiles.add(name)
    }
    const built = useLegacyInstaller ? undefined : buildArtifactEnvelope(bytes, { encoding: 'base64', storedFiles, omittedFiles })
    await ensureRealDirectoryChain(toNamespacedPath(dataDir), toNamespacedPath(destination), 'platform component directory', 0o700)
    for (const [name, encoded] of files) {
      if (!storedFiles.has(name)) continue
      const file = toNamespacedPath(join(destination, name))
      const chunks: Buffer[] = []
      for (const contents of decodedChunks(encoded)) chunks.push(Buffer.from(contents))
      const payload = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
      await writeImmutableFile(
        file,
        payload,
        name.endsWith('.sh') || reference.componentId === 'client-installer' && installerNativeExecutable(name) ? 0o700 : 0o600,
        { trustedRoot: toNamespacedPath(destination), directoryLabel: 'platform component directory' },
      )
    }
    if (useLegacyInstaller) {
      await atomicWrite(toNamespacedPath(join(destination, 'artifact.json')), bytes, 0o600)
      await atomicRemoveIfPresent(toNamespacedPath(join(destination, ARTIFACT_ENVELOPE_FILE)))
      await atomicRemoveIfPresent(toNamespacedPath(join(destination, ARTIFACT_OMITTED_FILE)))
    } else {
      if (built!.omittedGzipBytes) {
        await writeImmutableFile(toNamespacedPath(join(destination, ARTIFACT_OMITTED_FILE)), built!.omittedGzipBytes, 0o600)
      }
      await atomicWrite(toNamespacedPath(join(destination, ARTIFACT_ENVELOPE_FILE)), built!.envelopeBytes, 0o600)
    }
    return verifyPlatformComponent(dataDir, reference)
  })
}

export async function stagePlatformRelease(
  dataDir: string,
  release: ReleaseManifest,
  bytes: Buffer,
  options: StagePlatformOptions = {},
) {
  if (!isClientPlatformId(release.componentId)) throw new Error('invalid platform release component')
  const staged = await stagePlatformComponent(dataDir, { componentId: release.componentId, version: release.version, sha256: release.sha256 }, bytes, options)
  checkPlatformUiApiMetadata(staged, release)
  checkPlatformClientHostContractMetadata(staged, release)
  if (!isDeepStrictEqual(staged.dependencies, checkedPlatformDependencies(release.dependencies, release.componentId))) throw new Error('platform artifact dependencies differ from the frozen release')
  return staged
}

export async function writePlatformInventory(dataDir: string, components: PlatformComponentReference[], observe?: ObserveService): Promise<void> {
  if (observe) return observe.run('client.platform.inventory.select', { componentId: 'client-platform', components: components.length }, async operation => {
    await writePlatformInventory(dataDir, components)
    operation.event('client.platform.inventory.selected', { componentId: 'client-platform', components: components.length })
  })
  const inventory = checkedInventory({ schema: 1, components })
  await Promise.all(inventory.components.map(reference => verifyPlatformComponent(dataDir, reference)))
  const file = join(dataDir, 'platform-components.json')
  await atomicWrite(file, JSON.stringify(inventory), 0o600)
}

const inventorySelections = new Map<string, Promise<void>>()

export async function selectPlatformComponent(dataDir: string, reference: PlatformComponentReference, observe?: ObserveService): Promise<void> {
  const key = resolve(dataDir)
  const previous = inventorySelections.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolveSelection => { release = resolveSelection })
  inventorySelections.set(key, current)
  await previous
  try {
    const inventory = await readPlatformInventory(dataDir)
    await writePlatformInventory(dataDir, inventory.components.map(item => item.componentId === reference.componentId ? reference : item), observe)
  } finally {
    release()
    if (inventorySelections.get(key) === current) inventorySelections.delete(key)
  }
}

export async function activePlatformComponent(dataDir: string, componentId: ClientPlatformId, requiredFile?: string) {
  const inventory = await readPlatformInventory(dataDir)
  return verifyPlatformComponent(dataDir, inventory.components.find(item => item.componentId === componentId)!, requiredFile)
}

export type VerifiedPlatformComponent = Awaited<ReturnType<typeof verifyStoredComponent>>

export interface VerifiedUiHostCapability {
  componentId: ClientPlatformId
  version: string
  hostApi: 'component-v1'
  supportedUiApis?: string[]
  clientHostContractVersion?: ClientHostContractVersion
  windowsEnvHelperProtocol?: WindowsEnvHelperProtocol
  requiresWindowsEnvHelperProtocol?: WindowsEnvHelperProtocol
}

export async function readPlatformUiHostCapabilities(dataDir: string, uiApi = '8'): Promise<VerifiedUiHostCapability[]> {
  const inventory = await readPlatformInventory(dataDir)
  const targets = uiApiHostIdsFor(uiApi).flatMap(componentId => {
    const installed = inventory.components.find(item => item.componentId === componentId)
    if (componentId === 'client-cli' && !installed) return []
    return [installed!]
  })
  return Promise.all(targets.map(async installed => {
    const artifact = await verifyPlatformComponent(dataDir, installed)
    return {
      componentId: installed.componentId,
      version: artifact.version,
      hostApi: 'component-v1' as const,
      supportedUiApis: artifact.supportedUiApis,
      ...(artifact.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: artifact.clientHostContractVersion }),
      ...(artifact.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol }),
      ...(artifact.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol }),
    }
  }))
}

export function createPlatformUiHostCapabilitiesReader(dataDir: string) {
  const verified = new Map<string, VerifiedUiHostCapability>()
  const inFlight = new Map<string, Promise<VerifiedUiHostCapability>>()
  let generation = 0
  const remember = (componentId: ClientPlatformId, key: string, capability: VerifiedUiHostCapability, startedGeneration: number) => {
    if (generation !== startedGeneration) return
    for (const existingKey of verified.keys()) {
      if (existingKey.startsWith(`${componentId}\0`)) verified.delete(existingKey)
    }
    verified.set(key, capability)
  }
  return async (uiApi = '8', options?: { fresh?: boolean }): Promise<VerifiedUiHostCapability[]> => {
    const inventory = await readPlatformInventory(dataDir)
    const targets = uiApiHostIdsFor(uiApi).flatMap(componentId => {
      const installed = inventory.components.find(item => item.componentId === componentId)
      if (componentId === 'client-cli' && !installed) return []
      return [installed!]
    })
    return Promise.all(targets.map(async installed => {
      const key = `${installed.componentId}\0${installed.version}\0${installed.sha256}`
      if (options?.fresh) {
        const startedGeneration = generation
        try {
          const artifact = await verifyPlatformComponent(dataDir, installed)
          const capability: VerifiedUiHostCapability = {
            componentId: installed.componentId,
            version: artifact.version,
            hostApi: 'component-v1',
            supportedUiApis: artifact.supportedUiApis,
            ...(artifact.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: artifact.clientHostContractVersion }),
            ...(artifact.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol }),
            ...(artifact.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol }),
          }
          remember(installed.componentId, key, capability, startedGeneration)
          return capability
        } catch (error) {
          generation++
          verified.delete(key)
          throw error
        }
      }
      const cached = verified.get(key)
      if (cached) return cached
      let pending = inFlight.get(key)
      if (!pending) {
        const startedGeneration = generation
        pending = verifyPlatformComponent(dataDir, installed).then(artifact => {
          const capability: VerifiedUiHostCapability = {
            componentId: installed.componentId,
            version: artifact.version,
            hostApi: 'component-v1',
            supportedUiApis: artifact.supportedUiApis,
            ...(artifact.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: artifact.clientHostContractVersion }),
            ...(artifact.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol }),
            ...(artifact.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol }),
          }
          remember(installed.componentId, key, capability, startedGeneration)
          return capability
        }).finally(() => { inFlight.delete(key) })
        inFlight.set(key, pending)
      }
      return pending
    }))
  }
}

export function createPlatformComponentCache(dataDir: string, maxEntriesPerComponent = 8) {
  const verified = new Map<string, VerifiedPlatformComponent>()
  const inFlight = new Map<string, Promise<VerifiedPlatformComponent>>()
  const cacheKey = (componentId: ClientPlatformId, digest: string) => `${componentId}\0${digest}`
  const remember = (componentId: ClientPlatformId, digest: string, value: VerifiedPlatformComponent) => {
    const key = cacheKey(componentId, digest)
    verified.delete(key)
    verified.set(key, value)
    const prefix = `${componentId}\0`
    let count = 0
    for (const existing of verified.keys()) {
      if (existing.startsWith(prefix)) count++
    }
    if (count > maxEntriesPerComponent) {
      for (const existing of verified.keys()) {
        if (!existing.startsWith(prefix)) continue
        verified.delete(existing)
        if (--count <= maxEntriesPerComponent) break
      }
    }
  }
  const verify = (componentId: ClientPlatformId, digest: string, version?: string): Promise<VerifiedPlatformComponent> => {
    const key = cacheKey(componentId, digest)
    const cached = verified.get(key)
    if (cached && (version === undefined || cached.version === version)) return Promise.resolve(cached)
    const inflightKey = `${key}\0${version ?? ''}`
    let pending = inFlight.get(inflightKey)
    if (!pending) {
      pending = (version === undefined
        ? platformComponentByDigest(dataDir, componentId, digest)
        : verifyPlatformComponent(dataDir, { componentId, version, sha256: digest })
      ).then(result => {
        remember(componentId, digest, result)
        return result
      }).finally(() => { inFlight.delete(inflightKey) })
      inFlight.set(inflightKey, pending)
    }
    return pending
  }
  return {
    async active(componentId: ClientPlatformId): Promise<VerifiedPlatformComponent> {
      const inventory = await readPlatformInventory(dataDir)
      const installed = inventory.components.find(item => item.componentId === componentId)!
      return verify(installed.componentId, installed.sha256, installed.version)
    },
    byDigest(componentId: ClientPlatformId, digest: string): Promise<VerifiedPlatformComponent> {
      if (!isClientPlatformId(componentId) || !/^[a-f0-9]{64}$/.test(digest)) {
        return Promise.reject(new Error('invalid platform artifact address'))
      }
      return verify(componentId, digest)
    },
    evict(componentId: ClientPlatformId, digest: string) {
      verified.delete(cacheKey(componentId, digest))
    },
  }
}

export async function platformComponentByDigest(dataDir: string, componentId: ClientPlatformId, digest: string) {
  if (!isClientPlatformId(componentId) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid platform artifact address')
  return verifyStoredComponent(dataDir, componentId, digest)
}
