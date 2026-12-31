// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { rejectLegacyAnalyticsDatabase } from '../server/database-url.js'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, realpath, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { stackValues } from './env-file.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'

export const businessEnvironmentKeys = [
  'ICODE_ACCOUNT_OAUTH_SECRET',
  'ICODE_PROXY_NO_PROXY',
  'ICODE_BUSINESS_NODE_OPTIONS',
  'ICODE_BUSINESS_EXTRA_CA_CERTS_FILE',
  'ICODE_CONTROL_CA_BUNDLE_FILE',
  'ICODE_CONTROL_MEMORY_LIMIT',
  'ICODE_BUSINESS_MEMORY_LIMIT',
  'ICODE_PG_MAX_CONNECTIONS',
  'ICODE_METRICS_TOKEN',
  'ICODE_METRICS_SNAPSHOT_TTL_MS',
  'ICODE_TRACE_SAMPLE_RATIO',
] as const

export interface RuntimeSeed { componentId: string; path: string; source: string }
export interface BusinessRuntime { environmentFile?: string; seedFiles?: RuntimeSeed[] }
export interface PreparedRuntime {
  environment: Record<string, string>
  seeds: Array<RuntimeSeed & { content: string; sha256: string }>
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const relative = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9._/-]+$/.test(value)
  && !isAbsolute(value) && value.split('/').every(part => part !== '.' && part !== '..' && part !== '')

export function checkedBusinessRuntime(value: unknown): BusinessRuntime {
  const input = value as BusinessRuntime
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['environmentFile', 'seedFiles'].includes(key))
    || input.environmentFile !== undefined && (typeof input.environmentFile !== 'string' || !isAbsolute(input.environmentFile))
    || input.seedFiles !== undefined && (!Array.isArray(input.seedFiles) || input.seedFiles.length > 32)) throw new Error('invalid business runtime inputs')
  const destinations = new Set<string>()
  for (const seed of input.seedFiles ?? []) {
    if (!seed || Object.keys(seed).some(key => !['componentId', 'path', 'source'].includes(key))
      || typeof seed.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}-server$/.test(seed.componentId)
      || !relative(seed.path) || typeof seed.source !== 'string' || !isAbsolute(seed.source)
      || destinations.has(`${seed.componentId}/${seed.path}`)) throw new Error('invalid or duplicate runtime seed file')
    destinations.add(`${seed.componentId}/${seed.path}`)
  }
  return input
}

export async function readPrivateRuntimeFile(file: string): Promise<string> {
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) throw new Error('runtime input must be a private regular file of at most 1 MiB')
  const bytes = await readFile(file)
  const content = bytes.toString('utf8')
  if (!Buffer.from(content).equals(bytes) || content.includes('\0')) throw new Error('runtime input must be UTF-8 text without NUL')
  return content
}

export async function readBusinessRuntime(input?: BusinessRuntime): Promise<PreparedRuntime> {
  if (input) checkedBusinessRuntime(input)
  const environment = input?.environmentFile ? stackValues(await readPrivateRuntimeFile(input.environmentFile)) : {}
  rejectLegacyAnalyticsDatabase(environment)
  const unsupported = Object.keys(environment).filter(key => !(businessEnvironmentKeys as readonly string[]).includes(key))
  if (unsupported.length) {
    throw new Error(`runtime environment contains an unsupported key (${unsupported.join(', ')}); migrate business plugin variables into plugins.config / plugins.secrets via deploy.ts convert-legacy`)
  }
  const seeds: PreparedRuntime['seeds'] = []
  for (const seed of input?.seedFiles ?? []) {
    const content = await readPrivateRuntimeFile(seed.source)
    seeds.push({ ...seed, content, sha256: digest(content) })
  }
  return { environment, seeds }
}

