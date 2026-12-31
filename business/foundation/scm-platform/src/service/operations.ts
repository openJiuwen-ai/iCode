// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { params, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase, PluginDatabaseTransaction, ServerPluginScm } from '@icode-teams/plugin-sdk/host'
import { ScmError, type ScmConnectionConfig, type ScmIssue, type ScmProvider, type ScmProviderObject, type ScmPullRequest } from '@icode-teams/plugin-sdk/host/scm'
import { MAX_SYNC_RESPONSE_BYTES, type ScmTransport } from '@icode-teams/plugin-sdk/node/scm'
import type { ScmAccessibleRepository, ScmConfiguredRepository, ScmCredentialCheck, ScmCurrentSource, ScmPage, ScmSourceRef, ScmSourceSummary, ScmSystem } from '../contract.js'
import { isValidVaultKeyId } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { decryptPat, encryptPatWithKeyId, hmacDigest, legacyConnectorKeyId, type ScmTokenKeyConfig } from './pat-crypto.js'
import { SCM_PROVIDERS, allProviderPolicies, providerPolicyOf } from './provider-policy.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }

const OPERATION_BUDGET_MS = 10_000
const MAX_SOURCE_BODY_BYTES = 1_048_576

export interface ScmOperationDeps {
  scm: ServerPluginScm | undefined
  providerOf(id: ScmProvider): ScmProviderObject
  transport: ScmTransport
  database: PluginDatabase
  resolveKeyConfig?: (provider: ScmProvider) => ScmTokenKeyConfig | undefined
  verifyTimeoutMs?: number
}

const keyConfigFor = (deps: ScmOperationDeps, provider: ScmProvider): ScmTokenKeyConfig =>
  deps.resolveKeyConfig?.(provider) ?? providerPolicyOf(provider).requireKeyConfig(deps.scm)

type RawScmCommand = Record<string, unknown>


const stringOf = (value: unknown, what: string, max: number, allowEmpty = false): string =>
  typeof value === 'string' && (allowEmpty || value !== '') && value.length <= max ? value : fail(400, `${what} must be a string of at most ${max} characters${allowEmpty ? '' : ' and not empty'}`)
export const isBuiltInScmProvider = (value: unknown): value is ScmProvider => typeof value === 'string' && (SCM_PROVIDERS as readonly string[]).includes(value)
const isProvider = isBuiltInScmProvider
const providerOf = (value: unknown): ScmProvider => isProvider(value) ? value : fail(400, "provider must be 'github', 'codehub', or 'gitcode'")
const optionalKeyIdOf = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  return isValidVaultKeyId(value) ? value : fail(400, 'keyId must be a valid vault key identifier')
}
const credentialIdOf = (value: unknown, fallbackConnectionId: string): string =>
  value === undefined ? fallbackConnectionId : stringOf(value, 'credentialId', 200)
const pageOf = (value: unknown): number => Number.isSafeInteger(value) && (value as number) >= 1 ? value as number : fail(400, 'page must be a positive integer')
const repositoryIdOf = (value: unknown): string =>
  typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && value.length <= 64 ? value : fail(400, 'repositoryId must be a positive integer id')
const objectOf = (value: unknown, what: string): Record<string, unknown> =>
  !value || typeof value !== 'object' || Array.isArray(value) ? fail(400, `${what} must be an object`) : value as Record<string, unknown>
const actionOf = (command: RawScmCommand, expected: string): void => {
  if (command.action !== expected) fail(400, `action must be ${expected}`)
}


interface ManagedCredentialRow {
  credential_id: string
  connection_id: string
  provider: ScmProvider
  instance: string
  ciphertext: string
  key_id: string
  maintained_by: string
}

const loadCredential = async (deps: ScmOperationDeps, connectionId: string, credentialId: string, provider: ScmProvider, instance: string): Promise<ManagedCredentialRow> => {
  const row = (await query<ManagedCredentialRow>(deps.database,
    `SELECT credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by FROM ${tableName(deps.database, 'scm_managed_credentials')} WHERE credential_id = $1`, [credentialId])).rows[0]
  if (!row || row.connection_id !== connectionId || row.provider !== provider) fail(503, `${provider}-credential-corrupt`)
  if (row.instance !== instance) fail(409, 'connection-instance-changed')
  return row
}

