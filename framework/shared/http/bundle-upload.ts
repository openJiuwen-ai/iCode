// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, rm, truncate } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { bundleUploadChunkLimit, bundleUploadLimit } from '../plugin-contracts/calls.js'

export const bundleUploadCommandHeader = 'x-icode-upload-command'
export const bundleUploadKeyHeader = 'x-icode-upload-key'
export const bundleUploadOffsetHeader = 'x-icode-upload-offset'

export const bundleUploadCommandLimit = 8192

export function checkedBundleUploadCommand(raw: string | string[] | undefined): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) throw new Error('invalid bundle upload command')
  if (raw.length > bundleUploadCommandLimit) {
    throw new Error(`上传命令头 ${bundleUploadCommandHeader} 过长（${raw.length} 字符，上限 ${bundleUploadCommandLimit}）：该头是 base64url(JSON)，请减少单次批量参数或分批上传`)
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('invalid bundle upload command')
  let value: unknown
  try { value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) }
  catch { throw new Error('invalid bundle upload command') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bundle upload command must be a JSON object')
  if (Object.hasOwn(value, 'filePath')) throw new Error('bundle upload command must not declare filePath')
  return value as Record<string, unknown>
}

export function checkedBundleUploadKey(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string' || !/^[0-9a-f]{32,64}$/.test(raw)) throw new Error('invalid bundle upload key')
  return raw
}

export function checkedBundleUploadOffset(raw: string | string[] | undefined): number {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) throw new Error('invalid bundle upload offset')
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error('invalid bundle upload offset')
  return value
}

export interface StagedBundleUpload { path: string; size: number }

export class BundleUploadError extends Error {
  constructor(readonly status: 404 | 409 | 413, message: string, readonly received?: number) { super(message) }
}

const stagedPath = (directory: string, key: string) => join(directory, `${key}.bin`)

export async function stageBundleUpload(request: IncomingMessage, directory: string, limit = bundleUploadLimit): Promise<StagedBundleUpload> {
  const tooLarge = (size: number) => new RangeError(`bundle upload ${size} bytes exceeds bundle upload limit ${limit} bytes`)
  if (Number(request.headers['content-length'] ?? 0) > limit) throw tooLarge(Number(request.headers['content-length']))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const destination = join(directory, `${randomUUID()}.bin`)
  const temporary = `${destination}.${randomUUID()}.tmp`
  let file: Awaited<ReturnType<typeof open>> | undefined
  let size = 0
  try {
    file = await open(temporary, 'wx', 0o600)
    for await (const value of request.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
      size += chunk.length
      if (size > limit) throw tooLarge(size)
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset)
        if (!bytesWritten) throw new Error('bundle upload staging write made no progress')
        offset += bytesWritten
      }
    }
    await file.sync()
    await file.close()
    file = undefined
    await rename(temporary, destination)
    return { path: destination, size }
  } catch (error) {
    await file?.close()
    await rm(temporary, { force: true })
    throw error
  }
}

const chunkAppends = new Map<string, Promise<void>>()
async function withChunkAppend<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = chunkAppends.get(path) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => held)
  chunkAppends.set(path, tail)
  await previous
  try { return await action() }
  finally {
    release()
    if (chunkAppends.get(path) === tail) chunkAppends.delete(path)
  }
}

export async function stageBundleUploadChunk(
  request: IncomingMessage, directory: string, key: string, offset: number,
  limits: { chunkLimit?: number, totalLimit?: number } = {},
): Promise<{ received: number }> {
  const chunkLimit = limits.chunkLimit ?? bundleUploadChunkLimit
  const totalLimit = limits.totalLimit ?? bundleUploadLimit
  const declaredHeader = request.headers['content-length']
  const declared = typeof declaredHeader === 'string' ? Number(declaredHeader) : undefined
  if (declared !== undefined && declared > chunkLimit) throw new BundleUploadError(413, `bundle upload chunk ${declared} bytes exceeds chunk limit ${chunkLimit} bytes`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = stagedPath(directory, key)
  return withChunkAppend(path, async () => {
    const staged = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (staged && !staged.isFile()) throw new BundleUploadError(409, `bundle upload staging for key ${key} is not a regular file`, 0)
    const size = staged ? Number(staged.size) : 0
    if (size !== offset) {
      throw new BundleUploadError(409, `bundle upload chunk offset ${offset} does not match received ${size}`, size)
    }
    if (declared !== undefined && size + declared > totalLimit) {
      await rm(path, { force: true })
      throw new BundleUploadError(413, `bundle upload ${size + declared} bytes exceeds bundle upload limit ${totalLimit} bytes`)
    }
    let file: Awaited<ReturnType<typeof open>> | undefined
    let received = size
    try {
      file = await open(path, 'a', 0o600)
      for await (const value of request.iterator({ destroyOnReturn: false })) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        received += chunk.length
        if (received - size > chunkLimit) throw new BundleUploadError(413, `bundle upload chunk ${received - size} bytes exceeds chunk limit ${chunkLimit} bytes`)
        if (received > totalLimit) throw new BundleUploadError(413, `bundle upload ${received} bytes exceeds bundle upload limit ${totalLimit} bytes`)
        for (let position = 0; position < chunk.length;) {
          const { bytesWritten } = await file.write(chunk, position, chunk.length - position)
          if (!bytesWritten) throw new Error('bundle upload chunk write made no progress')
          position += bytesWritten
        }
      }
      await file.sync()
      await file.close()
      file = undefined
      return { received }
    } catch (error) {
      await file?.close()
      if (error instanceof BundleUploadError && error.status === 413 && received > totalLimit) await rm(path, { force: true })
      else if (size) await truncate(path, size)
      else await rm(path, { force: true })
      throw error
    }
  })
}

export async function assembledBundleUpload(directory: string, key: string, limit = bundleUploadLimit): Promise<StagedBundleUpload> {
  const path = stagedPath(directory, key)
  const staged = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!staged || !staged.isFile()) throw new BundleUploadError(404, 'bundle upload staging is missing for this key')
  const size = Number(staged.size)
  if (size > limit) {
    await rm(path, { force: true })
    throw new BundleUploadError(413, `bundle upload ${size} bytes exceeds bundle upload limit ${limit} bytes`)
  }
  return { path, size }
}

export async function discardBundleUploadChunk(directory: string, key: string): Promise<boolean> {
  const path = stagedPath(directory, key)
  try { await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  await rm(path, { force: true })
  return true
}

export const bundleUploadStaleMs = 60 * 60 * 1000

export async function sweepBundleUploads(directory: string, now = Date.now(), staleMs = bundleUploadStaleMs): Promise<number> {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:bin|tmp)$/.test(entry.name)) continue
    const path = join(directory, entry.name)
    let modified
    try { modified = (await lstat(path)).mtimeMs }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (now - modified < staleMs) continue
    await rm(path, { force: true })
    removed++
  }
  return removed
}
