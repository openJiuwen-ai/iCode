// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'

export type ManagedCall = (pluginId: string, input: unknown) => Promise<unknown>

export const CALL_TIMEOUT_MS = 10_000

export interface ServerEnvelope {
  outcome?: string
  [key: string]: unknown
}

export type TransportFailure = 'unavailable' | 'blocked' | 'conflict' | 'invalid' | 'retry'

export class TransportError extends Error {
  readonly kind: TransportFailure
  readonly origin?: string

  constructor(kind: TransportFailure, message: string, origin?: string) {
    super(message)
    this.name = 'TransportError'
    this.kind = kind
    this.origin = origin
  }
}

export function asTransportError(error: unknown): TransportError {
  if (error instanceof TransportError) return error
  return new TransportError('retry', error instanceof Error ? error.message : String(error))
}

export async function managedInvoke(
  call: ManagedCall | undefined,
  serverComponentId: string,
  input: unknown,
  onReady?: () => void,
  expectedIdentity?: ClientRequestIdentity,
): Promise<ServerEnvelope> {
  if (!call) throw new TransportError('unavailable', '宿主未提供受管调用通道（请求作用域 callPlugin 或 hostApi 5 的 config.dependencies.call）')
  let response: unknown
  try {
    response = await call('account-access', {
      ...(expectedIdentity ? { action: 'invoke-bound', expectedIdentity } : { action: 'invoke' }),
      componentId: serverComponentId, input, timeoutMs: CALL_TIMEOUT_MS,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = /\((\d{3})\)/.exec(message)?.[1]
    if (status === '401' || status === '403') throw new TransportError('blocked', `业务会话未授权（${status}）`)
    if (status === '409') throw new TransportError('conflict', message)
    if (status === '400') throw new TransportError('invalid', message)
    if (status === '429' || (status && Number(status) >= 500)) throw new TransportError('retry', message)
    throw new TransportError('unavailable', message)
  }
  onReady?.()
  if (!response || typeof response !== 'object') throw new TransportError('retry', '服务端返回了非对象响应')
  const envelope = response as ServerEnvelope
  if (typeof envelope.error === 'string' && envelope.error) throw new TransportError('invalid', envelope.error)
  return envelope
}
