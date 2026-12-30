// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sameHostPath } from './installation-path.js'
import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { searchPath } from './runtime-command.js'

export const chrysPyPackageName = 'iCode-TUI'

export function uvBinaryPath(explicit?: string): string {
  const configured = (explicit ?? process.env.ICODE_UV_BINARY)?.trim()
  if (configured) return configured
  return process.platform === 'win32' ? 'uv.exe' : 'uv'
}

export function uvToolEnvironment(toolRoot?: string): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(toolProcessEnvironment()).filter(([key, value]) => value !== undefined && (/^UV_/i.test(key) || /^(?:ALL|HTTP|HTTPS|NO)_PROXY$/i.test(key) || /^(?:SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE)$/i.test(key)))) as NodeJS.ProcessEnv
  if (!toolRoot) return environment
  return {
    ...environment,
    UV_TOOL_DIR: join(toolRoot, 'tools'),
    UV_TOOL_BIN_DIR: join(toolRoot, 'bin'),
    UV_CACHE_DIR: join(toolRoot, 'uv-cache'),
    UV_PYTHON_INSTALL_DIR: join(toolRoot, 'uv-python'),
  }
}

export type UvRunner = (command: string, args: string[], options: { timeoutMs: number; logFile?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }) => Promise<{ code: number; output: string }>
export type UvToolCommandOptions = { run: UvRunner; timeoutMs: number; logFile?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }

export async function runUvTool(args: string[], options: UvToolCommandOptions & { binary?: string }): Promise<{ code: number; output: string }> {
  try {
    return await options.run(uvBinaryPath(options.binary), args, { timeoutMs: options.timeoutMs, logFile: options.logFile, signal: options.signal, env: options.env ?? uvToolEnvironment() })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到 uv；无法读取或维护已有的 uv 安装。请先安装 uv 后重试', { cause: error })
    throw error
  }
}

export type UvToolOptions = { run: UvRunner; binary?: string; toolRoot?: string; timeoutMs?: number; logFile?: string; signal?: AbortSignal }

export async function restoreUvToolInstallation(version: string, options: UvToolOptions) {
  try {
    return await runUvTool(['tool', 'install', '--force', `${chrysPyPackageName}==${version}`], {
      ...options, timeoutMs: options.timeoutMs ?? 10 * 60_000, env: uvToolEnvironment(options.toolRoot),
    })
  } finally {
    invalidateUvToolEntries()
  }
}

export async function uvToolUninstall(options: UvToolOptions) {
  try {
    return await runUvTool(['tool', 'uninstall', chrysPyPackageName], {
      ...options, timeoutMs: options.timeoutMs ?? 60_000, env: uvToolEnvironment(options.toolRoot),
    })
  } finally {
    invalidateUvToolEntries()
  }
}

export interface UvToolEntry { environment: string; version?: string }

export function uvEntryFor(entries: ReadonlyMap<string, UvToolEntry>, entry: string) {
  const matches = [...entries].filter(([path]) => sameHostPath(path, entry))
  if (matches.length > 1) throw new Error('uv 清单中有多个匹配的 iCode 入口，请检查安装')
  return matches[0]?.[1]
}

export type UvInventory = { ok: true; entries: Map<string, UvToolEntry> } | { ok: false; error: string }

export async function uvToolInventory(options: { run: UvRunner; binary?: string; toolRoot?: string; fresh?: boolean }): Promise<UvInventory> {
  return readUvInventory(options, options.fresh === true)
}

export async function uvToolEntries(options: { run: UvRunner; binary?: string; toolRoot?: string }): Promise<Map<string, UvToolEntry>> {
  const inventory = await readUvInventory(options, true)
  if (!inventory.ok) throw new Error(inventory.error)
  return inventory.entries
}

