// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isMap, isPair, isScalar, isSeq, parseDocument, Scalar, YAMLMap, YAMLSeq, type Document, type Node } from 'yaml'
import { load as loadYaml } from 'js-yaml'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'

export type DshCategory = 'agent' | 'model' | 'skill' | 'mcp' | 'hook' | 'plugin'
export const dshCategories: DshCategory[] = ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin']
export const dshWritableCategories: Array<'model' | 'mcp'> = ['model', 'mcp']

export const MCP_SERVER_ROW_PLUGIN = '@deepseek-ai/dsh-mcp-manager/server'
export const PI_AI_PROVIDER_ROW_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai/provider'
export const AGENT_PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'
export const HOOKS_CLAUDE_CODE_PLUGIN = '@deepseek-ai/dsh-hooks-claude-code'
export const HOOKS_CODEX_PLUGIN = '@deepseek-ai/dsh-hooks-codex'

export const dshPiAiProtocols = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

const credentialRefPattern = /^\$\{credential:[A-Za-z][A-Za-z0-9_.-]*\}$/
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/
const serverNamePattern = /^[A-Za-z0-9_-]{1,32}$/
const providerIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/

const JS_EXPR_SYMBOL = Symbol.for('icode-teams.dsh.js-expression')

export interface DshJsExpression {
  [JS_EXPR_SYMBOL]: string
}

export const isDshJsExpression = (value: unknown): value is DshJsExpression =>
  typeof value === 'object' && value !== null && JS_EXPR_SYMBOL in value

const dshJsTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve(value: string): DshJsExpression {
    return { [JS_EXPR_SYMBOL]: value }
  },
  identify(value: unknown): value is DshJsExpression {
    return isDshJsExpression(value)
  },
  stringify(item: { value: unknown }): string {
    return isDshJsExpression(item.value) ? item.value[JS_EXPR_SYMBOL] : String(item.value)
  },
}

export interface DshPatchRow {
  id?: string
  name?: string
  disabled?: boolean | DshJsExpression
  config?: Record<string, unknown> | DshJsExpression
  raw: Record<string, unknown>
  inserted: boolean
  insertBlockIndex?: number
  rowIndex: number
}

export interface DshFileSummary {
  issue?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationIssue
  key: string
  label: string
  path: string
  category: DshCategory
  layer: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}

export interface DshResourceItem {
  id: string
  name: string
  description: string
  scope: string
  path?: string
  key?: string
  layer?: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
}

export interface DshHookEntry {
  id: string
  name: string
  event: string
  action: string
  source: string
  state: string
  details: Record<string, unknown>
}

export interface DshConfiguration {
  category?: DshCategory
  binding: string
  root: string
  agentsHome: string
  version: string
  readOnly?: boolean
  readOnlyReason?: string
  profiles: string[]
  files: DshFileSummary[]
  resources: Record<DshCategory, DshResourceItem[]>
  hooks: DshHookEntry[]
  diagnostics: string[]
}

export interface DshConfigurationDocument {
  issue?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationIssue
  key: string
  path: string
  label: string
  content: string
  revision: string
  format: 'yaml' | 'markdown' | 'json'
  layer: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}

export function parseDshPatchDocument(text: string): Document.Parsed {
  const doc = parseDocument(text, { uniqueKeys: true, customTags: [dshJsTag] })
  if (doc.errors.length) {
    throw new Error(`DeepSeek Harness YAML 配置格式无效：${doc.errors[0]!.message}`)
  }
  if (!doc.contents || !isSeq(doc.contents)) {
    throw new Error('DeepSeek Harness cordis.patch.yml 顶层必须是 YAML 序列（空配置请使用 []）')
  }
  return doc
}

