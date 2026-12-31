// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { readStoredSkillManifest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { readSkillFile, skillPackageMaximumBytes } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { isSharedResourceCategory, type ResourceFile, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { ConfigurationDefinition, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedPackage } from '../shared/validation.js'
import { projectNativeTemplate } from '../shared/native-template.js'
import { checkSkillPathsV2 } from '@icode-teams/plugin-sdk/node/skill-source'
import { compareSkillPaths, extendedSkillPaths, skillDirectoryPartV2, skillFilePartV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { load as yamlLoad, dump as yamlDump } from 'js-yaml'
import { digestSkillFiles } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { parseConfiguration } from '@icode-teams/internal-agent-adapter-ui/configuration-fields'
import { parseAgentFile } from '@icode-teams/internal-agent-adapter-ui/agent-file-parse'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export async function readSkillPackageFiles(directory: string): Promise<ResourceFile[]> {
    const files: ResourceFile[] = []
    let totalBytes = 0
    if (!(await lstat(directory)).isDirectory()) throw new Error('Skill 安装目录不是普通目录')
    const root = await realpath(directory)
    const visit = async (directory: string, prefix: string) => {
      const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      for (const entry of entries) {
        if (!prefix && entry.name === '.teams-resource.json') continue
        if (entry.isSymbolicLink()) throw new Error('Skill 包不能包含符号链接')
        const name = prefix ? `${prefix}/${entry.name}` : entry.name
        if (!(entry.isDirectory() ? skillDirectoryPartV2(entry.name) : skillFilePartV2(entry.name))) throw new Error('Skill 附件路径不可共享')
        const location = join(directory, entry.name)
        const resolved = await realpath(location)
        const rel = relative(root, resolved)
        if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) throw new Error('Skill 附件越过安装目录')
        const stat = await lstat(location)
        if (stat.isDirectory()) await visit(location, name)
        else if (stat.isFile()) {
          const { bytes, executable } = await readSkillFile(location, skillPackageMaximumBytes - totalBytes)
          totalBytes += bytes.length
          files.push({ path: name, content: bytes.toString('base64'), sha256: digest(bytes), ...(executable ? { executable: true } : {}) })
        }
        else throw new Error('Skill 包含不支持的文件类型')
        if (files.length > 128) throw new Error('Skill 附件超过数量限制')
      }
    }
    await visit(directory, '')
    if (extendedSkillPaths(files)) {
      checkSkillPathsV2(files.map(file => file.path))
      files.sort(compareSkillPaths)
    }
    return files
}

