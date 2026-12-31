// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { forgetResourceApplicationVersions } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ConfigurationCatalog } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

type RecordRow = { localId: string; publicationId?: string }
const recordKeys = ['acquired', 'published', 'derived', 'subscriptions', 'applied'] as const
type RecordKey = typeof recordKeys[number]
type Receipt = { localId: string; records: Partial<Record<RecordKey, string>> }
const fingerprint = (rows: RecordRow[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
const limit = 4 * 1024 * 1024

async function replaceRecords(path: string, rows: unknown[]) {
  const raw = JSON.stringify(rows)
  if (Buffer.byteLength(raw) > limit) throw new Error('关联记录超过大小限制')
  const stage = path + '.part-' + randomUUID()
  try {
    await writeFile(stage, raw, { flag: 'wx', mode: 0o600, flush: true })
    await rename(stage, path)
  } finally { await rm(stage, { force: true }) }
}

export function sourceSkillRemoval(root: string, read: Record<RecordKey, () => Promise<RecordRow[]>>) {
  const path = join(root, 'skill-removals.json')
  async function hasPending() {
    let info
    try { info = await lstat(path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
    if (!info.isFile() || info.size > limit) throw new Error('来源 Skill 移除记录无效，请核对 ' + path)
    return true
  }
  async function pending(): Promise<Receipt[]> {
    if (!await hasPending()) return []
    const entries: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!Array.isArray(entries) || entries.some(row => !row || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.localId) ||
      !row.records || typeof row.records !== 'object' || Array.isArray(row.records) ||
      Object.entries(row.records).some(([key, digest]) => !recordKeys.some(k => k === key) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) ||
      new Set(entries.map(row => row.localId)).size !== entries.length) throw new Error('来源 Skill 移除记录损坏，请核对 ' + path)
    return entries
  }
  async function prepare(localId: string) {
    const records: Receipt['records'] = {}, warnings: string[] = []
    for (const key of recordKeys) {
      try {
        const rows = (await read[key]()).filter(row => row.localId === localId)
        if (rows.length) records[key] = fingerprint(rows)
      } catch (error) {
        if (key === 'published') throw new Error('无法核对发布关联，来源卡未移除。请稍后重试。' + String(error), { cause: error })
        warnings.push('来源 Skill 已移除，未能核对 ' + key + '.json。' + String(error))
      }
    }
    const previous = await pending(), other = previous.filter(row => row.localId !== localId)
    if (Object.keys(records).length) await replaceRecords(path, [...other, { localId, records }])
    else if (other.length !== previous.length) await replaceRecords(path, other)
    return warnings
  }
  async function clean({ localId, records }: Receipt, key: RecordKey) {
    const verify = (rows: RecordRow[]) => {
      if (rows.length && fingerprint(rows) !== records[key]) throw new Error('原关联已变化，请核对')
    }
    const all = await read[key](), rows = all.filter(row => row.localId === localId)
    if (!rows.length) return
    verify(rows)
    if (key === 'applied') return forgetResourceApplicationVersions(root, localId, acquireFileLock, verify)
    const keep = all.filter(row => row.localId !== localId)
    if (key === 'published' && keep.some(other => rows.some(row => row.publicationId === other.publicationId))) throw new Error('已有其他发布维护卡，请核对')
    await replaceRecords(join(root, key + '.json'), keep)
  }
  async function recover(current: ConfigurationCatalog, only?: string) {
    const entries = await pending(), keep: Receipt[] = [], warnings: string[] = []
    const before = JSON.stringify(entries)
    for (const receipt of entries) {
      const { localId, records } = receipt
      if (only && only !== localId) { keep.push(receipt); continue }
      if (current.resources.some(row => row.id === localId)) continue
      if (!current.revision || current.applications.some(row => row.resourceId === localId)) {
        keep.push(receipt)
        warnings.push('无法确认来源 Skill 已移除，请核对 ' + localId)
        continue
      }
      for (const key of recordKeys) {
        if (!records[key]) continue
        try { await clean(receipt, key); delete records[key] }
        catch (error) { warnings.push('来源 Skill 已移除，未能清理 ' + key + '.json 中的 ' + localId + '。' + String(error)) }
      }
      if (Object.keys(records).length) keep.push(receipt)
    }
    if (entries.length && !keep.length) await rm(path)
    else if (JSON.stringify(keep) !== before) await replaceRecords(path, keep)
    return warnings
  }
  return { prepare, recover, hasPending }
}
