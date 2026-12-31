// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createReadStream } from 'node:fs'
import { addAbortSignal, PassThrough, Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { decode, decodeLongPath } from 'tar-stream/headers.js'

export interface TarMember {
  path: string
  directory: boolean
  mode: number
  mtime: Date
  size: number
}

export interface TarLimits {
  label: string
  maxEntries?: number
  maxPathComponents?: number
  maxExtractedBytes?: number
  maxDecodedBytes?: number
  maxFileBytes?: number
  maxMetadataBytes?: number
  canonical?: boolean
  portable?: boolean
  requireGzip?: boolean
  signal?: AbortSignal
}

const MiB = 1024 * 1024

function paxFields(bytes: Buffer) {
  const values = new Map<string, string>()
  while (bytes.length) {
    const space = bytes.indexOf(32)
    const length = Number(bytes.toString('utf8', 0, space))
    if (space < 1 || !Number.isSafeInteger(length) || length <= space + 3 || length > bytes.length
      || String(length) !== bytes.toString('utf8', 0, space) || bytes[length - 1] !== 10) throw new Error('invalid archive PAX record')
    const record = bytes.toString('utf8', space + 1, length - 1)
    const separator = record.indexOf('=')
    const key = record.slice(0, separator)
    if (separator <= 0 || values.has(key) || key.startsWith('GNU.sparse') || key === 'linkpath') throw new Error('invalid archive PAX field')
    values.set(key, record.slice(separator + 1))
    bytes = bytes.subarray(length)
  }
  return values
}

function checkedPath(raw: string, directory: boolean, limits: TarLimits) {
  const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw
  const parts = name.split('/')
  if (name === '.' && directory && !limits.canonical) return '.'
  if (!name || name.length > (limits.portable ? 1024 : 4096) || parts.length > (limits.portable ? 64 : 256)
    || parts.some(part => !part || part === '..' || limits.canonical && part === '.' || /[\\:\0\ufffd]/u.test(part)
      || (limits.portable || process.platform === 'win32') && (Buffer.byteLength(part) > 255 || /[<>"|?*\p{Cc}]/u.test(part)
        || /[. ]$/.test(part) || /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)))) {
    throw new Error(`${limits.label} invalid archive member: archive path escapes root or is unsafe: ${name}`)
  }
  const path = parts.filter(part => part !== '.').join('/')
  if (!path) throw new Error('invalid archive member')
  return path
}

interface PathNode {
  name: string
  explicit: boolean
  children?: Map<string, PathNode>
}

function pathIndex(label: string, maxPathComponents: number) {
  const root = new Map<string, PathNode>()
  let nodes = 0
  return (name: string, directory: boolean) => {
    let children = root
    const parts = name.split('/')
    for (const [index, part] of parts.entries()) {
      const key = part.normalize('NFC').toUpperCase()
      const existing = children.get(key)
      const explicit = index === parts.length - 1
      if (existing && (existing.name !== part || !existing.children || explicit && (existing.explicit || !directory))) {
        throw new Error(`${label} duplicate archive member or conflicting archive path: ${name}`)
      }
      const node = existing ?? { name: part, explicit, children: directory || !explicit ? new Map<string, PathNode>() : undefined }
      if (explicit) node.explicit = true
      if (!existing) {
        if (++nodes > maxPathComponents) throw new Error(`${label} archive has too many path components`)
        children.set(key, node)
      }
      if (node.children) children = node.children
    }
  }
}

export function tarReader(limits: TarLimits) {
  const { label, maxEntries = 20_000, maxExtractedBytes = 512 * MiB, maxDecodedBytes = maxExtractedBytes + 32 * MiB,
    maxMetadataBytes = MiB, maxFileBytes = maxExtractedBytes, maxPathComponents = 500_000 } = limits
  if (![maxEntries, maxPathComponents, maxExtractedBytes, maxDecodedBytes, maxMetadataBytes, maxFileBytes].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('invalid archive limits')
  }
  const register = pathIndex(label, maxPathComponents)
  let entries = 0, extractedBytes = 0, decoded = 0, remaining = 0, padding = 0, zeroBlocks = 0, extensions = 0
  let pending: Buffer = Buffer.alloc(0)
  let metadata: { type: string; bytes: Buffer } | undefined
  let nextName: string | undefined, nextSize: number | undefined, nextMtime: Date | undefined
  let extended = false

  function* push(chunk: Buffer): Generator<TarMember | Buffer> {
    if ((decoded += chunk.length) > maxDecodedBytes) throw new Error(`${label} unpacked archive exceeds byte budget`)
    let data = pending.length ? Buffer.concat([pending, chunk]) : chunk
    pending = Buffer.alloc(0)
    while (data.length) {
      limits.signal?.throwIfAborted()
      if (remaining) {
        const bytes = data.subarray(0, remaining)
        data = data.subarray(bytes.length)
        if (metadata) bytes.copy(metadata.bytes, metadata.bytes.length - remaining)
        remaining -= bytes.length
        if (metadata) {
          if (remaining) continue
          if (metadata.type === 'gnu-long-path') nextName = decodeLongPath(metadata.bytes, 'utf-8')
          else {
            const fields = paxFields(metadata.bytes)
            if (metadata.type === 'pax-global-header' && (fields.has('path') || fields.has('size'))) throw new Error('invalid archive global PAX fields')
            nextName = fields.get('path')
            const mtime = fields.get('mtime')
            if (mtime !== undefined && metadata.type !== 'pax-global-header') {
              nextMtime = new Date(Number(mtime) * 1000)
              if (!/^-?\d+(?:\.\d+)?$/.test(mtime) || !Number.isFinite(nextMtime.getTime())) throw new Error('invalid archive PAX mtime')
            }
            const size = fields.get('size')
            if (size !== undefined) {
              if (!/^\d+$/.test(size)) throw new Error('invalid archive PAX size')
              nextSize = Number(size)
            }
          }
          metadata = undefined
        } else yield bytes
        continue
      }
      if (padding) {
        const skip = Math.min(padding, data.length)
        padding -= skip
        data = data.subarray(skip)
        continue
      }
      if (data.length < 512) break
      const block = data.subarray(0, 512)
      data = data.subarray(512)
      if (block.equals(emptyBlock)) {
        zeroBlocks++
        continue
      }
      if (zeroBlocks) throw new Error(`${label} unexpected member after archive end`)
      if (block[0] === 0x1f && block[1] === 0x8b) throw new Error(`${label} nested compression is not a tar archive`)
      const v7File = !limits.portable && (block[156] === 0 || block[156] === 48) && block.subarray(257).equals(emptyBlock.subarray(257))
      const header = decode(block, 'utf-8', v7File)
      if (!header || header.linkname || !Number.isSafeInteger(header.size) || header.size < 0) {
        throw new Error(`${label} invalid archive member or unsupported entry type`)
      }
      if (['gnu-long-path', 'pax-header', 'pax-global-header'].includes(header.type)) {
        if (extended || ++extensions > maxEntries + 1 || !header.size || header.size > maxMetadataBytes) throw new Error('invalid archive metadata')
        metadata = { type: header.type, bytes: Buffer.alloc(header.size) }
        extended = header.type !== 'pax-global-header'
        remaining = header.size
      } else {
        const directory = header.type === 'directory'
        const size = nextSize ?? header.size
        if (++entries > maxEntries) throw new Error(`${label} exceeds maximum entry count (${maxEntries})`)
        if ((directory ? size !== 0 || header.size !== 0 : header.type !== 'file') || header.name.includes('\\')) {
          throw new Error(`${label} invalid archive member or unsupported entry type: ${header.name}`)
        }
        if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes || (extractedBytes += size) > maxExtractedBytes) {
          throw new Error(`${label} archive member extracted size exceeds limit (${maxExtractedBytes} bytes) or byte budget`)
        }
        const path = checkedPath(nextName ?? header.name, directory, limits)
        register(path, directory)
        yield { path, directory, size, mode: header.mode & 0o777, mtime: nextMtime ?? header.mtime }
        extended = false
        nextName = nextSize = nextMtime = undefined
        remaining = size
      }
      padding = (512 - remaining % 512) % 512
    }
    pending = data
  }

  return { push, finish() {
    if (pending.length || remaining || padding || extended || zeroBlocks < 2) throw new Error(`${label} truncated archive or missing archive end`)
    return { entries, extractedBytes }
  } }
}

