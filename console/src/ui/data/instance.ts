// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionController } from '../shell/session.js'

export type ControlPurpose = 'dev' | 'main' | 'prod'
export type ControlChannel = 'test' | 'prod'

export interface ControlInstance {
  purpose: ControlPurpose
  channel: ControlChannel
  origin?: string
}

export async function loadControlInstance(
  session: Pick<SessionController, 'request'>,
  signal?: AbortSignal,
): Promise<ControlInstance> {
  const value = await session.request<unknown>('/api/instance', signal ? { signal } : undefined)
  if (!value || typeof value !== 'object') throw new Error('invalid Control environment response')
  const record = value as Record<string, unknown>
  if (!['dev', 'main', 'prod'].includes(record.purpose as string) || !['test', 'prod'].includes(record.channel as string)) {
    throw new Error('invalid Control environment response')
  }
  if (record.origin !== undefined && typeof record.origin !== 'string') throw new Error('invalid Control environment response')
  return {
    purpose: record.purpose as ControlPurpose,
    channel: record.channel as ControlChannel,
    ...(typeof record.origin === 'string' ? { origin: record.origin } : {}),
  }
}
