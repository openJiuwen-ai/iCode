// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  CONTROL_SECURITY_AUDIT_CATEGORIES,
  type ControlSecurityAuditCategory,
  type ControlSecurityAuditInput,
  type ControlSecurityAuditQueryFilter,
  type ControlSecurityAuditQueryResult,
  type ControlSecurityAuditRecord,
} from '../../contracts/audit.js'
import type { AdminActor } from '../../contracts/identity.js'

const DEFAULT_MAX_SEGMENT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_SEGMENTS = 16
const SEGMENT_FILE_PATTERN = /^segment-(\d{6,})\.jsonl$/
const VALID_CATEGORIES = new Set<string>(CONTROL_SECURITY_AUDIT_CATEGORIES)
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface SecurityAuditLogOptions {
  maxSegmentBytes?: number
  maxSegments?: number
}

export function auditActor(
  actor: Pick<AdminActor, 'userId' | 'type' | 'credentialId' | 'credentialName'>,
): ControlSecurityAuditInput['actor'] {
  return {
    userId: actor.userId,
    type: actor.type,
    ...(actor.credentialId ? { credentialId: actor.credentialId } : {}),
    ...(actor.credentialName ? { credentialName: actor.credentialName } : {}),
  }
}

function segmentFileName(index: number): string {
  return `segment-${String(index).padStart(6, '0')}.jsonl`
}

function parseSegmentIndex(name: string): number | undefined {
  const match = SEGMENT_FILE_PATTERN.exec(name)
  if (!match) return undefined
  const index = Number(match[1])
  return Number.isSafeInteger(index) && index >= 1 ? index : undefined
}

function parseAuditRecord(line: string, filePath: string): ControlSecurityAuditRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error) {
    throw new Error(`security audit log contains malformed JSON in ${filePath}`, { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`security audit log contains invalid record object in ${filePath}`)
  }
  const record = parsed as Partial<ControlSecurityAuditRecord>
  if (
    typeof record.seq !== 'number'
    || !Number.isSafeInteger(record.seq)
    || record.seq < 1
    || typeof record.at !== 'string'
    || !Number.isFinite(Date.parse(record.at))
    || typeof record.category !== 'string'
    || !VALID_CATEGORIES.has(record.category)
    || typeof record.action !== 'string'
    || typeof record.method !== 'string'
    || typeof record.path !== 'string'
    || (record.outcome !== 'allowed' && record.outcome !== 'denied')
    || !record.actor
    || typeof record.actor !== 'object'
    || typeof record.actor.userId !== 'string'
    || (record.actor.type !== 'session' && record.actor.type !== 'automation-token')
  ) {
    throw new Error(`security audit log contains invalid record schema in ${filePath}`)
  }
  return record as ControlSecurityAuditRecord
}

function parseSegmentRecords(raw: string, filePath: string): ControlSecurityAuditRecord[] {
  const records: ControlSecurityAuditRecord[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    records.push(parseAuditRecord(trimmed, filePath))
  }
  return records
}

