// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NativeHookCapabilities, NativeHookRequest } from '../../contract.js'

const MAX_BYTES = 2 * 1024 * 1024

export const claudeCodeHookCapabilities: NativeHookCapabilities = {
  tool: 'claude-code',
  scope: 'user',
  operations: { list: true, register: false, update: false, setEnabled: false, remove: false },
  events: ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'StopFailure'],
  payload: 'Claude Code settings.json 中的 hooks 声明；本期只读扫描，不自动写入。',
  reason: 'Claude Code Hook 托管写入尚未在本期开放；仅提供 settings.json 只读查看。',
}

export async function claudeCodeNativeHooks(request: NativeHookRequest) {
  const { target } = request
  if (target.tool !== 'claude-code') throw new Error('Claude Code Hooks require the Claude Code installation binding')
  if (request.action === 'hooks.capabilities') return claudeCodeHookCapabilities
  if (request.action !== 'hooks.list') throw new Error(claudeCodeHookCapabilities.reason)
  const settingsFile = join(target.configRoot, 'settings.json')
  const diagnostics: string[] = []
  let raw: string
  try {
    const info = await lstat(settingsFile)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('settings.json 必须是普通文件')
    if (info.size > MAX_BYTES) throw new Error('settings.json 超过读取大小上限')
    raw = await readFile(settingsFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { capabilities: claudeCodeHookCapabilities, native: [], diagnostics }
    throw error
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const hooks = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.hooks : undefined
  const native: Array<{ id: string; event: string; matcher?: string; command?: string }> = []
  if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
    for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue
      entries.forEach((entry, index) => {
        const rec = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : {}
        const matcher = typeof rec.matcher === 'string' ? rec.matcher : undefined
        const inner = Array.isArray(rec.hooks) ? rec.hooks : [rec]
        inner.forEach((item, subIndex) => {
          const obj = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
          const command = typeof obj.command === 'string' ? obj.command : typeof obj.url === 'string' ? obj.url : undefined
          const id = `claude-code:${event}:${index}:${subIndex}:${createHash('sha256').update(JSON.stringify([event, matcher ?? '', command ?? ''])).digest('hex').slice(0, 12)}`
          native.push({ id, event, ...(matcher ? { matcher } : {}), ...(command ? { command } : {}) })
        })
      })
    }
  }
  return { capabilities: claudeCodeHookCapabilities, native, diagnostics }
}
