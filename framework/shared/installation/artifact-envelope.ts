// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

export const ARTIFACT_ENVELOPE_FILE = 'artifact.envelope.json'
export const ARTIFACT_OMITTED_FILE = 'artifact.omitted.gz'

export type EnvelopeFileEncoding = 'base64' | 'utf8'

export interface ArtifactEnvelopePartLiteral {
  kind: 'literal'
  text: string
}

export interface ArtifactEnvelopePartFile {
  kind: 'file'
  name: string
  encoding: EnvelopeFileEncoding
  size: number
  sha256: string
}

export interface ArtifactEnvelopePartOmitted {
  kind: 'omitted'
  name: string
  encoding: 'base64'
  offset: number
  size: number
  sha256: string
}

export type ArtifactEnvelopePart =
  | ArtifactEnvelopePartLiteral
  | ArtifactEnvelopePartFile
  | ArtifactEnvelopePartOmitted

export interface ArtifactEnvelope {
  envelopeVersion: 1
  encoding: EnvelopeFileEncoding
  sha256: string
  size: number
  omittedSize?: number
  omittedGzipSha256?: string
  parts: ArtifactEnvelopePart[]
}

export interface BuiltArtifactEnvelope {
  envelope: ArtifactEnvelope
  envelopeBytes: Buffer
  omittedGzipBytes?: Buffer
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const BASE64_READ_CHUNK_BYTES = 192 * 1024
const ENVELOPE_MAX_BYTES = 2 * 1024 * 1024
const OMITTED_MAX_BYTES = 50 * 1024 * 1024

interface ScannedFieldRange {
  quoteStart: number
  quoteEnd: number
}

function locateTopLevelFilesStringRanges(bytes: Buffer): Map<string, ScannedFieldRange> {
  const len = bytes.length
  let pos = 0

  const skipWs = () => {
    while (pos < len) {
      const b = bytes[pos]
      if (b === 32 || b === 9 || b === 10 || b === 13) pos++
      else break
    }
  }

  const scanString = (): { start: number; end: number; value: string } => {
    if (bytes[pos] !== 34) throw new SyntaxError('Expected JSON string')
    const start = pos
    pos++
    while (pos < len) {
      const b = bytes[pos]
      if (b === 92) {
        pos += 2
        continue
      }
      if (b === 34) {
        const end = pos + 1
        pos = end
        return { start, end, value: JSON.parse(bytes.toString('utf8', start, end)) as string }
      }
      if (b < 32) throw new SyntaxError('Invalid control character in JSON string')
      pos++
    }
    throw new SyntaxError('Unterminated JSON string')
  }

  const skipValue = (): void => {
    skipWs()
    if (pos >= len) throw new SyntaxError('Unexpected end of JSON')
    const b = bytes[pos]
    if (b === 34) {
      scanString()
      return
    }
    if (b === 123) {
      pos++
      skipWs()
      if (bytes[pos] === 125) { pos++; return }
      while (true) {
        skipWs()
        scanString()
        skipWs()
        if (bytes[pos] !== 58) throw new SyntaxError('Expected colon in JSON object')
        pos++
        skipValue()
        skipWs()
        if (bytes[pos] === 44) { pos++; continue }
        if (bytes[pos] === 125) { pos++; return }
        throw new SyntaxError('Expected comma or closing brace in JSON object')
      }
    }
    if (b === 91) {
      pos++
      skipWs()
      if (bytes[pos] === 93) { pos++; return }
      while (true) {
        skipValue()
        skipWs()
        if (bytes[pos] === 44) { pos++; continue }
        if (bytes[pos] === 93) { pos++; return }
        throw new SyntaxError('Expected comma or closing bracket in JSON array')
      }
    }
    while (pos < len) {
      const c = bytes[pos]
      if (c === 44 || c === 125 || c === 93 || c === 32 || c === 9 || c === 10 || c === 13) break
      pos++
    }
  }

  const scanFilesObject = (): Map<string, ScannedFieldRange> => {
    const ranges = new Map<string, ScannedFieldRange>()
    skipWs()
    if (bytes[pos] !== 123) {
      skipValue()
      return ranges
    }
    pos++
    skipWs()
    if (bytes[pos] === 125) { pos++; return ranges }
    while (true) {
      skipWs()
      const key = scanString()
      skipWs()
      if (bytes[pos] !== 58) throw new SyntaxError('Expected colon in files object')
      pos++
      skipWs()
      if (bytes[pos] === 34) {
        const value = scanString()
        ranges.set(key.value, { quoteStart: value.start, quoteEnd: value.end })
      } else {
        skipValue()
      }
      skipWs()
      if (bytes[pos] === 44) { pos++; continue }
      if (bytes[pos] === 125) { pos++; return ranges }
      throw new SyntaxError('Expected comma or closing brace in files object')
    }
  }

  skipWs()
  if (bytes[pos] !== 123) throw new SyntaxError('Expected root JSON object')
  pos++
  skipWs()
  let result = new Map<string, ScannedFieldRange>()
  if (bytes[pos] === 125) return result
  while (true) {
    skipWs()
    const key = scanString()
    skipWs()
    if (bytes[pos] !== 58) throw new SyntaxError('Expected colon in root JSON object')
    pos++
    if (key.value === 'files') {
      result = scanFilesObject()
    } else {
      skipValue()
    }
    skipWs()
    if (bytes[pos] === 44) { pos++; continue }
    if (bytes[pos] === 125) { pos++; break }
    throw new SyntaxError('Expected comma or closing brace in root JSON object')
  }
  return result
}

function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isArtifactEnvelope(value: unknown): value is ArtifactEnvelope {
  return isRecord(value) && value.envelopeVersion === 1 && !('manifest' in value) && !('files' in value)
}

export function validateArtifactEnvelope(value: unknown, expectedDigest: string, maxArtifactSize: number): ArtifactEnvelope {
  if (!isArtifactEnvelope(value)) throw new Error('invalid artifact envelope')
  if (value.encoding !== 'base64' && value.encoding !== 'utf8') throw new Error('invalid artifact envelope encoding')
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256) || value.sha256 !== expectedDigest) {
    throw new Error('artifact envelope checksum mismatch')
  }
  if (!Number.isSafeInteger(value.size) || value.size <= 0 || value.size > maxArtifactSize) {
    throw new Error('invalid artifact envelope size')
  }
  if (!Array.isArray(value.parts) || value.parts.length === 0 || value.parts.length > 4096) {
    throw new Error('invalid artifact envelope parts')
  }
  let omittedOffset = 0
  let hasOmitted = false
  const seenNames = new Set<string>()
  for (const part of value.parts) {
    if (!isRecord(part)) throw new Error('invalid artifact envelope part')
    if (part.kind === 'literal') {
      if (typeof part.text !== 'string') throw new Error('invalid artifact envelope literal part')
    } else if (part.kind === 'file') {
      if (typeof part.name !== 'string' || !part.name || seenNames.has(part.name)
        || part.encoding !== value.encoding
        || !Number.isSafeInteger(part.size) || part.size < 0 || part.size > maxArtifactSize
        || typeof part.sha256 !== 'string' || !SHA256_PATTERN.test(part.sha256)) {
        throw new Error('invalid artifact envelope file part')
      }
      seenNames.add(part.name)
    } else if (part.kind === 'omitted') {
      if (typeof part.name !== 'string' || !part.name || seenNames.has(part.name)
        || part.encoding !== 'base64' || value.encoding !== 'base64'
        || !Number.isSafeInteger(part.offset) || part.offset !== omittedOffset
        || !Number.isSafeInteger(part.size) || part.size < 0 || part.size > OMITTED_MAX_BYTES
        || typeof part.sha256 !== 'string' || !SHA256_PATTERN.test(part.sha256)) {
        throw new Error('invalid artifact envelope omitted part')
      }
      seenNames.add(part.name)
      omittedOffset += part.size
      hasOmitted = true
    } else {
      throw new Error('unknown artifact envelope part kind')
    }
  }
  if (hasOmitted) {
    if (value.omittedSize !== omittedOffset || value.omittedSize > OMITTED_MAX_BYTES
      || typeof value.omittedGzipSha256 !== 'string' || !SHA256_PATTERN.test(value.omittedGzipSha256)) {
      throw new Error('invalid artifact envelope omitted metadata')
    }
  } else if (value.omittedSize !== undefined || value.omittedGzipSha256 !== undefined) {
    throw new Error('unexpected artifact envelope omitted metadata')
  }
  return value
}

