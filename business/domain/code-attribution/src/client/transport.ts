// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AdoptionPage, AttributionStatsPage, ServerState } from '../contract.js'
import { CALL_TIMEOUT_MS, managedInvoke, TransportError, type ManagedCall } from '@icode-teams/internal-data-tools/call-channel'

export interface TransportLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface TransportOptions {
  logger: TransportLogger
  serverComponentId: string
}

export class Transport {
  private readonly serverComponentId: string
  private available: ServerState = 'unchecked'
  private checkedAt?: string

  constructor(options: TransportOptions) {
    this.serverComponentId = options.serverComponentId
  }

  server(): ServerState {
    return this.available
  }

  serverCheckedAt(): string | undefined {
    return this.checkedAt
  }

  async probe(call: ManagedCall): Promise<void> {
    await this.invoke(call, { action: 'status' })
  }

  private async invoke(call: CallClientPlugin | ManagedCall | undefined, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      const result = await managedInvoke(call, this.serverComponentId, input)
      if (input.action === 'status' && result.l1 !== 'ready' && result.l1 !== 'unreachable') {
        throw new TransportError('retry', '归因服务探测结果无效')
      }
      this.available = input.action === 'status' && result.l1 === 'unreachable' ? 'unavailable' : 'ready'
      this.checkedAt = new Date().toISOString()
      return result
    } catch (error) {
      if (error instanceof TransportError && (error.kind === 'unavailable' || error.kind === 'retry')) {
        this.available = 'unavailable'
        this.checkedAt = new Date().toISOString()
      }
      throw error
    }
  }

  async putRepository(call: CallClientPlugin | ManagedCall | undefined, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await this.invoke(call, { action: 'repository.put', ...payload })
  }

  async putCommit(call: CallClientPlugin | ManagedCall | undefined, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await this.invoke(call, { action: 'commit.put', ...payload })
  }

  async putAdoption(call: CallClientPlugin | ManagedCall | undefined, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await this.invoke(call, { action: 'adoption.put', ...payload })
  }

  async adoptions(
    call: CallClientPlugin | ManagedCall | undefined,
    filters: { repositoryIdentity?: string; commitSha?: string; sessionId?: string },
    cursor: string | undefined,
    limit: number,
  ): Promise<AdoptionPage> {
    return await this.invoke(call, {
      action: 'adoptions.list',
      limit,
      ...filters,
      ...(cursor === undefined ? {} : { pageCursor: cursor }),
    }) as unknown as AdoptionPage
  }

  async attributionStats(call: CallClientPlugin | ManagedCall | undefined, from: string, to: string): Promise<AttributionStatsPage> {
    return await this.invoke(call, { action: 'stats.attribution', from, to }) as unknown as AttributionStatsPage
  }

  async attribution(call: CallClientPlugin | ManagedCall | undefined, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await this.invoke(call, input)
  }
}

export { CALL_TIMEOUT_MS }
