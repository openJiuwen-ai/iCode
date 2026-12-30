// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { IcodeJsonProjection } from './icode-projection.js'
import { extractSessionIndex } from '@icode-teams/internal-data-tools/icode-session'
import { messageDate, replyPhase, textField } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { checkedClientRequestIdentity, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { redactSessionText } from '../session-redaction.js'
import type { ProjectSessionTextUpdate } from '@icode-teams/internal-session-ui/session-sharing'
import type { SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import type { SessionSnapshotExtractDomainTurn } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { sourceAdapterFor } from './shared-session/client.js'
import { SharedSessionQueue, sessionInstanceId } from './shared-session/queue.js'

const MAX_TURNS_PER_INGEST = 100
const MAX_TOUCHED_FILES = 200
const MAX_TOUCHED_FILE_CHARS = 512
const MAX_TITLE_CHARS = 200
const MAX_TOOL_CHARS = 64
const MAX_CWD_CHARS = 4096
const MAX_REPO_IDENTITY_CHARS = 512

const VALID_ATTRIBUTION_SOURCES = new Set(['explicit', 'repo-path', 'member-domain', 'project-fallback'] as const)

type ValidAttributionSource = 'explicit' | 'repo-path' | 'member-domain' | 'project-fallback'

export interface BridgeLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export type DomainBridgeOutcome = 'bridged' | 'unbound' | 'filtered' | 'failed-permanent' | 'retryable'

export interface DomainBridgeWatermark {
  watermark: string
  contentHash?: string
  outcome: DomainBridgeOutcome
  updatedAt?: string
  sessionId?: string
  workspaceKey?: string
  version?: string | null
  hashes?: string[]
  cursor?: string
  cwd?: string
  title?: string
  touchedFiles?: string[]
  observedAt?: string
  error?: string
}

export interface BridgeNativeOwner {
  adapterId: string
  instanceId: string
  environment: 'local'
}

export interface ExtractedDomainBridgeSession {
  boundProjectId?: string
  sessionId: string
  watermark: string
  contentHash: string
  cwd?: string
  title?: string
  tool: string
  adapterId?: string
  nativeOwner?: BridgeNativeOwner
  filePath?: string
  turns: SessionSnapshotExtractDomainTurn[]
  readText?: (cursor?: string) => Promise<SessionCaptureTextResult>
  append?: boolean
  cursor?: string
  sourceKey?: string
  touchedFiles?: string[]
}

export interface BridgeExtractedSessionsOptions {
  call: ManagedCall
  sessions: ExtractedDomainBridgeSession[]
  retryFailed?: boolean
  deadline?: number
  identity?: ClientRequestIdentity
}

export interface DomainSessionBridgeOptions {
  dataDir: string
  logger: BridgeLogger
  consent: () => boolean
  hasProjectBlueprint?: () => boolean
  hasSessionManagement?: () => boolean
}

export interface DomainBridgeResult {
  bridged: number
  unbound: number
  filtered: number
  skipped: number
  failed: number
  skippedConsent: boolean
  failures: Array<{ sessionId: string; reason: string }>
}

const PERMANENT_HTTP_STATUSES = new Set([400, 403, 404, 409, 422])

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function isValidAttributionSource(value: unknown): value is ValidAttributionSource {
  return typeof value === 'string' && VALID_ATTRIBUTION_SOURCES.has(value as ValidAttributionSource)
}

function extractHttpStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const rawStatus = (error as { status?: unknown }).status
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus)) return rawStatus
  }
  const message = error instanceof Error ? error.message : String(error)
  const match = /\bHTTP\s+(\d{3})\b|\((\d{3})\)/.exec(message)
  const codeStr = match?.[1] ?? match?.[2]
  return codeStr ? Number(codeStr) : undefined
}

function isIdentityChangedError(error: unknown): boolean {
  if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'account-request-identity-changed') {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('account-request-identity-changed')
}

