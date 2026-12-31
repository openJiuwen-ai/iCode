// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initialTables } from './initial-tables.js'
import { store } from './store.js'
import { avatarMaxBytes, createAvatarCommands, createAvatarQueue } from './avatar-commands.js'
import { storeAvatar, waitForAvatar, checkAvatarQuota } from './avatar-storage.js'
import { AuthenticationAdmission } from './authentication-admission.js'
import { enterpriseDdl, EnterpriseIdentityStore } from './enterprise-identity.js'
import { apiTokenDdl, authorizeApiToken, handleApiTokenCommand, isApiTokenCredential } from './api-tokens.js'
import type { RuntimeConfigValues } from '@icode-teams/plugin-sdk/host'
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'

import type { BusinessPrincipal, PluginCaller, PluginDatabase, PluginDatabaseTransaction, PluginQueryResult, ServerAuthorization, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedEnterpriseIdentity, enterpriseClaimPath, isValidProfileText, sanitizeProfileSeed, type EmployeeCandidate } from '../contract.js'
import type { AccountProfile, AccountServerCommand, AccountCommit, AccountManagementSnapshot, BusinessSession, SessionRotationResult, DeviceClaim, DeviceClaimRecord, LoginMethod, OAuthLoginConfig, ProfileChangeSource, ProfileNameSource, UserAvatar, UserProfile } from '../contract.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const componentId = 'account-access-server'
interface User { id: string; username: string; passwordSalt?: string; passwordHash?: string; externalId?: string; avatar?: UserAvatar; profile?: UserProfile; profileConfirmedAt?: string; profileNameSource?: ProfileNameSource }
interface Session { userId: string; accessHash: string; refreshHash: string; accessExpiresAt: number; refreshExpiresAt: number }
interface AccountCommitRecord extends AccountCommit { revision: number }
interface State { users: User[]; sessions: Session[]; deviceClaims?: DeviceClaimRecord[]; commits?: AccountCommitRecord[] }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid account command')
  return value as Record<string, unknown>
}
const text = (value: unknown, max: number): string => {
  if (typeof value !== 'string' || !value || value.length > max) return fail(400, 'invalid account field')
  return value
}
const accessTtl = 15 * 60_000
const refreshTtl = 30 * 24 * 60 * 60_000

const checkedOAuthLogin = (value: unknown): OAuthLoginConfig => {
  if (!value || typeof value !== 'object') throw new Error('invalid oauth login store')
  const config = value as OAuthLoginConfig
  if (typeof config.name !== 'string' || !config.name || config.name.length > 64) throw new Error('invalid oauth login store')
  if (typeof config.clientId !== 'string' || !config.clientId || config.clientId.length > 256) throw new Error('invalid oauth login store')
  if (config.userinfoMethod !== 'get' && config.userinfoMethod !== 'post') throw new Error('invalid oauth login store')
  if (config.callbackHost !== undefined && config.callbackHost !== '127.0.0.1' && config.callbackHost !== 'localhost') throw new Error('invalid oauth login store')
  if (config.scope !== undefined && (typeof config.scope !== 'string' || config.scope.length > 512)) throw new Error('invalid oauth login store')
  for (const url of [config.authorizeUrl, config.exchangeUrl, config.userinfoUrl]) {
    const parsed = typeof url === 'string' ? new URL(url) : undefined
    if (!parsed || parsed.username || parsed.password || parsed.hash || parsed.search
      || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)))) throw new Error('invalid oauth login store')
  }
  for (const path of [config.employeeNumberClaim, config.departmentClaim]) if (path !== undefined) enterpriseClaimPath(path)
  const claims = [...(Array.isArray(config.subjectClaims) ? config.subjectClaims : []), ...(Array.isArray(config.displayNameClaims) ? config.displayNameClaims : [])]
  if (!Array.isArray(config.subjectClaims) || config.subjectClaims.length < 1 || config.subjectClaims.length > 8
    || !Array.isArray(config.displayNameClaims) || config.displayNameClaims.length > 8
    || claims.some(claim => typeof claim !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(claim) || claim.includes('..'))) throw new Error('invalid oauth login store')
  return config
}

const claim = (value: unknown, paths: string[]): string | undefined => {
  for (const path of paths) {
    let current: unknown = value
    for (const segment of path.split('.')) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) { current = undefined; break }
      current = (current as Record<string, unknown>)[segment]
    }
    if (typeof current === 'string' && current) return current
    if (typeof current === 'number' && Number.isFinite(current)) return String(current)
  }
  return undefined
}

async function idpRequest(url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal }): Promise<{ status: number; body: unknown }> {
  const parsed = new URL(url)
  if (parsed.username || parsed.password || parsed.hash || parsed.search
    || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)))) fail(500, 'oauth login endpoint must be HTTPS or a local test origin')
  const response = await fetch(url, { method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}), signal: init.signal, redirect: 'error' })
  if (!response.body) return fail(502, 'oauth login endpoint returned no body')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1_048_576) { await reader.cancel(); fail(502, 'oauth login response exceeds 1 MiB') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const raw = Buffer.concat(chunks).toString('utf8')
  try {
    return { status: response.status, body: raw ? JSON.parse(raw) : undefined }
  } catch {
    return { status: response.status, body: raw }
  }
}

