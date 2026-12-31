// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createSqlStore, type ReceiptOutcome, type SqlLogger, type SqlStoreContext, type StoreOptions } from '@icode-teams/internal-data-tools/sql'
import { attributionSql } from './sql-client.js'
import {
  probeStore,
  type AdoptionInput,
  type ObjectRegistryRow,
} from './sql-core.js'
import * as sqlAttribution from './sql-attribution.js'
import * as sqlIngest from './sql-ingest.js'
import * as sqlObjects from './sql-objects.js'
import * as sqlScanner from './sql-scanner.js'

export type {
  SqlLogger,
  StoreOptions,
  ReceiptOutcome,
  ObjectRegistryRow,
  AdoptionInput,
}

export class CodeAttributionStore {
  private readonly ctx: SqlStoreContext

  constructor(options: StoreOptions) {
    this.ctx = createSqlStore(options, attributionSql, 'ingest_receipts')
  }

  async probe(): Promise<{ ok: true; schemaVersion: number } | { ok: false; reason: string }> {
    return await probeStore(this.ctx)
  }

  async close(): Promise<void> {
    await this.ctx.close()
  }

  async putAdoption(input: AdoptionInput): Promise<{ outcome: ReceiptOutcome; items: number; adoptedLines: number }> {
    return await sqlIngest.putAdoption(this.ctx, input)
  }

  async registerQuarantinedUnit(input: { channel: string; sha256: string }): Promise<void> {
    await sqlIngest.registerQuarantinedUnit(this.ctx, input)
  }

  async objectRegistryRows(shas: string[]): Promise<Map<string, ObjectRegistryRow>> {
    return await sqlObjects.objectRegistryRows(this.ctx, shas)
  }

  async upsertVerifiedObject(input: { sha256: string; sizeBytes: number; channel: string; userId: string; etag: string; bodyBase64?: string }): Promise<void> {
    await sqlObjects.upsertVerifiedObject(this.ctx, input)
  }

  async readVerifiedObjectBody(sha256: string): Promise<{ sizeBytes: number; bodyBase64: string } | undefined> {
    return await sqlObjects.readVerifiedObjectBody(this.ctx, sha256)
  }

  async expirePendingObjects(): Promise<number> {
    return await sqlObjects.expirePendingObjects(this.ctx)
  }

  async chargeContentQuota(input: { userId: string; bytes: number; limit: number }): Promise<{ allowed: boolean; served: number }> {
    return await sqlObjects.chargeContentQuota(this.ctx, input)
  }

  async putRepository(input: {
    localIdentity: string
    userId: string
    repositoryKey: string
    provider: string
    connectionId: string
    host: string
    apiPath: string
    resolution: string
    observedAt: string
  }): Promise<ReceiptOutcome> {
    return await sqlAttribution.putRepository(this.ctx, input)
  }

  async putCommit(input: {
    repositoryIdentity: string
    userId: string
    commit: { sha: string; parentSha?: string; treeSha: string }
    author: { name: string; email: string; at: string }
    committer: { name: string; email: string; at: string }
    observation: { outcome: string; candidatesChecked: number; changedPaths: number; reason?: string }
    evidenceOrigin: 'live' | 'backfill'
    timeBasis: 'reflog' | 'committer'
    observedAt: string
  }): Promise<ReceiptOutcome> {
    return await sqlAttribution.putCommit(this.ctx, input)
  }

