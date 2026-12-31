// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConnectorId, VaultCredentialRecord } from '@icode-teams/plugin-sdk/foundation/connection-vault'

export type ScmPlatformProvider = ConnectorId

export interface ScmProviderCapabilities {
  id: ScmPlatformProvider
  listIssues: boolean
  getIssue: boolean
  addIssueComment: boolean
  getCommit: boolean
  getChecksRollup: boolean
  verifyWebhook: boolean
  normalizeWebhookEvent: boolean
  getRepositoryById: boolean
  listRepositories: boolean
}

export interface ScmProviderStatus {
  id: ScmPlatformProvider
  configured: boolean
  patEncryption: boolean
}

export interface ScmStatusCredentials {
  total: number
  byProvider: Record<string, number>
}

export interface ScmStatus {
  providers: ScmProviderStatus[]
  credentials: ScmStatusCredentials
  byKeyId?: Record<string, number>
}

export type ScmCredentialRecord = VaultCredentialRecord

export interface ScmSystem {
  provider: ScmPlatformProvider
  name: string
  instance: string
  userConfigurableInstance?: boolean
  allowedHosts?: string[]
}

export interface ScmAccessibleRepository {
  repositoryId: string
  instance: string
  fullName: string
  url: string
  private: boolean
}

export interface ScmPage<T> {
  items: T[]
  nextPage?: number
}

export interface ScmSourceRef {
  provider: ScmPlatformProvider
  instance: string
  repositoryId: string
  kind: 'issue' | 'pull-request'
  number: number
}

export interface ScmSourceEvidence {
  title: string
  text: string
  url: string
  state: 'open' | 'closed'
  capture: 'issue-body'
  labels?: string[]
  milestone?: { title: string; dueOn?: string }
  assignees?: string[]
  author?: string
  createdAt?: string
}

export interface ScmCurrentSource {
  sourceRef: ScmSourceRef
  externalVersion: string
  checkedAt: string
  evidence: ScmSourceEvidence
}

export type ScmSourceSummary = Omit<ScmCurrentSource, 'evidence'> & { evidence: Omit<ScmSourceEvidence, 'text'> }

export interface ScmConfiguredRepository {
  repositoryId: string
  identity: string
  external?: { provider: string; instance: string; repositoryId: string }
}

export interface ScmCredentialCheck {
  checkedAt: string
  outcome: 'passed' | 'failed'
  code?: string
}

export type ScmCommand =
  | { action: 'scm.providers' }
  | { action: 'scm.status' }
  | { action: 'scm.systems' }
  | { action: 'scm.operation-digest'; provider: ScmPlatformProvider; payload: string }
  | { action: 'scm.credential.verify'; provider: ScmPlatformProvider; instance?: string; token: string }
  | { action: 'scm.credential.store'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; token: string; maintainedBy: string; keyId?: string }
  | { action: 'scm.credential.adopt'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; ciphertext: string; maintainedBy: string; keyId?: string }
  | { action: 'scm.credential.delete'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; maintainedBy: string }
  | { action: 'scm.credential.check'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; expectedAccountId: string }
  | { action: 'scm.repositories.list'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; page: number }
  | { action: 'scm.repository.resolve'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; configured: ScmConfiguredRepository }
  | { action: 'scm.repository.assert'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; repositoryId: string; repositories: ScmConfiguredRepository[] }
  | { action: 'scm.sources.list'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; repositoryId: string; page: number; repositoryPath?: string; repositories?: ScmConfiguredRepository[] }
  | { action: 'scm.sources.sync-list'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; repositoryId: string; page: number; repositoryPath?: string; repositories?: ScmConfiguredRepository[] }
  | { action: 'scm.source.get'; connectionId: string; credentialId?: string; provider: ScmPlatformProvider; instance: string; sourceRef: ScmSourceRef; repositoryPath?: string; repositories?: ScmConfiguredRepository[] }
