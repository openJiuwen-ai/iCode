// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type AuthKind = 'oauth2' | 'api-token' | 'server-exchange-token'
export type AuthStatus = 'authenticated' | 'anonymous' | 'authorizing' | 'awaiting-completion' | 'expired' | 'credentials-invalid' | 'error'

export const ENVELOPE_ALG = 'RSA-OAEP-256+A256GCM' as const
export const DEFAULT_SERVER_EXCHANGE_RESPONSE_PATHS = ['result.token', 'result.newToken', 'data.token', 'data.newToken', 'token'] as const
export const DEFAULT_X_AUTH_TOKEN_HEADER = 'X-AUTH-TOKEN'
export const DEFAULT_X_AUTH_TOKEN_ENV_VAR = 'ICODE_TEAMS_X_AUTH_TOKEN'
export const TEAMS_ENV_VAR_PATTERN = /^ICODE_TEAMS_[A-Z0-9_]{1,96}$/

export interface AuthSubject { userId: string; displayName?: string }

export interface AuthProviderState {
  id: string
  kind: AuthKind
  name: string
  status: AuthStatus
  subject?: AuthSubject
  expiresAt?: number
  lastError?: string
  envVar?: string
}

export interface ApiTokenSourceSettings {
  exchangeUrl: string
  responsePath: string[]
  headerName: string
  extraHeaders?: Record<string, string>
  ttlSeconds?: number
  loginBody?: Record<string, string>
}

export interface ServerExchangeTokenSettings {
  exchangeUrl: string
  responsePath: string[]
  headerName: string
  ttlSeconds?: number
  envVar?: string
}

export interface OAuth2SourceSettings {
  clientId: string
  authorizeUrl: string
  exchangeUrl: string
  userinfoUrl: string
  userinfoMethod: 'get' | 'post'
  callbackHost?: '127.0.0.1' | 'localhost'
  sessionTtlSeconds?: number
  scope?: string
  subjectClaims: string[]
  displayNameClaims: string[]
}

export type AuthSourceConfig =
  | { key: string; kind: 'oauth2'; name: string; targetBaseUrl: string; oauth2: OAuth2SourceSettings }
  | { key: string; kind: 'api-token'; name: string; targetBaseUrl: string; apiToken: ApiTokenSourceSettings }
  | { key: string; kind: 'server-exchange-token'; name: string; targetBaseUrl?: string; serverExchange: ServerExchangeTokenSettings }

export interface StoredAuthSession {
  sourceKey: string
  kind: AuthKind
  subject: AuthSubject
  accessToken: string
  refreshToken?: string
  obtainedAt: number
  expiresAt?: number
  credentialsInvalid?: boolean
  lastError?: string
}

export interface EncryptedEnvelope {
  alg: typeof ENVELOPE_ALG
  keyId: string
  encryptedKey: string
  iv: string
  ciphertext: string
  tag: string
}

export interface ExchangeKeyInfo {
  keyId: string
  alg: typeof ENVELOPE_ALG
  publicKeyPem: string
}

export interface ServerTokenExchangeResult {
  subject: AuthSubject
  accessToken: string
  expiresAt: number
}

export type ResolveEnvStatus = 'injected' | 'unconfigured' | 'credentials-invalid' | 'unavailable'

export interface ResolveEnvResult {
  env: Record<string, string>
  statuses: Record<string, ResolveEnvStatus>
  expiresAt?: number
}

export interface AuthTokenResult {
  token: string
  headerName: string
  subject: AuthSubject
  expiresAt?: number
}

export interface InvokeRequest { path: string; method?: string; body?: unknown; headers?: Record<string, string> }
export interface InvokeResult { status: number; body: unknown }

export interface LoginResult { state: AuthProviderState }

export type AuthCommand =
  | { action: 'list' }
  | { action: 'login'; sourceKey: string; input?: { account: string; password: string } }
  | { action: 'complete'; sourceKey: string }
  | { action: 'logout' | 'refresh' | 'diagnose'; sourceKey: string }
  | { action: 'get-token'; sourceKey: string; forceRefresh?: boolean }
  | { action: 'invoke'; sourceKey: string; request: InvokeRequest }
  | { action: 'resolve-env'; credentialKeys?: string[] }