function isPermanentBridgeError(error: unknown): boolean {
  if (isIdentityChangedError(error)) return false
  if ((isRecord(error) && error.code === 'repository-unreadable')
    || (error instanceof Error && /\brepository-unreadable\b/.test(error.message))) return false
  const status = extractHttpStatus(error)
  if (status !== undefined) {
    return PERMANENT_HTTP_STATUSES.has(status)
  }
  return error instanceof TypeError && /utf-?8|encoded data/i.test(error.message)
}

export function domainBridgeWatermarkFile(dataDir: string, identity: Pick<ClientRequestIdentity, 'subject' | 'serviceBindingId'>): string {
  const scopeKey = sha256(`${identity.serviceBindingId}\0${identity.subject}`).slice(0, 16)
  return join(dataDir, 'state', `domain-session-bridge-watermarks-${scopeKey}.json`)
}

function temporaryPath(file: string): string {
  return `${file}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
}

async function readWatermarks(stateFile: string): Promise<Record<string, DomainBridgeWatermark>> {
  let raw: string
  try {
    raw = await readFile(stateFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(raw) as unknown
  if (!isRecord(parsed)) {
    throw new Error(`Domain session bridge watermark file is not an object: ${stateFile}`)
  }
  return parsed as Record<string, DomainBridgeWatermark>
}

async function writeWatermarksAtomically(
  stateFile: string,
  watermarks: Record<string, DomainBridgeWatermark>,
): Promise<void> {
  await mkdir(dirname(stateFile), { recursive: true })
  const tmp = temporaryPath(stateFile)
  try {
    await writeFile(tmp, JSON.stringify(watermarks, null, 2), { mode: 0o600, flag: 'wx', flush: true })
    await rename(tmp, stateFile)
  } finally {
    await rm(tmp, { force: true })
  }
}

type BridgeSession = Omit<ExtractedDomainBridgeSession, 'watermark' | 'touchedFiles'> & { touchedFiles?: Iterable<string> }
type BridgeStamp = Omit<DomainBridgeWatermark, 'outcome' | 'updatedAt'>

function bridgeResult(skippedConsent: boolean): DomainBridgeResult {
  return { bridged: 0, unbound: 0, filtered: 0, skipped: 0, failed: 0, skippedConsent, failures: [] }
}

export class DomainSessionBridge {
  private readonly dataDir: string
  private readonly logger: BridgeLogger
  private readonly consent: () => boolean
  private readonly hasProjectBlueprint: () => boolean
  private readonly hasSessionManagement: () => boolean
  private active: Promise<void> = Promise.resolve()

  constructor(options: DomainSessionBridgeOptions) {
    this.dataDir = options.dataDir
    this.logger = options.logger
    this.consent = options.consent
    this.hasProjectBlueprint = options.hasProjectBlueprint ?? (() => false)
    this.hasSessionManagement = options.hasSessionManagement ?? (() => true)
  }

  async pendingExtracted(identity: ClientRequestIdentity): Promise<Map<string, string>> {
    const pending = new Map<string, string>()
    if (!this.consent() || !this.hasSessionManagement()) return pending
    const marks = await readWatermarks(domainBridgeWatermarkFile(this.dataDir, identity))
    for (const [id, mark] of Object.entries(marks)) {
      if (mark.outcome === 'retryable' && mark.contentHash && mark.watermark !== undefined) pending.set(mark.sessionId ?? id, mark.contentHash)
    }
    return pending
  }

  async bridgeExtractedSessions(options: BridgeExtractedSessionsOptions): Promise<DomainBridgeResult> {
    const result = bridgeResult(!this.consent())
    if (result.skippedConsent || !this.hasSessionManagement() || !options.sessions.length) return result
    const run = () => this.publish(options, result)
    const next = this.active.then(run, run)
    this.active = next.then(() => undefined, error => this.logger.warn('data.client.domain-bridge.failed', { reason: String(error) }))
    return next
  }

  private async publish(
    options: BridgeExtractedSessionsOptions,
    result: DomainBridgeResult,
  ): Promise<DomainBridgeResult> {
    const identity = checkedClientRequestIdentity(options.identity ?? await options.call('account-access', { action: 'request-identity' }))
    const stateFile = domainBridgeWatermarkFile(this.dataDir, identity)
    const watermarks = await readWatermarks(stateFile)
    const entries = options.sessions
    let changed = false
    const key = (entry: ExtractedDomainBridgeSession) => entry.sourceKey ? textStateKey(entry.sourceKey, entry.sessionId) : entry.sessionId
    const mark = (entry: ExtractedDomainBridgeSession, stamp: BridgeStamp, outcome: DomainBridgeOutcome, error?: string) => {
      const id = key(entry)
      const previous = watermarks[id]
      watermarks[id] = { ...previous, ...stamp, outcome, sessionId: entry.sessionId, updatedAt: new Date().toISOString(), error }
      changed = true
    }

    const markRemainingRetryable = (startIndex: number) => {
      for (let i = startIndex; i < options.sessions.length; i++) {
        const pendingItem = options.sessions[i]!
        const prior = watermarks[key(pendingItem)]
        if (prior?.watermark === pendingItem.watermark && prior.version !== undefined && prior.outcome !== 'retryable') continue
        mark(pendingItem, { watermark: pendingItem.watermark, contentHash: pendingItem.contentHash }, 'retryable')
      }
    }

    try {
      for (let idx = 0; idx < entries.length; idx++) {
        const entry = entries[idx]!
        if (!this.consent()) {
          result.skippedConsent = true
          markRemainingRetryable(idx)
          break
        }
        if (!this.hasSessionManagement()) break
        if (options.deadline !== undefined && Date.now() >= options.deadline) {
          markRemainingRetryable(idx)
          break
        }

        const { sessionId } = entry
        const saved = watermarks[key(entry)]
        const retry = saved?.outcome === 'retryable' || saved?.outcome === 'failed-permanent' && options.retryFailed
        const prev = retry || saved?.version === undefined && saved?.outcome !== 'failed-permanent' ? undefined : saved
        if (prev?.watermark === entry.watermark) {
          result.skipped++
          continue
        }
        const stamp: BridgeStamp = { watermark: entry.watermark, contentHash: entry.contentHash }
        try {
          let session: BridgeSession = entry
          if (session.readText) {
            const cursor = saved?.workspaceKey && (!session.filePath || saved.workspaceKey === sha256(session.filePath)) ? saved.cursor : undefined
            const delta = await session.readText(cursor)
            if (delta.sessionId !== sessionId || !delta.cursor || !Array.isArray(delta.turns) || !delta.replace && !cursor) throw new Error('invalid session-text response')
            if (delta.pending && !delta.turns.length && !cursor) throw new Error('会话首条记录尚未完整保存')
            session = {
              ...session, turns: delta.turns, append: !delta.replace, cursor: delta.cursor,
              cwd: delta.cwd ?? session.cwd ?? (!delta.replace ? saved?.cwd : undefined),
              title: delta.title ?? session.title ?? (!delta.replace ? saved?.title : undefined),
              filePath: delta.filePath ?? session.filePath,
              touchedFiles: [...new Set([...(!delta.replace ? saved?.touchedFiles ?? [] : []), ...delta.touchedFiles])].slice(0, MAX_TOUCHED_FILES),
            }
          }
          stamp.contentHash = session.contentHash
          if (!session.readText && prev?.contentHash !== undefined && prev.contentHash === session.contentHash) {
            mark(entry, stamp, prev.outcome)
            result.skipped++
            continue
          }

          const outcome = await this.ingestSession(options.call, identity, session, saved, stamp)
          if (outcome === 'consent-revoked') {
            result.skippedConsent = true
            markRemainingRetryable(idx)
            break
          }
          mark(entry, stamp, outcome)
          result[outcome]++
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          if (isIdentityChangedError(error)) {
            this.logger.warn('data.client.domain-bridge.identity-changed', { sessionId, reason })
            markRemainingRetryable(idx)
            break
          }
          result.failed++
          result.failures.push({ sessionId, reason })
          this.logger.warn('data.client.domain-bridge.session-failed', { sessionId, reason })
          if (isPermanentBridgeError(error)) mark(entry, stamp, 'failed-permanent', reason)
          else mark(entry, stamp, 'retryable', reason)
        }
      }
    } finally {
      if (changed) await writeWatermarksAtomically(stateFile, watermarks)
    }
    return result
  }

  private async ingestSession(
    call: ManagedCall, identity: ClientRequestIdentity, session: BridgeSession, saved: DomainBridgeWatermark | undefined, stamp: BridgeStamp,
  ): Promise<'filtered' | 'unbound' | 'bridged' | 'consent-revoked'> {
    const primaryCwd = session.cwd?.replace(/\0/g, '').trim()
    const cwd = primaryCwd && isAbsolute(primaryCwd) ? primaryCwd.slice(0, MAX_CWD_CHARS) : undefined
    const touched = new Set<string>()
    for (const path of session.touchedFiles ?? []) {
      const cleaned = path.replace(/\0/g, '').trim()
      if (cleaned && cleaned.length <= MAX_TOUCHED_FILE_CHARS) touched.add(cleaned)
      if (touched.size >= MAX_TOUCHED_FILES) break
    }
    if (!this.consent()) return 'consent-revoked'
    const match = !session.boundProjectId && cwd && await call('project-management', {
      action: 'domain.resolve-attribution', expectedIdentity: identity, cwd,
      ...(touched.size ? { touchedFiles: [...touched] } : {}),
    })
    const attribution = isRecord(match) && match.matched === true ? match : {}
    let projectId = session.boundProjectId ?? (typeof attribution.projectId === 'string' ? attribution.projectId.trim() : '')
    const rawRepoIdentity = isRecord(match) && typeof match.repoIdentity === 'string' ? match.repoIdentity : undefined
    const repoIdentity = rawRepoIdentity ? rawRepoIdentity.trim().slice(0, MAX_REPO_IDENTITY_CHARS) || undefined : undefined
    let domainKey: string | undefined
    let attributionSource: ValidAttributionSource | undefined = projectId ? 'project-fallback' : undefined
    if (!session.boundProjectId && cwd && this.hasProjectBlueprint() && (projectId || repoIdentity)) {
      const refined = await call('project-blueprint', {
        action: 'domain.resolve-attribution',
        expectedIdentity: identity,
        ...(projectId ? { projectId } : {}),
        cwd,
        ...(repoIdentity ? { repoIdentity } : {}),
        ...(touched.size ? { touchedFiles: [...touched] } : {}),
      })
      if (isRecord(refined) && refined.matched === true) {
        if (!projectId && typeof refined.projectId === 'string') {
          projectId = refined.projectId.trim()
        }
        const refinedDomainKey = typeof refined.domainKey === 'string' ? refined.domainKey.trim() : ''
        if (refinedDomainKey) domainKey = refinedDomainKey
        if (isValidAttributionSource(refined.attributionSource)) {
          attributionSource = refined.attributionSource
        } else if (projectId && !attributionSource) {
          attributionSource = 'project-fallback'
        }
      }
    }
    const tool = session.tool.replace(/\0/g, '').trim().slice(0, MAX_TOOL_CHARS) || 'unknown'
    const adapterShort = (session.nativeOwner?.adapterId ?? session.adapterId ?? tool).replace(/\0/g, '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'unknown'
    const resolvedOwner: BridgeNativeOwner = session.nativeOwner ?? { adapterId: adapterShort, instanceId: adapterShort, environment: 'local' }
    const title = redactSessionText(session.title ?? '').text.replace(/\0/g, '').trim().slice(0, MAX_TITLE_CHARS) || `${tool} session`

    const instanceId = await sessionInstanceId(this.dataDir)
    let canonicalFilePath: string | undefined
    if (session.filePath && isAbsolute(session.filePath)) {
      try {
        canonicalFilePath = await realpath(session.filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        canonicalFilePath = session.filePath
      }
    }
    const workspaceKey = canonicalFilePath
      ? sha256(canonicalFilePath)
      : sha256(JSON.stringify([resolvedOwner.adapterId, resolvedOwner.instanceId, session.sessionId]))
    if (saved?.workspaceKey !== workspaceKey) {
      if (session.append) throw new Error('会话来源已更换，不能追加旧来源的文本')
      saved = undefined
    }
    const adapterId = sourceAdapterFor(resolvedOwner)
    const queue = new SharedSessionQueue(this.dataDir, { subject: identity.subject, serviceBindingId: identity.serviceBindingId, instanceId })
    const source = await queue.source({
      instanceId,
      nativeSessionId: session.sessionId,
      workspaceId: workspaceKey,
      adapterId,
      localSourceKey: workspaceKey,
      nativeOwner: resolvedOwner,
    })
    const publicIdentity = {
      instanceId,
      nativeSessionId: session.sessionId,
      workspaceId: workspaceKey,
      adapterId,
    }
    const ownerScope = {
      scope: { kind: 'personal-session' as const, sessionSpaceId: `report-${workspaceKey}` },
      bindingId: `report-${instanceId}-${workspaceKey}`,
      scopeRevision: 1 as const,
    }
    if (!this.consent()) return 'consent-revoked'
    await call('account-access', {
      action: 'invoke-bound',
      expectedIdentity: identity,
      componentId: 'data-platform-server',
      input: {
        ...ownerScope,
        action: 'shared-session.source.register',
        operationId: `source:${sha256(JSON.stringify([source.streamId, ownerScope.bindingId, 1, title]))}`,
        streamId: source.streamId,
        identity: publicIdentity,
        title,
      },
      timeoutMs: 15_000,
    })

    const projectAttribution = {
      projectId,
      ...(domainKey ? { domainKey } : {}),
      ...(attributionSource ? { attributionSource } : {}),
    }
    const publish = async (text?: ProjectSessionTextUpdate | { probe: true; recoverFrom?: string | null }, expectedVersion?: string | null) => {
      if (!this.consent()) throw new Error('capture-consent-revoked')
      const response = await call('account-access', {
        action: 'invoke-bound', expectedIdentity: identity, componentId: 'session-management-server',
        input: {
          action: 'shared-session.index.upsert', streamId: source.streamId, adapterId: resolvedOwner.adapterId, tool, title,
          ...(cwd ? { cwd: redactSessionText(cwd).text } : {}),
          ...(repoIdentity ? { repoIdentity: redactSessionText(repoIdentity).text } : {}),
          touchedFiles: [...touched].map(path => redactSessionText(path).text),
          ...(projectId ? { projectAttribution, captureKey: sha256(stamp.watermark) } : {}),
          ...(text ? { text } : { expectedVersion }),
        },
        timeoutMs: 15_000,
      })
      if (!isRecord(response)) throw new Error('invalid session-text receipt')
      return response
    }
    const messages = session.turns.map(turn => {
      const { text, redacted } = redactSessionText(turn.content)
      return {
        ...turn, content: text, phase: turn.phase ?? 'unknown' as const,
        ...(turn.touchedFiles ? { touchedFiles: turn.touchedFiles.map(path => redactSessionText(path).text) } : {}),
        ...(redacted ? { redacted } : {}),
      }
    })
    const previous = saved?.hashes ?? []
    const hashes = messages.map(message => sha256(JSON.stringify(message)))
    let baseVersion = saved?.version
    let initialCount = previous.length
    if (baseVersion === undefined) {
      const probe = await publish({ probe: true })
      if (probe.excluded === true) { stamp.version = null; return 'filtered' }
      if (probe.version !== null && typeof probe.version !== 'string') throw new Error('invalid session-text probe')
      baseVersion = probe.version
      if (typeof probe.turnCount === 'number') initialCount = probe.turnCount
    }
    let start = 0
    if (!session.append && baseVersion) {
      while (start < hashes.length && hashes[start] === previous[start]) start++
    }
    const localStart = session.append ? previous.length : 0
    const nextHashes = session.append ? [...previous, ...hashes] : hashes
    const fingerprint = (base: string | null, prefix: string[]) => sha256(JSON.stringify([base, prefix]))
    const send = async (base: string | null, offset: number, count: number) => {
      if (offset === nextHashes.length && count === nextHashes.length) return { response: await publish(undefined, base), version: base }
      const version = fingerprint(base, nextHashes)
      const groups = messageBatches(messages.slice(offset - localStart))
      let position = offset
      for (const [index, batch] of groups.entries()) {
        const final = index === groups.length - 1
        const response = await publish({ version, baseVersion: base, offset: position, messages: batch, final })
        if (response.excluded === true) return { response, version: null }
        if (final) {
          if (response.published !== true || response.version !== version) throw new Error('session-text version not confirmed')
          return { response, version }
        }
        position += batch.length
      }
      throw new Error('empty session-text update')
    }
    let receipt: Awaited<ReturnType<typeof send>>
    try {
      receipt = await send(baseVersion, localStart + start, initialCount)
    } catch (error) {
      if (!this.consent()) return 'consent-revoked'
      if (saved?.version === undefined || extractHttpStatus(error) !== 409 && !(isRecord(error) && error.code === 'revision-conflict')) throw error
      const probe = await publish({ probe: true, recoverFrom: baseVersion })
      if (probe.excluded === true) return 'filtered'
      const count = probe.turnCount
      if (probe.recoverable !== true || typeof count !== 'number' || !Number.isSafeInteger(count)
          || count < localStart || count > nextHashes.length || probe.version !== fingerprint(baseVersion, nextHashes.slice(0, count))) throw error
      stamp.version = probe.version
      stamp.hashes = nextHashes.slice(0, count)
      stamp.cursor = undefined
      receipt = await send(probe.version, count, count)
    }
    const { version, response } = receipt
    if (response.excluded === true) return 'filtered'
    stamp.workspaceKey = workspaceKey
    stamp.version = version
    stamp.hashes = nextHashes
    stamp.cwd = cwd
    stamp.title = title
    stamp.touchedFiles = [...touched]
    stamp.cursor = session.cursor
    stamp.observedAt = new Date().toISOString()
    if (!projectId) return 'unbound'
    return response.meaningful === false ? 'filtered' : 'bridged'
  }
}

export const textStateKey = (sourceKey: string, sessionId: string) => sha256(JSON.stringify([sourceKey, sessionId]))

export async function sessionTextStates(dataDir: string, identity: ClientRequestIdentity) {
  return await readWatermarks(domainBridgeWatermarkFile(dataDir, identity))
}

function messageBatches(messages: ProjectSessionTextUpdate['messages']): ProjectSessionTextUpdate['messages'][] {
  const groups: ProjectSessionTextUpdate['messages'][] = []
  let current: ProjectSessionTextUpdate['messages'] = []
  let bytes = 2
  for (const message of messages) {
    const size = Buffer.byteLength(JSON.stringify(message))
    if (size + 2 > 512 * 1024) throw new Error('capacity-exceeded: 单条问答超过 512 KiB')
    if (current.length >= MAX_TURNS_PER_INGEST || bytes + size + 1 > 512 * 1024) {
      groups.push(current)
      current = []
      bytes = 2
    }
    current.push(message)
    bytes += size + 1
  }
  groups.push(current)
  return groups
}

type IcodeMessage = {
  role?: string
  id?: string
  itemId?: string
  createdAt?: string
  phase?: unknown
  stopReason?: unknown
  kind?: string
  excluded?: boolean
  parts: Map<number, { type?: string; text?: string; overflow?: boolean }>
}

export async function extractIcodeText(bytes: AsyncIterable<Uint8Array>, sessionId: string, sourcePath: string): Promise<ExtractedDomainBridgeSession> {
  const current: IcodeMessage[] = []
  const compressed: IcodeMessage[] = []
  let item: IcodeMessage | undefined
  let retained = 0
  const messagePath = (path: readonly (string | number)[]) => {
    if (path[0] !== 'state') return 0
    if (path[1] === 'messages' && typeof path[2] === 'number') return 3
    return path[1] === 'compressed_msgs' && path[3] === 'messages' && typeof path[4] === 'number' ? 5 : 0
  }
  const parser = new IcodeJsonProjection([], false, false, {
    scalarLimit: path => path.at(-1) === 'text' && path.at(-3) === 'contents' ? 65536 : undefined,
    containerStart(path) {
      if (path.length && path.length === messagePath(path)) item = { parts: new Map() }
    },
    scalar(path, value, _range, detail) {
      const base = messagePath(path)
      if (!base || !item) return
      const field = path.slice(base).join('.')
      if (field === 'role') item.role = textField(value)
      if (field === 'message_id') item.id = textField(value)
      if (field === 'additional_properties._chrys_analytics_item_id') item.itemId = textField(value)
      if (field === 'additional_properties._chrys_created_at') item.createdAt = messageDate(value)
      if (field === 'additional_properties._chrys_kind') item.kind = textField(value)
      if (field === 'additional_properties._excluded' && value === true) item.excluded = true
      if (field === 'phase' || field === 'additional_properties.phase') item.phase = value
      if (field === 'finish_reason' || field === 'stop_reason') item.stopReason = value
      if (path.length === base + 3 && path[base] === 'contents' && typeof path[base + 1] === 'number') {
        const index = Number(path[base + 1])
        const part = item.parts.get(index) ?? {}
        if (path.at(-1) === 'type') part.type = textField(value)
        if (path.at(-1) === 'text') {
          part.text = textField(value)
          part.overflow = detail.overflow
        }
        item.parts.set(index, part)
      }
    },
    containerEnd(path) {
      if (!item || !path.length || path.length !== messagePath(path)) return
      const message = item
      item = undefined
      if (message.excluded || (message.role !== 'user' && message.role !== 'assistant') ||
          message.kind && ['summary', 'compression', 'system', 'turn'].includes(message.kind)) return
      for (const [key, part] of message.parts) {
        if (part.type !== 'text') message.parts.delete(key)
        else {
          if (part.overflow) throw new Error('capacity-exceeded: iCode 消息文本超限')
          retained += Buffer.byteLength(part.text ?? '')
        }
      }
      if (retained > 16 * 1024 * 1024 || compressed.length + current.length >= 100_000) throw new Error('capacity-exceeded: iCode 问答超限')
      if (message.parts.size) (path[1] === 'messages' ? current : compressed).push(message)
    },
  })
  const hash = createHash('sha256')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of bytes) {
    hash.update(chunk)
    parser.write(decoder.decode(chunk, { stream: true }))
  }
  parser.write(decoder.decode())
  const contentHash = hash.digest('hex')
  const index = extractSessionIndex({ sessionId, parsed: parser.finish(), generation: 0, contentHash, mtime: new Date(0).toISOString() })
  if (index.sessionId !== sessionId) throw new Error('iCode 原生会话 ID 已变更')
  const turns: SessionSnapshotExtractDomainTurn[] = []
  const ids = new Map<string, number>()
  let number = 0
  for (const message of [...compressed, ...current]) {
    const content = [...message.parts.values()].map(part => part.text).join('\n')
    if (!content.trim()) continue
    const id = message.id ?? message.itemId
    const turnId = id && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id) ? id : 'icode-' + turns.length
    const existing = ids.get(turnId)
    if (existing === undefined && message.role === 'user') number++
    const turn = {
      turnId, turnNumber: existing === undefined ? Math.max(1, number) : turns[existing]!.turnNumber,
      role: message.role as 'assistant' | 'user', content, phase: replyPhase(message.phase, message.stopReason),
      createdAt: message.createdAt ?? new Date(0).toISOString(),
    }
    if (existing === undefined) {
      ids.set(turnId, turns.length)
      turns.push(turn)
    } else turns[existing] = turn
  }
  return {
    sourceKey: 'icode', sessionId, watermark: contentHash, contentHash, tool: 'icode',
    filePath: sourcePath, cwd: index.primaryCwd, title: index.meta.title,
    nativeOwner: { adapterId: 'chrys', instanceId: 'session-root:' + sha256(dirname(dirname(sourcePath))), environment: 'local' },
    turns, touchedFiles: index.mutations.map(mutation => mutation.path),
  }
}
