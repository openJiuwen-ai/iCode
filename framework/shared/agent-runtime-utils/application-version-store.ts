// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConfigurationOperationLock } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export interface ApplicationVersionRecord { localId: string; target: string; nativeId: string; mcpBindingId?: string; version: string; appliedRevision: string }
const valid = (row: ApplicationVersionRecord) => row && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.localId)
  && (row.mcpBindingId === undefined || typeof row.mcpBindingId === 'string' && /^[0-9a-f-]{36}$/.test(row.mcpBindingId))
  && typeof row.target === 'string' && row.target.length > 0 && row.target.length <= 256
  && typeof row.nativeId === 'string' && row.nativeId.length > 0 && row.nativeId.length <= 2048
  && typeof row.version === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.version)
  && typeof row.appliedRevision === 'string' && !!row.appliedRevision
export async function readApplicationVersions(dataDir: string): Promise<ApplicationVersionRecord[]> {
  const file = join(dataDir, 'applied.json')
  try { if ((await lstat(file)).size > 4 * 1024 * 1024) throw new Error('应用版本记录超过大小限制') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const value: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(value) || !value.every(valid)) throw new Error('应用版本记录损坏')
  return value
}
async function update(dataDir: string, acquireLock: ConfigurationOperationLock, change: (rows: ApplicationVersionRecord[]) => ApplicationVersionRecord[], check?: () => Promise<void>) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const release = await acquireLock(join(dataDir, 'applied.lock'), { waitMs: 8_000 })
  const file = join(dataDir, 'applied.json'), staged = file + '.part-' + randomUUID()
  try {
    await check?.()
    const raw = JSON.stringify(change(await readApplicationVersions(dataDir)))
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('应用版本记录超过大小限制')
    await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, file)
  } finally { try { await rm(staged, { force: true }) } finally { await release() } }
}
export async function recordApplicationVersion(dataDir: string, entry: ApplicationVersionRecord, acquireLock: ConfigurationOperationLock, check?: () => Promise<void>) {
  if (!valid(entry)) throw new Error('无效应用版本记录')
  await update(dataDir, acquireLock, rows => [...rows.filter(row => !(row.localId === entry.localId && row.target === entry.target && row.nativeId === entry.nativeId && row.mcpBindingId === entry.mcpBindingId)), entry], check)
}
export async function forgetApplicationVersions(dataDir: string, addresses: Array<{ localId: string; target: string; nativeId: string; mcpBindingId?: string }>, acquireLock: ConfigurationOperationLock) {
  await update(dataDir, acquireLock, rows => rows.filter(row => !addresses.some(address => row.localId === address.localId && row.target === address.target && row.nativeId === address.nativeId && row.mcpBindingId === address.mcpBindingId)))
}
export async function forgetResourceApplicationVersions(dataDir: string, localId: string, acquireLock: ConfigurationOperationLock, verify?: (records: ApplicationVersionRecord[]) => void) {
  await update(dataDir, acquireLock, rows => {
    verify?.(rows.filter(row => row.localId === localId))
    return rows.filter(row => row.localId !== localId)
  })
}
