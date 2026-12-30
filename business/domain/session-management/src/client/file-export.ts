// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'

export interface LocalSourceFile {
  path: string
  stamp: string
  size: number
  mtimeMs: number
}

const stamp = (s: Stats) => createHash('sha256').update(JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs])).digest('hex')

export async function localSourceFile(path: string): Promise<LocalSourceFile> {
  for (const directory of [dirname(path), dirname(dirname(path))]) {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('permission-denied: unsafe source directory')
    await assertOwnedPathPermissions(directory)
  }
  const canonical = await realpath(path)
  const info = await lstat(path)
  if (canonical !== path || !info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 512 * 1024 * 1024) {
    throw new Error('unsupported-source: unsafe or oversized session file')
  }
  await assertOwnedPathPermissions(path)
  return { path: canonical, stamp: stamp(info), size: info.size, mtimeMs: info.mtimeMs }
}
