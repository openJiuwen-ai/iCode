// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerResponse } from 'node:http'

export function writeEventStream(response: ServerResponse, event: string): void {
  if (response.destroyed || response.writableEnded) return
  if (response.writableLength + Buffer.byteLength(event) > 65_536) { response.destroy(); return }
  response.write(event)
}

export function eventHeartbeatInterval(): number {
  const configured = process.env.ICODE_CLIENT_EVENT_HEARTBEAT_MS
  const value = configured === undefined ? 15_000 : Number(configured)
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('ICODE_CLIENT_EVENT_HEARTBEAT_MS must be a positive timer interval')
  return value
}

export function keepEventStreamAlive(response: ServerResponse, intervalMs: number): void {
  const timer = setInterval(() => {
    if (response.destroyed || response.writableEnded) { clearInterval(timer); return }
    writeEventStream(response, ': heartbeat\n\n')
  }, intervalMs)
  timer.unref()
  response.once('close', () => clearInterval(timer))
  response.once('finish', () => clearInterval(timer))
}
