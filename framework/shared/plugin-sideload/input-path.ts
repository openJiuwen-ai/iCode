// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'

export async function findPluginInput(root: string, relative: string, kind: 'file' | 'directory' = 'file'): Promise<string | undefined> {
  if (typeof relative !== 'string' || !relative || /^[\\/]/.test(relative) || /[:\0]/.test(relative)) {
    throw new Error('invalid plugin input path')
  }
  const parts = relative.split(/[\\/]/).filter(part => part !== '' && part !== '.')
  if (!parts.length || parts.includes('..')) throw new Error('invalid plugin input path')
  let path = await realpath(root)
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    let info
    try {
      info = await lstat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const directory = index < parts.length - 1 || kind === 'directory'
    if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) {
      throw new Error(`plugin input must be a regular ${directory ? 'directory' : 'file'} without symbolic links: ${relative}`)
    }
  }
  return path
}

export async function firstExistingPluginInput(root: string, candidates: readonly (string | undefined)[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    const file = await findPluginInput(root, candidate)
    if (file) return file
  }
  return undefined
}
