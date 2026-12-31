// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const clientEventsPath = '/api/client-events'
export type ClientEventHealth = 'connecting' | 'ready' | 'unavailable' | 'closed'
export interface SharedClientEvent {
  type: 'resync' | 'platform' | 'bundles' | 'extensions' | 'status'
  core: ClientEventHealth
  daemon: ClientEventHealth
}
export interface ClientEventFrame { protocol: 1; epoch: string; sequence: number; event: SharedClientEvent }
const health = (value: unknown) => typeof value === 'string' && ['connecting', 'ready', 'unavailable', 'closed'].includes(value)
export function clientEventFrame(value: unknown): ClientEventFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('客户端事件格式无效')
  const frame = value as Record<string, unknown>, event = frame.event as Record<string, unknown> | undefined
  if (frame.protocol !== 1 || typeof frame.epoch !== 'string' || !frame.epoch || frame.epoch.length > 128 || !Number.isSafeInteger(frame.sequence) || Number(frame.sequence) < 0
    || !event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || !['resync', 'platform', 'bundles', 'extensions', 'status'].includes(event.type)
    || !health(event.core) || !health(event.daemon)) throw new Error('客户端事件格式无效')
  return value as ClientEventFrame
}
