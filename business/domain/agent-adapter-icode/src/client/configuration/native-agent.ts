// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { configurationWrite, revisionConflict } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { builtinMcpFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { randomUUID } from 'node:crypto'
import { readdir, open, rename, rm, link } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'
import { parseAgentDraft, validateAgentSettings } from '../../shared/chrys-agent.js'
import type { ChrysConfigurationDocument, ChrysResource } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { checkedDirectory, readBoundedFile, revision } from './files.js'
import { nativeProfileFiles, type NativeConfigurationParser } from './native-parser.js'
import type { ChrysConfigurationIssue } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { verifyCommittedDocument } from './commit.js'
import { validateProfile } from './validation.js'

export type NativeAgentInventory = ChrysConfigurationDocument[] & { issues: ChrysConfigurationIssue[] }

function agentResource(key: string, profile: Record<string, unknown>): ChrysResource {
  return {
    kind: 'agent', key,
    name: typeof profile.display_name === 'string' && profile.display_name ? profile.display_name : key,
    description: typeof profile.description === 'string' ? profile.description : '',
    subAgentOnly: profile.acp !== undefined || profile.sub_agent_only === true,
  }
}

export async function nativeAgents(root: string, directory = join(root, 'agents'), parser?: NativeConfigurationParser, partial = false, signal?: AbortSignal): Promise<NativeAgentInventory> {
  signal?.throwIfAborted()
  const documents = Object.assign([] as ChrysConfigurationDocument[], { issues: [] as ChrysConfigurationIssue[] })
  if (!await checkedDirectory(directory)) return documents
  const names = await readdir(directory)
  if (names.length > 500) throw new Error('Agent source directory exceeds the supported size')
  const identities = new Set<string>()
  const sources: Array<{ path: string; content: string }> = []
  for (const name of nativeProfileFiles(names, true)) {
    signal?.throwIfAborted()
    const path = join(directory, name)
    try { const content = await readBoundedFile(path); if (content === undefined) throw new Error('Agent source changed'); sources.push({ path, content }) }
    catch { documents.issues.push({ kind: 'agent', path, code: 'read', message: `${name}：Agent 文件读取失败或文件不安全` }) }
  }
  const parsed = parser ? await parser.parse(sources.map(source => ({ ...source, kind: 'agent' as const })), signal) : undefined
  for (let i = 0; i < sources.length; i++) {
    signal?.throwIfAborted()
    const { path, content } = sources[i], native = parsed?.[i]
    let profile: Record<string, unknown> | undefined
    try { profile = native ? native.value : load(content) as Record<string, unknown> | undefined } catch { profile = undefined }
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) || typeof profile.name !== 'string' || !profile.name.trim()) {
      documents.issues.push({ kind: 'agent', path, field: native?.field, code: native?.unsupported ? 'unsupported' : 'invalid', message: `${basename(path)}：Agent ${native?.field ?? 'YAML/name'} 无效${native?.location ? `（${native.location}）` : ''}` }); continue
    }
    const duplicate = identities.has(profile.name)
    if (duplicate) {
      documents.issues.push({ kind: 'agent', path, field: 'name', code: 'conflict', message: `${basename(path)}：多个文件定义同一 Agent，解决来源冲突后可编辑` })
      const index = documents.findIndex(item => item.resource.key === profile!.name)
      documents.splice(index, 1)
    }
    identities.add(profile.name)
    documents.push({ resource: agentResource(profile.name, profile), content, path, revision: revision(JSON.stringify([path, content])), format: 'yaml', source: 'native-file', readOnly: duplicate, ...(native?.agent ? { agent: native.agent } : {}) })
  }
  if (!partial && documents.issues.length) throw new Error(documents.issues.map(issue => issue.message).join('；'))
  return documents
}

export async function readNativeAgent(root: string, resource: ChrysResource, documents?: ChrysConfigurationDocument[]): Promise<ChrysConfigurationDocument | undefined> {
  const found = (documents ?? await nativeAgents(root)).find(document => document.resource.key === resource.key)
  return found ? { ...found, resource: { ...resource, ...found.resource } } : undefined
}

export async function saveNativeAgent(root: string, resource: ChrysResource, content: string, expected: string | null, parser?: NativeConfigurationParser, signal?: AbortSignal, beforeCommit?: () => Promise<void>) {
  return configurationWrite(async committing => {
    signal?.throwIfAborted()
    const profile = parseAgentDraft(content, 'yaml')
    if (profile.name !== resource.key) throw new Error('Agent identity cannot change')
    validateAgentSettings(profile)
    const parsed = parser ? (await parser.parse([{ path: `${resource.key}.yaml`, content, kind: 'agent' }], signal))[0] : undefined
    if (parser) {
      if (!parsed?.value) throw new Error(`Agent 配置 ${parsed?.field ?? 'YAML'} 无效；原文件未修改`)
      if (parsed.validation === 'local') validateProfile('agent', profile, Object.keys(profile))
    } else {
      validateProfile('agent', profile, Object.keys(profile))
    }
    const current = await readNativeAgent(root, resource, await nativeAgents(root, join(root, 'agents'), parser, true, signal))
    if (current?.readOnly) throw new Error('Agent 来源冲突，请先处理重复定义')
    if ((current?.revision ?? null) !== expected) throw revisionConflict('Agent file changed; read it again before saving. Your draft has been retained')
    await checkedDirectory(join(root, 'agents'), true)
    const path = current?.path ?? (resource.builtin ? builtinMcpFile(root, resource.key) : join(root, 'agents', `teams-${randomUUID()}.yaml`))
    const staged = join(dirname(path), `.teams-${randomUUID()}.tmp`)
    const document: ChrysConfigurationDocument = { resource, content, path, revision: revision(JSON.stringify([path, content])), format: 'yaml', source: 'native-file' }
    try {
      const file = await open(staged, 'wx', 0o600)
      try { await file.writeFile(content); await file.sync() } finally { await file.close() }
      const checked = await readNativeAgent(root, resource, await nativeAgents(root, join(root, 'agents'), parser, true, signal))
      if (checked?.readOnly) throw new Error('Agent 来源在保存前出现冲突')
      if ((checked?.revision ?? null) !== expected) throw revisionConflict('Agent file changed while preparing the write; draft retained')
      await beforeCommit?.()
      signal?.throwIfAborted()
      committing()
      if (expected === null) await link(staged, path)
      else await rename(staged, path)
      const saved = await verifyCommittedDocument(document, path, content)
      if (!saved.saveNotice) {
        saved.resource = { ...resource, ...agentResource(resource.key, parsed?.value ?? profile) }
        if (parsed?.agent) saved.agent = parsed.agent
      }
      return saved
    } finally { await rm(staged, { force: true }) }
  })
}
