// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context, propagation } from '@opentelemetry/api'
import { readFile } from 'node:fs/promises'
import { checkedChrysArchiveOrigin, checkedChrysReleases, type ChrysCatalogStatus, type ChrysRelease } from '../../shared/chrys.js'

export type ChrysArchiveTokenSource = string | { token: string } | { tokenFile: string }

export class RemoteChrysReleaseCatalog {
  private readonly serviceUrl: URL
  private readonly archiveOrigin: string

  constructor(origin: string, private readonly tokenSource: ChrysArchiveTokenSource, private readonly request: typeof fetch = fetch) {
    this.archiveOrigin = checkedChrysArchiveOrigin(origin)
    this.serviceUrl = new URL('/internal/chrys-archive/', this.archiveOrigin)
  }

  private async resolveToken(): Promise<string> {
    if (typeof this.tokenSource === 'string') {
      return (await readFile(this.tokenSource, 'utf8')).trim()
    }
    if ('tokenFile' in this.tokenSource) {
      return (await readFile(this.tokenSource.tokenFile, 'utf8')).trim()
    }
    return this.tokenSource.token.trim()
  }

  private async call<T>(path: string, method = 'GET'): Promise<T> {
    const token = await this.resolveToken()
    if (!token) throw new Error('iCode archive service token is empty')
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' }
    propagation.inject(context.active(), headers)
    const response = await this.request(new URL(path, this.serviceUrl), {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(10 * 60_000),
    })
    if (!response.body) throw new Error(`iCode archive service request failed (${response.status})`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > 16 * 1024 * 1024) throw new Error('iCode archive service response is too large')
      chunks.push(Buffer.from(chunk))
    }
    const text = Buffer.concat(chunks).toString('utf8')
    let value: (T & { error?: unknown }) | undefined
    try { if (text) value = JSON.parse(text) as T & { error?: unknown } } catch {
      if (response.ok) throw new Error('invalid iCode archive service response')
    }
    if (!response.ok) throw new Error(`iCode archive service request failed (${response.status})${typeof value?.error === 'string' ? `: ${value.error}` : ''}`)
    if (value === undefined) throw new Error('invalid iCode archive service response')
    return value
  }

  async sync(): Promise<number> {
    const value = await this.call<{ releasesAdded: unknown }>('sync', 'POST')
    if (!Number.isSafeInteger(value.releasesAdded) || Number(value.releasesAdded) < 0) throw new Error('invalid iCode archive sync response')
    return Number(value.releasesAdded)
  }

  async releases(): Promise<ChrysRelease[]> { return checkedChrysReleases(await this.call<unknown>('releases'), this.archiveOrigin) }
  async status(): Promise<ChrysCatalogStatus> {
    const value = await this.call<Partial<ChrysCatalogStatus>>('status')
    if (!value || !['idle', 'syncing', 'failed'].includes(value.state ?? '')
      || (value.lastStartedAt !== undefined && !Number.isFinite(Date.parse(value.lastStartedAt)))
      || (value.lastCompletedAt !== undefined && !Number.isFinite(Date.parse(value.lastCompletedAt)))
      || (value.releasesAdded !== undefined && (!Number.isSafeInteger(value.releasesAdded) || value.releasesAdded < 0))
      || (value.error !== undefined && typeof value.error !== 'string')) throw new Error('invalid iCode archive status response')
    return value as ChrysCatalogStatus
  }
}
