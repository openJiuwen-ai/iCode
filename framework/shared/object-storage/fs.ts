// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { link, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ObjectStorageError, type CreateDownloadAccess, type CreateUploadAccess, type DownloadCondition, type UploadCondition, type DownloadAccess, type StoredObjectStat, type UploadAccess } from '../plugin-contracts/object-storage.js'
import type { FsStoreConfig } from '../plugin-contracts/object-storage-deployment.js'
import { checkedContentMd5Base64, checkedDownloadCondition, checkedObjectContentType, checkedObjectKey, checkedUploadCondition } from '../plugin-validation/object-storage.js'
import type { StorageProvider } from './contracts.js'

export const fsStorageMaximumBytes = 20 * 1024 * 1024
interface Ticket { key: string; method: 'PUT' | 'GET'; expires: number; size?: number; contentType?: string; contentMd5Base64?: string; condition?: UploadCondition | DownloadCondition }
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status })
export class FsStorage implements StorageProvider {
  readonly capabilities = Object.freeze({ createOnlyUpload: true, matchChangeTagDownload: true })
  readonly id = randomUUID()
  private secret = randomBytes(32)
  private closed = false
  private active = new Set<Promise<void>>()
  private preparation?: Promise<{ root: string; identity: string }>
  private directory?: { root: string; identity: string }
  constructor(private config: FsStoreConfig, private origin: () => string) {}
  get root(): string {
    if (!this.directory) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Filesystem storage is not ready')
    return this.directory.root
  }
  get directoryIdentity(): string {
    if (!this.directory) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Filesystem storage is not ready')
    return this.directory.identity
  }
  async ready(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Filesystem storage is closing')
    this.preparation ??= (async () => {
      await mkdir(this.config.root, { recursive: true })
      const root = await realpath(this.config.root), info = await stat(root, { bigint: true })
      if (!info.isDirectory() || info.ino <= 0n) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Filesystem storage requires a stable directory identity')
      return { root, identity: `${info.dev}:${info.ino}` }
    })()
    const directory = await this.preparation
    signal.throwIfAborted()
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Filesystem storage is closing')
    this.directory = directory
  }
  private file(key: string) { return join(this.root, createHash('sha256').update(checkedObjectKey(key)).digest('hex') + '.json') }
  private async object(key: string): Promise<{ bytes: Buffer; contentType: string } | undefined> {
    const file = this.file(key)
    let info
    try { info = await stat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    if (!info.isFile() || info.size > Math.ceil(fsStorageMaximumBytes / 3) * 4 + 1024) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Invalid local object envelope')
    const object: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!object || typeof object !== 'object') throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Invalid local object metadata')
    const { bytesBase64, contentType } = object as Record<string, unknown>
    if (typeof bytesBase64 !== 'string') throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Invalid local object bytes')
    const bytes = Buffer.from(bytesBase64, 'base64')
    if (bytes.toString('base64') !== bytesBase64 || bytes.length > fsStorageMaximumBytes) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Invalid local object bytes')
    return { bytes, contentType: checkedObjectContentType(contentType) }
  }
  async stat(key: string, signal: AbortSignal): Promise<StoredObjectStat> {
    signal.throwIfAborted()
    const object = await this.object(key)
    signal.throwIfAborted()
    return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: createHash('sha256').update(object.bytes).digest('hex') } : { found: false }
  }
  private access(ticket: Ticket) {
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Filesystem storage is closing')
    const origin = this.origin()
    if (!origin) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Filesystem transfer endpoint is not listening')
    const payload = Buffer.from(JSON.stringify(ticket)).toString('base64url')
    const signature = createHmac('sha256', this.secret).update(payload).digest('base64url')
    return { key: ticket.key, url: `${origin}/storage/transfer?store=${this.id}&access=${payload}.${signature}`, expiresAt: new Date(ticket.expires).toISOString(), headers: {}, successStatuses: [200] }
  }
  async createUploadAccess(input: CreateUploadAccess, signal: AbortSignal): Promise<UploadAccess> {
    signal.throwIfAborted()
    if (input.sizeBytes > fsStorageMaximumBytes) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Filesystem transfers are limited to 20 MiB')
    const condition = checkedUploadCondition(input.condition)
    const contentMd5Base64 = checkedContentMd5Base64(input.contentMd5Base64)
    return {
      ...(condition ? { condition } : {}),
      ...this.access({ key: input.key, method: 'PUT', size: input.sizeBytes, contentType: input.contentType, ...(contentMd5Base64 ? { contentMd5Base64 } : {}), ...(condition ? { condition } : {}), expires: Date.now() + input.expiresInSeconds * 1000 }),
      method: 'PUT',
      body: { kind: 'raw' },
      headers: { 'content-type': input.contentType, ...(contentMd5Base64 ? { 'content-md5': contentMd5Base64 } : {}) },
    }
  }
  async createDownloadAccess(input: CreateDownloadAccess, signal: AbortSignal): Promise<DownloadAccess> {
    signal.throwIfAborted()
    const condition = checkedDownloadCondition(input.condition)
    return { ...(condition ? { condition } : {}), ...this.access({ key: input.key, method: 'GET', ...(condition ? { condition } : {}), expires: Date.now() + input.expiresInSeconds * 1000 }), method: 'GET' }
  }
  async delete(key: string, signal: AbortSignal) { signal.throwIfAborted(); await rm(this.file(key), { force: true }); signal.throwIfAborted() }
  transfer(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const pending = this.performTransfer(request, response, url)
    this.active.add(pending)
    return pending.finally(() => this.active.delete(pending))
  }
  async drain() { this.close(); await Promise.allSettled([...this.active]) }
  private async performTransfer(request: IncomingMessage, response: ServerResponse, url: URL) {
    if (this.closed) throw httpError(503, 'storage is closing')
    const access = url.searchParams.get('access') ?? ''
    if (access.length > 4096) throw httpError(403, 'invalid storage ticket')
    const [payload, supplied, extra] = access.split('.')
    const expected = createHmac('sha256', this.secret).update(payload ?? '').digest('base64url')
    if (!payload || !supplied || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(supplied) || extra !== undefined || supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) throw httpError(403, 'invalid storage ticket')
    const ticket = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Ticket
    if (ticket.method !== request.method || ticket.expires <= Date.now()) throw httpError(403, 'expired or mismatched storage ticket')
    if (request.method === 'GET') {
      const object = await this.object(ticket.key)
      if (!object) throw httpError(404, 'object not found')
      const condition = checkedDownloadCondition(ticket.condition)
      if (condition && createHash('sha256').update(object.bytes).digest('hex') !== condition.changeTag) throw httpError(412, 'object change tag does not match')
      response.writeHead(200, { 'content-type': object.contentType, 'content-length': object.bytes.length, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' })
      response.end(object.bytes)
      return
    }
    const condition = checkedUploadCondition(ticket.condition)
    if (request.method !== 'PUT' || request.headers['content-type'] !== ticket.contentType) throw httpError(403, 'storage ticket content type mismatch')
    if (ticket.contentMd5Base64 !== undefined && request.headers['content-md5'] !== ticket.contentMd5Base64) throw httpError(400, 'storage ticket content-md5 header mismatch')
    if (Number(request.headers['content-length']) !== ticket.size) throw httpError(400, 'storage ticket size mismatch')
    const timer = setTimeout(() => request.destroy(httpError(408, 'storage upload timed out')), Math.max(1, Math.min(120_000, ticket.expires - Date.now())))
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of request) {
        size += (chunk as Buffer).length
        if (size > ticket.size! || size > fsStorageMaximumBytes) throw httpError(413, 'storage upload exceeds ticket size')
        chunks.push(chunk as Buffer)
      }
      if (size !== ticket.size) throw httpError(400, 'storage upload size mismatch')
      const body = Buffer.concat(chunks)
      if (ticket.contentMd5Base64 !== undefined && createHash('md5').update(body).digest('base64') !== ticket.contentMd5Base64) throw httpError(400, 'storage upload content-md5 mismatch')
      const temporary = join(this.root, `.upload-${randomUUID()}`)
      const file = await open(temporary, 'wx', 0o600)
      try {
        try {
          await file.writeFile(JSON.stringify({ bytesBase64: body.toString('base64'), contentType: ticket.contentType }))
          await file.sync()
        } finally { await file.close() }
        if (request.aborted || this.closed || ticket.expires <= Date.now()) throw httpError(408, 'storage upload expired before commit')
        if (condition) {
          try { await link(temporary, this.file(ticket.key)) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw httpError(409, 'object already exists'); throw error }
        } else await rename(temporary, this.file(ticket.key))
      } finally { await rm(temporary, { force: true }) }
      response.writeHead(200); response.end()
    } finally { clearTimeout(timer) }
  }
  close() { this.closed = true; this.secret.fill(0) }
}