export type AuthServerCommand =
  | { action: 'sources' }
  | { action: 'exchange-key' }
  | { action: 'token-exchange'; key: string; encrypted: EncryptedEnvelope }
  | { action: 'oauth-config'; key: string }
  | { action: 'oauth-exchange'; key: string; code: string; redirectUri: string; codeVerifier: string }
  | { action: 'oauth-refresh'; key: string; refreshToken: string }

export interface OAuthClientPublicConfig { authorizeUrl: string; clientId: string; scope?: string }

export interface OAuthExternalSession { subject: AuthSubject; accessToken: string; refreshToken?: string; expiresAt?: number }
export interface OAuthTokenRenewal { accessToken: string; refreshToken?: string; expiresAt?: number }

export interface AuthServerResponses {
  sources: AuthSourceConfig[]
  'exchange-key': ExchangeKeyInfo
  'token-exchange': ServerTokenExchangeResult
  'oauth-config': OAuthClientPublicConfig
  'oauth-exchange': OAuthExternalSession
  'oauth-refresh': OAuthTokenRenewal
}
export type AuthServerResult = AuthServerResponses[AuthServerCommand['action']]

export const sourceKey = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) throw new Error('invalid auth source key')
  return value
}
const name = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) throw new Error(`invalid auth ${field}`)
  return value.trim()
}
const origin = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(`invalid auth ${field}`)
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) throw new Error(`auth ${field} must be an HTTPS origin or local test origin`)
  return url.origin
}
const endpoint = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(`invalid auth ${field}`)
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) throw new Error(`auth ${field} must be an HTTPS or local test endpoint`)
  return url.toString()
}
const headerToken = /^[A-Za-z0-9!#$%&'*+.^_|~-]{1,64}$/
const externalToken = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~+/=:-]{8,4096}$/.test(value)) throw new Error(`invalid auth ${field}`)
  return value
}
const claimPaths = (value: unknown, field: string, minimum: number): string[] => {
  if (!Array.isArray(value) || value.length < minimum || value.length > 8
    || value.some(claim => typeof claim !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(claim) || claim.includes('..'))) throw new Error(`invalid auth ${field}`)
  return [...value as string[]]
}
const checkedExtraHeaders = (value: unknown, label: string): Record<string, string> | undefined => {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length > 8
    || Object.entries(value).some(([key, entry]) => !headerToken.test(key) || typeof entry !== 'string' || entry.length > 512)) {
    throw new Error(`invalid ${label} extra headers`)
  }
  return { ...(value as Record<string, string>) }
}
const checkedTeamsEnvVar = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !TEAMS_ENV_VAR_PATTERN.test(value)) throw new Error('invalid auth envVar: must start with ICODE_TEAMS_')
  return value
}
const loginBodyTemplate = (value: unknown): Record<string, string> => {
  const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : undefined
  if (!entries || entries.length < 1 || entries.length > 8
    || !entries.some(([, entry]) => typeof entry === 'string' && entry.includes('$password'))
    || entries.some(([key, entry]) => !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)
      || typeof entry !== 'string' || entry.length < 1 || entry.length > 256 || entry.replace(/\$(?:account|password)/g, '').includes('$'))) throw new Error('invalid api-token login body')
  return Object.fromEntries(entries) as Record<string, string>
}
const invokeHeaderNames = ['accept']
const invokeHeaders = (value: unknown): Record<string, string> => {
  const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : undefined
  if (!entries || entries.length > 4 || new Set(entries.map(([key]) => key.toLowerCase())).size !== entries.length
    || entries.some(([key, entry]) => !invokeHeaderNames.includes(key.toLowerCase())
      || typeof entry !== 'string' || entry.length < 1 || entry.length > 512 || entry.trim() !== entry || /[^\x20-\x7e]/.test(entry))) throw new Error('invalid auth invoke headers')
  return Object.fromEntries(entries) as Record<string, string>
}

export const checkedSubject = (value: unknown): AuthSubject => {
  if (!value || typeof value !== 'object') throw new Error('invalid auth subject')
  const subject = value as AuthSubject
  if (typeof subject.userId !== 'string' || !subject.userId || subject.userId.length > 128) throw new Error('invalid auth subject')
  if (subject.displayName !== undefined && (typeof subject.displayName !== 'string' || subject.displayName.length > 128)) throw new Error('invalid auth subject')
  return { userId: subject.userId, ...(subject.displayName !== undefined ? { displayName: subject.displayName } : {}) }
}

