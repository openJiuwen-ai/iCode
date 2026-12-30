// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { normalizeRemote } from '../contract.js'
import { sha256Hex, type AdoptionItem } from './adoption.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { remoteUrl, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { InboxReader } from '@icode-teams/internal-data-tools/journal'
import type { LocalStore, StoreLogger } from './store.js'
import type { Transport } from './transport.js'

interface EvidenceRecord {
  kind: string
  repositoryIdentity: string
  commit: { sha: string; parentSha?: string; treeSha: string }
  author?: { name: string; email: string; at: string }
  committer?: { name: string; email: string; at: string }
  items: AdoptionItem[]
  totals?: { matchedFiles: number; adoptedLines: number; unmatchedStagedFiles: number }
  observation?: { outcome: string; candidatesChecked: number; changedPaths: number; reason?: string }
  timeBasis?: 'reflog' | 'committer'
  evidenceOrigin?: 'live' | 'backfill'
  digest?: string
  at?: string
}

export interface EvidenceUploadResult {
  repositories: number
  commits: number
  adoptions: number
  uploaded: number
  lastError?: string
}

function normalizeObservationOutcome(value: string): 'matched' | 'no_match' | 'no_candidates' | 'deferred' {
  if (value === 'matched' || value === 'no_match' || value === 'no_candidates' || value === 'deferred') return value
  if (value === 'no_evidence') return 'no_candidates'
  return 'deferred'
}

export class EvidenceUploader {
  private readonly store: LocalStore
  private readonly transport: Transport
  private readonly logger: StoreLogger
  private readonly evidenceReader: InboxReader

  constructor(options: { dataDir: string; store: LocalStore; transport: Transport; logger: StoreLogger }) {
    this.store = options.store
    this.transport = options.transport
    this.logger = options.logger
    this.evidenceReader = new InboxReader({ root: join(options.dataDir, 'evidence') })
  }

  async initialize(): Promise<void> {
    await this.evidenceReader.initialize()
  }

  async syncRepositories(
    call: CallClientPlugin | ManagedCall | undefined,
    repositories: readonly RepositoryIdentity[],
  ): Promise<{ uploaded: number; lastError?: string }> {
    if (!call || !repositories.length) return { uploaded: 0 }
    const known = await this.store.knownRemotes()
    let changed = false
    let uploaded = 0
    let lastError: string | undefined
    for (const repository of repositories) {
      const remote = await remoteUrl(repository.root)
      if (!remote.url) continue
      const identity = normalizeRemote(remote.url)
      if (!identity) continue
      const remoteDigest = sha256Hex(remote.url)
      if (known[repository.identity] === remoteDigest) continue
      try {
        await this.transport.putRepository(call, {
          schema: 'repository/1.0',
          repositoryIdentity: repository.identity,
          remote: identity,
          remoteDigest,
          observedAt: new Date().toISOString(),
          idempotencyKey: `repository:${repository.identity}`,
        })
        known[repository.identity] = remoteDigest
        changed = true
        uploaded += 1
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        lastError = reason
        this.store.recordError(reason)
        this.logger.warn('code-attribution.upload.repository-failed', { repository: repository.identity, reason })
      }
    }
    if (changed) await this.store.writeRemotes(known)
    return { uploaded, ...(lastError === undefined ? {} : { lastError }) }
  }

  async drainEvidence(
    call: CallClientPlugin | ManagedCall | undefined,
    repositories: readonly RepositoryIdentity[],
    limit = 100,
  ): Promise<EvidenceUploadResult> {
    if (!call) {
      return { repositories: 0, commits: 0, adoptions: 0, uploaded: 0, lastError: '宿主未提供受管调用通道' }
    }
    const repoResult = await this.syncRepositories(call, repositories)
    let commits = 0
    let adoptions = 0
    let lastError = repoResult.lastError

    await this.evidenceReader.deliver(
      limit,
      value => value.kind === 'post_commit'
        && typeof value.repositoryIdentity === 'string'
        && typeof (value.commit as EvidenceRecord['commit'] | undefined)?.sha === 'string',
      async value => {
        const record = value as unknown as EvidenceRecord
        const items = Array.isArray(record.items) ? record.items.filter(item => item && typeof item.path === 'string') : []
        const outcome = record.observation?.outcome ?? 'deferred'
        const observedAt = record.at ?? new Date().toISOString()
        const digest = record.digest ?? sha256Hex(JSON.stringify(items))
        try {
          if (record.author && record.committer) {
            await this.transport.putCommit(call, {
              schema: 'commit/2.0',
              repositoryIdentity: record.repositoryIdentity,
              commit: record.commit,
              author: record.author,
              committer: record.committer,
              observation: {
                outcome: normalizeObservationOutcome(outcome),
                candidatesChecked: record.observation?.candidatesChecked ?? 0,
                changedPaths: record.observation?.changedPaths ?? 0,
                ...(record.observation?.reason === undefined ? {} : { reason: record.observation.reason }),
              },
              evidenceOrigin: record.evidenceOrigin ?? 'live',
              timeBasis: record.timeBasis ?? 'committer',
              observedAt,
              idempotencyKey: `commit:${record.repositoryIdentity}:${record.commit.sha}:${digest}`,
            })
            commits += 1
          }
          if (items.length) {
            await this.transport.putAdoption(call, {
              schema: 'adoption-evidence/1.0',
              repositoryIdentity: record.repositoryIdentity,
              commit: record.commit,
              observedAt,
              digest,
              items,
              totals: record.totals ?? { matchedFiles: items.length, adoptedLines: 0, unmatchedStagedFiles: 0 },
              limits: {
                partial: true,
                covers: 'only files/lines matched against iCode mutation post-images',
                excludes: ['binary', 'non_utf8', 'symlink', 'submodule', 'unmerged'],
              },
            })
            adoptions += 1
          }
          this.store.recordDeliveredEvidence({
            matchedFiles: record.totals?.matchedFiles ?? items.length,
            adoptedLines: record.totals?.adoptedLines ?? 0,
            unmatchedStagedFiles: record.totals?.unmatchedStagedFiles ?? 0,
            deferred: outcome === 'deferred',
            hasItems: items.length > 0,
          })
          return true
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          lastError = reason
          this.store.recordError(reason)
          this.logger.warn('code-attribution.upload.evidence-failed', {
            repository: record.repositoryIdentity,
            commit: record.commit.sha,
            reason,
          })
          return false
        }
      },
    )

    if (lastError === undefined && (repoResult.uploaded > 0 || commits > 0 || adoptions > 0)) {
      this.store.clearError()
    }
    return {
      repositories: repoResult.uploaded,
      commits,
      adoptions,
      uploaded: repoResult.uploaded + commits + adoptions,
      ...(lastError === undefined ? {} : { lastError }),
    }
  }
}
