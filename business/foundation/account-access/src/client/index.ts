// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { BUSINESS_CALL_TIMEOUT_CODE, BUSINESS_TRANSPORT_UNREACHABLE_CODE, businessCallLimit, businessResponseLimit, type ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import { PluginError, pluginStateErrorCode } from '@icode-teams/plugin-sdk/host'
import { EnterpriseLoginFlow } from './oauth.js'
import { accountOAuthCallbackPort, accountOAuthCallbackPortKey } from '@icode-teams/plugin-sdk/host'
import { contentUploadReferenceHeader } from '@icode-teams/plugin-sdk/host/content-stream'
import { AccountContentCache, type ContentDownload, type ContentUpload } from './content-cache.js'
import { createAccountCliOperationCache, executeAccountCli } from './cli.js'
import { registerDelegatedAccountAccess } from './delegated.js'
import { checkedApiTokenCommand, checkedDirectoryCommand, checkedEnterpriseCommand, checkedAccountRequestIdentity, accountRequestIdentityChanged, isApiTokenScope, isValidProfileText, type AccountCommand, type AccountProfile, type AccountServerCommand, type ApiTokenCreated, type ApiTokenScopeMetadata, type ApiTokenSummary, type BusinessSession, type SessionRotation } from '../contract.js'
import { accountServerUpgradeRequired } from './messages.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
type PendingRotation = SessionRotation & { userId: string; previousRefreshHash: string }
type StoredSession = { businessUrl: string } & ({ session: BusinessSession; username: string; pendingRotation?: PendingRotation } | { session: null; username?: never })
const defaultBusinessCallTimeoutMs = 10_000
const maxBusinessCallTimeoutMs = 25_000
const maxAgentResourcePublishCallTimeoutMs = 600_000
function checkedBusinessCallTimeout(value: unknown, componentId: string, input: unknown): number {
  const action = input && typeof input === 'object' && !Array.isArray(input) ? (input as { action?: unknown }).action : undefined
  const maximum = componentId === 'agent-resources-server' && action === 'version.publish' ? maxAgentResourcePublishCallTimeoutMs : maxBusinessCallTimeoutMs
  if (!Number.isSafeInteger(value) || (value as number) < 1_000 || (value as number) > maximum) {
    throw Object.assign(new Error(`business call timeout must be an integer between 1000 and ${maximum} ms`), { status: 400 })
  }
  return value as number
}

const checkedSession = (input: unknown): BusinessSession => {
  const value = input as BusinessSession
  if (!value || typeof value.userId !== 'string' || !value.userId || value.userId.length > 128
    || ![value.accessToken, value.refreshToken].every(token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token))) throw new Error('invalid business session')
  if (value.accessExpiresAt !== undefined && (typeof value.accessExpiresAt !== 'number' || !Number.isFinite(value.accessExpiresAt))) throw new Error('invalid business session')
  return { userId: value.userId, accessToken: value.accessToken, refreshToken: value.refreshToken, ...(value.accessExpiresAt !== undefined ? { accessExpiresAt: value.accessExpiresAt } : {}) }
}
const checkedPending = (value: PendingRotation, session: BusinessSession): PendingRotation => {
  if (!value || Object.keys(value).sort().join(',') !== 'nextAccessToken,nextRefreshToken,operationId,previousRefreshHash,userId'
    || typeof value.operationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.operationId)
    || value.userId !== session.userId || value.previousRefreshHash !== createHash('sha256').update(session.refreshToken).digest('hex')
    || ![value.nextAccessToken, value.nextRefreshToken].every(token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token))
    || new Set([session.accessToken, session.refreshToken, value.nextAccessToken, value.nextRefreshToken]).size !== 4) throw new Error('invalid pending session rotation')
  return value
}
const businessOrigin = (value: string) => {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) throw new Error('business URL must be an HTTPS origin or local test origin')
  return url.origin
}

const profileRequest = async <T>(request: () => Promise<T>): Promise<T> => {
  try { return await request() }
  catch (error) {
    if (error instanceof Error && /\b(invalid profile command|unsupported account command)\b/.test(error.message)) throw new Error(accountServerUpgradeRequired)
    throw error
  }
}
const checkedProfileResponse = (value: unknown): AccountProfile => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid account profile response')
  const row = value as Record<string, unknown>
  if (Object.keys(row).some(key => !['userId', 'username', 'displayName', 'department', 'employeeNumber', 'updatedAt', 'nameSource', 'confirmationRequired', 'directoryConfigured', 'enterpriseIdentity', 'changes'].includes(key))
    || typeof row.userId !== 'string' || !row.userId || row.userId.length > 128
    || typeof row.username !== 'string' || !row.username || row.username.length > 64
    || row.displayName !== undefined && (typeof row.displayName !== 'string' || !row.displayName || row.displayName.length > 128)
    || row.department !== undefined && (typeof row.department !== 'string' || !row.department || row.department.length > 256)
    || row.employeeNumber !== undefined && (typeof row.employeeNumber !== 'string' || row.employeeNumber.length > 128)
    || row.updatedAt !== undefined && (typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt)))
    || row.nameSource !== undefined && row.nameSource !== 'enterprise' && row.nameSource !== 'user'
    || typeof row.confirmationRequired !== 'boolean'
    || typeof row.directoryConfigured !== 'boolean'
    || typeof row.enterpriseIdentity !== 'boolean'
    || row.changes !== undefined && (!Array.isArray(row.changes) || row.changes.some(change => typeof change !== 'string'))) throw new Error('invalid account profile response')
  return row as unknown as AccountProfile
}