  async listAdoptions(input: {
    userId: string
    limit: number
    offset: number
    repositoryIdentity?: string
    commitSha?: string
    sessionId?: string
  }): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.listAdoptions(this.ctx, input)
  }

  async callerLocalIdentities(repositoryKey: string, userId: string): Promise<string[]> {
    return await sqlAttribution.callerLocalIdentities(this.ctx, repositoryKey, userId)
  }

  async allCallerRepositoryRegistrations(userId: string): Promise<Array<{ repositoryKey: string; localIdentity: string }>> {
    return await sqlAttribution.allCallerRepositoryRegistrations(this.ctx, userId)
  }

  async userEvidenceRepositoryKeys(userId: string): Promise<string[]> {
    return await sqlAttribution.userEvidenceRepositoryKeys(this.ctx, userId)
  }

  async hasUserAdoptionForCommits(repositoryIdentities: string[], commitShas: string[], userId: string): Promise<boolean> {
    return await sqlAttribution.hasUserAdoptionForCommits(this.ctx, repositoryIdentities, commitShas, userId)
  }

  async hasUserCommitBindingForCommits(repositoryIdentities: string[], commitShas: string[], userId: string): Promise<boolean> {
    return await sqlAttribution.hasUserCommitBindingForCommits(this.ctx, repositoryIdentities, commitShas, userId)
  }

  async hasUserLocalSessionRun(repositoryKey: string, number: number, userId: string): Promise<boolean> {
    return await sqlAttribution.hasUserLocalSessionRun(this.ctx, repositoryKey, number, userId)
  }

  async hasActiveCommitFinding(repositoryKey: string, number: number): Promise<boolean> {
    return await sqlAttribution.hasActiveCommitFinding(this.ctx, repositoryKey, number)
  }

  async activeFindingSessionIds(repositoryKey: string, number: number): Promise<string[]> {
    return await sqlAttribution.activeFindingSessionIds(this.ctx, repositoryKey, number)
  }

  async activeFindingSessionIdsInScope(filters: {
    repositoryKey?: string
    verdict?: string
    source?: string
    from?: string
    to?: string
  }): Promise<string[]> {
    return await sqlAttribution.activeFindingSessionIdsInScope(this.ctx, filters)
  }

  async adoptionUserIdsBySessions(sessionIds: string[]): Promise<Map<string, string>> {
    return await sqlAttribution.adoptionUserIdsBySessions(this.ctx, sessionIds)
  }

  async repositoryLocalIdentities(repositoryKey: string): Promise<string[]> {
    return await sqlAttribution.repositoryLocalIdentities(this.ctx, repositoryKey)
  }

  async updateFileHeadBlob(repositoryKey: string, number: number, path: string, headBlobSha: string): Promise<void> {
    await sqlAttribution.updateFileHeadBlob(this.ctx, repositoryKey, number, path, headBlobSha)
  }

  async repositoryByKey(repositoryKey: string): Promise<Record<string, unknown> | undefined> {
    return await sqlAttribution.repositoryByKey(this.ctx, repositoryKey)
  }

  async adoptionClaims(repositoryIdentities: string[], commitShas: string[]): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.adoptionClaims(this.ctx, repositoryIdentities, commitShas)
  }

  async commitObservations(repositoryIdentities: string[], commitShas: string[]): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.commitObservations(this.ctx, repositoryIdentities, commitShas)
  }

  async currentEvidenceSnapshot(): Promise<{ at: Date; snapshot: string }> {
    return await sqlAttribution.currentEvidenceSnapshot(this.ctx)
  }

  async upsertPullRequest(input: {
    repositoryKey: string
    pull: Record<string, unknown>
    changesDigest: string | null
    diffCompleteness: string
    diffState: string
    diffObjectRef: string | null
    diffSha256: string | null
    diffSize: number | null
    fetchState: string
    fetchError: string | null
  }): Promise<void> {
    await sqlAttribution.upsertPullRequest(this.ctx, input)
  }

  async replacePullRequestCommits(
    repositoryKey: string,
    number: number,
    commits: Array<{ sha: string; authoredAt: string | null; committedAt: string | null; authorExternalId: string | null; isMerge: boolean }>,
  ): Promise<void> {
    await sqlAttribution.replacePullRequestCommits(this.ctx, repositoryKey, number, commits)
  }

  async replacePullRequestFiles(
    repositoryKey: string,
    number: number,
    files: Array<{
      path: string
      oldPath: string | null
      changeKind: string
      additions: number
      deletions: number
      headBlobSha: string | null
      addedRanges: Array<[number, number]>
      binary: boolean
      tooLarge: boolean
      collapsed: boolean
      diffAvailable: boolean
    }>,
  ): Promise<void> {
    await sqlAttribution.replacePullRequestFiles(this.ctx, repositoryKey, number, files)
  }

  async getPullRequest(repositoryKey: string, number: number): Promise<Record<string, unknown> | undefined> {
    return await sqlAttribution.getPullRequest(this.ctx, repositoryKey, number)
  }

  async listPullRequestCommits(repositoryKey: string, number: number): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.listPullRequestCommits(this.ctx, repositoryKey, number)
  }

  async listPullRequestFiles(repositoryKey: string, number: number): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.listPullRequestFiles(this.ctx, repositoryKey, number)
  }

  async writeCommitJudgement(input: {
    repositoryKey: string
    number: number
    revision: string
    userId: string
    evidenceReadAt: Date
    evidenceSnapshot: string
    evidenceIdentities: string[]
    decision: {
      verdict: string
      totalAddedLines: number
      attributedAddedLines: number
      attributedFiles: number
      totalFiles: number
      binaryFiles: number
      excludedFiles: number
      lineCompleteness: string
      coverageState: string
      actorState: string
      reasons: string[]
      sessions: Array<{ sessionId: string; lines: number; files: number; source: string }>
      scmRequests: number
    }
    findings: Array<{
      sessionId: string
      path: string
      turnId: string | null
      commitSha: string | null
      evidenceLevel: string
      evidenceQuality: string
      alignment: string
      operation: string | null
      ranges: Array<[number, number]>
      lineCount: number
    }>
  }): Promise<{ outcome: ReceiptOutcome; superseded: number }> {
    return await sqlAttribution.writeCommitJudgement(this.ctx, input)
  }

  async writeLocalAssociations(input: {
    repositoryKey: string
    number: number
    revision: string
    userId: string
    headSha: string
    changesDigest: string
    thresholdSetId: string
    summary: { sessions: number; paths: number; lines: number; bands: Record<string, number>; coverageHistogram: number[] }
    findings: Array<{
      sessionId: string
      path: string
      turnId: string | null
      operation: string | null
      ranges: Array<[number, number]>
      lineCount: number
      evidenceLevel: string
      evidenceQuality: string
      coverage: number
      scope: string
    }>
    verdict: string
    totalAddedLines: number
  }): Promise<{ outcome: ReceiptOutcome; superseded: number } | { conflict: 'commit_judgment_exists' }> {
    return await sqlAttribution.writeLocalAssociations(this.ctx, input)
  }

  async currentFindings(repositoryKey: string, number: number, includeSuperseded = false): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.currentFindings(this.ctx, repositoryKey, number, includeSuperseded)
  }

  async currentProjection(repositoryKey: string, number: number): Promise<Record<string, unknown> | undefined> {
    return await sqlAttribution.currentProjection(this.ctx, repositoryKey, number)
  }

  async listAttributionCurrent(input: {
    userId: string
    authorizedRepositoryKeys: string[]
    ownedSessionIds: string[]
    limit: number
    offset: number
    repositoryKey?: string
    verdict?: string
    source?: string
    from?: string
    to?: string
  }): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.listAttributionCurrent(this.ctx, input)
  }

  async sweepCandidates(input: { userId: string; repositoryKeys?: string[]; windowDays: number; limit: number }): Promise<Array<{ repositoryKey: string; number: number }>> {
    return await sqlAttribution.sweepCandidates(this.ctx, input)
  }

  async callerRepositoryKeys(input: { userId: string; repositoryKeys?: string[]; limit: number }): Promise<Array<{ repositoryKey: string; connectionId: string; apiPath: string }>> {
    return await sqlAttribution.callerRepositoryKeys(this.ctx, input)
  }

  async repositoryKeyOfIdentity(repositoryIdentity: string): Promise<string | undefined> {
    return await sqlAttribution.repositoryKeyOfIdentity(this.ctx, repositoryIdentity)
  }

  async recordNotMergedRun(input: { repositoryKey: string; number: number; revision: string; userId: string; reasons: string[]; requests: number }): Promise<{ outcome: ReceiptOutcome }> {
    return await sqlAttribution.recordNotMergedRun(this.ctx, input)
  }

  async recordScmFetch(input: {
    connectionId: string
    repositoryKey?: string
    number?: number
    durationMs: number
    requests: number
    outcome: string
    errorCode?: string
    httpStatus?: number
    callerId?: string
    resource?: string
  }): Promise<void> {
    await sqlAttribution.recordScmFetch(this.ctx, input)
  }

  async statsAttribution(input: {
    from: string
    to: string
    userId: string
    authorizedRepositoryKeys: string[]
    ownedSessionIds: string[]
  }): Promise<Array<Record<string, unknown>>> {
    return await sqlAttribution.statsAttribution(this.ctx, input)
  }

  async scmStatus(): Promise<{ pulls: number; runs: number; lastFetchAt: string | null; lastError: string | null }> {
    return await sqlAttribution.scmStatus(this.ctx)
  }

  async snapshot(): Promise<Record<string, unknown>> {
    return await sqlAttribution.snapshot(this.ctx)
  }

  async unresolvedEvidenceByRepository(input: { repositoryKey?: string } = {}): Promise<Array<{ repositoryKey: string; pendingCount: number; oldestPendingAt: Date | null; newestPendingAt: Date | null }>> {
    return await sqlScanner.unresolvedEvidenceByRepository(this.ctx, input)
  }

  async reconcileScanStates(): Promise<number> {
    return await sqlScanner.reconcileScanStates(this.ctx)
  }

  async evidenceStaleMergedPullRequests(input: { repositoryKey: string; limit: number }): Promise<number[]> {
    return await sqlScanner.evidenceStaleMergedPullRequests(this.ctx, input)
  }

  async activateScanState(repositoryKey: string): Promise<void> {
    await sqlScanner.activateScanState(this.ctx, repositoryKey)
  }

  async scanStatesDue(limit: number): Promise<Array<{ repositoryKey: string; lastScanAt: Date | null; pendingCount: number; oldestPendingAt: Date | null; scanCursor: string; scanStartedAt: Date | null }>> {
    return await sqlScanner.scanStatesDue(this.ctx, limit)
  }

  async updateScanState(input: {
    repositoryKey: string
    state: 'active' | 'quiet' | 'parked' | 'blocked'
    pendingCount: number
    oldestPendingAt: Date | null
    lastScanAt: Date | null
    nextScanAt: Date
    parkedReason: string | null
    scanCursor: string | null
    scanStartedAt: Date | null
  }): Promise<void> {
    await sqlScanner.updateScanState(this.ctx, input)
  }

  async scanSkips(input: { repositoryKey: string }): Promise<Array<{ number: number; reason: string; attempts: number; seenUpdatedAt: Date | null; lastAttemptAt: Date }>> {
    return await sqlScanner.scanSkips(this.ctx, input)
  }

  async recordScanSkip(input: { repositoryKey: string; number: number; reason: string; seenUpdatedAt: Date | null }): Promise<{ attempts: number }> {
    return await sqlScanner.recordScanSkip(this.ctx, input)
  }

  async clearScanSkip(input: { repositoryKey: string; number: number }): Promise<void> {
    await sqlScanner.clearScanSkip(this.ctx, input)
  }

  async scanStateCounts(): Promise<{ active: number; quiet: number; parked: number; blocked: number }> {
    return await sqlScanner.scanStateCounts(this.ctx)
  }

  async acquireMaintenanceLease(input: { component: string; holder: string; ttlMs: number }): Promise<boolean> {
    return await sqlScanner.acquireMaintenanceLease(this.ctx, input)
  }

  async releaseMaintenanceLease(input: { component: string; holder: string }): Promise<void> {
    await sqlScanner.releaseMaintenanceLease(this.ctx, input)
  }

  async calibrationSamples(input: { userId: string; repositoryKeys?: string[]; limit: number; offset: number }): Promise<Array<Record<string, unknown>>> {
    return await sqlScanner.calibrationSamples(this.ctx, input)
  }

  async accumulateCalibration(input: {
    calibrationId: string
    algorithmVersion: number
    contributor: string
    grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
    samples: { mrs: number; sessions: number; blocks: number; positives: number; negatives: number }
  }): Promise<{ accumulated: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>; state: string; contributors: number }> {
    return await sqlScanner.accumulateCalibration(this.ctx, input)
  }

  async calibration(calibrationId: string): Promise<{
    state: string
    thresholdSetId: string | null
    grid: Array<{ coverageAccept: number; tp: number; fp: number; fn: number; tn: number }>
    samples: Record<string, number>
    contributors: string[]
  } | undefined> {
    return await sqlScanner.calibration(this.ctx, calibrationId)
  }
}
