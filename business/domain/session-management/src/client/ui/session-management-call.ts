// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { contextIdentity, ownerCall } from '@icode-teams/plugin-sdk/ui/workspace'

export async function invokeUiTask<T>(
  send: (request: Record<string, unknown>) => Promise<unknown>,
  command: object,
  signal: AbortSignal,
  accepted?: () => void,
): Promise<T> {
  const receipt = await send({ action: 'ui.submit', command })
  if (!receipt || typeof receipt !== 'object' || !('state' in receipt) || receipt.state !== 'accepted'
    || !('id' in receipt) || typeof receipt.id !== 'string') throw new Error('插件未返回受理回执')
  accepted?.()
  while (!signal.aborted) {
    const reply = await send({ action: 'ui.result', id: receipt.id })
    if (!reply || typeof reply !== 'object' || !('state' in reply)) throw new Error('任务状态响应无效')
    if (reply.state === 'completed' && 'result' in reply) return reply.result as T
    if (reply.state !== 'running') throw new Error('任务状态无效')
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw signal.reason
}

export function projectDataCall(context: UiMountContext, command: Record<string, unknown>, signal: AbortSignal) {
  const expectedIdentity = contextIdentity(context)
  return invokeUiTask(request => ownerCall(context, 'session-management', request, signal), { ...command, expectedIdentity }, signal)
}

export const sessionCall = projectDataCall

export function dataPlatformCall(context: UiMountContext, command: Record<string, unknown>, signal: AbortSignal) {
  const expectedIdentity = contextIdentity(context)
  return invokeUiTask(request => ownerCall(context, 'data-platform', request, signal), { ...command, expectedIdentity }, signal)
}

export type PersonalRecordsAction =
  | 'products.list'
  | 'items.query'
  | 'stats.query'
  | 'items.get'
  | 'session.tree'
  | 'objects.get'
  | 'sync.run'
  | 'options.list'

export function personalRecordsCall<T = unknown>(
  context: UiMountContext,
  action: PersonalRecordsAction,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<T> {
  return ownerCall(
    context,
    'session-management',
    { ...payload, action: `personal-records.${action}` },
    signal,
  ) as Promise<T>
}
