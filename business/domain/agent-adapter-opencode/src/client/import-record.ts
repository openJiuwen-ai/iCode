// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, canonical(v)]),
    )
  }
  return value
}

export const importDigest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')

async function writeRecord(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}`
  try {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(value))
      await file.sync()
    } finally {
      await file.close()
    }
    await protectPrivatePath(temp)
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

async function readRecord<T>(path: string, maxBytes: number): Promise<T | undefined> {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await file.stat()
    const entry = await lstat(path)
    if (!info.isFile() || entry.isSymbolicLink() || entry.dev !== info.dev || entry.ino !== info.ino || info.size > maxBytes) {
      throw new Error('unsafe-path: invalid private import receipt')
    }
    await assertOwnedPathPermissions(path, true)
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat()
    if (offset !== info.size || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      throw new Error('Private import receipt changed while reading')
    }
    const value: unknown = JSON.parse(buffer.subarray(0, offset).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid native import receipt object')
    }
    return value as T
  } finally {
    await file.close()
  }
}

const accessTurns = new Map<string, Promise<unknown>>()

async function serialized<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const prior = accessTurns.get(path)
  const pending = (async () => {
    if (prior) await Promise.allSettled([prior])
    return operation()
  })()
  accessTurns.set(path, pending)
  try {
    return await pending
  } finally {
    if (accessTurns.get(path) === pending) accessTurns.delete(path)
  }
}

export function saveImportRecord(path: string, value: unknown): Promise<void> {
  return serialized(path, () => writeRecord(path, value))
}

export function readImportRecord<T>(path: string, maxBytes = 65536): Promise<T | undefined> {
  return serialized(path, () => readRecord<T>(path, maxBytes))
}

export function removeImportRecord(path: string): Promise<void> {
  return serialized(path, () => rm(path, { force: true }))
}
