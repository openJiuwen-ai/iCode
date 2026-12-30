// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'

export async function writeSessionJsonLine(path: string, record: object) {
  const staged = path + '.' + randomUUID()
  try {
    const file = await open(staged, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(record) + '\n')
      await file.sync()
    } finally { await file.close() }
    await rename(staged, path)
  } finally { await rm(staged, { force: true }) }
}
