// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { inflateRawSync, crc32 } from 'node:zlib'
import { createHash } from 'node:crypto'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import { mcpArchiveMaximumBytes, mcpContentMaximumBytes, mcpMaximumFiles } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import type { McpContentFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

export function readMcpZip(bytes: Buffer): McpContentFile[] {
  if (bytes.length > mcpArchiveMaximumBytes || bytes.length < 22) throw new Error('压缩包超过 96 MiB 或内容不完整')
  let end = -1
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) { end = offset; break }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw new Error('不支持分卷或不完整 ZIP')
  const count = bytes.readUInt16LE(end + 10), start = bytes.readUInt32LE(end + 16), size = bytes.readUInt32LE(end + 12)
  if (count !== bytes.readUInt16LE(end + 8) || count === 65535 || !count || count > mcpMaximumFiles || start + size !== end) throw new Error('不支持 ZIP64 或压缩包文件数量、索引不合法')
  const paths = new Set<string>(), files: McpContentFile[] = [], ranges: Array<[number, number]> = []
  let offset = start, total = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 索引损坏')
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), checksum = bytes.readUInt32LE(offset + 16)
    const packed = bytes.readUInt32LE(offset + 20), unpacked = bytes.readUInt32LE(offset + 24), nameLength = bytes.readUInt16LE(offset + 28)
    const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    if (next > end || flags & 1 || ![0, 8].includes(method) || bytes.readUInt16LE(offset + 34)) throw new Error('ZIP 加密、压缩方式或分卷不受支持')
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength), path = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes)
    const directory = path.endsWith('/'), portable = directory ? path.slice(0, -1) : path
    if (!portableMcpPath(portable) || paths.has(portable.toLowerCase())) throw new Error('ZIP 路径不安全或大小写重名')
    paths.add(portable.toLowerCase())
    const mode = bytes.readUInt32LE(offset + 38) >>> 16, type = mode & 0o170000
    if (type && type !== (directory ? 0o040000 : 0o100000)) throw new Error('ZIP 不允许符号链接或特殊文件')
    const local = bytes.readUInt32LE(offset + 42)
    if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) throw new Error('ZIP 本地记录与索引不符')
    const localNameLength = bytes.readUInt16LE(local + 26), dataStart = local + 30 + localNameLength + bytes.readUInt16LE(local + 28), dataEnd = dataStart + packed
    if (!bytes.subarray(local + 30, local + 30 + localNameLength).equals(nameBytes) || dataEnd > start) throw new Error('ZIP 内容重叠、截断或文件名不一致')
    ranges.push([local, dataEnd]); offset = next
    if (directory) { if (unpacked || packed) throw new Error('ZIP 目录包含文件正文'); continue }
    if (unpacked > mcpContentMaximumBytes - total) throw new Error('解压后超过 128 MiB 限制')
    const compressed = bytes.subarray(dataStart, dataEnd)
    const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, mcpContentMaximumBytes - total) })
    if (content.length !== unpacked || crc32(content) !== checksum) throw new Error('ZIP 文件大小或校验码不符')
    total += content.length
    files.push({ path, content: content.toString('base64'), sha256: createHash('sha256').update(content).digest('hex'), ...(mode & 0o111 ? { executable: true } : {}) })
  }
  ranges.sort(([left], [right]) => left - right)
  for (let index = 1; index < ranges.length; index++) if (ranges[index]![0] < ranges[index - 1]![1]) throw new Error('ZIP 内容重叠')
  if (offset !== end || !files.length) throw new Error('ZIP 索引数量不符或没有程序文件')
  return files
}
