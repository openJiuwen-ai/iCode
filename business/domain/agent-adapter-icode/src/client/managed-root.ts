// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const absentPath = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export type ManagedRootName = 'chrys' | 'icode'

const recordFile = (dataDir: string) => join(dataDir, 'managed-root.json')

type Record = { schemaVersion: 1; installRoot: string; name: ManagedRootName }

async function recorded(dataDir: string): Promise<Record | undefined> {
  const file = recordFile(dataDir)
  let raw: string
  try { raw = await readFile(file, 'utf8') } catch (error) { if (absentPath(error)) return undefined; throw error }
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Error(`iCode managed root record is not valid JSON: ${file}`) }
  const receipt = value as Partial<Record> | undefined
  if (!receipt || receipt.schemaVersion !== 1 || (receipt.name !== 'chrys' && receipt.name !== 'icode') || typeof receipt.installRoot !== 'string') throw new Error(`iCode managed root record is invalid: ${file}`)
  return receipt as Record
}

export async function managedRootName(dataDir: string, installRoot: string): Promise<ManagedRootName> {
  const receipt = await recorded(dataDir)
  if (receipt?.installRoot === installRoot) return receipt.name
  let name: ManagedRootName = 'icode'
  try { await stat(join(installRoot, 'chrys')); name = 'chrys' } catch (error) { if (!absentPath(error)) throw error }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = recordFile(dataDir), staged = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(staged, JSON.stringify({ schemaVersion: 1, installRoot, name }), { mode: 0o600, flag: 'wx', flush: true })
    await rename(staged, file)
  } finally { await rm(staged, { force: true }) }
  return name
}
