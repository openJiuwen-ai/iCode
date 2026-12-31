// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeLocal } from '../../observability/telemetry/src/observe-local.js'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sha256 } from './src/releases.js'

export async function archiveClientArtifact(directory: string, bytes: Buffer, expectedDigest: string): Promise<void> {
  return observeLocal(dirname(directory), 'client.artifact.archive', {}, async operation => {
  if (sha256(bytes) !== expectedDigest) throw new Error('client artifact sha256 mismatch')
  await mkdir(directory, { recursive: true })
  const target = join(directory, expectedDigest)
  const temporary = join(directory, `.upload-${randomUUID()}`)
  let reused = false
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o644 })
    try {
      await link(temporary, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (sha256(await readFile(target)) !== expectedDigest) throw new Error('corrupt public client artifact')
      reused = true
    }
  } finally { await rm(temporary, { force: true }) }
  operation.event('client.artifact.archived', { sha256: expectedDigest, size: bytes.length, reused })
  })
}
