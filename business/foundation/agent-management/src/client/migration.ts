// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { readFile, mkdir, writeFile, stat, open, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { AgentInstanceStore } from './instances.js'
import { fileAgentToolStateStore } from './provider-state.js'
import { fileWorkDefaultStore } from './work-default-store.js'

async function copyFileIfAbsent(source: string, target: string) {
  try { await stat(target); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let bytes: Buffer
  try { bytes = await readFile(source) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
}
async function writeJsonAtomic(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const staged = `${file}.part-${randomUUID()}`
  try {
    const handle = await open(staged, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() }
    finally { await handle.close() }
    await rename(staged, file)
  } finally { await rm(staged, { force: true }) }
}
async function readLegacySelectedIcodeEntry(pluginsDir: string): Promise<string | undefined> {
  for (const name of ['agent-adapter-icode', 'agent-adapter-chrys', 'chrys-runtime']) {
    let raw: string
    try { raw = await readFile(join(pluginsDir, name, 'data', 'selected-chrys.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) }
    catch (error) {
      throw pluginStateError(`Legacy selected iCode record is damaged: ${error instanceof Error ? error.message : String(error)}`)
    }
    const entry = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { entry?: unknown }).entry : undefined
    if (typeof entry === 'string' && entry.length > 0 && isAbsolute(entry)) return resolve(entry)
    return undefined
  }
  return undefined
}
async function migrateLegacyIcodeSelection(dataDir: string) {
  const marker = join(dataDir, 'icode-multi-instance-migration-v1.json')
  let markerValue: unknown
  try {
    markerValue = JSON.parse(await readFile(marker, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error instanceof SyntaxError ? pluginStateError(`iCode multi-instance migration marker is damaged: ${error.message}`) : error
  }
  if (markerValue !== undefined) {
    if ((markerValue as { schemaVersion?: unknown } | null)?.schemaVersion !== 1) throw pluginStateError('Invalid iCode multi-instance migration marker')
    return
  }
  const plugins = dirname(dirname(dataDir))
  const entry = await readLegacySelectedIcodeEntry(plugins)
  if (entry) {
    const preferences = fileAgentToolStateStore(dataDir)
    const attachment = await preferences.read('chrys')
    if (!attachment.removed.includes(entry)) {
      if (!attachment.attached.includes(entry)) {
        await preferences.setAttached('chrys', entry, true)
      }
      const workDefault = fileWorkDefaultStore(dataDir)
      if (await workDefault.read() === null) {
        await workDefault.set({ adapterId: 'chrys', instanceId: entry, environment: 'local' })
      }
    }
  }
  await writeJsonAtomic(marker, { schemaVersion: 1 })
}
export async function migrateAgentManagement(dataDir: string) {
  const marker = join(dataDir, 'adapter-migration-v2.json')
  let markerValue: unknown
  try {
    markerValue = JSON.parse(await readFile(marker, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error instanceof SyntaxError ? pluginStateError(`Agent adapter migration marker is damaged: ${error.message}`) : error
  }
  if (markerValue !== undefined) {
    if ((markerValue as { schemaVersion?: unknown } | null)?.schemaVersion !== 2) throw pluginStateError('Invalid Agent adapter migration marker')
    await migrateLegacyIcodeSelection(dataDir)
    return
  }
  const plugins = dirname(dirname(dataDir)), oldTools = join(plugins, 'agent-tool-management', 'data'), oldChrys = join(plugins, 'chrys-runtime', 'data')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  await copyFileIfAbsent(join(oldTools, 'provider-state.json'), join(dataDir, 'provider-state.json'))
  await copyFileIfAbsent(join(oldChrys, 'terminal-preference.json'), join(dataDir, 'terminal-preference.json'))
  let native: unknown
  try { native = JSON.parse(await readFile(join(oldTools, 'codex-installations.json'), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error instanceof SyntaxError ? pluginStateError(`Invalid legacy Agent instance records: ${error.message}`) : error
  }
  if (native !== undefined) {
    if (!Array.isArray(native)) throw pluginStateError('Invalid legacy Agent instance records')
    const store = new AgentInstanceStore(dataDir)
    await store.mutate(items => {
      const ids = new Set(items.map(item => item.installation.id))
      return [...items, ...native.filter(item => !ids.has(item.id)).map(installation => ({ adapterId: 'codex', installation }))]
    })
  }
  await writeFile(marker, JSON.stringify({ schemaVersion: 2 }), { flag: 'wx', mode: 0o600 })
  await migrateLegacyIcodeSelection(dataDir)
}