async function optional(file: string): Promise<string | undefined> {
  try {
    if (!(await lstat(file)).isFile()) throw new Error('runtime seed destination must be a regular file')
    return await readFile(file, 'utf8')
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

const ownerGroup = (uid: number) => uid === process.getuid?.() ? process.getgid!() : uid

export async function runtimeDirectory(path: string, uid: number, apply: boolean, mode = 0o700) {
  if (process.platform !== 'linux' || !isAbsolute(path) || path.split('/').includes('..')) throw new Error('runtime delivery requires an absolute Linux directory')
  const gid = ownerGroup(uid)
  let parent = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    for (const part of path.split('/').filter(Boolean)) {
      const target = `/proc/self/fd/${parent.fd}/${part}`
      let next: FileHandle
      try { next = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ELOOP' || code === 'ENOTDIR') throw new Error('runtime seed parent must be a real directory')
        if (code !== 'ENOENT') throw error
        if (!apply) return
        await mkdir(target, { mode })
        next = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try { await next.chown(uid, gid); await next.chmod(mode) }
        catch (error) { await next.close(); throw error }
      }
      const previous = parent; parent = next; await previous.close()
    }
  } finally { await parent.close() }
}

async function atomic(file: string, content: string, uid: number, createOnly = false) {
  const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`
  const gid = ownerGroup(uid)
  try {
    const handle = await open(pending, 'wx', 0o600)
    try { await handle.writeFile(content, 'utf8'); await handle.chown(uid, gid); await handle.sync() }
    finally { await handle.close() }
    if (createOnly) await link(pending, file)
    else await rename(pending, file)
  } finally { await rm(pending, { force: true }) }
}

interface RuntimeSeedInput {
  root: string; state: string; componentId: string; path: string; content: string; sha256: string
  apply: boolean; verify?: boolean; uid?: number
}
export async function reconcileRuntimeSeed(input: RuntimeSeedInput) {
  checkedBusinessRuntime({ seedFiles: [{ componentId: input.componentId, path: input.path, source: '/private/seed' }] })
  if (digest(input.content) !== input.sha256) throw new Error('runtime seed transport digest differs')
  if (!input.apply) return reconcileSeed(input)
  await runtimeDirectory(join(input.root, 'config'), process.getuid!(), true, 0o755)
  const markers = join(input.root, 'config', 'runtime-seeds')
  await runtimeDirectory(markers, process.getuid!(), true)
  const unlock = await acquireFileLock(join(markers, '.seed.lock'))
  try { return await reconcileSeed(input) } finally { await unlock() }
}

async function reconcileSeed(input: RuntimeSeedInput) {
  if (process.platform !== 'linux') throw new Error('runtime seed delivery requires a Linux application host')
  const uid = input.uid ?? 1000
  const target = join(input.state, 'business', 'plugins', input.componentId, 'data', input.path)
  const marker = join(input.root, 'config', 'runtime-seeds', `${digest(`${input.componentId}/${input.path}`)}.json`)
  await runtimeDirectory(dirname(target), uid, input.apply)
  await runtimeDirectory(dirname(marker), process.getuid!(), false)
  let parent: FileHandle | undefined
  try { parent = await open(dirname(target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let current: FileHandle | undefined
  try {
    const anchor = parent ? `/proc/self/fd/${parent.fd}` : undefined
    if (anchor && await realpath(anchor) !== dirname(target)) throw new Error('runtime seed parent was redirected')
    const anchoredTarget = anchor ? join(anchor, basename(target)) : target
    try { if (parent) current = await open(anchoredTarget, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error('runtime seed destination must be a regular file')
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const recorded = await optional(marker)
    if (recorded !== undefined) {
      const receipt = JSON.parse(recorded), info = await lstat(marker), directory = await lstat(dirname(marker))
      if (info.uid !== process.getuid!() || info.mode & 0o077 || directory.uid !== process.getuid!() || directory.mode & 0o077) throw new Error('runtime seed receipt must be private and operator-owned')
      if (receipt.schemaVersion !== 1 || receipt.componentId !== input.componentId || receipt.path !== input.path || receipt.sha256 !== input.sha256) throw new Error('runtime seed input changed; manage existing data through its plugin')
      if (!current) throw new Error('initialized runtime seed is missing; explicit recovery is required')
    }
    if (current) {
      const info = await current.stat()
      if (!info.isFile()) throw new Error('runtime seed destination must be a regular file')
      if (info.uid !== uid || (info.mode & 0o777) !== 0o600) throw new Error('runtime seed has incorrect ownership or permissions')
      if (recorded === undefined && (info.size > 1024 * 1024 || digest(await current.readFile('utf8')) !== input.sha256)) throw new Error('unmanaged runtime seed differs; deployment will not overwrite business data')
    }
    if (input.verify && recorded === undefined) throw new Error('runtime seed initialization has no receipt')
    if (input.apply && recorded === undefined) {
      if (!parent) throw new Error('runtime seed parent is missing')
      if (!current) await atomic(anchoredTarget, input.content, uid, true)
      await atomic(marker, JSON.stringify({ schemaVersion: 1, componentId: input.componentId, path: input.path, sha256: input.sha256 }), process.getuid!())
    }
    return { componentId: input.componentId, path: input.path, action: recorded === undefined ? 'initialize' : 'retain' }
  } finally {
    try { await current?.close() } finally { await parent?.close() }
  }
}
