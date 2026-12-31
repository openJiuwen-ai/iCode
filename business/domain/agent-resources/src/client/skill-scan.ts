// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { access, lstat, opendir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DirectoryResult, DiscoveryDepth, SkillLocation } from '../shared/skill-discovery.js'

export const discoveryId = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const discoveryPathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export const discoveryProblem = (error: unknown) => error instanceof Error ? error.message : String(error)
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const excluded = new Set(['node_modules', '__pycache__', 'bower_components', 'cache', 'tmp', 'temp', '$recycle.bin', 'system volume information'])

export function customPath(input: string) {
  if (typeof input !== 'string' || !isAbsolute(input) || input.includes('\0') || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input))) throw new Error('请输入本机绝对路径')
  const path = resolve(input)
  if (dirname(path) === path || discoveryPathKey(path) === discoveryPathKey(homedir())) throw new Error('请选择更具体的文件夹，不能选择整盘或用户主目录')
  return path
}

export async function inspectCustomDirectory(input: string): Promise<SkillLocation> {
  const path = customPath(input)
  const physicalPath = customPath(await realpath(path))
  if (discoveryPathKey(physicalPath) === discoveryPathKey(await realpath(homedir()))) throw new Error('请选择用户主目录下更具体的文件夹')
  if (!(await stat(physicalPath)).isDirectory()) throw new Error('请选择文件夹')
  await access(physicalPath, constants.R_OK | constants.X_OK)
  return { id: discoveryId('custom', discoveryPathKey(path)), kind: 'custom', name: basename(path), path, physicalPath }
}

interface ScanInput {
  locationId: string
  directory: string
  depth: DiscoveryDepth
  optional: boolean
  signal: AbortSignal
}
export async function scanSkillDirectory({ locationId, directory, depth, optional, signal }: ScanInput): Promise<DirectoryResult> {
  if (![0, 1, 2].includes(depth) || !isAbsolute(directory)) throw new Error('发现目录或深度无效')
  const result: DirectoryResult = { directory, missing: false, truncated: false, problems: [], hits: [] }
  const queue = [{ entry: directory, level: 0 }]
  for (const { entry, level } of queue) {
    signal.throwIfAborted()
    try {
      const info = await lstat(entry).catch(error => {
        if (!level && optional && isMissing(error)) return undefined
        throw error
      })
      if (!info) { result.missing = true; continue }
      const link = info.isSymbolicLink()
      if (link && !(await stat(entry)).isDirectory()) {
        if (!level) throw new Error('位置没有指向目录')
        continue
      }
      if (!link && !info.isDirectory()) throw new Error('不是文件夹')
      const physical = await realpath(entry)
      signal.throwIfAborted()
      const main = join(physical, 'SKILL.md')
      const file = await lstat(main).catch(error => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (file) {
        if (!(file.isSymbolicLink() ? await stat(main) : file).isFile()) throw new Error('SKILL.md 不是文件')
        const rootKey = discoveryPathKey(physical)
        result.hits.push({
          candidateId: discoveryId(locationId, directory, entry, rootKey), locationId, rootKey, directory, entry,
          name: basename(entry), parent: level > 1 ? relative(directory, dirname(entry)) : '',
        })
        continue
      }
      if ((link && level > 0) || level === depth || result.truncated) continue
      signal.throwIfAborted()
      for await (const child of await opendir(physical, { bufferSize: 32 })) {
        signal.throwIfAborted()
        if ((!child.isDirectory() && !child.isSymbolicLink()) || child.name.startsWith('.') || excluded.has(child.name.toLowerCase())) continue
        if (queue.length > 500) { result.truncated = true; break }
        queue.push({ entry: join(entry, child.name), level: level + 1 })
      }
    } catch (error) {
      signal.throwIfAborted()
      result.problems.push(entry + ' · ' + discoveryProblem(error))
    }
  }
  signal.throwIfAborted()
  return result
}
