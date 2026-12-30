// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import { mcpTargetPolicy } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-ownership-policy'
import type { ConfigurationDefinition, ConfigurationDocument, ConfigurationObservation, ConfigurationPort, ConfigurationQueryContext, ConfigurationResource, ManagedCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { decodedField, field, group, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedDshVersion } from '../../shared/verified-version.js'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import {
  defaultMcpRowId,
  defaultProviderRowId,
  dshPiAiProtocols,
  extractDshPatchRows,
  isDshJsExpression,
  matchInsertRowByPluginConfig,
  MCP_SERVER_ROW_PLUGIN,
  PI_AI_PROVIDER_ROW_PLUGIN,
  removeDshInsertRow,
  skillMetadata,
  upsertDshInsertRow,
  upsertDshOverrideConfig,
  validateDshPatchContent,
  type DshConfiguration,
  type DshConfigurationDocument,
} from '../configuration-contract.js'

interface DshNativeDocumentMeta {
  document: DshConfigurationDocument
  binding: string
  resourceId: string
  resourceName: string
}

const fileKeyOf = (resourceId: string): string => resourceId.split('/')[0]!

function parseResourceLocator(resourceId: string):
  | { kind: 'mcp-row'; fileKey: string; name: string }
  | { kind: 'mcp-map'; fileKey: string; name: string }
  | { kind: 'provider-row'; fileKey: string; provider: string }
  | { kind: 'provider-map'; fileKey: string; provider: string }
  | { kind: 'default-model'; fileKey: string }
  | { kind: 'deepseek'; fileKey: string; id: string }
  | { kind: 'file'; fileKey: string } {
  const parts = resourceId.split('/')
  const fileKey = parts[0]!
  if (parts[1] === 'mcp-row' && parts[2]) return { kind: 'mcp-row', fileKey, name: decodeURIComponent(parts[2]) }
  if (parts[1] === 'mcp-map' && parts[2]) return { kind: 'mcp-map', fileKey, name: decodeURIComponent(parts[2]) }
  if (parts[1] === 'provider' && parts[2]) return { kind: 'provider-row', fileKey, provider: decodeURIComponent(parts[2]) }
  if (parts[1] === 'providers' && parts[2]) return { kind: 'provider-map', fileKey, provider: decodeURIComponent(parts[2]) }
  if (parts[1] === 'default-model') return { kind: 'default-model', fileKey }
  if (parts[1] === 'deepseek' && parts[2]) return { kind: 'deepseek', fileKey, id: decodeURIComponent(parts[2]) }
  return { kind: 'file', fileKey }
}

const portableMcpKeys = new Set(['serverName', 'transport', 'command', 'args', 'env', 'url', 'headers', 'enabled', 'disabled'])

export function dshConfigurationPort(
  request: <T>(command: Record<string, unknown>) => Promise<T>,
  context?: ConfigurationQueryContext,
): ConfigurationPort {
  let inventory: DshConfiguration | undefined

  const wrap = (doc: DshConfigurationDocument, resource: ConfigurationResource, binding: string): ConfigurationDocument => ({
    resource: {
      ...resource,
      origin: {
        id: `${doc.path}#${resource.id}`,
        fact: 'declaration',
        scope: doc.layer === 'skill' && doc.path.includes('.agents') ? 'shared' : 'user',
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
    native: { document: doc, binding, resourceId: resource.id, resourceName: resource.name } satisfies DshNativeDocumentMeta,
  })

  const ensureInventory = async (category?: ManagedCategory): Promise<DshConfiguration> => {
    const reply = await request<{ configuration: DshConfiguration }>({
      action: 'configuration.list',
      ...(category ? { category } : {}),
    })
    inventory = reply.configuration
    return inventory
  }

  const port: ConfigurationPort = {
    toolType: 'dsh',
    target: '当前系统用户 · DeepSeek Harness',
    context: Object.freeze(context ?? { tool: 'dsh', instance: 'dsh', scope: 'user' }),
    categories: ['model', 'skill', 'mcp'],
    nativeOnly: ['agent', 'hook', 'plugin'],
    observationMode: 'manual',
    versionWarning: context?.version && !isVerifiedDshVersion(context.version) ? unverifiedVersionReadOnlyReason : undefined,
    issues: () => inventory?.diagnostics ?? [],

    async inspect(category): Promise<ConfigurationObservation> {
      const profile = inventory?.profiles.includes('web') ? 'web' : inventory?.profiles.find(name => name.toLowerCase() !== 'desktop') ?? 'web'
      const reply = await request<{ profile: string; yaml: string; readAt: string }>({ action: 'configuration.inspect', profile })
      const rows: ConfigurationObservation['rows'] = []
      const parsed = extractDshPatchRows(reply.yaml)
      for (const row of parsed) {
        const cfg = object(row.config) ? row.config : {}
        if (category === 'mcp' && (row.name === MCP_SERVER_ROW_PLUGIN || row.id === 'mcp-manager')) {
          if (row.name === MCP_SERVER_ROW_PLUGIN && typeof cfg.serverName === 'string') {
            rows.push({
              id: `effective:mcp:${cfg.serverName}`,
              name: cfg.serverName,
              source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
              scope: 'user',
              value: `${String(cfg.transport ?? '')} · ${row.disabled === true ? 'disabled' : 'enabled'}`,
            })
          } else if (row.id === 'mcp-manager' && object(cfg.servers)) {
            for (const [name, server] of Object.entries(cfg.servers)) {
              if (!object(server)) continue
              rows.push({
                id: `effective:mcp-map:${name}`,
                name,
                source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
                scope: 'user',
                value: `${String(server.transport ?? '')} · ${server.enabled === false ? 'disabled' : 'enabled'}`,
              })
            }
          }
        } else if (category === 'model' && (row.name === PI_AI_PROVIDER_ROW_PLUGIN || row.id === 'agent-default-model' || row.id === 'llm-pi-ai')) {
          if (row.id === 'agent-default-model') {
            rows.push({
              id: 'effective:default-model',
              name: 'agent-default-model',
              source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
              scope: 'user',
              value: `${String(cfg.provider ?? '')}/${String(cfg.model ?? '')}`,
            })
          } else if (row.name === PI_AI_PROVIDER_ROW_PLUGIN && typeof cfg.provider === 'string') {
            rows.push({
              id: `effective:provider:${cfg.provider}`,
              name: cfg.provider,
              source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
              scope: 'user',
              value: `${String(cfg.api ?? 'catalog')} · ${String(cfg.baseURL ?? 'default')}`,
            })
          } else if (row.id === 'llm-pi-ai' && object(cfg.providers)) {
            for (const [name, provider] of Object.entries(cfg.providers)) {
              if (!object(provider)) continue
              rows.push({
                id: `effective:providers:${name}`,
                name,
                source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
                scope: 'user',
                value: `${String(provider.api ?? 'catalog')} · ${String(provider.baseURL ?? 'default')}`,
              })
            }
          }
        } else if (category === 'skill' && row.id === 'skill-filesystem') {
          rows.push({
            id: 'effective:skill-filesystem',
            name: 'skill-filesystem',
            source: `dsh --profile ${reply.profile} --dump-config (隔离副本)`,
            scope: 'user',
            value: row.disabled === true ? 'disabled' : 'active',
          })
        }
      }
      return {
        context: { ...(port.context!), configRoot: inventory?.root, version: inventory?.version },
        fact: 'effective',
        readAt: reply.readAt,
        rows,
      }
    },

    async mcpReferenceScope() { return { source: "configRoot", path: (await ensureInventory("mcp")).root } },

    async list(category): Promise<ConfigurationResource[]> {
      const current = await ensureInventory(category)
      const failed=current.files.filter(file=>file.category===category&&file.issue).map(file=>({id:file.key,name:file.label,source:file.path,scope:file.profile?'Profile '+file.profile:'Home 全局层',readOnly:file.readOnly,rawOnly:true,issue:file.issue}))
      if (category === 'skill') {
        return current.resources.skill.map(item => ({
          id: item.id,
          name: item.name,
          description: item.description,
          scope: item.scope,
          source: item.path,
          readOnly: item.readOnly,
        }))
      }
      if (category === 'mcp') {
        return [...failed,...current.resources.mcp.map(item => ({
          id: item.id,
          name: item.name,
          description: item.description,
          scope: item.scope,
          source: item.path,
          readOnly: item.readOnly,
        }))]
      }
      if (category === 'model') {
        const items: ConfigurationResource[] = current.resources.model.map(item => ({
          id: item.id,
          name: item.name,
          description: item.description,
          scope: item.scope,
          source: item.path,
          readOnly: item.readOnly,
        }))
        const homeFile = current.files.find(file => file.category === 'model' && file.layer === 'home')
        if (homeFile && !homeFile.issue && !items.some(item => item.id === `${homeFile.key}/default-model`)) {
          items.unshift({
            id: `${homeFile.key}/default-model`,
            name: '默认模型',
            description: 'Home 全局默认模型配置（agent-default-model）',
            scope: 'Home 全局层（跨 Profile 生效）',
            source: homeFile.path,
            readOnly: homeFile.readOnly,
          })
        }
        return [...failed,...items]
      }
      return []
    },

    async read(category, resource): Promise<ConfigurationDocument> {
      const current = inventory ?? await ensureInventory(category)
      const key = fileKeyOf(resource.id)
      const { document } = await request<{ document: DshConfigurationDocument }>({
        action: 'configuration.read',
        category,
        binding: current.binding,
        key,
      })
      return wrap(document, resource, current.binding)
    },

    groups(category, document, content) {
      if(document.resource.rawOnly)return []
      const meta = document.native as DshNativeDocumentMeta
      if (category === 'skill' || document.format === 'markdown') {
        return [
          group('作用范围', [field('skill_path', '安装路径', document.path, { readOnly: true })], `${document.resource.scope}；DSH 原生自动发现 $DSH_HOME/skills 与 ~/.agents/skills。`),
          group('查看内容', [field('skill_preview', 'Skill 内容', content, { kind: 'textarea', readOnly: true })], undefined, true),
        ]
      }
      const locator = parseResourceLocator(meta.resourceId)
      const rows = extractDshPatchRows(content)
      if (category === 'mcp') {
        if (locator.kind === 'mcp-row') {
          const row = rows.find(item => item.name === MCP_SERVER_ROW_PLUGIN && object(item.config) && item.config.serverName === locator.name)
          const cfg = row && object(row.config) ? row.config : {}
          const transport = cfg.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
          const disabled = row?.disabled === true ? 'true' : 'false'
          return [
            group(`连接定义 · ${locator.name}`, [
              field(['mcp-row', locator.name, 'transport'], '传输协议', transport, { kind: 'select', choices: [['stdio', 'stdio'], ['streamable-http', 'streamable-http']] }),
              ...(transport === 'streamable-http'
                ? [
                    field(['mcp-row', locator.name, 'url'], 'URL', cfg.url),
                    field(['mcp-row', locator.name, 'headers'], '请求头（JSON）', cfg.headers, { kind: 'map', sensitive: true }),
                  ]
                : [
                    field(['mcp-row', locator.name, 'command'], '启动命令', cfg.command),
                    field(['mcp-row', locator.name, 'args'], '参数列表（JSON）', cfg.args, { kind: 'list' }),
                    field(['mcp-row', locator.name, 'env'], '环境变量（JSON）', cfg.env, { kind: 'map', sensitive: true }),
                    field(['mcp-row', locator.name, 'cwd'], '工作目录', cfg.cwd),
                  ]),
            ], 'Home 层独立行（@deepseek-ai/dsh-mcp-manager/server），跨 web / desktop / sdk Profile 生效。'),
            group(`应用设置 · ${locator.name}`, [
              field(['mcp-row', locator.name, 'disabled'], '停用此行（disabled）', disabled, { kind: 'select', choices: [['false', '启用'], ['true', '停用']] }),
            ], '独立行使用行级 disabled 开关，不设置 enabled 字段。'),
          ]
        }
        if (locator.kind === 'mcp-map') {
          const managerRow = rows.find(item => item.id === 'mcp-manager' && object(item.config) && object(item.config.servers))
          const servers = managerRow && object(managerRow.config) && object(managerRow.config.servers) ? managerRow.config.servers : {}
          const entry: Record<string, unknown> = object(servers[locator.name]) ? servers[locator.name] as Record<string, unknown> : {}
          return [
            group(`Profile 配置 · ${locator.name}`, [
              field('profile_mcp_transport', '传输协议', entry.transport, { readOnly: true }),
              field('profile_mcp_target', '目标命令 / URL', entry.transport === 'streamable-http' ? entry.url : entry.command, { readOnly: true }),
            ], '此条目位于 Profile 补丁的 mcp-manager.config.servers 字典中；如需修改请在下方原始 YAML 中直接编辑。'),
          ]
        }
        return [group('MCP 配置', [], '使用右上角「新建」在 Home 层添加独立 MCP Server 行，或在下方直接编辑 YAML 原文。')]
      }

      if (category === 'model') {
        if (locator.kind === 'provider-row') {
          const row = rows.find(item => item.name === PI_AI_PROVIDER_ROW_PLUGIN && object(item.config) && item.config.provider === locator.provider)
          const cfg = row && object(row.config) ? row.config : {}
          return [
            group(`Provider 独立行 · ${locator.provider}`, [
              field(['provider-row', locator.provider, 'displayName'], '显示名称', cfg.displayName),
              field(['provider-row', locator.provider, 'api'], 'API 协议', cfg.api, { kind: 'select', choices: [['', '内置目录默认'], ...dshPiAiProtocols.map(item => [item, item] as [string, string])] }),
              field(['provider-row', locator.provider, 'baseURL'], '服务地址 (baseURL)', cfg.baseURL),
              field(['provider-row', locator.provider, 'apiKeyEnv'], '凭据环境变量名 (apiKeyEnv)', cfg.apiKeyEnv),
              field(['provider-row', locator.provider, 'apiKey'], '凭据引用 (${credential:REF})', cfg.apiKey, { hint: '仅允许 ${credential:REF} 引用，禁止明文密钥；密文保存在 DSH 自身凭据库或环境变量中' }),
              field(['provider-row', locator.provider, 'models'], '模型列表（JSON 数组）', cfg.models, { kind: 'textarea' }),
              field(['provider-row', locator.provider, 'disabled'], '停用此行（disabled）', row?.disabled === true ? 'true' : 'false', { kind: 'select', choices: [['false', '启用'], ['true', '停用']] }),
            ], 'Home 层独立 Provider 行（@deepseek-ai/dsh-llm-pi-ai/provider），自动对所有 Profile 生效且不覆盖用户自建配置。'),
          ]
        }
        if (locator.kind === 'default-model') {
          const defaultRow = rows.find(item => item.id === 'agent-default-model' && object(item.config))
          const cfg = defaultRow && object(defaultRow.config) ? defaultRow.config : {}
          return [
            group('默认模型设置 (agent-default-model)', [
              field(['default-model', 'provider'], '默认 Provider', cfg.provider),
              field(['default-model', 'model'], '默认 Model', cfg.model),
            ], '留空保持 DSH 内置默认（deepseek-official / deepseek-flash）；密钥不写入此文件。'),
          ]
        }
        return [group('Model 配置', [], '此条目可在下方原始 YAML 文件中查看或编辑（不读取或修改 .credentials.yaml）。')]
      }

      return []
    },

    patch(category, _document, content, fieldId, value) {
      const path = decodedField(fieldId)
      const kind = String(path[0] ?? '')
      if (category === 'mcp' && kind === 'mcp-row') {
        const serverName = String(path[1] ?? '')
        const prop = String(path[2] ?? '')
        const rows = extractDshPatchRows(content)
        const existing = rows.find(item => item.name === MCP_SERVER_ROW_PLUGIN && object(item.config) && item.config.serverName === serverName)
        if (!existing || !object(existing.config)) throw new Error(`MCP 独立行「${serverName}」不存在`)
        if (isDshJsExpression(existing.disabled)) throw new Error('此行包含 !!js 动态表达式，请在原始 YAML 中直接编辑')
        const nextConfig: Record<string, unknown> = { ...existing.config }
        let disabled = existing.disabled === true
        if (prop === 'disabled') {
          disabled = value === 'true'
        } else if (prop === 'transport') {
          nextConfig.transport = value
          if (value === 'streamable-http') {
            delete nextConfig.command; delete nextConfig.args; delete nextConfig.env; delete nextConfig.cwd
            nextConfig.url = typeof nextConfig.url === 'string' && nextConfig.url ? nextConfig.url : 'https://example.com/mcp'
          } else {
            delete nextConfig.url; delete nextConfig.headers
            nextConfig.command = typeof nextConfig.command === 'string' && nextConfig.command ? nextConfig.command : 'npx'
          }
        } else if (['args', 'env', 'headers'].includes(prop)) {
          const parsed = jsonValue(value)
          if (parsed === undefined) delete nextConfig[prop]
          else nextConfig[prop] = parsed
        } else {
          if (value.trim() === '') delete nextConfig[prop]
          else nextConfig[prop] = value
        }
        delete nextConfig.enabled
        return upsertDshInsertRow(content, matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', serverName), {
          id: existing.id ?? defaultMcpRowId(serverName),
          name: MCP_SERVER_ROW_PLUGIN,
          disabled,
          config: nextConfig,
        })
      }
      if (category === 'model' && kind === 'default-model') {
        const prop = String(path[1] ?? '')
        return upsertDshOverrideConfig(content, 'agent-default-model', prop, value.trim() || undefined)
      }
      if (category === 'model' && kind === 'provider-row') {
        const provider = String(path[1] ?? '')
        const prop = String(path[2] ?? '')
        const rows = extractDshPatchRows(content)
        const existing = rows.find(item => item.name === PI_AI_PROVIDER_ROW_PLUGIN && object(item.config) && item.config.provider === provider)
        if (!existing || !object(existing.config)) throw new Error(`Provider 独立行「${provider}」不存在`)
        if (isDshJsExpression(existing.disabled)) throw new Error('此行包含 !!js 动态表达式，请在原始 YAML 中直接编辑')
        const nextConfig: Record<string, unknown> = { ...existing.config }
        let disabled = existing.disabled === true
        if (prop === 'disabled') {
          disabled = value === 'true'
        } else if (prop === 'models') {
          const parsed = jsonValue(value)
          if (parsed === undefined) delete nextConfig.models
          else nextConfig.models = parsed
        } else {
          if (value.trim() === '') delete nextConfig[prop]
          else nextConfig[prop] = value.trim()
        }
        return upsertDshInsertRow(content, matchInsertRowByPluginConfig(PI_AI_PROVIDER_ROW_PLUGIN, 'provider', provider), {
          id: existing.id ?? defaultProviderRowId(provider),
          name: PI_AI_PROVIDER_ROW_PLUGIN,
          disabled,
          config: nextConfig,
        })
      }
      throw new Error('该字段暂不支持结构化修补，请在原始 YAML 中直接编辑')
    },

    validate(_category, document, content) {
      if (document.format === 'markdown') {
        skillMetadata(content)
        return
      }
      validateDshPatchContent(content)
    },

    definition(category, document, content): ConfigurationDefinition {
      if (category === 'skill' && document.format === 'markdown') {
        if (!document.path) throw new Error('Skill 安装路径未返回')
        const isBundle = /[\\/]SKILL\.md$/i.test(document.path)
        if (!isBundle) throw new Error('单文件 .md Skill 暂不支持作为目录包收编为公共资源')
        return {
          category: 'skill',
          name: document.resource.name,
          toolType: null,
          payload: { kind: 'skill', directory: document.path.replace(/[\\/]SKILL\.md$/i, ''), content },
        }
      }
      if (category === 'mcp') {
        const meta = document.native as DshNativeDocumentMeta
        const locator = parseResourceLocator(meta.resourceId)
        const rows = extractDshPatchRows(content)
        let entry: Record<string, unknown> | undefined
        if (locator.kind === 'mcp-row') {
          const row = rows.find(item => item.name === MCP_SERVER_ROW_PLUGIN && object(item.config) && item.config.serverName === locator.name)
          if (row && object(row.config)) entry = row.config
        } else if (locator.kind === 'mcp-map') {
          const row = rows.find(item => item.id === 'mcp-manager' && object(item.config) && object(item.config.servers))
          const servers = row && object(row.config) && object(row.config.servers) ? row.config.servers : undefined
          if (servers && object(servers[locator.name])) entry = servers[locator.name] as Record<string, unknown>
        }
        if (!entry) throw new Error('MCP Server 不存在')
        const hasNativeOnlyFields = Object.keys(entry).some(key => !portableMcpKeys.has(key))
          || Object.values(entry).some(value => isDshJsExpression(value))
        if (hasNativeOnlyFields) {
          const sanitized = Object.fromEntries(Object.entries(entry).filter(([key]) => !['enabled', 'disabled', 'serverName'].includes(key)))
          return {
            category: 'mcp',
            name: document.resource.name,
            toolType: 'dsh',
            payload: { kind: 'native', format: 'json', content: JSON.stringify(sanitized, null, 2) },
          }
        }
        if (entry.transport === 'streamable-http') {
          return {
            category: 'mcp',
            name: document.resource.name,
            toolType: null,
            payload: {
              kind: 'mcp',
              transport: 'http',
              url: String(entry.url ?? ''),
              headers: (object(entry.headers) ? entry.headers : {}) as Record<string, string>,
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
            env: (object(entry.env) ? entry.env : {}) as Record<string, string>,
          },
        }
      }
      return {
        category,
        name: document.resource.name,
        toolType: 'dsh',
        payload: { kind: 'native', format: document.format, content },
      }
    },

    async applyDefinition(category, definition, destination) {
      if (category === 'skill' && definition.payload.kind === 'skill') {
        throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），DeepSeek Harness 原生支持自动发现，不再改写 cordis.patch.yml；请在「我的资源」中直接应用')
      }
      if (category === 'mcp') {
        const current = inventory ?? await ensureInventory('mcp')
        const homeFile = current.files.find(file => file.category === 'mcp' && file.layer === 'home')
        if (!homeFile) throw new Error('DeepSeek Harness Home 层配置文件不可用')
        if (homeFile.readOnly) throw new Error(homeFile.readOnlyReason ?? '当前 DeepSeek Harness 配置为只读，不能应用 MCP')
        const { document: homeDoc } = await request<{ document: DshConfigurationDocument }>({
          action: 'configuration.read',
          category: 'mcp',
          binding: current.binding,
          key: homeFile.key,
        })
        let connection: Record<string, unknown> | undefined
        if (definition.payload.kind === 'mcp') {
          connection = definition.payload.transport === 'http'
            ? {
                transport: 'streamable-http',
                url: definition.payload.url ?? '',
                ...(definition.payload.headers && Object.keys(definition.payload.headers).length ? { headers: definition.payload.headers } : {}),
              }
            : {
                transport: 'stdio',
                command: definition.payload.command ?? '',
                ...(definition.payload.args?.length ? { args: definition.payload.args } : {}),
                ...(definition.payload.env && Object.keys(definition.payload.env).length ? { env: definition.payload.env } : {}),
              }
        } else if (definition.payload.kind === 'native' && definition.toolType === 'dsh') {
          const parsed: unknown = JSON.parse(definition.payload.content)
          if (!object(parsed)) throw new Error('DeepSeek Harness MCP 原生定义必须是 JSON 对象')
          connection = { ...parsed }
          delete connection.enabled
          delete connection.serverName
        }
        if (!connection) throw new Error('此 MCP 原生定义仅适用于原工具')
        const existingRows = extractDshPatchRows(homeDoc.content).filter(
          row => row.name === MCP_SERVER_ROW_PLUGIN && object(row.config) && row.config.serverName === definition.name,
        )
        if (existingRows.length > 1) throw new Error('DeepSeek Harness MCP 来源冲突，无法唯一定位目标')
        const existingRow = existingRows[0]
        const policy = mcpTargetPolicy(object(existingRow?.config) ? existingRow.config : undefined, connection, ['enabled', 'disabled'], [...portableMcpKeys, 'cwd'])
        const nextContent = upsertDshInsertRow(
          homeDoc.content,
          matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', definition.name),
          {
            id: existingRow?.id ?? defaultMcpRowId(definition.name),
            name: MCP_SERVER_ROW_PLUGIN,
            disabled: existingRow?.disabled === true,
            config: { serverName: definition.name, ...policy, ...connection },
          },
        )
        const resourceId = `${homeFile.key}/mcp-row/${encodeURIComponent(definition.name)}`
        return {
          ...wrap({ ...homeDoc, content: nextContent }, { id: resourceId, name: definition.name, scope: 'Home 全局层（跨 Profile 生效）', source: homeFile.path }, current.binding),
          originalContent: homeDoc.content,
        }
      }
      if (definition.toolType !== 'dsh' || definition.payload.kind !== 'native' || !destination || destination.readOnly || destination.format !== definition.payload.format) {
        throw new Error('请选择匹配的可编辑 DeepSeek Harness 原生配置')
      }
      return { ...destination, content: definition.payload.content, originalContent: destination.content }
    },

    creation(category) {
      if (category === 'mcp') return { title: '添加 MCP', nameLabel: 'Server 名称', fields: [] }
      if (category === 'model') return { title: '添加 Model Provider', nameLabel: 'Provider ID（小写）', fields: [] }
      return undefined
    },

    canCreate(category) {
      return (!context?.version || isVerifiedDshVersion(context.version)) && (category === 'mcp' || category === 'model')
    },

    async create(category, name) {
      const current = inventory ?? await ensureInventory(category)
      const homeFile = current.files.find(file => file.category === category && file.layer === 'home')
      if (!homeFile) throw new Error('DeepSeek Harness Home 层配置文件不可用')
      if (homeFile.readOnly) throw new Error(homeFile.readOnlyReason ?? '当前 DeepSeek Harness 配置为只读')
      const { document: homeDoc } = await request<{ document: DshConfigurationDocument }>({
        action: 'configuration.read',
        category,
        binding: current.binding,
        key: homeFile.key,
      })
      if (category === 'mcp') {
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new Error('Server 名称须为 1-32 位字母/数字/下划线/连字符')
        const existing = extractDshPatchRows(homeDoc.content).some(
          row => row.name === MCP_SERVER_ROW_PLUGIN && object(row.config) && row.config.serverName === name,
        )
        if (existing) throw new Error(`MCP「${name}」已存在于 Home 全局补丁`)
        const nextContent = upsertDshInsertRow(
          homeDoc.content,
          matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', name),
          {
            id: defaultMcpRowId(name),
            name: MCP_SERVER_ROW_PLUGIN,
            config: { serverName: name, transport: 'stdio', command: 'npx', args: [] },
          },
        )
        return {
          ...wrap({ ...homeDoc, content: nextContent }, { id: `${homeFile.key}/mcp-row/${encodeURIComponent(name)}`, name, scope: 'Home 全局层（跨 Profile 生效）', source: homeFile.path }, current.binding),
          originalContent: homeDoc.content,
        }
      }
      if (category === 'model') {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error('Provider ID 须为小写字母或数字开头（1-64 位）')
        const existing = extractDshPatchRows(homeDoc.content).some(
          row => row.name === PI_AI_PROVIDER_ROW_PLUGIN && object(row.config) && row.config.provider === name,
        )
        if (existing) throw new Error(`Provider「${name}」已存在于 Home 全局补丁`)
        const nextContent = upsertDshInsertRow(
          homeDoc.content,
          matchInsertRowByPluginConfig(PI_AI_PROVIDER_ROW_PLUGIN, 'provider', name),
          {
            id: defaultProviderRowId(name),
            name: PI_AI_PROVIDER_ROW_PLUGIN,
            config: {
              provider: name,
              displayName: name,
              api: 'openai-completions',
              baseURL: 'https://api.example.com/v1',
              apiKeyEnv: `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`,
              models: [{ id: 'model-id' }],
            },
          },
        )
        return {
          ...wrap({ ...homeDoc, content: nextContent }, { id: `${homeFile.key}/provider/${encodeURIComponent(name)}`, name, scope: 'Home 全局层（跨 Profile 生效）', source: homeFile.path }, current.binding),
          originalContent: homeDoc.content,
        }
      }
      throw new Error('当前配置类别不支持直接创建')
    },

    canRemove(category, document) {
      if (document.readOnly) return false
      const locator = parseResourceLocator((document.native as DshNativeDocumentMeta).resourceId)
      return (category === 'mcp' && locator.kind === 'mcp-row') || (category === 'model' && locator.kind === 'provider-row')
    },

    async remove(category, document) {
      const locator = parseResourceLocator((document.native as DshNativeDocumentMeta).resourceId)
      if (category === 'mcp' && locator.kind === 'mcp-row') {
        const nextContent = removeDshInsertRow(document.content, matchInsertRowByPluginConfig(MCP_SERVER_ROW_PLUGIN, 'serverName', locator.name))
        await port.save(category, document, nextContent)
        return
      }
      if (category === 'model' && locator.kind === 'provider-row') {
        const nextContent = removeDshInsertRow(document.content, matchInsertRowByPluginConfig(PI_AI_PROVIDER_ROW_PLUGIN, 'provider', locator.provider))
        await port.save(category, document, nextContent)
        return
      }
      throw new Error('仅支持移除 Home 层独立行配置；Profile 字典条目请直接编辑 YAML')
    },

    async save(category, document, content) {
      const meta = document.native as DshNativeDocumentMeta | undefined
      const binding = meta?.binding ?? inventory?.binding
      if (!binding) throw new Error('DeepSeek Harness 配置绑定信息缺失，请重新读取后再保存')
      const key = fileKeyOf(document.resource.id)
      const { document: saved, saved: verified } = await request<{ document: DshConfigurationDocument; saved: boolean }>({
        action: 'configuration.save',
        category,
        binding,
        key,
        content,
        expectedRevision: document.revision,
      })
      if (!verified) throw new Error('DeepSeek Harness 配置保存未取得回读确认')
      return wrap(saved, document.resource, binding)
    },
  }

  return shareConfigurationQueries(port)
}
