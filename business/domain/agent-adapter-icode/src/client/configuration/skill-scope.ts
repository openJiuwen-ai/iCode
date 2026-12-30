// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ChrysResource, ChrysConfigurationIssue } from '@icode-teams/internal-agent-domain/chrys-configuration'
import type { ChrysSkillScope } from '@icode-teams/internal-agent-domain/chrys-skill-scope'
import { readBoundedFile, resourceFile } from './files.js'
import { skillFile } from './skill-files.js'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown, field: string): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error(`iCode Skill ${field} must be a string array`)
  return value
}

export function skillRoleScope(resource: ChrysResource, profile: unknown): ChrysSkillScope['roles'][number] {
  if (!record(profile) || profile.name !== resource.key || profile.skills !== undefined && !record(profile.skills)) throw new Error('iCode returned an invalid Skill role configuration')
  const skills = (profile.acp !== undefined ? {auto_load_user_agents_skills:false,auto_load_cwd_agents_skills:false} : profile.skills ?? {}) as Record<string, unknown>
  for (const key of ['auto_load_user_agents_skills', 'auto_load_cwd_agents_skills']) if (skills[key] !== undefined && typeof skills[key] !== 'boolean') throw new Error(`iCode Skill ${key} must be boolean`)
  if (skills.inline !== undefined && (!Array.isArray(skills.inline) || !skills.inline.every(item => record(item) && typeof item.name === 'string'))) throw new Error('iCode inline Skill definitions are malformed')
  if (skills.script_timeout !== undefined && (typeof skills.script_timeout !== 'number' || !Number.isFinite(skills.script_timeout) || skills.script_timeout < 0)) throw new Error('iCode Skill script timeout is malformed')
  return { key: resource.key, name: resource.name, paths: strings(skills.paths, 'paths'), sharedUser: skills.auto_load_user_agents_skills !== false, project: skills.auto_load_cwd_agents_skills !== false, inlineNames: ((skills.inline ?? []) as Array<{ name: string }>).map(item => item.name), scriptTimeout: skills.script_timeout === undefined ? 300 : skills.script_timeout as number, scriptExtensions: skills.script_extensions === undefined ? ['.py', '.sh', '.ps1'] : strings(skills.script_extensions, 'script_extensions') }
}

export async function readSkillScope(root: string, key: string, roles: ChrysSkillScope['roles'], skillsRoot?: string, issues?: ChrysConfigurationIssue[]): Promise<ChrysSkillScope> {
  if (Buffer.byteLength(JSON.stringify(roles)) > 128 * 1024) throw new Error('Skill role metadata exceeds the supported inspection limit (128 KiB)')
  const directory = dirname(skillsRoot ? await skillFile(skillsRoot, key) : await resourceFile(root, 'skill', key, false))
  const attachments: ChrysSkillScope['attachments'] = []
  let bytes = 0
  let inspected = 0
  const visit = async (path: string, prefix: string, depth: number) => {
    const entries = (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (++inspected > 500) throw new Error('Skill directory exceeds the supported inspection limit (500 entries)')
      if (!prefix && entry.name === 'SKILL.md') continue
      if (entry.name.startsWith('.teams-')) continue
      if (attachments.length >= 256) throw new Error('Skill attachments exceed the supported inventory limit (256)')
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(path, entry.name)
      try {
      const info = await lstat(full)
      if (info.isSymbolicLink()) { attachments.push({ path: relative, size: info.size, note: '链接文件：未读取外部来源' }); continue }
      if (info.isDirectory()) {
        if (depth >= 3) attachments.push({ path: `${relative}/`, size: 0, note: '更深的目录请在系统文件管理器中查看' })
        else await visit(full, relative, depth + 1)
        continue
      }
      if (!info.isFile()) { attachments.push({ path: relative, size: info.size, note: '非普通文件：不提供预览' }); continue }
      if (!/\.(?:md|txt|json|ya?ml|toml|py|sh|ps1|js|ts|css|html|csv)$/i.test(entry.name) || info.size > 32 * 1024 || bytes + info.size > 128 * 1024) { attachments.push({ path: relative, size: info.size, note: '请在系统文件管理器中查看' }); continue }
      const content = await readBoundedFile(full)
      if (content === undefined) throw new Error('Skill attachment changed while reading; read the Skill again')
      bytes += info.size
      attachments.push({ path: relative, size: info.size, content })
      } catch (error) {
        if (!issues) throw error
        issues.push({kind:'skill',path:full,code:'read',message:`${relative}：附件未能读取`})
        attachments.push({path:relative,size:0,note:'读取失败；请检查原文件'})
      }
    }
  }
  try { await visit(directory, '', 0) }
  catch (error) {
    if (!issues) throw error
    issues.push({kind:'skill',path:directory,code:'read',message:'附件清单未能完整读取，Skill 正文仍可查看。'})
  }
  return { installationPath: directory, scope: 'user', roles, attachments, inventorySource: skillsRoot ?? join(root, 'skills') }
}
