// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, open } from 'node:fs/promises'
const limit = 256 * 1024

export function assertNativeFileSize(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > limit) {
    throw new Error('保存后配置文件将超过 256 KiB，请减少内容后再保存。')
  }
}
export async function checkedDirectory(path: string, create = false): Promise<boolean> {
  let info
  try { info = await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!create) return false
    await mkdir(path, { mode: 0o700 }); info = await lstat(path)
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Native configuration directory must be a real directory')
  return true
}

export async function readBoundedBytes(path: string): Promise<Buffer | undefined> {
  let info
  try { info = await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw new Error('Native configuration file is not a regular file or exceeds the size limit')
  const file = await open(path, 'r')
  try {
    const actual = await file.stat()
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > limit) throw new Error('Native configuration file changed while opening')
    const buffer = Buffer.alloc(limit + 1)
    let size = 0
    while (size < buffer.length) {
      const result = await file.read(buffer, size, buffer.length - size, size)
      if (!result.bytesRead) break
      size += result.bytesRead
    }
    if (size > limit) throw new Error('Native configuration file exceeds the size limit')
    const after = await file.stat()
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) throw new Error('Native configuration file changed while reading')
    return buffer.subarray(0, size)
  } finally { await file.close() }
}

export async function readBoundedFile(path: string): Promise<string | undefined> {
  const bytes = await readBoundedBytes(path)
  return bytes === undefined ? undefined : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}
