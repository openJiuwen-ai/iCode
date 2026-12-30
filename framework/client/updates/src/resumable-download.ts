// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash,randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat,mkdir,open,readdir } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import { atomicRemoveIfPresent, atomicRename } from '../../../shared/atomic-file/atomic-file.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { ClientDownloadCapabilityError,ClientDownloadInterruptedError,clientUpdateDownloadBudget } from '../contracts/client-updates.js'

const maximumArtifactSize = clientUpdateDownloadBudget.maximumArtifactBytes
const pending = new Map<string, Promise<void>>()

export class ArtifactIntegrityError extends Error {}

const networkCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNABORTED',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'])
const interruptedHttpStatuses = new Set([408, 502, 503, 504])
function responseFailure(status: number): Error {
  const message = `update artifact download failed (${status})`
  if (status === 403 || status === 410) return new ClientDownloadCapabilityError(message)
  return interruptedHttpStatuses.has(status) ? new ClientDownloadInterruptedError(message) : new Error(message)
}
function checkCancellation(signal: AbortSignal): void {
  if (signal.aborted) throw new ClientDownloadInterruptedError('update artifact transfer aborted', { cause: signal.reason })
}
function interrupted(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return new ClientDownloadInterruptedError('update artifact transfer aborted', { cause: error })
  let cause = error
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    if (networkCodes.has(String((cause as NodeJS.ErrnoException).code))) {
      return new ClientDownloadInterruptedError(`update artifact transfer interrupted: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    cause = (cause as Error).cause
  }
  return error
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT' }

export function checkDownloadIdentity(release: ReleaseManifest): number {
  if (!/^[a-f0-9]{64}$/.test(release.sha256) || !Number.isSafeInteger(release.size)
    || release.size! < 1 || release.size! > maximumArtifactSize) throw new ArtifactIntegrityError('invalid update download identity or size')
  return release.size!
}

export async function readBoundedArtifactBody(response: Response, maximumBytes: number, declaredSize?: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > maximumArtifactSize) throw new ArtifactIntegrityError('invalid update download limit')
  if (!response.body) throw new Error('update artifact download has no body')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maximumBytes || declaredSize !== undefined && size > declaredSize) throw new ArtifactIntegrityError('update artifact exceeds declared size or download limit')
    chunks.push(Buffer.from(chunk))
  }
  if (declaredSize !== undefined && size !== declaredSize) throw new ArtifactIntegrityError('update artifact size mismatch')
  return Buffer.concat(chunks)
}

export async function downloadArtifactBytes(release: ReleaseManifest, signal?: AbortSignal): Promise<Buffer> {
  const frozen = { ...release }
  if (frozen.size !== undefined) checkDownloadIdentity(frozen)
  else if (!/^[a-f0-9]{64}$/i.test(frozen.sha256)) throw new ArtifactIntegrityError('invalid update download identity')
  const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000)
  let response: Response
  try { response = await fetch(checkedArtifactDownloadUrl(frozen.artifact), { redirect: 'error', signal: abort }) }
  catch (error) { throw interrupted(error, abort) }
  if (!response.ok) {
    await response.body?.cancel()
    throw responseFailure(response.status)
  }
  let artifact: Buffer
  try { artifact = await readBoundedArtifactBody(response, maximumArtifactSize, frozen.size) }
  catch (error) { throw interrupted(error, abort) }
  if (createHash('sha256').update(artifact).digest('hex') !== frozen.sha256.toLowerCase()) throw new ArtifactIntegrityError('update artifact identity mismatch')
  return artifact
}

async function directory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid update download directory')
}

async function verify(file: string, release: ReleaseManifest): Promise<boolean> {
  let info
  try { info = await lstat(file) }
  catch (error) { if (missing(error)) return false; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.size !== release.size) throw new Error('invalid retained update download size or file')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size !== release.size) throw new Error('invalid retained update download size or file')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    if (hash.digest('hex') !== release.sha256) throw new ArtifactIntegrityError('retained update artifact identity mismatch')
    return true
  } finally { await handle.close() }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

async function claimPartial(path: string, size: number): Promise<string> {
  const active = join(path, `active-${size}-${process.pid}-${randomUUID()}`)
  const entries = await readdir(path)
  for (const name of entries.sort()) {
    const idle = /^partial-(\d+)-[a-f0-9-]+$/.exec(name)
    const running = /^active-(\d+)-(\d+)-[a-f0-9-]+$/.exec(name)
    if (!idle && !running) continue
    if (Number((idle ?? running)![1]) !== size) throw new Error('retained update partial size identity mismatch')
    if (running && processExists(Number(running[2]))) continue
    try { await atomicRename(join(path, name), active); return active }
    catch (error) { if (!missing(error)) throw error }
  }
  const handle = await open(active, 'wx', 0o600)
  await handle.close()
  return active
}

function contentLength(response: Response, expected: number): void {
  const value = response.headers.get('content-length')
  if (value !== null && (!/^\d+$/.test(value) || Number(value) !== expected)) throw new Error('update artifact Content-Length does not match frozen size')
  const encoding = response.headers.get('content-encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('update artifact must use identity content encoding')
}

async function receive(path: string, release: ReleaseManifest, signal: AbortSignal): Promise<string> {
  const size = checkDownloadIdentity(release)
  const file = join(path, 'artifact')
  if (await verify(file, release)) return file
  const partial = await claimPartial(path, size)
  let retainPartial = true
  let primaryError: unknown
  try {
    const info = await lstat(partial)
    if (!info.isFile() || info.isSymbolicLink() || info.size > size) throw new Error('invalid retained update partial')
    if (info.size < size) {
      const offset = info.size
      let response: Response
      try {
        response = await fetch(checkedArtifactDownloadUrl(release.artifact), {
          redirect: 'error', signal,
          headers: { 'accept-encoding': 'identity', ...(offset ? { range: `bytes=${offset}-` } : {}) },
        })
      } catch (error) { throw interrupted(error, signal) }
      let append = false
      try {
        if (response.status === 206 && offset) {
          const range = response.headers.get('content-range')
          if (range !== `bytes ${offset}-${size - 1}/${size}`) throw new Error('update artifact Content-Range does not match retained partial')
          contentLength(response, size - offset)
          append = true
        } else if (response.status === 200) {
          if (response.headers.has('content-range')) throw new Error('unexpected update artifact Content-Range')
          contentLength(response, size)
        } else throw responseFailure(response.status)
        if (!response.body) throw new Error('update artifact download has no body')
      } catch (error) { await response.body?.cancel(); throw error }
      const reader = response.body!.getReader()
      let handle
      try { handle = await open(partial, constants.O_WRONLY | constants.O_NOFOLLOW) }
      catch (error) {
        try { await reader.cancel() } catch (cleanup) { throw new AggregateError([error, cleanup], 'update artifact file open and response cleanup failed') }
        finally { reader.releaseLock() }
        throw error
      }
      let received = append ? offset : 0, readFailed = false
      try {
        if (!append) { await handle.truncate(0); await handle.sync() }
        for (;;) {
          let next: ReadableStreamReadResult<Uint8Array>
          try { next = await reader.read() }
          catch (error) { readFailed = true; throw interrupted(error, signal) }
          if (next.done) break
          const chunk = next.value
          checkCancellation(signal)
          if (received + chunk.length > size) throw new ArtifactIntegrityError('update artifact exceeds frozen size')
          let written = 0
          while (written < chunk.length) {
            const result = await handle.write(chunk, written, chunk.length - written, received + written)
            if (!result.bytesWritten) throw new Error('update artifact write made no progress')
            written += result.bytesWritten
          }
          received += chunk.length
          await handle.sync()
        }
        if (received !== size) throw new ClientDownloadInterruptedError('update artifact download ended before frozen size')
      } catch (error) {
        if (!readFailed) {
          try { await reader.cancel() }
          catch (cleanup) { throw new AggregateError([error, cleanup], 'update artifact transfer and response cleanup failed') }
        }
        throw error
      } finally { reader.releaseLock(); try { await handle.sync() } finally { await handle.close() } }
    }
    checkCancellation(signal)
    try { await verify(partial, release) }
    catch (error) {
      if (error instanceof ArtifactIntegrityError) {
        await atomicRemoveIfPresent(partial)
        retainPartial = false
      }
      throw error
    }
    if (await verify(file, release)) {
      await atomicRemoveIfPresent(partial)
    } else await atomicRename(partial, file)
    retainPartial = false
    return file
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (retainPartial) {
      const parked = join(path, `partial-${size}-${randomUUID()}`)
      if (primaryError === undefined) {
        await atomicRename(partial, parked)
      } else {
        try {
          await atomicRename(partial, parked)
        } catch (cleanupError) {
          if (primaryError && typeof primaryError === 'object') {
            (primaryError as { cleanupError?: unknown }).cleanupError = cleanupError
          }
        }
      }
    }
  }
}

export async function downloadArtifactFile(root: string, release: ReleaseManifest, signal?: AbortSignal): Promise<string> {
  const frozen = { ...release }
  checkDownloadIdentity(frozen)
  const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000)
  checkCancellation(abort)
  checkedArtifactDownloadUrl(frozen.artifact)
  const path = resolve(root, 'update-downloads', 'artifacts', frozen.sha256)
  const previous = pending.get(path)
  const operation = (async () => {
    if (previous) await previous
    checkCancellation(abort)
    await directory(resolve(root, 'update-downloads'))
    await directory(resolve(root, 'update-downloads', 'artifacts'))
    await directory(path)
    return receive(path, frozen, abort)
  })()
  const clear = () => { if (pending.get(path) === completion) pending.delete(path) }
  const completion = operation.then(clear, clear)
  pending.set(path, completion)
  return operation
}
