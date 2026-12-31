// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity as checkedIdentity, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { isValidApiTokenScopeId, type ApiTokenScopeMetadata } from '@icode-teams/plugin-sdk/host'
import type { AccountInvokeCommand } from './contract/service-call.js'

export type AccountCommand = { action: 'status' | 'request-identity' | 'login-methods' | 'oauth-login' | 'oauth-complete' | 'oauth-cancel' | 'logout' | 'claim-device' }
  | { action: 'check-registration'; externalId: string }
  | { action: 'market-credential' }
  | { action: 'refresh' }
  | { action: 'register' | 'login'; username: string; password: string }
  | AccountInvokeCommand
  | { action: 'invoke-bound'; componentId: string; input: unknown; timeoutMs?: number; expectedIdentity?: AccountRequestIdentity }
  | { action: 'directory'; input: DirectoryCommand }
  | { action: 'enterprise'; input: EnterpriseIdentityCommand }
  | { action: 'avatar-get' | 'avatar-image' }
  | { action: 'avatar-upload'; bytesBase64: string; contentType: string }
  | { action: 'profile-get'; confirmation?: true }
  | { action: 'profile-update'; displayName: string; department?: string; confirmation?: true }
  | { action: 'profile-sync' }
  | { action: 'profile-confirm'; displayName: string; department?: string; confirmation?: true }
  | ApiTokenCommand

export type AccountRequestIdentity = ClientRequestIdentity
export const accountRequestIdentityChanged = 'account-request-identity-changed'
export {
  BUSINESS_CALL_TIMEOUT_CODE,
  BUSINESS_TRANSPORT_UNREACHABLE_CODE,
  checkedClientRequestIdentity as checkedAccountRequestIdentity,
  classifyBusinessFailure,
  formatBusinessFailureSummary,
  isBusinessOfflineError,
  type BusinessFailureKind,
  type ClassifiedBusinessFailure,
} from '@icode-teams/plugin-sdk/host'

export type AccountServerCommand = DirectoryCommand | EnterpriseEmployeeCommand
  | { action: 'enterprise'; input: EnterpriseIdentityCommand }
  | { action: 'status' | 'login-methods' | 'oauth-config' }
  | { action: 'check-registration'; externalId: string }
  | { action: 'identity-proof' }
  | { action: 'register' | 'login'; username: string; password: string }
  | { action: 'logout'; refreshToken: string }
  | ({ action: 'refresh'; refreshToken: string } & SessionRotation)
  | { action: 'issue-device-claim'; nodeId: string }
  | { action: 'oauth-exchange'; code: string; codeVerifier: string; redirectUri: string }
  | { action: 'avatar-get' }
  | { action: 'avatar-upload'; bytesBase64: string; contentType: string }
  | { action: 'avatar-image' }
  | { action: 'profile-get'; confirmation?: true }
  | { action: 'profile-update'; displayName: string; department?: string; confirmation?: true }
  | { action: 'profile-sync' }
  | { action: 'profile-confirm'; displayName: string; department?: string; confirmation?: true }
  | ApiTokenCommand

export type LoginMethod =
  | { id: 'local'; kind: 'local'; name: string }
  | { id: 'oauth'; kind: 'oauth2'; name: string; browserMode?: 'manual' }

export interface OAuthLoginConfig {
  name: string
  clientId: string
  authorizeUrl: string
  exchangeUrl: string
  userinfoUrl: string
  userinfoMethod: 'get' | 'post'
  callbackHost?: '127.0.0.1' | 'localhost'
  scope?: string
  subjectClaims: string[]
  displayNameClaims: string[]
  employeeNumberClaim?: string
  departmentClaim?: string
}

export interface UserSummary {
  id: string
  username: string
  clientCount: number
  onlineClientCount: number
}

export interface BusinessSession { userId: string; accessToken: string; refreshToken: string; accessExpiresAt?: number }

export interface UserAvatar { digest: string; contentType: string; size: number; updatedAt: string }

export type ProfileNameSource = 'enterprise' | 'user'
export type ProfileChangeSource = 'first-confirm' | 'user-edit' | 'enterprise-sync'
export interface UserProfile { displayName: string; department?: string; updatedAt: string }
export interface AccountProfile {
  userId: string
  username: string
  displayName?: string
  department?: string
  employeeNumber?: string
  updatedAt?: string
  nameSource?: ProfileNameSource
  confirmationRequired: boolean
  directoryConfigured: boolean
  enterpriseIdentity: boolean
}

