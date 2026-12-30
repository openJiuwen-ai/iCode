// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

const queues = new Map<string, Promise<void>>()
const recentLimit = 5

type WorkingDirectories = { directories: Record<string, string>; recentDirectories: Record<string, string[]> }
const validKey = (key: string) => {
  let value: unknown
  try { value = JSON.parse(key) } catch { throw damaged() }
  return Array.isArray(value) && value.length === 2 && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 4096 && !item.includes('\0'))
}
const validPath = (cwd: unknown): cwd is string => typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0')
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const validDirectories = (value: unknown): value is Record<string, string> => isRecord(value) && Object.entries(value).every(([key, cwd]) => validKey(key) && validPath(cwd))
const damaged = () => new Error('工作目录记录损坏，无法恢复')

export function fileWorkingDirectoryStore(dataDir: string) {
  const file = join(dataDir, 'working-directories.json')
  const snapshot = async (): Promise<WorkingDirectories> => {
    let raw: string
    try { raw = await readFile(file, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directories: {}, recentDirectories: {} }; throw error }
    let value: unknown
    try { value = JSON.parse(raw) } catch { throw damaged() }
    if (isRecord(value) && !Object.hasOwn(value, 'version') && validDirectories(value)) return { directories: value, recentDirectories: Object.fromEntries(Object.entries(value).map(([key, cwd]) => [key, [cwd]])) }
    if (!isRecord(value) || value.version !== 2 || Object.keys(value).some(key => !['version', 'directories', 'recentDirectories'].includes(key)) || !validDirectories(value.directories) || !isRecord(value.recentDirectories)) throw damaged()
    const { directories, recentDirectories } = value
    if (Object.keys(directories).length !== Object.keys(recentDirectories).length || Object.entries(recentDirectories).some(([key, paths]) => !validKey(key) || !Array.isArray(paths) || paths.length < 1 || paths.length > recentLimit || !paths.every(validPath) || new Set(paths).size !== paths.length || paths[0] !== directories[key])) throw damaged()
    return { directories, recentDirectories: recentDirectories as Record<string, string[]> }
  }
  return {
    snapshot,
    read: async () => (await snapshot()).directories,
    set(key: string, cwd: string) {
      const previous = queues.get(file) ?? Promise.resolve()
      const next = previous.then(async () => {
        if (!validKey(key) || !validPath(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('工作目录必须是有效的绝对目录路径')
        await mkdir(dataDir, { recursive: true, mode: 0o700 })
        const release = await acquireFileLock(join(dataDir, 'working-directories.lock'))
        const staged = `${file}.part-${randomUUID()}`
        try {
          const current = await snapshot()
          current.directories[key] = cwd
          current.recentDirectories[key] = [cwd, ...(current.recentDirectories[key] ?? []).filter(path => path !== cwd)].slice(0, recentLimit)
          await writeFile(staged, JSON.stringify({ version: 2, ...current }), { mode: 0o600, flag: 'wx', flush: true })
          await rename(staged, file)
          return current
        } finally { try { await rm(staged, { force: true }) } finally { await release() } }
      })
      const settled = next.then(() => undefined, () => undefined)
      queues.set(file, settled)
      void settled.then(() => { if (queues.get(file) === settled) queues.delete(file) })
      return next
    },
  }
}
