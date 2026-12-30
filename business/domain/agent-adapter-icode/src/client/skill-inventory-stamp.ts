// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

export async function skillPathStamp(path: string): Promise<string> {
  try {
    const info = await lstat(path, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return 'absent'
    throw error
  }
}

export async function skillsDirectoryStamp(root: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  const visit = async (path: string, depth: number, ancestors: Set<string>) => {
    signal?.throwIfAborted()
    const stamp = await skillPathStamp(path)
    hash.update(JSON.stringify([path, stamp]))
    if (stamp === 'absent') return
    const entry = await lstat(path)
    if (!entry.isDirectory() && !entry.isSymbolicLink()) return
    let directory = path
    if (entry.isSymbolicLink()) {
      if (depth > 2) return
      try { directory = await realpath(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hash.update('broken-link'); return
      }
      hash.update(JSON.stringify([directory, await skillPathStamp(directory)]))
      if (!(await lstat(directory)).isDirectory()) return
    }
    const actual = await realpath(directory)
    if (depth >= 5 || ancestors.has(actual)) return
    const next = new Set([...ancestors, actual])
    for (const name of (await readdir(directory)).sort()) await visit(join(directory, name), depth + 1, next)
  }
  await visit(root, 0, new Set())
  return hash.digest('hex')
}
