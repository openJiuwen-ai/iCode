// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { fail } from './ingest.js'
import type { SqlLogger } from '@icode-teams/internal-data-tools/sql'

const MAX_SESSION_LOOKUP_BATCH = 500
const MAX_IDENTITY_LOOKUP_BATCH = 64

export interface PeerSessionMetadata {
  sessionId: string
  userId: string
  title?: string
  repositoryIdentities: string[]
}

export interface PeerSessionLookupResult {
  available: boolean
  items: PeerSessionMetadata[]
  matchedIdentities: string[]
}

export function isPeerUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { status?: unknown; code?: unknown; message?: unknown }
  if (record.status === 503 || record.status === 404) return true
  if (record.code === 'dependency-unavailable' || record.code === 'plugin-unavailable') return true
  const message = typeof record.message === 'string' ? record.message : error instanceof Error ? error.message : ''
  return /is not loaded|not installed|not registered|unknown component|dependency-unavailable|service deployment is switching|not available/i.test(message)
}

function parseMetadataResponse(value: unknown): { items: PeerSessionMetadata[]; matchedIdentities: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { items: [], matchedIdentities: [] }
  }
  const record = value as Record<string, unknown>
  const rawItems = Array.isArray(record.items) ? record.items : []
  const items: PeerSessionMetadata[] = []
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (typeof item.sessionId !== 'string' || !item.sessionId || typeof item.userId !== 'string' || !item.userId) continue
    items.push({
      sessionId: item.sessionId,
      userId: item.userId,
      ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
      repositoryIdentities: Array.isArray(item.repositoryIdentities)
        ? item.repositoryIdentities.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [],
    })
  }
  const matchedIdentities = Array.isArray(record.matchedIdentities)
    ? record.matchedIdentities.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  return { items, matchedIdentities }
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size))
  }
  return result
}

interface SessionQuery {
  sessionIds?: string[]
  repositoryIdentities?: string[]
  userId?: string
}

export function createPeerSessionLookup(hasPeerPlugin: ((componentId: string) => boolean) | undefined, logger: SqlLogger) {
  async function lookup(callPlugin: CallBusinessPlugin | undefined, input: SessionQuery) {
    if (!callPlugin || hasPeerPlugin?.('data-platform-server') === false) return undefined
    const sessionBatches = chunks([...new Set(input.sessionIds)].filter(Boolean), MAX_SESSION_LOOKUP_BATCH)
    const identityBatches = chunks([...new Set(input.repositoryIdentities)].filter(Boolean), MAX_IDENTITY_LOOKUP_BATCH)
    if (sessionBatches.length <= 1 && identityBatches.length <= 1) {
      if (!sessionBatches.length && !identityBatches.length) return { items: [], matchedIdentities: [] }
      const response = await callPlugin('data-platform-server', {
        action: 'sessions.metadata.lookup',
        ...(sessionBatches[0] ? { sessionIds: sessionBatches[0] } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(identityBatches[0] ? { repositoryIdentities: identityBatches[0] } : {}),
      })
      return parseMetadataResponse(response)
    }
    const items: PeerSessionMetadata[] = []
    const matched = new Set<string>()
    for (const batch of sessionBatches) {
      const parsed = parseMetadataResponse(await callPlugin('data-platform-server', {
        action: 'sessions.metadata.lookup',
        sessionIds: batch,
        ...(input.userId ? { userId: input.userId } : {}),
      }))
      items.push(...parsed.items)
    }
    for (const batch of identityBatches) {
      const parsed = parseMetadataResponse(await callPlugin('data-platform-server', {
        action: 'sessions.metadata.lookup',
        ...(input.userId ? { userId: input.userId } : {}),
        repositoryIdentities: batch,
      }))
      for (const identity of parsed.matchedIdentities) matched.add(identity)
    }
    return { items, matchedIdentities: [...matched] }
  }

  async function optional(callPlugin: CallBusinessPlugin | undefined, input: SessionQuery): Promise<PeerSessionLookupResult> {
    try {
      const result = await lookup(callPlugin, input)
      if (result) return { available: true, ...result }
    } catch (error) {
      if (!isPeerUnavailableError(error)) throw error
      logger.warn('code-attribution.peer.data-platform-unavailable', {
        reason: error instanceof Error ? error.message : String(error),
      })
    }
    return { available: false, items: [], matchedIdentities: [] }
  }

  async function requireSessions(callPlugin: CallBusinessPlugin | undefined, sessionIds: string[]): Promise<Map<string, PeerSessionMetadata>> {
    try {
      const result = await lookup(callPlugin, { sessionIds })
      if (result) return new Map(result.items.map(item => [item.sessionId, item]))
    } catch (error) {
      if (!isPeerUnavailableError(error)) throw error
    }
    return fail(503, 'data-platform-server 不可用，无法校验本地会话归属')
  }

  return { optional, requireSessions }
}