async function listSegmentFiles(directory: string): Promise<Array<{ index: number; name: string; path: string }>> {
  let entries: string[]
  try {
    entries = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const segments: Array<{ index: number; name: string; path: string }> = []
  for (const name of entries) {
    const index = parseSegmentIndex(name)
    if (index !== undefined) {
      segments.push({ index, name, path: join(directory, name) })
    }
  }
  segments.sort((left, right) => left.index - right.index)
  return segments
}

export interface ControlSecurityAuditLog {
  readonly directory: string
  append(input: ControlSecurityAuditInput): Promise<ControlSecurityAuditRecord>
  query(filter?: ControlSecurityAuditQueryFilter): Promise<ControlSecurityAuditQueryResult>
  close(): Promise<void>
}

export async function createControlSecurityAuditLog(
  directory: string,
  now: () => number = () => Date.now(),
  options: SecurityAuditLogOptions = {},
): Promise<ControlSecurityAuditLog> {
  const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES
  const maxSegments = options.maxSegments ?? DEFAULT_MAX_SEGMENTS
  if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 128) {
    throw new Error('invalid security audit maxSegmentBytes')
  }
  if (!Number.isSafeInteger(maxSegments) || maxSegments < 1) {
    throw new Error('invalid security audit maxSegments')
  }

  let seq = 0
  let segmentIndex = 1
  let currentSegmentBytes = 0
  let queue: Promise<unknown> = Promise.resolve()

  const existingSegments = await listSegmentFiles(directory)
  const latestSegment = existingSegments.at(-1)
  if (latestSegment) {
    const raw = await readFile(latestSegment.path, 'utf8')
    const records = parseSegmentRecords(raw, latestSegment.path)
    const lastRecord = records.at(-1)
    if (lastRecord) {
      seq = lastRecord.seq
    }
    segmentIndex = latestSegment.index
    currentSegmentBytes = (await stat(latestSegment.path)).size
  }

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  return {
    directory,
    append(input: ControlSecurityAuditInput): Promise<ControlSecurityAuditRecord> {
      return enqueue(async () => {
        const nextSeq = seq + 1
        const record: ControlSecurityAuditRecord = {
          seq: nextSeq,
          at: new Date(now()).toISOString(),
          ...input,
        }
        const line = `${JSON.stringify(record)}\n`
        const lineBytes = Buffer.byteLength(line, 'utf8')

        if (currentSegmentBytes > 0 && currentSegmentBytes + lineBytes > maxSegmentBytes) {
          segmentIndex += 1
          currentSegmentBytes = 0
        }

        await mkdir(directory, { recursive: true, mode: 0o700 })
        const filePath = join(directory, segmentFileName(segmentIndex))
        const handle = await open(filePath, 'a', 0o600)
        try {
          await handle.writeFile(line, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        seq = nextSeq
        currentSegmentBytes += lineBytes

        const segments = await listSegmentFiles(directory)
        if (segments.length > maxSegments) {
          const toDelete = segments.slice(0, segments.length - maxSegments)
          for (const old of toDelete) {
            await unlink(old.path)
          }
        }
        return record
      })
    },
    query(filter: ControlSecurityAuditQueryFilter = {}): Promise<ControlSecurityAuditQueryResult> {
      return enqueue(async () => {
        const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500)
        const sinceMs = filter.since !== undefined ? Date.parse(filter.since) : undefined
        const untilMs = filter.until !== undefined ? Date.parse(filter.until) : undefined
        const segments = await listSegmentFiles(directory)
        const collected: ControlSecurityAuditRecord[] = []

        for (let segIdx = segments.length - 1; segIdx >= 0; segIdx -= 1) {
          const segment = segments[segIdx]!
          const raw = await readFile(segment.path, 'utf8')
          const records = parseSegmentRecords(raw, segment.path)
          let olderThanSince = false

          for (let i = records.length - 1; i >= 0; i -= 1) {
            const record = records[i]!
            const atMs = Date.parse(record.at)
            if (sinceMs !== undefined && atMs < sinceMs) {
              olderThanSince = true
              break
            }
            if (untilMs !== undefined && atMs >= untilMs) continue
            if (filter.category && record.category !== filter.category) continue
            if (filter.actorUserId && record.actor.userId !== filter.actorUserId) continue
            collected.push(record)
            if (collected.length > limit) break
          }

          if (collected.length > limit || olderThanSince) break
        }

        return {
          items: collected.slice(0, limit),
          truncated: collected.length > limit,
          observedAt: new Date(now()).toISOString(),
        }
      })
    },
    close(): Promise<void> {
      return enqueue(async () => undefined)
    },
  }
}

export type ControlHttpRoute = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<unknown>

export type ControlRouteMatcher = (request: IncomingMessage, response: ServerResponse, url: URL) => (() => Promise<unknown>) | undefined

type RouteAuthorizer = (request: IncomingMessage) => AdminActor

function createRouteAudit(
  category: ControlSecurityAuditCategory,
  securityAudit: Pick<ControlSecurityAuditLog, 'append'>,
  authorize: RouteAuthorizer,
) {
  const actors = new WeakMap<IncomingMessage, AdminActor>()
  const sessionForAdmin = (request: IncomingMessage) => {
    const actor = authorize(request)
    actors.set(request, actor)
    return actor
  }
  const complete: ControlHttpRoute = async (request, response, url) => {
    const method = request.method ?? 'GET'
    if (MUTATING_METHODS.has(method) && response.headersSent && response.statusCode < 400) {
      const actor = actors.get(request)
      if (actor) {
        await securityAudit.append({
          actor: auditActor(actor),
          category,
          action: `${method} ${url.pathname}`,
          method,
          path: url.pathname,
          outcome: 'allowed',
        })
      }
    }
  }
  return { sessionForAdmin, complete }
}

export function createAuditedRoute(
  category: ControlSecurityAuditCategory,
  securityAudit: Pick<ControlSecurityAuditLog, 'append'>,
  authorize: RouteAuthorizer,
  buildRoute: (sessionForAdmin: RouteAuthorizer) => ControlHttpRoute,
): ControlHttpRoute {
  const audit = createRouteAudit(category, securityAudit, authorize)
  const route = buildRoute(audit.sessionForAdmin)
  return async (...args) => {
    const result = await route(...args)
    await audit.complete(...args)
    return result
  }
}

export function createAuditedStoreRoute(
  category: ControlSecurityAuditCategory,
  securityAudit: Pick<ControlSecurityAuditLog, 'append'>,
  authorize: RouteAuthorizer,
  buildMatcher: (sessionForAdmin: RouteAuthorizer) => ControlRouteMatcher,
): ControlRouteMatcher {
  const audit = createRouteAudit(category, securityAudit, authorize)
  const match = buildMatcher(audit.sessionForAdmin)
  return (...args) => {
    const run = match(...args)
    if (!run) return
    return async () => {
      const result = await run()
      await audit.complete(...args)
      return result
    }
  }
}
