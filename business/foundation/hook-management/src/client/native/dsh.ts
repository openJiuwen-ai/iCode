// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import type { HookViewEntry, NativeHookCapabilities, NativeHookRequest } from '../../contract.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'

const HOOKS_CLAUDE_CODE_PLUGIN = '@deepseek-ai/dsh-hooks-claude-code'
const HOOKS_CODEX_PLUGIN = '@deepseek-ai/dsh-hooks-codex'
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const jsTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (value: string) => value,
}

export const dshHookCapabilities: NativeHookCapabilities = {
  tool: 'dsh',
  scope: 'user',
  events: [],
  operations: { list: true, register: false, update: false, setEnabled: false, remove: false },
  payload: 'DeepSeek Harness 补丁中的 Hook 桥接插件声明（@deepseek-ai/dsh-hooks-claude-code / @deepseek-ai/dsh-hooks-codex）及关联 hooks.json；只读静态扫描，不执行脚本。',
  reason: 'DeepSeek Harness Hook 桥接由外部扩展与用户补丁管理，当前仅提供只读诊断列表，暂不开放自动注册或修改。',
}

interface PatchRow {
  id?: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
}

function parsePatchRows(content: string): PatchRow[] {
  if (!content.trim()) return []
  const doc = parseDocument(content, { customTags: [jsTag] })
  if (doc.errors.length) throw new Error(doc.errors[0]!.message)
  const raw: unknown = doc.toJS()
  if (!Array.isArray(raw)) return []
  const rows: PatchRow[] = []
  for (const item of raw) {
    if (!record(item)) continue
    if (Array.isArray(item.insert)) {
      for (const child of item.insert) {
        if (!record(child)) continue
        rows.push({
          ...(typeof child.id === 'string' ? { id: child.id } : {}),
          ...(typeof child.name === 'string' ? { name: child.name } : {}),
          ...(child.disabled !== undefined ? { disabled: child.disabled } : {}),
          ...(record(child.config) ? { config: child.config } : {}),
        })
      }
      continue
    }
    rows.push({
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(item.disabled !== undefined ? { disabled: item.disabled } : {}),
      ...(record(item.config) ? { config: item.config } : {}),
    })
  }
  return rows
}

async function listInitializedProfiles(configRoot: string): Promise<string[]> {
  const profilesDir = join(configRoot, 'profiles')
  let entries
  try {
    entries = await readdir(profilesDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const names: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    names.push(entry.name)
  }
  return names.sort()
}

async function scanPatchFile(
  patchPath: string,
  baseDir: string,
  layerLabel: string,
  entries: HookViewEntry[],
  diagnostics: string[],
): Promise<void> {
  const content = await readBoundedFile(patchPath)
  if (content === undefined) return
  let rows: PatchRow[]
  try {
    rows = parsePatchRows(content)
  } catch (error) {
    diagnostics.push(`${patchPath}: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  for (const row of rows) {
    if (row.name !== HOOKS_CLAUDE_CODE_PLUGIN && row.name !== HOOKS_CODEX_PLUGIN) continue
    const bridgeKind = row.name === HOOKS_CLAUDE_CODE_PLUGIN ? 'claude-code' : 'codex'
    const state = row.disabled === true ? '配置停用' : '配置启用'
    entries.push({
      id: `${patchPath}:bridge:${row.id ?? row.name}`,
      name: `${bridgeKind} Hook 桥接 (${layerLabel})`,
      event: `${bridgeKind}.bridge`,
      action: row.name,
      source: patchPath,
      state,
      readOnly: true,
      details: { plugin: row.name, layer: layerLabel, ...(row.config ? { config: row.config } : {}) },
    })
    const configuredPaths: string[] = []
    if (row.config) {
      for (const fieldName of ['configPath', 'hooksPath', 'path']) {
        const value = row.config[fieldName]
        if (typeof value === 'string' && value.trim()) configuredPaths.push(value.trim())
      }
    }
    if (!configuredPaths.length) configuredPaths.push(join(baseDir, 'hooks.json'))
    for (const candidate of configuredPaths) {
      const targetPath = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate)
      let rawHooks: string | undefined
      try {
        rawHooks = await readBoundedFile(targetPath)
      } catch (error) {
        diagnostics.push(`${targetPath}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (rawHooks === undefined) continue
      try {
        const parsed: unknown = JSON.parse(rawHooks)
        if (record(parsed) && record(parsed.hooks)) {
          for (const [eventName, items] of Object.entries(parsed.hooks)) {
            const count = Array.isArray(items) ? items.length : 1
            entries.push({
              id: `${targetPath}:${eventName}`,
              name: `${eventName} (${bridgeKind})`,
              event: eventName,
              action: `${count} 条规则`,
              source: targetPath,
              state,
              readOnly: true,
              details: { bridge: bridgeKind, count },
            })
          }
        } else if (record(parsed) && Array.isArray(parsed.hooks)) {
          for (let i = 0; i < parsed.hooks.length; i++) {
            const item = parsed.hooks[i]
            if (!record(item)) continue
            const eventName = typeof item.eventName === 'string' ? item.eventName : typeof item.event === 'string' ? item.event : 'hook'
            entries.push({
              id: `${targetPath}:${i}:${eventName}`,
              name: `${eventName} (${bridgeKind})`,
              event: eventName,
              action: typeof item.command === 'string' ? item.command : String(item.handlerType ?? 'command'),
              source: targetPath,
              state: item.enabled === false ? '配置停用' : state,
              readOnly: true,
              details: { bridge: bridgeKind },
            })
          }
        }
      } catch (error) {
        diagnostics.push(`${targetPath}: JSON 解析失败（${error instanceof Error ? error.message : String(error)}）`)
      }
    }
  }
}

export async function dshNativeHooks(request: NativeHookRequest) {
  const target = request.target
  if (target.tool !== 'dsh') throw new Error('DeepSeek Harness Hooks require the DeepSeek Harness installation binding')
  const capabilities = dshHookCapabilities
  if (request.action === 'hooks.capabilities') return { capabilities }
  if (request.action !== 'hooks.list') throw new Error(capabilities.reason)
  await checkedDirectory(target.configRoot)
  const entries: HookViewEntry[] = []
  const diagnostics: string[] = []
  await scanPatchFile(join(target.configRoot, 'cordis.patch.yml'), target.configRoot, 'Home 全局', entries, diagnostics)
  const profiles = await listInitializedProfiles(target.configRoot)
  for (const profile of profiles) {
    const profileDir = join(target.configRoot, 'profiles', profile)
    await scanPatchFile(join(profileDir, 'cordis.patch.yml'), profileDir, `Profile:${profile}`, entries, diagnostics)
  }
  return { capabilities, native: entries, diagnostics, registrations: [] }
}
