// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parseDocument, type ScalarTag } from 'yaml'
import { loadChrysYaml } from './chrys-yaml.js'
import { parseConfiguration, patchConfiguration, type NativeFormat } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'

const scalarTags: ScalarTag[] = [
  { tag: 'tag:yaml.org,2002:bool', default: true, identify: value => typeof value === 'boolean', stringify: item => String(item.value), test: /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/, resolve: value => loadChrysYaml(value) },
  { tag: 'tag:yaml.org,2002:int', default: true, identify: value => Number.isInteger(value), stringify: item => String(item.value), test: /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/, resolve: value => loadChrysYaml(value) },
  { tag: 'tag:yaml.org,2002:float', default: true, identify: value => typeof value === 'number' && !Number.isInteger(value), stringify: item => String(item.value), test: /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/, resolve: value => loadChrysYaml(value) },
]
export function chrysYamlDocument(text: string) {
  return parseDocument(text, { version: '1.1', uniqueKeys: false, customTags: tags => [...tags.filter(tag => typeof tag === 'string' || !scalarTags.some(custom => custom.tag === tag.tag)).map(tag => typeof tag !== 'string' && tag.tag === 'tag:yaml.org,2002:omap' ? { ...tag, identify: () => false } : tag), ...scalarTags] })
}
export function parseChrysConfiguration(text: string, format: NativeFormat): Record<string, unknown> {
  if (format !== 'yaml') return parseConfiguration(text, format)
  const value = loadChrysYaml(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('原生配置必须是对象')
  return value as Record<string, unknown>
}
const stable = (value: unknown) => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
export function patchChrysConfiguration(text: string, format: NativeFormat, path: Array<string | number>, value: unknown): string {
  if (format !== 'yaml') return patchConfiguration(text, format, path, value)
  const expected = structuredClone(parseChrysConfiguration(text, format))
  if (path.some(key => ['__proto__', 'prototype', 'constructor'].includes(String(key)))) throw new Error('此字段请在原生文件中编辑')
  let parent: Record<string | number, unknown> = expected
  for (const key of path.slice(0, -1)) { if (!parent[key] || typeof parent[key] !== 'object') parent[key] = {}; parent = parent[key] as Record<string | number, unknown> }
  if (value === undefined) delete parent[path.at(-1)!]; else parent[path.at(-1)!] = value
  const doc = chrysYamlDocument(text)
  if (doc.errors.length) throw new Error('原生配置格式无效')
  if (value === undefined) doc.deleteIn(path); else doc.setIn(path, value)
  const result = doc.toString()
  if (stable(parseChrysConfiguration(result, format)) !== stable(expected)) throw new Error('此 YAML 结构无法无损修改，请在原生文件中编辑；草稿已保留')
  return text.includes('\r\n') ? result.replace(/\r?\n/g, '\r\n') : result
}