const tokenOf = (deps: ScmOperationDeps, provider: ScmProvider, row: ManagedCredentialRow): string => {
  const keyConfig = keyConfigFor(deps, provider)
  try {
    return decryptPat(keyConfig, row.ciphertext, row.key_id)
  } catch {
    return fail(503, `${provider}-credential-corrupt`)
  }
}

async function insertCredentialEvent(
  client: PluginDatabaseTransaction,
  provider: ScmProvider,
  connectionId: string,
  instance: string,
  event: 'connected' | 'reauthorized' | 'auth_failed' | 'removed',
  actor: string,
): Promise<void> {
  await query(client,
    `INSERT INTO ${tableName(client, 'scm_credential_events')} (connection_id, provider, repo_full_path, event, actor, occurred_at)
     VALUES (NULL, $1, $2, $3, $4, ${client.dialect === 'postgres' ? 'now()' : '$5'})`,
    [provider, `connection:${connectionId}@${instance}`, event, actor, ...(client.dialect === 'postgres' ? [] : [Date.now()])],
  )
}

const callContextOf = (deps: ScmOperationDeps, provider: ScmProviderObject, instance: string, token: string, connectionId: string) => {
  const budgetMs = deps.verifyTimeoutMs && Number.isFinite(deps.verifyTimeoutMs) && deps.verifyTimeoutMs > 0 ? deps.verifyTimeoutMs : OPERATION_BUDGET_MS
  const connection: ScmConnectionConfig = { id: `connection:${connectionId}`, provider: provider.id, apiUrl: instance, token, repositoryHosts: [], requestsPerSecond: 5, syncWindowDays: 90 }
  return { connection, call: deps.transport.context(connection, { requests: 12, deadlineMs: Date.now() + budgetMs }, options => provider.headersFor(connection, options)) }
}


const mapUpstream = (provider: ScmProvider, error: unknown): never => {
  if (error instanceof ScmError) {
    if (error.code === 'rate_limited') fail(503, `${provider}-rate-limited`)
    if (error.code === 'authentication_failed' || error.code === 'scm_forbidden' || error.code === 'pull_request_not_found'
      || error.httpStatus === 401 || error.httpStatus === 403 || error.httpStatus === 404) fail(403, `${provider}-access-denied`)
    fail(502, `${provider}-unavailable`)
  }
  throw error
}

const outcome = (code?: string): ScmCredentialCheck => ({ checkedAt: new Date().toISOString(), outcome: code === undefined ? 'passed' : 'failed', ...(code === undefined ? {} : { code }) })

const identityOf = async (deps: ScmOperationDeps, provider: ScmProvider, instance: string, token: string, connectionId: string): Promise<{ accountId: string; login: string }> => {
  const providerObject = deps.providerOf(provider)
  const { call, connection } = callContextOf(deps, providerObject, instance, token, connectionId)
  try {
    return await providerObject.accountIdentity(call, connection)
  } catch (error) {
    return mapUpstream(provider, error)
  }
}


const webUrlOf = (provider: ScmProvider, value: string | null): string => {
  if (value === null || value.length > 4096) return fail(502, `${provider}-invalid-url`)
  let url: URL
  try { url = new URL(value) } catch { return fail(502, `${provider}-invalid-url`) }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return fail(502, `${provider}-invalid-url`)
  return url.href
}

const accessibleRepositoryOf = (provider: ScmProvider, instance: string, repository: { externalId: string; fullPath: string; webUrl: string | null; private?: boolean }): ScmAccessibleRepository => {
  if (!repository.externalId || !providerPolicyOf(provider).validRepositoryFullPath(repository.fullPath)) {
    return fail(502, `${provider}-invalid-repository`)
  }
  if (typeof repository.private !== 'boolean') return fail(502, `${provider}-invalid-repository`)
  return { repositoryId: repository.externalId, instance, fullName: repository.fullPath, url: webUrlOf(provider, repository.webUrl), private: repository.private }
}

type ScmCallHandle = ReturnType<typeof callContextOf>

const repositoryByPathOf = async (deps: ScmOperationDeps, provider: ScmProvider, instance: string, token: string, connectionId: string, apiPath: string, shared?: ScmCallHandle): Promise<ScmAccessibleRepository> => {
  const providerObject = deps.providerOf(provider)
  const { call, connection } = shared ?? callContextOf(deps, providerObject, instance, token, connectionId)
  try {
    return accessibleRepositoryOf(provider, instance, await providerObject.repository(call, connection, apiPath))
  } catch (error) {
    return mapUpstream(provider, error)
  }
}

