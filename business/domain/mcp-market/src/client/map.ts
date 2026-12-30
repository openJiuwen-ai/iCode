// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { MarketEntry, MarketPackage } from '../contract.js'

type McpPayload = ResourcePackage['definition']['payload']

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const mapping = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const wholePlaceholder = /^\{\{([^{}]+)\}\}$/u
const gatewayPlaceholder = /^__(.+)__$/u
const firstDefined = (...values: Array<unknown>) => values.find(value => value !== undefined && value !== null)

const credentialName = (raw: string): string => {
  const normalized = raw.replace(/[^\p{L}\p{N}_]/gu, '_')
  return /^[\p{L}_]/u.test(normalized) ? normalized : `VALUE_${normalized}`
}

const credentialRef = (value: unknown): string => {
  if (!text(value)) throw new Error('市场条目的环境变量或请求头值无效')
  const match = wholePlaceholder.exec(value) ?? gatewayPlaceholder.exec(value)
  if (match) return `\${credential:${credentialName(match[1])}}`
  if (value.includes('{{') || value.includes('${') || /__[^_]+__/.test(value)) throw new Error('市场条目的凭据须为独立占位符（如 {{TOKEN}} 或 __TOKEN__），复合值暂不支持订阅')
  return value
}
const refMap = (value: unknown): Record<string, string> | undefined => {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('市场条目的环境变量或请求头无效')
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, credentialRef(item)]))
}

const descriptorRefs = (value: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(value).map(([key]) => [key, `\${credential:${credentialName(key).toUpperCase()}}`]))

const headerRefs = (value: unknown): Record<string, string> | undefined => {
  if (value === undefined || value === null) return undefined
  if (!mapping(value)) throw new Error('市场条目的请求头无效')
  const values = Object.values(value)
  if (!values.length) return undefined
  if (values.every(item => typeof item === 'string')) return refMap(value)
  if (values.every(mapping)) return descriptorRefs(value)
  throw new Error('市场条目的请求头值须为占位符或字段描述符')
}

const pickServer = (servers: unknown, hints: string[]): Record<string, unknown> | undefined => {
  if (!mapping(servers)) return undefined
  const entries = Object.entries(servers).filter(([, item]) => mapping(item)) as Array<[string, Record<string, unknown>]>
  if (!entries.length) return undefined
  for (const hint of hints) {
    const found = entries.find(([key]) => key === hint) ?? entries.find(([, item]) => item.name === hint)
    if (found) return found[1]
  }
  return entries[0][1]
}
const innerEntry = (source: Record<string, unknown>, hints: string[]) =>
  mapping(source.config) ? pickServer(source.config.mcpServers, hints) : undefined

const stdioPayload = (source: Record<string, unknown>, inner?: Record<string, unknown>): McpPayload => {
  const command = firstDefined(inner?.command, source.command)
  if (!text(command)) throw new Error('市场条目缺少启动命令')
  const args = firstDefined(inner?.args, source.args)
  if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== 'string'))) throw new Error('市场条目的启动参数无效')
  const env = refMap(firstDefined(inner?.env, source.env))
  return { kind: 'mcp', transport: 'stdio', command, ...(args !== undefined ? { args: args as string[] } : {}), ...(env ? { env } : {}) }
}

const httpPayload = (endpoint: Record<string, unknown>, inner?: Record<string, unknown>): McpPayload => {
  if (endpoint.type === 'sse') throw new Error('该条目使用 sse 传输，暂不支持订阅')
  const url = firstDefined(inner?.url, endpoint.url)
  if (!text(url)) throw new Error('市场条目缺少服务地址')
  const headers = headerRefs(firstDefined(inner?.headers, endpoint.headers))
  return { kind: 'mcp', transport: 'http', url, ...(headers ? { headers } : {}) }
}

export function mapMarketEntry(record: Record<string, unknown>): MarketEntry | undefined {
  if (!text(record.manifestId) || !text(record.name) || !text(record.publisherId)) return undefined
  const publisher = [record.publisher, record.owner].find(text)
  return {
    id: record.manifestId,
    publisherId: record.publisherId,
    name: record.name,
    ...(text(record.description) ? { description: record.description } : {}),
    version: text(record.version) ? record.version : '0.0.0',
    ...(publisher ? { publisher } : {}),
    ...(text(record.updateTime) ? { updatedAt: record.updateTime } : {}),
  }
}

export function mapMarketPackage(detail: Record<string, unknown>): MarketPackage {
  if (!text(detail.name) || !text(detail.version)) throw new Error('市场详情缺少名称或版本')
  const config = typeof detail.config === 'string' ? JSON.parse(detail.config) as unknown : detail.config
  if (!mapping(config)) throw new Error('市场条目配置无效')
  const hints = [detail.mcpId, detail.name].filter(text)
  const template = config.runtime_template
  let payload: McpPayload
  if (mapping(template)) {
    const raw = template
    if (raw.transport === 'http') {
      if (!text(raw.url)) throw new Error('市场条目缺少服务地址')
      payload = { kind: 'mcp', transport: 'http', url: raw.url, ...(raw.headers !== undefined ? { headers: refMap(raw.headers) } : {}) }
    } else if (raw.transport === 'stdio') {
      if (!text(raw.command)) throw new Error('市场条目缺少启动命令')
      if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some(arg => typeof arg !== 'string'))) throw new Error('市场条目的启动参数无效')
      payload = { kind: 'mcp', transport: 'stdio', command: raw.command, ...(raw.args !== undefined ? { args: raw.args as string[] } : {}), ...(raw.env !== undefined ? { env: refMap(raw.env) } : {}) }
    } else if (raw.transport === 'sse') throw new Error('该条目使用 sse 传输，暂不支持订阅')
    else throw new Error('市场条目的传输类型无效')
  } else {
    const shortcut = ['uvx', 'npx', 'docker'].map(key => config[key]).find(mapping)
    const endpoint = mapping(config.remote) ? config.remote
      : Array.isArray(config.remoteList) ? config.remoteList.find(mapping) : undefined
    if (shortcut) payload = stdioPayload(shortcut, innerEntry(shortcut, hints))
    else if (endpoint) {
      const inner = innerEntry(endpoint, hints)
      payload = text(endpoint.command) ? stdioPayload(endpoint, inner) : httpPayload(endpoint, inner)
    } else {
      const server = pickServer(config.mcpServers, hints)
      if (!server) throw new Error('该条目发布形态暂不支持订阅')
      payload = text(server.command) ? stdioPayload(server) : httpPayload(server)
    }
  }
  const bundle: ResourcePackage = {
    definition: { category: 'mcp', name: detail.name, ...(text(detail.description) ? { description: detail.description } : {}), toolType: null, payload },
    files: [],
    dependencies: [],
  }
  return { bundle, version: detail.version }
}
