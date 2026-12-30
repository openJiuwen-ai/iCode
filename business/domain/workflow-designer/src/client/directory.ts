// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DIRECTORY_ENTRY_LIMIT, isAbsolutePath, type DirectoryListing } from '../contract.js'

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`读取目录失败：${path}（${(error as Error).message}）`)
  }
}

export async function listDirectory(path?: string): Promise<DirectoryListing> {
  const requested = path ?? homedir()
  if (!isAbsolutePath(requested)) throw new Error(`目录必须是绝对路径：${requested}`)
  const directory = resolve(requested)
  const info = await lstatOrNull(directory)
  if (!info) throw new Error(`目录不存在：${directory}`)
  if (info.isSymbolicLink()) throw new Error(`目录不能是符号链接：${directory}`)
  if (!info.isDirectory()) throw new Error(`不是目录：${directory}`)

  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    throw new Error(`读取目录失败：${directory}（${(error as Error).message}）`)
  }
  const names = entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .map(entry => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const truncated = names.length > DIRECTORY_ENTRY_LIMIT
  const directories = (truncated ? names.slice(0, DIRECTORY_ENTRY_LIMIT) : names)
    .map(name => ({ name, path: join(directory, name) }))

  const parent = dirname(directory)
  return { path: directory, parent: parent === directory ? null : parent, directories, truncated }
}
