// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'

const metadata = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')

export async function launchFileIdentity(path: string): Promise<string[]> {
  const target = await realpath(path)
  if (!(await stat(target)).isFile()) throw new Error('Agent launch target is not a regular file')
  const file = await open(target, 'r')
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw new Error('Agent launch target is not a regular file')
    const hash = createHash('sha256')
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Agent launch target exceeds the readable size limit')
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, end: Math.max(0, Number(before.size) - 1) })) hash.update(chunk)
    const after = await file.stat({ bigint: true })
    const current = await stat(target, { bigint: true })
    if (metadata(before) !== metadata(after) || metadata(after) !== metadata(current) || await realpath(path) !== target) {
      throw new Error('Agent launch target changed while reading its identity')
    }
    return [target, String(before.dev), String(before.ino), String(before.size), String(before.mtimeNs), hash.digest('hex')]
  } finally { await file.close() }
}
