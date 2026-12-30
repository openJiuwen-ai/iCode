// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dump, load } from 'js-yaml'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { parseChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { modelApiKeyReference, normalizeModelValues } from '@icode-teams/internal-agent-domain/chrys-model'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const parse = (content: string, format: string): Record<string, unknown> => {
  let value: unknown
  if (format === 'yaml') value = load(content, { json: false })
  else if (format === 'toml') value = parseToml(content)
  else value = JSON.parse(content)
  if (!object(value)) throw new Error('原生模板必须是配置对象')
  return value
}
const only = (value: Record<string, unknown>, names: string[], label: string) => { const unexpected = Object.keys(value).filter(key => !names.includes(key)); if (unexpected.length) throw new Error(`${label} 包含未验证字段 ${unexpected.join('、')}；当前无法安全共享，请保留本机使用或等待相应适配`) }
const icodeModelPublishOrder = [
  'id', 'name', 'provider', 'model_id', 'base_url', 'api_key',
  'api_style', 'thinking_block_binding', 'max_context_tokens', 'max_output_tokens',
  'http_connect_timeout', 'http_read_timeout', 'http_max_retries',
  'stream', 'vision', 'stream_requires_finish_reason', 'auto_interleaved_thinking',
] as const
const icodeModelPublicationFields = [...icodeModelPublishOrder, 'verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options']
const icodeModelLocalPublicationFields = ['metadata','verify_ssl','bypass_proxy','http_headers','chat_options']
const publicationFields = (data: Record<string, unknown>, allowed: readonly string[], local: readonly string[], mode: 'prepare' | 'verify', label: string) => {
  only(data, [...allowed, ...(mode === 'prepare' ? local : [])], label)
  const omittedFields = mode === 'prepare' ? Object.keys(data).filter(key => local.includes(key)) : []
  return { data: Object.fromEntries(Object.entries(data).filter(([key]) => !omittedFields.includes(key))), omittedFields }
}
const credential = /^\$\{credential:[A-Za-z][A-Za-z0-9_]*\}$/
const safeUrl = (value: unknown, label: string) => {
  if (value === undefined || value === '') return
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error(`${label} 无效`)
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error(`${label} 不能含凭据或查询参数`)
}
const native = (definition: ConfigurationDefinition) => {
  if (definition.payload.kind !== 'native' || !definition.toolType || !['yaml','json','jsonc','toml'].includes(definition.payload.format)) throw new Error('原生共享资源必须有已验证的工具类型和格式')
  return definition.payload
}

type NativePayload = Extract<ConfigurationDefinition['payload'], { kind: 'native' }>
type NativeTemplateProjection = { definition: ConfigurationDefinition; omittedFields: string[] }
interface NativeTemplateProjector {
  formats: readonly string[]
  prepareFormats?: readonly string[]
  structuredModelEditor?: boolean
  project(definition: ConfigurationDefinition, payload: NativePayload, mode: 'prepare' | 'verify'): NativeTemplateProjection
}

