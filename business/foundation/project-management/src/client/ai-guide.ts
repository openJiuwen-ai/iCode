// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { ClientBuiltinResources } from '@icode-teams/plugin-sdk/host'
import { FAILSAFE_SCHEMA, load, YAMLException } from 'js-yaml'
import { fail } from '../shared/validation.js'
import { sameCanonicalPath } from './repository.js'

export interface GuideSkill {
  name: string
  title: string
  path: string
  description: string
  example?: string
  error?: string
}

export interface ProjectAiGuide {
  directory: string
  hasRules: boolean
  skills: GuideSkill[]
}

export interface GuideSource {
  path: string
  content: string
  modifiedAt: number
  bodyOffset?: number
  files: Array<{ path: string; id: string }>
}

export interface GuideFile {
  base64: string
}

async function entry(root: string, path: string) {
  const file = join(root, path)
  let info
  try { info = await lstat(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink()) return
  if (!sameCanonicalPath(await realpath(file), file)) return fail(400, 'guide-path-changed', '项目文件路径已变化，请刷新')
  return info
}

const skillHeader = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

function describeSkill(path: string, directory: string, text: string, header: RegExpMatchArray | null): GuideSkill {
  const invalid = (error: string): GuideSkill => ({ path, name: directory, title: directory, description: '', error })
  if (!header) return invalid('SKILL.md 缺少 YAML 元数据')
  let data: unknown
  try {
    data = load(header[1], { schema: FAILSAFE_SCHEMA, maxAliases: 0, maxDepth: 20 })
  } catch (error) {
    if (!(error instanceof YAMLException)) throw error
    return invalid('SKILL.md 的 YAML 元数据格式有误')
  }
  const field = (value: unknown, key: string) => {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return ''
    const item = (value as Record<string, unknown>)[key]
    return typeof item === 'string' ? item.trim() : ''
  }
  const name = field(data, 'name')
  const description = field(data, 'description')
  if (!name || !description) return invalid('SKILL.md 缺少名称或使用说明')
  const metadata = data && typeof data === 'object' && 'metadata' in data ? data.metadata : undefined
  const example = field(metadata, 'example')
  const heading = text.slice(header[0].length).match(/^#[ \t]+(.+)$/m)?.[1].trim()
  return {
    path, name, title: field(metadata, 'title') || heading || name,
    description, ...(example && { example }),
  }
}

const maxFileBytes = 512 * 1024
const maxEntries = 200
const maxTotalBytes = 8 * 1024 * 1024

async function readBytes(root: string, path: string, info: Stats, budget: number) {
  const limit = Math.min(maxFileBytes, budget)
  const handle = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = await handle.stat()
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) {
      return fail(409, 'guide-path-changed', '项目文件已变化，请刷新')
    }
    if (current.size > limit) return fail(400, 'guide-too-large', `${path} 超出 AI 指南读取限制`)
    const buffer = Buffer.alloc(current.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== current.size) return fail(409, 'guide-file-changed', '项目文件已变化，请刷新')
    return buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function readText(root: string, path: string, info: Stats, budget: number) {
  return new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(root, path, info, budget))
}

async function skillFiles(root: string, folder: string) {
  const files: Array<{ path: string; id: string; info: Stats }> = []
  let entries = 0
  async function visit(prefix: string, depth: number) {
    const dir = await opendir(join(root, folder, prefix))
    for await (const item of dir) {
      if (++entries > 500 || depth > 12) return fail(400, 'guide-too-large', 'Skill 文件过多或目录层级过深')
      if (item.name.startsWith('.') || item.name === 'node_modules' || item.name === '__pycache__' || item.isSymbolicLink()) continue
      const path = prefix + item.name
      if (path === 'SKILL.md' || !item.name.trim() || /[\\:\p{Cc}]/u.test(path) || path.length > 1024) continue
      const info = await entry(root, folder + '/' + path)
      if (!info) continue
      if (info.isDirectory()) await visit(path + '/', depth + 1)
      else if (info.isFile()) {
        const id = createHash('sha256').update(JSON.stringify([root, folder, path, info.dev, info.ino, info.size, info.mtimeMs])).digest('hex')
        files.push({ path, id, info })
      }
    }
  }
  await visit('', 1)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export async function readProjectAiGuide(
  root: string, resources?: ClientBuiltinResources, path?: string, fileId?: string,
): Promise<ProjectAiGuide | GuideSource | GuideFile> {
  if (sameCanonicalPath(root, await realpath(homedir()))) {
    return fail(400, 'guide-user-directory', '用户主目录不能作为项目 AI 指南来源')
  }
  const rules = await entry(root, 'AGENTS.md')
  if (rules && !rules.isFile()) return fail(400, 'invalid-guide-file', 'AGENTS.md 不是普通文件')
  const guide: ProjectAiGuide = { directory: basename(root), hasRules: Boolean(rules), skills: [] }
  if (path === 'AGENTS.md') {
    if (!rules) return fail(404, 'guide-source-missing', '项目规范已移除，请刷新')
    return { path, content: await readText(root, path, rules, maxFileBytes), modifiedAt: rules.mtimeMs, files: [] }
  }

  let remaining = maxTotalBytes
  let count = 0
  let builtinNames: Set<string> | undefined
  for (const base of ['.agents/skills', '.agent/skills']) {
    const folder = await entry(root, base)
    if (!folder) continue
    if (!folder.isDirectory()) return fail(400, 'invalid-guide-directory', `${base} 不是目录`)
    const directory = await opendir(join(root, base))
    for await (const child of directory) {
      if (!child.isDirectory()) continue
      if (++count > maxEntries) return fail(400, 'guide-too-large', `项目 Skill 目录超过 ${maxEntries} 个`)
      const skillFolder = `${base}/${child.name}`
      const relative = `${skillFolder}/SKILL.md`
      if (path && relative !== path) continue
      const info = await entry(root, relative)
      if (!info) continue
      if (!info.isFile()) return fail(400, 'invalid-guide-file', `${relative} 不是普通文件`)
      builtinNames ??= new Set(resources ? (await resources.skills()).map(item => item.artifact.name) : [])
      if (builtinNames.has(child.name)) continue
      const text = await readText(root, relative, info, remaining)
      remaining -= info.size
      const header = text.match(skillHeader)
      const skill = describeSkill(relative, child.name, text, header)
      if (builtinNames.has(skill.name)) continue
      if (path) {
        const files = await skillFiles(root, skillFolder)
        if (fileId !== undefined) {
          const file = files.find(item => item.id === fileId)
          if (!file) return fail(404, 'guide-source-missing', 'Skill 文件已变化，请重新打开')
          const bytes = await readBytes(root, skillFolder + '/' + file.path, file.info, maxFileBytes)
          return { base64: bytes.toString('base64') }
        }
        return {
          path, content: text, modifiedAt: info.mtimeMs, bodyOffset: header?.[0].length ?? 0,
          files: files.map(({ path, id }) => ({ path, id })),
        }
      }
      guide.skills.push(skill)
    }
  }
  if (path) return fail(404, 'guide-source-missing', '未找到项目 Skill，请刷新')
  guide.skills.sort((a, b) => a.path.localeCompare(b.path))
  return guide
}
