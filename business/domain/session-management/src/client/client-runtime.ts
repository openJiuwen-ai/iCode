// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CallClientPlugin, ClientPluginConfig, ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { acquireProcessLock, normalizeLockKey } from '@icode-teams/plugin-sdk/host/async-control'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { SESSION_MANAGEMENT_COMPONENT_ID, SESSION_MANAGEMENT_SERVER_COMPONENT_ID } from '../contract.js'

export const COMPONENT_ID = SESSION_MANAGEMENT_COMPONENT_ID
export const SERVER_COMPONENT_ID = SESSION_MANAGEMENT_SERVER_COMPONENT_ID
export const ARCHIVE_SERVER_COMPONENT_ID = 'data-platform-server'
export const DATA_ACCESS_SERVER_COMPONENT_ID = 'data-access-server'
export const DATA_PLATFORM_COMPONENT_ID = 'data-platform'
export const BUSINESS_SCOPE = 'session-management'

export const sourceAdapterFor = (owner: SessionOwner): string => `agent-adapter-${owner.adapterId}`

export function isDataPlatformActive(config: Pick<ClientPluginConfig, 'components'>): boolean {
  if (config.components === undefined) return false
  return config.components.getSnapshot().components.some(component => {
    if (component.id !== DATA_PLATFORM_COMPONENT_ID) return false
    const runtimeRevision = (component as { runtimeRevision?: unknown }).runtimeRevision
    return component.active || runtimeRevision !== undefined
  })
}

const sessionInstanceIdCache = new Map<string, string>()

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

function parseSessionInstanceId(id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid session instance identity')
  return id
}

export async function sessionInstanceId(dataDir: string): Promise<string> {
  const directory = join(dataDir, 'shared-session')
  const file = join(directory, 'instance')
  const cacheKey = normalizeLockKey(file)
  const cached = sessionInstanceIdCache.get(cacheKey)
  if (cached !== undefined) return cached
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await acquireProcessLock(join(directory, 'instance.lock'))
  try {
    const existing = sessionInstanceIdCache.get(cacheKey)
    if (existing !== undefined) return existing
    try {
      const id = parseSessionInstanceId(await readFile(file, 'utf8'))
      sessionInstanceIdCache.set(cacheKey, id)
      return id
    } catch (error) {
      if (!missing(error)) throw error
      const created = randomUUID()
      try {
        await writeFile(file, created, { mode: 0o600, flag: 'wx', flush: true })
        sessionInstanceIdCache.set(cacheKey, created)
        return created
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw writeError
        const id = parseSessionInstanceId(await readFile(file, 'utf8'))
        sessionInstanceIdCache.set(cacheKey, id)
        return id
      }
    }
  } finally {
    release()
  }
}

export async function resolveSessionInstanceId(
  dataDir: string,
  identity: ClientRequestIdentity,
  call: CallClientPlugin,
  dataPlatformActive: boolean,
): Promise<string> {
  if (!dataPlatformActive) return sessionInstanceId(dataDir)
  const status = await call(DATA_PLATFORM_COMPONENT_ID, {
    action: 'shared-session.queue.status',
    expectedIdentity: identity,
  })
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    throw new Error('Invalid shared-session queue status response')
  }
  const sourceIdentity = (status as { sourceIdentity?: unknown }).sourceIdentity
  if (!sourceIdentity || typeof sourceIdentity !== 'object' || Array.isArray(sourceIdentity)) {
    throw new Error('Missing sourceIdentity in shared-session queue status')
  }
  const instanceId = (sourceIdentity as { instanceId?: unknown }).instanceId
  if (typeof instanceId !== 'string' || !instanceId) {
    throw new Error('Invalid sourceIdentity.instanceId in shared-session queue status')
  }
  return parseSessionInstanceId(instanceId)
}
