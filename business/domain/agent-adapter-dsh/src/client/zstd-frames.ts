// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants as fsConstants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { constants as zlibConstants, createZstdDecompress, zstdDecompressSync } from 'node:zlib'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'

export const ZSTD_FRAME_MAGIC = 0xFD2FB528
const SKIPPABLE_FRAME_MAGIC_MASK = 0xFFFFFFF0
const SKIPPABLE_FRAME_MAGIC_BASE = 0x184D2A50
const DICT_ID_SIZES = [0, 1, 2, 4] as const
const DEFAULT_HEADER_MAX_BYTES = 64 * 1024
const HEADER_STREAM_CHUNK_BYTES = 16 * 1024
const MAX_LEADING_SKIPPABLE_FRAMES = 1024

function isBufferTooLargeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ERR_BUFFER_TOO_LARGE'
    || error.message.includes('maxOutputLength')
    || error.message.includes('Cannot create a Buffer larger than')
}

function isZstdStreamError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' && code.startsWith('ZSTD_error_')
}

export interface ZstdFrameBoundary {
  start: number
  end: number
  skippable: boolean
}

export function isZstdMagicAt(buf: Buffer, offset = 0): boolean {
  if (offset < 0 || offset + 4 > buf.length) return false
  const magic = buf.readUInt32LE(offset)
  return magic === ZSTD_FRAME_MAGIC || (((magic & SKIPPABLE_FRAME_MAGIC_MASK) >>> 0) === SKIPPABLE_FRAME_MAGIC_BASE)
}

function frameBoundary(buf: Buffer, start: number, more: boolean): ZstdFrameBoundary | undefined {
  const truncated = (reason: string) => {
    if (more) return undefined
    throw new Error(reason)
  }
  if (start < 0 || start + 4 > buf.length) {
    return truncated(`unsupported-format: truncated Zstd frame magic at offset ${start}`)
  }
  const magic = buf.readUInt32LE(start)
  if (((magic & SKIPPABLE_FRAME_MAGIC_MASK) >>> 0) === SKIPPABLE_FRAME_MAGIC_BASE) {
    if (start + 8 > buf.length) {
      return truncated(`unsupported-format: truncated Zstd skippable frame header at offset ${start}`)
    }
    const frameSize = buf.readUInt32LE(start + 4)
    const end = start + 8 + frameSize
    if (end > buf.length) {
      return truncated(`unsupported-format: truncated Zstd skippable frame at offset ${start} (expected ${end} <= ${buf.length})`)
    }
    return { start, end, skippable: true }
  }

  if (magic !== ZSTD_FRAME_MAGIC) {
    throw new Error(`unsupported-format: invalid Zstd frame magic 0x${magic.toString(16)} at offset ${start}`)
  }

  let pos = start + 4
  if (pos >= buf.length) {
    return truncated(`unsupported-format: truncated Zstd Frame_Header_Descriptor at offset ${start}`)
  }
  const fhd = buf[pos++]!
  if ((fhd & 0x08) !== 0) {
    throw new Error(`unsupported-format: invalid Zstd reserved bit in Frame_Header_Descriptor at offset ${start}`)
  }

  const fcsFlag = (fhd >>> 6) & 0x03
  const singleSegment = (fhd >>> 5) & 0x01
  const checksumFlag = (fhd >>> 2) & 0x01
  const dictIdFlag = fhd & 0x03

  if (singleSegment === 0) pos += 1
  pos += DICT_ID_SIZES[dictIdFlag]!
  const fcsSize = fcsFlag === 0 ? (singleSegment === 1 ? 1 : 0) : (1 << fcsFlag)
  pos += fcsSize
  if (pos > buf.length) {
    return truncated(`unsupported-format: truncated Zstd frame header at offset ${start}`)
  }

  let lastBlock = false
  while (!lastBlock) {
    if (pos + 3 > buf.length) {
      return truncated(`unsupported-format: truncated Zstd Block_Header at offset ${pos}`)
    }
    const header = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16)
    pos += 3
    lastBlock = (header & 1) === 1
    const blockType = (header >>> 1) & 3
    const blockSize = header >>> 3

    if (blockType === 3) {
      throw new Error(`unsupported-format: invalid Zstd reserved Block_Type=3 at offset ${pos - 3}`)
    } else if (blockType === 1) {
      pos += 1
    } else {
      pos += blockSize
    }
    if (pos > buf.length) {
      return truncated(`unsupported-format: truncated Zstd block payload at offset ${pos}`)
    }
  }

  if (checksumFlag === 1) {
    pos += 4
    if (pos > buf.length) {
      return truncated(`unsupported-format: truncated Zstd Content_Checksum at offset ${start}`)
    }
  }

  return { start, end: pos, skippable: false }
}