export async function prepareSkillCopy(resource: SharedConfigurationResource, name: string, expectedDigest?: string, selected?: ResourceFile[]): Promise<ResourcePackage> {
  if (resource.payload.kind !== 'skill') throw new Error('资源不是 Skill')
  const files = selected ?? await readSkillPackageFiles(resource.payload.directory)
  if (expectedDigest !== undefined && digestSkillFiles(files) !== expectedDigest) throw new Error('确认后的本机文件已变化，未保存副本')
  const primary = files.find(file => file.path === 'SKILL.md')
  if (!primary) throw new Error('Skill 缺少主文件 SKILL.md')
  const source = Buffer.from(primary.content, 'base64').toString('utf8')
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(source)
  const metadata = match ? yamlLoad(match[1]) : undefined
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Skill 主文件元数据无效')
  const content = '---\n' + yamlDump({ ...metadata, name }, { noRefs: true, lineWidth: -1 }) + '---' + source.slice(match![0].length)
  return checkedPackage({ definition: { category: 'skill', name, ...(resource.description ? { description: resource.description } : {}), toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: files.map(file => file.path === 'SKILL.md' ? { ...file, content: Buffer.from(content).toString('base64'), sha256: digest(Buffer.from(content)) } : file), dependencies: [] })
}

export function validateNativeCopy(resource: SharedConfigurationResource): void {
  if (resource.payload.kind !== 'native') return
  const { format, content } = resource.payload
  if (format === 'json' || format === 'jsonc' || format === 'yaml' || format === 'toml') parseConfiguration(content, format)
  else if (format === 'markdown' && resource.category === 'agent') parseAgentFile(content, 'markdown')
  else if (format !== 'text') throw new Error(`本地副本不支持此原生格式：${format}`)
}

export async function preparePackage(resource: SharedConfigurationResource, dataDir?: string): Promise<ResourcePackage> {
  return (await preparePublicationPackage(resource, dataDir)).bundle
}
export async function preparePublicationPackage(resource: SharedConfigurationResource, dataDir?: string): Promise<{ bundle: ResourcePackage; omittedFields: string[] }> {
  if (!isSharedResourceCategory(resource.category)) throw new Error('Hook 不属于共享资源类型')
  const definition = { category: resource.category, name: resource.name, ...(resource.description ? { description: resource.description } : {}), toolType: resource.toolType, payload: resource.payload }
  if (resource.category === 'skill' && resource.payload.kind === 'skill') {
    const files = await readSkillPackageFiles(resource.payload.directory)
    const primary = files.find(file => file.path === 'SKILL.md')
    if (!primary) throw new Error('Skill 缺少主文件')
    const baseline = await readStoredSkillManifest(resource)
    if (primary.sha256 !== baseline.files.find(file => file.path === 'SKILL.md')?.sha256) throw new Error('Skill 主文件已变化，请重新读取本地资源')
    return { bundle: checkedPackage({ definition: { ...definition, payload: { kind: 'skill', directory: 'bundle:/', content: Buffer.from(primary.content, 'base64').toString('utf8') } }, files, dependencies: [] }), omittedFields: [] }
  }
  if (resource.payload.kind === 'mcp' && resource.payload.distribution?.type === 'bundle') {
    if (!dataDir) throw new Error('程序型 MCP 发布需要受管内容目录')
    const files = await mcpContentStore(dataDir, acquireFileLock).readOriginal(resource)
    return projectPublishPackage({ ...definition, payload: resource.payload }, files)
  }
  if (resource.payload.kind === 'mcp' || resource.payload.kind === 'native') return projectPublishPackage({ ...definition, payload: resource.payload }, [])
  throw new Error('当前资源类别尚未开放可安全发布的模板投影')
}

export function projectPublishPackage(resource: ConfigurationDefinition, files: ResourceFile[]): { bundle: ResourcePackage; omittedFields: string[] } {
  const definition = { category: resource.category, name: resource.name, ...(resource.description ? { description: resource.description } : {}), toolType: resource.toolType, payload: resource.payload }
  if (!isSharedResourceCategory(resource.category)) throw new Error('该资源类别不支持发布')
  if (resource.payload.kind === 'skill') return { bundle: checkedPackage({ definition, files, dependencies: [] }), omittedFields: [] }
  if (resource.category === 'mcp' && resource.payload.kind === 'mcp') {
    const payload = resource.payload
    if (payload.distribution) return { bundle: checkedPackage({ definition, files, dependencies: [] }), omittedFields: [] }
    const reference = (key: string, value: string) => /^\$\{(?:credential|parameter):[A-Za-z][A-Za-z0-9_]*\}$/.test(value)
      ? value : '${credential:' + key.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, 'VALUE_').toUpperCase() + '}'
    const mapped = payload.transport === 'http'
      ? { kind: 'mcp' as const, transport: 'http' as const, url: payload.url, headers: Object.fromEntries(Object.entries(payload.headers ?? {}).map(([key, value]) => [key, reference(key, value)])) }
      : { kind: 'mcp' as const, transport: 'stdio' as const, command: payload.command, args: (payload.args ?? []).map((value, index) => /^\$\{parameter:[A-Za-z][A-Za-z0-9_]*\}$/.test(value) ? value : '${parameter:ARG_' + (index + 1) + '}'), env: Object.fromEntries(Object.entries(payload.env ?? {}).map(([key, value]) => [key, reference(key, value)])) }
    return { bundle: checkedPackage({ definition: { ...definition, payload: mapped }, files: [], dependencies: [] }), omittedFields: [] }
  }
  if (resource.payload.kind === 'native') {
    const projection = projectNativeTemplate({ ...definition, payload: resource.payload }, 'prepare')
    return { bundle: checkedPackage({ definition: projection.definition, files: [], dependencies: [] }), omittedFields: projection.omittedFields }
  }
  throw new Error('当前资源类别尚未开放可安全发布的模板投影')
}