export function extractDshPatchRows(text: string): DshPatchRow[] {
  const doc = parseDshPatchDocument(text)
  const rawList = doc.toJS() as unknown[]
  if (!Array.isArray(rawList)) throw new Error('DeepSeek Harness cordis.patch.yml 顶层必须是 YAML 序列')
  const rows: DshPatchRow[] = []
  rawList.forEach((entry, index) => {
    if (!object(entry)) throw new Error(`cordis.patch.yml 第 ${index + 1} 项必须是映射对象`)
    if (Object.hasOwn(entry, 'insert')) {
      const inserted = entry.insert
      if (!Array.isArray(inserted)) throw new Error(`cordis.patch.yml 第 ${index + 1} 项的 insert 必须是数组`)
      inserted.forEach((item, rowIndex) => {
        if (!object(item)) throw new Error(`cordis.patch.yml 第 ${index + 1} 项 insert[${rowIndex}] 必须是映射对象`)
        rows.push({
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
          ...(typeof item.name === 'string' ? { name: item.name } : {}),
          ...(typeof item.disabled === 'boolean' || isDshJsExpression(item.disabled) ? { disabled: item.disabled } : {}),
          ...(object(item.config) || isDshJsExpression(item.config) ? { config: item.config as Record<string, unknown> | DshJsExpression } : {}),
          raw: item,
          inserted: true,
          insertBlockIndex: index,
          rowIndex,
        })
      })
      return
    }
    rows.push({
      ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
      ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
      ...(typeof entry.disabled === 'boolean' || isDshJsExpression(entry.disabled) ? { disabled: entry.disabled } : {}),
      ...(object(entry.config) || isDshJsExpression(entry.config) ? { config: entry.config as Record<string, unknown> | DshJsExpression } : {}),
      raw: entry,
      inserted: false,
      rowIndex: index,
    })
  })
  return rows
}