export function parseEnvelopeMetadata(envelope: ArtifactEnvelope): {
  artifact: Record<string, unknown>
  partBySentinel: Map<string, ArtifactEnvelopePartFile | ArtifactEnvelopePartOmitted>
} {
  const chunks: string[] = []
  const partBySentinel = new Map<string, ArtifactEnvelopePartFile | ArtifactEnvelopePartOmitted>()
  let index = 0
  for (const part of envelope.parts) {
    if (part.kind === 'literal') {
      chunks.push(part.text)
    } else {
      const sentinel = `__icode_envelope_slot_${index++}__`
      partBySentinel.set(sentinel, part)
      chunks.push(part.encoding === 'base64' ? sentinel : JSON.stringify(sentinel))
    }
  }
  const parsed = JSON.parse(chunks.join(''))
  if (!isRecord(parsed)) throw new Error('invalid artifact envelope metadata')
  return { artifact: parsed, partBySentinel }
}

export function buildArtifactEnvelope(
  bytes: Buffer,
  options: {
    encoding: EnvelopeFileEncoding
    storedFiles: ReadonlySet<string>
    omittedFiles?: ReadonlySet<string>
  },
): BuiltArtifactEnvelope {
  const expectedSha256 = hashBytes(bytes)
  const ranges = locateTopLevelFilesStringRanges(bytes)
  const sortedEntries = [...ranges.entries()].sort((a, b) => a[1].quoteStart - b[1].quoteStart)
  const parts: ArtifactEnvelopePart[] = []
  const omittedBuffers: Buffer[] = []
  let omittedOffset = 0
  let cursor = 0

  const pushLiteral = (start: number, end: number) => {
    if (end <= start) return
    const text = bytes.toString('utf8', start, end)
    const previous = parts.at(-1)
    if (previous?.kind === 'literal') previous.text += text
    else parts.push({ kind: 'literal', text })
  }

  for (const [name, range] of sortedEntries) {
    const isStored = options.storedFiles.has(name)
    const isOmitted = !isStored && Boolean(options.omittedFiles?.has(name))
    if (!isStored && !isOmitted) continue

    const rawSlice = bytes.subarray(range.quoteStart, range.quoteEnd)
    const rawInner = bytes.subarray(range.quoteStart + 1, range.quoteEnd - 1)

    if (options.encoding === 'base64') {
      const encodedText = rawInner.toString('utf8')
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encodedText) || encodedText.length % 4 !== 0) continue
      const decoded = Buffer.from(encodedText, 'base64')
      if (decoded.toString('base64') !== encodedText) continue
      const fileSha256 = hashBytes(decoded)

      pushLiteral(cursor, range.quoteStart + 1)
      if (isStored) {
        parts.push({ kind: 'file', name, encoding: 'base64', size: decoded.length, sha256: fileSha256 })
      } else {
        parts.push({ kind: 'omitted', name, encoding: 'base64', offset: omittedOffset, size: decoded.length, sha256: fileSha256 })
        omittedBuffers.push(decoded)
        omittedOffset += decoded.length
      }
      cursor = range.quoteEnd - 1
    } else {
      if (isOmitted) throw new Error('omitted sidecar is only supported for base64 envelopes')
      const decodedText = JSON.parse(rawSlice.toString('utf8')) as string
      const canonicalJson = Buffer.from(JSON.stringify(decodedText), 'utf8')
      if (!canonicalJson.equals(rawSlice)) continue
      const decodedBytes = Buffer.from(decodedText, 'utf8')
      if (Buffer.from(decodedBytes.toString('utf8'), 'utf8').equals(decodedBytes) !== true) continue

      pushLiteral(cursor, range.quoteStart)
      parts.push({ kind: 'file', name, encoding: 'utf8', size: decodedBytes.length, sha256: hashBytes(decodedBytes) })
      cursor = range.quoteEnd
    }
  }

  pushLiteral(cursor, bytes.length)

  let omittedGzipBytes: Buffer | undefined
  let omittedGzipSha256: string | undefined
  if (omittedBuffers.length > 0) {
    omittedGzipBytes = gzipSync(Buffer.concat(omittedBuffers), { level: 9 })
    omittedGzipSha256 = hashBytes(omittedGzipBytes)
  }

  const envelope: ArtifactEnvelope = {
    envelopeVersion: 1,
    encoding: options.encoding,
    sha256: expectedSha256,
    size: bytes.length,
    ...(omittedGzipBytes ? { omittedSize: omittedOffset, omittedGzipSha256 } : {}),
    parts,
  }

  const verifyHash = createHash('sha256')
  let verifySize = 0
  const verifyMap = new Map<string, Buffer>()
  for (const [name, range] of sortedEntries) {
    if (options.storedFiles.has(name)) {
      if (options.encoding === 'base64') {
        verifyMap.set(name, Buffer.from(bytes.toString('utf8', range.quoteStart + 1, range.quoteEnd - 1), 'base64'))
      } else {
        verifyMap.set(name, Buffer.from(JSON.parse(bytes.toString('utf8', range.quoteStart, range.quoteEnd)) as string, 'utf8'))
      }
    }
  }
  const omittedConcat = omittedGzipBytes ? gunzipSync(omittedGzipBytes, { maxOutputLength: OMITTED_MAX_BYTES }) : undefined
  for (const part of envelope.parts) {
    if (part.kind === 'literal') {
      const buf = Buffer.from(part.text, 'utf8')
      verifyHash.update(buf)
      verifySize += buf.length
    } else if (part.kind === 'file') {
      const content = verifyMap.get(part.name)
      if (!content || content.length !== part.size) throw new Error(`envelope self-check failed for ${part.name}`)
      const encoded = part.encoding === 'base64'
        ? Buffer.from(content.toString('base64'), 'ascii')
        : Buffer.from(JSON.stringify(content.toString('utf8')), 'utf8')
      verifyHash.update(encoded)
      verifySize += encoded.length
    } else {
      const content = omittedConcat!.subarray(part.offset, part.offset + part.size)
      const encoded = Buffer.from(content.toString('base64'), 'ascii')
      verifyHash.update(encoded)
      verifySize += encoded.length
    }
  }
  if (verifySize !== bytes.length || verifyHash.digest('hex') !== expectedSha256) {
    throw new Error('artifact envelope reconstruction self-check failed')
  }

  return { envelope, envelopeBytes: Buffer.from(JSON.stringify(envelope), 'utf8'), omittedGzipBytes }
}