const nativeTemplateProjectors: Readonly<Record<string, NativeTemplateProjector>> = {
  'model:icode': {
    formats: ['yaml'],
    prepareFormats: ['yaml', 'json'],
    structuredModelEditor: true,
    project(definition, payload, mode) {
      const parsed = parseChrysConfiguration(payload.content, payload.format as 'yaml' | 'json')
      const projection = publicationFields(parsed, icodeModelPublicationFields, icodeModelLocalPublicationFields, mode, 'iCode Model')
      const data = mode === 'prepare' ? normalizeModelValues(projection.data) : projection.data
      if (data.name !== definition.name) throw new Error('iCode Model 名称必须与资源名称一致，请从来源模型重新保存公共资源')
      if (typeof data.id !== 'string' || !data.id.trim()) throw new Error('iCode Model 原生标识必须是非空字符串，请从来源模型重新保存公共资源')
      const numeric = new Set(['max_context_tokens', 'max_output_tokens', 'http_connect_timeout', 'http_read_timeout', 'http_max_retries'])
      const flags = new Set(['verify_ssl', 'bypass_proxy', 'stream', 'vision', 'stream_requires_finish_reason', 'auto_interleaved_thinking'])
      if (Object.entries(data).some(([key, value]) => numeric.has(key) ? typeof value !== 'number' || !Number.isFinite(value) : flags.has(key) ? typeof value !== 'boolean' : typeof value !== 'string')) throw new Error('iCode Model 含不支持的字段值类型')
      const restricted = Object.keys(data).filter(key => key === 'verify_ssl' ? data[key] === false : key === 'bypass_proxy' ? data[key] === true : ['http_headers', 'chat_options'].includes(key) && data[key] !== '')
      if (restricted.length) throw new Error(`iCode Model 含未开放共享字段 ${restricted.join('、')}；必须通过发布准备生成共享包`)
      safeUrl(data.base_url, 'Model 服务地址')
      if (mode === 'verify' && data.api_key !== undefined && data.api_key !== '' && (typeof data.api_key !== 'string' || !credential.test(data.api_key))) throw new Error('Model 凭据必须使用引用')
      const rawProjected: Record<string, unknown> = { ...data, ...(data.api_key ? { api_key: mode === 'prepare' && !credential.test(String(data.api_key)) ? modelApiKeyReference : data.api_key } : {}) }
      const projected = mode === 'prepare'
        ? Object.fromEntries([
            ...icodeModelPublishOrder.filter(key => Object.hasOwn(rawProjected, key)).map(key => [key, rawProjected[key]]),
            ...Object.entries(rawProjected).filter(([key]) => !(icodeModelPublishOrder as readonly string[]).includes(key)),
          ])
        : rawProjected
      return { definition: { ...definition, payload: { kind: 'native', format: 'yaml', content: dump(projected, { noRefs: true, lineWidth: -1 }) } }, omittedFields: projection.omittedFields }
    },
  },
  'model:codex': {
    formats: ['toml'],
    project(definition, payload) {
      const data = parse(payload.content, payload.format)
      only(data, ['model', 'model_provider', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'model_context_window', 'model_auto_compact_token_limit', 'model_providers'], 'Codex Model')
      if (Object.entries(data).some(([key, value]) => key === 'model_providers' ? false : ['model_context_window', 'model_auto_compact_token_limit'].includes(key) ? typeof value !== 'number' || !Number.isSafeInteger(value) : typeof value !== 'string')) throw new Error('Codex Model 含不支持的字段值类型')
      if (data.model_providers !== undefined) {
        if (!object(data.model_providers)) throw new Error('Codex Provider 定义无效')
        for (const [name, provider] of Object.entries(data.model_providers)) {
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name) || !object(provider)) throw new Error('Codex Provider 标识无效')
          only(provider, ['name', 'base_url', 'env_key', 'wire_api'], 'Codex Provider')
          if (Object.values(provider).some(value => typeof value !== 'string')) throw new Error('Codex Provider 含不支持的字段值类型')
          safeUrl(provider.base_url, 'Provider 服务地址')
          if (provider.env_key !== undefined && provider.env_key !== '' && (typeof provider.env_key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.env_key))) throw new Error('Provider 凭据环境变量名称无效')
        }
      }
      return { definition: { ...definition, payload: { kind: 'native', format: 'toml', content: stringifyToml(data) } }, omittedFields: [] }
    },
  },
  'model:pi': {
    formats: ['json'],
    project(definition, payload) {
      const data = parse(payload.content, payload.format)
      only(data, ['defaultProvider', 'defaultModel', 'defaultThinkingLevel'], 'Pi Model 设置')
      if (Object.values(data).some(value => typeof value !== 'string')) throw new Error('Pi Model 设置只允许原生标识字符串')
      return { definition: { ...definition, payload: { kind: 'native', format: 'json', content: JSON.stringify(data, null, 2) } }, omittedFields: [] }
    },
  },
  'agent:icode': {
    formats: ['yaml'],
    project(definition, payload, mode) {
      const data = parse(payload.content, payload.format)
      only(data, ['id', 'name', 'display_name', 'description', 'instructions', 'sub_agent_only'], 'iCode Agent')
      if (data.name !== definition.name || Object.entries(data).some(([key, value]) => key !== 'id' && key !== 'sub_agent_only' && typeof value !== 'string') || data.sub_agent_only !== undefined && typeof data.sub_agent_only !== 'boolean') throw new Error('iCode Agent 基础字段无效')
      if (mode === 'verify' && data.id !== undefined) throw new Error('Agent 模板不能包含目标实例 ID')
      const projected = { ...data }; delete projected.id
      return { definition: { ...definition, payload: { kind: 'native', format: 'yaml', content: dump(projected, { noRefs: true, lineWidth: -1 }) } }, omittedFields: data.id !== undefined ? ['id'] : [] }
    },
  },
  'plugin:opencode': {
    formats: ['json', 'jsonc'],
    project(definition, payload) {
      const data = parse(payload.content, payload.format)
      only(data, ['plugin', 'plugins'], 'OpenCode Agent 插件')
      const key = data.plugins !== undefined ? 'plugins' : 'plugin', values = data[key]
      if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)@[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/.test(value))) throw new Error('Agent 插件仅允许固定版本的 npm 包声明；本机路径、源码与动态选项不可发布')
      return { definition: { ...definition, payload: { kind: 'native', format: payload.format, content: JSON.stringify({ [key]: values }, null, 2) } }, omittedFields: [] }
    },
  },
}

const templateProjector = (category: string, toolType: string | null | undefined): NativeTemplateProjector | undefined =>
  toolType ? nativeTemplateProjectors[`${category}:${toolType}`] : undefined

export function supportsStructuredModelEditor(resource: { category: string; toolType: string | null; payload: { kind: string } }): boolean {
  return resource.payload.kind === 'native' && templateProjector(resource.category, resource.toolType)?.structuredModelEditor === true
}

export function nativeTemplate(definition: ConfigurationDefinition, mode: 'prepare' | 'verify'): ConfigurationDefinition {
  return projectNativeTemplate(definition, mode).definition
}
export function projectNativeTemplate(definition: ConfigurationDefinition, mode: 'prepare' | 'verify'): NativeTemplateProjection {
  const payload = native(definition)
  const projector = templateProjector(definition.category, definition.toolType)
  const acceptedFormats = mode === 'prepare' && projector?.prepareFormats ? projector.prepareFormats : projector?.formats
  if (!projector || !acceptedFormats?.includes(payload.format)) {
    throw new Error('此工具的原生类别尚无可验证的共享投影；请保持本机使用')
  }
  return projector.project(definition, payload, mode)
}
