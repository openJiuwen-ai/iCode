// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { skillRelativePath, skillResourceKey } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import type { ChrysConfigurationIssue, ChrysResource } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { supportsTwoLevelSkillDiscovery } from '../version.js'

export const skillDiscoveryDepth = (version?: string) => supportsTwoLevelSkillDiscovery(version) ? 2 : 1

async function info(path: string) {
  try { return await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

export async function linkedSkillPath(skills: string, key: string) {
  const relative = skillRelativePath(key)
  let path = skills
  for (const segment of relative === '.' ? [] : relative.split('/')) {
    path = join(path, segment)
    if ((await info(path))?.isSymbolicLink()) return true
  }
  return false
}

export async function skillFile(skills: string, key: string, create = false) {
  const relative = skillRelativePath(key)
  let directory = skills
  const parts = relative === '.' ? [] : relative.split('/')
  for (const part of parts) {
    if (await info(join(directory, 'SKILL.md'))) throw new Error('Skill boundary changed; read the inventory again')
    directory = join(directory, part)
    if (create) await checkedDirectory(directory, true)
  }
  if (create) return join(directory, 'SKILL.md')
  let resolved: string
  try { resolved = await realpath(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return join(directory, 'SKILL.md')
  }
  await checkedDirectory(resolved)
  return join(resolved, 'SKILL.md')
}

export async function scanSkillFiles(skills: string, depth: number, issues: ChrysConfigurationIssue[]): Promise<ChrysResource[]> {
  const resources: ChrysResource[] = []
  let visited = 0
  const visit = async (directory: string, relative: string, level: number, linked: boolean) => {
    if (++visited > 500) throw new Error('iCode Skill directory exceeds the supported size (500 directories)')
    const declared = join(directory, 'SKILL.md')
    let fileInfo
    try { fileInfo = await info(declared) } catch (error) {
      issues.push({ kind: 'skill', path: declared, code: 'read', message: `${declared}: ${error instanceof Error ? error.message : String(error)}` }); return
    }
    if (fileInfo) {
      const key = skillResourceKey(relative)
      let content: string | undefined, sourceId: string | undefined, failure: string | undefined
      try {
        content = await readBoundedFile(declared)
        if (content === undefined) throw new Error('Skill changed while reading; refresh the inventory')
        const actual = await realpath(declared)
        sourceId = process.platform === 'win32' ? actual.toLowerCase() : actual
      } catch (error) { failure = error instanceof Error ? error.message : String(error) }
      const meta = content === undefined ? undefined : skillFrontmatter(content)
      const skillError = failure ?? meta?.error ?? (!meta?.name || meta.name !== basename(directory) ? 'Skill 名称必须与所在目录一致' : !meta.description?.trim() ? 'Skill 缺少 description' : undefined)
      if (skillError) issues.push({ kind: 'skill', path: declared, code: failure ? 'read' : 'invalid', message: `${declared}: ${skillError}` })
      resources.push({ kind: 'skill', key, name: meta?.name ?? basename(directory), description: meta?.description, path: declared,
        skill: { key: meta?.name ?? basename(directory), ...(sourceId ? { sourceId } : {}) }, ...(linked ? { linked: true } : {}), ...(failure ? { readOnly: true } : {}), ...(skillError ? { skillError } : {}) })
      return
    }
    if (level >= depth) return
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch (error) {
      issues.push({ kind: 'skill', path: directory, code: 'read', message: `${directory}: ${error instanceof Error ? error.message : String(error)}` }); return
    }
    if (entries.length > 500) throw new Error('iCode Skill directory exceeds the supported size')
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const next = relative === '.' ? entry.name : `${relative}/${entry.name}`
      try { skillResourceKey(next) } catch (error) { issues.push({ kind: 'skill', path: join(directory, entry.name), code: 'unsupported', message: String(error) }); continue }
      await visit(join(directory, entry.name), next, level + 1, linked || entry.isSymbolicLink())
    }
  }
  await visit(skills, '.', 0, false)
  return resources
}
