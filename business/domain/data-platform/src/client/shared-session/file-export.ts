// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import { constants } from 'node:fs'
import { open, lstat, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import type { StagedExporter, LocalSourceFile } from './queue.js'
const metrics = { scans: 0, pageReads: 0, bytesRead: 0, metadataScans: 0, metadataBytesRead: 0 }
export const sourceReadStats = () => ({ ...metrics })
export const recordMetadataScan = (bytes: number) => { metrics.metadataScans++; metrics.metadataBytesRead += bytes }
const stamp = (s: Stats) => createHash('sha256').update(JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs])).digest('hex')
export async function localSourceFile(path: string): Promise<LocalSourceFile> {
  for (const directory of [dirname(path), dirname(dirname(path))]) { const info = await lstat(directory); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('permission-denied: unsafe source directory'); await assertOwnedPathPermissions(directory) }
  const canonical = await realpath(path), info = await lstat(path)
  if (canonical !== path || !info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 512 * 1024 * 1024) throw new Error('unsupported-source: unsafe or oversized session file')
  await assertOwnedPathPermissions(path)
  return { path: canonical, stamp: stamp(info), size: info.size, mtimeMs: info.mtimeMs }
}
export function stagedFileExport(source: LocalSourceFile, authorize?: () => boolean): StagedExporter {
  return {
    async open() { if (authorize?.() === false) throw new Error('collection-consent-revoked'); metrics.scans++; return { handle: source.stamp } },
    async read(handle, offset) {
      if (authorize?.() === false) throw new Error('collection-consent-revoked')
      if (handle !== source.stamp || offset < 0 || offset >= source.size) throw new Error('Invalid local source cursor')
      const file = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        if (stamp(await file.stat()) !== source.stamp) throw new Error('source-checkpoint-unavailable: native saved state changed during capture')
        const bytes = Buffer.alloc(Math.min(1024 * 1024, source.size - offset)), result = await file.read(bytes, 0, bytes.length, offset)
        metrics.pageReads++; metrics.bytesRead += result.bytesRead
        if (authorize?.() === false) throw new Error('collection-consent-revoked')
        if (result.bytesRead !== bytes.length || stamp(await file.stat()) !== source.stamp) throw new Error('source-checkpoint-unavailable: native saved state changed during capture')
        const done = offset + bytes.length === source.size
        return { bytes, done, ...(done ? { result: { sha256: '', sizeBytes: source.size, local: true as const, descriptor: { mode: 'full-stream' as const, format: '', checkpoint: '', branchId: '', selection: 'entire-session' as const, complete: true as const } } } : {}) }
      } finally { await file.close() }
    },
    async close() {},
  }
}