function assertSafeHttpUrl(value: unknown, label: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  let parsed: URL
  try { parsed = new URL(value) }
  catch { throw new Error(`${label} 不是有效的 URL`) }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${label} 仅支持 http/https 协议`)
}

function assertStringRecord(value: unknown, label: string): void {
  if (value === undefined) return
  if (!object(value) || Object.values(value).some(item => typeof item !== 'string' && !isDshJsExpression(item))) {
    throw new Error(`${label} 必须是字符串键值映射`)
  }
}

function assertCredentialSafety(providerLabel: string, config: Record<string, unknown>): void {
  if (config.apiKey !== undefined && !isDshJsExpression(config.apiKey)) {
    if (typeof config.apiKey !== 'string' || !credentialRefPattern.test(config.apiKey)) {
      throw new Error(`${providerLabel} 的 apiKey 不能写入明文密钥，请使用 \${credential:REF} 引用或改用 apiKeyEnv`)
    }
  }
  if (config.apiKeyEnv !== undefined && !isDshJsExpression(config.apiKeyEnv)) {
    if (typeof config.apiKeyEnv !== 'string' || !envNamePattern.test(config.apiKeyEnv)) {
      throw new Error(`${providerLabel} 的 apiKeyEnv 必须是合法环境变量名`)
    }
  }
}

function validateMcpServerEntry(name: string, entry: Record<string, unknown>, isServerRow: boolean): void {
  if (!serverNamePattern.test(name)) {
    throw new Error(`MCP Server 名称「${name}」无效，须为 1-32 位字母/数字/下划线/连字符`)
  }
  if (isServerRow && Object.hasOwn(entry, 'enabled')) {
    throw new Error(`MCP 独立行「${name}」不允许设置 enabled 字段，请使用行级 disabled 字段控制启停`)
  }
  if (!isServerRow && entry.enabled !== undefined && typeof entry.enabled !== 'boolean' && !isDshJsExpression(entry.enabled)) {
    throw new Error(`MCP「${name}」的 enabled 必须是布尔值`)
  }
  const transport = entry.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new Error(`MCP「${name}」的 transport 必须是 stdio 或 streamable-http`)
  }
  if (transport === 'stdio') {
    if (!isDshJsExpression(entry.command) && (typeof entry.command !== 'string' || !entry.command.trim())) {
      throw new Error(`MCP「${name}」(stdio) 必须提供非空 command`)
    }
    if (entry.args !== undefined && !isDshJsExpression(entry.args) && (!Array.isArray(entry.args) || entry.args.some(item => typeof item !== 'string'))) {
      throw new Error(`MCP「${name}」(stdio) 的 args 必须是字符串数组`)
    }
    assertStringRecord(entry.env, `MCP「${name}」env`)
    if (typeof entry.url === 'string' && entry.url.trim()) {
      throw new Error(`MCP「${name}」(stdio) 不能同时配置 url`)
    }
    if (object(entry.headers) && Object.keys(entry.headers).length > 0) {
      throw new Error(`MCP「${name}」(stdio) 不能同时配置 headers`)
    }
  } else {
    if (!isDshJsExpression(entry.url)) assertSafeHttpUrl(entry.url, `MCP「${name}」url`)
    assertStringRecord(entry.headers, `MCP「${name}」headers`)
    if (typeof entry.command === 'string' && entry.command.trim()) {
      throw new Error(`MCP「${name}」(streamable-http) 不能同时配置 command`)
    }
    if (Array.isArray(entry.args) && entry.args.length > 0) {
      throw new Error(`MCP「${name}」(streamable-http) 不能同时配置 args`)
    }
    if (object(entry.env) && Object.keys(entry.env).length > 0) {
      throw new Error(`MCP「${name}」(streamable-http) 不能同时配置 env`)
    }
  }
}

function validatePiAiProvider(providerId: string, config: Record<string, unknown>, label: string): void {
  if (!providerIdPattern.test(providerId)) {
    throw new Error(`${label} Provider ID「${providerId}」无效，须为小写字母或数字开头的标识`)
  }
  if (config.api !== undefined && !isDshJsExpression(config.api)) {
    if (typeof config.api !== 'string' || !(dshPiAiProtocols as readonly string[]).includes(config.api)) {
      throw new Error(`${label} 的 api 协议必须是 ${dshPiAiProtocols.join(' / ')}`)
    }
  }
  if (config.baseURL !== undefined && config.baseURL !== '' && !isDshJsExpression(config.baseURL)) {
    assertSafeHttpUrl(config.baseURL, `${label} baseURL`)
  }
  assertCredentialSafety(label, config)
  if (config.models !== undefined && !isDshJsExpression(config.models)) {
    if (!Array.isArray(config.models) || config.models.some(item => !object(item) || typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error(`${label} 的 models 必须是包含非空 id 的对象数组`)
    }
  }
}

export function validateDshPatchContent(content: string): void {
  const rows = extractDshPatchRows(content)
  const seenMcpNames = new Set<string>()
  const seenProviderIds = new Set<string>()
  for (const row of rows) {
    if (row.raw.disabled !== undefined && typeof row.raw.disabled !== 'boolean' && !isDshJsExpression(row.raw.disabled)) {
      throw new Error(`补丁行「${row.id ?? row.name ?? row.rowIndex}」的 disabled 必须是布尔值`)
    }
    const config = object(row.config) ? row.config : undefined
    if (row.name === MCP_SERVER_ROW_PLUGIN) {
      if (!config || typeof config.serverName !== 'string') {
        throw new Error(`MCP 独立行「${row.id ?? row.rowIndex}」缺少字符串 serverName`)
      }
      if (seenMcpNames.has(config.serverName)) {
        throw new Error(`同一配置文件中存在重复的 MCP serverName「${config.serverName}」`)
      }
      seenMcpNames.add(config.serverName)
      validateMcpServerEntry(config.serverName, config, true)
    } else if (row.id === 'mcp-manager' && config && object(config.servers)) {
      for (const [name, server] of Object.entries(config.servers)) {
        if (!object(server)) throw new Error(`mcp-manager.servers.${name} 必须是对象`)
        if (seenMcpNames.has(name)) throw new Error(`同一配置文件中存在重复的 MCP 名称「${name}」`)
        seenMcpNames.add(name)
        validateMcpServerEntry(name, server, false)
      }
    } else if (row.name === PI_AI_PROVIDER_ROW_PLUGIN) {
      if (!config || typeof config.provider !== 'string') {
        throw new Error(`Model Provider 独立行「${row.id ?? row.rowIndex}」缺少字符串 provider`)
      }
      if (seenProviderIds.has(config.provider)) {
        throw new Error(`同一配置文件中存在重复的 Provider ID「${config.provider}」`)
      }
      seenProviderIds.add(config.provider)
      validatePiAiProvider(config.provider, config, `Provider「${config.provider}」`)
    } else if (row.id === 'llm-pi-ai' && config && object(config.providers)) {
      for (const [providerId, provider] of Object.entries(config.providers)) {
        if (!object(provider)) throw new Error(`llm-pi-ai.providers.${providerId} 必须是对象`)
        if (seenProviderIds.has(providerId)) throw new Error(`同一配置文件中存在重复的 Provider ID「${providerId}」`)
        seenProviderIds.add(providerId)
        validatePiAiProvider(providerId, provider, `Provider「${providerId}」`)
      }
    } else if (row.id === 'agent-default-model' && config) {
      for (const key of ['provider', 'model'] as const) {
        if (config[key] !== undefined && !isDshJsExpression(config[key]) && (typeof config[key] !== 'string' || !config[key].trim())) {
          throw new Error(`agent-default-model.${key} 必须是非空字符串`)
        }
      }
    } else if ((row.id === 'llm-deepseek' || row.id === 'llm-deepseek-api-key') && config) {
      assertCredentialSafety(row.id, config)
    }
  }
}

export function skillMetadata(content: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const data = match ? loadYaml(match[1]!) : {}
  if (!object(data)) throw new Error('Skill YAML frontmatter 必须是对象')
  for (const key of ['name', 'description', 'whenToUse']) {
    if (data[key] !== undefined && typeof data[key] !== 'string') throw new Error(`Skill ${key} 必须是字符串`)
  }
  return data
}

function nodeContainsJsTag(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  if (isScalar(node)) return node.tag === 'tag:yaml.org,2002:js'
  if (isPair(node)) return nodeContainsJsTag(node.key) || nodeContainsJsTag(node.value)
  if (isMap(node) || isSeq(node)) return node.items.some(item => nodeContainsJsTag(item))
  return false
}

function scalarString(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === 'string' ? node.value : undefined
}

function findMatchingInsertRow(seq: YAMLSeq, predicate: (item: YAMLMap) => boolean): { blockIndex: number; insertSeq: YAMLSeq; rowIndex: number; row: YAMLMap } | undefined {
  for (let blockIndex = 0; blockIndex < seq.items.length; blockIndex++) {
    const entry = seq.items[blockIndex]
    if (!isMap(entry)) continue
    const insertNode = entry.get('insert', true)
    if (!isSeq(insertNode)) continue
    for (let rowIndex = 0; rowIndex < insertNode.items.length; rowIndex++) {
      const row = insertNode.items[rowIndex]
      if (isMap(row) && predicate(row)) {
        return { blockIndex, insertSeq: insertNode, rowIndex, row }
      }
    }
  }
  return undefined
}

export function matchInsertRowByPluginConfig(pluginName: string, configKey: string, configValue: string) {
  return (row: YAMLMap): boolean => {
    if (scalarString(row.get('name', true)) !== pluginName) return false
    const cfg = row.get('config', true)
    if (!isMap(cfg)) return false
    return scalarString(cfg.get(configKey, true)) === configValue
  }
}

export function upsertDshInsertRow(
  text: string,
  predicate: (row: YAMLMap) => boolean,
  nextRow: { id: string; name: string; disabled?: boolean; config: Record<string, unknown> },
): string {
  const doc = parseDshPatchDocument(text)
  const seq = doc.contents as YAMLSeq
  const existing = findMatchingInsertRow(seq, predicate)
  if (existing) {
    if (nodeContainsJsTag(existing.row)) {
      throw new Error('目标配置行包含 !!js 动态表达式，请在原始 YAML 文件中直接编辑')
    }
    const existingId = scalarString(existing.row.get('id', true))
    const nextMap = existing.row
    nextMap.set('id', existingId ?? nextRow.id)
    nextMap.set('name', nextRow.name)
    if (nextRow.disabled === true) nextMap.set('disabled', true)
    else nextMap.delete('disabled')
    nextMap.set('config', doc.createNode(nextRow.config))
  } else {
    const cleanRow: Record<string, unknown> = {
      id: nextRow.id,
      name: nextRow.name,
      ...(nextRow.disabled === true ? { disabled: true } : {}),
      config: nextRow.config,
    }
    const rowNode = doc.createNode(cleanRow)
    const last = seq.items.at(-1)
    const lastInsert = isMap(last) && last.items.length === 1 ? last.get('insert', true) : undefined
    if (isSeq(lastInsert)) {
      lastInsert.items.push(rowNode)
    } else {
      if (seq.items.length === 0) seq.flow = false
      seq.items.push(doc.createNode({ insert: [cleanRow] }))
    }
  }
  const output = doc.toString({ lineWidth: 0 })
  validateDshPatchContent(output)
  return output
}

export function removeDshInsertRow(text: string, predicate: (row: YAMLMap) => boolean): string {
  const doc = parseDshPatchDocument(text)
  const seq = doc.contents as YAMLSeq
  const existing = findMatchingInsertRow(seq, predicate)
  if (!existing) throw new Error('目标配置行已不存在，请重新读取后重试')
  if (nodeContainsJsTag(existing.row)) {
    throw new Error('目标配置行包含 !!js 动态表达式，请在原始 YAML 文件中直接编辑')
  }
  existing.insertSeq.items.splice(existing.rowIndex, 1)
  if (existing.insertSeq.items.length === 0) {
    seq.items.splice(existing.blockIndex, 1)
  }
  const output = seq.items.length === 0 ? '[]\n' : doc.toString({ lineWidth: 0 })
  validateDshPatchContent(output)
  return output
}

export function upsertDshOverrideConfig(
  text: string,
  entryId: string,
  configField: string,
  value: unknown,
): string {
  const doc = parseDshPatchDocument(text)
  const seq = doc.contents as YAMLSeq
  let targetMap: YAMLMap | undefined
  let targetIndex = -1
  for (let i = 0; i < seq.items.length; i++) {
    const item = seq.items[i]
    if (isMap(item) && !item.has('insert') && scalarString(item.get('id', true)) === entryId) {
      targetMap = item
      targetIndex = i
    }
  }
  if (!targetMap) {
    if (value === undefined) return text
    if (seq.items.length === 0) seq.flow = false
    const created = doc.createNode({ id: entryId, config: { [configField]: value } }) as YAMLMap
    seq.items.push(created)
  } else {
    const configNode = targetMap.get('config', true) as Node | undefined
    if (configNode && nodeContainsJsTag(configNode)) {
      throw new Error(`条目「${entryId}」包含 !!js 动态表达式，请在原始 YAML 文件中直接编辑`)
    }
    if (value === undefined) {
      if (isMap(configNode)) {
        configNode.delete(configField)
        if (configNode.items.length === 0) targetMap.delete('config')
      }
      if (targetMap.items.length <= 1 && targetIndex >= 0) seq.items.splice(targetIndex, 1)
    } else {
      let map = isMap(configNode) ? configNode : undefined
      if (!map) {
        map = new YAMLMap()
        targetMap.set('config', map)
      }
      map.set(configField, doc.createNode(value))
    }
  }
  const output = seq.items.length === 0 ? '[]\n' : doc.toString({ lineWidth: 0 })
  validateDshPatchContent(output)
  return output
}

export function declaredMcpNames(text: string): string[] {
  const names = new Set<string>()
  for (const row of extractDshPatchRows(text)) {
    const cfg = object(row.config) ? row.config : undefined
    if (row.name === MCP_SERVER_ROW_PLUGIN && cfg && typeof cfg.serverName === 'string') {
      names.add(cfg.serverName)
    } else if (row.id === 'mcp-manager' && cfg && object(cfg.servers)) {
      for (const name of Object.keys(cfg.servers)) names.add(name)
    }
  }
  return [...names]
}

export function declaredProviderIds(text: string): string[] {
  const ids = new Set<string>()
  for (const row of extractDshPatchRows(text)) {
    const cfg = object(row.config) ? row.config : undefined
    if (row.name === PI_AI_PROVIDER_ROW_PLUGIN && cfg && typeof cfg.provider === 'string') {
      ids.add(cfg.provider)
    } else if (row.id === 'llm-pi-ai' && cfg && object(cfg.providers)) {
      for (const id of Object.keys(cfg.providers)) ids.add(id)
    }
  }
  return [...ids]
}

export const defaultMcpRowId = (serverName: string) => `mcp-server-${serverName}`
export const defaultProviderRowId = (providerId: string) => `llm-pi-ai-${providerId}`
export { Scalar }
