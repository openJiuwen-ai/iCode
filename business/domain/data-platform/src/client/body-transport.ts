// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { uploadWithTicket, ObsUploadError, type UploadFetch } from './upload-ticket.js'
import type { UploadAccess } from '@icode-teams/plugin-sdk/host/object-storage'
import { OBJECT_BATCH_LIMIT, type ObjectBeginItem, type ObjectVerifyItem } from '../contract.js'
import { asTransportError, managedInvoke, TransportError, type ManagedCall, type ServerEnvelope } from '@icode-teams/internal-data-tools/call-channel'
import type { LocalStore } from './store.js'


export const BODY_CONCURRENCY = 2
export const TRANSFER_TIMEOUT_MS = 120_000
export const OBJECT_UPLOAD_ROUNDS = 3
const TICKET_ATTEMPTS = 3
const TICKET_RETRY_BACKOFF_MS = 250

export type BodyObjectRequest = ObjectBeginItem

export type BodyObjectOutcome =
  | { sha256: string; state: 'verified' }
  | { sha256: string; state: 'failed'; error: TransportError }

export interface BodyReachability {
  state: 'unknown' | 'reachable' | 'unreachable'
  detail?: string
}

export interface BodyTransportLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export type ObjectFetch = UploadFetch

export interface BodyTransportOptions {
  store: LocalStore
  logger: BodyTransportLogger
  serverComponentId: string
  onServerReady?: () => void
  fetchImpl?: ObjectFetch
}

interface Ticketed {
  sha256: string
  status: 'ticket'
  uploadId: string
  ticket: UploadAccess
  expiresAt: string
}

const batchesOf = <T>(items: readonly T[], limit: number): T[][] => {
  const batches: T[][] = []
  for (let start = 0; start < items.length; start += limit) batches.push(items.slice(start, start + limit))
  return batches
}

const isExpired = (expiresAt: string): boolean => {
  const at = Date.parse(expiresAt)
  return Number.isFinite(at) && at <= Date.now()
}

export class BodyTransport {
  private readonly store: LocalStore
  private readonly logger: BodyTransportLogger
  private readonly serverComponentId: string
  private readonly onServerReady?: () => void
  private readonly fetchImpl: ObjectFetch
  private reachabilityState: BodyReachability = { state: 'unknown', detail: '尚未进行过正文直传：OBS endpoint 由服务端签发的上传票据给出，可达性以首次直传结果为准' }