const ddl = [
  `CREATE TABLE IF NOT EXISTS account_access.users (
     id uuid PRIMARY KEY,
     username varchar(64) NOT NULL CHECK (username ~ '^[A-Za-z0-9_.-]{3,64}$'),
     password_salt char(32),
     password_hash char(64) CHECK (password_hash IS NULL OR char_length(password_hash) = 64),
     external_id varchar(128) CHECK (external_id IS NULL OR char_length(external_id) >= 3),
     created_at timestamptz NOT NULL,
     CONSTRAINT account_users_one_credential CHECK (
       (password_salt IS NOT NULL AND password_hash IS NOT NULL AND external_id IS NULL)
       OR (password_salt IS NULL AND password_hash IS NULL AND external_id IS NOT NULL)
     )
   )`,
  `ALTER TABLE account_access.users ADD COLUMN IF NOT EXISTS avatar jsonb`,
  `ALTER TABLE account_access.users ADD COLUMN IF NOT EXISTS profile jsonb`,
  `ALTER TABLE account_access.users ADD COLUMN IF NOT EXISTS profile_confirmed_at timestamptz`,
  `ALTER TABLE account_access.users ADD COLUMN IF NOT EXISTS profile_name_source text CHECK (profile_name_source IS NULL OR profile_name_source IN ('enterprise', 'user'))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON account_access.users (lower(username))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_external_id ON account_access.users (external_id)`,
  `CREATE TABLE IF NOT EXISTS account_access.sessions (
     access_hash char(64) PRIMARY KEY,
     refresh_hash char(64) NOT NULL UNIQUE,
     user_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
     access_expires_at timestamptz NOT NULL,
     refresh_expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON account_access.sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS account_access.session_rotations (
     previous_refresh_hash char(64) PRIMARY KEY,
     operation_id uuid NOT NULL UNIQUE,
     next_access_hash char(64) NOT NULL UNIQUE REFERENCES account_access.sessions(access_hash) ON DELETE CASCADE,
     expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS session_rotations_expiry ON account_access.session_rotations(expires_at)`,
  `CREATE TABLE IF NOT EXISTS account_access.device_claims (
     user_id uuid PRIMARY KEY REFERENCES account_access.users(id) ON DELETE CASCADE,
     node_id uuid NOT NULL,
     claim_hash char(64) NOT NULL,
     expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS device_claims_lookup ON account_access.device_claims (node_id, claim_hash)`,
  `CREATE TABLE IF NOT EXISTS account_access.account_commits (
     id uuid PRIMARY KEY,
     operation_id varchar(128) NOT NULL,
     action text NOT NULL CHECK (action IN ('register', 'login', 'refresh', 'logout', 'issue-device-claim')),
     actor_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
     node_id uuid,
     revision bigint NOT NULL UNIQUE,
     version varchar(128) NOT NULL,
     committed_at timestamptz NOT NULL,
     CONSTRAINT account_commits_node_only_for_claim CHECK ((action = 'issue-device-claim') = (node_id IS NOT NULL))
   )`,
  `CREATE TABLE IF NOT EXISTS account_access.oauth_login_config (
     singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
     name varchar(64) NOT NULL,
     client_id varchar(256) NOT NULL,
     authorize_url text NOT NULL,
     exchange_url text NOT NULL,
     userinfo_url text NOT NULL,
     userinfo_method text NOT NULL CHECK (userinfo_method IN ('get', 'post')),
     callback_host text CHECK (callback_host IS NULL OR callback_host IN ('127.0.0.1', 'localhost')),
     scope text,
     subject_claims text[] NOT NULL CHECK (cardinality(subject_claims) BETWEEN 1 AND 8),
     display_name_claims text[] NOT NULL CHECK (cardinality(display_name_claims) <= 8)
   )`,
  `ALTER TABLE account_access.account_commits DROP CONSTRAINT IF EXISTS account_commits_action_check, ADD CONSTRAINT account_commits_action_check CHECK(action IN ('register','login','refresh','logout','issue-device-claim','provision'))`,
  `ALTER TABLE account_access.account_commits ADD COLUMN IF NOT EXISTS target_user_id uuid REFERENCES account_access.users(id) ON DELETE CASCADE`,
]

const rows = (result: PluginQueryResult): Record<string, unknown>[] => {
  if (!Array.isArray(result.rows)) throw new Error('invalid account store response')
  return result.rows
}
const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)
const epoch = (value: unknown, error: string): number => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(error)
  return value.getTime()
}
const isoDate = (value: unknown, error: string): string => new Date(epoch(value, error)).toISOString()
const revisionValue = (value: unknown): number => {
  const revision = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(revision)) throw new Error('invalid account commit history')
  return revision
}

const validUserProfile = (profile: unknown): profile is UserProfile => {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return false
  const record = profile as Record<string, unknown>
  if (Object.keys(record).some(key => !['displayName', 'department', 'updatedAt'].includes(key))) return false
  return isValidProfileText(record.displayName, 1, 64)
    && (record.department === undefined || isValidProfileText(record.department, 0, 128))
    && typeof record.updatedAt === 'string' && Number.isFinite(Date.parse(record.updatedAt))
}
const resolvedProfile = (user: User, enterpriseProfile?: { display_name: string | null; department: string | null }) => {
  const displayName = user.profile?.displayName ?? (enterpriseProfile?.display_name || undefined)
  const department = user.profile?.department !== undefined
    ? (user.profile.department || undefined)
    : (enterpriseProfile?.department || undefined)
  return {
    ...(displayName ? { displayName } : {}),
    ...(department ? { department } : {}),
  }
}
type EnterpriseProfileRow = { subject?: string | null; display_name: string | null; department: string | null; employee_number: string | null }
type LegacyAccountProfile = Omit<AccountProfile, 'confirmationRequired' | 'directoryConfigured' | 'enterpriseIdentity' | 'nameSource'>
const accountProfile = (user: User, enterpriseProfile: EnterpriseProfileRow | undefined, directoryConfigured: boolean, marks = true): AccountProfile | LegacyAccountProfile => {
  const base = {
    userId: user.id,
    username: user.username,
    ...resolvedProfile(user, enterpriseProfile),
    ...(enterpriseProfile?.employee_number ? { employeeNumber: enterpriseProfile.employee_number } : {}),
    ...(user.profile?.updatedAt ? { updatedAt: user.profile.updatedAt } : {}),
  }
  if (!marks) return base
  return {
    ...base,
    ...(user.profileNameSource ? { nameSource: user.profileNameSource } : {}),
    confirmationRequired: user.profileConfirmedAt === undefined,
    directoryConfigured,
    enterpriseIdentity: Boolean(user.externalId || enterpriseProfile?.subject),
  }
}
type ProfileDiff = Record<string, { from: string; to: string }>
const profileChanges = (before: { displayName?: string; department?: string }, after: { displayName?: string; department?: string }): ProfileDiff => {
  const changes: ProfileDiff = {}
  if ((before.displayName ?? '') !== (after.displayName ?? '')) changes.displayName = { from: before.displayName ?? '', to: after.displayName ?? '' }
  if ((before.department ?? '') !== (after.department ?? '')) changes.department = { from: before.department ?? '', to: after.department ?? '' }
  return changes
}
const recordProfileChange = async (tx: PluginDatabaseTransaction, userId: string, actorId: string, source: ProfileChangeSource, changes: ProfileDiff, at: string) => {
  if (!Object.keys(changes).length) return
  await store(tx).query('recordChanges',
    [randomUUID(), userId, actorId, source, JSON.stringify(changes), new Date(at)])
}

