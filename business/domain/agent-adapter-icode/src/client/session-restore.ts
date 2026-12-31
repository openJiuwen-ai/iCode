// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { object, text, type SessionParameters } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

export type SavedSessionConfiguration = { role: string; model: string }
type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>

export async function planSessionRestore(request: Request, saved: SavedSessionConfiguration, parameters: SessionParameters = {}): Promise<SavedSessionConfiguration> {
  const role = parameters.role ?? saved.role
  const [agent, inventory] = await Promise.all([
    request('_profiles/agents/read', { name: role }),
    request('_profiles/models/list', {}),
  ])
  const profile = object(object(agent).profile), models = object(inventory).models
  if (profile.name !== role || !Array.isArray(models)) throw new Error('iCode resume configuration identity could not be verified')
  const ids = new Set(models.map(value => text(object(value).id)))
  const binding = profile.model === undefined ? undefined : object(profile.model).profile_id
  if (binding !== undefined && binding !== null && typeof binding !== 'string') throw new Error('iCode Agent model binding is invalid')
  const model = parameters.model ?? (binding && ids.has(binding) ? binding : saved.model)
  if (!ids.has(model)) throw new Error('原会话的模型已不存在，且没有有效的 Agent 固定绑定；请明确选择模型后恢复。')
  return { role, model }
}

export function assertRestoredSessionRuntime(raw: unknown, sessionId: string, expected: SavedSessionConfiguration) {
  const runtime = object(raw)
  if (runtime.sessionId !== sessionId || runtime.agentProfile !== expected.role || runtime.modelProfileId !== expected.model
    || object(object(runtime.runtimeDetails).model).profile_id !== expected.model) {
    throw new Error('iCode 恢复后的运行时角色或模型与恢复计划不一致，尚未允许续聊。')
  }
}
