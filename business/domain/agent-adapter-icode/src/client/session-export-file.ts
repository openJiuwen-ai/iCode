// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { link, lstat, open, unlink, type FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export async function openSessionExportFile(path: string): Promise<FileHandle> {
  if (process.platform !== 'win32') return open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('permission-denied: unsafe session file')
  const pinned = join(dirname(path), `.teams-export-${randomUUID()}.snapshot`)
  await link(path, pinned)
  let file: FileHandle | undefined, detached = false
  try {
    file = await open(pinned, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await file.stat(), entry = await lstat(pinned)
    if (!info.isFile() || entry.isSymbolicLink() || entry.dev !== info.dev || entry.ino !== info.ino
      || before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size || before.mtimeMs !== info.mtimeMs) {
      throw new Error('source-checkpoint-unavailable: session changed while opening export')
    }
    await unlink(pinned); detached = true
    return file
  } catch (error) {
    const failures: unknown[] = [error]
    try { await file?.close() } catch (closeError) { failures.push(closeError) }
    if (!detached) try { await unlink(pinned) } catch (cleanupError) { failures.push(cleanupError) }
    if (failures.length > 1) throw new AggregateError(failures, 'Session export open and cleanup failed')
    throw error
  }
}
