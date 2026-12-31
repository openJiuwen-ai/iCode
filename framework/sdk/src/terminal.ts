// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserCallContext, NativeRequestHeaders, RemoteLease } from '../../shared/plugin-contracts/native-plugin.js'

export {
  browserContext,
  browserContextHeaders,
  terminalRoute,
} from '../../shared/plugin-contracts/native-plugin.js'

export type {
  BrowserCallContext,
  NativeRequestHeaders,
  RemoteLease,
}

export type TerminalTransportMode = 'raw' | 'engineio-websocket'

export interface TerminalIssueResult {
  ticket: string
  expiresAt: number
}

export interface TerminalLeaseHandle {
  target: string
  headers?: Record<string, string>
  canWrite(): boolean
  close?(): void | Promise<void>
}

export interface TerminalServiceContract {
  issue(terminalId: string, browser: BrowserCallContext): Promise<TerminalIssueResult>
  consume(
    terminalId: string,
    ticket: string,
    browser: BrowserCallContext,
    onRevoke: () => void,
  ): Promise<TerminalLeaseHandle>
}

export function isValidTerminalId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function isValidTerminalTicket(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

export function buildTerminalWebSocketPath(
  bundleId: string,
  terminalId: string,
  ticket: string,
  transport: TerminalTransportMode = 'raw',
): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(bundleId)) throw new RangeError(`invalid bundleId: ${bundleId}`)
  if (!isValidTerminalId(terminalId)) throw new RangeError('invalid terminalId')
  if (!isValidTerminalTicket(ticket)) throw new RangeError('invalid terminal ticket')
  const base = `/api/bundles/${bundleId}/terminals/${terminalId}/stream?ticket=${encodeURIComponent(ticket)}`
  return transport === 'engineio-websocket' ? `${base}&EIO=4&transport=websocket` : base
}