const base64Field = (value: unknown, field: string, maxLength: number): string => {
  if (typeof value !== 'string' || value.length < 4 || value.length > maxLength || !/^[A-Za-z0-9+/=]+$/.test(value)) {
    throw new Error(`invalid encrypted envelope ${field}`)
  }
  return value
}

export const checkedEncryptedEnvelope = (value: unknown): EncryptedEnvelope => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid encrypted envelope')
  const envelope = value as Record<string, unknown>
  if (Object.keys(envelope).sort().join(',') !== 'alg,ciphertext,encryptedKey,iv,keyId,tag') throw new Error('invalid encrypted envelope fields')
  if (envelope.alg !== ENVELOPE_ALG) throw new Error('unsupported encrypted envelope algorithm')
  if (typeof envelope.keyId !== 'string' || !/^[a-f0-9]{16}$/.test(envelope.keyId)) throw new Error('invalid encrypted envelope keyId')
  return {
    alg: ENVELOPE_ALG,
    keyId: envelope.keyId,
    encryptedKey: base64Field(envelope.encryptedKey, 'encryptedKey', 2048),
    iv: base64Field(envelope.iv, 'iv', 64),
    ciphertext: base64Field(envelope.ciphertext, 'ciphertext', 16_384),
    tag: base64Field(envelope.tag, 'tag', 64),
  }
}

export const checkedExchangeKeyInfo = (value: unknown): ExchangeKeyInfo => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid exchange key response')
  const info = value as Record<string, unknown>
  if (info.alg !== ENVELOPE_ALG) throw new Error('unsupported exchange key algorithm')
  if (typeof info.keyId !== 'string' || !/^[a-f0-9]{16}$/.test(info.keyId)) throw new Error('invalid exchange keyId')
  if (typeof info.publicKeyPem !== 'string' || !info.publicKeyPem.includes('BEGIN PUBLIC KEY') || info.publicKeyPem.length > 4096) throw new Error('invalid exchange public key')
  return { keyId: info.keyId, alg: ENVELOPE_ALG, publicKeyPem: info.publicKeyPem }
}

export const checkedServerTokenExchangeResult = (value: unknown): ServerTokenExchangeResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid server token exchange response')
  const result = value as ServerTokenExchangeResult
  if (typeof result.expiresAt !== 'number' || !Number.isFinite(result.expiresAt) || result.expiresAt <= 0) throw new Error('invalid server token exchange expiry')
  return {
    subject: checkedSubject(result.subject),
    accessToken: externalToken(result.accessToken, 'access token'),
    expiresAt: result.expiresAt,
  }
}

