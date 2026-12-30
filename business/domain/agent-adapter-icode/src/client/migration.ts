// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, mkdir, writeFile, cp, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
async function copyFileIfAbsent(source: string, target: string) {
  try { await stat(target); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let bytes: Buffer
  try { bytes = await readFile(source) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
}
const stateDirectories = ['operations', 'diagnostics', 'managed-runtimes', 'session-terminals']
export async function migrateChrysAdapter(dataDir: string) {
  const marker = join(dataDir, 'adapter-migration-v2.json')
  let value: unknown
  try {
    value = JSON.parse(await readFile(marker, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error instanceof SyntaxError ? pluginStateError(`iCode adapter migration marker is damaged: ${error.message}`) : error
  }
  if (value !== undefined) {
    if ((value as { schemaVersion?: unknown } | null)?.schemaVersion !== 2) throw pluginStateError('Invalid iCode adapter migration marker')
    return
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const plugins = dirname(dirname(dataDir))
  const renamed = join(plugins, 'agent-adapter-chrys', 'data')
  await copyFileIfAbsent(join(renamed, 'selected-chrys.json'), join(dataDir, 'selected-chrys.json'))
  await copyFileIfAbsent(join(renamed, 'install-target.json'), join(dataDir, 'install-target.json'))
  for (const directory of stateDirectories) {
    const previous = join(renamed, directory), next = join(dataDir, directory)
    try { await stat(next); continue } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    try { await stat(previous) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    await cp(previous, next, { recursive: true, force: false, errorOnExist: true })
  }
  const source = join(plugins, 'chrys-runtime', 'data')
  await copyFileIfAbsent(join(source, 'selected-chrys.json'), join(dataDir, 'selected-chrys.json'))
  await copyFileIfAbsent(join(source, 'install-target.json'), join(dataDir, 'install-target.json'))
  for (const directory of stateDirectories) {
    const previous = join(source, directory), next = join(dataDir, directory)
    try { await stat(next); continue } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    try { await stat(previous) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    await cp(previous, next, { recursive: true, force: false, errorOnExist: true })
  }
  await writeFile(marker, JSON.stringify({ schemaVersion: 2 }), { flag: 'wx', mode: 0o600 })
}
