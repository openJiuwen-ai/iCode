// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export function sessionSourceKey(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function sessionsRootStorageKey(tool: string, sessionsRoot: string): string {
  return sessionSourceKey(tool, resolve(sessionsRoot))
}

export function agentSessionKey(storageKey: string, sessionId: string, generation: number, hash: string): string {
  return `session:${storageKey}:${sessionId}:${generation}:${hash}`
}