const isForbiddenProfileChar = (code: number): boolean =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f)
  || code === 0x061c || code === 0x200b || code === 0x200e || code === 0x200f
  || (code >= 0x202a && code <= 0x202e) || code === 0x2060 || (code >= 0x2066 && code <= 0x2069)
  || code === 0xfeff

const isInvisibleProfileChar = (code: number): boolean =>
  code === 0x00ad || code === 0x034f || code === 0x115f || code === 0x1160
  || code === 0x17b4 || code === 0x17b5 || code === 0x180e
  || code === 0x200c || code === 0x200d || code === 0x2800 || code === 0x3164 || code === 0xffa0

export function isValidProfileText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== 'string' || value !== value.trim() || value.length < min || value.length > max) return false
  for (let i = 0; i < value.length; i++) {
    if (isForbiddenProfileChar(value.charCodeAt(i))) return false
  }
  if (min === 0) return true
  for (const char of value) {
    if (char.trim() && !isInvisibleProfileChar(char.codePointAt(0)!)) return true
  }
  return false
}

export function sanitizeProfileSeed(value: unknown, min: number, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  let cleaned = ''
  for (let i = 0; i < value.length; i++) {
    if (!isForbiddenProfileChar(value.charCodeAt(i))) cleaned += value[i]
  }
  let trimmed = cleaned.trim()
  if (trimmed.length > max) {
    let bounded = ''
    for (const char of trimmed) {
      if (bounded.length + char.length > max) break
      bounded += char
    }
    trimmed = bounded.trim()
  }
  return isValidProfileText(trimmed, min, max) ? trimmed : undefined
}

export interface DirectoryUser { id: string; username: string; avatarDigest?: string }
export interface EmployeeDirectoryUser extends DirectoryUser { employeeNumber: string; displayName?: string; department?: string }
export interface DeviceClaim { nodeId: string; userId: string; claimToken: string; expiresAt: number }
export interface DeviceClaimRecord { nodeId: string; userId: string; claimHash: string; expiresAt: number }
export interface AccountCommit {
  id: string
  operationId: string
  action: 'register' | 'login' | 'refresh' | 'logout' | 'issue-device-claim' | 'provision'
  actorId: string
  targetUserId?: string
  nodeId?: string
  version: string
  committedAt: string
}
export interface AccountManagementSnapshot { users: DirectoryUser[]; deviceClaims?: DeviceClaimRecord[]; commits?: { records: AccountCommit[]; total: number } }
export type DirectoryCommand = { action: 'users'; query?: string } | { action: 'lookup-users' | 'lookup-employees'; userIds: string[] }
  | { action: 'employee'; employeeNumber: string }
export function checkedDirectoryCommand(value: unknown): DirectoryCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid account directory command')
  const input = value as Record<string, unknown>
  if (input.action === 'users' && Object.keys(input).every(key => key === 'action' || key === 'query')
    && (input.query === undefined || typeof input.query === 'string' && input.query.length <= 128)) return { action: 'users', ...(input.query === undefined ? {} : { query: input.query }) }
  if ((input.action === 'lookup-users' || input.action === 'lookup-employees') && Object.keys(input).sort().join(',') === 'action,userIds'
    && Array.isArray(input.userIds) && input.userIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) return { action: input.action, userIds: [...input.userIds] }
  if (input.action === 'employee' && Object.keys(input).sort().join(',') === 'action,employeeNumber'
    && typeof input.employeeNumber === 'string' && input.employeeNumber === input.employeeNumber.trim() && input.employeeNumber.length >= 3 && input.employeeNumber.length <= 128) return { action: 'employee', employeeNumber: input.employeeNumber }
  throw new Error('invalid account directory command')
}


export { accountServiceCall } from './contract/service-call.js'

export interface AccountIdentitySnapshot { identity: AccountRequestIdentity | null; identityRevision: string }
export const accountIdentityState: import('@icode-teams/plugin-sdk/host/ui-types').UiStateRef<AccountIdentitySnapshot, { type: 'refresh' }> = { id: 'account-access.identity', version: 1 }
export const accountSessionRefreshRequested = 'teams-account-session-changed'
export const accountProfileChanged = 'teams-account-profile-changed'

