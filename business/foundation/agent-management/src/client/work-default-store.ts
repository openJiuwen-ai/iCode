// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

interface WorkDefaultRecord {
  schemaVersion: 1
  owner: SessionOwner | null
}

const adapterPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const queues = new Map<string, Promise<void>>()

function checkedOwner(value: unknown): SessionOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid default work Agent owner')
  const data = value as Record<string, unknown>
  if (Object.keys(data).sort().join(',') !== 'adapterId,environment,instanceId'
    || typeof data.adapterId !== 'string' || !adapterPattern.test(data.adapterId)
    || data.environment !== 'local'
    || typeof data.instanceId !== 'string' || !data.instanceId.length || data.instanceId.length > 4096 || data.instanceId.includes('\0')) {
    throw new Error('Invalid default work Agent owner')
  }
  return { adapterId: data.adapterId, instanceId: data.instanceId, environment: 'local' }
}

function checkedRecord(value: unknown): WorkDefaultRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid default work Agent record')
  const data = value as Record<string, unknown>
  if (data.schemaVersion !== 1 || Object.keys(data).sort().join(',') !== 'owner,schemaVersion') {
    throw new Error('Invalid default work Agent record')
  }
  return { schemaVersion: 1, owner: data.owner === null ? null : checkedOwner(data.owner) }
}

export function fileWorkDefaultStore(dataDir: string) {
  const file = join(dataDir, 'work-default.json')
  const read = async (): Promise<SessionOwner | null> => {
    try {
      return checkedRecord(JSON.parse(await readFile(file, 'utf8'))).owner
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  return {
    read,
    set(owner: SessionOwner | null): Promise<SessionOwner | null> {
      const validated = owner === null ? null : checkedOwner(owner)
      const next = (queues.get(file) ?? Promise.resolve()).then(async () => {
        await mkdir(dataDir, { recursive: true, mode: 0o700 })
        const unlock = await acquireFileLock(join(dataDir, 'work-default.lock'))
        const staged = `${file}.part-${randomUUID()}`
        try {
          const payload: WorkDefaultRecord = { schemaVersion: 1, owner: validated }
          const handle = await open(staged, 'wx', 0o600)
          try {
            await handle.writeFile(JSON.stringify(payload))
            await handle.sync()
          } finally {
            await handle.close()
          }
          await rename(staged, file)
          return validated
        } finally {
          try {
            await rm(staged, { force: true })
          } finally {
            await unlock()
          }
        }
      })
      const settled = next.then(() => undefined, () => undefined)
      queues.set(file, settled)
      void settled.then(() => { if (queues.get(file) === settled) queues.delete(file) })
      return next
    },
  }
}