export function scanSingleZstdFrame(buf: Buffer, start = 0): ZstdFrameBoundary {
  return frameBoundary(buf, start, false)!
}

export async function* decodeDshFrames(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const limit = 64 * 1024 * 1024
  let buffer = Buffer.alloc(128 * 1024)
  let used = 0
  let remaining = SESSION_SNAPSHOT_MAX_BYTES
  for await (const chunk of source) {
    const required = used + chunk.length
    if (required > limit) throw new Error('capacity-exceeded: compressed DSH frame exceeds byte budget')
    if (required > buffer.length) {
      const grown = Buffer.alloc(Math.min(limit, Math.max(buffer.length * 2, required)))
      buffer.copy(grown, 0, 0, used)
      buffer = grown
    }
    chunk.copy(buffer, used)
    used = required
    let start = 0
    while (start < used) {
      const frame = frameBoundary(buffer.subarray(0, used), start, true)
      if (!frame) break
      start = frame.end
      if (frame.skippable) continue
      const output = decompressSingleZstdFrame(buffer.subarray(frame.start, frame.end), Math.min(limit, remaining))
      remaining -= output.length
      yield output
    }
    if (start) {
      buffer.copy(buffer, 0, start, used)
      used -= start
    }
  }
  if (used) throw new Error('unsupported-format: truncated DSH Zstd frame')
}

export function scanZstdFrames(buf: Buffer): ZstdFrameBoundary[] {
  if (buf.length === 0) {
    throw new Error('unsupported-format: empty Zstd buffer')
  }
  const frames: ZstdFrameBoundary[] = []
  let pos = 0
  while (pos < buf.length) {
    const frame = scanSingleZstdFrame(buf, pos)
    frames.push(frame)
    pos = frame.end
  }
  return frames
}

function decompressSingleZstdFrame(frameSlice: Buffer, maxOutputBytes: number): Buffer {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget')
  }
  try {
    return zstdDecompressSync(frameSlice, { maxOutputLength: maxOutputBytes })
  } catch (error) {
    if (isBufferTooLargeError(error)) {
      throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget', { cause: error })
    }
    throw error
  }
}

export function decompressZstdMultiFrame(buf: Buffer, maxOutputBytes = SESSION_SNAPSHOT_MAX_BYTES): Buffer {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget')
  }
  const frames = scanZstdFrames(buf)
  const chunks: Buffer[] = []
  let totalBytes = 0
  for (const frame of frames) {
    if (frame.skippable) continue
    const remainingBudget = maxOutputBytes - totalBytes
    if (remainingBudget <= 0) {
      throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget')
    }
    const part = decompressSingleZstdFrame(buf.subarray(frame.start, frame.end), remainingBudget)
    totalBytes += part.length
    if (totalBytes > maxOutputBytes) {
      throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget')
    }
    chunks.push(part)
  }
  return Buffer.concat(chunks, totalBytes)
}