export const checkedSourceConfig = (value: unknown): AuthSourceConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid auth source config')
  const config = value as AuthSourceConfig
  if (typeof config.kind !== 'string' || !['oauth2', 'api-token', 'server-exchange-token'].includes(config.kind)) throw new Error('invalid auth source kind')
  const key = sourceKey(config.key)
  const sourceName = name(config.name, 'source name')
  if (config.kind === 'oauth2') {
    const settings = config.oauth2
    if (!settings || typeof settings !== 'object') throw new Error('oauth2 source requires oauth2 settings')
    if (typeof settings.clientId !== 'string' || !settings.clientId || settings.clientId.length > 256) throw new Error('invalid oauth2 client id')
    if (settings.userinfoMethod !== 'get' && settings.userinfoMethod !== 'post') throw new Error('invalid oauth2 userinfo method')
    if (settings.callbackHost !== undefined && settings.callbackHost !== '127.0.0.1' && settings.callbackHost !== 'localhost') throw new Error('invalid oauth2 callback host')
    if (settings.sessionTtlSeconds !== undefined && (!Number.isInteger(settings.sessionTtlSeconds) || settings.sessionTtlSeconds < 60 || settings.sessionTtlSeconds > 2_592_000)) throw new Error('invalid oauth2 session ttl')
    if (settings.scope !== undefined && (typeof settings.scope !== 'string' || settings.scope.length > 512)) throw new Error('invalid oauth2 scope')
    return {
      key,
      name: sourceName,
      targetBaseUrl: origin(config.targetBaseUrl, 'target base URL'),
      kind: 'oauth2',
      oauth2: {
        clientId: settings.clientId,
        authorizeUrl: endpoint(settings.authorizeUrl, 'authorize URL'),
        exchangeUrl: endpoint(settings.exchangeUrl, 'exchange URL'),
        userinfoUrl: endpoint(settings.userinfoUrl, 'userinfo URL'),
        userinfoMethod: settings.userinfoMethod,
        ...(settings.callbackHost !== undefined ? { callbackHost: settings.callbackHost } : {}),
        ...(settings.sessionTtlSeconds !== undefined ? { sessionTtlSeconds: settings.sessionTtlSeconds } : {}),
        ...(settings.scope !== undefined ? { scope: settings.scope } : {}),
        subjectClaims: claimPaths(settings.subjectClaims, 'subject claims', 1),
        displayNameClaims: claimPaths(settings.displayNameClaims, 'display name claims', 0),
      },
    }
  }
  if (config.kind === 'api-token') {
    const settings = config.apiToken
    if (!settings || typeof settings !== 'object') throw new Error('api-token source requires apiToken settings')
    if (!Array.isArray(settings.responsePath) || settings.responsePath.length < 1 || settings.responsePath.length > 8
      || settings.responsePath.some(segment => typeof segment !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(segment) || segment.includes('..'))) throw new Error('invalid api-token response path')
    if (typeof settings.headerName !== 'string' || !headerToken.test(settings.headerName)) throw new Error('invalid api-token header name')
    const extraHeaders = checkedExtraHeaders(settings.extraHeaders, 'api-token')
    if (settings.ttlSeconds !== undefined && (!Number.isInteger(settings.ttlSeconds) || settings.ttlSeconds < 60 || settings.ttlSeconds > 2_592_000)) throw new Error('invalid api-token ttl')
    const loginBody = settings.loginBody === undefined ? undefined : loginBodyTemplate(settings.loginBody)
    return {
      key,
      name: sourceName,
      targetBaseUrl: origin(config.targetBaseUrl, 'target base URL'),
      kind: 'api-token',
      apiToken: {
        exchangeUrl: endpoint(settings.exchangeUrl, 'exchange URL'),
        responsePath: [...settings.responsePath],
        headerName: settings.headerName,
        ...(extraHeaders !== undefined ? { extraHeaders } : {}),
        ...(settings.ttlSeconds !== undefined ? { ttlSeconds: settings.ttlSeconds } : {}),
        ...(loginBody !== undefined ? { loginBody } : {}),
      },
    }
  }
  const settings = config.serverExchange
  if (!settings || typeof settings !== 'object') throw new Error('server-exchange-token source requires serverExchange settings')
  if (!Array.isArray(settings.responsePath) || settings.responsePath.length < 1 || settings.responsePath.length > 8
    || settings.responsePath.some(segment => typeof segment !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(segment) || segment.includes('..'))) throw new Error('invalid server-exchange-token response path')
  if (typeof settings.headerName !== 'string' || !headerToken.test(settings.headerName)) throw new Error('invalid server-exchange-token header name')
  if (settings.ttlSeconds !== undefined && (!Number.isInteger(settings.ttlSeconds) || settings.ttlSeconds < 60 || settings.ttlSeconds > 2_592_000)) throw new Error('invalid server-exchange-token ttl')
  const envVar = checkedTeamsEnvVar(settings.envVar)
  const targetBaseUrl = config.targetBaseUrl !== undefined && config.targetBaseUrl !== '' ? origin(config.targetBaseUrl, 'target base URL') : undefined
  return {
    key,
    name: sourceName,
    ...(targetBaseUrl !== undefined ? { targetBaseUrl } : {}),
    kind: 'server-exchange-token',
    serverExchange: {
      exchangeUrl: endpoint(settings.exchangeUrl, 'exchange URL'),
      responsePath: [...settings.responsePath],
      headerName: settings.headerName,
      ...(settings.ttlSeconds !== undefined ? { ttlSeconds: settings.ttlSeconds } : {}),
      ...(envVar !== undefined ? { envVar } : {}),
    },
  }
}

