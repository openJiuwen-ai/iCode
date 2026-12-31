// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { validateAgentSettings } from '../../shared/chrys-agent.js'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const stringMap = (value: unknown) => record(value) && Object.values(value).every(item => typeof item === 'string')
const printableToken = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && /^[\x20-\x7e]+$/.test(value)

export function validateProfile(kind: 'agent' | 'model', profile: Record<string, unknown>, _knownFields: string[] = []) {
  if (typeof profile.name !== 'string' || !profile.name.trim()) throw new Error('Profile name is required')
  if (kind === 'model') {
    if (!printableToken(profile.provider)) throw new Error('Model provider must be a non-empty printable ASCII string')
    if (profile.provider !== 'mock' && (typeof profile.model_id !== 'string' || !profile.model_id.trim() || profile.model_id === '<Model Not Configured>')) throw new Error('A usable model identifier is required')
    if (profile.api_style !== undefined && !printableToken(profile.api_style)) throw new Error('Model API style must be a non-empty printable ASCII string')
    for (const field of ['max_context_tokens', 'max_output_tokens']) {
      if (profile[field] !== undefined && (!Number.isSafeInteger(profile[field]) || (profile[field] as number) <= 0)) throw new Error('Model token limits must be positive integers')
    }
    for (const field of ['api_key', 'base_url', 'http_headers', 'chat_options']) {
      if (profile[field] !== undefined && typeof profile[field] !== 'string') throw new Error('Model connection fields must be strings')
    }
    if (typeof profile.base_url === 'string' && profile.base_url && (!URL.canParse(profile.base_url) || !['http:', 'https:'].includes(new URL(profile.base_url).protocol))) {
      throw new Error('Model base_url must be an HTTP or HTTPS URL')
    }
    for (const field of ['http_headers', 'chat_options']) {
      if (typeof profile[field] === 'string' && profile[field]) {
        let data: unknown
        try { data = JSON.parse(profile[field]) } catch { throw new Error('Model header and request options must be JSON objects') }
        if (!record(data)) throw new Error('Model header and request options must be JSON objects')
      }
    }
    return
  }
  validateAgentSettings(profile)
  if (profile.model !== undefined && (!record(profile.model) || typeof profile.model.profile_id !== 'string')) throw new Error('Agent model binding must contain a profile_id string')
  if (profile.skills !== undefined && (!record(profile.skills) || profile.skills.paths !== undefined && !strings(profile.skills.paths))) throw new Error('Agent Skill paths must be a string array')
  if (profile.instructions != null && typeof profile.instructions !== 'string' && !strings(profile.instructions)) throw new Error('Agent instructions must be a string or a string array')
  if (profile.tools === undefined) return
  if (!record(profile.tools)) throw new Error('Agent tools must be an object')
  if (profile.tools.mcp === undefined) return
  if (!Array.isArray(profile.tools.mcp) || profile.tools.mcp.length > 200) throw new Error('Agent MCP configuration must be a bounded array')
  const names = new Set<string>()
  for (const server of profile.tools.mcp) {
    if (!record(server) || typeof server.name !== 'string' || !server.name.trim() || names.has(server.name)) {
      throw new Error('Each MCP server requires a unique name')
    }
    names.add(server.name)
    if (server.transport === 'stdio') {
      if (typeof server.command !== 'string' || !server.command.trim() || server.args !== undefined && !strings(server.args)
        || server.env !== undefined && !stringMap(server.env)) throw new Error('MCP stdio command, arguments or environment are invalid')
    } else if (server.transport === 'http' || server.transport === 'sse' || server.transport === 'streamable-http') {
      if (typeof server.url !== 'string' || !URL.canParse(server.url) || !['http:', 'https:'].includes(new URL(server.url).protocol)
        || server.headers !== undefined && !stringMap(server.headers)) throw new Error('MCP HTTP URL or headers are invalid')
    } else if (printableToken(server.transport)) {
      if (server.url !== undefined && (typeof server.url !== 'string' || !URL.canParse(server.url) || !['http:', 'https:'].includes(new URL(server.url).protocol))) {
        throw new Error('MCP URL must be an HTTP or HTTPS URL')
      }
      if (server.headers !== undefined && !stringMap(server.headers)) throw new Error('MCP headers must be a string map')
      if (server.command !== undefined && (typeof server.command !== 'string' || !server.command.trim())) throw new Error('MCP command must be a non-empty string')
      if (server.args !== undefined && !strings(server.args)) throw new Error('MCP arguments must be a string array')
      if (server.env !== undefined && !stringMap(server.env)) throw new Error('MCP environment must be a string map')
    } else {
      throw new Error('MCP transport must be a non-empty printable ASCII string')
    }
    if (server.enabled !== undefined && typeof server.enabled !== 'boolean') throw new Error('MCP enabled must be a boolean')
    if (server.allowed_tools !== undefined && server.allowed_tools !== null && !strings(server.allowed_tools)) throw new Error('MCP tool allow-list must be a string array')
  }
}
