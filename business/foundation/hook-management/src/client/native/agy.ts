// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NativeHookCapabilities, NativeHookRequest } from '../../contract.js'

const MAX_BYTES = 2 * 1024 * 1024

export const agyHookCapabilities: NativeHookCapabilities = {
  tool: 'agy',
  scope: 'user',
  operations: { list: true, register: false, update: false, setEnabled: false, remove: false },
  events: ['BeforeAgent', 'AfterAgent', 'BeforeTool', 'AfterTool', 'SessionStart', 'SessionEnd'],
  payload: 'Antigravity CLI hooks.json 与 settings.json 中的 hooks 声明；只读静态扫描，不支持托管写入。',
  reason: 'Antigravity CLI (agy) Hook 仅提供只读查看，不支持托管写入。',
}

async function readOptionalJsonFile(path: string, label: string): Promise<Record<string, unknown> | undefined> {
  let raw: string
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} 必须是普通文件`)
    if (info.size > MAX_BYTES) throw new Error(`${label} 超过读取大小上限`)
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 顶层必须是 JSON 对象`)
  }
  return parsed as Record<string, unknown>
}

function collectHooks(
  container: unknown,
  native: Array<{ id: string; event: string; command?: string }>,
): void {
  if (Array.isArray(container)) {
    container.forEach((item, index) => {
      const obj = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
      const event = typeof obj.event === 'string' ? obj.event : typeof obj.name === 'string' ? obj.name : 'hook'
      const command = typeof obj.command === 'string' ? obj.command : undefined
      const id = `agy:${event}:${index}:${createHash('sha256').update(JSON.stringify([event, command ?? ''])).digest('hex').slice(0, 12)}`
      native.push({ id, event, ...(command ? { command } : {}) })
    })
  } else if (container && typeof container === 'object') {
    for (const [event, entries] of Object.entries(container as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue
      entries.forEach((item, index) => {
        const obj = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
        const command = typeof obj.command === 'string' ? obj.command : undefined
        const id = `agy:${event}:${index}:${createHash('sha256').update(JSON.stringify([event, command ?? ''])).digest('hex').slice(0, 12)}`
        native.push({ id, event, ...(command ? { command } : {}) })
      })
    }
  }
}

export async function agyNativeHooks(request: NativeHookRequest) {
  const { target } = request
  if (target.tool !== 'agy') throw new Error('Antigravity CLI Hooks require the Antigravity CLI installation binding')
  if (request.action === 'hooks.capabilities') return agyHookCapabilities
  if (request.action !== 'hooks.list') throw new Error(agyHookCapabilities.reason)
  const diagnostics: string[] = []
  const native: Array<{ id: string; event: string; command?: string }> = []

  const hooksJson = await readOptionalJsonFile(join(target.configRoot, 'hooks.json'), 'hooks.json')
  if (hooksJson) {
    collectHooks(hooksJson.hooks ?? hooksJson, native)
  }
  const settingsJson = await readOptionalJsonFile(join(target.configRoot, 'settings.json'), 'settings.json')
  if (settingsJson && settingsJson.hooks !== undefined) {
    collectHooks(settingsJson.hooks, native)
  }
  return { capabilities: agyHookCapabilities, native, diagnostics }
}
