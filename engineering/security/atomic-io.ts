// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tempPath = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  const handle = await open(tempPath, 'w', 0o644)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tempPath, filePath)
  } catch (error) {
    try {
      await handle.close()
    } catch (closeError) {
      if ((closeError as NodeJS.ErrnoException).code !== 'EBADF') {
        throw closeError
      }
    }
    try {
      await unlink(tempPath)
    } catch (unlinkError) {
      if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw unlinkError
      }
    }
    throw error
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}
