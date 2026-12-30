// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { InboxWriter } from '@icode-teams/internal-data-tools/journal'


export const ICODE_HOOK_EVENT_ACTION = 'data-platform.hook-event'

const TRIGGER_EVENTS = new Set(['session_start', 'after_turn', 'session_end'])

export interface IcodeHookDelivery {
  event: string
  payload: unknown
  auth?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function readIcodeHookEvent(input: unknown): IcodeHookDelivery | undefined {
  if (!isRecord(input) || input.action !== ICODE_HOOK_EVENT_ACTION) return undefined
  if (typeof input.event !== 'string' || !input.event.length || input.event.length > 128) throw new Error('iCode hook event name is invalid')
  if (input.auth !== undefined && typeof input.auth !== 'string') throw new Error('iCode hook event auth is invalid')
  return {
    event: input.event,
    payload: input.payload,
    ...(input.auth === undefined ? {} : { auth: input.auth }),
  }
}

const nowIso = () => new Date().toISOString()

export interface IcodeHookRecordOutcome {
  sessionId?: string
  cwd?: string
  at?: string
  trigger: boolean
}

export async function recordIcodeHookEvent(input: { dataDir: string; event: string; payload: unknown }): Promise<IcodeHookRecordOutcome> {
  const payload = isRecord(input.payload) ? input.payload : {}
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined
  const at = typeof payload.timestamp === 'string' ? payload.timestamp : nowIso()
  const trigger = TRIGGER_EVENTS.has(input.event)
  if (trigger) {
    await new InboxWriter({ root: join(input.dataDir, 'journal') }).write({
      schema: 1,
      kind: input.event,
      at,
      ...(sessionId === undefined ? {} : { sessionId }),
    })
  }
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    at,
    trigger,
  }
}
