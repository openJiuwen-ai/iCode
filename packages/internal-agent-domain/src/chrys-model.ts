// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { loadChrysYaml as load } from './chrys-yaml.js'
import { isChrysProfileId } from './chrys-configuration.js'
import { parseChrysConfiguration, patchChrysConfiguration } from './chrys-configuration-fields.js'

export const modelDefaults: Record<string, string | number | boolean> = { provider: 'openai', api_style: 'chat_completions', model_id: '', base_url: '', api_key: '', max_context_tokens: 200000, max_output_tokens: 32000, http_connect_timeout: 10, http_read_timeout: 300, http_max_retries: 2, verify_ssl: true, bypass_proxy: false, stream: true, vision: false, stream_requires_finish_reason: false, thinking_block_binding: 'auto', auto_interleaved_thinking: true, http_headers: '', chat_options: '' }
export const modelFields: readonly string[] = ['id', 'name', ...Object.keys(modelDefaults)]
export const modelLocalFields: readonly string[] = ['metadata']
export const modelApiKeyReference = '${credential:MODEL_API_KEY}'
export function modelFormat(format: string): 'yaml' | 'json' {
  if (format !== 'yaml' && format !== 'json') throw new Error('iCode 模型仅支持 YAML 或 JSON 原生配置')
  return format
}
export function normalizeModelValues(profile: Record<string, unknown>): Record<string, unknown> {
  const result = { ...profile }
  if (result.stream === null) result.stream = modelDefaults.stream
  if (result.thinking_block_binding === false) result.thinking_block_binding = 'off'
  for (const field of ['base_url', 'api_key', 'http_headers']) if (result[field] === null) result[field] = ''
  return result
}
export function patchModelFields(content: string, format: 'yaml' | 'json', fields: Record<string, unknown>): string {
  for (const [field, value] of Object.entries(fields)) {
    const previous = parseChrysConfiguration(content, format)
    if (JSON.stringify(previous[field]) !== JSON.stringify(value)) content = patchChrysConfiguration(content, format, [field], value)
  }
  return content
}
export function assertModelRequestSecretsAvailable(profile: Record<string, unknown>): void {
  const masked = (value: unknown): boolean => value === '***' || !!value && typeof value === 'object' && Object.values(value).some(masked)
  for (const field of ['http_headers', 'chat_options']) {
    if (masked(modelJsonMap(profile[field], field))) throw new Error(`模型 ${field} 含无法恢复的遮蔽凭据，请在原生配置中使用环境变量引用后重新保存公共资源`)
  }
}
export const modelProviders = [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['deepseek-openai', 'DeepSeek (OpenAI)'], ['glm-openai', 'GLM (OpenAI)']] as const
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
export function parseModel(content: string): Record<string, unknown> {
  let value: unknown
  try { value = load(content) } catch { throw new Error('模型配置格式无效，请检查原生文件') }
  if (!object(value)) throw new Error('模型配置必须是映射对象')
  return value
}
const stable = (value: unknown): string => JSON.stringify(value, (_key, item) => object(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
function commentSuffix(line: string): string {
  let quote = '', escaped = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (escaped) { escaped = false; continue }
    if (quote === '"' && char === '\\') { escaped = true; continue }
    if (quote === "'" && char === "'" && line[i + 1] === "'") { i++; continue }
    if (char === quote) { quote = ''; continue }
    if (!quote && (char === '"' || char === "'")) { quote = char; continue }
    if (!quote && char === '#' && /\s/.test(line[i - 1] ?? '')) return line.slice(i)
  }
  return ''
}

export function patchModel(content: string, field: string, value: unknown): string {
  if (!/^[a-z_]+$/.test(field)) throw new Error('无效模型字段')
  const before = parseModel(content), expected = { ...before, [field]: value }
  if (content.trimStart().startsWith('{')) return JSON.stringify(expected, null, 2)
  const eol = content.includes('\r\n') ? '\r\n' : '\n', lines = content.split(/\r?\n/)
  const at = lines.findIndex(line => new RegExp(`^\\uFEFF?${field}\\s*:`).test(line))
  const scalar = JSON.stringify(value)
  if (at < 0) lines.push(`${field}: ${scalar}`)
  else {
    const suffix = commentSuffix(lines[at])
    let end = at + 1
    while (end < lines.length && /^\s+\S/.test(lines[end]) && !/^\s*#/.test(lines[end])) end++
    lines.splice(at, end - at, `${lines[at].startsWith('\uFEFF') ? '\uFEFF' : ''}${field}: ${scalar}${suffix ? ` ${suffix}` : ''}`)
  }
  const result = lines.join(eol)
  if (stable(parseModel(result)) !== stable(expected)) throw new Error('此 YAML 结构请在原生文件中编辑；未覆盖草稿')
  return result
}
export function modelJsonMap(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === '') return {}
  if (typeof value !== 'string') throw new Error(`${field} 必须是 JSON 对象字符串`)
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error(`${field} 必须是有效的 JSON 对象字符串`) }
  if (!object(parsed)) throw new Error(`${field} 必须是 JSON 对象`)
  return parsed
}
const protectedKeys = ['messages', 'prompt', 'conversation_id', 'previous_response_id', 'conversation', 'continuation_token']
const capKeys = ['max_tokens', 'max_output_tokens', 'max_completion_tokens']
const managedHeader = (key: string) => /^(chrys[-_]|x-(parent-)?session-id$)/i.test(key)
const printable = (value: string) => /^[\x20-\x7e]*$/.test(value)
function validateHeaders(headers: Record<string, unknown>) {
  const names = new Set<string>()
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(key) || managedHeader(key)) throw new Error('请求头名称无效，或属于 iCode 保留请求头')
    if (names.has(key.toLowerCase())) throw new Error('请求头名称重复')
    names.add(key.toLowerCase())
    if (typeof value !== 'string' || !value || !printable(value)) throw new Error('请求头值必须是非空可打印 ASCII 字符串')
  }
}
export function validateModel(profile: Record<string, unknown>, names: Array<{ key: string; name: string }> = []): void {
  const p = { ...modelDefaults, ...profile }
  if (p.stream === null) p.stream = modelDefaults.stream
  if (p.thinking_block_binding === false) p.thinking_block_binding = 'off'
  if (!['auto', 'drop_block', 'error', 'off'].includes(String(p.thinking_block_binding))) throw new Error('思考块处理方式无效')
  if (!isChrysProfileId(p.id)) throw new Error('模型标识必须是非空字符串')
  if (typeof p.name !== 'string' || !p.name.trim()) throw new Error('请填写名称')
  const displayName = p.name
  if (names.some(n => n.key !== p.id && n.name.toLocaleLowerCase() === displayName.toLocaleLowerCase())) throw new Error('名称与已有模型重复')
  if (typeof p.provider !== 'string' || !p.provider.trim() || !printable(p.provider)) throw new Error('请填写有效的服务商（可打印 ASCII）')
  if (typeof p.api_style !== 'string' || !p.api_style.trim() || !printable(p.api_style)) throw new Error('API 样式无效')
  if (p.provider !== 'mock' && (typeof p.model_id !== 'string' || !p.model_id.trim() || p.model_id === '<Model Not Configured>' || !printable(p.model_id))) throw new Error('请填写有效模型 ID（可打印 ASCII）')
  for (const field of ['max_context_tokens', 'max_output_tokens']) if (!Number.isSafeInteger(p[field]) || (p[field] as number) <= 0) throw new Error('词元上限必须是正整数')
  if ((p.max_context_tokens as number) < 100) throw new Error('最大上下文词元至少为 100')
  if ((p.max_output_tokens as number) >= (p.max_context_tokens as number)) throw new Error('最大输出词元必须小于最大上下文词元')
  for (const field of ['http_connect_timeout', 'http_read_timeout']) if (typeof p[field] !== 'number' || !Number.isFinite(p[field]) || (p[field] as number) <= 0) throw new Error('连接与读取超时必须为正数')
  if (!Number.isSafeInteger(p.http_max_retries) || (p.http_max_retries as number) < 0) throw new Error('最大重试次数必须是非负整数')
  for (const field of ['stream', 'vision', 'verify_ssl', 'bypass_proxy', 'stream_requires_finish_reason', 'auto_interleaved_thinking']) if (typeof p[field] !== 'boolean') throw new Error('模型开关必须为布尔值')
  if (typeof p.base_url !== 'string' || p.base_url && (!URL.canParse(p.base_url) || !['http:', 'https:'].includes(new URL(p.base_url).protocol))) throw new Error('服务地址必须是 HTTP 或 HTTPS URL')
  if (typeof p.api_key !== 'string' || !printable(p.api_key)) throw new Error('API 密钥只能包含可打印 ASCII；支持 {{ENV_VAR}}')
  validateHeaders(modelJsonMap(p.http_headers, 'http_headers'))
  const options = modelJsonMap(p.chat_options, 'chat_options')
  if ([...protectedKeys, ...capKeys].some(key => key in options)) throw new Error('Chat 选项包含受保护字段或输出上限；请使用专用输出上限字段')
  const extraBody = options.extra_body
  if (object(extraBody) && [...protectedKeys, ...capKeys, 'input', 'tools', 'system', 'instructions'].some(key => key in extraBody)) throw new Error('extra_body 包含 iCode 受保护字段')
  for (const key of ['extra_body', 'extra_headers', 'extra_query', 'logit_bias', 'metadata', 'response_format']) if (key in options && !object(options[key])) throw new Error(`${key} 必须是 JSON 对象`)
  if (object(options.extra_headers)) validateHeaders(options.extra_headers)
  if (object(options.logit_bias) && Object.entries(options.logit_bias).some(([key, value]) => !/^\d+$/.test(key) || typeof value !== 'number' || value < -100 || value > 100)) throw new Error('logit_bias 必须使用词元 ID 和 -100 至 100 的数值')
  for (const [key, min, max] of [['temperature', 0, 2], ['top_p', 0, 1], ['frequency_penalty', -2, 2], ['presence_penalty', -2, 2]] as const) if (key in options && (typeof options[key] !== 'number' || (options[key] as number) < min || (options[key] as number) > max)) throw new Error(`${key} 必须为 ${min} 至 ${max} 的数值`)
  if ('seed' in options && !Number.isSafeInteger(options.seed)) throw new Error('seed 必须是整数')
  for (const key of ['allow_multiple_tool_calls', 'store']) if (key in options && typeof options[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`)
  for (const key of ['instructions', 'model', 'user']) if (key in options && typeof options[key] !== 'string') throw new Error(`${key} 必须是字符串`)
  if ('stop' in options && typeof options.stop !== 'string' && !(Array.isArray(options.stop) && options.stop.every(v => typeof v === 'string'))) throw new Error('stop 必须是字符串或字符串数组')
}

const sensitive = (key: string) => /key|authorization|token|password|secret|cookie|credential/i.test(key)
export function maskModel(profile: Record<string, unknown>): Record<string, unknown> {
  const mask = (value: unknown, key = ''): unknown => sensitive(key) && typeof value === 'string' && value && !/^\{\{[A-Za-z_][A-Za-z0-9_]*\}\}$/.test(value) ? '***' : Array.isArray(value) ? value.map(v => mask(v)) : object(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v, k)])) : value
  const result = mask(profile) as Record<string, unknown>
  for (const field of ['http_headers', 'chat_options']) if (typeof profile[field] === 'string' && profile[field]) result[field] = JSON.stringify(mask(modelJsonMap(profile[field], field)))
  return result
}
export function restoreModelSecrets(profile: Record<string, unknown>, original?: Record<string, unknown>): Record<string, unknown> {
  const restore = (value: unknown, previous: unknown): unknown => {
    if (value === '***') { if (typeof previous !== 'string' || !previous || previous === '***') throw new Error('密钥仍被遮蔽，请重新填写；复制配置不能使用原配置的遮蔽值'); return previous }
    if (Array.isArray(value)) return value.map((v, i) => restore(v, Array.isArray(previous) ? previous[i] : undefined))
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, restore(v, object(previous) ? previous[key] : undefined)]))
    return value
  }
  const result = restore(profile, original) as Record<string, unknown>
  for (const field of ['http_headers', 'chat_options']) if (typeof profile[field] === 'string' && profile[field]) result[field] = JSON.stringify(restore(modelJsonMap(profile[field], field), original ? modelJsonMap(original[field], field) : undefined))
  return result
}

export function modelDiff(before: string, after: string): string {
  try { const a = parseModel(before), b = parseModel(after); return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => stable(a[key]) !== stable(b[key])).map(key => `${key}: 已修改（值已隐藏）`).join('\n') || '尚无修改' }
  catch { return before === after ? '尚无修改' : '原生文件已修改；格式修复后可查看字段差异。为保护凭据，不显示原始差异。' }
}
export function modelWarnings(profile: Record<string, unknown>): string[] {
  const warnings: string[] = []
  const unknown = Object.keys(profile).filter(key => !['id', 'name', ...Object.keys(modelDefaults)].includes(key))
  if (unknown.length) warnings.push('文件包含当前适配器不识别的扩展字段：保留原内容，新增或修改需先扩展适配器。')
  const options = modelJsonMap(profile.chat_options, 'chat_options')
  if (['openai', 'deepseek-openai'].includes(String(profile.provider ?? 'openai')) && profile.api_style === 'responses' && options.store === true && !(object(options.extra_body) && options.extra_body.store === false)) warnings.push('Responses store 模式由 iCode 自动管理续接，当前不支持上下文压缩；长对话可能达到上下文上限。')
  return warnings
}