const checkedApiTokenScopeMetadata = (value: unknown): ApiTokenScopeMetadata => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid api token scope metadata response')
  const row = value as Record<string, unknown>
  if (Object.keys(row).sort().join(',') !== 'componentId,description,id,label'
    || !isApiTokenScope(row.id)
    || typeof row.label !== 'string' || !row.label
    || typeof row.description !== 'string' || !row.description
    || typeof row.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(row.componentId)) {
    throw new Error('invalid api token scope metadata response')
  }
  return { id: row.id, label: row.label, description: row.description, componentId: row.componentId }
}

const checkedApiTokenSummary = (value: unknown, allowSecret = false): ApiTokenSummary | ApiTokenCreated => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid api token response')
  const row = value as Record<string, unknown>
  const allowed = allowSecret
    ? ['id', 'userId', 'createdByUsername', 'createdByDisplayName', 'name', 'tokenPrefix', 'projectId', 'scopes', 'expiresAt', 'revokedAt', 'lastUsedAt', 'createdAt', 'token']
    : ['id', 'userId', 'createdByUsername', 'createdByDisplayName', 'name', 'tokenPrefix', 'projectId', 'scopes', 'expiresAt', 'revokedAt', 'lastUsedAt', 'createdAt']
  if (Object.keys(row).some(key => !allowed.includes(key))
    || typeof row.id !== 'string' || !row.id
    || typeof row.userId !== 'string' || !row.userId
    || (row.createdByUsername !== undefined && (typeof row.createdByUsername !== 'string' || !row.createdByUsername))
    || (row.createdByDisplayName !== undefined && (typeof row.createdByDisplayName !== 'string' || !row.createdByDisplayName))
    || typeof row.name !== 'string' || !row.name
    || typeof row.tokenPrefix !== 'string' || !row.tokenPrefix.startsWith('ict_')
    || typeof row.projectId !== 'string' || !row.projectId
    || !Array.isArray(row.scopes) || !row.scopes.length || !row.scopes.every(isApiTokenScope)
    || typeof row.expiresAt !== 'string' || !Number.isFinite(Date.parse(row.expiresAt))
    || (row.revokedAt !== null && (typeof row.revokedAt !== 'string' || !Number.isFinite(Date.parse(row.revokedAt))))
    || (row.lastUsedAt !== null && (typeof row.lastUsedAt !== 'string' || !Number.isFinite(Date.parse(row.lastUsedAt))))
    || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))
    || (allowSecret && (typeof row.token !== 'string' || !row.token.startsWith('ict_')))) {
    throw new Error('invalid api token response')
  }
  return row as unknown as ApiTokenSummary | ApiTokenCreated
}

const stateError = (message: string) => new PluginError(pluginStateErrorCode, message)

function transportCauseCodes(error: unknown): string {
  const pending: unknown[] = [error]
  const seen = new Set<unknown>()
  const codes = new Set<string>()
  while (pending.length && seen.size < 8) {
    const current = pending.shift()
    if (!(current instanceof Error) || seen.has(current)) continue
    seen.add(current)
    const code: unknown = Object.getOwnPropertyDescriptor(current, 'code')?.value
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) codes.add(code)
    const cause: unknown = Object.getOwnPropertyDescriptor(current, 'cause')?.value
    if (cause instanceof Error) pending.push(cause)
    if (current instanceof AggregateError) pending.push(...current.errors.slice(0, 8))
  }
  return [...codes].sort().join(',')
}

