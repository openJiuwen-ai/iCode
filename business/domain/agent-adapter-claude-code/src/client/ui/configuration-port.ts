// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mcpTargetPolicy } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-ownership-policy'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import type { ConfigurationDefinition, ConfigurationDocument, ConfigurationPort, ConfigurationQueryContext, ConfigurationResource, ManagedCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import { decodedField, field, group, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedClaudeCodeVersion } from '../../shared/verified-version.js'
import { claudeCodeAdapterId, claudeCodeToolType } from '../../contract.js'
import {
  CLAUDE_AGENT_NAME_PATTERN,
  CLAUDE_MCP_NAME_PATTERN,
  CLAUDE_SAFE_MODEL_ENV_KEYS,
  isSensitiveKey,
  redactClaudeSettingsContent,
  redactSensitiveRecord,
  removeClaudeMcpServer,
  updateClaudeSettingsEnvKey,
  updateClaudeSettingsModel,
  upsertClaudeMcpServer,
  validateClaudeAgentContent,
  validateClaudeMcpJsonContent,
  validateClaudeSettingsContent,
  validateClaudeSkillContent,
  type ClaudeCodeConfiguration,
  type ClaudeCodeConfigurationDocument,
} from '../configuration-contract.js'

interface ClaudeNativeDocumentMeta {
  document: ClaudeCodeConfigurationDocument
  binding: string
  resourceId: string
  resourceName: string
  createAgentName?: string
}

const fileKeyOf = (resourceId: string): string => resourceId.split('/')[0]!

function parseResourceLocator(resourceId: string):
  | { kind: 'mcp'; fileKey: string; name: string }
  | { kind: 'default-model'; fileKey: string }
  | { kind: 'env'; fileKey: string; envKey: string }
  | { kind: 'file'; fileKey: string } {
  const parts = resourceId.split('/')
  const fileKey = parts[0]!
  if (parts[1] === 'mcp' && parts[2]) return { kind: 'mcp', fileKey, name: decodeURIComponent(parts[2]) }
  if (parts[1] === 'default-model') return { kind: 'default-model', fileKey }
  if (parts[1] === 'env' && parts[2]) return { kind: 'env', fileKey, envKey: decodeURIComponent(parts[2]) }
  return { kind: 'file', fileKey }
}

const portableMcpKeys = new Set(['type', 'command', 'args', 'env', 'url', 'headers'])