export async function readFirstZstdLineFromHandle(
  handle: FileHandle,
  fileSize: number,
  maxHeaderBytes = DEFAULT_HEADER_MAX_BYTES,
): Promise<string> {
  if (!Number.isSafeInteger(maxHeaderBytes) || maxHeaderBytes < 1) {
    throw new Error('capacity-exceeded: DSH Zstd header exceeds byte budget')
  }
  if (fileSize < 1) {
    throw new Error('unsupported-format: empty Zstd file')
  }
  if (fileSize > SESSION_SNAPSHOT_MAX_BYTES) {
    throw new Error('capacity-exceeded: DSH session file exceeds byte budget')
  }

  let fileOffset = 0
  let foundDataFrame = false
  const headerProbe = Buffer.alloc(8)
  for (let skipped = 0; skipped < MAX_LEADING_SKIPPABLE_FRAMES; skipped++) {
    if (fileOffset >= fileSize) {
      throw new Error('unsupported-format: Zstd file contains no data frames')
    }
    const toRead = Math.min(8, fileSize - fileOffset)
    const { bytesRead } = await handle.read(headerProbe, 0, toRead, fileOffset)
    if (bytesRead < 4) {
      throw new Error(`unsupported-format: truncated Zstd frame magic at offset ${fileOffset}`)
    }
    const magic = headerProbe.readUInt32LE(0)
    if (((magic & SKIPPABLE_FRAME_MAGIC_MASK) >>> 0) === SKIPPABLE_FRAME_MAGIC_BASE) {
      if (bytesRead < 8) {
        throw new Error(`unsupported-format: truncated Zstd skippable frame header at offset ${fileOffset}`)
      }
      const frameSize = headerProbe.readUInt32LE(4)
      const nextOffset = fileOffset + 8 + frameSize
      if (nextOffset > fileSize) {
        throw new Error(`unsupported-format: truncated Zstd skippable frame at offset ${fileOffset}`)
      }
      fileOffset = nextOffset
      continue
    }
    if (magic !== ZSTD_FRAME_MAGIC) {
      throw new Error(`unsupported-format: invalid Zstd frame magic 0x${magic.toString(16)} at offset ${fileOffset}`)
    }
    foundDataFrame = true
    break
  }
  if (!foundDataFrame) {
    throw new Error('unsupported-format: too many leading Zstd skippable frames')
  }

  const chunkSize = Math.min(HEADER_STREAM_CHUNK_BYTES, Math.max(1024, maxHeaderBytes))
  const decoder = createZstdDecompress({ chunkSize, maxOutputLength: maxHeaderBytes + chunkSize })

  let readerDone: Promise<void> = Promise.resolve()
  const { lineBytes, sawNewline } = await new Promise<{ lineBytes: Buffer; sawNewline: boolean }>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false
    let wakeWriter: (() => void) | undefined

    const finish = (err: unknown, result?: { lineBytes: Buffer; sawNewline: boolean }) => {
      if (settled) return
      settled = true
      const wake = wakeWriter
      wakeWriter = undefined
      wake?.()
      decoder.removeAllListeners('data')
      decoder.removeAllListeners('end')
      decoder.destroy()
      if (err) reject(err)
      else resolve(result!)
    }

    decoder.on('data', (chunk: Buffer) => {
      if (settled) return
      const nl = chunk.indexOf(0x0A)
      if (nl >= 0) {
        if (totalBytes + nl > maxHeaderBytes) {
          finish(new Error('capacity-exceeded: DSH Zstd header exceeds byte budget'))
          return
        }
        chunks.push(Buffer.from(chunk.subarray(0, nl)))
        finish(null, { lineBytes: Buffer.concat(chunks, totalBytes + nl), sawNewline: true })
        return
      }
      totalBytes += chunk.length
      if (totalBytes > maxHeaderBytes) {
        finish(new Error('capacity-exceeded: DSH Zstd header exceeds byte budget'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })

    decoder.on('error', (error: unknown) => {
      if (isBufferTooLargeError(error)) {
        finish(new Error('capacity-exceeded: DSH Zstd header exceeds byte budget', { cause: error }))
        return
      }
      if (isZstdStreamError(error)) {
        finish(new Error(`unsupported-format: corrupt Zstd frame: ${(error as Error).message}`, { cause: error }))
        return
      }
      finish(error)
    })

    decoder.on('end', () => {
      finish(null, { lineBytes: Buffer.concat(chunks, totalBytes), sawNewline: false })
    })

    const readBuf = Buffer.alloc(HEADER_STREAM_CHUNK_BYTES)
    readerDone = (async () => {
      try {
        let pos = fileOffset
        while (!settled && pos < fileSize) {
          const toRead = Math.min(readBuf.length, fileSize - pos)
          const { bytesRead } = await handle.read(readBuf, 0, toRead, pos)
          if (bytesRead < 1) break
          pos += bytesRead
          if (settled) return
          const part = Buffer.from(readBuf.subarray(0, bytesRead))
          await new Promise<void>((resolveWrite, rejectWrite) => {
            if (settled) return resolveWrite()
            let doneWrite = false
            const settleWrite = (err?: Error | null) => {
              if (doneWrite) return
              doneWrite = true
              if (wakeWriter === wake) wakeWriter = undefined
              if (err && !settled) rejectWrite(err)
              else resolveWrite()
            }
            const wake = () => settleWrite()
            wakeWriter = wake
            decoder.write(part, writeErr => {
              if (writeErr || settled) return settleWrite(writeErr)
              decoder.flush(zlibConstants.ZSTD_e_flush, () => settleWrite())
            })
          })
        }
        if (!settled) {
          decoder.end()
        }
      } catch (error) {
        finish(error)
      }
    })()
  }).finally(async () => {
    await readerDone
  })

  if (!sawNewline) {
    const verifyLen = Math.min(fileSize - fileOffset, maxHeaderBytes + 4096)
    const verifyBuf = Buffer.alloc(verifyLen)
    const { bytesRead } = await handle.read(verifyBuf, 0, verifyLen, fileOffset)
    scanSingleZstdFrame(verifyBuf.subarray(0, bytesRead), 0)
  }

  const trimmedBytes = lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0D
    ? lineBytes.subarray(0, lineBytes.length - 1)
    : lineBytes
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(trimmedBytes)
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error('unsupported-format: invalid UTF-8 in DSH Zstd header', { cause: error })
    }
    throw error
  }
}

