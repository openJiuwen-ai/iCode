// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'

export class UiOperations {
  private readonly entries = new Map<string, {
    identity?: string
    read: () => unknown
    expiresAt: number
  }>()

  submit(work: () => Promise<unknown>, identity?: string) {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= Date.now()) this.entries.delete(id)
    }
    if (this.entries.size >= 256) throw new Error('页面请求过多，请等待在途操作完成')
    const id = randomUUID()
    const entry = { identity, read: (): unknown => ({ state: 'running' }), expiresAt: Infinity }
    this.entries.set(id, entry)
    setImmediate(async () => {
      try {
        const result = await work()
        entry.read = () => ({ state: 'completed', result })
      } catch (error) {
        entry.read = () => { throw error }
      } finally {
        entry.expiresAt = Date.now() + 300_000
      }
    })
    return { state: 'accepted', id }
  }

  identityFor(id: string) {
    return this.entries.get(id)?.identity
  }

  read(id: string, identity?: string) {
    const entry = this.entries.get(id)
    if (!entry || entry.expiresAt <= Date.now()) {
      throw Object.assign(new Error('页面请求回执已失效，请刷新业务状态'), { status: 503 })
    }
    if (entry.identity !== identity) throw new Error('account-request-identity-changed')
    if (Number.isFinite(entry.expiresAt)) this.entries.delete(id)
    return entry.read()
  }
}
