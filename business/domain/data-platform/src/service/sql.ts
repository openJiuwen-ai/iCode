// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { createSqlStore, type ReceiptOutcome, type SqlLogger, type SqlStoreContext, type StoreOptions } from '@icode-teams/internal-data-tools/sql'
import { analyticsSql } from './analytics-sql.js'
import type { WorkspaceStateRow } from '../contract.js'
import {
  probeStore,
  type AgentConfigInput,
  type BodyAnchor,
  type EventBatchInput,
  type ObjectAnchorInput,
  type ObjectRegistryRow,
  type SessionArchiveInput,
  type SessionIndexInput,
  type SessionRollbackInput,
  type SideQuestionInput,
  type WorkspaceStateInput,
} from './sql-core.js'
import * as sqlIngest from './sql-ingest.js'
import * as sqlObjects from './sql-objects.js'
import * as sqlQueries from './sql-queries.js'

export type {
  SqlLogger,
  StoreOptions,
  ReceiptOutcome,
  ObjectRegistryRow,
  BodyAnchor,
  ObjectAnchorInput,
  SessionIndexInput,
  EventBatchInput,
  SessionArchiveInput,
  SessionRollbackInput,
  WorkspaceStateInput,
  AgentConfigInput,
  SideQuestionInput,
}

export class DataStore {
  private readonly ctx: SqlStoreContext

  constructor(options: StoreOptions) {
    this.ctx = createSqlStore(options, analyticsSql, 'ingest_receipts')
  }

  async probe(): Promise<{ ok: true; schemaVersion: number } | { ok: false; reason: string }> {
    return await probeStore(this.ctx)
  }

  async close(): Promise<void> {
    await this.ctx.close()
  }

