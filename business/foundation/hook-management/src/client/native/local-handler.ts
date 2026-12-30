// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { checkedHookHandlerIndex, hookHandlerDirectory, hookHandlerIndexFile, type HookHandlerIndex, type HookHandlerInterpreter } from '@icode-teams/plugin-sdk/host/hook-handler'
import type { NativeHookRequest } from '../../contract.js'

export type LocalHandlerDeclaration = NonNullable<NativeHookRequest['handler']>
export interface LocalHandlerRecord { path: string; sha256: string; interpreter: HookHandlerInterpreter; argv?: string[]; timeoutMs: number; maxWaitMs?: number; contextEnvironment?: string }

const handlerLimit = 20 * 1024 * 1024
const defaultHandlerTimeoutMs = 60_000
export const effectiveHandlerWaitMs = (declaration: { timeoutMs?: number; maxWaitMs?: number; contextEnvironment?: string }): number =>
  declaration.maxWaitMs ?? declaration.timeoutMs ?? defaultHandlerTimeoutMs
const interpreterByExtension: Record<string, HookHandlerInterpreter> = { '.js': 'node', '.mjs': 'node', '.cjs': 'node', '.sh': 'shell', '.ps1': 'powershell' }

const absolutePath = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)

export function clientDataDirectory(pluginDataDir: string): string {
  const clientDataDir = dirname(dirname(dirname(pluginDataDir)))
  if (basename(pluginDataDir) !== 'data'
    || basename(dirname(pluginDataDir)) !== 'hook-management'
    || basename(dirname(dirname(pluginDataDir))) !== 'plugins') {
    throw new Error('Hook manager data directory does not match <clientDataDir>/plugins/hook-management/data')
  }
  return clientDataDir
}

function interpreterFor(declaration: LocalHandlerDeclaration): HookHandlerInterpreter {
  if (declaration.interpreter !== undefined) return declaration.interpreter
  const inferred = interpreterByExtension[extname(declaration.path).toLowerCase()]
  if (!inferred) throw new Error('The local Hook handler interpreter must be declared for an unrecognized extension')
  return inferred
}

async function writePrivate(path: string, data: Buffer): Promise<void> {
  const file = await open(path, 'w', 0o600)
  try { await file.writeFile(data); await file.sync() } finally { await file.close() }
}

export async function installLocalHandler(clientDataDir: string, nativeId: string, declaration: LocalHandlerDeclaration): Promise<LocalHandlerRecord> {
  const source = declaration.path
  if (!absolutePath(source)) throw new Error('The local Hook handler path must be absolute')
  let info
  try { info = await lstat(source) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The local Hook handler source ${source} does not exist`)
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The local Hook handler source must be a regular file')
  if (info.size > handlerLimit) throw new Error('The local Hook handler exceeds the 20 MiB size limit')
  const bytes = await readFile(source)
  if (bytes.length > handlerLimit) throw new Error('The local Hook handler exceeds the 20 MiB size limit')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const interpreter = interpreterFor(declaration), timeoutMs = declaration.timeoutMs ?? defaultHandlerTimeoutMs, argv = declaration.argv, maxWaitMs = effectiveHandlerWaitMs(declaration)
  const directory = join(clientDataDir, 'hook-management', 'handlers', nativeId)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const stable = join(directory, basename(source))
  await writePrivate(stable, bytes)
  const index: HookHandlerIndex = { registrationId: nativeId, handler: stable, sha256, interpreter, timeoutMs, maxWaitMs, ...(argv === undefined ? {} : { argv }) }
  checkedHookHandlerIndex(index)
  const indexDirectory = join(clientDataDir, hookHandlerDirectory)
  await mkdir(indexDirectory, { recursive: true, mode: 0o700 })
  await writePrivate(join(indexDirectory, hookHandlerIndexFile(nativeId)), Buffer.from(JSON.stringify(index)))
  return { path: stable, sha256, interpreter, timeoutMs, maxWaitMs, ...(declaration.contextEnvironment ? {contextEnvironment:declaration.contextEnvironment} : {}), ...(argv === undefined ? {} : { argv }) }
}

export async function uninstallLocalHandler(clientDataDir: string, nativeId: string): Promise<void> {
  await rm(join(clientDataDir, hookHandlerDirectory, hookHandlerIndexFile(nativeId)), { force: true })
  await rm(join(clientDataDir, 'hook-management', 'handlers', nativeId), { recursive: true, force: true })
}