export class AccountBoundUiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, options?: ErrorOptions) {
    super(message, options)
  }
}
export async function accountBoundUiCall(observation: import('@icode-teams/plugin-sdk/host/ui-types').BrowserObservation, identity: AccountRequestIdentity, componentId: string, input: unknown, signal: AbortSignal): Promise<unknown> {
  const expected = checkedIdentity(identity)
  const { response, value } = await observation.tracedJson<{ result?: unknown; error?: string; status?: unknown; code?: unknown }>('account-access.bound-ui-call', `/api/bundles/${encodeURIComponent(componentId)}/call-bound`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-icode-expected-identity': JSON.stringify(expected) }, body: JSON.stringify(input), signal,
  })
  signal.throwIfAborted()
  if (!response.ok) {
    const status = typeof value.status === 'number' && Number.isSafeInteger(value.status) && value.status >= 400 && value.status < 600 ? value.status : response.status
    const code = typeof value.code === 'string' && value.code ? value.code : undefined
    if (status === 401 && typeof window !== 'undefined') window.dispatchEvent(new Event(accountSessionRefreshRequested))
    throw new AccountBoundUiError(value.error ?? `Business request failed (${status})`, status, code, { cause: response })
  }
  if (!Object.hasOwn(value, 'result')) throw new Error('Business response is missing result')
  return value.result
}


export interface HisDirectoryConfig {
  provider: string
  tokenUrl: string
  personUrl: string
  appId: string
  tenantId: string
  subjectClaim: string
  employeeNumberClaim: string
  displayNameClaim: string
  departmentClaims?: string[]
  departmentClaim?: string
  timeoutMs: number
}
export const directoryDepartmentClaims = (config: HisDirectoryConfig): string[] => config.departmentClaims ?? (config.departmentClaim !== undefined ? [config.departmentClaim] : [])
export interface EnterpriseIdentityConfig {
  enterpriseId: string
  name: string
  sourceId: string
  login?: OAuthLoginConfig
  directory?: HisDirectoryConfig
}
export interface EnterpriseIdentityState {
  revision: number
  config: EnterpriseIdentityConfig | null
  canManage: boolean
  credentials: { login: boolean; directory: boolean }
}
export type EnterpriseIdentityCommand = { action: 'get' }
  | { action: 'save'; config: EnterpriseIdentityConfig; expectedRevision: number; operationId: string }
  | { action: 'check'; kind: 'login' | 'directory'; expectedRevision: number; employeeNumber?: string }

export interface EmployeeCandidate {
  id?: string
  username: string
  employeeNumber: string
  displayName?: string
  department?: string
  enterpriseSubject?: string
  directoryRevision?: number
}
export type EnterpriseEmployeeCommand = { action: 'employee.search'; employeeNumber: string }
  | { action: 'employee.ensure'; employeeNumber: string; expectedSubject: string; directoryRevision: number }
  | { action: 'enterprise-account.ensure'; domainAccount: string; expectedRevision: number }