export interface StreamVerifyEnvelopeOptions {
  envelope: ArtifactEnvelope
  directory: string
  expectedDigest: string
  readUtf8File?: (name: string) => Promise<Buffer>
  omittedPath?: string
  fileMismatchError: (name: string, cause?: unknown) => Error
  checksumMismatchError: (detail?: string) => Error
}

async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error('invalid or oversized stored artifact file')
    const data = await handle.readFile()
    if (data.length !== info.size) throw new Error('stored artifact file changed during read')
    return data
  } finally {
    await handle.close()
  }
}

export async function readEnvelopeFileChecked(envelopePath: string): Promise<{
  bytes: Buffer
  before: import('node:fs').BigIntStats
  handle: import('node:fs/promises').FileHandle
}> {
  const info = await lstat(envelopePath, { bigint: true })
  if (!info.isFile() || info.size > BigInt(ENVELOPE_MAX_BYTES)) throw new Error('invalid stored artifact envelope')
  const handle = await open(envelopePath, 'r')
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size !== info.size || before.ino !== info.ino || before.dev !== info.dev) {
      throw new Error('invalid stored artifact envelope')
    }
    const bytes = await handle.readFile()
    if (BigInt(bytes.length) !== before.size) throw new Error('stored artifact envelope changed during read')
    return { bytes, before, handle }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function verifyEnvelopeContents(options: StreamVerifyEnvelopeOptions): Promise<void> {
  const { envelope, directory, expectedDigest, fileMismatchError, checksumMismatchError } = options
  const artifactHash = createHash('sha256')
  let reconstructedBytes = 0

  let omittedBuffer: Buffer | undefined
  if (envelope.omittedSize !== undefined) {
    if (!options.omittedPath) throw checksumMismatchError('omitted sidecar path is required')
    let gzBytes: Buffer
    try {
      gzBytes = await readRegularFileNoFollow(options.omittedPath, OMITTED_MAX_BYTES)
    } catch {
      throw checksumMismatchError('omitted sidecar is missing or unreadable')
    }
    if (hashBytes(gzBytes) !== envelope.omittedGzipSha256) {
      throw checksumMismatchError('omitted sidecar checksum mismatch')
    }
    try {
      omittedBuffer = gunzipSync(gzBytes, { maxOutputLength: OMITTED_MAX_BYTES })
    } catch {
      throw checksumMismatchError('omitted sidecar decompression failed')
    }
    if (omittedBuffer.length !== envelope.omittedSize) {
      throw checksumMismatchError('omitted sidecar size mismatch')
    }
  }

  let firstFileError: Error | undefined
  const readBuffer = Buffer.allocUnsafe(BASE64_READ_CHUNK_BYTES)

  for (const part of envelope.parts) {
    if (part.kind === 'literal') {
      const buf = Buffer.from(part.text, 'utf8')
      artifactHash.update(buf)
      reconstructedBytes += buf.length
      continue
    }

    if (part.kind === 'omitted') {
      const slice = omittedBuffer!.subarray(part.offset, part.offset + part.size)
      if (slice.length !== part.size || hashBytes(slice) !== part.sha256) {
        throw checksumMismatchError(`omitted entry checksum mismatch: ${part.name}`)
      }
      for (let pos = 0; pos < slice.length; pos += BASE64_READ_CHUNK_BYTES) {
        const chunk = slice.subarray(pos, Math.min(pos + BASE64_READ_CHUNK_BYTES, slice.length))
        const encoded = Buffer.from(chunk.toString('base64'), 'ascii')
        artifactHash.update(encoded)
        reconstructedBytes += encoded.length
      }
      continue
    }

    if (part.encoding === 'utf8') {
      let fileBytes: Buffer
      try {
        fileBytes = options.readUtf8File
          ? await options.readUtf8File(part.name)
          : await readRegularFileNoFollow(join(directory, part.name), 50 * 1024 * 1024)
      } catch (error) {
        firstFileError ??= fileMismatchError(part.name, error)
        continue
      }
      if (fileBytes.length !== part.size || hashBytes(fileBytes) !== part.sha256) {
        firstFileError ??= fileMismatchError(part.name)
        continue
      }
      const text = fileBytes.toString('utf8')
      if (!Buffer.from(text, 'utf8').equals(fileBytes)) {
        firstFileError ??= fileMismatchError(part.name)
        continue
      }
      const encoded = Buffer.from(JSON.stringify(text), 'utf8')
      artifactHash.update(encoded)
      reconstructedBytes += encoded.length
      continue
    }

    const filePath = join(directory, part.name)
    let fileInfo: import('node:fs').BigIntStats
    try {
      fileInfo = await lstat(filePath, { bigint: true })
      if (!fileInfo.isFile() || await realpath(filePath) !== filePath) {
        firstFileError ??= fileMismatchError(part.name)
        continue
      }
    } catch (error) {
      firstFileError ??= fileMismatchError(part.name, error)
      continue
    }

    if (fileInfo.size !== BigInt(part.size)) {
      firstFileError ??= fileMismatchError(part.name)
      continue
    }

    const fileHandle = await open(filePath, 'r')
    try {
      const before = await fileHandle.stat({ bigint: true })
      if (!before.isFile() || before.size !== fileInfo.size || before.ino !== fileInfo.ino || before.dev !== fileInfo.dev) {
        firstFileError ??= fileMismatchError(part.name)
        continue
      }
      const fileHash = createHash('sha256')
      let position = 0
      let truncated = false
      while (position < part.size) {
        const want = Math.min(BASE64_READ_CHUNK_BYTES, part.size - position)
        let filled = 0
        while (filled < want) {
          const { bytesRead } = await fileHandle.read(readBuffer, filled, want - filled, position + filled)
          if (!bytesRead) { truncated = true; break }
          filled += bytesRead
        }
        if (truncated) break
        const slice = readBuffer.subarray(0, filled)
        fileHash.update(slice)
        const encoded = Buffer.from(slice.toString('base64'), 'ascii')
        artifactHash.update(encoded)
        reconstructedBytes += encoded.length
        position += filled
      }
      const trailing = await fileHandle.read(readBuffer, 0, 1, position)
      const after = await fileHandle.stat({ bigint: true })
      if (truncated || position !== part.size || trailing.bytesRead > 0
        || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
        || fileHash.digest('hex') !== part.sha256) {
        firstFileError ??= fileMismatchError(part.name)
      }
    } finally {
      await fileHandle.close()
    }
  }

  if (firstFileError) throw firstFileError
  if (reconstructedBytes !== envelope.size || artifactHash.digest('hex') !== expectedDigest) {
    throw checksumMismatchError()
  }
}