  constructor(options: BodyTransportOptions) {
    this.store = options.store
    this.logger = options.logger
    this.serverComponentId = options.serverComponentId
    this.onServerReady = options.onServerReady
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit | undefined))
  }

  reachability(): BodyReachability {
    return { ...this.reachabilityState }
  }

  private async invoke(call: ManagedCall | undefined, input: unknown): Promise<ServerEnvelope> {
    return await managedInvoke(call, this.serverComponentId, input, this.onServerReady)
  }

  async uploadBodies(call: ManagedCall | undefined, blobs: readonly BodyObjectRequest[], deadline: number): Promise<Map<string, BodyObjectOutcome>> {
    const results = new Map<string, BodyObjectOutcome>()
    const pending: BodyObjectRequest[] = []
    const queued = new Set<string>()
    for (const blob of blobs) {
      if (queued.has(blob.sha256)) continue
      queued.add(blob.sha256)
      pending.push(blob)
    }
    const objectErrors = new Map<string, TransportError>()
    const failAll = (error: TransportError): void => {
      for (const blob of pending) if (!results.has(blob.sha256)) results.set(blob.sha256, { sha256: blob.sha256, state: 'failed', error })
    }
    for (let round = 1; round <= OBJECT_UPLOAD_ROUNDS && pending.length; round += 1) {
      if (Date.now() >= deadline) break
      const tickets = new Map<string, Ticketed>()
      try {
        for (const batch of batchesOf(pending, OBJECT_BATCH_LIMIT)) {
          for (const item of await this.beginObjects(call, batch)) {
            if (item.status === 'stored') {
              results.set(item.sha256, { sha256: item.sha256, state: 'verified' })
            } else tickets.set(item.sha256, item)
          }
        }
      } catch (error) {
        failAll(asTransportError(error))
        return results
      }
      this.dropDone(pending, results)
      if (!pending.length) break
      if (Date.now() >= deadline) break
      const uploaded: ObjectVerifyItem[] = []
      await this.eachLimited(pending.slice(), BODY_CONCURRENCY, async blob => {
        const ticket = tickets.get(blob.sha256)
        if (ticket === undefined) return
        try {
          const bytes = await this.store.blobUploadBody(blob.sha256)
          const etag = await this.putObject(ticket, bytes, deadline)
          uploaded.push({ uploadId: ticket.uploadId, sha256: blob.sha256, ...(etag === undefined ? {} : { etag }) })
        } catch (error) {
          objectErrors.set(blob.sha256, asTransportError(error))
        }
      })
      this.dropDone(pending, results)
      if (uploaded.length) {
        try {
          for (const batch of batchesOf(uploaded, OBJECT_BATCH_LIMIT)) {
            for (const item of await this.verifyObjects(call, batch)) {
              if (item.status === 'verified') {
                results.set(item.sha256, { sha256: item.sha256, state: 'verified' })
              } else if (item.status === 'missing' || item.status === 'unknown') {
                continue
              } else if (item.status === 'mismatch') {
                results.set(item.sha256, {
                  sha256: item.sha256, state: 'failed',
                  error: new TransportError('invalid', `正文校验不一致：${item.sha256}（期望 ${item.expectedSize} 字节` +
                    `${item.actualSize === undefined ? '' : `，实际 ${item.actualSize} 字节`}` +
                    `${item.expectedEtag === undefined ? '' : `；期望 etag ${item.expectedEtag}`}` +
                    `${item.actualEtag === undefined ? '' : `，实际 etag ${item.actualEtag}`}）——内容与声明的 sha256 不符，重传同 sha 无意义`),
                })
              } else {
                throw new TransportError('retry', `服务端 object.verify 应答形状非法（未知 status ${String(item.status)}）`)
              }
            }
          }
        } catch (error) {
          failAll(asTransportError(error))
          return results
        }
      }
      this.dropDone(pending, results)
    }
    for (const blob of pending) {
      if (results.has(blob.sha256)) continue
      const budgetExhausted = Date.now() >= deadline
      const reason = budgetExhausted
        ? '上行预算耗尽：本轮未完成的正文直传下一轮继续（服务端按内容寻址幂等兜底）'
        : `正文直传 ${OBJECT_UPLOAD_ROUNDS} 轮后仍未被服务端确认`
      results.set(blob.sha256, { sha256: blob.sha256, state: 'failed', error: objectErrors.get(blob.sha256) ?? new TransportError('retry', reason) })
    }
    this.logger.info('data.transport.bodies', {
      verified: [...results.values()].filter(item => item.state === 'verified').length,
      failed: [...results.values()].filter(item => item.state === 'failed').length,
    })
    return results
  }

  private dropDone(pending: BodyObjectRequest[], results: Map<string, BodyObjectOutcome>): void {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      if (results.has(pending[index]!.sha256)) pending.splice(index, 1)
    }
  }

  private async eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        await work(items[index]!)
      }
    })
    await Promise.all(workers)
  }

  private async beginObjects(call: ManagedCall | undefined, batch: readonly BodyObjectRequest[]): Promise<Array<{ sha256: string; status: 'stored' } | Ticketed>> {
    const response = await this.invoke(call, {
      action: 'object.begin',
      objects: batch.map(blob => ({ sha256: blob.sha256, sizeBytes: blob.sizeBytes, ...(blob.channel === undefined ? {} : { channel: blob.channel }) })),
    })
    const items = response.items
    if (!Array.isArray(items) || items.length !== batch.length) throw new TransportError('retry', '服务端 object.begin 应答形状非法（items 与请求不同序长）')
    return items.map((item, index) => {
      const record = item as Record<string, unknown>
      const sha256 = typeof record.sha256 === 'string' ? record.sha256 : ''
      if (sha256 !== batch[index]!.sha256) throw new TransportError('retry', '服务端 object.begin 应答形状非法（items 与请求不同序）')
      if (record.status === 'stored') return { sha256, status: 'stored' as const }
      if (record.status !== 'ticket') throw new TransportError('retry', `服务端 object.begin 应答形状非法（未知 status ${String(record.status)}）`)
      const uploadId = record.uploadId
      const ticket = record.ticket
      const expiresAt = record.expiresAt
      if (typeof uploadId !== 'string' || !uploadId || !ticket || typeof ticket !== 'object' || typeof expiresAt !== 'string') {
        throw new TransportError('retry', '服务端 object.begin 应答形状非法（票据字段缺失）')
      }
      return { sha256, status: 'ticket' as const, uploadId, ticket: ticket as UploadAccess, expiresAt }
    })
  }

  private async verifyObjects(call: ManagedCall | undefined, batch: readonly ObjectVerifyItem[]): Promise<Array<{ sha256: string } & Record<string, unknown>>> {
    const response = await this.invoke(call, { action: 'object.verify', items: batch })
    const items = response.items
    if (!Array.isArray(items) || items.length !== batch.length) throw new TransportError('retry', '服务端 object.verify 应答形状非法（items 与请求不同序长）')
    return items.map((item, index) => {
      const record = item as Record<string, unknown>
      const sha256 = typeof record.sha256 === 'string' ? record.sha256 : ''
      if (sha256 !== batch[index]!.sha256) throw new TransportError('retry', '服务端 object.verify 应答形状非法（items 与请求不同序）')
      return { sha256, ...record }
    })
  }

  private async putObject(ticket: Ticketed, bytes: Buffer | Blob, deadline: number): Promise<string | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.directUpload(ticket.ticket, bytes)
      } catch (error) {
        const failure = asTransportError(error)
        if (!isExpired(ticket.expiresAt) && attempt < TICKET_ATTEMPTS && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, TICKET_RETRY_BACKOFF_MS))
          continue
        }
        throw failure
      }
    }
  }

  private async directUpload(ticket: UploadAccess, bytes: Buffer | Blob): Promise<string | undefined> {
    try {
      const etag = await uploadWithTicket(ticket, bytes, this.fetchImpl, TRANSFER_TIMEOUT_MS)
      this.reachabilityState = { state: 'reachable', detail: '最近一次正文直传成功' }
      return etag
    } catch (error) {
      if (!(error instanceof ObsUploadError)) throw error
      const detail = error.status === undefined ? `正文直传请求失败：${error.message}` : `对象存储拒绝了直传（HTTP ${error.status}，期望 ${ticket.successStatuses.join('/')}）`
      this.reachabilityState = { state: 'unreachable', detail }
      throw new TransportError(error.status === undefined ? 'unavailable' : 'retry', detail, 'obs-endpoint')
    }
  }
}
