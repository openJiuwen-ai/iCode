// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import {
  type BodyStatusResult, type EventPage, type ServerState, type SessionPage,
  type SessionVerifyResult, type StatsPage, type UnitRow, type UploadOutcome,
} from '../contract.js'
import { BodyTransport, type BodyObjectOutcome, type BodyObjectRequest, type ObjectFetch } from './body-transport.js'
import { asTransportError, CALL_TIMEOUT_MS, managedInvoke, TransportError, type ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { LocalStore } from './store.js'


export const MAX_INLINE_BYTES = 24 * 1024
const UNIT_CONCURRENCY = 3

export interface TransportLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface TransportOptions {
  store: LocalStore
  logger: TransportLogger
  serverComponentId: string
  fetchImpl?: ObjectFetch
}

export class Transport {
  private readonly store: LocalStore
  private readonly logger: TransportLogger
  private readonly serverComponentId: string
  private readonly bodies: BodyTransport
  private available: ServerState = 'unavailable'

  constructor(options: TransportOptions) {
    this.store = options.store
    this.logger = options.logger
    this.serverComponentId = options.serverComponentId
    this.bodies = new BodyTransport({
      store: options.store, logger: options.logger, serverComponentId: options.serverComponentId,
      onServerReady: () => { this.available = 'ready' },
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    })
  }

  server(): ServerState {
    return this.available
  }

  bodyReachability(): ReturnType<BodyTransport['reachability']> {
    return this.bodies.reachability()
  }

  private async invoke(call: ManagedCall | undefined, input: unknown): Promise<Record<string, unknown>> {
    return await managedInvoke(call, this.serverComponentId, input, () => { this.available = 'ready' })
  }

  private async collectBodies(units: readonly UnitRow[]): Promise<{ requests: BodyObjectRequest[]; outcomes: Map<string, BodyObjectOutcome> }> {
    const outcomes = new Map<string, BodyObjectOutcome>()
    const requests: BodyObjectRequest[] = []
    const seen = new Set<string>()
    for (const unit of units) {
      for (const sha256 of unit.blobRefs) {
        if (seen.has(sha256)) continue
        seen.add(sha256)
        const sizeBytes = await this.store.blobSize(sha256)
        if (sizeBytes === undefined) {
          outcomes.set(sha256, {
            sha256, state: 'failed',
            error: new TransportError('invalid', `本地正文暂存缺失：${sha256}（引用它的单元无法直传，需重新采集产出同内容正文）`),
          })
          continue
        }
        requests.push({ sha256, sizeBytes, channel: unit.kind })
      }
    }
    return { requests, outcomes }
  }

  async send(call: ManagedCall | undefined, unit: UnitRow): Promise<void> {
    const payload = JSON.parse(await this.store.readPayload(unit.payloadSha256)) as Record<string, unknown>
    switch (unit.kind) {
      case 'session':
      case 'event_batch': {
        const action = unit.kind === 'session' ? 'session.put' : 'eventBatch.put'
        const { expectedIdentity, ...input } = payload
        const result = await managedInvoke(call, this.serverComponentId, { action, ...input }, () => { this.available = 'ready' },
          expectedIdentity === undefined ? undefined : checkedClientRequestIdentity(expectedIdentity))
        if (result.outcome === 'conflict') throw new TransportError('conflict', '会话归属或上报内容冲突')
        return
      }
      case 'session-archive':
        await this.invoke(call, { action: 'session.archive.put', ...payload })
        return
      case 'session-rollback':
        await this.invoke(call, { action: 'session.rollback.put', ...payload })
        return
      case 'workspace_state':
        await this.invoke(call, { action: 'workspace-state.put', ...payload })
        return
      case 'agent_config':
        await this.invoke(call, { action: 'agent_config.put', ...payload })
        return
      case 'side_question':
        await this.invoke(call, { action: 'side_question.put', ...payload })
        return
      default:
        throw new TransportError('invalid', `未知单元类型 ${unit.kind}`)
    }
  }

  async upload(call: CallClientPlugin | ManagedCall | undefined, units: UnitRow[], budgetMs: number): Promise<UploadOutcome> {
    const outcome: UploadOutcome = { outcome: 'nothing-pending', acknowledged: [], retry: [], terminal: [], pending: units.length }
    if (!units.length) return outcome
    const deadline = Date.now() + budgetMs
    const budgetReason = '上行预算耗尽：本轮未处理的已认领单元退回队列'
    const deferFrom = (from: number, reason: string): void => {
      for (const unit of units.slice(from)) outcome.retry.push({ unitId: unit.unitId, reason })
    }
    const { requests, outcomes } = await this.collectBodies(units)
    if (requests.length) {
      for (const [sha256, result] of await this.bodies.uploadBodies(call, requests, deadline)) outcomes.set(sha256, result)
    }
    for (let start = 0; start < units.length; start += UNIT_CONCURRENCY) {
      if (Date.now() >= deadline) { deferFrom(start, budgetReason); break }
      const batch = units.slice(start, start + UNIT_CONCURRENCY)
      const results = await Promise.all(batch.map(async (unit): Promise<{ unit: UnitRow; deferred?: true; failure?: TransportError; fromBody?: boolean }> => {
        for (const sha256 of unit.blobRefs) {
          const body = outcomes.get(sha256)
          if (body?.state === 'failed') return { unit, failure: body.error, fromBody: true }
        }
        if (Date.now() >= deadline) return { unit, deferred: true }
        try {
          await this.send(call, unit)
          return { unit }
        } catch (error) {
          return { unit, failure: asTransportError(error) }
        }
      }))
      let stopped = false
      for (const result of results) {
        if (result.deferred) { outcome.retry.push({ unitId: result.unit.unitId, reason: budgetReason }); continue }
        const failure = result.failure
        if (failure === undefined) { outcome.acknowledged.push(result.unit.unitId); continue }
        if (failure.kind === 'conflict') outcome.terminal.push({ unitId: result.unit.unitId, state: 'conflict', reason: failure.message })
        else if (failure.kind === 'invalid') outcome.terminal.push({ unitId: result.unit.unitId, state: 'failed', reason: failure.message })
        else if (failure.kind === 'blocked') { outcome.outcome = 'blocked'; outcome.blockedBy = 'account-access'; outcome.lastError = failure.message; outcome.retry.push({ unitId: result.unit.unitId, reason: failure.message }); stopped = true }
        else if (failure.kind === 'unavailable') {
          outcome.outcome = 'unavailable'
          outcome.blockedBy = failure.origin === 'obs-endpoint' ? 'obs-endpoint' : this.serverComponentId
          outcome.lastError = failure.message
          outcome.retry.push({ unitId: result.unit.unitId, reason: failure.message })
          if (!result.fromBody) stopped = true
        }
        else { outcome.retry.push({ unitId: result.unit.unitId, reason: failure.message }); outcome.lastError = failure.message }
      }
      if (stopped) { deferFrom(start + batch.length, outcome.lastError ?? '依赖不可用：本轮未处理的已认领单元退回队列'); break }
    }
    outcome.pending = units.length - outcome.acknowledged.length - outcome.terminal.length
    outcome.outcome = outcome.acknowledged.length
      ? (outcome.pending ? 'partial' : 'uploaded')
      : outcome.outcome === 'blocked' || outcome.outcome === 'unavailable' ? outcome.outcome : 'nothing-pending'
    this.logger.info('data.transport.uploaded', { units: outcome.acknowledged.length, retry: outcome.retry.length, terminal: outcome.terminal.length })
    return outcome
  }

  async sessions(call: CallClientPlugin | ManagedCall | undefined, cursor: string | undefined, limit: number): Promise<SessionPage> {
    return await this.invoke(call, { action: 'sessions.list', ...(cursor === undefined ? {} : { pageCursor: cursor }), limit }) as unknown as SessionPage
  }

  async verifySessions(call: CallClientPlugin | ManagedCall | undefined, items: Array<{ sessionId: string; contentHash?: string; agentTool?: string; storageKey?: string }>, identity?: ClientRequestIdentity): Promise<SessionVerifyResult> {
    return await managedInvoke(call, this.serverComponentId, { action: 'sessions.verify', items }, () => { this.available = 'ready' }, identity) as unknown as SessionVerifyResult
  }

  async bodyStatus(call: CallClientPlugin | ManagedCall | undefined, sessionId: string): Promise<BodyStatusResult> {
    return await this.invoke(call, { action: 'body.status', sessionId }) as unknown as BodyStatusResult
  }

  async events(call: CallClientPlugin | ManagedCall | undefined, sessionId: string, cursor: string | undefined, limit: number, eventType: string | undefined): Promise<EventPage> {
    return await this.invoke(call, {
      action: 'events.list', sessionId, limit,
      ...(cursor === undefined ? {} : { pageCursor: cursor }),
      ...(eventType === undefined ? {} : { eventType }),
    }) as unknown as EventPage
  }

  async stats(call: CallClientPlugin | ManagedCall | undefined, from: string, to: string): Promise<StatsPage> {
    return await this.invoke(call, { action: 'stats.capabilities', from, to }) as unknown as StatsPage
  }
}

export { BODY_CONCURRENCY, TRANSFER_TIMEOUT_MS } from './body-transport.js'
export { CALL_TIMEOUT_MS }