const repositoryByIdOf = async (deps: ScmOperationDeps, provider: ScmProvider, instance: string, token: string, connectionId: string, repositoryId: string): Promise<ScmAccessibleRepository> => {
  const providerObject = deps.providerOf(provider)
  const getRepositoryById = typeof providerObject.getRepositoryById === 'function' ? providerObject.getRepositoryById : fail(503, `provider ${provider} cannot read repositories by id`)
  const { call, connection } = callContextOf(deps, providerObject, instance, token, connectionId)
  try {
    return accessibleRepositoryOf(provider, instance, await getRepositoryById.call(providerObject, call, connection, repositoryId))
  } catch (error) {
    return mapUpstream(provider, error)
  }
}

const optionalRepositoryContextOf = (command: RawScmCommand): { repositoryPath?: string; repositories?: ScmConfiguredRepository[] } => {
  const repositoryPath = command.repositoryPath === undefined ? undefined : stringOf(command.repositoryPath, 'repositoryPath', 512)
  const repositories = command.repositories === undefined
    ? undefined
    : Array.isArray(command.repositories)
      ? (command.repositories as unknown[]).map(commandConfiguredOf)
      : fail(400, 'repositories must be an array')
  return {
    ...(repositoryPath === undefined ? {} : { repositoryPath }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

const accessibleRepositoryForOperation = async (
  deps: ScmOperationDeps,
  provider: ScmProvider,
  instance: string,
  token: string,
  connectionId: string,
  repositoryId: string,
  context: { repositoryPath?: string; repositories?: readonly ScmConfiguredRepository[] } = {},
  shared?: ScmCallHandle,
): Promise<ScmAccessibleRepository> => {
  const providerObject = deps.providerOf(provider)
  if (typeof providerObject.getRepositoryById === 'function') {
    return repositoryByIdOf(deps, provider, instance, token, connectionId, repositoryId)
  }
  const handle = shared ?? callContextOf(deps, providerObject, instance, token, connectionId)
  const policy = providerPolicyOf(provider)
  if (context.repositoryPath !== undefined) {
    if (!policy.validRepositoryFullPath(context.repositoryPath)) fail(400, 'repositoryPath is invalid')
    const resolved = await repositoryByPathOf(deps, provider, instance, token, connectionId, context.repositoryPath, handle)
    if (resolved.repositoryId !== repositoryId) fail(409, `${provider}-repository-changed`)
    return resolved
  }
  if (context.repositories !== undefined) {
    const matchedExternal = context.repositories.find(item => item.external?.provider === provider && item.external?.instance === instance && item.external?.repositoryId === repositoryId)
    if (matchedExternal) {
      const apiPath = policy.configuredPath(instance, matchedExternal.identity)
      const resolved = await repositoryByPathOf(deps, provider, instance, token, connectionId, apiPath, handle)
      if (resolved.repositoryId !== repositoryId) fail(409, `${provider}-repository-changed`)
      return resolved
    }
    const host = policy.repositoryHost(instance).toLowerCase()
    const paths = context.repositories
      .filter(item => !item.external && item.identity.split('/')[0].toLowerCase() === host)
      .map(item => policy.configuredPath(instance, item.identity))
    for (const apiPath of paths) {
      const resolved = await repositoryByPathOf(deps, provider, instance, token, connectionId, apiPath, handle)
      if (resolved.repositoryId === repositoryId) return resolved
    }
    fail(403, 'connection-project-repository-not-authorized')
  }
  return fail(503, `provider ${provider} cannot read repositories by id`)
}

const evidenceOf = (provider: ScmProvider, source: {
  title: string; state: 'open' | 'closed'; updatedAt: string | null; webUrl: string | null
  body?: string | null; labels?: string[]; author?: string | null; assignees?: string[]; milestone?: { title: string; dueOn?: string } | null; createdAt?: string | null
}): Pick<ScmCurrentSource, 'externalVersion' | 'evidence'> => {
  const policy = providerPolicyOf(provider)
  if (source.updatedAt === null || !Number.isFinite(Date.parse(source.updatedAt))) return fail(502, `${provider}-invalid-issue`)
  if (typeof source.title !== 'string' || !source.title || source.title.length > 4096) return fail(502, `${provider}-invalid-issue`)
  const body = source.body === undefined && !policy.allowMissingIssueBody ? fail(502, `${provider}-unavailable`)
    : source.body === undefined || source.body === null ? '' : source.body
  if (typeof body !== 'string') return fail(502, `${provider}-invalid-issue`)
  if (Buffer.byteLength(body, 'utf8') > MAX_SOURCE_BODY_BYTES) return fail(502, `${provider}-source-too-large`)
  const labels: string[] = []
  for (const entry of source.labels ?? []) {
    const trimmed = typeof entry === 'string' ? entry.trim() : ''
    if (trimmed && trimmed.length <= 64 && !labels.includes(trimmed) && labels.length < 50) labels.push(trimmed)
  }
  let milestone: { title: string; dueOn?: string } | undefined
  const rawMilestone = source.milestone
  if (rawMilestone && typeof rawMilestone === 'object') {
    const title = typeof rawMilestone.title === 'string' ? rawMilestone.title.trim() : ''
    if (title && title.length <= 256) {
      const dueOn = typeof rawMilestone.dueOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawMilestone.dueOn) ? rawMilestone.dueOn : undefined
      milestone = { title, ...(dueOn ? { dueOn } : {}) }
    }
  }
  const assignees: string[] = []
  for (const entry of source.assignees ?? []) {
    const login = typeof entry === 'string' ? entry.trim() : ''
    if (login && login.length <= 128 && !assignees.includes(login) && assignees.length < 50) assignees.push(login)
  }
  const author = typeof source.author === 'string' ? source.author.trim().slice(0, 128) : ''
  const createdAt = typeof source.createdAt === 'string' && Number.isFinite(Date.parse(source.createdAt)) ? source.createdAt : undefined
  return {
    externalVersion: source.updatedAt,
    evidence: {
      title: source.title,
      text: body,
      url: webUrlOf(provider, source.webUrl),
      state: source.state,
      capture: 'issue-body',
      ...(labels.length ? { labels } : {}),
      ...(milestone ? { milestone } : {}),
      ...(assignees.length ? { assignees } : {}),
      ...(author ? { author } : {}),
      ...(createdAt ? { createdAt } : {}),
    },
  }
}

const sourceRefOf = (provider: ScmProvider, instance: string, repositoryId: string, kind: 'issue' | 'pull-request', number: number): ScmSourceRef =>
  ({ provider, instance, repositoryId, kind, number })

const currentOfIssue = (provider: ScmProvider, instance: string, repositoryId: string, issue: ScmIssue): ScmCurrentSource =>
  ({ sourceRef: sourceRefOf(provider, instance, repositoryId, issue.pullRequest === true ? 'pull-request' : 'issue', issue.number), checkedAt: new Date().toISOString(), ...evidenceOf(provider, issue) })

const currentOfPullRequest = (provider: ScmProvider, instance: string, repositoryId: string, pull: ScmPullRequest): ScmCurrentSource => {
  const state = pull.state === 'opened' || pull.state === 'open' ? 'open' as const
    : pull.state === 'closed' || pull.state === 'merged' || pull.state === 'locked' ? 'closed' as const
    : fail(502, `${provider}-invalid-issue`)
  return {
    sourceRef: sourceRefOf(provider, instance, repositoryId, 'pull-request', pull.number),
    checkedAt: new Date().toISOString(),
    ...evidenceOf(provider, {
      title: pull.title ?? '',
      state,
      updatedAt: pull.updatedAt,
      webUrl: pull.webUrl,
      body: pull.body,
      labels: pull.labels,
      author: pull.authorExternalId,
      milestone: pull.milestone ?? undefined,
      createdAt: pull.createdAt,
    }),
  }
}

const summaryOf = (current: ScmCurrentSource): ScmSourceSummary => {
  const evidence = { ...current.evidence } as Partial<ScmCurrentSource['evidence']>
  delete evidence.text
  return { ...current, evidence: evidence as ScmSourceSummary['evidence'] }
}

const commandConfiguredOf = (value: unknown): ScmConfiguredRepository => {
  const row = objectOf(value, 'configured')
  const externalRaw = row.external
  const external = externalRaw === undefined ? undefined : objectOf(externalRaw, 'configured.external')
  return {
    repositoryId: stringOf(row.repositoryId, 'configured.repositoryId', 200),
    identity: stringOf(row.identity, 'configured.identity', 512),
    ...(external === undefined ? {} : {
      external: {
        provider: isProvider(external.provider) ? external.provider : fail(400, 'configured.external.provider must be github, codehub, or gitcode'),
        instance: stringOf(external.instance, 'configured.external.instance', 2048),
        repositoryId: repositoryIdOf(external.repositoryId),
      },
    }),
  }
}


export function listSystems(deps: ScmOperationDeps): { systems: ScmSystem[] } {
  const systems = allProviderPolicies()
    .map(policy => policy.systemDescriptor(deps.scm))
    .filter((item): item is ScmSystem => item !== undefined)
  return { systems }
}

export function computeOperationDigest(deps: ScmOperationDeps, command: RawScmCommand): { digest: string } {
  actionOf(command, 'scm.operation-digest')
  const provider = providerOf(command.provider)
  const payload = stringOf(command.payload, 'payload', 65536)
  return { digest: hmacDigest(keyConfigFor(deps, provider), payload) }
}

export async function verifyCredential(deps: ScmOperationDeps, command: RawScmCommand): Promise<{ instance: string; accountId: string; login: string }> {
  actionOf(command, 'scm.credential.verify')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  keyConfigFor(deps, provider)
  const token = stringOf(command.token, 'token', 4096)
  const instance = policy.resolveInstance(deps.scm, command.instance, { allowUndefined: true })
  const identity = await identityOf(deps, provider, instance, token, 'verify')
  return { instance, accountId: identity.accountId, login: identity.login }
}

export async function storeCredential(deps: ScmOperationDeps, command: RawScmCommand, actor: string): Promise<{ ok: true }> {
  actionOf(command, 'scm.credential.store')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const instance = policy.resolveInstance(deps.scm, command.instance)
  const token = stringOf(command.token, 'token', 4096)
  const maintainedBy = stringOf(command.maintainedBy, 'maintainedBy', 256)
  const requestedKeyId = optionalKeyIdOf(command.keyId)
  const { ciphertext, keyId } = encryptPatWithKeyId(keyConfigFor(deps, provider), token, requestedKeyId)
  await deps.database.transaction(async client => {
    const existing = await query<{ credential_id: string; connection_id: string }>(client,
      `SELECT credential_id, connection_id FROM ${tableName(client, 'scm_managed_credentials')} WHERE credential_id = $1 ${client.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`, [credentialId])
    if (existing.rowCount) {
      if (existing.rows[0].connection_id !== connectionId) fail(409, 'credential-connection-mismatch')
      await query(client,
        `UPDATE ${tableName(client, 'scm_managed_credentials')} SET provider = $2, instance = $3, ciphertext = $4, key_id = $5, maintained_by = $6, updated_at = CURRENT_TIMESTAMP WHERE credential_id = $1`,
        [credentialId, provider, instance, ciphertext, keyId, maintainedBy])
      await insertCredentialEvent(client, provider, connectionId, instance, 'reauthorized', actor)
    } else {
      const prior = await query<{ credential_id: string }>(client,
        `SELECT credential_id FROM ${tableName(client, 'scm_managed_credentials')} WHERE connection_id = $1 LIMIT 1`, [connectionId])
      await query(client,
        `INSERT INTO ${tableName(client, 'scm_managed_credentials')} (credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [credentialId, connectionId, provider, instance, ciphertext, keyId, maintainedBy])
      await insertCredentialEvent(client, provider, connectionId, instance, prior.rowCount ? 'reauthorized' : 'connected', actor)
    }
  })
  return { ok: true }
}

export async function adoptCredential(deps: ScmOperationDeps, command: RawScmCommand, actor: string): Promise<{ adopted: boolean }> {
  actionOf(command, 'scm.credential.adopt')
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const provider = providerOf(command.provider)
  const instance = stringOf(command.instance, 'instance', 2048)
  const maintainedBy = stringOf(command.maintainedBy, 'maintainedBy', 256)
  const keyId = optionalKeyIdOf(command.keyId) ?? legacyConnectorKeyId(provider)
  const ciphertextInput = command.ciphertext
  const parts = typeof ciphertextInput === 'string' && ciphertextInput.length <= 8192 ? ciphertextInput.split(':') : []
  if (parts.length !== 3 || parts.some(part => !part || !/^[A-Za-z0-9_-]+$/.test(part))) fail(400, 'connection-credential-invalid')
  const ciphertext = parts.join(':')
  let adopted = false
  await deps.database.transaction(async client => {
    try {
      const inserted = await query(client,
        `INSERT INTO ${tableName(client, 'scm_managed_credentials')} (credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ${client.dialect === 'mysql' ? '' : 'ON CONFLICT (credential_id) DO NOTHING'}`,
        [credentialId, connectionId, provider, instance, ciphertext, keyId, maintainedBy])
      adopted = inserted.rowCount === 1
    } catch (error) {
      if (client.dialect !== 'mysql' || (error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
    }
    if (adopted) await insertCredentialEvent(client, provider, connectionId, instance, 'connected', actor)
  })
  return { adopted }
}

export async function deleteCredential(deps: ScmOperationDeps, command: RawScmCommand, actor: string): Promise<{ ok: true }> {
  actionOf(command, 'scm.credential.delete')
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = command.credentialId === undefined ? undefined : stringOf(command.credentialId, 'credentialId', 200)
  const provider = providerOf(command.provider)
  stringOf(command.maintainedBy, 'maintainedBy', 256)
  await deps.database.transaction(async client => {
    const table = tableName(client, 'scm_managed_credentials')
    const where = credentialId !== undefined ? 'credential_id = $1 AND connection_id = $2' : 'connection_id = $1'
    const values = credentialId !== undefined ? [credentialId, connectionId] : [connectionId]
    const deleted = client.dialect === 'mysql'
      ? await query<{ instance: string }>(client, `SELECT instance FROM ${table} WHERE ${where} FOR UPDATE`, values)
      : await query<{ instance: string }>(client, `DELETE FROM ${table} WHERE ${where} RETURNING instance`, values)
    if (client.dialect === 'mysql') await query(client, `DELETE FROM ${table} WHERE ${where}`, values)
    for (const row of deleted.rows) await insertCredentialEvent(client, provider, connectionId, row.instance, 'removed', actor)
  })
  return { ok: true }
}

export async function checkCredential(deps: ScmOperationDeps, command: RawScmCommand, actor: string): Promise<ScmCredentialCheck> {
  actionOf(command, 'scm.credential.check')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  keyConfigFor(deps, provider)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const instance = policy.resolveInstance(deps.scm, command.instance, { allowChanged: true })
  const expectedAccountId = stringOf(command.expectedAccountId, 'expectedAccountId', 256)
  let token: string
  try {
    token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  } catch (error) {
    if (error instanceof Error && error.message === `${provider}-credential-corrupt`) return outcome(`${provider}-credential-corrupt`)
    throw error
  }
  let identity: { accountId: string; login: string }
  try {
    identity = await identityOf(deps, provider, instance, token, connectionId)
  } catch (error) {
    const known = new Set([`${provider}-access-denied`, `${provider}-rate-limited`, `${provider}-unavailable`])
    if (error instanceof Error && known.has(error.message)) {
      if (error.message === `${provider}-access-denied`) {
        await deps.database.transaction(async client => insertCredentialEvent(client, provider, connectionId, instance, 'auth_failed', actor))
        return outcome(`${provider}-access-denied`)
      }
      return outcome(error.message)
    }
    throw error
  }
  return identity.accountId === expectedAccountId ? outcome() : outcome(`${provider}-account-mismatch`)
}

export async function listRepositories(deps: ScmOperationDeps, command: RawScmCommand): Promise<ScmPage<ScmAccessibleRepository>> {
  actionOf(command, 'scm.repositories.list')
  const provider = providerOf(command.provider)
  const instance = providerPolicyOf(provider).resolveInstance(deps.scm, command.instance)
  const page = pageOf(command.page)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  const providerObject = deps.providerOf(provider)
  const listRepos = typeof providerObject.listRepositories === 'function' ? providerObject.listRepositories : fail(503, `provider ${provider} cannot list repositories`)
  const { call, connection } = callContextOf(deps, providerObject, instance, token, connectionId)
  let listing
  try {
    listing = await listRepos.call(providerObject, call, connection, { page: String(page), perPage: 50 })
  } catch (error) {
    return mapUpstream(provider, error)
  }
  return { items: listing.items.map(item => accessibleRepositoryOf(provider, instance, item)), ...(listing.nextPage !== null ? { nextPage: page + 1 } : {}) }
}

export async function resolveRepository(deps: ScmOperationDeps, command: RawScmCommand): Promise<ScmAccessibleRepository> {
  actionOf(command, 'scm.repository.resolve')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  const instance = policy.resolveInstance(deps.scm, command.instance)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const configured = commandConfiguredOf(command.configured)
  const token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  if (configured.external) {
    if (configured.external.provider !== provider || configured.external.instance !== instance || !/^[1-9][0-9]*$/.test(configured.external.repositoryId)) {
      fail(409, `项目仓库与当前 ${policy.displayName} 平台不匹配`)
    }
    const providerObject = deps.providerOf(provider)
    const resolved = typeof providerObject.getRepositoryById === 'function'
      ? await repositoryByIdOf(deps, provider, instance, token, connectionId, configured.external.repositoryId)
      : await repositoryByPathOf(deps, provider, instance, token, connectionId, policy.configuredPath(instance, configured.identity))
    if (resolved.repositoryId !== configured.external.repositoryId) fail(409, `${provider}-repository-changed`)
    return resolved
  }
  const apiPath = policy.configuredPath(instance, configured.identity)
  return repositoryByPathOf(deps, provider, instance, token, connectionId, apiPath)
}

export async function assertRepository(deps: ScmOperationDeps, command: RawScmCommand): Promise<{ ok: true }> {
  actionOf(command, 'scm.repository.assert')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  const instance = policy.resolveInstance(deps.scm, command.instance)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const repositoryId = repositoryIdOf(command.repositoryId)
  const repositories = Array.isArray(command.repositories) ? command.repositories : fail(403, 'connection-project-repository-not-authorized')
  const configured = (repositories as unknown[]).map(commandConfiguredOf)
  if (configured.some(item => item.external?.provider === provider && item.external?.instance === instance && item.external?.repositoryId === repositoryId)) return { ok: true }
  const host = policy.repositoryHost(instance).toLowerCase()
  const paths = configured
    .filter(item => !item.external && item.identity.split('/')[0].toLowerCase() === host)
    .map(item => policy.configuredPath(instance, item.identity))
    .filter(name => name !== '')
  if (!paths.length) fail(403, 'connection-project-repository-not-authorized')
  const token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  const providerObject = deps.providerOf(provider)
  if (typeof providerObject.getRepositoryById === 'function') {
    const names = paths.map(name => name.toLowerCase())
    const target = await repositoryByIdOf(deps, provider, instance, token, connectionId, repositoryId)
    if (!names.includes(target.fullName.toLowerCase())) fail(403, 'connection-project-repository-not-authorized')
    return { ok: true }
  }
  const shared = callContextOf(deps, providerObject, instance, token, connectionId)
  for (const apiPath of paths) {
    const target = await repositoryByPathOf(deps, provider, instance, token, connectionId, apiPath, shared)
    if (target.repositoryId === repositoryId) return { ok: true }
  }
  return fail(403, 'connection-project-repository-not-authorized')
}

const sourcePageOf = async (deps: ScmOperationDeps, command: RawScmCommand, sync: boolean): Promise<ScmPage<ScmSourceSummary>> => {
  const provider = providerOf(command.provider)
  const instance = providerPolicyOf(provider).resolveInstance(deps.scm, command.instance)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const repositoryId = repositoryIdOf(command.repositoryId)
  const page = pageOf(command.page)
  const context = optionalRepositoryContextOf(command)
  const token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  const providerObject = deps.providerOf(provider)
  const listIssues = typeof providerObject.listIssues === 'function' ? providerObject.listIssues : fail(503, `provider ${provider} cannot list issues`)
  const shared = callContextOf(deps, providerObject, instance, token, connectionId)
  const accessible = await accessibleRepositoryForOperation(deps, provider, instance, token, connectionId, repositoryId, context, shared)
  const { call, connection } = shared
  const options = sync
    ? { page: String(page), sort: 'created' as const, direction: 'asc' as const, perPage: 5, maxResponseBytes: MAX_SYNC_RESPONSE_BYTES }
    : { page: String(page), sort: 'updated' as const, direction: 'desc' as const, perPage: 20 }
  let listing
  try {
    listing = await listIssues.call(providerObject, call, connection, accessible.repositoryId, accessible.fullName, options)
  } catch (error) {
    return mapUpstream(provider, error)
  }
  const items = listing.items
    .filter(item => !sync || item.pullRequest !== true)
    .map(item => summaryOf(currentOfIssue(provider, instance, repositoryId, item)))
  return { items, ...(listing.nextPage !== null ? { nextPage: page + 1 } : {}) }
}

export function listSources(deps: ScmOperationDeps, command: RawScmCommand): Promise<ScmPage<ScmSourceSummary>> {
  actionOf(command, 'scm.sources.list')
  return sourcePageOf(deps, command, false)
}

export function syncSources(deps: ScmOperationDeps, command: RawScmCommand): Promise<ScmPage<ScmSourceSummary>> {
  actionOf(command, 'scm.sources.sync-list')
  return sourcePageOf(deps, command, true)
}

export async function getCurrentSource(deps: ScmOperationDeps, command: RawScmCommand): Promise<ScmCurrentSource> {
  actionOf(command, 'scm.source.get')
  const provider = providerOf(command.provider)
  const policy = providerPolicyOf(provider)
  const instance = policy.resolveInstance(deps.scm, command.instance)
  const connectionId = stringOf(command.connectionId, 'connectionId', 200)
  const credentialId = credentialIdOf(command.credentialId, connectionId)
  const ref = objectOf(command.sourceRef, 'sourceRef')
  if (ref.provider !== undefined && ref.provider !== provider) fail(400, 'sourceRef.provider must match the connection provider')
  if (ref.instance !== undefined && ref.instance !== instance) fail(409, `${provider}-instance-mismatch`)
  const sourceRef: ScmSourceRef = {
    provider,
    instance,
    repositoryId: repositoryIdOf(ref.repositoryId),
    kind: ref.kind === 'issue' || ref.kind === 'pull-request' ? ref.kind : fail(400, "sourceRef.kind must be 'issue' or 'pull-request'"),
    number: Number.isSafeInteger(ref.number) && (ref.number as number) >= 1 ? ref.number as number : fail(400, 'sourceRef.number must be a positive integer'),
  }
  const context = optionalRepositoryContextOf(command)
  const token = tokenOf(deps, provider, await loadCredential(deps, connectionId, credentialId, provider, instance))
  const providerObject = deps.providerOf(provider)
  const shared = callContextOf(deps, providerObject, instance, token, connectionId)
  const accessible = await accessibleRepositoryForOperation(deps, provider, instance, token, connectionId, sourceRef.repositoryId, context, shared)
  const { call, connection } = shared
  let current: ScmCurrentSource
  try {
    if (policy.usesIssueEndpointForSource(sourceRef.kind)) {
      const getIssue = typeof providerObject.getIssue === 'function' ? providerObject.getIssue : fail(503, `provider ${provider} cannot read issues`)
      current = currentOfIssue(provider, instance, sourceRef.repositoryId, await getIssue.call(providerObject, call, connection, sourceRef.repositoryId, accessible.fullName, sourceRef.number))
    } else {
      current = currentOfPullRequest(provider, instance, sourceRef.repositoryId, await providerObject.pullRequest(call, connection, sourceRef.repositoryId, accessible.fullName, sourceRef.number))
    }
  } catch (error) {
    return mapUpstream(provider, error)
  }
  if (current.sourceRef.number !== sourceRef.number || current.sourceRef.kind !== sourceRef.kind) fail(409, `${provider}-source-changed`)
  return current
}

export function handleScmOperation(deps: ScmOperationDeps, command: RawScmCommand, subject: string): Promise<unknown> | unknown {
  switch (String(command.action)) {
    case 'scm.systems': return listSystems(deps)
    case 'scm.operation-digest': return computeOperationDigest(deps, command)
    case 'scm.credential.verify': return verifyCredential(deps, command)
    case 'scm.credential.store': return storeCredential(deps, command, subject)
    case 'scm.credential.adopt': return adoptCredential(deps, command, subject)
    case 'scm.credential.delete': return deleteCredential(deps, command, subject)
    case 'scm.credential.check': return checkCredential(deps, command, subject)
    case 'scm.repositories.list': return listRepositories(deps, command)
    case 'scm.repository.resolve': return resolveRepository(deps, command)
    case 'scm.repository.assert': return assertRepository(deps, command)
    case 'scm.sources.list': return listSources(deps, command)
    case 'scm.sources.sync-list': return syncSources(deps, command)
    case 'scm.source.get': return getCurrentSource(deps, command)
    default: return fail(400, 'unsupported scm command')
  }
}

function query<Row>(client: PluginDatabaseTransaction, sql: string, values: unknown[]) {
  return client.query<Row>(...params(client, sql, values))
}
