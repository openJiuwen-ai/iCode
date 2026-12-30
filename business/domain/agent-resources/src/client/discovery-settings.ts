// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedAccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import type { DiscoveryBinding, DiscoveryIdentity } from '../shared/skill-discovery.js'
import { customPath, discoveryId, discoveryPathKey } from './skill-scan.js'

export interface StoredScope {
  format: 1
  revision: number
  users: string[]
  knownUsers: string[]
  projects: DiscoveryBinding[]
  custom: { path: string; physicalPath: string; selected: boolean; alias?: string }[]
}
export const validLocationAlias = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 && value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
export const projectLocationId = (binding: DiscoveryBinding) =>
  discoveryId('project', binding.projectId, binding.bindingId, binding.lifecycleId, binding.revision, discoveryPathKey(binding.root))
export function discoveryScope(identity: DiscoveryIdentity) {
  if (identity === null) return discoveryId('guest')
  const { subject, serviceBindingId } = checkedAccountRequestIdentity(identity)
  return discoveryId('account', serviceBindingId, subject)
}
export function validBinding(binding: DiscoveryBinding) {
  return binding && [binding.projectId, binding.bindingId, binding.lifecycleId, binding.root].every(value => typeof value === 'string' && value.length && !value.includes('\0'))
    && Number.isSafeInteger(binding.revision) && binding.revision > 0 && isAbsolute(binding.root)
}
function checkedSettings(record: StoredScope, guest: boolean) {
  if (record?.format !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      Object.keys(record).sort().join() !== 'custom,format,knownUsers,projects,revision,users' ||
      !Array.isArray(record.knownUsers) || record.knownUsers.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) ||
      !Array.isArray(record.users) || record.users.some(id => !record.knownUsers.includes(id)) ||
      !Array.isArray(record.projects) || (guest && record.projects.length) ||
      record.projects.some(row => !validBinding(row) || Object.keys(row).sort().join() !== 'bindingId,lifecycleId,projectId,revision,root') ||
      !Array.isArray(record.custom) || record.custom.some(row => typeof row?.selected !== 'boolean' ||
        Object.keys(row).sort().join() !== (row.alias === undefined ? 'path,physicalPath,selected' : 'alias,path,physicalPath,selected') ||
        row.alias !== undefined && !validLocationAlias(row.alias) || customPath(row.path) !== row.path || customPath(row.physicalPath) !== row.physicalPath) ||
      new Set(record.users).size !== record.users.length || new Set(record.projects.map(projectLocationId)).size !== record.projects.length ||
      new Set(record.custom.map(row => discoveryPathKey(row.path))).size !== record.custom.length) throw new Error('发现设置损坏或版本不受支持，未覆盖原设置')
  return record
}

export function discoverySettingsStore(dataDir: string, identity: DiscoveryIdentity, current: () => Promise<DiscoveryIdentity>) {
  const scope = discoveryScope(identity)
  const directory = join(dataDir, 'discovery-settings'), file = join(directory, scope + '.json')
  const verify = async () => {
    if (scope !== discoveryScope(await current())) throw new Error('账号或服务已变化，请重新打开本地发现')
  }
  const readLocal = async () => {
    const raw = await readFile(file, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    return raw === undefined ? undefined : checkedSettings(JSON.parse(raw), identity === null)
  }
  const read = async () => {
    await verify()
    return readLocal()
  }
  async function change(expected: number, make: (before: StoredScope | undefined) => Promise<Omit<StoredScope, 'revision' | 'format'>>) {
    await verify()
    await mkdir(directory, { mode: 0o700, recursive: true })
    const release = await acquireFileLock(file + '.lock', { waitMs: 8000 })
    const temp = file + '.part-' + randomUUID()
    try {
      const previous = await read()
      if (!expected && previous) return previous
      if ((previous?.revision ?? 0) !== expected) throw new Error('其他窗口已修改发现位置，请重新打开并核对')
      const next = checkedSettings({ ...await make(previous), format: 1, revision: expected + 1 }, identity === null)
      await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      await verify()
      await rename(temp, file)
      return next
    } finally {
      try { await rm(temp, { force: true }) } finally { await release() }
    }
  }
  return { read, change, verify, scope, localRevision: async () => (await readLocal())?.revision }
}