const emptyBlock = Buffer.alloc(512)

type WriteChunk = (chunk: Buffer) => void | Promise<void>
type VisitMember = (member: TarMember) => void | WriteChunk | Promise<void | WriteChunk>

export async function visitTar(source: string | Buffer | Readable, limits: TarLimits, visit: VisitMember) {
  const reader = tarReader(limits)
  const input = typeof source === 'string' ? createReadStream(source, { signal: limits.signal }) : Buffer.isBuffer(source) ? Readable.from([source]) : source
  if (limits.signal && typeof source !== 'string') addAbortSignal(limits.signal, input)
  const iterator = input[Symbol.asyncIterator]()
  let write: void | WriteChunk
  async function consume(chunk: Buffer) {
    for (const event of reader.push(chunk)) {
      if (Buffer.isBuffer(event)) await write?.(event)
      else write = await visit(event)
    }
  }
  try {
    let prefix: Buffer = Buffer.alloc(0)
    while (prefix.length < 2) {
      const next = await iterator.next()
      if (next.done) break
      prefix = prefix.length ? Buffer.concat([prefix, next.value]) : next.value
    }
    const gzip = prefix[0] === 0x1f && prefix[1] === 0x8b
    if (limits.requireGzip && !gzip) throw new Error(`${limits.label} requires a gzip archive`)
    const packed = Readable.from((async function* () {
      yield prefix
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    })())
    let writing: Promise<void> | undefined
    const sink = new Writable({
      write(chunk, _encoding, done) {
        writing = consume(chunk)
        writing.then(() => done(), done)
      },
      destroy(error, done) {
        if (writing) writing.then(() => done(error), done)
        else done(error)
      },
    })
    await pipeline(packed, gzip ? createGunzip() : new PassThrough(), sink, { signal: limits.signal })
    return reader.finish()
  } finally {
    input.destroy()
  }
}
