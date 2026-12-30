// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { AccessibleRepository, CurrentSource, EnterpriseProvider, Page, ProviderCheckCode, SourceRef, SourceSummary } from '../contract.js'
import { checkedCurrentSource, isValidConnectorCheckCode, isValidConnectorId } from '../contract.js'
import { fail } from './errors.js'

const SCM_PEER = 'scm-platform-server'

const response = (value: unknown, action: string): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? fail(502, `connection-${action}-response-invalid`) : value as Record<string, unknown>
const string = (value: unknown, action: string, allowEmpty = false): string => typeof value !== 'string' || (!allowEmpty && !value) || value.length > 2048 ? fail(502, `connection-${action}-response-invalid`) : value

export interface ScmSystem { provider: EnterpriseProvider; name: string; instance: string; userConfigurableInstance?: boolean; allowedHosts?: string[] }
export const scmSystems = async (call: CallBusinessPlugin): Promise<ScmSystem[]> => {
  const result = response(await call(SCM_PEER, { action: 'scm.systems' }), 'system-list')
  if (!Array.isArray(result.systems)) fail(502, 'connection-system-list-response-invalid')
  return result.systems.map(item => {
    const system = response(item, 'system-list')
    if (!isValidConnectorId(system.provider)) fail(502, 'connection-system-list-response-invalid')
    if (system.userConfigurableInstance !== undefined && typeof system.userConfigurableInstance !== 'boolean') fail(502, 'connection-system-list-response-invalid')
    if (system.allowedHosts !== undefined && (!Array.isArray(system.allowedHosts) || system.allowedHosts.some(host => typeof host !== 'string' || !host))) fail(502, 'connection-system-list-response-invalid')
    return {
      provider: system.provider as EnterpriseProvider,
      name: string(system.name, 'system-list'),
      instance: string(system.instance, 'system-list', true),
      ...(system.userConfigurableInstance === true ? { userConfigurableInstance: true as const } : {}),
      ...(system.allowedHosts === undefined ? {} : { allowedHosts: system.allowedHosts as string[] }),
    }
  })
}

export const scmOperationDigest = async (call: CallBusinessPlugin, provider: EnterpriseProvider, payload: string): Promise<string> => {
  const result = response(await call(SCM_PEER, { action: 'scm.operation-digest', provider, payload }), 'operation-digest')
  if (typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest)) fail(502, 'connection-operation-digest-response-invalid')
  return result.digest
}

export interface ScmIdentity { instance: string; accountId: string; login: string }
export const scmVerify = async (call: CallBusinessPlugin, provider: EnterpriseProvider, instance: string | undefined, token: string): Promise<ScmIdentity> => {
  const result = response(await call(SCM_PEER, { action: 'scm.credential.verify', provider, ...(instance === undefined ? {} : { instance }), token }), 'credential-verify')
  return { instance: string(result.instance, 'credential-verify', true), accountId: string(result.accountId, 'credential-verify'), login: string(result.login, 'credential-verify') }
}

export interface ScmCredentialStoreInput { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; token: string; maintainedBy: string }
export const scmStoreCredential = async (call: CallBusinessPlugin, input: ScmCredentialStoreInput): Promise<void> => {
  const result = response(await call(SCM_PEER, { action: 'scm.credential.store', ...input }), 'credential-store')
  if (result.ok !== true) fail(502, 'connection-credential-store-response-invalid')
}

export interface ScmCredentialAdoptInput { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; ciphertext: string; maintainedBy: string }
export const scmAdoptCredential = async (call: CallBusinessPlugin, input: ScmCredentialAdoptInput): Promise<void> => {
  const result = response(await call(SCM_PEER, { action: 'scm.credential.adopt', ...input }), 'credential-adopt')
  if (typeof result.adopted !== 'boolean') fail(502, 'connection-credential-adopt-response-invalid')
}

export interface ScmCredentialDeleteInput { connectionId: string; credentialId?: string; provider: EnterpriseProvider; maintainedBy: string }
export const scmDeleteCredential = async (call: CallBusinessPlugin, input: ScmCredentialDeleteInput): Promise<void> => {
  const result = response(await call(SCM_PEER, { action: 'scm.credential.delete', ...input }), 'credential-delete')
  if (result.ok !== true) fail(502, 'connection-credential-delete-response-invalid')
}

export interface ScmCredentialCheck { checkedAt: string; outcome: 'passed' | 'failed'; code?: ProviderCheckCode }
export const scmCheckCredential = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; expectedAccountId: string }): Promise<ScmCredentialCheck> => {
  const result = response(await call(SCM_PEER, { action: 'scm.credential.check', ...input }), 'credential-check')
  if (typeof result.checkedAt !== 'string' || !Number.isFinite(Date.parse(result.checkedAt)) || result.outcome !== 'passed' && result.outcome !== 'failed') fail(502, 'connection-credential-check-response-invalid')
  if (result.outcome === 'passed') {
    if (result.code !== undefined) fail(502, 'connection-credential-check-response-invalid')
    return { checkedAt: result.checkedAt, outcome: 'passed' }
  }
  if (!isValidConnectorCheckCode(result.code) || !/^[a-z][a-z0-9-]{0,63}-(?:access-denied|rate-limited|unavailable|account-mismatch|credential-corrupt)$/.test(result.code)) fail(502, 'connection-credential-check-response-invalid')
  return { checkedAt: result.checkedAt, outcome: 'failed', code: result.code as ProviderCheckCode }
}

