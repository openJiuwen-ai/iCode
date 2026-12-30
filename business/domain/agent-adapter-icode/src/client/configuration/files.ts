// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationErrorMessage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { linkedSkillPath, skillFile, scanSkillFiles, skillDiscoveryDepth } from './skill-files.js'
import { skillRelativePath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { assertUnchangedManagedIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
export { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { createHash, randomUUID } from 'node:crypto'
import { open, readdir, realpath, rename, rm, link } from 'node:fs/promises'
import { verifyCommittedDocument } from './commit.js'
import { join, dirname, basename } from 'node:path'
import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'
import type { ChrysConfigurationDocument, ChrysResource, ChrysResourceKind, ChrysConfigurationIssue } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { icodeHookEvents, parseIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { configurationWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const hookFiles: Record<string, string> = { 'hooks-yaml': 'hooks.yaml', 'hooks-yml': 'hooks.yml', 'hooks-json': 'hooks.json' }
function hookMetadata(content: string, key: string) {
  try { return { hookCount: parseIcodeHooks(content, key === 'hooks-json' ? 'json' : 'yaml').hooks.length } }
  catch (error) { return { hookError: error instanceof Error ? error.message : String(error) } }
}

const checkedSkillKey = (key: string) => {
  if (key.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) throw new Error('Skill name must use lowercase letters, numbers and single hyphens')
}
const limit = 256 * 1024
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export const revision = (content: string) => createHash('sha256').update(content).digest('hex')
const parseYaml = (content: string): unknown => {
  try { return load(content) }
  catch { throw new Error('iCode configuration YAML is malformed; check the original document') }
}
const parseJson = (content: string): unknown => {
  try { return JSON.parse(content) }
  catch { throw new Error('iCode configuration JSON is malformed; check the original document') }
}


export async function isLinkedSkill(root: string, key: string): Promise<boolean> {
  return linkedSkillPath(join(root, 'skills'), key)
}
export async function resourceFile(root: string, kind: 'skill' | 'hook', key: string, create = false) {
  await checkedDirectory(root, create)
  const directory = join(root, kind === 'skill' ? 'skills' : 'hooks')
  await checkedDirectory(directory, create)
  if (kind === 'hook') {
    if (!hookFiles[key]) throw new Error('Unsupported iCode hook file')
    return join(directory, hookFiles[key])
  }
  return skillFile(directory, key, create)
}

export async function listFileResources(root: string, skillsOnly = false, linkedSharedSkills = false, hooksOnly = false, options: { version?: string; issues?: ChrysConfigurationIssue[]; userShared?: boolean } = {}): Promise<ChrysResource[]> {
  const resources: ChrysResource[] = []
  const failed = (kind: 'skill' | 'hook', path: string, error: unknown) => {
    if (!options.issues) throw new Error(`Native ${kind} source could not be read: ${path}`)
    options.issues.push({ kind, path, code: 'read', message: `${path}：${configurationErrorMessage(error)}` })
  }
  try {
    if (options.userShared) root = await physicalSharedSkillRoot(root)
    if (!await checkedDirectory(root)) return resources
  }
  catch (error) { failed(hooksOnly ? 'hook' : 'skill', root, error); return resources }
  const skills = join(root, 'skills')
  try { if (!hooksOnly && await checkedDirectory(skills)) {
    const found = await scanSkillFiles(skills, skillDiscoveryDepth(options.version), options.issues ?? [])
    resources.push(...found.map(item => linkedSharedSkills ? { ...item, linked: undefined } : item))
  } } catch (error) { failed('skill', skills, error) }
  const hooks = join(root, 'hooks')
  try { if (!skillsOnly && await checkedDirectory(hooks)) for (const [key, filename] of Object.entries(hookFiles)) {
    const content = await readBoundedFile(join(hooks, filename))
    if (content !== undefined) {
      resources.push({ kind: 'hook', key, name: filename, ...hookMetadata(content, key) })
      break
    }
  } } catch (error) { failed('hook', hooks, error) }
  return resources
}

export async function profileFilesRevision(root: string, kind: ChrysResourceKind) {
  const directory = join(root, kind === 'agent' ? 'agents' : 'models')
  if (!await checkedDirectory(root) || !await checkedDirectory(directory)) return revision('')
  const entries = await readdir(directory)
  if (entries.length > 500) throw new Error('iCode profile directory exceeds the supported size')
  const hash = createHash('sha256')
  for (const name of entries.sort()) {
    if (!/\.(yaml|yml)$/.test(name)) continue
    const content = await readBoundedFile(join(directory, name))
    if (content === undefined) throw new Error('iCode profile changed while reading')
    const data = parseYaml(content)
    if (!record(data) || typeof data.name !== 'string' || !data.name.trim()
      || kind === 'model' && data.id !== undefined && (typeof data.id !== 'string' || !data.id.trim())) throw new Error('iCode profile source is malformed; repair the original file before applying configuration')
    hash.update(JSON.stringify([name, content]))
  }
  return hash.digest('hex')
}

export function validateFileDocument(kind: 'skill' | 'hook', key: string, content: string) {
  if (Buffer.byteLength(content) > limit) throw new Error('iCode configuration exceeds the size limit')
  if (kind === 'skill') {
    const name = basename(skillRelativePath(key) === '.' ? 'skills' : skillRelativePath(key))
    checkedSkillKey(name)
    const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
    if (!match) throw new Error('Skill requires YAML frontmatter with name and description')
    const data = parseYaml(match[1])
    if (!record(data) || data.name !== name || typeof data.description !== 'string' || !data.description.trim() || data.description.length > 1024) throw new Error('Skill frontmatter name must match its directory and description must be present')
    return
  }
  const data = key === 'hooks-json' ? parseJson(content) : parseYaml(content)
  if (!record(data) || Object.keys(data).some(field => !['version', 'settings', 'hooks'].includes(field))
    || data.version !== undefined && data.version !== 1 || data.hooks !== undefined && !Array.isArray(data.hooks)
    || data.settings !== undefined && !record(data.settings)) throw new Error('Hook document requires version 1, object settings and an optional hooks array')
  const identities = new Set<string>()
  const events = new Set<string>(icodeHookEvents)
  for (const hook of (data.hooks ?? []) as unknown[]) {
    if (!record(hook) || typeof hook.id !== 'string' || !hook.id || identities.has(hook.id)
      || typeof hook.event !== 'string' || !events.has(hook.event) || !record(hook.run)
      || !['script', 'command', 'shell'].includes(String(hook.run.type))) throw new Error('Each Hook requires a unique id, event and supported run type')
    identities.add(hook.id)
    if (hook.run.type === 'script' && (typeof hook.run.path !== 'string' || !hook.run.path.trim())
      || hook.run.type === 'shell' && (typeof hook.run.shell !== 'string' || !hook.run.shell.trim())
      || hook.run.type === 'command' && (!Array.isArray(hook.run.argv) || !hook.run.argv.length || !hook.run.argv.every(item => typeof item === 'string'))) throw new Error('Hook run configuration is incomplete')
    if (hook.enabled !== undefined && typeof hook.enabled !== 'boolean') throw new Error('Hook enabled must be a boolean')
    if (hook.execution !== undefined) {
      if (!record(hook.execution) || hook.execution.mode !== undefined && !['blocking', 'async', 'fire_and_forget'].includes(String(hook.execution.mode))
        || hook.execution.detach === true && hook.execution.mode !== undefined && hook.execution.mode !== 'fire_and_forget') throw new Error('Hook execution mode and detach setting are incompatible')
    }
  }
}

export async function readFileDocument(root: string, kind: 'skill' | 'hook', key: string, skillsRoot?: string): Promise<ChrysConfigurationDocument | undefined> {
  const path = kind === 'skill' && skillsRoot ? await skillFile(skillsRoot, key) : await resourceFile(root, kind, key, false)
  const content = await readBoundedFile(path)
  if (content === undefined) return undefined
  const meta = kind === 'skill' ? skillFrontmatter(content) : undefined
  return { resource: { kind, key, name: kind === 'hook' ? hookFiles[key] : meta?.name ?? (kind === 'skill' ? basename(dirname(path)) : key), ...(meta?.description ? { description: meta.description } : {}), ...(kind === 'skill' ? { skill: { key: meta?.name ?? basename(dirname(path)), sourceId: process.platform === 'win32' ? (await realpath(path)).toLowerCase() : await realpath(path) } } : hookMetadata(content, key)) }, path, source: 'native-file', content, revision: revision(content), format: kind === 'skill' ? 'markdown' : key === 'hooks-json' ? 'json' : 'yaml' }
}

export async function saveFileDocument(root: string, kind: 'skill' | 'hook', key: string, content: string, expected: string | null, signal?: AbortSignal) {
  return configurationWrite(async committing => {
    signal?.throwIfAborted()
    if (kind === 'skill' && await isLinkedSkill(root, key)) throw new Error('Linked Skill directories cannot be written through Teams; edit the original source directory')
    validateFileDocument(kind, key, content)
    const current = await readFileDocument(root, kind, key)
    if (kind === 'hook') assertUnchangedManagedIcodeHooks(current?.content ?? '', content, key === 'hooks-json' ? 'json' : 'yaml')
    if ((current?.revision ?? null) !== expected) throw new Error('Configuration changed; read it again before saving')
    if (kind === 'hook' && !current && (await listFileResources(root, false, false, true)).length > 0) throw new Error('Edit the existing active Hook file instead of creating a competing file')
    const path = await resourceFile(root, kind, key, true)
    const staged = join(dirname(path), `.teams-${randomUUID()}.tmp`)
    const meta = kind === 'skill' ? skillFrontmatter(content) : undefined
    const skillPath = kind === 'skill' ? join(await realpath(dirname(path)), 'SKILL.md') : undefined
    const document: ChrysConfigurationDocument = { resource: { kind, key, name: kind === 'hook' ? hookFiles[key] : meta?.name ?? key, ...(meta?.description ? { description: meta.description } : {}), ...(skillPath ? { skill: { key: meta?.name ?? key, sourceId: process.platform === 'win32' ? skillPath.toLowerCase() : skillPath } } : hookMetadata(content, key)) }, path, source: 'native-file', content, revision: revision(content), format: kind === 'skill' ? 'markdown' : key === 'hooks-json' ? 'json' : 'yaml' }
    try {
      const file = await open(staged, 'wx', 0o600)
      try { await file.writeFile(content); await file.sync() } finally { await file.close() }
      const checked = await readFileDocument(root, kind, key)
      if ((checked?.revision ?? null) !== expected) throw new Error('Configuration changed while preparing the write')
      if (await resourceFile(root, kind, key, true) !== path) throw new Error('Skill path changed while preparing the write')
      signal?.throwIfAborted()
      committing()
    if (expected === null) await link(staged, path)
      else await rename(staged, path)
      return await verifyCommittedDocument(document, path, content)
    } finally { await rm(staged, { force: true }) }
  })
}