const invalid = (): never => { throw Object.assign(new Error('Invalid enterprise identity configuration'), { status: 400 }) }
const record = (value: unknown): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? invalid() : value as Record<string, unknown>
const exact = (row: Record<string, unknown>, fields: string[]) => { if (Object.keys(row).some(key => !fields.includes(key))) invalid() }
const text = (value: unknown, max = 128): string => typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || [...value].some(char => char.charCodeAt(0) < 32) ? invalid() : value
export const enterpriseClaimPath = (value: unknown): string => {
  const path = text(value)
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(path) || path.includes('..') || path.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) invalid()
  return path
}
export const enterpriseEndpoint = (value: unknown): string => {
  const raw = text(value, 2048)
  let url: URL
  try { url = new URL(raw) } catch { return invalid() }
  if (url.username || url.password || url.hash || url.search || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) invalid()
  return raw
}
export function checkedEnterpriseIdentity(value: unknown): EnterpriseIdentityConfig {
  const row = record(value)
  exact(row, ['enterpriseId', 'name', 'sourceId', 'login', 'directory'])
  const enterpriseId = text(row.enterpriseId, 64), sourceId = text(row.sourceId, 64), name = text(row.name, 64)
  if (![enterpriseId, sourceId].every(id => /^[a-z0-9][a-z0-9-]*$/.test(id))) invalid()
  let login: OAuthLoginConfig | undefined, directory: HisDirectoryConfig | undefined
  if (row.login !== undefined) {
    const item = record(row.login)
    exact(item, ['name', 'clientId', 'authorizeUrl', 'exchangeUrl', 'userinfoUrl', 'userinfoMethod', 'callbackHost', 'scope', 'subjectClaims', 'displayNameClaims', 'employeeNumberClaim', 'departmentClaim'])
    if (!['get', 'post'].includes(String(item.userinfoMethod)) || item.callbackHost !== undefined && !['127.0.0.1', 'localhost'].includes(String(item.callbackHost))) invalid()
    const claims = (value: unknown, required: boolean) => {
      if (!Array.isArray(value) || value.length > 8 || required && !value.length) return invalid()
      return value.map(enterpriseClaimPath)
    }
    login = { name: text(item.name, 64), clientId: text(item.clientId, 256), authorizeUrl: enterpriseEndpoint(item.authorizeUrl), exchangeUrl: enterpriseEndpoint(item.exchangeUrl), userinfoUrl: enterpriseEndpoint(item.userinfoUrl), userinfoMethod: item.userinfoMethod as 'get' | 'post', subjectClaims: claims(item.subjectClaims, true), displayNameClaims: claims(item.displayNameClaims, false), ...(item.callbackHost ? { callbackHost: item.callbackHost as '127.0.0.1' | 'localhost' } : {}), ...(item.scope ? { scope: text(item.scope, 512) } : {}) }
    if (item.employeeNumberClaim !== undefined) login.employeeNumberClaim = enterpriseClaimPath(item.employeeNumberClaim)
    if (item.departmentClaim !== undefined) login.departmentClaim = enterpriseClaimPath(item.departmentClaim)
  }
  if (row.directory !== undefined) {
    const item = record(row.directory)
    exact(item, ['provider', 'tokenUrl', 'personUrl', 'appId', 'tenantId', 'subjectClaim', 'employeeNumberClaim', 'displayNameClaim', 'departmentClaims', 'departmentClaim', 'timeoutMs'])
    if (item.provider !== 'his' || !Number.isSafeInteger(item.timeoutMs) || Number(item.timeoutMs) < 100 || Number(item.timeoutMs) > 8000) invalid()
    const hasList = item.departmentClaims !== undefined, hasSingle = item.departmentClaim !== undefined
    if (hasList === hasSingle) return invalid()
    const departmentClaims = hasList ? item.departmentClaims : [item.departmentClaim]
    if (!Array.isArray(departmentClaims) || !departmentClaims.length || departmentClaims.length > 6 || departmentClaims.some(claim => typeof claim !== 'string' || !claim)) return invalid()
    directory = { provider: 'his', tokenUrl: enterpriseEndpoint(item.tokenUrl), personUrl: enterpriseEndpoint(item.personUrl), appId: text(item.appId, 256), tenantId: text(item.tenantId, 256), subjectClaim: enterpriseClaimPath(item.subjectClaim), employeeNumberClaim: enterpriseClaimPath(item.employeeNumberClaim), displayNameClaim: enterpriseClaimPath(item.displayNameClaim), ...(hasList ? { departmentClaims: departmentClaims.map(enterpriseClaimPath) } : { departmentClaim: enterpriseClaimPath(item.departmentClaim) }), timeoutMs: Number(item.timeoutMs) }
  }
  if (directory && !login) invalid()
  return { enterpriseId, sourceId, name, ...(login ? { login } : {}), ...(directory ? { directory } : {}) }
}
export function checkedEnterpriseCommand(value: unknown): EnterpriseIdentityCommand {
  const row = record(value)
  if (row.action === 'get') { exact(row, ['action']); return { action: 'get' } }
  if (row.action === 'save') {
    exact(row, ['action', 'config', 'expectedRevision', 'operationId'])
    if (!Number.isSafeInteger(row.expectedRevision) || Number(row.expectedRevision) < 0 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(String(row.operationId))) invalid()
    return { action: 'save', config: checkedEnterpriseIdentity(row.config), expectedRevision: Number(row.expectedRevision), operationId: String(row.operationId) }
  }
  if (row.action === 'check') {
    exact(row, ['action', 'kind', 'expectedRevision', 'employeeNumber'])
    if (!['login', 'directory'].includes(String(row.kind)) || !Number.isSafeInteger(row.expectedRevision) || Number(row.expectedRevision) < 1) invalid()
    if (row.kind === 'directory' && row.employeeNumber === undefined || row.kind === 'login' && row.employeeNumber !== undefined) invalid()
    return { action: 'check', kind: row.kind as 'login' | 'directory', expectedRevision: Number(row.expectedRevision), ...(row.employeeNumber === undefined ? {} : { employeeNumber: text(row.employeeNumber) }) }
  }
  return invalid()
}

