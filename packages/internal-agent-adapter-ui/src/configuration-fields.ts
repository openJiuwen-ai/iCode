// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'
import { parseDocument } from 'yaml'
import type { ConfigurationField, ConfigurationGroup } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { isPlainObject as object } from './agent-file-parse.js'

export type NativeFormat = 'json' | 'jsonc' | 'yaml' | 'toml'
export function parseConfiguration(text: string, format: NativeFormat): Record<string, unknown> {
  let data: unknown
  if (format === 'toml') {
    try { data = parseToml(text) } catch (error) { const position = error as { line?: unknown; column?: unknown }; const location = typeof position.line === 'number' ? `（第 ${position.line} 行${typeof position.column === 'number' ? `，第 ${position.column} 列` : ''}）` : ''; throw new Error(`TOML 配置格式无效${location}，请检查原始配置文件。`) }
  } else if (format === 'yaml') { const document = parseDocument(text, { uniqueKeys: true }); if (document.errors.length) throw new Error(document.errors[0].message); data = document.toJS() }
  else { const errors: ParseError[] = []; data = parseJsonc(text, errors, { allowTrailingComma: format === 'jsonc', disallowComments: format === 'json' }); if (errors.length) throw new Error('原生配置格式无效') }
  if (!object(data)) throw new Error('原生配置必须是对象'); return data
}
export function at(data: unknown, path: Array<string | number>): unknown { for (const key of path) { if (!data || typeof data !== 'object') return undefined; data = (data as Record<string | number, unknown>)[key] } return data }
const stable = (v: unknown): string => JSON.stringify(v, (_k, item) => object(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
export function patchConfiguration(text: string, format: NativeFormat, path: Array<string | number>, value: unknown): string {
  const data = parseConfiguration(text, format)
  if (format === 'json' || format === 'jsonc') return applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
  if (format === 'yaml') { const doc = parseDocument(text, { uniqueKeys: true }); if (value === undefined) doc.deleteIn(path); else doc.setIn(path, value); return doc.toString() }
  if (format === 'toml' && value === undefined && object(at(data, path))) {
    const expected = structuredClone(data); let parent = expected; for (const key of path.slice(0, -1)) parent = parent[String(key)] as Record<string, unknown>; delete parent[String(path.at(-1))]
    const lines = text.split('\n'); let removed = false, drop = false; const kept: string[] = []
    for (const line of lines) {
      if (/^\s*\[/.test(line)) {
        const header = parseToml(line + '\n'); let node: unknown = header; const keys: string[] = []
        while (object(node) && Object.keys(node).length === 1) { const key = Object.keys(node)[0]; keys.push(key); node = node[key] }
        drop = path.every((key, index) => keys[index] === key); if (drop) removed = true
      }
      if (!drop) kept.push(line)
    }
    if (!removed) throw new Error('此 TOML 内联映射请在原始文件中修改')
    const result = kept.join('\n'); if (stable(parseConfiguration(result, 'toml')) !== stable(expected)) throw new Error('此 TOML 映射无法完整移除，请在原始文件中修改'); return result
  }
  if (object(value)) {
    if (Object.values(value).some(v => typeof v !== 'string')) throw new Error('此 TOML 映射需要直接编辑原始文件')
    const previous = at(data, path); if (previous !== undefined && !object(previous)) throw new Error('原生字段不是映射')
    let result = text
    for (const key of Object.keys(object(previous) ? previous : {})) if (!Object.hasOwn(value, key)) result = patchConfiguration(result, format, [...path, key], undefined)
    for (const [key, v] of Object.entries(value)) if (at(parseConfiguration(result, format), [...path, key]) !== v) result = patchConfiguration(result, format, [...path, key], v)
    return result
  }
  if (path.some(k => typeof k !== 'string') || path.some(k => ['__proto__', 'prototype', 'constructor'].includes(String(k)))) throw new Error('此 TOML 路径请在原始文件中修改')
  const expected = structuredClone(data), leaf = String(path.at(-1)); let parent = expected
  for (const k of path.slice(0, -1)) { if (!object(parent[k])) parent[k] = {}; parent = parent[k] as Record<string, unknown> }
  if (value === undefined) delete parent[leaf]; else parent[leaf] = value
  if (value !== undefined && !(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || Array.isArray(value) && value.every(v => typeof v === 'string'))) throw new Error('此 TOML 字段请在原始文件中修改')
  const lines = text.split('\n'), table = path.slice(0, -1).map(k => /^[A-Za-z0-9_-]+$/.test(String(k)) ? k : JSON.stringify(k)).join('.')
  let start = 0, end = lines.findIndex(line => /^\s*\[/.test(line)); if (end < 0) end = lines.length
  if (table) { start = lines.findIndex(line => line.trim().replace(/\s*#.*$/, '') === `[${table}]`); if (start < 0) { lines.push('', `[${table}]`); start = lines.length - 1 } start++; end = lines.findIndex((line, i) => i >= start && /^\s*\[/.test(line)); if (end < 0) end = lines.length }
  const key = /^[A-Za-z0-9_-]+$/.test(leaf) ? leaf : JSON.stringify(leaf), index = lines.findIndex((line, i) => i >= start && i < end && line.trimStart().startsWith(key + ' ') && line.includes('=') || i >= start && i < end && line.trimStart().startsWith(key + '='))
  const replacement = `${key} = ${JSON.stringify(value)}`
  if (index < 0) { if (value !== undefined) lines.splice(end, 0, replacement) } else if (value === undefined) lines.splice(index, 1); else { const comment = lines[index].match(/\s+#.*$/)?.[0] ?? ''; lines[index] = replacement + comment }
  const result = lines.join('\n'); if (stable(parseConfiguration(result, 'toml')) !== stable(expected)) throw new Error('此 TOML 结构请直接编辑原始文件；草稿未被覆盖'); return result
}
export function field(id: string | Array<string | number>, label: string, value: unknown, options: Partial<ConfigurationField> = {}): ConfigurationField {
  let error: string | undefined
  if (value !== undefined) {
    if (['list', 'checklist', 'table'].includes(options.kind ?? '') && !Array.isArray(value)) error = `${label}需要填写列表，当前值格式不正确。`
    else if (options.kind === 'map' && !object(value)) error = `${label}需要填写名称和值，当前值格式不正确。`
    else if (options.kind === 'toggle' && typeof value !== 'boolean') error = '此设置需要开启或关闭，当前值格式不正确。'
    else if (options.kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) error = '请输入有效数字。'
    else if (options.valueType === 'object' && !object(value)) error = '此设置需要一组配置项，当前值格式不正确。'
    else if (options.valueType && options.valueType !== 'object' && typeof value !== options.valueType) error = '当前值类型不正确，请检查原始配置。'
  }
  return { id: JSON.stringify(Array.isArray(id) ? id : id.split('/')), label, value: value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value), ...options, ...(error ? { error } : {}) }
}
export const group = (title: string, fields: ConfigurationField[], description?: string, advanced = false): ConfigurationGroup => ({ title, fields, description, advanced })
export function recordGroups(path: string[], title: string, value: unknown, render: (name: string, entry: Record<string, unknown>) => ConfigurationGroup): ConfigurationGroup[] {
  if (value === undefined) return []
  if (!object(value)) return [group(title, [field(path, title, value, { valueType: 'object' })])]
  return Object.entries(value).map(([name, entry]) => object(entry) ? render(name, entry) : group(`${title} · ${name}`, [field([...path, name], name, entry, { valueType: 'object' })]))
}
export function decodedField(id: string): Array<string | number> { const value: unknown = JSON.parse(id); if (!Array.isArray(value) || value.some(k => typeof k !== 'string' && typeof k !== 'number') || value.some(k => ['__proto__', 'constructor', 'prototype'].includes(String(k)))) throw new Error('无效字段路径'); return value }
export function jsonValue(value: string): unknown { return value.trim() === '' ? undefined : JSON.parse(value) }
