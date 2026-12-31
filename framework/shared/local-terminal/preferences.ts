// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export async function readTerminalPreference(dataDir: string, defaultId: string | undefined, supportedIds: string[]) {
  let raw: string
  try { raw = await readFile(join(dataDir, 'terminal-preference.json'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultId; throw error }
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || !supportedIds.includes(value.terminal)) throw new Error('Invalid terminal preference; select a supported terminal')
  return value.terminal as string
}

export async function writeTerminalPreference(dataDir: string, terminal: string) {
  await mkdir(dataDir, { recursive: true })
  const temporary = join(dataDir, `terminal-preference-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify({ terminal }), { mode: 0o600, flag: 'wx' })
  try { await rename(temporary, join(dataDir, 'terminal-preference.json')) }
  finally { await rm(temporary, { force: true }) }
}