export const checkedSourceList = (value: unknown): AuthSourceConfig[] => {
  if (!Array.isArray(value)) throw new Error('invalid auth source list')
  const sources = value.map(checkedSourceConfig)
  if (new Set(sources.map(source => source.key)).size !== sources.length) throw new Error('invalid auth source list')
  return sources
}

export const checkedSession = (value: unknown): StoredAuthSession => {
  if (!value || typeof value !== 'object') throw new Error('invalid auth session')
  const session = value as StoredAuthSession
  if (typeof session.kind !== 'string' || !['oauth2', 'api-token', 'server-exchange-token'].includes(session.kind)) throw new Error('invalid auth session kind')
  if (session.expiresAt !== undefined && (typeof session.expiresAt !== 'number' || !Number.isFinite(session.expiresAt))) throw new Error('invalid auth session expiry')
  if (typeof session.obtainedAt !== 'number' || !Number.isFinite(session.obtainedAt)) throw new Error('invalid auth session timestamp')
  if (session.credentialsInvalid !== undefined && typeof session.credentialsInvalid !== 'boolean') throw new Error('invalid auth session credentialsInvalid flag')
  if (session.lastError !== undefined && (typeof session.lastError !== 'string' || session.lastError.length > 512)) throw new Error('invalid auth session lastError')
  return {
    sourceKey: sourceKey(session.sourceKey),
    kind: session.kind,
    subject: checkedSubject(session.subject),
    accessToken: externalToken(session.accessToken, 'access token'),
    ...(session.refreshToken !== undefined ? { refreshToken: externalToken(session.refreshToken, 'refresh token') } : {}),
    obtainedAt: session.obtainedAt,
    ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
    ...(session.credentialsInvalid ? { credentialsInvalid: true } : {}),
    ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
  }
}

export const checkedAuthCommand = (value: unknown): AuthCommand => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid auth command')
  const command = value as AuthCommand
  if (command.action === 'list') return { action: 'list' }
  if (command.action === 'resolve-env') {
    const record = value as Record<string, unknown>
    if (Object.keys(record).some(key => !['action', 'credentialKeys'].includes(key))) throw new Error('invalid resolve-env command')
    const keys = record.credentialKeys
    if (keys !== undefined) {
      if (!Array.isArray(keys) || keys.length > 16) throw new Error('invalid resolve-env credentialKeys')
      return { action: 'resolve-env', credentialKeys: [...new Set(keys.map(sourceKey))] }
    }
    return { action: 'resolve-env' }
  }
  if (command.action === 'get-token') {
    const record = value as Record<string, unknown>
    if (Object.keys(record).some(key => !['action', 'sourceKey', 'forceRefresh'].includes(key))) throw new Error('invalid get-token command')
    const forceRefresh = record.forceRefresh
    if (forceRefresh !== undefined && typeof forceRefresh !== 'boolean') throw new Error('invalid get-token forceRefresh')
    return {
      action: 'get-token',
      sourceKey: sourceKey(command.sourceKey),
      ...(forceRefresh !== undefined ? { forceRefresh } : {}),
    }
  }
  if (command.action === 'invoke') {
    const request = (command as { request: unknown }).request
    if (!request || typeof request !== 'object') throw new Error('invalid auth invoke request')
    const invoke = request as InvokeRequest
    if (typeof invoke.path !== 'string' || !invoke.path.startsWith('/') || invoke.path.length > 2048 || invoke.path.split('/').includes('..')) throw new Error('invalid auth invoke path')
    if (invoke.method !== undefined && (typeof invoke.method !== 'string' || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(invoke.method))) throw new Error('invalid auth invoke method')
    if (invoke.body !== undefined) {
      const size = JSON.stringify(invoke.body).length
      if (size > 262_144) throw new Error('auth invoke body exceeds 256 KiB')
    }
    const headers = invoke.headers === undefined ? undefined : invokeHeaders(invoke.headers)
    return { action: 'invoke', sourceKey: sourceKey(command.sourceKey), request: { path: invoke.path, ...(invoke.method !== undefined ? { method: invoke.method } : {}), ...(invoke.body !== undefined ? { body: invoke.body } : {}), ...(headers !== undefined ? { headers } : {}) } }
  }
  if (command.action === 'login') {
    const input = (command as { input?: unknown }).input
    if (input !== undefined && (!input || typeof input !== 'object'
      || typeof (input as { account?: unknown }).account !== 'string' || (input as { account: string }).account.trim().length < 1 || (input as { account: string }).account.length > 128
      || typeof (input as { password?: unknown }).password !== 'string' || (input as { password: string }).password.length < 1 || (input as { password: string }).password.length > 256)) throw new Error('invalid api-token credentials')
    return { action: 'login', sourceKey: sourceKey(command.sourceKey), ...(input !== undefined ? { input: { account: (input as { account: string }).account, password: (input as { password: string }).password } } : {}) }
  }
  if (['complete', 'logout', 'refresh', 'diagnose'].includes(String(command.action))) {
    return { action: command.action as 'complete' | 'logout' | 'refresh' | 'diagnose', sourceKey: sourceKey(command.sourceKey) }
  }
  throw new Error('unsupported auth command')
}

