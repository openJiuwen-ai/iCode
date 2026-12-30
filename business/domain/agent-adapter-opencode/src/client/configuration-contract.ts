// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-code'
import { parse as jsonc, type ParseError } from 'jsonc-parser'
import { load } from 'js-yaml'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { isOpenCodeV1Version, isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
export type OpenCodeCategory = 'model' | 'skill' | 'mcp' | 'plugin'
export const openCodeCategories: OpenCodeCategory[] = ['model', 'skill', 'mcp', 'plugin']
export type OpenCodeDialect = 'opencode-v1' | 'opencode-v2'
export const openCodeVersionDialect = (version: string): OpenCodeDialect | undefined => isOpenCodeV1Version(version) ? 'opencode-v1' : isVerifiedOpenCodeVersion(version) ? 'opencode-v2' : undefined
export function openCodeFileDialect(version: string, data: Record<string, unknown>, markdown = false): OpenCodeDialect {
  const known=openCodeVersionDialect(version)
  const v1 = ['agent','provider','plugin','permission','small_model','tools',...(markdown?['disable','prompt']:['mode'])].some(key => Object.hasOwn(data,key)) || !markdown && object(data.skills)
  const v2 = ['agents','providers','plugins','permissions',...(markdown?['disabled','request','system']:[])].some(key => Object.hasOwn(data,key)) || !markdown && Array.isArray(data.skills)
  if (v1 && v2 && !known) throw new Error(`OpenCode ${version}: configuration contains conflicting V1 and V2 declarations`)
  if (v1) return 'opencode-v1'
  if (v2) return 'opencode-v2'
  if (!markdown && object(data.mcp)) {
    const servers = Object.values(data.mcp)
    if (servers.length && servers.every(server => object(server) && ['local','remote'].includes(String(server.type)))) return 'opencode-v1'
    if (object(data.mcp.servers)) return 'opencode-v2'
  }
  if (known) return known
  const common=markdown?['model','mode','description']:['$schema','model']
  if(Object.keys(data).every(key=>common.includes(key)))return 'opencode-v2'
  throw new Error(`OpenCode ${version}: configuration format is unconfirmed (版本未验证)`)
}
export interface OpenCodeResource { issue?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationIssue; skillId?:string; canonicalSourceId?: string; name: string; description: string; path?: string; key?: string; scope: string }
export interface OpenCodeConfiguration {
  diagnostics?:string[]
  category?: OpenCodeCategory|'hook'
  binding: string; root: string; version: string
  files: Array<{key: string; label: string; path: string; category: OpenCodeCategory; dialect: 'opencode-v1' | 'opencode-v2'; issue?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationIssue; rawOnly?: boolean}>
  resources: Record<OpenCodeCategory, OpenCodeResource[]>
  model?: string
  hooks?: CodeHook[]
}
export function parseOpenCodeConfiguration(text: string): Record<string, unknown> {
  const errors: ParseError[] = [], value = jsonc(text, errors, {allowTrailingComma: true})
  if (errors.length || !object(value)) throw new Error('原生 JSONC 配置必须是有效对象')
  return value
}
export function skillMetadata(content: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const data = match ? load(match[1]) : {}
  if (!object(data)) throw new Error('Skill 文件头必须是对象')
  for (const name of ['name', 'description']) if (data[name] !== undefined && typeof data[name] !== 'string') throw new Error(`Skill ${name} 必须是字符串`)
  if (data.slash !== undefined && typeof data.slash !== 'boolean') throw new Error('Skill slash 必须是布尔值')
  return data
}
export function validateOpenCodeConfiguration(document: AgentFileDocument, content: string) {
  if (document.format === 'markdown') { skillMetadata(content); return }
  const data = parseOpenCodeConfiguration(content)
  const repairing = document.rawFile === true
  for (const name of ['model', 'small_model']) if (data[name] !== undefined && typeof data[name] !== 'string') throw new Error(`${name} 必须是字符串`)
  for (const name of ['providers', 'provider']) if (data[name] !== undefined) {
    if (!object(data[name])) throw new Error(`${name} 必须是对象`)
    for (const value of Object.values(data[name])) {
      if (!object(value)) throw new Error('Provider 必须是对象')
      if (value.models !== undefined && !object(value.models)) throw new Error('Provider models 必须是对象')
    }
  }
  for (const name of ['plugins', 'plugin']) if (data[name] !== undefined) {
    if (!Array.isArray(data[name])) throw new Error(`${name} 必须是数组`)
    const v2 = repairing ? name === 'plugins' : document.dialect === 'opencode-v2'
    for (const value of data[name]) {
      const valid = v2 ? typeof value === 'string' || object(value) && typeof value.package === 'string' && (value.options === undefined || object(value.options)) : typeof value === 'string' || Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && object(value[1])
      if (!valid) throw new Error('Plugin 必须使用当前原生版本的包名 / 路径和选项格式')
    }
  }
  if (data.skills !== undefined) {
    const v2 = repairing ? Array.isArray(data.skills) : document.dialect === 'opencode-v2'
    const lists = v2 ? [data.skills] : object(data.skills) ? [data.skills.paths ?? [], data.skills.urls ?? []] : [null]
    for (const list of lists) if (!Array.isArray(list) || list.some(value => typeof value !== 'string')) throw new Error('Skill 发现源必须是原生路径 / URL 字符串数组')
  }
  const permissionKeys = repairing ? ['permission', 'permissions'] : [document.dialect === 'opencode-v2' ? 'permissions' : 'permission']
  for (const permissionKey of permissionKeys) if (data[permissionKey] !== undefined) {
    const permissions = data[permissionKey]
    if (permissionKey === 'permissions') {
      if (!Array.isArray(permissions) || permissions.some(rule => !object(rule) || typeof rule.action !== 'string' || typeof rule.resource !== 'string' || !['allow','ask','deny'].includes(String(rule.effect)))) throw new Error('V2 permissions 必须是 action / resource / effect 有序规则数组')
    } else if (!object(permissions)) throw new Error('V1 permission 必须是原生权限映射')
  }
  if (data.mcp !== undefined) {
    if (!object(data.mcp)) throw new Error('mcp 必须是对象')
    const validateServers = (servers: unknown, v2: boolean) => {
      if (!object(servers)) throw new Error('mcp.servers 必须是对象')
      for (const [name, value] of Object.entries(servers)) {
        if (!object(value)) throw new Error(`MCP ${name} 必须是对象`)
        if (value.type !== 'local' && value.type !== 'remote') throw new Error(`MCP ${name} type 必须是 local / remote`)
        if (value.type === 'local' && (!Array.isArray(value.command) || !value.command.length || value.command.some(item => typeof item !== 'string'))) throw new Error(`MCP ${name} command 必须是非空字符串数组`)
        if (value.type === 'remote' && typeof value.url !== 'string') throw new Error(`MCP ${name} url 必须是字符串`)
        const flag = v2 ? 'disabled' : 'enabled'
        if (value[flag] !== undefined && typeof value[flag] !== 'boolean') throw new Error(`MCP ${name} ${flag} 必须是布尔值`)
      }
    }
    if (repairing) {
      const nested = Object.hasOwn(data.mcp, 'servers') && !(object(data.mcp.servers) && typeof data.mcp.servers.type === 'string')
      if (nested) validateServers(data.mcp.servers, true)
      const legacy = Object.fromEntries(Object.entries(data.mcp).filter(([name, value]) =>
        !(nested && name === 'servers') && !(name === 'timeout' && document.dialect === 'opencode-v2' && !(object(value) && Object.hasOwn(value, 'type')))))
      validateServers(legacy, false)
    } else validateServers(document.dialect === 'opencode-v2' ? data.mcp.servers ?? {} : data.mcp, document.dialect === 'opencode-v2')
  }
}
