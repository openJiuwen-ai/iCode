// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { Acquired, Derived, ReviewedPublishTarget, Subscription } from '../shared/local-resource-contract.js'
import { isResourceId, isResourceVersion, isReviewedPublishTarget } from '../shared/local-resource-contract.js'
import { sha256 } from '../shared/validation.js'

export interface McpAcquisition {
  operationId: string
  owner?: string
  previous?: Acquired
  previousRevision?: string
  previousOriginalId?: string
  originalId?: string
  previousSubscription?: Subscription
  next: Acquired
  subscription?: Subscription
}

export interface McpPublication {
  operationId: string
  owner: string
  service: string
  name: string
  target: ReviewedPublishTarget
  version: string
  sha256: string
  sourceId: string
  sourceRevision: string
  sourceKey: string
  localId: string
  localRevision: string
  birth?: Omit<Derived, 'localId'>
  cardCommitted?: true
  phase: 'creating' | 'submitting' | 'published' | 'linked'
  history: 'pending' | 'recorded' | 'failed'
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const transferOwner = (identity: ClientRequestIdentity) => sha256(JSON.stringify([identity.serviceBindingId, identity.subject]))

function records<T>(root: string, name: string, check: (value: T, key: string) => boolean) {
  const dir = join(root, name)
  async function directory(create = false) {
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
    let stat
    try { stat = await lstat(dir) } catch (error) { if (absent(error)) return false; throw error }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('MCP 待办目录已被替换')
    return true
  }
  const file = (key: string) => {
    if (!isResourceId(key)) throw new Error('MCP 待办标识无效')
    return join(dir, key + '.json')
  }
  async function get(key: string) {
    if (!await directory()) return
    let bytes
    try {
      const path = file(key), stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('MCP 待办文件不合法')
      bytes = await readFile(path)
    } catch (error) { if (absent(error)) return; throw error }
    const record = JSON.parse(bytes.toString('utf8'))
    if (record?.schema !== 1 || record.digest !== sha256(JSON.stringify(record.value)) || !check(record.value, key)) throw new Error('MCP 待办损坏，不能自动补全')
    return record.value as T
  }
  return {
    get,
    async list() {
      if (!await directory()) return []
      const pending: T[] = []
      for (const entry of await readdir(dir)) {
        if (!entry.endsWith('.json')) continue
        const record = await get(entry.slice(0, -5))
        if (record) pending.push(record)
      }
      return pending
    },
    async save(key: string, value: T) {
      if (!check(value, key)) throw new Error('MCP 待办记录无效')
      await directory(true)
      const path = file(key), temp = path + '.part-' + randomUUID()
      try {
        await writeFile(temp, JSON.stringify({ schema: 1, value, digest: sha256(JSON.stringify(value)) }), { flag: 'wx', mode: 0o600, flush: true })
        await rename(temp, path)
      } finally { await rm(temp, { force: true }) }
    },
    async clear(key: string) {
      if (await directory()) await rm(file(key), { force: true })
    },
  }
}

export function acquisitionRecords(root: string) {
  return records<McpAcquisition>(root, 'mcp-acquisitions', (v, id) => isResourceId(v.operationId) && (v.owner === undefined || digest(v.owner))
    && (v.originalId === undefined || isResourceId(v.originalId))
    && (v.previousOriginalId === undefined || isResourceId(v.previousOriginalId) && v.previousOriginalId !== v.originalId)
    && v.next?.localId === id && isResourceId(v.next.publicationId) && isResourceVersion(v.next.version) && digest(v.next.localRevision) && digest(v.next.sha256)
    && (!v.previous || v.previous.localId === id && v.previous.publicationId === v.next.publicationId)
    && (!v.subscription || v.subscription.localId === id && v.subscription.remoteVersion === v.next.version && v.subscription.publicationId === v.next.publicationId))
}
export function publicationRecords(root: string) {
  return records<McpPublication>(root, 'mcp-publications', (v, id) => v.operationId === id && digest(v.owner) && digest(v.service) && isReviewedPublishTarget(v.target)
    && (v.target.kind !== 'existing' || isResourceId(v.target.id))
    && isResourceId(v.sourceId) && isResourceId(v.localId) && digest(v.sourceRevision) && digest(v.localRevision) && digest(v.sha256)
    && isResourceVersion(v.version) && ['creating','submitting','published','linked'].includes(v.phase) && ['pending','recorded','failed'].includes(v.history))
}
