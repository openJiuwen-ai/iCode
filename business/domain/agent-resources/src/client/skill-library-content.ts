// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { readSkillFile, skillPackageMaximumBytes } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { digestSkillFiles, readManagedSkillDirectoryFiles, readManagedSkillLibraryManifest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const physicalPath = async (value: string) => {
  try { return pathKey(await realpath(value)) } catch (error) { if (absent(error)) return pathKey(resolve(value)); throw error }
}

export interface SkillContentRemoval { directory: string; resourceId: string; digest?: string; actualDigest?: string; exists: boolean; manifest: boolean; key: string; modified: boolean; canCopy: boolean; problemKind?: 'missing' | 'invalid'; problem?: string }

export async function inspectSkillContent(root: string, resource: SharedConfigurationResource, resources: SharedConfigurationResource[]): Promise<SkillContentRemoval | undefined> {
  if (resource.payload.kind !== 'skill' || resource.provenance) return undefined
  const directory = resolve(resource.payload.directory), suffix = relative(resolve(root), directory)
  const finish = (state: Omit<SkillContentRemoval, 'key' | 'directory' | 'resourceId'>): SkillContentRemoval => ({ directory, resourceId: resource.id, ...state,
    key: createHash('sha256').update(JSON.stringify([resource.id, resource.revision, directory, resource.payload, state])).digest('hex') })
  const parts = suffix.split(sep)
  if (isAbsolute(suffix) || parts[0] === '..' || !['packages', 'copies'].includes(parts[0]!)) return undefined
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const version = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  if (!(parts[0] === 'copies' && parts.length === 2 && uuid.test(parts[1]!)
    || parts[0] === 'packages' && uuid.test(parts[1]!) && (parts.length === 3 && version.test(parts[2]!)
      || parts.length === 5 && parts[2] === '.cards' && uuid.test(parts[3]!) && version.test(parts[4]!)))) throw new Error('Skill 内容目录不是独立受管目录，未清理')
  let location = resolve(root), exists = true
  for (const part of parts) {
    location = join(location, part)
    try { const info = await lstat(location); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Skill 内容目录含非普通目录或符号链接，未清理') }
    catch (error) { if (!absent(error)) throw error; exists = false; break }
  }
  const target = await physicalPath(directory)
  for (const other of resources) {
    if (other.id !== resource.id && other.payload.kind === 'skill' && await physicalPath(other.payload.directory) === target) throw new Error('Skill 内容目录仍被其他资源卡片引用，未清理')
  }
  let manifest: Awaited<ReturnType<typeof readManagedSkillLibraryManifest>>
  try { manifest = await readManagedSkillLibraryManifest(directory) }
  catch (error) {
    if (absent(error) && !exists) return finish({ exists: false, manifest: false, modified: true, canCopy: false, problemKind: 'missing', problem: '本机资源文件夹已不存在' })
    if (absent(error)) throw new Error('Skill 文件清单缺失，未清理原文件；可单独另存本地副本保留当前内容', { cause: error })
    if (error instanceof SyntaxError) throw new Error('Skill 文件清单损坏，未清理原文件', { cause: error })
    throw error
  }
  if (manifest.resourceId !== resource.id) throw new Error('Skill 内容目录归属已变化，未清理')
  const digest = digestSkillFiles(manifest.files)
  if (digest !== resource.payload.contentDigest || resource.payload.manifest !== directory + '.manifest.json') throw new Error('Skill 文件清单与资源目录不一致，未清理')
  if (!exists) return finish({ exists, manifest: true, digest, modified: true, canCopy: false, problemKind: 'missing', problem: '本机资源文件夹已不存在' })
  const actual = await readManagedSkillDirectoryFiles(directory), actualDigest = digestSkillFiles(actual)
  const primary = actual.find(file => file.path === 'SKILL.md')
  let problem: string | undefined
  if (!primary) problem = '缺少主文件 SKILL.md'
  else {
    const { bytes } = await readSkillFile(join(directory, 'SKILL.md'), skillPackageMaximumBytes)
    if (createHash('sha256').update(bytes).digest('hex') !== primary.sha256) throw new Error('本机文件在检查时已变化，请重新操作')
    problem = skillFrontmatter(bytes.toString('utf8')).error
  }
  return finish({ exists, manifest: true, digest, actualDigest, modified: actualDigest !== digest, canCopy: !problem, ...(problem ? { problem, problemKind: primary ? 'invalid' as const : 'missing' as const } : {}) })
}

export async function planSkillContentRemoval(root: string, resource: SharedConfigurationResource, resources: SharedConfigurationResource[], confirmedKey?: string): Promise<SkillContentRemoval | undefined> {
  const state = await inspectSkillContent(root, resource, resources)
  if (!state) return undefined
  if (confirmedKey !== undefined && state?.key !== confirmedKey) throw new Error('确认后的本机文件已变化；未清理原文件，请重新操作')
  if (state?.exists && state.modified && confirmedKey === undefined) throw new Error('Skill 内容目录已被修改，请先另存本地副本或确认移除；未清理原文件')
  return state
}

export async function removeSkillContent(root: string, resource: SharedConfigurationResource, resources: SharedConfigurationResource[], expected: SkillContentRemoval): Promise<void> {
  const current = await planSkillContentRemoval(root, resource, resources, expected.key)
  if (!current || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Skill 内容目录在清理前已变化，原文件已保留')
  if (current.exists) await rm(current.directory, { recursive: true })
  if (current.manifest) await rm(current.directory + '.manifest.json')
}