export function claudeCodeConfigurationPort(
  request: <T>(command: Record<string, unknown>) => Promise<T>,
  context?: ConfigurationQueryContext,
): ConfigurationPort {
  const cacheKey = (category: ManagedCategory, cwd?: string): string => `${category}\0${cwd ?? ''}`
  const inventories = new Map<string, ClaudeCodeConfiguration>()
  const latestByCategory = new Map<ManagedCategory, ClaudeCodeConfiguration>()

  const wrap = (
    doc: ClaudeCodeConfigurationDocument,
    resource: ConfigurationResource,
    binding: string,
    extra?: { createAgentName?: string },
  ): ConfigurationDocument => ({
    resource: {
      ...resource,
      origin: {
        id: `${doc.path}#${resource.id}`,
        fact: 'declaration',
        scope: doc.layer === 'project' ? 'project' : 'user',
        access: doc.readOnly ? 'read-only' : 'read-write',
        reason: doc.readOnlyReason,
        readAt: new Date().toISOString(),
      },
    },
    content: doc.content,
    revision: doc.revision,
    format: doc.format,
    path: doc.path,
    readOnly: doc.readOnly,
    readOnlyReason: doc.readOnlyReason,
    native: {
      document: doc,
      binding,
      resourceId: resource.id,
      resourceName: resource.name,
      ...(extra?.createAgentName ? { createAgentName: extra.createAgentName } : {}),
    } satisfies ClaudeNativeDocumentMeta,
  })

  const ensureInventory = async (
    category: ManagedCategory,
    cwd?: string,
    force = false,
  ): Promise<ClaudeCodeConfiguration> => {
    const key = cacheKey(category, cwd)
    if (!force && inventories.has(key)) {
      return inventories.get(key)!
    }
    const reply = await request<{ configuration: ClaudeCodeConfiguration }>({
      action: 'configuration.list',
      category,
      ...(cwd ? { cwd } : {}),
    })
    inventories.set(key, reply.configuration)
    latestByCategory.set(category, reply.configuration)
    return reply.configuration
  }

  const port: ConfigurationPort = {
    toolType: claudeCodeToolType,
    target: '当前系统用户 · Claude Code',
    context: Object.freeze(context ?? { tool: claudeCodeToolType, instance: claudeCodeAdapterId, scope: 'user' }),
    categories: ['agent', 'model', 'skill', 'mcp'],
    nativeOnly: ['hook', 'plugin'],
    versionWarning: context?.version && !isVerifiedClaudeCodeVersion(context.version) ? unverifiedVersionReadOnlyReason : undefined,
    issues: (category, cwd) => {
      const key = cacheKey(category, cwd)
      return (inventories.get(key) ?? (cwd === undefined ? latestByCategory.get(category) : undefined))?.diagnostics ?? []
    },

    async mcpReferenceScope() { return { source: "mcpFile", path: (await ensureInventory("mcp", undefined, true)).mcpFile } },

    async list(category, cwd): Promise<ConfigurationResource[]> {
      const current = await ensureInventory(category, cwd, true)
      return (current.resources[category] ?? []).map(item => ({
        id: item.id,
        name: item.name,
        description: item.description,
        scope: item.scope,
        source: item.path,
        readOnly: item.readOnly,
      }))
    },

    async read(category, resource, cwd): Promise<ConfigurationDocument> {
      const current = await ensureInventory(category, cwd)
      const key = fileKeyOf(resource.id)
      const { document } = await request<{ document: ClaudeCodeConfigurationDocument }>({
        action: 'configuration.read',
        category,
        binding: current.binding,
        key,
        ...(cwd ? { cwd } : {}),
      })
      return wrap(document, resource, current.binding)
    },

    groups(category, document, content) {
      const meta = document.native as ClaudeNativeDocumentMeta
      if (category === 'skill') {
        return [
          group(
            '作用范围',
            [field('skill_path', '安装路径', document.path, { readOnly: true })],
            'Claude Code 原生读取 ~/.claude/skills/；受管 Skill 统一安装在 ~/.agents/skills/，不会双写。如需共享可手动软链接。',
          ),
          group('查看内容', [field('skill_preview', 'Skill 内容', content, { kind: 'textarea', readOnly: true })], undefined, true),
        ]
      }
      if (category === 'agent') {
        return [
          group('Agent 文件', [
            field('agent_path', '文件路径', document.path, { readOnly: true }),
            field(['agent', 'content'], 'Markdown 定义', content, { kind: 'textarea', readOnly: document.readOnly }),
          ]),
        ]
      }
      const locator = parseResourceLocator(meta.resourceId)
      if (category === 'mcp') {
        if (locator.kind === 'mcp') {
          const parsed = validateClaudeMcpJsonContent(content)
          const servers = object(parsed.mcpServers) ? parsed.mcpServers : {}
          const entry = object(servers[locator.name]) ? (servers[locator.name] as Record<string, unknown>) : {}
          const rawType = typeof entry.type === 'string'
            ? entry.type
            : typeof entry.url === 'string' && entry.command === undefined
              ? 'http'
              : 'stdio'
          const isRemote = rawType === 'http' || rawType === 'sse' || rawType === 'streamable-http'
            || (typeof entry.url === 'string' && entry.command === undefined)
          const typeChoices: Array<[string, string]> = [['stdio', 'stdio'], ['http', 'http'], ['sse', 'sse'], ['streamable-http', 'streamable-http']]
          if (rawType.trim() && !typeChoices.some(([v]) => v === rawType)) {
            typeChoices.push([rawType, `${rawType}（原生配置）`])
          }
          return [
            group(`连接定义 · ${locator.name}`, [
              field(['mcp', locator.name, 'type'], '传输协议', rawType, {
                kind: 'select',
                readOnly: document.readOnly,
                choices: typeChoices,
              }),
              ...(isRemote
                ? [
                    field(['mcp', locator.name, 'url'], 'URL', entry.url, { readOnly: document.readOnly }),
                    field(['mcp', locator.name, 'headers'], '请求头（JSON）', entry.headers, { kind: 'map', sensitive: true, readOnly: document.readOnly }),
                  ]
                : [
                    field(['mcp', locator.name, 'command'], '启动命令', entry.command, { readOnly: document.readOnly }),
                    field(['mcp', locator.name, 'args'], '参数列表（JSON）', entry.args, { kind: 'list', readOnly: document.readOnly }),
                    field(['mcp', locator.name, 'env'], '环境变量（JSON）', entry.env, { kind: 'map', sensitive: true, readOnly: document.readOnly }),
                  ]),
            ]),
          ]
        }
        return [group('MCP 配置', [])]
      }

      if (category === 'model') {
        const parsed = validateClaudeSettingsContent(content)
        const env = object(parsed.env) ? (parsed.env as Record<string, unknown>) : {}
        if (locator.kind === 'env') {
          if (isSensitiveKey(locator.envKey)) {
            return [
              group(`环境变量 · ${locator.envKey}`, [
                field('sensitive_env_notice', '值状态', '已配置（凭据已隐藏）', { readOnly: true }),
              ]),
            ]
          }
          return [
            group(`环境变量 · ${locator.envKey}`, [
              field(['model-env', locator.envKey], locator.envKey, env[locator.envKey], { readOnly: document.readOnly }),
            ]),
          ]
        }
        return [
          group('模型设置 (settings.json)', [
            field(['model', 'default'], '默认模型 (model)', parsed.model, { readOnly: document.readOnly }),
            ...CLAUDE_SAFE_MODEL_ENV_KEYS.map(envKey =>
              field(['model-env', envKey], envKey, env[envKey], { readOnly: document.readOnly }),
            ),
          ]),
        ]
      }

      return []
    },

    patch(category, _document, content, fieldId, value) {
      const path = decodedField(fieldId)
      const kind = String(path[0] ?? '')
      if (category === 'agent' && kind === 'agent' && path[1] === 'content') {
        return value
      }
      if (category === 'model' && kind === 'model' && path[1] === 'default') {
        return updateClaudeSettingsModel(content, value)
      }
      if (category === 'model' && kind === 'model-env') {
        const envKey = String(path[1] ?? '')
        return updateClaudeSettingsEnvKey(content, envKey, value)
      }
      if (category === 'mcp' && kind === 'mcp') {
        const serverName = String(path[1] ?? '')
        const prop = String(path[2] ?? '')
        const parsed = validateClaudeMcpJsonContent(content)
        const servers = object(parsed.mcpServers) ? parsed.mcpServers : {}
        const existing = object(servers[serverName]) ? (servers[serverName] as Record<string, unknown>) : undefined
        if (!existing) throw new Error(`MCP Server「${serverName}」不存在`)
        const nextEntry: Record<string, unknown> = { ...existing }
        if (prop === 'type') {
          nextEntry.type = value
          if (value === 'http' || value === 'sse') {
            delete nextEntry.command
            delete nextEntry.args
            delete nextEntry.env
            nextEntry.url = typeof nextEntry.url === 'string' && nextEntry.url ? nextEntry.url : 'https://example.com/mcp'
          } else {
            delete nextEntry.url
            delete nextEntry.headers
            nextEntry.command = typeof nextEntry.command === 'string' && nextEntry.command ? nextEntry.command : 'npx'
          }
        } else if (['args', 'env', 'headers'].includes(prop)) {
          const decoded = jsonValue(value)
          if (decoded === undefined) delete nextEntry[prop]
          else nextEntry[prop] = decoded
        } else if (value.trim() === '') {
          delete nextEntry[prop]
        } else {
          nextEntry[prop] = value.trim()
        }
        return upsertClaudeMcpServer(content, serverName, nextEntry)
      }
      throw new Error('该字段暂不支持结构化修补，请在原文件中直接编辑')
    },

    validate(category, _document, content) {
      if (category === 'model') {
        validateClaudeSettingsContent(content)
        return
      }
      if (category === 'mcp') {
        validateClaudeMcpJsonContent(content)
        return
      }
      if (category === 'agent') {
        validateClaudeAgentContent(content)
        return
      }
      if (category === 'skill') {
        validateClaudeSkillContent(content)
      }
    },

    definition(category, document, content): ConfigurationDefinition {
      if (category === 'skill') {
        if (!document.path) throw new Error('Skill 安装路径未返回')
        if (!/[\\/]SKILL\.md$/i.test(document.path)) {
          throw new Error('单文件 .md Skill 暂不支持作为目录包收编为公共资源')
        }
        return {
          category: 'skill',
          name: document.resource.name,
          toolType: null,
          payload: { kind: 'skill', directory: document.path.replace(/[\\/]SKILL\.md$/i, ''), content },
        }
      }
      if (category === 'mcp') {
        const meta = document.native as ClaudeNativeDocumentMeta
        const locator = parseResourceLocator(meta.resourceId)
        if (locator.kind !== 'mcp') throw new Error('请选择具体的 MCP Server 条目')
        const parsed = validateClaudeMcpJsonContent(content)
        const servers = object(parsed.mcpServers) ? parsed.mcpServers : {}
        const entry = object(servers[locator.name]) ? (servers[locator.name] as Record<string, unknown>) : undefined
        if (!entry) throw new Error('MCP Server 不存在')
        const hasNativeOnly = Object.keys(entry).some(key => !portableMcpKeys.has(key)) || entry.type === 'sse'
        if (hasNativeOnly) {
          const sanitizedEntry: Record<string, unknown> = { ...entry }
          if (object(sanitizedEntry.headers)) sanitizedEntry.headers = redactSensitiveRecord(sanitizedEntry.headers)
          if (object(sanitizedEntry.env)) sanitizedEntry.env = redactSensitiveRecord(sanitizedEntry.env)
          return {
            category: 'mcp',
            name: document.resource.name,
            toolType: claudeCodeToolType,
            payload: { kind: 'native', format: 'json', content: JSON.stringify(sanitizedEntry, null, 2) },
          }
        }
        const isRemote = entry.type === 'http' || entry.type === 'streamable-http'
          || (entry.type === undefined && typeof entry.url === 'string' && entry.command === undefined)
        if (isRemote) {
          return {
            category: 'mcp',
            name: document.resource.name,
            toolType: null,
            payload: {
              kind: 'mcp',
              transport: 'http',
              url: String(entry.url ?? ''),
              headers: (object(entry.headers) ? redactSensitiveRecord(entry.headers) : {}) as Record<string, string>,
            },
          }
        }
        return {
          category: 'mcp',
          name: document.resource.name,
          toolType: null,
          payload: {
            kind: 'mcp',
            transport: 'stdio',
            command: String(entry.command ?? ''),
            args: Array.isArray(entry.args) ? entry.args.map(String) : [],
            env: (object(entry.env) ? redactSensitiveRecord(entry.env) : {}) as Record<string, string>,
          },
        }
      }
      const safeContent = category === 'model' ? redactClaudeSettingsContent(content) : content
      return {
        category,
        name: document.resource.name,
        toolType: claudeCodeToolType,
        payload: { kind: 'native', format: document.format, content: safeContent },
      }
    },

    async applyDefinition(category, definition, destination) {
      if (category === 'skill' && definition.payload.kind === 'skill') {
        throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再双写到 ~/.claude/skills/；如需在 Claude Code 中使用，可由用户手动将 ~/.agents/skills/ 软链接到 ~/.claude/skills/。')
      }
      if (category === 'mcp') {
        const current = await ensureInventory('mcp', undefined, true)
        const userFile = current.files.find(file => file.category === 'mcp' && file.layer === 'user')
        if (!userFile) throw new Error('Claude Code 用户 MCP 配置文件不可用')
        if (userFile.readOnly) throw new Error(userFile.readOnlyReason ?? '当前 Claude Code 配置为只读，不能应用 MCP')
        const { document: userDoc } = await request<{ document: ClaudeCodeConfigurationDocument }>({
          action: 'configuration.read',
          category: 'mcp',
          binding: current.binding,
          key: userFile.key,
        })
        let serverEntry: Record<string, unknown> | undefined
        if (definition.payload.kind === 'mcp') {
          serverEntry = definition.payload.transport === 'http'
            ? {
                type: 'http',
                url: definition.payload.url ?? '',
                ...(definition.payload.headers && Object.keys(definition.payload.headers).length ? { headers: definition.payload.headers } : {}),
              }
            : {
                type: 'stdio',
                command: definition.payload.command ?? '',
                ...(definition.payload.args?.length ? { args: definition.payload.args } : {}),
                ...(definition.payload.env && Object.keys(definition.payload.env).length ? { env: definition.payload.env } : {}),
              }
        } else if (definition.payload.kind === 'native' && definition.toolType === claudeCodeToolType) {
          const parsed: unknown = JSON.parse(definition.payload.content)
          if (!object(parsed)) throw new Error('Claude Code MCP 原生定义必须是 JSON 对象')
          serverEntry = { ...parsed }
        }
        if (!serverEntry) throw new Error('此 MCP 原生定义仅适用于原工具')
        const old = validateClaudeMcpJsonContent(userDoc.content).mcpServers
        const previous = object(old) && object(old[definition.name]) ? old[definition.name] as Record<string, unknown> : undefined
        const policy = mcpTargetPolicy(previous, serverEntry, ['enabled', 'disabled', 'timeout'], [...portableMcpKeys, 'oauth', 'headersHelper', 'cwd'])
        const nextContent = upsertClaudeMcpServer(userDoc.content, definition.name, { ...policy, ...serverEntry })
        const resourceId = `${userFile.key}/mcp/${encodeURIComponent(definition.name)}`
        return {
          ...wrap(
            { ...userDoc, content: nextContent },
            { id: resourceId, name: definition.name, scope: '用户全局层 (~/.claude.json)', source: userFile.path },
            current.binding,
          ),
          originalContent: userDoc.content,
        }
      }
      if (definition.toolType !== claudeCodeToolType || definition.payload.kind !== 'native' || !destination || destination.readOnly || destination.format !== definition.payload.format) {
        throw new Error('请选择匹配的可编辑 Claude Code 原生配置')
      }
      return { ...destination, content: definition.payload.content, originalContent: destination.content }
    },

    creation(category) {
      if (category === 'mcp') return { title: '添加 MCP', nameLabel: 'Server 名称', fields: [] }
      if (category === 'agent') return { title: '新建 Subagent', nameLabel: 'Agent 名称', fields: [] }
      return undefined
    },

    canCreate(category) {
      return (!context?.version || isVerifiedClaudeCodeVersion(context.version)) && (category === 'mcp' || category === 'agent')
    },

    async create(category, name) {
      const current = await ensureInventory(category, undefined, true)
      if (category === 'mcp') {
        if (!CLAUDE_MCP_NAME_PATTERN.test(name)) {
          throw new Error('Server 名称须为 1-64 位字母/数字/下划线/点/连字符')
        }
        const userFile = current.files.find(file => file.category === 'mcp' && file.layer === 'user')
        if (!userFile) throw new Error('Claude Code 用户 MCP 配置文件不可用')
        if (userFile.readOnly) throw new Error(userFile.readOnlyReason ?? '当前 Claude Code 配置为只读')
        const { document: userDoc } = await request<{ document: ClaudeCodeConfigurationDocument }>({
          action: 'configuration.read',
          category: 'mcp',
          binding: current.binding,
          key: userFile.key,
        })
        const parsed = validateClaudeMcpJsonContent(userDoc.content)
        if (object(parsed.mcpServers) && Object.hasOwn(parsed.mcpServers, name)) {
          throw new Error(`MCP「${name}」已存在于用户配置`)
        }
        const nextContent = upsertClaudeMcpServer(userDoc.content, name, { type: 'stdio', command: 'npx', args: [] })
        return {
          ...wrap(
            { ...userDoc, content: nextContent },
            { id: `${userFile.key}/mcp/${encodeURIComponent(name)}`, name, scope: '用户全局层 (~/.claude.json)', source: userFile.path },
            current.binding,
          ),
          originalContent: userDoc.content,
        }
      }
      if (category === 'agent') {
        if (!CLAUDE_AGENT_NAME_PATTERN.test(name)) {
          throw new Error('Agent 名称须为 1-64 位字母/数字/点/下划线/连字符')
        }
        if (current.readOnly) throw new Error(current.readOnlyReason ?? '当前 Claude Code 配置为只读')
        const template = `---\nname: ${name}\ndescription: \n---\n\n`
        const draftPath = `${current.root}/agents/${name}.md`
        const draftDoc: ClaudeCodeConfigurationDocument = {
          key: `draft-agent-${name}`,
          path: draftPath,
          label: `${name} · ${name}.md`,
          content: template,
          revision: '',
          format: 'markdown',
          layer: 'user',
          category: 'agent',
          newFile: true,
        }
        return {
          ...wrap(
            draftDoc,
            { id: draftDoc.key, name, scope: '用户 Subagent (~/.claude/agents)', source: draftPath },
            current.binding,
            { createAgentName: name },
          ),
          originalContent: '',
        }
      }
      throw new Error('当前配置类别不支持直接创建')
    },

    canRemove(category, document) {
      if (document.readOnly) return false
      const meta = document.native as ClaudeNativeDocumentMeta | undefined
      if (!meta || meta.document.layer !== 'user') return false
      if (category === 'mcp') {
        return parseResourceLocator(meta.resourceId).kind === 'mcp'
      }
      if (category === 'agent') {
        return !meta.createAgentName
      }
      return false
    },

    async remove(category, document) {
      const meta = document.native as ClaudeNativeDocumentMeta | undefined
      const binding = meta?.binding ?? latestByCategory.get(category)?.binding
      if (!meta || !binding) throw new Error('Claude Code 配置绑定信息缺失，请重新读取后再删除')
      if (category === 'mcp') {
        const locator = parseResourceLocator(meta.resourceId)
        if (locator.kind !== 'mcp') throw new Error('请选择具体的用户 MCP Server 条目')
        const nextContent = removeClaudeMcpServer(document.content, locator.name)
        await port.save(category, document, nextContent)
        return
      }
      if (category === 'agent') {
        await request<{ deleted: true; key: string }>({
          action: 'configuration.delete-agent',
          category: 'agent',
          binding,
          key: fileKeyOf(document.resource.id),
          expectedRevision: document.revision,
        })
        return
      }
      throw new Error('当前配置类别不支持删除')
    },

    async save(category, document, content) {
      const meta = document.native as ClaudeNativeDocumentMeta | undefined
      const binding = meta?.binding ?? latestByCategory.get(category)?.binding
      if (!binding) throw new Error('Claude Code 配置绑定信息缺失，请重新读取后再保存')
      if (category === 'agent' && meta?.createAgentName) {
        const { document: created, saved: verified } = await request<{ document: ClaudeCodeConfigurationDocument; saved: boolean }>({
          action: 'configuration.create-agent',
          category: 'agent',
          binding,
          name: meta.createAgentName,
          content,
        })
        if (!verified) throw new Error('Claude Code Agent 创建未取得回读确认')
        return wrap(
          created,
          { id: created.key, name: meta.createAgentName, scope: '用户 Subagent (~/.claude/agents)', source: created.path },
          binding,
        )
      }
      const key = fileKeyOf(document.resource.id)
      const { document: saved, saved: verified } = await request<{ document: ClaudeCodeConfigurationDocument; saved: boolean }>({
        action: 'configuration.save',
        category,
        binding,
        key,
        content,
        expectedRevision: document.revision,
      })
      if (!verified) throw new Error('Claude Code 配置保存未取得回读确认')
      return wrap(saved, document.resource, binding)
    },
  }

  return shareConfigurationQueries(port)
}
