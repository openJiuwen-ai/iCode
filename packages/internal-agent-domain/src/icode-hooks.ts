// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isMap, isSeq } from 'yaml'
import { chrysYamlDocument } from './chrys-configuration-fields.js'
import { loadChrysYaml } from './chrys-yaml.js'
import { applyEdits, modify } from 'jsonc-parser'

import { chrysHookEvents } from './chrys-hook-events.js'
export const icodeHookEvents = chrysHookEvents
export type HookRecord = Record<string, unknown> & { id: string; event: string; run: Record<string, unknown>; enabled?: boolean }
export const managedHookOwner = (id: string): string | undefined => /^teams\.([a-z0-9][a-z0-9-]*)\.[a-z0-9][a-z0-9-]*$/.exec(id)?.[1]
export function assertUnchangedManagedIcodeHooks(before: string, after: string, format: 'yaml' | 'json'): void {
  const managed = (text: string) => (text.trim() ? parseIcodeHooks(text, format).hooks : []).filter(hook => managedHookOwner(hook.id)).sort((a,b) => a.id.localeCompare(b.id))
  const canonical = (value: unknown): string => JSON.stringify(value, (_key,item) => record(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])) : item)
  if (canonical(managed(before)) !== canonical(managed(after))) throw new Error('业务托管 Hook 只能由所属业务功能管理；请保留托管条目，或使用业务的配置恢复功能')
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export function parseIcodeHooks(content: string, format: 'yaml' | 'json'): { hooks: HookRecord[]; settings?: Record<string, unknown>; metadata: Record<string, unknown> } {
  const data: unknown = format === 'yaml' ? loadChrysYaml(content) : JSON.parse(content)
  if (!record(data) || data.version !== undefined && data.version !== 1 || data.hooks !== undefined && !Array.isArray(data.hooks) || data.settings !== undefined && !record(data.settings)) throw new Error('Hook 文件需要 version: 1、settings 对象与 hooks 数组')
  const hooks = (data.hooks ?? []) as unknown[], ids = new Set<string>()
  for (const hook of hooks) {
    if (!record(hook) || typeof hook.id !== 'string' || !hook.id.trim() || ids.has(hook.id) || typeof hook.event !== 'string' || !icodeHookEvents.includes(hook.event) || !record(hook.run)) throw new Error('每条 Hook 需要唯一 id、受支持的 event 和 run 对象')
    ids.add(hook.id)
    if (!['script', 'command', 'shell'].includes(String(hook.run.type))) throw new Error(`${hook.id} 的执行类型无效`)
    if (hook.run.type === 'command' && (!Array.isArray(hook.run.argv) || !hook.run.argv.length || hook.run.argv.some(item => typeof item !== 'string')) || hook.run.type === 'script' && (typeof hook.run.path !== 'string' || !hook.run.path.trim()) || hook.run.type === 'shell' && (typeof hook.run.shell !== 'string' || !hook.run.shell.trim())) throw new Error(`${hook.id} 的执行动作不完整`)
    if (hook.enabled !== undefined && typeof hook.enabled !== 'boolean') throw new Error(`${hook.id} 的 enabled 必须是布尔值`)
    if (hook.match !== undefined && !record(hook.match)) throw new Error(`${hook.id} 的 match 必须是对象`)
    if (hook.execution !== undefined && (!record(hook.execution) || hook.execution.mode !== undefined && !['blocking', 'async', 'fire_and_forget'].includes(String(hook.execution.mode)) || hook.execution.detach === true && hook.execution.mode !== undefined && hook.execution.mode !== 'fire_and_forget')) throw new Error(`${hook.id} 的 execution 配置无效`)
  }
  const metadata = Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'hooks'))
  return { hooks: hooks as HookRecord[], metadata, ...(record(data.settings) ? { settings: data.settings } : {}) }
}

export function patchIcodeHook(content: string, format: 'yaml' | 'json', id: string | null, next: HookRecord | null): string {
  const before = parseIcodeHooks(content, format), index = id === null ? before.hooks.length : before.hooks.findIndex(item => item.id === id)
  if (index < 0) throw new Error('Hook 已变化，请重新读取')
  if (id === null && !next) throw new Error('新增 Hook 需要配置内容')
  if (next && before.hooks.some((hook, item) => item !== index && hook.id === next.id)) throw new Error('Hook id 已存在')
  let result: string
  if (format === 'json') {
    result = applyEdits(content, modify(content, ['hooks', index], next ?? undefined, { formattingOptions: { insertSpaces: true, tabSize: 2 }, ...(id === null ? { isArrayInsertion: true } : {}) }))
  } else {
    const doc = chrysYamlDocument(content)
    if (doc.errors.length) throw new Error('Hook YAML 格式无效')
    if (!doc.has('hooks')) doc.set('hooks', [])
    const sequence = doc.get('hooks')
    if (!isSeq(sequence)) throw new Error('hooks 必须是数组')
    if (!next) sequence.delete(index)
    else if (id === null) sequence.add(next)
    else {
      const original = sequence.items[index]
      if (!isMap(original)) throw new Error('Hook 条目必须是对象')
      const sync = (path: Array<string | number>, old: unknown, value: unknown) => {
        if (record(old) && record(value)) {
          for (const key of Object.keys(old)) if (!Object.hasOwn(value, key)) doc.deleteIn([...path, key])
          for (const [key, item] of Object.entries(value)) sync([...path, key], old[key], item)
        } else if (Array.isArray(old) && Array.isArray(value)) {
          for (let item = old.length - 1; item >= value.length; item--) doc.deleteIn([...path, item])
          for (let item = 0; item < value.length; item++) sync([...path, item], old[item], value[item])
        } else if (JSON.stringify(old) !== JSON.stringify(value)) doc.setIn(path, value)
      }
      sync(['hooks', index], before.hooks[index], next)
    }
    result = doc.toString()
  }
  const after = parseIcodeHooks(result, format)
  const expected = [...before.hooks]
  if (next) { if (id === null) expected.push(next); else expected[index] = next } else expected.splice(index, 1)
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => record(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  if (canonical(after.hooks) !== canonical(expected) || canonical(after.metadata) !== canonical(before.metadata)) throw new Error('逐条修改影响了其他内容，草稿未应用；请使用原生文件编辑')
  return result
}

export const hookAction = (hook: HookRecord) => hook.run.type === 'command' ? (hook.run.argv as string[]).join(' ') : String(hook.run[hook.run.type === 'script' ? 'path' : 'shell'])