async function loadState(db: PluginDatabaseTransaction): Promise<State> {
  const users = rows(await store(db).query('users')).map(row => ({
    id: row.id, username: row.username,
    ...(row.avatar === null ? {} : { avatar: row.avatar as UserAvatar }),
    ...(row.profile === null ? {} : { profile: row.profile as UserProfile }),
    ...(row.profile_confirmed_at === null ? {} : { profileConfirmedAt: isoDate(row.profile_confirmed_at, 'invalid account store') }),
    ...(row.profile_name_source === null ? {} : { profileNameSource: row.profile_name_source as ProfileNameSource }),
    ...(row.password_salt === null ? {} : { passwordSalt: row.password_salt as string }),
    ...(row.password_hash === null ? {} : { passwordHash: row.password_hash as string }),
    ...(row.external_id === null ? {} : { externalId: row.external_id as string }),
  })) as User[]
  const userIds = new Set(users.map(user => user.id))
  if (users.some(user => !user || !uuid(user.id) || typeof user.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(user.username)
    || !(user.externalId !== undefined
      ? typeof user.externalId === 'string' && user.externalId.length >= 3 && user.externalId.length <= 128 && user.passwordHash === undefined && user.passwordSalt === undefined
      : typeof user.passwordSalt === 'string' && /^[a-f0-9]{32}$/.test(user.passwordSalt) && typeof user.passwordHash === 'string' && /^[a-f0-9]{64}$/.test(user.passwordHash)))
    || users.some(user => user.avatar !== undefined && (!user.avatar || typeof user.avatar.digest !== 'string' || !/^[a-f0-9]{64}$/.test(user.avatar.digest)
      || typeof user.avatar.contentType !== 'string' || !/^image\/(?:png|jpeg|gif|webp)$/.test(user.avatar.contentType)
      || !Number.isSafeInteger(user.avatar.size) || user.avatar.size <= 0 || user.avatar.size > avatarMaxBytes
      || typeof user.avatar.updatedAt !== 'string' || !Number.isFinite(Date.parse(user.avatar.updatedAt))))
    || users.some(user => user.profile !== undefined && !validUserProfile(user.profile))
    || users.some(user => user.profileNameSource !== undefined && user.profileNameSource !== 'enterprise' && user.profileNameSource !== 'user')
    || users.some(user => (user.profileConfirmedAt !== undefined || user.profileNameSource !== undefined) && user.profile === undefined)
    || userIds.size !== users.length
    || new Set(users.map(user => user.username.toLowerCase())).size !== users.length
    || new Set(users.filter(user => user.externalId !== undefined).map(user => user.externalId)).size !== users.filter(user => user.externalId !== undefined).length) throw new Error('invalid account store')
  const sessions = rows(await store(db).query('sessions')).map(row => ({
    userId: row.user_id as string,
    accessHash: row.access_hash as string,
    refreshHash: row.refresh_hash as string,
    accessExpiresAt: epoch(row.access_expires_at, 'invalid account store'),
    refreshExpiresAt: epoch(row.refresh_expires_at, 'invalid account store'),
  })) as Session[]
  if (sessions.some(session => !session || !userIds.has(session.userId)
    || ![session.accessHash, session.refreshHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    || ![session.accessExpiresAt, session.refreshExpiresAt].every(time => typeof time === 'number' && Number.isFinite(time)))
    || new Set(sessions.map(session => session.accessHash)).size !== sessions.length
    || new Set(sessions.map(session => session.refreshHash)).size !== sessions.length) throw new Error('invalid account store')
  const claimRows = rows(await store(db).query('claims'))
  const deviceClaims = claimRows.length ? claimRows.map(row => ({
    nodeId: row.node_id as string, userId: row.user_id as string,
    claimHash: row.claim_hash as string,
    expiresAt: epoch(row.expires_at, 'invalid device claim store'),
  })) as DeviceClaimRecord[] : undefined
  if (deviceClaims !== undefined && (deviceClaims.some(claim => !claim || !userIds.has(claim.userId)
    || !uuid(claim.nodeId)
    || typeof claim.claimHash !== 'string' || !/^[a-f0-9]{64}$/.test(claim.claimHash) || typeof claim.expiresAt !== 'number' || !Number.isFinite(claim.expiresAt))
    || new Set(deviceClaims.map(claim => claim.userId)).size !== deviceClaims.length)) throw new Error('invalid device claim store')
  const commitRows = rows(await store(db).query('commits'))
  const commits = commitRows.length ? commitRows.map(row => ({
    id: row.id, operationId: row.operation_id, action: row.action, actorId: row.actor_id,
    ...(row.node_id === null ? {} : { nodeId: row.node_id as string }),
    ...(row.target_user_id === null ? {} : { targetUserId: row.target_user_id as string }),
    revision: revisionValue(row.revision), version: row.version,
    committedAt: isoDate(row.committed_at, 'invalid account commit history'),
  })) as AccountCommitRecord[] : undefined
  if (commits !== undefined && (!Array.isArray(commits) || commits.some(commit => !commit || !uuid(commit.id) || !userIds.has(commit.actorId)
    || typeof commit.operationId !== 'string' || !commit.operationId || commit.operationId.length > 128
    || !['register', 'login', 'refresh', 'logout', 'issue-device-claim', 'provision'].includes(commit.action)
    || (commit.action === 'provision' ? commit.targetUserId === undefined || !uuid(commit.targetUserId) || !userIds.has(commit.targetUserId) : commit.targetUserId !== undefined)
    || (commit.action === 'issue-device-claim' ? !uuid(commit.nodeId) : commit.nodeId !== undefined)
    || typeof commit.version !== 'string' || !commit.version || commit.version.length > 128
    || typeof commit.committedAt !== 'string' || !Number.isFinite(Date.parse(commit.committedAt)))
    || new Set(commits.map(commit => commit.id)).size !== commits.length
    || commits.some(commit => commit.revision < 1))) throw new Error('invalid account commit history')
  return { users, sessions, ...(deviceClaims ? { deviceClaims } : {}), ...(commits ? { commits } : {}) }
}

async function loadOauthLogin(db: Pick<PluginDatabase, 'query' | 'schema' | 'dialect'>): Promise<OAuthLoginConfig | undefined> {
  const stored = rows(await store(db).query('loginConfig'))
  if (!stored.length) return undefined
  if (stored.length > 1) throw new Error('invalid oauth login store')
  const row = stored[0]
  return checkedOAuthLogin({
    name: row.name, clientId: row.client_id,
    authorizeUrl: row.authorize_url, exchangeUrl: row.exchange_url, userinfoUrl: row.userinfo_url,
    userinfoMethod: row.userinfo_method as 'get' | 'post',
    ...(row.callback_host === null ? {} : { callbackHost: row.callback_host as '127.0.0.1' | 'localhost' }),
    ...(row.scope === null ? {} : { scope: row.scope as string }),
    subjectClaims: row.subject_claims as string[], displayNameClaims: row.display_name_claims as string[],
    ...(row.employee_number_claim === null ? {} : { employeeNumberClaim: row.employee_number_claim as string }),
    ...(row.department_claim === null ? {} : { departmentClaim: row.department_claim as string }),
  })
}

export default async function accountAccess(ctx: Context, config: ServerPluginConfig) {
  const db = config.database
  if (!db) throw new Error('account-access-server requires the host plugin database')
  for (const statement of db.dialect === 'postgres' ? [...ddl, ...enterpriseDdl, ...apiTokenDdl] : initialTables(db)) await db.query(statement)
  const enterprise = new EnterpriseIdentityStore(db, loadOauthLogin)
  const profilesByUser = async (users: readonly User[]) => {
    const profiles = await enterprise.profiles(users.map(user => user.id))
    return new Map(profiles.map(profile => [profile.user_id, profile]))
  }
  await enterprise.read()
  const readState = (signal?: AbortSignal) => db.transaction(async transaction => {
    return loadState(transaction)
  }, { signal, readOnlySnapshot: true })
  await readState()
  await loadOauthLogin(db)
  let writes = Promise.resolve()
  interface Statement { sql: import('./store.js').Command; params?: unknown[]; expectRows?: number }
  type Change = { replay?: boolean; actorId: string; nodeId?: string; targetUserId?: string; result: BusinessSession | SessionRotationResult | DeviceClaim | EmployeeCandidate | { ok: true }; statements: Statement[] }
  const change = (action: AccountCommit['action'], work: (candidate: State, transaction: PluginDatabaseTransaction) => Change | null | Promise<Change | null>) => ctx.observe.run(
    `accounts.${action}`, { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server' }, async operation => {
      const preceding = writes
      let release!: () => void
      writes = new Promise<void>(resolve => { release = resolve })
      await preceding
      try {
        const committed = await db.transaction(async transaction => {
          await store(transaction).query('lockAccounts')
          const candidate = await loadState(transaction)
          const changed = await work(candidate, transaction)
          if (changed === null) return null
          if (changed.replay) return { result: changed.result, commit: undefined }
          const commit: Omit<AccountCommitRecord, 'revision'> = { id: randomUUID(), operationId: operation.id, action, actorId: changed.actorId,
            ...(changed.nodeId ? { nodeId: changed.nodeId } : {}), ...(changed.targetUserId ? { targetUserId: changed.targetUserId } : {}), version, committedAt: new Date().toISOString() }
          for (const item of changed.statements) {
            const result = await store(transaction).query(item.sql, item.params)
            if (item.expectRows !== undefined && result.rowCount !== item.expectRows) return fail(401, 'invalid refresh token')
          }
          const inserted = await store(transaction).query('appendCommit',
            [commit.id, commit.operationId, commit.action, commit.actorId, commit.nodeId ?? null, commit.version, new Date(commit.committedAt), commit.targetUserId ?? null])
          revisionValue((rows(inserted)[0] as { revision?: unknown } | undefined)?.revision)
          return { commit, result: changed.result }
        })
        if (committed === null) return { ok: true }
        const { commit } = committed
        if (!commit) return committed.result
        operation.result({ outcome: 'committed', commitId: commit.id, actorId: commit.actorId, action })
        return committed.result
      } finally { release() }
    },
  )
  const ensureEnterpriseUser = async (candidate: State, tx: PluginDatabaseTransaction, subject: string): Promise<User> => {
    const existing = candidate.users.find(item => item.externalId === subject)
    if (existing) return existing
    const username = /^[A-Za-z0-9_.-]{3,64}$/.test(subject) ? subject : `ext-${digest(subject).slice(0, 24)}`
    if (candidate.users.some(item => item.username.toLowerCase() === username.toLowerCase())) return fail(409, `username ${username} is already used by another account; the external identity was not linked`)
    const user = { id: randomUUID(), username, externalId: subject }
    candidate.users.push(user)
    await store(tx).query('createExternalUser', [user.id,user.username,subject,new Date()])
    return user
  }
  const authentication = new AuthenticationAdmission()
  const authenticate = async (credential?: string, signal?: AbortSignal): Promise<BusinessPrincipal> => {
    if (!credential || credential.length > 256) return fail(401, 'invalid business session')
    return authentication.run(async()=>{
      const sessions = rows(await store(db).query('authorize', [digest(credential)], {signal}))
      if (!sessions.length) return fail(401, 'invalid business session')
      return { subject: sessions[0].user_id as string }
    },signal)
  }
  const issue = (candidate: State, userId: string, proposed?: { accessToken: string; refreshToken: string }): { session: BusinessSession; refreshExpiresAt: number; statements: Statement[] } => {
    const accessToken = proposed?.accessToken ?? randomBytes(32).toString('base64url')
    const refreshToken = proposed?.refreshToken ?? randomBytes(32).toString('base64url')
    const accessExpiresAt = Date.now() + accessTtl
    const refreshExpiresAt = Date.now() + refreshTtl
    candidate.sessions = candidate.sessions.filter(session => session.refreshExpiresAt > Date.now())
    candidate.sessions.push({ userId, accessHash: digest(accessToken), refreshHash: digest(refreshToken), accessExpiresAt, refreshExpiresAt })
    return { session: { userId, accessToken, refreshToken, accessExpiresAt }, refreshExpiresAt, statements: [
      { sql: 'purgeSessions' },
      { sql: 'issueSession',
        params: [digest(accessToken), digest(refreshToken), userId, new Date(accessExpiresAt), new Date(refreshExpiresAt)] },
    ] }
  }
  const inAvatarQueue = createAvatarQueue()
  const setAvatar = (userId: string, avatar: UserAvatar, bytes: Uint8Array, signal: AbortSignal) => ctx.observe.run(
    'accounts.avatar-set', { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server', actorId: userId }, async operation => {
      return inAvatarQueue(signal, async signal => {
        const storage = config.objectStorage
        if (!storage) return fail(503, 'avatar storage is not configured on this Service')
        checkAvatarQuota((await readState(signal)).users, userId, avatar)
        await storeAvatar(storage, avatar, bytes, signal)
        let previousDigest: string | undefined
        const previousWrite = writes
        let releaseState!: () => void
        const stateGate = new Promise<void>(resolve => { releaseState = resolve })
        writes = previousWrite.then(() => stateGate)
        try {
          await waitForAvatar(previousWrite, signal)
          signal.throwIfAborted()
          await db.transaction(async transaction => {
            await store(transaction).query('lockAccounts')
            signal.throwIfAborted()
            const candidate = await loadState(transaction)
            const user = candidate.users.find(item => item.id === userId)
            if (!user) return fail(401, 'invalid business identity')
            checkAvatarQuota(candidate.users, userId, avatar)
            previousDigest = user.avatar?.digest
            signal.throwIfAborted()
            await store(transaction).query('saveAvatar', [userId, JSON.stringify(avatar)])
          }, { signal })
        } finally { releaseState() }
        operation.result({ outcome: 'avatar-updated', actorId: userId, digest: avatar.digest, previousDigest })
        return { ok: true as const, userId, avatar }
      })
    },
  )
  const avatarCommands = createAvatarCommands({ snapshot: readState, queue: inAvatarQueue, storage: config.objectStorage, save: setAvatar })

  ctx.provide(componentId, {
    version, health: () => true,
    async managementSnapshot(): Promise<AccountManagementSnapshot> {
      const state = await readState()
      return { users: state.users.map(({ id, username, avatar }) => ({ id, username, ...(avatar ? { avatarDigest: avatar.digest } : {}) })), ...(state.commits ? { commits: { records: state.commits.slice(-100).map(({ id, operationId, action, actorId, targetUserId, nodeId, version, committedAt }) => ({ id, operationId, action, actorId, ...(targetUserId ? { targetUserId } : {}), ...(nodeId ? { nodeId } : {}), version, committedAt })), total: state.commits.length } } : {}), ...(state.deviceClaims ? { deviceClaims: state.deviceClaims.filter(claim => claim.expiresAt > Date.now()).map(claim => ({ ...claim })) } : {}) }
    },
    async configure(values: RuntimeConfigValues) {
      if (Object.keys(values).length && Object.keys(values).every(key => ['enterpriseAdministratorUserIds', 'enterpriseIdentity'].includes(key))) {
        let identity: unknown
        if (values.enterpriseIdentity !== undefined) {
          try { identity = JSON.parse(String(values.enterpriseIdentity)) } catch { return fail(400, '企业身份配置格式无效') }
          identity = checkedEnterpriseIdentity(identity)
        }
        await enterprise.configure(identity as import('../contract.js').EnterpriseIdentityConfig | undefined, values.enterpriseAdministratorUserIds)
        return { ok: true }
      }
      if (values.enterpriseIdentity !== undefined) return fail(400, '企业身份配置不能混用旧登录字段')
      const split = (value: unknown): string[] => typeof value === 'string' && value.trim() ? value.split(',').map(part => part.trim()).filter(Boolean) : []
      let config: OAuthLoginConfig
      try {
        config = checkedOAuthLogin({
          name: values.name, clientId: values.clientId,
          authorizeUrl: values.authorizeUrl, exchangeUrl: values.exchangeUrl, userinfoUrl: values.userinfoUrl,
          userinfoMethod: values.userinfoMethod as 'get' | 'post',
          ...(values.callbackHost !== undefined && values.callbackHost !== '' ? { callbackHost: values.callbackHost as '127.0.0.1' | 'localhost' } : {}),
          ...(values.scope !== undefined && values.scope !== '' ? { scope: values.scope } : {}),
          subjectClaims: split(values.subjectClaims),
          displayNameClaims: split(values.displayNameClaims),
          ...(values.employeeNumberClaim ? { employeeNumberClaim: values.employeeNumberClaim } : {}),
          ...(values.departmentClaim ? { departmentClaim: values.departmentClaim } : {}),
        })
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : String(error))
      }
      await enterprise.configureLogin(config, values.enterpriseAdministratorUserIds)
      return { ok: true }
    },
    async authorize(request: ServerAuthorization, signal?: AbortSignal) {
      if (request.componentId === componentId && ['register', 'login', 'refresh', 'logout', 'login-methods', 'oauth-config', 'oauth-exchange', 'check-registration'].includes(String(object(request.input).action))) return null
      if (isApiTokenCredential(request.credential)) {
        return authentication.run(() => authorizeApiToken(db, request, config.apiTokenRegistry, signal), signal)
      }
      return authenticate(request.credential, signal)
    },
    async call(value: unknown, principal?: BusinessPrincipal, _callPlugin?: CallBusinessPlugin, caller?: PluginCaller) {
      const input = object(value) as AccountServerCommand
      if (
        input.action === 'api-token.scopes'
        || input.action === 'api-token.create'
        || input.action === 'api-token.list'
        || input.action === 'api-token.revoke'
        || input.action === 'api-token.project-list'
        || input.action === 'api-token.project-revoke'
      ) {
        if (!principal) return fail(401, 'business identity is required')
        return ctx.observe.run(`accounts.${input.action}`, { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server', actorId: principal.subject }, async operation => {
          const result = await handleApiTokenCommand(db, input, principal, caller, config.apiTokenRegistry)
          if (input.action === 'api-token.create' && 'id' in result) {
            operation.result({ outcome: 'created', tokenId: result.id, projectId: result.projectId })
          } else if ((input.action === 'api-token.revoke' || input.action === 'api-token.project-revoke') && 'id' in result) {
            operation.result({ outcome: 'revoked', tokenId: result.id, projectId: result.projectId })
          } else if (input.action === 'api-token.scopes' && 'scopes' in result) {
            operation.result({ outcome: 'listed', count: result.scopes.length })
          } else {
            operation.result({ outcome: 'listed', count: 'items' in result ? result.items.length : 0 })
          }
          return result
        })
      }
      if (input.action === 'enterprise') {
        if (!principal) return fail(401, 'business identity is required')
        if (Object.keys(input).sort().join(',') !== 'action,input') return fail(400, 'invalid enterprise command')
        return ctx.observe.run('accounts.enterprise-configuration', { componentId, version, actorId: principal.subject }, async operation => {
          const result = await enterprise.command(input.input, principal.subject)
          operation.result({ action: input.input.action, outcome: 'completed' })
          return result
        })
      }
      if (input.action === 'enterprise-account.ensure') {
        if (!principal) return fail(401, 'business identity is required')
        if (caller?.componentId !== 'team-groups-server') return fail(403, 'enterprise provisioning requires the team directory')
        if (Object.keys(input).sort().join(',') !== 'action,domainAccount,expectedRevision' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || typeof input.domainAccount !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(input.domainAccount)) return fail(400, '请输入完整域账号')
        const subject = input.domainAccount
        const settings = await enterprise.read()
        if (!settings.config?.login) return fail(409, '请先配置企业登录')
        return change('provision', async (candidate, tx) => {
          const config = await enterprise.checkRevision(tx, input.expectedRevision)
          if (!config.login) return fail(409, '企业登录已停用，请重新读取后添加')
          const user = await ensureEnterpriseUser(candidate, tx, subject)
          await enterprise.profile(tx, user.id, config, { enterpriseSubject: subject })
          return { actorId: principal.subject, targetUserId: user.id, result: { id: user.id, username: user.username, employeeNumber: '', enterpriseSubject: subject }, statements: [] }
        })
      }
      if (input.action === 'employee.search' || input.action === 'employee.ensure') {
        if (!principal) return fail(401, 'business identity is required')
        if (caller?.componentId !== 'team-groups-server') return fail(403, 'employee provisioning requires the team directory')
        const fields = input.action === 'employee.search' ? 'action,employeeNumber' : 'action,directoryRevision,employeeNumber,expectedSubject'
        if (Object.keys(input).sort().join(',') !== fields || typeof input.employeeNumber !== 'string' || input.employeeNumber !== input.employeeNumber.trim() || input.employeeNumber.length < 3 || input.employeeNumber.length > 128) return fail(400, 'invalid employee lookup')
        return ctx.observe.run(`accounts.${input.action}`, { componentId, version, actorId: principal.subject }, async operation => {
          const settings = await enterprise.read()
          if (input.action === 'employee.search' && !settings.config?.directory) {
            const state = await readState(), profiles = await profilesByUser(state.users)
            const users = state.users.filter(user => {
              const profile = profiles.get(user.id)
              return (profile ? profile.employee_number : user.externalId ?? user.username) === input.employeeNumber
            })
            if (!users.length) return fail(404, '未找到该工号')
            if (users.length !== 1) return fail(409, '工号对应多个账号')
            const profile = profiles.get(users[0].id)
            return { id: users[0].id, username: users[0].username, employeeNumber: input.employeeNumber, ...resolvedProfile(users[0], profile) } satisfies EmployeeCandidate
          }
          if (input.action === 'employee.ensure' && (typeof input.expectedSubject !== 'string' || !Number.isSafeInteger(input.directoryRevision) || settings.revision !== input.directoryRevision)) return fail(409, '企业配置已变化，请重新查询工号')
          const person = await enterprise.lookup(input.employeeNumber)
          if (input.action === 'employee.search') { operation.result({ outcome: 'resolved' }); return person }
          if (person.enterpriseSubject !== input.expectedSubject) return fail(409, '人员身份已变化，请重新查询工号')
          const result = await change('provision', async (candidate, tx) => {
            const config = await enterprise.checkProvision(tx, input.directoryRevision)
            const user = await ensureEnterpriseUser(candidate, tx, person.enterpriseSubject!)
            await enterprise.profile(tx, user.id, config, { ...person, enterpriseSubject: person.enterpriseSubject! })
            return { actorId: principal.subject, targetUserId: user.id, result: { ...person, id: user.id, username: user.username }, statements: [] }
          })
          operation.result({ outcome: 'provisioned', userId: (result as EmployeeCandidate).id })
          return result
        })
      }
      if (input.action === 'login-methods') {
        const oauthLogin = await loadOauthLogin(db)
        const methods: LoginMethod[] = [{ id: 'local', kind: 'local', name: '账号密码' }]
        if (oauthLogin) methods.push({ id: 'oauth', kind: 'oauth2', name: oauthLogin.name })
        return methods
      }
      if (input.action === 'oauth-config') {
        const oauthLogin = await loadOauthLogin(db)
        if (!oauthLogin) return fail(404, 'oauth login is not configured')
        return { authorizeUrl: oauthLogin.authorizeUrl, clientId: oauthLogin.clientId, subjectClaims: oauthLogin.subjectClaims, ...(oauthLogin.callbackHost !== undefined ? { callbackHost: oauthLogin.callbackHost } : {}), ...(oauthLogin.scope !== undefined ? { scope: oauthLogin.scope } : {}) }
      }
      if (input.action === 'oauth-exchange') {
        const enterpriseSettings = await enterprise.read()
        const oauthLogin = enterpriseSettings.config?.login
        if (!oauthLogin) return fail(404, 'oauth login is not configured')
        const oauth = oauthLogin
        const code = text(input.code, 4096)
        const redirectUri = input.redirectUri
        const codeVerifier = input.codeVerifier
        if (typeof redirectUri !== 'string' || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/callback$/.test(redirectUri)) return fail(400, 'redirect URI must be the loopback callback')
        if (typeof codeVerifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(codeVerifier)) return fail(400, 'invalid PKCE code verifier')
        return ctx.observe.run('accounts.oauth-login', { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server' }, async operation => {
          const signal = AbortSignal.timeout(9000)
          const secret = process.env.ICODE_ACCOUNT_OAUTH_SECRET
          if (typeof secret !== 'string' || !secret || secret.length > 4_096) return fail(500, 'oauth client secret is not configured (expected env ICODE_ACCOUNT_OAUTH_SECRET)')
          const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: oauth.clientId, client_secret: secret, code_verifier: codeVerifier })
          const tokenResult = await idpRequest(oauth.exchangeUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal })
          if (tokenResult.status !== 200) return fail(502, `oauth token endpoint rejected the exchange (${tokenResult.status})`)
          const accessToken = (tokenResult.body as Record<string, unknown>).access_token
          if (typeof accessToken !== 'string' || !accessToken) return fail(502, 'oauth token endpoint response has no access token')
          const userinfoResult = oauth.userinfoMethod === 'post'
            ? await idpRequest(oauth.userinfoUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: oauth.clientId, access_token: accessToken, ...(oauth.scope ? { scope: oauth.scope } : {}) }), signal })
            : await idpRequest(oauth.userinfoUrl, { method: 'GET', headers: { authorization: `Bearer ${accessToken}` }, signal })
          if (userinfoResult.status !== 200) return fail(502, `oauth userinfo endpoint failed (${userinfoResult.status})`)
          const subject = claim(userinfoResult.body, oauth.subjectClaims)
          if (subject === undefined) return fail(502, 'oauth subject claim not found in the userinfo response')
          if (subject.length < 3 || subject.length > 128 || subject !== subject.trim() || [...subject].some(char => char.charCodeAt(0) < 32)) return fail(502, 'oauth subject claim is invalid')
          const enterprisePerson = {
            enterpriseSubject: subject,
            displayName: claim(userinfoResult.body, oauth.displayNameClaims),
            employeeNumber: oauth.employeeNumberClaim ? claim(userinfoResult.body, [oauth.employeeNumberClaim]) : undefined,
            department: oauth.departmentClaim ? claim(userinfoResult.body, [oauth.departmentClaim]) : undefined,
          }
          operation.event('oauth.subject-resolved', { componentId, version, subject })
          const username = /^[A-Za-z0-9_.-]{3,64}$/.test(subject) ? subject : `ext-${digest(subject).slice(0, 24)}`
          let resolvedUsername = username
          let createdUser = false
          const session = await change('login', async (candidate, tx) => {
            signal.throwIfAborted()
            const identityConfig = await enterprise.checkRevision(tx, enterpriseSettings.revision)
            createdUser = !candidate.users.some(item => item.externalId === subject)
            const user = await ensureEnterpriseUser(candidate, tx, subject)
            resolvedUsername = user.username
            await enterprise.profile(tx, user.id, identityConfig, enterprisePerson, true)
            signal.throwIfAborted()
            const issued = issue(candidate, user.id)
            return { actorId: user.id, result: issued.session, statements: issued.statements }
          })
          operation.result({ outcome: 'oauth-logged-in', subject })
          return { ...(session as BusinessSession), username: resolvedUsername, registration: createdUser ? 'created' : 'existing' }
        })
      }
      if (input.action === 'issue-device-claim') {
        if (!principal) return fail(401, 'business identity is required')
        const nodeId = text(input.nodeId, 36)
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(nodeId)) return fail(400, 'invalid device id')
        return change(input.action, candidate => {
          if (!candidate.users.some(user => user.id === principal.subject)) return fail(401, 'business identity is required')
          const claimToken = randomBytes(32).toString('base64url')
          const expiresAt = Date.now() + 5 * 60_000
          candidate.deviceClaims = (candidate.deviceClaims ?? []).filter(claim => claim.expiresAt > Date.now() && claim.userId !== principal.subject)
          candidate.deviceClaims.push({ nodeId, userId: principal.subject, claimHash: digest(claimToken), expiresAt })
          return { actorId: principal.subject, nodeId, result: { nodeId, userId: principal.subject, claimToken, expiresAt }, statements: [
            { sql: 'purgeClaims' },
            { sql: 'saveClaim',
              params: [principal.subject, nodeId, digest(claimToken), new Date(expiresAt)] },
          ] }
        })
      }
      if (input.action === 'users' || input.action === 'lookup-users' || input.action === 'lookup-employees' || input.action === 'employee') {
        const state = await readState()
        if (!principal || !state.users.some(user => user.id === principal.subject)) return fail(401, 'business identity is required')
        if (input.action === 'users') {
          if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 128)) return fail(400, 'invalid user query')
          const query = String(input.query ?? '').trim().toLowerCase()
          if (!query) return state.users.slice(0, 50).map(({ id, username }) => ({ id, username }))
          const profiles = await profilesByUser(state.users)
          return state.users.filter(user => {
            const profile = profiles.get(user.id)
            const shown = resolvedProfile(user, profile)
            const employeeNumber = profile ? profile.employee_number ?? '' : user.externalId ?? user.username
            return user.username.toLowerCase().includes(query)
              || Boolean(shown.displayName?.toLowerCase().includes(query))
              || employeeNumber.toLowerCase().includes(query)
          }).slice(0, 50).map(({ id, username }) => ({ id, username }))
        }
        const toEmployee = (user: User, profiles: Awaited<ReturnType<typeof profilesByUser>>) => {
          const profile = profiles.get(user.id)
          return { id: user.id, username: user.username, employeeNumber: profile ? profile.employee_number ?? '' : user.externalId ?? user.username, ...resolvedProfile(user, profile) }
        }
        if (input.action === 'employee') {
          if (typeof input.employeeNumber !== 'string' || input.employeeNumber !== input.employeeNumber.trim() || input.employeeNumber.length < 3 || input.employeeNumber.length > 128) return fail(400, 'invalid employee number')
          const profiles = await profilesByUser(state.users)
          const matches = state.users.map(user => toEmployee(user, profiles)).filter(entry => entry.employeeNumber === input.employeeNumber)
          if (matches.length > 1) return fail(409, 'ambiguous employee number')
          return matches
        }
        if (!Array.isArray(input.userIds) || input.userIds.some(id => typeof id !== 'string' || !id || id.length > 128)) return fail(400, 'invalid user references')
        const ids = new Set(input.userIds)
        const matched = state.users.filter(user => ids.has(user.id))
        if (input.action !== 'lookup-employees') return matched.map(user => ({ id: user.id, username: user.username }))
        const profiles = await profilesByUser(matched)
        return matched.map(user => toEmployee(user, profiles))
      }
      if (input.action === 'check-registration') {
        const state = await readState()
        const externalId = text(input.externalId, 128)
        if (externalId.length < 3) return fail(400, 'invalid external identity')
        return { registered: state.users.some(user => user.externalId === externalId) }
      }
      if (input.action === 'status') {
        const state = await readState()
        if (!principal) return fail(401, 'business identity is required')
        const user = state.users.find(user => user.id === principal.subject)
        if (!user) return fail(401, 'invalid business identity')
        return { userId: user.id, username: user.username }
      }
      if (input.action === 'identity-proof') {
        const state = await readState()
        if (!principal) return fail(401, 'business identity is required')
        const user = state.users.find(user => user.id === principal.subject)
        if (!user) return fail(401, 'invalid business identity')
        return { userId: user.id, username: user.username, externalId: user.externalId ?? null }
      }
      if (input.action === 'register' || input.action === 'login') {
        const username = text(input.username, 64)
        const password = text(input.password, 128)
        if (!/^[A-Za-z0-9_.-]{3,64}$/.test(username) || password.length < 8) return fail(400, 'invalid username or password')
        return change(input.action, candidate => {
          let user = candidate.users.find(user => user.username.toLowerCase() === username.toLowerCase())
          if (input.action === 'register') {
            if (user) return fail(409, 'username already exists')
            const salt = randomBytes(16).toString('hex')
            const passwordHash = scryptSync(password, salt, 32).toString('hex')
            user = { id: randomUUID(), username, passwordSalt: salt, passwordHash }
            candidate.users.push(user)
            const issued = issue(candidate, user.id)
            return { actorId: user.id, result: issued.session, statements: [
              { sql: 'register', params: [user.id, username, salt, passwordHash, new Date()] },
              ...issued.statements,
            ] }
          }
          if (!user || user.passwordHash === undefined || user.passwordSalt === undefined) return fail(401, 'invalid credentials')
          if (!timingSafeEqual(scryptSync(password, user.passwordSalt, 32), Buffer.from(user.passwordHash, 'hex'))) return fail(401, 'invalid credentials')
          const issued = issue(candidate, user.id)
          return { actorId: user.id, result: issued.session, statements: issued.statements }
        })
      }
      if (input.action === 'logout') {
        const refreshToken = text(input.refreshToken, 43)
        if (!/^[A-Za-z0-9_-]{43}$/.test(refreshToken)) return fail(400, 'invalid refresh token')
        return change(input.action, candidate => {
          const refreshHash = digest(refreshToken)
          const session = candidate.sessions.find(session => session.refreshHash === refreshHash)
          if (!session) return null
          candidate.sessions = candidate.sessions.filter(session => session.refreshHash !== refreshHash)
          return { actorId: session.userId, result: { ok: true }, statements: [
            { sql: 'logout', params: [refreshHash] },
          ] }
        })
      }
      if (input.action === 'avatar-get' || input.action === 'avatar-upload' || input.action === 'avatar-image') return avatarCommands(input, principal)
      if (input.action === 'profile-get') {
        if (!principal) return fail(401, 'business identity is required')
        if (Object.keys(input).some(key => !['action', 'confirmation'].includes(key)) || input.confirmation !== undefined && input.confirmation !== true) return fail(400, 'invalid profile command')
        const marks = input.confirmation === true
        return db.transaction(async transaction => {
          const user = (await loadState(transaction)).users.find(item => item.id === principal.subject)
          if (!user) return fail(401, 'invalid business identity')
          return accountProfile(user, (await enterprise.profiles([user.id], transaction))[0], Boolean((await enterprise.read(transaction)).config?.directory), marks)
        }, { readOnlySnapshot: true })
      }
      if (input.action === 'profile-update' || input.action === 'profile-confirm') {
        if (!principal) return fail(401, 'business identity is required')
        const confirming = input.action === 'profile-confirm'
        if (Object.keys(input).some(key => !['action', 'displayName', 'department', 'confirmation'].includes(key)) || input.confirmation !== undefined && input.confirmation !== true) return fail(400, 'invalid profile command')
        const marks = input.confirmation === true
        if (typeof input.displayName !== 'string') return fail(400, '姓名不能为空')
        const displayName = input.displayName.trim()
        if (!isValidProfileText(displayName, 1, 64)) return fail(400, '姓名长度需为 1-64 个有效字符且不能包含控制字符')
        let department: string | undefined
        if (input.department !== undefined) {
          if (typeof input.department !== 'string') return fail(400, '部门格式无效')
          const trimmed = input.department.trim()
          if (!isValidProfileText(trimmed, 0, 128)) return fail(400, '部门长度不能超过 128 个字符且不能包含控制字符')
          department = trimmed
        }
        const source: ProfileChangeSource = confirming ? 'first-confirm' : 'user-edit'
        return ctx.observe.run(`accounts.${input.action}`, { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server', actorId: principal.subject }, async operation => {
          const preceding = writes
          let release!: () => void
          writes = new Promise<void>(resolve => { release = resolve })
          await preceding
          try {
            const updated = await db.transaction(async transaction => {
              await store(transaction).query('lockAccounts')
              const candidate = await loadState(transaction)
              const user = candidate.users.find(item => item.id === principal.subject)
              if (!user) return fail(401, 'invalid business identity')
              const enterpriseProfile = (await enterprise.profiles([user.id], transaction))[0]
              const before = resolvedProfile(user, enterpriseProfile)
              const now = new Date().toISOString()
              const profileConfirmedAt = user.profileConfirmedAt ?? now
              const enterpriseDirectoryName = sanitizeProfileSeed(enterpriseProfile?.display_name, 1, 64)
              const profileNameSource: ProfileNameSource = user.profileNameSource !== undefined && displayName === user.profile?.displayName ? user.profileNameSource
                : enterpriseDirectoryName !== undefined && displayName === enterpriseDirectoryName ? 'enterprise' : 'user'
              const nextDepartment = department !== undefined ? department : user.profile?.department
              const profile: UserProfile = {
                displayName,
                ...(nextDepartment !== undefined ? { department: nextDepartment } : {}),
                updatedAt: now,
              }
              await store(transaction).query(
                'confirmProfile',
                [user.id, JSON.stringify(profile), new Date(profileConfirmedAt), profileNameSource],
              )
              await recordProfileChange(transaction, user.id, principal.subject, source, { ...(user.profileConfirmedAt ? {} : { confirmedAt: { from: '', to: now } }), ...profileChanges(before, profile) }, now)
              return accountProfile({ ...user, profile, profileConfirmedAt, profileNameSource }, enterpriseProfile, Boolean((await enterprise.read(transaction)).config?.directory), marks)
            })
            operation.result({ outcome: confirming ? 'profile-confirmed' : 'profile-updated', actorId: principal.subject })
            return updated
          } finally { release() }
        })
      }
      if (input.action === 'profile-sync') {
        if (!principal) return fail(401, 'business identity is required')
        if (Object.keys(input).join(',') !== 'action') return fail(400, 'invalid profile command')
        return ctx.observe.run('accounts.profile-sync', { componentId, version, 'business.scope': 'account-access', 'release.id': `${componentId}@${version}`, 'component.role': 'server', actorId: principal.subject }, async operation => {
          const settings = await enterprise.read()
          if (!settings.config?.directory) return fail(409, '企业人员目录尚未配置，无法同步企业人员信息')
          const user = (await readState()).users.find(item => item.id === principal.subject)
          if (!user) return fail(401, 'invalid business identity')
          const subject = (await enterprise.profiles([user.id]))[0]?.subject ?? user.externalId
          if (!subject) return fail(409, '当前账号未关联企业身份，无法同步企业人员信息')
          const person = await enterprise.lookup(subject, 'subject')
          const directoryName = sanitizeProfileSeed(person.displayName, 1, 64)
          const directoryDepartment = sanitizeProfileSeed(person.department, 0, 128)
          if (!directoryName) return fail(409, '企业人员目录返回的姓名无法作为展示名，未写入资料')
          const preceding = writes
          let release!: () => void
          writes = new Promise<void>(resolve => { release = resolve })
          await preceding
          try {
            const synced = await db.transaction(async transaction => {
              await store(transaction).query('lockAccounts')
              const candidate = await loadState(transaction)
              const current = candidate.users.find(item => item.id === principal.subject)
              if (!current) return fail(401, 'invalid business identity')
              const config = await enterprise.checkRevision(transaction, settings.revision)
              if (!config.directory) return fail(409, '企业人员目录已停用，无法同步企业人员信息')
              const previousProfile = (await enterprise.profiles([current.id], transaction))[0]
              const before = resolvedProfile(current, previousProfile)
              await enterprise.profile(transaction, current.id, config, {
                enterpriseSubject: person.enterpriseSubject!,
                employeeNumber: person.employeeNumber,
                displayName: directoryName,
                ...(directoryDepartment ? { department: directoryDepartment } : {}),
              }, { authenticated: false, allowEmployeeNumberUpdate: true })
              const enterpriseProfile = (await enterprise.profiles([current.id], transaction))[0]
              const now = new Date().toISOString()
              const previousDirectoryName = sanitizeProfileSeed(previousProfile?.display_name, 1, 64)
              const keptName = current.profile?.displayName !== undefined && (
                current.profileNameSource === 'user'
                || current.profileNameSource === undefined && current.profile.displayName !== previousDirectoryName
              )
              const displayName = keptName ? current.profile!.displayName : directoryName
              const department = (directoryDepartment || undefined) ?? current.profile?.department
              const profileNameSource: ProfileNameSource = keptName ? 'user' : 'enterprise'
              const profile: UserProfile = {
                displayName,
                ...(department !== undefined ? { department } : {}),
                updatedAt: now,
              }
              await store(transaction).query(
                'syncProfile',
                [current.id, JSON.stringify(profile), profileNameSource],
              )
              const changes = profileChanges(before, profile)
              await recordProfileChange(transaction, current.id, principal.subject, 'enterprise-sync', changes, now)
              return { profile: accountProfile({ ...current, profile, profileNameSource }, enterpriseProfile, true), changes: Object.keys(changes) }
            })
            operation.result({ outcome: 'profile-synced', actorId: principal.subject, changes: synced.changes.join(',') })
            return { ...synced.profile, changes: synced.changes }
          } finally { release() }
        })
      }
      if (input.action === 'refresh') {
        if (Object.keys(input).sort().join(',') !== 'action,nextAccessToken,nextRefreshToken,operationId,refreshToken'
          || !uuid(input.operationId) || ![input.refreshToken, input.nextAccessToken, input.nextRefreshToken].every(token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token))
          || new Set([input.refreshToken, input.nextAccessToken, input.nextRefreshToken]).size !== 3) return fail(400, 'invalid session rotation')
        const refreshHash = digest(input.refreshToken), accessHash = digest(input.nextAccessToken), nextRefreshHash = digest(input.nextRefreshToken)
        return change(input.action, async (candidate, transaction) => {
          const replay = rows(await store(transaction).query('rotation',
          [refreshHash, input.operationId, accessHash, nextRefreshHash]))
          if (replay.length) return { replay: true, actorId: replay[0].user_id as string,
            result: { operationId: input.operationId, userId: replay[0].user_id as string, accessExpiresAt: epoch(replay[0].access_expires_at, 'invalid rotation receipt') }, statements: [] }
          const session = candidate.sessions.find(session => session.refreshHash === refreshHash && session.refreshExpiresAt > Date.now())
          if (!session) return fail(401, 'invalid refresh token')
          if (candidate.sessions.some(session => [session.accessHash, session.refreshHash].some(hash => hash === accessHash || hash === nextRefreshHash))) return fail(409, 'session rotation token collision')
          if (rows(await store(transaction).query('rotationByOperation', [input.operationId])).length) return fail(409, 'session rotation identity conflict')
          candidate.sessions = candidate.sessions.filter(item => item !== session && item.refreshExpiresAt > Date.now())
          const issued = issue(candidate, session.userId, { accessToken: input.nextAccessToken, refreshToken: input.nextRefreshToken })
          return { actorId: session.userId, result: { operationId: input.operationId, userId: session.userId, accessExpiresAt: issued.session.accessExpiresAt! }, statements: [
            { sql: 'purgeRotations' },
            { sql: 'consumeRefresh', params: [refreshHash], expectRows: 1 },
            ...issued.statements,
            { sql: 'rotate',
              params: [refreshHash, input.operationId, accessHash, new Date(issued.refreshExpiresAt)] },
          ] }
        })
      }
      return fail(400, 'unsupported account command')
    },
  })
}