export interface SessionRotation { operationId: string; nextAccessToken: string; nextRefreshToken: string }
export interface SessionRotationResult { operationId: string; userId: string; accessExpiresAt: number }

export type { ApiTokenScopeMetadata }
export const apiTokenPrefix = 'ict_' as const
export type ApiTokenScope = string
export const apiTokenMaxScopes = 32 as const
export const apiTokenMaxExpiryDays = 365 as const

export interface ApiTokenSummary {
  id: string
  userId: string
  createdByUsername?: string
  createdByDisplayName?: string
  name: string
  tokenPrefix: string
  projectId: string
  scopes: ApiTokenScope[]
  expiresAt: string
  revokedAt: string | null
  lastUsedAt: string | null
  createdAt: string
}

export interface ApiTokenCreated extends ApiTokenSummary {
  token: string
}

export type ApiTokenCommand =
  | { action: 'api-token.scopes' }
  | { action: 'api-token.create'; name: string; projectId: string; scopes: ApiTokenScope[]; expiresInDays: number }
  | { action: 'api-token.list'; projectId?: string }
  | { action: 'api-token.revoke'; tokenId: string }
  | { action: 'api-token.project-list'; projectId: string }
  | { action: 'api-token.project-revoke'; projectId: string; tokenId: string }

const API_TOKEN_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const API_TOKEN_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

export function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return isValidApiTokenScopeId(value)
}

export function checkedApiTokenCommand(value: unknown): ApiTokenCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('invalid api token command'), { status: 400 })
  }
  const row = value as Record<string, unknown>
  if (row.action === 'api-token.scopes') {
    if (Object.keys(row).join(',') !== 'action') {
      throw Object.assign(new Error('invalid api-token.scopes fields'), { status: 400 })
    }
    return { action: 'api-token.scopes' }
  }
  if (row.action === 'api-token.create') {
    if (Object.keys(row).sort().join(',') !== 'action,expiresInDays,name,projectId,scopes') {
      throw Object.assign(new Error('invalid api-token.create fields'), { status: 400 })
    }
    if (typeof row.name !== 'string') throw Object.assign(new Error('invalid api token name'), { status: 400 })
    const name = row.name.trim()
    if (!isValidProfileText(name, 1, 128)) throw Object.assign(new Error('invalid api token name'), { status: 400 })
    if (typeof row.projectId !== 'string' || !API_TOKEN_PROJECT_ID_RE.test(row.projectId)) {
      throw Object.assign(new Error('invalid api token projectId'), { status: 400 })
    }
    if (!Array.isArray(row.scopes) || row.scopes.length < 1 || row.scopes.length > apiTokenMaxScopes || !row.scopes.every(isApiTokenScope)) {
      throw Object.assign(new Error('invalid api token scopes'), { status: 400 })
    }
    const scopes = [...new Set(row.scopes)].sort() as ApiTokenScope[]
    if (!Number.isSafeInteger(row.expiresInDays) || (row.expiresInDays as number) < 1 || (row.expiresInDays as number) > apiTokenMaxExpiryDays) {
      throw Object.assign(new Error(`expiresInDays must be an integer between 1 and ${apiTokenMaxExpiryDays}`), { status: 400 })
    }
    return { action: 'api-token.create', name, projectId: row.projectId, scopes, expiresInDays: row.expiresInDays as number }
  }
  if (row.action === 'api-token.list') {
    if (Object.keys(row).some(key => key !== 'action' && key !== 'projectId')) {
      throw Object.assign(new Error('invalid api-token.list fields'), { status: 400 })
    }
    if (row.projectId !== undefined && (typeof row.projectId !== 'string' || !API_TOKEN_PROJECT_ID_RE.test(row.projectId))) {
      throw Object.assign(new Error('invalid api token projectId'), { status: 400 })
    }
    return { action: 'api-token.list', ...(row.projectId !== undefined ? { projectId: row.projectId } : {}) }
  }
  if (row.action === 'api-token.revoke') {
    if (Object.keys(row).sort().join(',') !== 'action,tokenId' || typeof row.tokenId !== 'string' || !API_TOKEN_UUID_RE.test(row.tokenId)) {
      throw Object.assign(new Error('invalid api-token.revoke fields'), { status: 400 })
    }
    return { action: 'api-token.revoke', tokenId: row.tokenId }
  }
  if (row.action === 'api-token.project-list') {
    if (Object.keys(row).sort().join(',') !== 'action,projectId' || typeof row.projectId !== 'string' || !API_TOKEN_PROJECT_ID_RE.test(row.projectId)) {
      throw Object.assign(new Error('invalid api-token.project-list fields'), { status: 400 })
    }
    return { action: 'api-token.project-list', projectId: row.projectId }
  }
  if (row.action === 'api-token.project-revoke') {
    if (
      Object.keys(row).sort().join(',') !== 'action,projectId,tokenId'
      || typeof row.projectId !== 'string' || !API_TOKEN_PROJECT_ID_RE.test(row.projectId)
      || typeof row.tokenId !== 'string' || !API_TOKEN_UUID_RE.test(row.tokenId)
    ) {
      throw Object.assign(new Error('invalid api-token.project-revoke fields'), { status: 400 })
    }
    return { action: 'api-token.project-revoke', projectId: row.projectId, tokenId: row.tokenId }
  }
  throw Object.assign(new Error('unsupported api token command'), { status: 400 })
}