  async scanSessionChanges(cursor: string, limit: number, sessionId?: string): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.scanSessionChanges(this.ctx, cursor, limit, sessionId)
  }

  async reportedSnapshot(sha256: string): Promise<{ ownerId: string; snapshot: SharedSnapshotRef; sizeBytes: number; sourceFormat?: string } | undefined> {
    return await sqlQueries.reportedSnapshot(this.ctx, sha256)
  }

  async snapshotSourceFormat(sha256: string): Promise<string | undefined> {
    return await sqlQueries.snapshotSourceFormat(this.ctx, sha256)
  }

  async listSessions(input: { limit: number; userId?: string; offset: number; from?: string; to?: string }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listSessions(this.ctx, input)
  }

  async getSession(sessionId: string): Promise<Record<string, unknown> | undefined> {
    return await sqlQueries.getSession(this.ctx, sessionId)
  }

  async verifySessions(input: { userId: string; sessionIds: string[] }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.verifySessions(this.ctx, input)
  }

  async listTurns(sessionId: string, limit: number): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listTurns(this.ctx, sessionId, limit)
  }

  async listEvents(input: { sessionId: string; limit: number; offset: number; eventType?: string; fromSequence?: number; toSequence?: number }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listEvents(this.ctx, input)
  }

  async listBatches(sessionId: string, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listBatches(this.ctx, sessionId, limit, offset)
  }

  async getSessionOwnerForRead(sessionId: string): Promise<{ userId: string; generation: number } | undefined> {
    return await sqlQueries.getSessionOwnerForRead(this.ctx, sessionId)
  }

  async listInternalSessions(input: {
    userIds: string[]
    timeField: 'observedAt' | 'createdAt'
    from?: string
    to?: string
    cursorAt?: string
    cursorId?: string
    filters: { agentProfile?: string; modelProvider?: string; modelId?: string; parentSessionId?: string; captureState?: 'ok' | 'failed'; bodyState?: string; repositoryIdentity?: string }
    limit: number
  }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listInternalSessions(this.ctx, input)
  }

  async listEventGenerations(sessionId: string): Promise<Array<{ generation: number; eventCount: number; firstSequence: number | null; lastSequence: number | null; batchCount: number; windowCount: number }>> {
    return await sqlQueries.listEventGenerations(this.ctx, sessionId)
  }

  async listEventBatchesForStream(sessionId: string, generation: number): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listEventBatchesForStream(this.ctx, sessionId, generation)
  }

  async listInternalEventRows(input: {
    sessionId: string
    generation: number
    eventTypes?: string[]
    fromSequence?: number
    toSequence?: number
    batchId?: string
    cursorSequence?: number
    limit: number
  }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.listInternalEventRows(this.ctx, input)
  }

  async getEventBatchForRead(batchId: string): Promise<Record<string, unknown> | undefined> {
    return await sqlQueries.getEventBatchForRead(this.ctx, batchId)
  }

  async stats(input: { from: string; to: string; userId?: string }): Promise<Array<Record<string, unknown>>> {
    return await sqlQueries.stats(this.ctx, input)
  }

  async snapshot(): Promise<Record<string, unknown>> {
    return await sqlQueries.snapshot(this.ctx)
  }

  async lookupSessionsMetadata(input: { sessionIds: string[]; userId?: string }): Promise<Array<{ sessionId: string; userId: string; title?: string; repositoryIdentities: string[] }>> {
    return await sqlQueries.lookupSessionsMetadata(this.ctx, input)
  }

  async matchedUserRepositoryIdentities(input: { userId: string; repositoryIdentities: string[] }): Promise<string[]> {
    return await sqlQueries.matchedUserRepositoryIdentities(this.ctx, input)
  }

  async putSession(input: SessionIndexInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putSession(this.ctx, input)
  }

  async putAgentConfig(input: AgentConfigInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putAgentConfig(this.ctx, input)
  }

  async putSideQuestions(input: SideQuestionInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putSideQuestions(this.ctx, input)
  }

  async sideQuestions(sessionId: string): Promise<Array<Record<string, unknown>>> {
    return await sqlIngest.sideQuestions(this.ctx, sessionId)
  }

  async agentConfigObservations(sessionId: string): Promise<Array<{ sha256: string; sizeBytes: number; workspaceKind: string; capturedAt: string }>> {
    return await sqlIngest.agentConfigObservations(this.ctx, sessionId)
  }

  async putEventBatch(input: EventBatchInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putEventBatch(this.ctx, input)
  }

  async putSessionArchive(input: SessionArchiveInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putSessionArchive(this.ctx, input)
  }

  async putSessionRollback(input: SessionRollbackInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putSessionRollback(this.ctx, input)
  }

  async registerQuarantinedUnit(input: { channel: string; sha256: string }): Promise<void> {
    await sqlIngest.registerQuarantinedUnit(this.ctx, input)
  }

  async markSessionUnsupported(input: { sessionId: string; generation: number; contentHash: string; userId: string }): Promise<void> {
    await sqlIngest.markSessionUnsupported(this.ctx, input)
  }

  async markBatchUnsupported(input: { sessionId: string; batchId: string; generation: number; clientSequence: number; firstSequence: number; lastSequence: number; eventCount: number; unparsedCount: number; gapCount: number }): Promise<void> {
    await sqlIngest.markBatchUnsupported(this.ctx, input)
  }

  async putWorkspaceState(input: WorkspaceStateInput): Promise<ReceiptOutcome> {
    return await sqlIngest.putWorkspaceState(this.ctx, input)
  }

  async objectRegistryRows(shas: string[]): Promise<Map<string, ObjectRegistryRow>> {
    return await sqlObjects.objectRegistryRows(this.ctx, shas)
  }

  async upsertPendingObject(input: { sha256: string; sizeBytes: number; channel: string; userId: string; uploadId: string; leaseUntil: Date }): Promise<void> {
    await sqlObjects.upsertPendingObject(this.ctx, input)
  }

  async reissueObjectTicket(input: { sha256: string; uploadId: string; leaseUntil: Date }): Promise<void> {
    await sqlObjects.reissueObjectTicket(this.ctx, input)
  }

  async upsertVerifiedObject(input: { sha256: string; sizeBytes: number; channel: string; userId: string; etag: string }): Promise<void> {
    await sqlObjects.upsertVerifiedObject(this.ctx, input)
  }

  async abortObjects(uploadIds: string[]): Promise<Set<string>> {
    return await sqlObjects.abortObjects(this.ctx, uploadIds)
  }

  async expirePendingObjects(): Promise<number> {
    return await sqlObjects.expirePendingObjects(this.ctx)
  }

  async countPendingObjects(userId: string): Promise<number> {
    return await sqlObjects.countPendingObjects(this.ctx, userId)
  }

  async sessionManifest(sessionId: string): Promise<unknown | undefined> {
    return await sqlObjects.sessionManifest(this.ctx, sessionId)
  }

  async sessionBodyReferences(sessionId: string): Promise<{
    snapshot: BodyAnchor | null
    codeChange: BodyAnchor | null
    eventPayloads: BodyAnchor[]
    rollbacks: Array<{ superseded: BodyAnchor; codeChange: BodyAnchor }>
  }> {
    return await sqlObjects.sessionBodyReferences(this.ctx, sessionId)
  }

  async markSessionBodyState(input: { sessionId: string; bodyState: string }): Promise<void> {
    await sqlObjects.markSessionBodyState(this.ctx, input)
  }

  async recentSessionIds(limit: number): Promise<string[]> {
    return await sqlObjects.recentSessionIds(this.ctx, limit)
  }

  async listWorkspaceStates(sessionId: string, userId?: string): Promise<WorkspaceStateRow[]> {
    return await sqlObjects.listWorkspaceStates(this.ctx, sessionId, userId)
  }

  async workspaceStateAnchors(sessionId: string): Promise<Array<{ repositoryIdentity: string; anchor: BodyAnchor }>> {
    return await sqlObjects.workspaceStateAnchors(this.ctx, sessionId)
  }
}