export const checkedOAuthClientPublicConfig = (value: unknown): OAuthClientPublicConfig => {
  if (!value || typeof value !== 'object') throw new Error('invalid oauth client config response')
  const config = value as OAuthClientPublicConfig
  const url = typeof config.authorizeUrl === 'string' ? new URL(config.authorizeUrl) : undefined
  if (!url || url.username || url.password || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) throw new Error('invalid oauth authorize URL')
  if (typeof config.clientId !== 'string' || !config.clientId || config.clientId.length > 256) throw new Error('invalid oauth client id')
  if (config.scope !== undefined && (typeof config.scope !== 'string' || config.scope.length > 512)) throw new Error('invalid oauth scope')
  return { authorizeUrl: config.authorizeUrl, clientId: config.clientId, ...(config.scope !== undefined ? { scope: config.scope } : {}) }
}

export const checkedOAuthExternalSession = (value: unknown): OAuthExternalSession => {
  if (!value || typeof value !== 'object') throw new Error('invalid oauth exchange response')
  const session = value as OAuthExternalSession
  if (session.expiresAt !== undefined && (typeof session.expiresAt !== 'number' || !Number.isFinite(session.expiresAt))) throw new Error('invalid oauth session expiry')
  return {
    subject: checkedSubject(session.subject),
    accessToken: externalToken(session.accessToken, 'oauth access token'),
    ...(session.refreshToken !== undefined ? { refreshToken: externalToken(session.refreshToken, 'oauth refresh token') } : {}),
    ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
  }
}

export const checkedOAuthTokenRenewal = (value: unknown): OAuthTokenRenewal => {
  if (!value || typeof value !== 'object') throw new Error('invalid oauth refresh response')
  const renewal = value as OAuthTokenRenewal
  if (renewal.expiresAt !== undefined && (typeof renewal.expiresAt !== 'number' || !Number.isFinite(renewal.expiresAt))) throw new Error('invalid oauth renewal expiry')
  return {
    accessToken: externalToken(renewal.accessToken, 'oauth access token'),
    ...(renewal.refreshToken !== undefined ? { refreshToken: externalToken(renewal.refreshToken, 'oauth refresh token') } : {}),
    ...(renewal.expiresAt !== undefined ? { expiresAt: renewal.expiresAt } : {}),
  }
}

export interface HandoffCredential { sourceKey: string; account: string; password: string }

export const checkedHandoffCredentials = (value: unknown): HandoffCredential[] => {
  if (!Array.isArray(value) || value.length > 8) throw new Error('invalid auth handoff payload')
  const seen = new Set<string>()
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid auth handoff payload')
    const credential = entry as HandoffCredential
    const key = sourceKey(credential.sourceKey)
    if (seen.has(key)) throw new Error('invalid auth handoff payload')
    seen.add(key)
    if (typeof credential.account !== 'string' || !credential.account || credential.account.length > 128) throw new Error('invalid auth handoff account')
    if (typeof credential.password !== 'string' || !credential.password || credential.password.length > 256) throw new Error('invalid auth handoff password')
    return { sourceKey: key, account: credential.account, password: credential.password }
  })
}