async function readUvInventory(options: { run: UvRunner; binary?: string; toolRoot?: string }, fresh: boolean): Promise<UvInventory> {
  const binary = uvBinaryPath(options.binary)
  const env = { ...toolProcessEnvironment(), ...uvToolEnvironment(options.toolRoot) }
  const environmentKey = createHash('sha256').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')
  let identity: string | undefined
  try { identity = await uvBinaryIdentity(binary) }
  catch (error) { return { ok: false, error: uvUnreadable(error) } }
  if (identity === undefined) return { ok: true, entries: new Map() }
  const cacheKey = `${binary}|${identity}|${environmentKey}`
  if (!fresh) {
    const cached = uvInventoryCache.get(cacheKey)
    if (cached) {
      if (cached.expiresAt > Date.now()) return structuredClone(cached.result)
      uvInventoryCache.delete(cacheKey)
    }
    const pending = pendingUvInventories.get(cacheKey)
    if (pending) return structuredClone(await pending)
  }
  uvInventoryCache.delete(cacheKey)
  const pending = (async (): Promise<UvInventory> => {
    let listed: { code: number; output: string }
    try { listed = await runUvTool(['tool', 'list', '--show-paths'], { run: options.run, binary, timeoutMs: 30_000, env }) }
    catch (error) { return { ok: false, error: uvUnreadable(error) } }
    if (listed.code !== 0) return { ok: false, error: `uv tool list failed (${listed.code}): ${listed.output.trim().slice(0, 200)}` }
    const parsed = parseUvToolList(listed.output)
    return typeof parsed === 'string' ? { ok: false, error: parsed } : { ok: true, entries: parsed }
  })()
  pendingUvInventories.set(cacheKey, pending)
  try {
    const result = await pending
    if (pendingUvInventories.get(cacheKey) === pending) {
      setCachedUvInventory(cacheKey, result, result.ok ? UV_INVENTORY_SUCCESS_TTL_MS : UV_INVENTORY_FAILURE_TTL_MS)
    }
    return structuredClone(result)
  } finally {
    if (pendingUvInventories.get(cacheKey) === pending) pendingUvInventories.delete(cacheKey)
  }
}

function uvUnreadable(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  const detail = error instanceof Error ? error.message : String(error)
  return `uv could not be read${code ? ` (${code})` : ''}: ${detail.slice(0, 200)}`
}

export function invalidateUvToolEntries() { pendingUvInventories.clear(); uvInventoryCache.clear() }

const UV_INVENTORY_SUCCESS_TTL_MS = 30_000
const UV_INVENTORY_FAILURE_TTL_MS = 10_000
const MAX_UV_INVENTORY_CACHE_ENTRIES = 32
const pendingUvInventories = new Map<string, Promise<UvInventory>>()
const uvInventoryCache = new Map<string, { result: UvInventory; expiresAt: number }>()

function setCachedUvInventory(cacheKey: string, result: UvInventory, ttlMs: number) {
  const now = Date.now()
  if (uvInventoryCache.size >= MAX_UV_INVENTORY_CACHE_ENTRIES) {
    for (const [key, entry] of uvInventoryCache) {
      if (entry.expiresAt <= now) uvInventoryCache.delete(key)
    }
    while (uvInventoryCache.size >= MAX_UV_INVENTORY_CACHE_ENTRIES) {
      const oldest = uvInventoryCache.keys().next().value
      if (oldest === undefined) break
      uvInventoryCache.delete(oldest)
    }
  }
  uvInventoryCache.set(cacheKey, { result: structuredClone(result), expiresAt: now + ttlMs })
}

async function uvBinaryIdentity(binary: string): Promise<string | undefined> {
  const candidates = isAbsolute(binary) ? [binary]
    : searchPath().split(delimiter).filter(Boolean).map(directory => join(directory, binary))
  let failure: unknown
  for (const candidate of candidates) {
    try {
      const item = await stat(candidate, { bigint: true })
      return `${resolve(candidate)}:${item.dev}:${item.ino}:${item.mtimeNs}:${item.size}`
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') failure ??= error
    }
  }
  if (failure) throw failure
  return undefined
}

function parseUvToolList(output: string): Map<string, UvToolEntry> | string {
  const entries = new Map<string, UvToolEntry>()
  let current: { name: string; version?: string; environment?: string } | undefined
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim() || /^warning:/i.test(line.trim())) continue
    if (/^no tools installed$/i.test(line.trim())) continue
    const header = line.match(/^(\S+) v([^\s(]+)(?: \((.+)\))?$/)
    if (header) { current = { name: header[1]!, version: header[2]!, environment: header[3] }; continue }
    const executable = line.match(/^- (\S+)(?: \((.+)\))?$/)
    if (!executable || !current || !executable[2] || !current.environment) return `cannot parse uv tool list output: ${line.slice(0, 160)}`
    if (current.name.toLowerCase() === chrysPyPackageName.toLowerCase() && isAbsolute(executable[2])) {
      entries.set(resolve(executable[2]), { environment: resolve(current.environment), version: current.version })
    }
  }
  return entries
}
