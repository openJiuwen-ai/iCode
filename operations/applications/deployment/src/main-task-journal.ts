// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export async function mainTaskJournal(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.mode & 0o077) throw new Error('private deployment journal directory required')
  const file = (name: string) => {
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(name)) throw new Error('invalid deployment journal entry')
    return join(directory, `${name}.json`)
  }
  return {
    directory,
    async read<T>(name: string): Promise<T | undefined> {
      try {
        const path = file(name), info = await lstat(path)
        if (!info.isFile() || info.mode & 0o077) throw new Error('private deployment journal entry required')
        return JSON.parse(await readFile(path, 'utf8')) as T
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    },
    async save(name: string, value: unknown) {
      const destination = file(name), pending = `${destination}.${randomUUID()}.tmp`
      try {
        await writeFile(pending, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
        await rename(pending, destination)
      } finally { await rm(pending, { force: true }) }
    },
  }
}