export async function readFirstZstdLine(filePath: string, maxHeaderBytes = DEFAULT_HEADER_MAX_BYTES): Promise<string> {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1) {
      throw new Error('unsupported-format: DSH Zstd file is not a non-empty regular file')
    }
    return await readFirstZstdLineFromHandle(handle, info.size, maxHeaderBytes)
  } finally {
    await handle.close()
  }
}

function startsWithJsonObject(buf: Buffer): boolean {
  let offset = 0
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    offset = 3
  }
  while (offset < buf.length) {
    const byte = buf[offset]!
    if (byte === 0x20 || byte === 0x09 || byte === 0x0A || byte === 0x0D) {
      offset++
      continue
    }
    return byte === 0x7B
  }
  return false
}

export function decodeDshSessionPayload(
  buf: Buffer,
  options?: { requireZstd?: boolean; maxOutputBytes?: number },
): string {
  if (buf.length === 0) {
    throw new Error('unsupported-format: empty DSH session file')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  if (isZstdMagicAt(buf, 0)) {
    const decompressed = decompressZstdMultiFrame(buf, options?.maxOutputBytes)
    return decoder.decode(decompressed)
  }
  if (options?.requireZstd) {
    throw new Error('unsupported-format: expected Zstd-compressed DSH session file')
  }
  if (!startsWithJsonObject(buf)) {
    throw new Error('unsupported-format: unrecognized DSH session file header')
  }
  const maxOutputBytes = options?.maxOutputBytes ?? SESSION_SNAPSHOT_MAX_BYTES
  if (buf.length > maxOutputBytes) {
    throw new Error('capacity-exceeded: decompressed DSH session exceeds byte budget')
  }
  return decoder.decode(buf)
}
