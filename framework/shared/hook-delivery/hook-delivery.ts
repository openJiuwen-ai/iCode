// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedHookDecision, type HookDecision } from './contracts/hook-handler.js'

export const hookDeliveryPath = '/api/hooks/deliver'

export interface HookDeliveryRequest {
  registrationId: string
  event: string
  payload?: unknown
  auth?: string
  deadlineMs?: number
  context?: string
}

export const hookDeliveryStatuses = ['delivered', 'rejected', 'timeout'] as const
export type HookDeliveryStatus = typeof hookDeliveryStatuses[number]
export interface HookDeliveryError { type: string; message: string }
export interface HookDeliveryResult { status: HookDeliveryStatus; exitCode?:number; stdout?:string; stderr?:string; decision?: HookDecision; error?: HookDeliveryError }

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const registrationIdPattern = /^[a-z0-9][a-z0-9.-]{1,200}$/
const controlCharacters = /[\u0000-\u001f\u007f]/

export function checkedHookDeliveryRequest(value: unknown): HookDeliveryRequest {
  if (!object(value)) throw new Error('hook delivery body must be an object')
  const fields = ['registrationId', 'event', 'payload', 'auth', 'deadlineMs', 'context']
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('hook delivery body contains unknown fields')
  if (typeof value.registrationId !== 'string' || !registrationIdPattern.test(value.registrationId)) throw new Error('A stable Hook registration id is required')
  if (typeof value.event !== 'string' || !value.event.length || value.event.length > 128 || controlCharacters.test(value.event)) throw new Error('A Hook event name is required')
  if (value.auth !== undefined && (typeof value.auth !== 'string' || value.auth.length > 4096 || value.auth.includes('\0'))) throw new Error('Hook delivery auth must be a bounded string')
  if(value.deadlineMs!==undefined&&(!Number.isSafeInteger(value.deadlineMs)||Number(value.deadlineMs)<=0||Number(value.deadlineMs)>600000))throw new Error('Invalid Hook deadline')
  if (value.context !== undefined && (typeof value.context !== 'string' || !value.context || value.context.length > 4096 || value.context.includes('\0'))) throw new Error('Invalid Hook invocation context')
  return value as unknown as HookDeliveryRequest
}

export function checkedHookDeliveryResult(value: unknown): HookDeliveryResult {
  if (!object(value) || !hookDeliveryStatuses.includes(value.status as HookDeliveryStatus)) throw new Error('hook-management returned an invalid delivery status')
  if (value.error !== undefined) {
    if (!object(value.error) || typeof value.error.type !== 'string' || !value.error.type
      || typeof value.error.message !== 'string' || !value.error.message) throw new Error('hook-management returned an invalid delivery error')
  }
  if(value.exitCode!==undefined&&(!Number.isSafeInteger(value.exitCode)||Number(value.exitCode)<0||Number(value.exitCode)>255))throw new Error('Invalid Hook exit code')
  if (value.decision !== undefined) {
    if(value.status!=='delivered'||value.exitCode!==0)throw new Error('Only a successful synchronous delivery may return a Hook decision')
    checkedHookDecision(value.decision)
  }
  for(const key of ['stdout','stderr'])if(value[key]!==undefined&&(typeof value[key]!=='string'||String(value[key]).length>128*1024))throw new Error('Invalid Hook output')
  return value as unknown as HookDeliveryResult
}

export function hookDeliveryError(result: HookDeliveryResult): string {
  return result.error?.message ?? `Hook delivery ${result.status}`
}

export function hookDeliveryHttp(result: HookDeliveryResult): { status: number; body: { result: HookDeliveryResult } | { error: string } } {
  switch (result.status) {
    case 'delivered':
      return { status: 200, body: { result } }
    case 'rejected':
      return { status: 400, body: { error: hookDeliveryError(result) } }
    case 'timeout':
      return { status: 504, body: { error: hookDeliveryError(result) } }
  }
}
