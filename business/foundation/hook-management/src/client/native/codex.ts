// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import type { NativeHookRequest, NativeHookCapabilities, HookViewEntry } from '../../contract.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

const codexEvents = ['PreToolUse','PermissionRequest','PostToolUse','PreCompact','PostCompact','SessionStart','SessionEnd','UserPromptSubmit','SubagentStart','SubagentStop','Stop','Interrupt']
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function codexHookCapabilities(version: string): NativeHookCapabilities {
  const supported = semverAtLeast(version, '0.155.1')
  return {tool:'codex',scope:'user',events:supported?codexEvents:[],operations:{list:supported,register:false,update:false,setEnabled:false,remove:false},payload:'Codex 原生 Hook 事件；配置启用和 trust 状态分别展示。',reason:supported?'当前仅验证 hooks/list；hooks.json 无稳定条目 ID，原生 TOML state 与信任写入尚未验证，暂不开放注册或修改。':'当前 CLI 版本未验证原生 hooks/list 能力。'}
}
async function readCodexHooks(configRoot: string): Promise<HookViewEntry[]> {
  const path = join(configRoot, 'hooks.json')
  const content = await readBoundedFile(path)
  if (content === undefined) return []
  const data: unknown = JSON.parse(content)
  const list = Array.isArray(data) ? data : record(data) && Array.isArray(data.hooks) ? data.hooks : undefined
  if (!list) throw new Error('Codex hooks.json 必须包含 hooks 数组')
  return list.map((raw, index) => {
    if (!record(raw)) throw new Error('Codex Hook 条目无效')
    const event = typeof raw.eventName === 'string' ? raw.eventName : typeof raw.event === 'string' ? raw.event : undefined
    if (!event) throw new Error('Codex Hook 条目缺少事件名')
    const type = typeof raw.handlerType === 'string' ? raw.handlerType : 'command'
    const action = type === 'command' ? String(raw.command ?? '') : type
    return {id: typeof raw.key === 'string' ? raw.key : `${path}:${index}`, name: event, event, action, source: path, state: raw.enabled === false ? '配置停用' : '配置启用',
      trust: typeof raw.trustStatus === 'string' ? raw.trustStatus : typeof raw.trust === 'string' ? raw.trust : 'unknown',
      ...(typeof raw.matcher === 'string' ? {matcher:raw.matcher} : {}), details: {managed: raw.isManaged === true}}
  })
}
export async function codexNativeHooks(request: NativeHookRequest) {
  const target = request.target
  if (target.tool !== 'codex') throw new Error('Codex Hooks require the Codex installation binding')
  const capabilities = codexHookCapabilities(target.version)
  if (request.action === 'hooks.capabilities') return {capabilities}
  if (request.action !== 'hooks.list' || !capabilities.operations.list) throw new Error(capabilities.reason)
  await checkedDirectory(target.configRoot)
  return {capabilities, native: await readCodexHooks(target.configRoot), diagnostics: [], registrations: []}
}