export default async function accountAccess(ctx: Context, config: ClientPluginConfig) {
  if (config.remoteDelegation?.mode === 'remote-headless') {
    registerDelegatedAccountAccess(ctx, config.remoteDelegation, version, config.dataDir)
    return
  }
  const contentCache = new AccountContentCache(join(config.dataDir, 'content-transfers'))
  ctx.effect(() => () => contentCache.close())
  const created = await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  const file = join(config.dataDir, 'session.json')
  let stored: StoredSession | null
  try { stored = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error instanceof SyntaxError) throw stateError('invalid stored business identity')
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!created) throw stateError('business session file is missing from initialized storage')
    stored = null
    await writeFile(file, 'null', { mode: 0o600, flag: 'wx' })
  }
  if (stored !== null) {
    if (!stored || typeof stored.businessUrl !== 'string') throw stateError('invalid stored business identity')
    let storedOrigin: string
    try { storedOrigin = businessOrigin(stored.businessUrl) } catch { throw stateError('invalid stored business identity') }
    if (storedOrigin !== stored.businessUrl) throw stateError('invalid stored business identity')
    if (stored.session === null) {
      if (stored.username !== undefined || Object.keys(stored).some(key => !['businessUrl', 'session'].includes(key))) throw stateError('invalid logged-out business identity')
    } else {
      if (typeof stored.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(stored.username)) throw stateError('invalid stored business identity')
      try { checkedSession(stored.session); if (stored.pendingRotation !== undefined) checkedPending(stored.pendingRotation, stored.session) } catch (error) { throw stateError(error instanceof Error ? error.message : String(error)) }
    }
  }
  let origin: string | undefined
  try { origin = config.businessUrl ? businessOrigin(config.businessUrl) : stored?.businessUrl } catch (error) {
    throw stateError(error instanceof Error ? error.message : String(error))
  }
  if (stored?.session && origin !== stored.businessUrl) throw stateError('configured business origin differs from stored identity')
  const serviceBindingId = origin ? 'sha256:' + createHash('sha256').update(new URL(config.businessUrl ?? origin).href).digest('hex') : undefined
  const callbackPort = accountOAuthCallbackPort(process.env[accountOAuthCallbackPortKey], {
    ICODE_CORE_PORT: process.env.ICODE_CORE_PORT, ICODE_DAEMON_PORT: process.env.ICODE_DAEMON_PORT, ICODE_UI_PORT: process.env.ICODE_UI_PORT,
  })
  const login = new EnterpriseLoginFlow({ callbackPort })
  ctx.effect(() => () => login.abort())
  let writes = Promise.resolve()
  type DeviceBindingState =
    | { status: 'idle' }
    | { status: 'binding' }
    | { status: 'activation-pending' }
    | { status: 'failed'; message: string }
  let deviceBinding: DeviceBindingState = { status: 'idle' }
  let bindingEpoch = 0
  const save = async (next: StoredSession | null, nextBinding?: DeviceBindingState) => {
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true })
      await rename(temporary, file)
      stored = next
      if (nextBinding) { bindingEpoch += 1; deviceBinding = nextBinding }
    } finally { await rm(temporary, { force: true }) }
  }
  if (origin && !stored?.session && stored?.businessUrl !== origin) await save({ businessUrl: origin, session: null })
  const request = async (componentId: string, input: unknown, token?: string, timeoutMs?: number, limitBytes = 1_048_576) => {
    if (!origin) throw new Error('business service origin is not configured')
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId)) throw new Error('invalid business component')
    if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) throw new Error('invalid business response limit')
    const requestTimeoutMs = timeoutMs ?? defaultBusinessCallTimeoutMs
    const limitText = limitBytes % 1_048_576 === 0 ? `${limitBytes / 1_048_576} MiB` : `${limitBytes} bytes`
    const url = new URL(`/business/${componentId}/call`, origin)
    const options: RequestInit = {
      method: 'POST', headers: { ...ctx.observe.headers(), 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(requestTimeoutMs > maxBusinessCallTimeoutMs ? { 'x-icode-business-call-timeout-ms': String(requestTimeoutMs) } : {}) },
      body: JSON.stringify({ input }), signal: AbortSignal.timeout(requestTimeoutMs), redirect: 'error',
    }
    let response: Response
    try {
      response = await fetch(url, options)
    } catch (error) {
      const action = input && typeof input === 'object' && !Array.isArray(input) ? (input as { action?: unknown }).action : undefined
      ctx.observe.event('account.request.transport-failed', {
        'request.component': componentId,
        ...(typeof action === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(action) ? { 'request.action': action } : {}),
        'error.cause.codes': transportCauseCodes(error),
      }, error)
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      const transportCode = isTimeout ? BUSINESS_CALL_TIMEOUT_CODE : BUSINESS_TRANSPORT_UNREACHABLE_CODE
      if (error instanceof Error && Object.isExtensible(error)) {
        const own = Object.getOwnPropertyDescriptor(error, 'code')
        if (!own || own.configurable) {
          Object.defineProperty(error, 'code', { value: transportCode, configurable: true, enumerable: true, writable: true })
          throw error
        }
        if (own.writable) {
          ;(error as { code?: string }).code = transportCode
          throw error
        }
      }
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { code: transportCode })
    }
    if (!response.body) throw new Error('business response body is missing')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limitBytes) { await reader.cancel(); throw new Error(`business response exceeds ${limitText}`) }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    let result: Record<string, unknown>
    try {
      result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    } catch {
      throw Object.assign(new Error(`business request failed (502): invalid JSON response (upstream HTTP ${response.status})`),
        { status: 502, upstreamStatus: response.status })
    }
    if (!response.ok) {
      const detail = typeof result?.error === 'string' && result.error ? `: ${result.error}` : ''
      const code = typeof result?.code === 'string' && result.code ? result.code : undefined
      throw Object.assign(new Error(`business request failed (${response.status})${detail}`), { status: response.status, ...(code ? { code } : {}) })
    }
    return result
  }
  const requestAccount = (input: AccountServerCommand, token?: string, timeoutMs?: number, limitBytes?: number) => request('account-access-server', input, token, timeoutMs, limitBytes)
  const authenticatedRequest = async (componentId: string, input: (token: string) => unknown, budgetMs: number, limitBytes = 1_048_576, context?: ClientPluginRequestContext) => {
      const expected = context?.expectedIdentity === undefined ? undefined : checkedAccountRequestIdentity(context.expectedIdentity)
      const assertIdentity = (session?: BusinessSession) => {
        if (expected && (expected.serviceBindingId !== serviceBindingId || expected.subject !== stored?.session?.userId
          || session !== undefined && expected.subject !== session.userId)) throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      assertIdentity()
      const timeoutMs = budgetMs
      const deadline = Date.now() + timeoutMs
      const budgetError = () => Object.assign(new Error(`business call exceeded its ${timeoutMs}ms budget`), { code: BUSINESS_CALL_TIMEOUT_CODE })
      const remaining = (): number => {
        const left = deadline - Date.now()
        if (left <= 0) throw budgetError()
        return left
      }
      const withinBudget = <T>(step: (timeoutMs: number) => Promise<T>): Promise<T> => {
        const left = remaining()
        return new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => reject(budgetError()), left)
          step(left).then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
        })
      }
      let session = await withinBudget(() => currentSession())
      const send = async (budget: number) => {
        assertIdentity(session)
        return request(componentId, input(session.accessToken), session.accessToken, budget, limitBytes)
      }
      try {
        return await withinBudget(send)
      } catch (error) {
        if ((error as { status?: number }).status !== 401) throw error
        assertIdentity()
        session = await withinBudget(() => renewSession('rejected-401'))
        return await withinBudget(send)
      }
  }
  const bindDeviceOnce = async (session: BusinessSession, username: string) => {
    if (!config.device) throw new Error('device management is not configured')
    const proof = await requestAccount({ action: 'issue-device-claim', nodeId: config.device.nodeId }, session.accessToken)
    if (proof.nodeId !== config.device.nodeId || proof.userId !== session.userId || typeof proof.claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof.claimToken)
      || typeof proof.expiresAt !== 'number' || proof.expiresAt <= Date.now()) throw new Error('invalid device claim response')
    const bound = await config.device.bind(proof.claimToken) as { userId?: string; username?: string } | null
    if (!bound || bound.userId !== session.userId || bound.username !== username) throw new Error('device binding confirmation mismatch')
    ctx.observe.event('account.device.bound', { bound: true })
    return { account: { userId: session.userId, username }, device: { nodeId: config.device.nodeId, bound: true } }
  }
  const bindDevice = async (session: BusinessSession, username: string) => {
    const attempt = ++bindingEpoch
    if (stored?.session?.userId === session.userId) deviceBinding = { status: 'binding' }
    try {
      const bound = await bindDeviceOnce(session, username)
      if (attempt === bindingEpoch && stored?.session?.userId === session.userId) {
        deviceBinding = config.device?.pending ? { status: 'activation-pending' } : { status: 'idle' }
      }
      return bound
    } catch (error) {
      const message = `账号已登录，但当前设备绑定失败：${error instanceof Error ? error.message : String(error)}`
      if (attempt === bindingEpoch && stored?.session?.userId === session.userId) {
        deviceBinding = { status: 'failed', message }
      }
      throw new Error(message)
    }
  }
  const renewalLeadMs = 60_000
  let renewing: Promise<BusinessSession> | undefined
  const renewals = new Set<Promise<BusinessSession>>()
  ctx.effect(() => async () => { while (renewals.size) await Promise.allSettled([...renewals]) })
  const rotateStored = async (current: StoredSession & { session: BusinessSession; username: string }, reason: string, allowExpiredReplay = true): Promise<BusinessSession> => {
    const resumingPending = current.pendingRotation !== undefined
    const pending = current.pendingRotation ?? checkedPending({ operationId: randomUUID(), userId: current.session.userId,
      previousRefreshHash: createHash('sha256').update(current.session.refreshToken).digest('hex'), nextAccessToken: randomBytes(32).toString('base64url'), nextRefreshToken: randomBytes(32).toString('base64url') }, current.session)
    if (!resumingPending) await save({ ...current, pendingRotation: pending })
    const reply = await requestAccount({ action: 'refresh', refreshToken: current.session.refreshToken, operationId: pending.operationId, nextAccessToken: pending.nextAccessToken, nextRefreshToken: pending.nextRefreshToken })
    if (Object.keys(reply).sort().join(',') !== 'accessExpiresAt,operationId,userId' || reply.operationId !== pending.operationId || reply.userId !== current.session.userId
      || !Number.isSafeInteger(reply.accessExpiresAt) || (reply.accessExpiresAt as number) <= 0) throw new Error('invalid session rotation response; sign in again if the original rotation has expired')
    const expiredReplay = (reply.accessExpiresAt as number) <= Date.now()
    if (expiredReplay && (!resumingPending || !allowExpiredReplay)) throw new Error('invalid session rotation response; sign in again if the original rotation has expired')
    const session = checkedSession({ userId: reply.userId, accessToken: pending.nextAccessToken, refreshToken: pending.nextRefreshToken, accessExpiresAt: reply.accessExpiresAt })
    const saved: StoredSession & { session: BusinessSession; username: string } = { businessUrl: origin!, session, username: current.username }
    await save(saved)
    if (expiredReplay && reason !== 'logout') return rotateStored(saved, reason, false)
    ctx.observe.event('account.session.saved', { componentId: 'account-access', version, action: 'refresh', authenticated: true, reason })
    return session
  }
  const renewSession = (reason: 'expired-before-request' | 'rejected-401' | 'manual'): Promise<BusinessSession> => {
    if (renewing) return renewing
    const target = stored?.session
    const run = ctx.observe.run('account.session.renew', { componentId: 'account-access', version, reason }, async operation => {
      const preceding = writes
      let release!: () => void
      writes = new Promise<void>(resolve => { release = resolve })
      await preceding
      try {
        const current = stored
        if (!current?.session) throw new Error('business login is required')
        if (reason !== 'manual' && current.session !== target) return current.session
        return await rotateStored(current, reason)
      } finally { release() }
    })
    renewing = run
    renewals.add(run)
    const settle = () => { renewals.delete(run); if (renewing === run) renewing = undefined }
    run.then(settle, settle)
    return run
  }
  const currentSession = async (): Promise<BusinessSession> => {
    const session = stored?.session
    if (!session) throw new Error('business login is required')
    if (!stored?.pendingRotation && (session.accessExpiresAt === undefined || session.accessExpiresAt > Date.now() + renewalLeadMs)) return session
    return renewSession('expired-before-request')
  }
  const contentPeers = new Set(['agent-execution', 'data-platform', 'session-management', 'agent-resources', 'team-collaboration', 'project-management', 'icode-bench'])
  const cliOperations = createAccountCliOperationCache()
  const call = async (input: unknown, _callPlugin?: unknown, _caller?: unknown, context?: ClientPluginRequestContext): Promise<unknown> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid account command')
    const transfer = input as Record<string, unknown>
    if (typeof transfer.action === 'string' && transfer.action.startsWith('account-cli.')) {
      return executeAccountCli(input, mapped => call(mapped, undefined, undefined, context), cliOperations)
    }
    if (transfer.action === 'content.download' || transfer.action === 'content.upload' || transfer.action === 'content.release'
      || transfer.action === 'content.transfer.download' || transfer.action === 'content.transfer.upload') {
      const caller = (_caller as { componentId?: unknown } | undefined)?.componentId
      if (typeof caller !== 'string' || !contentPeers.has(caller)) throw Object.assign(new Error('content transfers require an authorized content consumer peer'), { status: 403 })
      const expected = checkedAccountRequestIdentity(transfer.expectedIdentity)
      const fields = transfer.action === 'content.download' || transfer.action === 'content.transfer.download'
        ? 'action,componentId,expectedIdentity,reference,sha256,sizeBytes'
        : transfer.action === 'content.upload' || transfer.action === 'content.transfer.upload'
          ? 'action,componentId,expectedIdentity,path,reference,sha256,sizeBytes'
          : 'action,downloadId,expectedIdentity'
      if (Object.keys(transfer).filter(key => key !== 'timeoutMs').sort().join(',') !== fields || transfer.action === 'content.release' && transfer.timeoutMs !== undefined) throw new Error('invalid content transfer fields')
      if (context?.expectedIdentity && (context.expectedIdentity.subject !== expected.subject || context.expectedIdentity.serviceBindingId !== expected.serviceBindingId)) throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      const check = (session?: BusinessSession) => {
        if (!origin || expected.serviceBindingId !== serviceBindingId || expected.subject !== stored?.session?.userId
          || session !== undefined && expected.subject !== session.userId) throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      check()
      if (transfer.action === 'content.release') return contentCache.release(expected, caller, transfer.downloadId as string)
      const session = await currentSession()
      check(session)
      if (transfer.action === 'content.transfer.upload') {
        return contentCache.transferUpload(
          expected,
          caller,
          transfer as unknown as ContentUpload,
          (contentMd5Base64, signal) => fetch(new URL(`/business/${transfer.componentId}/content-upload-plan`, origin), {
            method: 'POST',
            headers: { ...ctx.observe.headers(), 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
            body: JSON.stringify({ reference: transfer.reference, contentMd5Base64 }),
            signal,
            redirect: 'error',
          }),
          (encodedReference, body, signal) => fetch(new URL(`/business/${transfer.componentId}/content-upload`, origin), {
            method: 'POST',
            headers: {
              ...ctx.observe.headers(),
              [contentUploadReferenceHeader]: encodedReference,
              'content-length': String(transfer.sizeBytes),
              'content-type': 'application/octet-stream',
              authorization: `Bearer ${session.accessToken}`,
            },
            body, duplex: 'half', signal, redirect: 'error',
          } as RequestInit & { duplex: 'half' }),
          () => check(session),
        )
      }
      const downloadContent = (signal: AbortSignal) => fetch(new URL(`/business/${transfer.componentId}/content`, origin), {
        method: 'POST',
        headers: { ...ctx.observe.headers(), 'content-type': 'application/json', 'accept-encoding': 'identity', authorization: `Bearer ${session.accessToken}` },
        body: JSON.stringify({ reference: transfer.reference }),
        signal,
        redirect: 'error',
      })
      if (transfer.action === 'content.transfer.download') {
        return contentCache.transferDownload(
          expected,
          caller,
          transfer as unknown as ContentDownload,
          signal => fetch(new URL(`/business/${transfer.componentId}/content-download-plan`, origin), {
            method: 'POST',
            headers: { ...ctx.observe.headers(), 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
            body: JSON.stringify({ reference: transfer.reference }),
            signal,
            redirect: 'error',
          }),
          downloadContent,
          () => check(session),
        )
      }
      if (transfer.action === 'content.upload') {
        return contentCache.upload(expected, caller, transfer as unknown as ContentUpload, (encodedReference, body, signal) => fetch(new URL(`/business/${transfer.componentId}/content-upload`, origin), {
          method: 'POST',
          headers: {
            ...ctx.observe.headers(),
            [contentUploadReferenceHeader]: encodedReference,
            'content-length': String(transfer.sizeBytes),
            'content-type': 'application/octet-stream',
            authorization: `Bearer ${session.accessToken}`,
          },
          body, duplex: 'half', signal, redirect: 'error',
        } as RequestInit & { duplex: 'half' }), () => check(session))
      }
      return contentCache.download(expected, caller, transfer as unknown as ContentDownload, downloadContent, () => check(session))
    }
    if (transfer.action === 'content-upload-plan' || transfer.action === 'content-download-plan') {
      const callerInfo = _caller as { componentId?: unknown; sourceKind?: unknown } | undefined
      const caller = callerInfo?.componentId
      if (context?.hostOperation !== 'remote-content-plan' || typeof caller !== 'string' || !caller || callerInfo?.sourceKind !== 'teams') {
        throw Object.assign(new Error('content plans require a delegated remote host operation'), { status: 403 })
      }
      const expected = checkedAccountRequestIdentity(transfer.expectedIdentity)
      const allowedFields = transfer.action === 'content-upload-plan'
        ? new Set(['action', 'componentId', 'expectedIdentity', 'reference', 'contentMd5Base64'])
        : new Set(['action', 'componentId', 'expectedIdentity', 'reference'])
      if (Object.keys(transfer).some(key => !allowedFields.has(key))
        || typeof transfer.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(transfer.componentId)
        || !transfer.reference || typeof transfer.reference !== 'object' || Array.isArray(transfer.reference)
        || Buffer.byteLength(JSON.stringify(transfer.reference)) > 16 * 1024
        || (transfer.contentMd5Base64 !== undefined && (typeof transfer.contentMd5Base64 !== 'string' || transfer.contentMd5Base64.length > 64))) {
        throw Object.assign(new Error('invalid content plan fields'), { status: 400 })
      }
      if (context?.expectedIdentity && (context.expectedIdentity.subject !== expected.subject || context.expectedIdentity.serviceBindingId !== expected.serviceBindingId)) {
        throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      const check = (session?: BusinessSession) => {
        if (!origin || expected.serviceBindingId !== serviceBindingId || expected.subject !== stored?.session?.userId
          || session !== undefined && expected.subject !== session.userId) {
          throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
        }
      }
      check()
      const endpoint = transfer.action === 'content-upload-plan'
        ? `/business/${transfer.componentId}/content-upload-plan`
        : `/business/${transfer.componentId}/content-download-plan`
      const body = transfer.action === 'content-upload-plan'
        ? { reference: transfer.reference, ...(transfer.contentMd5Base64 !== undefined ? { contentMd5Base64: transfer.contentMd5Base64 } : {}) }
        : { reference: transfer.reference }
      const maxPlanBytes = 64 * 1024
      const fetchPlanOnce = async (activeSession: BusinessSession) => {
        check(activeSession)
        return fetch(new URL(endpoint, origin), {
          method: 'POST',
          headers: { ...ctx.observe.headers(), 'content-type': 'application/json', authorization: `Bearer ${activeSession.accessToken}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(maxBusinessCallTimeoutMs),
          redirect: 'error',
        })
      }
      let session = await currentSession()
      let response = await fetchPlanOnce(session)
      if (response.status === 401) {
        await response.body?.cancel()
        check()
        session = await renewSession('rejected-401')
        response = await fetchPlanOnce(session)
      }
      const chunks: Uint8Array[] = []
      let total = 0
      if (response.body) {
        const reader = response.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > maxPlanBytes) {
              await reader.cancel()
              throw Object.assign(new Error('content plan response exceeds size limit'), { status: 502 })
            }
            chunks.push(value)
          }
        } finally { reader.releaseLock() }
      }
      const text = Buffer.concat(chunks, total).toString('utf8')
      check(session)
      return { status: response.status, text }
    }
    if ((input as { action?: unknown }).action === 'content-credential') {
      const internal = context as (ClientPluginRequestContext & { readonly hostOperation?: 'content-credential' }) | undefined
      if (Object.keys(input).join(',') !== 'action' || internal?.hostOperation !== 'content-credential' || _caller !== undefined || !internal.expectedIdentity) {
        throw Object.assign(new Error('content credential requires a bound host operation'), { status: 403 })
      }
      const expected = checkedAccountRequestIdentity(internal.expectedIdentity)
      const check = (session?: BusinessSession) => {
        if (!origin || !serviceBindingId || expected.serviceBindingId !== serviceBindingId || expected.subject !== stored?.session?.userId
          || session !== undefined && expected.subject !== session.userId) throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      check()
      const session = await currentSession()
      check(session)
      return { businessUrl: origin, accessToken: session.accessToken, identity: { contractVersion: 1, subject: session.userId, serviceBindingId } }
    }
    const command = input as AccountCommand
    if (command.action === 'status') {
      const phase = login.phase()
      return {
        available: true,
        version,
        account: stored?.session ? { userId: stored.session.userId, username: stored.username } : null,
        ...(stored?.session && deviceBinding.status === 'binding' ? { deviceBindingPending: true } : {}),
        ...(stored?.session && deviceBinding.status === 'activation-pending' ? { deviceActivationPending: true } : {}),
        ...(stored?.session && deviceBinding.status === 'failed' ? { deviceBindError: deviceBinding.message } : {}),
        ...(phase ? { oauth: phase } : {}),
      }
    }
    if (command.action === 'request-identity') {
      if (Object.keys(command).join(',') !== 'action') throw new Error('invalid account request identity fields')
      if (!stored?.session || !serviceBindingId) throw new Error('business login is required')
      return { contractVersion: 1, subject: stored.session.userId, serviceBindingId }
    }
    if (command.action === 'api-token.scopes' || command.action === 'api-token.list' || command.action === 'api-token.revoke') {
      if (!stored?.session) throw new Error('business login is required')
      const checked = checkedApiTokenCommand(command)
      const result = await authenticatedRequest('account-access-server', () => checked, defaultBusinessCallTimeoutMs, businessCallLimit, context)
      if (checked.action === 'api-token.scopes') {
        if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray((result as { scopes?: unknown }).scopes)) {
          throw new Error('invalid api token scopes response')
        }
        return { scopes: (result as { scopes: unknown[] }).scopes.map(checkedApiTokenScopeMetadata) }
      }
      if (checked.action === 'api-token.list') {
        if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray((result as { items?: unknown }).items)) {
          throw new Error('invalid api token list response')
        }
        return { items: (result as { items: unknown[] }).items.map(item => checkedApiTokenSummary(item, false)) }
      }
      return checkedApiTokenSummary(result, false)
    }
    if (command.action === 'enterprise') {
      if (Object.keys(command).sort().join(',') !== 'action,input') throw new Error('invalid enterprise command fields')
      return authenticatedRequest('account-access-server', () => ({ action: 'enterprise', input: checkedEnterpriseCommand(command.input) }), defaultBusinessCallTimeoutMs, businessCallLimit, context)
    }
    if (command.action === 'profile-get' || command.action === 'profile-update' || command.action === 'profile-confirm' || command.action === 'profile-sync') {
      if (!stored?.session) throw new Error('business login is required')
      if (command.action === 'profile-get') {
        if (Object.keys(command).join(',') !== 'action') throw new Error('invalid profile command')
        return checkedProfileResponse(await profileRequest(() => authenticatedRequest('account-access-server', () => ({ action: 'profile-get', confirmation: true }), defaultBusinessCallTimeoutMs, businessCallLimit, context)))
      }
      if (command.action === 'profile-sync') {
        if (Object.keys(command).join(',') !== 'action') throw new Error('invalid profile command')
        return checkedProfileResponse(await profileRequest(() => authenticatedRequest('account-access-server', () => ({ action: 'profile-sync' }), defaultBusinessCallTimeoutMs, businessCallLimit, context)))
      }
      if (Object.keys(command).some(key => !['action', 'displayName', 'department'].includes(key))) throw new Error('invalid profile command')
      if (typeof command.displayName !== 'string') throw new Error('姓名不能为空')
      const displayName = command.displayName.trim()
      if (!isValidProfileText(displayName, 1, 64)) throw new Error('姓名长度需为 1-64 个有效字符且不能包含控制字符')
      let department: string | undefined
      if (command.department !== undefined) {
        if (typeof command.department !== 'string') throw new Error('部门格式无效')
        const trimmed = command.department.trim()
        if (!isValidProfileText(trimmed, 0, 128)) throw new Error('部门长度不能超过 128 个字符且不能包含控制字符')
        department = trimmed
      }
      return checkedProfileResponse(await profileRequest(() => authenticatedRequest('account-access-server', () => ({
        action: command.action,
        displayName,
        ...(department !== undefined ? { department } : {}),
        confirmation: true,
      }), defaultBusinessCallTimeoutMs, businessCallLimit, context)))
    }
    if (command.action === 'directory') {
      if (Object.keys(command).sort().join(',') !== 'action,input') throw new Error('invalid account directory fields')
      const input = checkedDirectoryCommand(command.input)
      const result = await authenticatedRequest('account-access-server', () => input, defaultBusinessCallTimeoutMs, businessCallLimit, context)
      if (!Array.isArray(result) || result.some(row => !row || typeof row !== 'object' || Array.isArray(row)
        || Object.keys(row).some(key => !['id', 'username', 'avatarDigest', ...(['employee', 'lookup-employees'].includes(input.action) ? ['employeeNumber', 'displayName', 'department'] : [])].includes(key))
        || typeof row.id !== 'string' || !row.id || row.id.length > 128 || typeof row.username !== 'string' || !row.username || row.username.length > 64
        || ['employee', 'lookup-employees'].includes(input.action) && (typeof row.employeeNumber !== 'string' || row.employeeNumber.length > 128)
        || row.displayName !== undefined && (typeof row.displayName !== 'string' || !row.displayName || row.displayName.length > 128)
        || row.department !== undefined && (typeof row.department !== 'string' || !row.department || row.department.length > 256)
        || row.avatarDigest !== undefined && (typeof row.avatarDigest !== 'string' || !row.avatarDigest || row.avatarDigest.length > 128))) throw new Error('invalid account directory response')
      return result
    }
    if (context?.expectedIdentity && command.action !== 'invoke' && command.action !== 'invoke-bound'
      && command.action !== 'avatar-image' && command.action !== 'avatar-upload') throw new Error('account retry identity is only supported for authenticated business invocation')
    if (command.action === 'market-credential') {
      if (Object.keys(input).join(',') !== 'action' || context?.hostOperation !== 'market-credential' || _caller !== undefined) {
        throw Object.assign(new Error('market credential requires a Core host operation'), { status: 403 })
      }
      if (!stored?.session) throw new Error('business login is required for plugin market')
      return { userId: stored.session.userId, accessToken: (await currentSession()).accessToken }
    }
    if (command.action === 'login-methods') {
      const methods = await requestAccount({ action: 'login-methods' })
      if (!Array.isArray(methods)) throw new Error('invalid login methods')
      return methods.map(method => method.kind === 'oauth2' && context?.browserLocation === 'remote' ? { ...method, browserMode: 'manual' } : method)
    }
    if (command.action === 'check-registration') return requestAccount({ action: 'check-registration', externalId: command.externalId })
    if (command.action === 'oauth-login') {
      const clientConfig = await requestAccount({ action: 'oauth-config' }) as Record<string, unknown>
      const authorizeUrl = clientConfig.authorizeUrl
      const clientId = clientConfig.clientId
      const scope = clientConfig.scope
      const callbackHost = clientConfig.callbackHost
      if (typeof authorizeUrl !== 'string') throw new Error('invalid oauth authorize configuration')
      const authorize = new URL(authorizeUrl)
      if (authorize.username || authorize.password || authorize.hash
        || (authorize.protocol !== 'https:' && !(authorize.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(authorize.hostname)))) throw new Error('invalid oauth authorize configuration')
      if (typeof clientId !== 'string' || !clientId || clientId.length > 256) throw new Error('invalid oauth client configuration')
      const host = callbackHost === 'localhost' ? 'localhost' as const : callbackHost === '127.0.0.1' ? '127.0.0.1' as const : undefined
      const started = await login.start({
        authorizeUrl, clientId, ...(host ? { callbackHost: host } : {}),
        ...(typeof scope === 'string' && scope ? { scope } : {}),
      }, context?.browserLocation === 'remote' ? 'manual' : undefined)
      return { oauth: login.phase(), authorizeUrl: started.authorizeUrl, ...(started.browserMode ? { browserMode: started.browserMode } : {}), ...(started.browserError ? { browserError: started.browserError } : {}) }
    }
    if (command.action === 'oauth-cancel') {
      if (!login.phase()) throw new Error('no authorization flow is in progress')
      login.abort()
      return { account: stored?.session ? { userId: stored.session.userId, username: stored.username } : null }
    }
    if (command.action === 'invoke' || command.action === 'invoke-bound') {
      const explicit = command.action === 'invoke-bound' && command.expectedIdentity !== undefined ? checkedAccountRequestIdentity(command.expectedIdentity) : undefined
      if (explicit && context?.expectedIdentity && (explicit.subject !== context.expectedIdentity.subject || explicit.serviceBindingId !== context.expectedIdentity.serviceBindingId)) throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      const boundContext = explicit ? { ...context, expectedIdentity: explicit } : context
      if (command.action === 'invoke-bound' && !boundContext?.expectedIdentity) throw new Error('bound business invocation requires its host request identity')
      if (!stored?.session) throw new Error('business login is required')
      if (typeof command.componentId !== 'string') throw new Error('business component is required')
      if (command.componentId === 'account-access-server' && (!command.input || typeof command.input !== 'object' || Array.isArray(command.input) || (command.input as { action?: unknown }).action !== 'status')) throw new Error('session operations require the dedicated account commands')
      const timeoutMs = command.timeoutMs === undefined ? defaultBusinessCallTimeoutMs : checkedBusinessCallTimeout(command.timeoutMs, command.componentId, command.input)
      return authenticatedRequest(command.componentId, () => command.input, timeoutMs, businessResponseLimit, boundContext)
    }
    if (command.action === 'refresh') {
      if (!stored?.session) throw new Error('business login is required')
      const session = await renewSession('manual')
      const device = config.device ? await bindDevice(session, stored.username) : undefined
      return device ?? { account: { userId: session.userId, username: stored.username } }
    }
    if (command.action === 'claim-device') {
      if (!stored?.session) throw new Error('business login is required')
      return bindDevice(await currentSession(), stored.username)
    }
    if (command.action === 'avatar-get' || command.action === 'avatar-image' || command.action === 'avatar-upload') {
      if (!stored?.session) throw new Error('business login is required')
      const limitBytes = command.action === 'avatar-image' ? 4 * 1024 * 1024 : 1_048_576
      const serverCommand = (): AccountServerCommand => command.action === 'avatar-upload'
        ? { action: 'avatar-upload', bytesBase64: command.bytesBase64, contentType: command.contentType }
        : { action: command.action }
      return authenticatedRequest('account-access-server', serverCommand, defaultBusinessCallTimeoutMs, limitBytes, context)
    }
    if (!['register', 'login', 'oauth-complete', 'logout'].includes(String(command.action))) throw new Error('unsupported account command')
    const preceding = writes
    let release!: () => void
    writes = new Promise<void>(resolve => { release = resolve })
    await preceding
    try {
      if (command.action === 'oauth-complete') {
        const proof = login.consume()
        const result = await requestAccount({ action: 'oauth-exchange', code: proof.code, codeVerifier: proof.verifier, redirectUri: proof.redirectUri })
        const session = checkedSession(result)
        if (result.registration !== undefined && result.registration !== 'created' && result.registration !== 'existing') throw new Error('invalid oauth registration outcome')
        const registration = result.registration === 'created' ? 'created' as const : 'existing' as const
        const status = await requestAccount({ action: 'status' }, session.accessToken)
        if (status.userId !== session.userId || typeof status.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(status.username)) throw new Error('business identity response mismatch')
        await save({ businessUrl: origin!, session, username: status.username }, config.device ? { status: 'binding' } : { status: 'idle' })
        ctx.observe.event('account.session.saved', { action: 'oauth-complete', authenticated: true })
        const device = config.device ? await bindDevice(session, status.username) : undefined
        return { ...(device ?? { account: { userId: session.userId, username: status.username } }), registration }
      }
      if (command.action === 'logout') {
        if (stored?.session) {
          let refreshToken = stored.session.refreshToken
          if (stored.pendingRotation) {
            try {
              refreshToken = (await rotateStored(stored, 'logout')).refreshToken
            } catch (error) {
              if ((error as { status?: number }).status !== 401) throw error
              refreshToken = stored.pendingRotation.nextRefreshToken
            }
          }
          const result = await requestAccount({ action: 'logout', refreshToken })
          if (result.ok !== true) throw new Error('business session revocation was not confirmed')
        }
        await save(origin ? { businessUrl: origin, session: null } : null, { status: 'idle' })
        return { account: null }
      }
      if (command.action !== 'register' && command.action !== 'login') throw new Error('unsupported account command')
      const result = await requestAccount({ action: command.action, username: command.username, password: command.password })
      const session = checkedSession(result)
      const status = await requestAccount({ action: 'status' }, session.accessToken)
      if (status.userId !== session.userId || typeof status.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(status.username)) throw new Error('business identity response mismatch')
      await save({ businessUrl: origin!, session, username: status.username }, config.device ? { status: 'binding' } : { status: 'idle' })
      ctx.observe.event('account.session.saved', { action: String(command.action), authenticated: true })
      const device = config.device ? await bindDevice(session, status.username) : undefined
      return device ?? { account: { userId: session.userId, username: status.username } }
    } finally { release() }
  }
  ctx.provide('account-access', { version, health: () => true, call })
}
