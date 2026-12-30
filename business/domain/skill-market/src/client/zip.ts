// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { inflateRawSync } from 'node:zlib'

export interface ZipEntry { path: string; content: Buffer }

const maxEntries = 512
const maxEntryBytes = 100 * 1024 * 1024
const centralSignature = 0x02014b50
const localSignature = 0x04034b50

export function unzipEntries(archive: Buffer): ZipEntry[] {
  let end = -1
  for (let at = archive.length - 22; at >= 0 && at >= archive.length - 22 - 65_536; at--) {
    if (archive.readUInt32LE(at) === 0x06054b50) { end = at; break }
  }
  if (end < 0) throw new Error('制品不是有效的 zip 文件')
  const entries = archive.readUInt16LE(end + 10)
  let offset = archive.readUInt32LE(end + 16)
  if (offset === 0xffffffff || entries === 0xffff) throw new Error('暂不支持 zip64 中央目录偏移的制品')
  const result: ZipEntry[] = []
  let total = 0
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== centralSignature) throw new Error('zip 中央目录损坏')
    const flags = archive.readUInt16LE(offset + 8)
    const method = archive.readUInt16LE(offset + 10)
    let compressedSize = archive.readUInt32LE(offset + 20)
    let uncompressedSize = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const commentLength = archive.readUInt16LE(offset + 32)
    let local = archive.readUInt32LE(offset + 42)
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength)
    const extra = archive.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength)
    for (let cursor = 0; cursor + 4 <= extra.length;) {
      const size = extra.readUInt16LE(cursor + 2)
      if (extra.readUInt16LE(cursor) === 0x0001) {
        let at = cursor + 4
        const read64 = () => Number(extra.readBigUInt64LE(at))
        if (uncompressedSize === 0xffffffff) { uncompressedSize = read64(); at += 8 }
        if (compressedSize === 0xffffffff) { compressedSize = read64(); at += 8 }
        if (local === 0xffffffff) { local = read64(); at += 8 }
      }
      cursor += 4 + size
    }
    if (flags & 0x0001) throw new Error('不支持加密的 zip 制品')
    if (name.endsWith('/')) { offset += 46 + nameLength + extraLength + commentLength; continue }
    if (method !== 0 && method !== 8) throw new Error(`不支持 zip 压缩方法 ${method}`)
    if (uncompressedSize > maxEntryBytes || compressedSize > maxEntryBytes) throw new Error('zip 条目超过大小限制')
    total += uncompressedSize
    if (total > maxEntryBytes) throw new Error('zip 制品解压总量超过大小限制')
    if (result.length >= maxEntries) throw new Error('zip 制品文件数超过限制')
    if (local + 30 > archive.length || archive.readUInt32LE(local) !== localSignature) throw new Error('zip 本地头损坏')
    const localNameLength = archive.readUInt16LE(local + 26)
    const localExtraLength = archive.readUInt16LE(local + 28)
    const start = local + 30 + localNameLength + localExtraLength
    const data = archive.subarray(start, start + compressedSize)
    const content = method === 0 ? Buffer.from(data.subarray(0, uncompressedSize)) : inflateRawSync(data)
    if (content.length !== uncompressedSize) throw new Error(`zip 条目损坏：${name}`)
    result.push({ path: name, content })
    offset += 46 + nameLength + extraLength + commentLength
  }
  if (!result.length) throw new Error('zip 制品不含文件')
  return result
}