const accessibleRepository = (value: unknown, action: string): AccessibleRepository => {
  const row = response(value, action)
  for (const key of ['repositoryId', 'instance', 'fullName', 'url']) string(row[key], action)
  if (typeof row.private !== 'boolean') fail(502, `connection-${action}-response-invalid`)
  return { repositoryId: row.repositoryId as string, instance: row.instance as string, fullName: row.fullName as string, url: row.url as string, private: row.private as boolean }
}
const sourcePage = <T>(value: unknown, action: string, map: (item: unknown) => T): Page<T> => {
  const result = response(value, action)
  if (!Array.isArray(result.items)) fail(502, `connection-${action}-response-invalid`)
  if (result.nextPage !== undefined && (!Number.isSafeInteger(result.nextPage) || (result.nextPage as number) < 1)) fail(502, `connection-${action}-response-invalid`)
  return { items: result.items.map(map), ...(result.nextPage === undefined ? {} : { nextPage: result.nextPage as number }) }
}

export const scmRepositories = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; page: number }): Promise<Page<AccessibleRepository>> =>
  sourcePage(await call(SCM_PEER, { action: 'scm.repositories.list', ...input }), 'repository-list', item => accessibleRepository(item, 'repository-list'))

export interface ScmConfiguredRepository { repositoryId: string; identity: string; external?: { provider: string; instance: string; repositoryId: string } }
export const scmResolveRepository = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; configured: ScmConfiguredRepository }): Promise<AccessibleRepository> =>
  accessibleRepository(await call(SCM_PEER, { action: 'scm.repository.resolve', ...input }), 'repository-resolve')

export const scmAssertRepository = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; repositoryId: string; repositories: readonly ScmConfiguredRepository[] }): Promise<void> => {
  const result = response(await call(SCM_PEER, { action: 'scm.repository.assert', ...input }), 'repository-assert')
  if (result.ok !== true) fail(502, 'connection-repository-assert-response-invalid')
}

const sourceRefBelongsTo = (returned: SourceRef, expected: { provider: EnterpriseProvider; instance: string; repositoryId: string }): boolean =>
  returned.provider === expected.provider && returned.instance === expected.instance && returned.repositoryId === expected.repositoryId

const summary = (value: unknown, action: string, expected: { provider: EnterpriseProvider; instance: string; repositoryId: string }): SourceSummary => {
  const row = response(value, action), evidence = response(row.evidence, action)
  let current: CurrentSource
  try {
    current = checkedCurrentSource({ ...row, evidence: { ...evidence, text: '' } })
  } catch {
    fail(502, `connection-${action}-response-invalid`)
  }
  if (!sourceRefBelongsTo(current.sourceRef, expected)) fail(502, `connection-${action}-response-invalid`)
  const detail = { ...current.evidence } as Partial<CurrentSource['evidence']>
  delete detail.text
  return { sourceRef: current.sourceRef, externalVersion: current.externalVersion, checkedAt: current.checkedAt, evidence: detail as SourceSummary['evidence'] }
}
export const scmSources = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; repositoryId: string; page: number; repositoryPath?: string; repositories?: readonly ScmConfiguredRepository[] }): Promise<Page<SourceSummary>> =>
  sourcePage(await call(SCM_PEER, { action: 'scm.sources.list', ...input }), 'source-list', item => summary(item, 'source-list', input))
export const scmSyncSources = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; repositoryId: string; page: number; repositoryPath?: string; repositories?: readonly ScmConfiguredRepository[] }): Promise<Page<SourceSummary>> =>
  sourcePage(await call(SCM_PEER, { action: 'scm.sources.sync-list', ...input }), 'source-sync-list', item => summary(item, 'source-sync-list', input))

export const scmCurrentSource = async (call: CallBusinessPlugin, input: { connectionId: string; credentialId?: string; provider: EnterpriseProvider; instance: string; sourceRef: SourceRef; repositoryPath?: string; repositories?: readonly ScmConfiguredRepository[] }): Promise<CurrentSource> => {
  const row = response(await call(SCM_PEER, { action: 'scm.source.get', ...input }), 'source-get')
  let value: CurrentSource
  try {
    value = checkedCurrentSource(row)
  } catch {
    fail(502, 'connection-current-source-response-invalid')
  }
  if (!sourceRefBelongsTo(value.sourceRef, input.sourceRef) || value.sourceRef.kind !== input.sourceRef.kind || value.sourceRef.number !== input.sourceRef.number) fail(502, 'connection-current-source-response-invalid')
  return value
}