export const ROLE_CAPABILITY_EXTENSION_POINT = 'workspace.role-capabilities' as const
export const ROLE_CAPABILITY_EXTENSION_VERSION = 1 as const

export interface RoleCapabilityDeclaration {
  readonly id: string
  readonly domain: string
  readonly title: string
  readonly defaultMember?: boolean
  readonly description?: string
}

export interface DeclarativeRoleGrant {
  readonly grantId: string
  readonly granteeKind: 'team' | 'user'
  readonly granteeId: string
  readonly roleIds: readonly string[]
  readonly grantedBy: string
  readonly createdAt: string
  readonly updatedAt: string
}

const ROLE_CAPABILITY_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/

export function isValidRoleCapabilityKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && ROLE_CAPABILITY_PATTERN.test(value)
}

export function checkedRoleCapabilityDeclaration(value: unknown): RoleCapabilityDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('invalid role capability declaration'), { status: 400 })
  }
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!['id', 'domain', 'title', 'defaultMember', 'description'].includes(key)) {
      throw Object.assign(new Error(`unknown role capability field: ${key}`), { status: 400 })
    }
  }
  if (!isValidRoleCapabilityKey(raw.id)) {
    throw Object.assign(new Error('invalid role capability id'), { status: 400 })
  }
  if (typeof raw.domain !== 'string' || !raw.domain.trim() || raw.domain !== raw.domain.trim() || raw.domain.length > 64) {
    throw Object.assign(new Error('invalid role capability domain'), { status: 400 })
  }
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title !== raw.title.trim() || raw.title.length > 128) {
    throw Object.assign(new Error('invalid role capability title'), { status: 400 })
  }
  if (raw.defaultMember !== undefined && typeof raw.defaultMember !== 'boolean') {
    throw Object.assign(new Error('invalid role capability defaultMember'), { status: 400 })
  }
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 256 || raw.description.includes('\0'))) {
    throw Object.assign(new Error('invalid role capability description'), { status: 400 })
  }
  return {
    id: raw.id,
    domain: raw.domain,
    title: raw.title,
    ...(raw.defaultMember !== undefined ? { defaultMember: raw.defaultMember } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
  }
}

export function resolveDeclarativeCapabilities(input: {
  readonly defaultCapabilities: readonly string[]
  readonly roleCapabilitiesByRoleId: ReadonlyMap<string, readonly string[]>
  readonly assignedRoleIds: readonly string[]
  readonly isOwner?: boolean
  readonly allDeclaredCapabilities?: readonly string[]
}): string[] {
  const granted = new Set<string>(input.defaultCapabilities)
  if (input.isOwner && input.allDeclaredCapabilities) {
    for (const cap of input.allDeclaredCapabilities) granted.add(cap)
  }
  for (const roleId of input.assignedRoleIds) {
    const caps = input.roleCapabilitiesByRoleId.get(roleId)
    if (!caps) continue
    for (const cap of caps) granted.add(cap)
  }
  return [...granted].sort()
}
