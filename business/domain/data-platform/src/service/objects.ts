// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ObjectStorageError, type DownloadAccess, type PluginObjectStorage, type StoredObjectStat, type UploadAccess } from '@icode-teams/plugin-sdk/host/object-storage'
import { TICKET_TTL_SECONDS } from '../contract.js'
import { fail } from './ingest.js'


export interface ObjectStoreLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface ObjectTicketTransport {
  fetch(input: string, init?: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }): Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>
}

export interface ObjectStoreOptions {
  tenant: string
  storage: PluginObjectStorage
  logger: ObjectStoreLogger
  transport?: ObjectTicketTransport
}

const SAFE_TENANT = /^[a-z0-9][a-z0-9-]{0,63}$/

export const objectKeyOf = (tenant: string, sha256: string): string => `t/${tenant}/o/${sha256.slice(0, 2)}/${sha256}`

export function storageFailure(operation: string, error: unknown): never {
  if (error instanceof ObjectStorageError) {
    const diagnostic = error.diagnosticId === undefined ? '' : `；诊断标识 ${error.diagnosticId}`
    switch (error.code) {
      case 'INVALID_ARGUMENT': return fail(400, `${operation}：对象存储拒绝参数（INVALID_ARGUMENT${diagnostic}）`)
      case 'NOT_GRANTED': return fail(403, `${operation}：对象存储操作未获授权（NOT_GRANTED${diagnostic}）`)
      case 'LIMIT_EXCEEDED': return fail(429, `${operation}：超出对象存储限制（LIMIT_EXCEEDED${diagnostic}）`)
      case 'CREDENTIAL_UNAVAILABLE':
      case 'STORAGE_ACCESS_DENIED':
      case 'STORAGE_UNAVAILABLE':
      case 'STORAGE_THROTTLED':
      case 'TIMEOUT':
      case 'CANCELLED':
      case 'CLOSING':
        return fail(503, `${operation}：对象存储暂不可用（${error.code}${diagnostic}）`)
      case 'INTERNAL':
        return fail(500, `${operation}：对象存储内部故障（INTERNAL${diagnostic}）`)
    }
  }
  throw error
}

const transportFailure = (operation: string, sha256: string, error: unknown): Error => {
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(`${operation} 失败：对象票据传输未被存储入口接受（key=${sha256}，原因：${reason}）`)
}

export class ObsObjectStore {
  private readonly tenant: string
  private readonly storage: PluginObjectStorage
  private readonly logger: ObjectStoreLogger
  private readonly transport: ObjectTicketTransport

  constructor(options: ObjectStoreOptions) {
    if (!SAFE_TENANT.test(options.tenant)) {
      throw new Error(`tenant 必须匹配 ${SAFE_TENANT.source}（它会成为对象 key 的路径段）：${options.tenant}`)
    }
    this.tenant = options.tenant
    this.storage = options.storage
    this.logger = options.logger
    this.transport = options.transport ?? {
      fetch: (input, init) => fetch(input, init as RequestInit | undefined),
    }
  }

  key(sha256: string): string {
    return objectKeyOf(this.tenant, sha256)
  }

  private ticketTtlSeconds(requested?: number): number {
    return Math.min(requested ?? TICKET_TTL_SECONDS, this.storage.limits.maxAccessTtlSeconds)
  }

  async probe(): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.statRaw(this.key(`probe${'0'.repeat(59)}`))
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private async statRaw(key: string, signal?: AbortSignal): Promise<StoredObjectStat> {
    try {
      return await this.storage.stat({ key }, { signal })
    } catch (error) {
      storageFailure('对象存储 stat', error)
    }
  }

  async stat(sha256: string, signal?: AbortSignal): Promise<StoredObjectStat> {
    return await this.statRaw(this.key(sha256), signal)
  }

  async uploadTicket(sha256: string, sizeBytes: number, signal?: AbortSignal): Promise<UploadAccess> {
    try {
      return await this.storage.createUploadAccess({
        key: this.key(sha256), sizeBytes, contentType: 'application/octet-stream', expiresInSeconds: this.ticketTtlSeconds(),
      }, { signal })
    } catch (error) {
      storageFailure('对象存储签发上传票据', error)
    }
  }

  async downloadTicket(sha256: string, ttlSeconds?: number, signal?: AbortSignal): Promise<DownloadAccess> {
    try {
      return await this.storage.createDownloadAccess({ key: this.key(sha256), expiresInSeconds: this.ticketTtlSeconds(ttlSeconds) }, { signal })
    } catch (error) {
      storageFailure('对象存储签发下载票据', error)
    }
  }

  async uploadBytes(sha256: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    const ticket = await this.uploadTicket(sha256, bytes.length, signal)
    let response: { status: number }
    try {
      if (ticket.body.kind === 'multipart-form') {
        const form = new FormData()
        for (const [name, value] of Object.entries(ticket.body.fields)) form.append(name, value)
        form.append(ticket.body.fileField, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }))
        response = await this.transport.fetch(ticket.url, { method: 'POST', body: form, headers: { ...ticket.headers }, signal })
      } else {
        response = await this.transport.fetch(ticket.url, {
          method: 'PUT', body: bytes,
          headers: { ...ticket.headers, 'content-type': 'application/octet-stream' },
          signal,
        })
      }
    } catch (error) {
      throw transportFailure('对象上传', sha256, error)
    }
    if (!ticket.successStatuses.includes(response.status)) {
      throw new Error(`对象上传未被存储入口接受（key=${sha256}，HTTP ${response.status}）`)
    }
    signal?.throwIfAborted()
    const stat = await this.stat(sha256, signal)
    if (!stat.found || stat.sizeBytes !== bytes.length) {
      this.logger.error('data.objects.upload-verify-failed', { sha256, uploaded: bytes.length, found: stat.found, size: stat.found ? stat.sizeBytes : null })
      throw new Error(`对象上传后复核失败：${sha256}（期望 ${bytes.length} 字节）`)
    }
    return stat.changeTag
  }

  async readBytes(sha256: string, expectedSize: number, signal?: AbortSignal): Promise<Buffer> {
    const ticket = await this.downloadTicket(sha256, undefined, signal)
    let response: { status: number; arrayBuffer(): Promise<ArrayBuffer> }
    try {
      response = await this.transport.fetch(ticket.url, { method: 'GET', headers: { ...ticket.headers }, signal })
    } catch (error) {
      throw transportFailure('对象读取', sha256, error)
    }
    if (!ticket.successStatuses.includes(response.status)) {
      throw new Error(`对象读取未被存储入口接受（key=${sha256}，HTTP ${response.status}）`)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length !== expectedSize) {
      this.logger.error('data.objects.read-size-mismatch', { sha256, expected: expectedSize, actual: buffer.length })
      throw new Error(`对象长度与登记不一致：${sha256}（登记 ${expectedSize}，读回 ${buffer.length}）`)
    }
    return buffer
  }
}
