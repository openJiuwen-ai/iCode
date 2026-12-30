// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, rm, open } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

export interface AgentAttachmentState { removed: string[]; legacyRemoved: boolean; attached: string[] }
interface AttachmentRecord { schemaVersion: 2; legacyRemoved: string[]; removed: Record<string, string[]>; attached: Record<string, string[]> }
const providerId = /^[a-z0-9][a-z0-9-]{0,127}$/
const queues = new Map<string, Promise<void>>()
const instanceId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 4096 && !id.includes('\0')
const ids = (value: unknown, valid: (id: unknown) => boolean): value is string[] => Array.isArray(value) && value.every(valid) && new Set(value).size === value.length
const provider = (id: unknown) => typeof id === 'string' && providerId.test(id)
const empty = (): AttachmentRecord => ({ schemaVersion: 2, legacyRemoved: [], removed: {}, attached: {} })
function checked(value: unknown): AttachmentRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Agent attachment record')
  const data = value as Record<string, unknown>
  if (Object.keys(data).join(',') === 'disabled' && ids(data.disabled, provider)) return { ...empty(), legacyRemoved: data.disabled }
  if (data.schemaVersion !== 2 || Object.keys(data).sort().join(',') !== 'attached,legacyRemoved,removed,schemaVersion' || !ids(data.legacyRemoved, provider)) throw new Error('Invalid Agent attachment record')
  for (const field of ['removed', 'attached']) {
    const entries = data[field]
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.entries(entries).some(([key, values]) => !provider(key) || !ids(values, instanceId))) throw new Error('Invalid Agent attachment record')
  }
  return data as unknown as AttachmentRecord
}
export const isAgentAttached = (state: AgentAttachmentState, id: string) => !state.removed.includes(id) && (!state.legacyRemoved || state.attached.includes(id))
export const isMultiInstanceAttached = (state: AgentAttachmentState, id: string, totalDiscovered: number, legacySelected?: string, missingSelected?: boolean) => {
  if (state.removed.includes(id)) return false
  if (state.attached.includes(id)) return true
  if (state.legacyRemoved) return false
  if (totalDiscovered <= 1 && !missingSelected) return true
  return legacySelected !== undefined && id === legacySelected
}

export function fileAgentToolStateStore(dataDir: string) {
  const file = join(dataDir, 'provider-state.json')
  const read = async (): Promise<AttachmentRecord> => {
    try { return checked(JSON.parse(await readFile(file, 'utf8'))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error }
  }
  return {
    async read(adapterId: string): Promise<AgentAttachmentState> {
      if (!provider(adapterId)) throw new Error('Invalid Agent adapter identity')
      const record = await read()
      return { removed: record.removed[adapterId] ?? [], legacyRemoved: record.legacyRemoved.includes(adapterId), attached: record.attached[adapterId] ?? [] }
    },
    setAttached(adapterId: string, id: string, attached: boolean) {
      const next = (queues.get(file) ?? Promise.resolve()).then(async () => {
      if (!provider(adapterId) || !instanceId(id)) throw new Error('Invalid Agent attachment identity')
      await mkdir(dataDir, { recursive: true, mode: 0o700 })
      const unlock = await acquireFileLock(join(dataDir, 'provider-state.lock'))
      const staged = `${file}.part-${randomUUID()}`
      try {
        const record = await read()
        record.removed[adapterId] = [...new Set([...(record.removed[adapterId] ?? []).filter(value => value !== id), ...(!attached ? [id] : [])])].sort()
        record.attached[adapterId] = [...new Set([...(record.attached[adapterId] ?? []).filter(value => value !== id), ...(attached ? [id] : [])])].sort()
        const handle = await open(staged, 'wx', 0o600)
        try { await handle.writeFile(JSON.stringify(record)); await handle.sync() } finally { await handle.close() }
        await rename(staged, file)
      } finally { try { await rm(staged, { force: true }) } finally { await unlock() } }
      })
      const settled = next.then(() => undefined, () => undefined)
      queues.set(file, settled)
      void settled.then(() => { if (queues.get(file) === settled) queues.delete(file) })
      return next
    },
  }
}
