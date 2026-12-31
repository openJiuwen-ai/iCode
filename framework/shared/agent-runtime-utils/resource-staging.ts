// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

export async function reclaimUncommittedResourceStages(parent: string): Promise<void> {
  try {
    const stat = await lstat(parent)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('资源暂存父目录归属不符，已保留现场')
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  async function verify(path: string): Promise<void> {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('资源暂存目录被替换，已保留现场')
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name), value = await lstat(child)
      if (value.isSymbolicLink()) throw new Error('资源暂存目录包含链接，已保留现场')
      if (value.isDirectory()) await verify(child)
      else if (!value.isFile() || value.nlink !== 1) throw new Error('资源暂存文件归属不符，已保留现场')
    }
  }
  for (const name of await readdir(parent)) if (/^\.part-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name)) {
    const path = join(parent, name)
    await verify(path)
    await rm(path, { recursive: true })
  }
}
