// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '@icode-teams/plugin-sdk/host'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { BusinessPrincipal, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import {
  DEFAULT_SERVER_EXCHANGE_RESPONSE_PATHS, DEFAULT_X_AUTH_TOKEN_HEADER, ENVELOPE_ALG,
  checkedSourceConfig, checkedSourceList,
  type AuthSourceConfig, type AuthSubject, type AuthServerCommand, type AuthServerResponses, type AuthServerResult,
} from '../contract.js'
import { ExchangeKeyMismatchError, decryptEnvelope } from '../shared/envelope.js'
import { requestJson } from '../shared/request.js'
import { loadOrCreateExchangeKey } from './rsa-key.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const componentId = 'auth-management-server'
const ENVELOPE_WINDOW_SECONDS = 60
const TOKEN_REGEX = /^[A-Za-z0-9._~+/=:-]{8,4096}$/

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const unsupportedCommand = (_command: never): never => fail(400, 'unsupported auth server command')
const splitList = (value: unknown): string[] => typeof value === 'string' && value.trim() ? value.split(',').map(part => part.trim()).filter(Boolean) : []
const parseExtraHeaders = (value: unknown): Record<string, string> | undefined => {
  const entries = splitList(value).slice(0, 8)
  if (!entries.length) return undefined
  const result: Record<string, string> = {}
  for (const entry of entries) {
    const separator = entry.indexOf('=')
    if (separator <= 0 || separator === entry.length - 1) return fail(400, 'invalid api-token extra headers (expected NAME=VALUE pairs)')
    result[entry.slice(0, separator)] = entry.slice(separator + 1)
  }
  return result
}
const parseLoginBody = (value: unknown): Record<string, string> | undefined => {
  const invalid = () => fail(400, 'invalid api-token login body (expected a JSON object)')
  if (value === undefined || value === '') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(String(value)) } catch { return invalid() }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid()
  return parsed as Record<string, string>
}
const parseNumber = (value: unknown, field: string): number | undefined => {
  if (value === undefined || value === '') return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return fail(400, `invalid ${field}: an integer number of seconds is required`)
  return parsed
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

const extractExchangeToken = (body: unknown, paths: string[]): string | undefined => {
  for (const path of paths) {
    let current: unknown = body
    for (const segment of path.split('.')) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) { current = undefined; break }
      current = (current as Record<string, unknown>)[segment]
    }
    if (typeof current === 'string') {
      const trimmed = current.trim()
      if (TOKEN_REGEX.test(trimmed)) return trimmed
    }
  }
  return undefined
}

const extractUpstreamError = (body: unknown): string => {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    for (const field of ['message', 'msg', 'error']) {
      if (typeof record[field] === 'string' && record[field].trim()) return record[field].trim().slice(0, 200)
    }
  }
  return 'authentication failed'
}

const readTokenResponse = async (body: unknown): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> => {
  if (!body || typeof body !== 'object') return fail(502, 'oauth token endpoint returned no JSON object')
  const token = body as Record<string, unknown>
  const accessToken = token.access_token
  const refreshToken = token.refresh_token
  const expiresIn = token.expires_in
  if (typeof accessToken !== 'string' || !accessToken) return fail(502, 'oauth token endpoint response has no access token')
  if (refreshToken !== undefined && typeof refreshToken !== 'string') return fail(502, 'oauth token endpoint returned an invalid refresh token')
  if (expiresIn !== undefined && (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0)) return fail(502, 'oauth token endpoint returned an invalid expiry')
  return {
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1_000 } : {}),
  }
}

export default async function authManagementServer(ctx: Context, config: ServerPluginConfig) {
  const file = join(config.dataDir, 'auth-sources.json')
  const created = (await mkdir(config.dataDir, { recursive: true, mode: 0o700 })) !== undefined
  let sources: AuthSourceConfig[]
  try {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    sources = checkedSourceList(stored)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!created) throw new Error('auth source store is missing from an initialized directory')
    sources = []
    await writeFile(file, '[]', { mode: 0o600, flag: 'wx' })
  }
  const exchangeKey = await loadOrCreateExchangeKey(config.dataDir)
  const usedNonces = new Map<string, number>()
  const consumeNonce = (scopeKey: string, nowMs: number) => {
    for (const [entry, expiresAt] of usedNonces) {
      if (expiresAt <= nowMs) usedNonces.delete(entry)
    }
    if (usedNonces.has(scopeKey)) return fail(400, 'replay detected: nonce already used')
    if (usedNonces.size >= 10_000) return fail(429, 'too many concurrent exchange requests')
    usedNonces.set(scopeKey, nowMs + ENVELOPE_WINDOW_SECONDS * 1_000)
  }

  let writes = Promise.resolve()
  const save = async (next: AuthSourceConfig[]) => {
    const preceding = writes
    let release!: () => void
    writes = new Promise<void>(resolve => { release = resolve })
    await preceding
    try {
      const validated = checkedSourceList(next)
      await writeFile(`${file}.tmp`, JSON.stringify(validated), { mode: 0o600 })
      await rename(`${file}.tmp`, file)
      sources = validated
    } finally { release() }
  }
  const source = (key: unknown): AuthSourceConfig => {
    if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return fail(400, 'invalid auth source key')
    const found = sources.find(entry => entry.key === key)
    if (!found) return fail(404, 'unknown auth source')
    return found
  }
  const oauthSource = (key: unknown): AuthSourceConfig & { kind: 'oauth2' } => {
    const found = source(key)
    if (found.kind !== 'oauth2') return fail(400, 'this command only applies to oauth2 sources')
    return found
  }
  const serverExchangeSource = (key: unknown): AuthSourceConfig & { kind: 'server-exchange-token' } => {
    const found = source(key)
    if (found.kind !== 'server-exchange-token') return fail(400, 'this command only applies to server-exchange-token sources')
    return found
  }

  const secretFor = (entry: AuthSourceConfig & { kind: 'oauth2' }): string => {
    const name = `ICODE_AUTH_SECRET_${entry.key.toUpperCase().replaceAll('-', '_')}`
    const secret = process.env[name]
    if (typeof secret !== 'string' || !secret || secret.length > 4_096) return fail(500, `oauth client secret is not configured for ${entry.key} (expected env ${name})`)
    return secret
  }

  const hwCredentialsFor = (entry: AuthSourceConfig & { kind: 'server-exchange-token' }): { hwId: string; hwAppKey: string } => {
    const suffix = entry.key.toUpperCase().replaceAll('-', '_')
    const idName = `ICODE_AUTH_HW_ID_${suffix}`
    const keyName = `ICODE_AUTH_HW_APPKEY_${suffix}`
    const hwId = process.env[idName]
    const hwAppKey = process.env[keyName]
    if (typeof hwId !== 'string' || !hwId.trim() || hwId.length > 512) {
      return fail(500, `server-exchange application id is not configured for ${entry.key} (expected env ${idName})`)
    }
    if (typeof hwAppKey !== 'string' || !hwAppKey.trim() || hwAppKey.length > 4_096) {
      return fail(500, `server-exchange application key is not configured for ${entry.key} (expected env ${keyName})`)
    }
    return { hwId: hwId.trim(), hwAppKey: hwAppKey.trim() }
  }

  const exchange = async (entry: AuthSourceConfig & { kind: 'oauth2' }, input: { code: string; redirectUri: string; codeVerifier: string }): Promise<{ subject: AuthSubject } & { accessToken: string; refreshToken?: string; expiresAt?: number }> => {
    const form = new URLSearchParams({
      grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri,
      client_id: entry.oauth2.clientId, client_secret: secretFor(entry), code_verifier: input.codeVerifier,
    })
    const tokenResult = await requestJson(entry.oauth2.exchangeUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), timeoutMs: 15_000,
    })
    if (tokenResult.status !== 200) return fail(502, `oauth token endpoint rejected the exchange (${tokenResult.status})`)
    const tokens = await readTokenResponse(tokenResult.body)
    const userinfoResult = entry.oauth2.userinfoMethod === 'post'
      ? await requestJson(entry.oauth2.userinfoUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: entry.oauth2.clientId, access_token: tokens.accessToken, ...(entry.oauth2.scope ? { scope: entry.oauth2.scope } : {}) }),
      })
      : await requestJson(entry.oauth2.userinfoUrl, { method: 'GET', headers: { authorization: `Bearer ${tokens.accessToken}` } })
    if (userinfoResult.status !== 200) return fail(502, `oauth userinfo endpoint failed (${userinfoResult.status})`)
    const userId = claim(userinfoResult.body, entry.oauth2.subjectClaims)
    if (userId === undefined) return fail(502, 'oauth subject claim not found in the userinfo response')
    const displayName = claim(userinfoResult.body, entry.oauth2.displayNameClaims)
    const expiresAt = entry.oauth2.sessionTtlSeconds !== undefined ? Date.now() + entry.oauth2.sessionTtlSeconds * 1_000 : tokens.expiresAt
    return { subject: { userId, ...(displayName !== undefined ? { displayName } : {}) }, ...tokens, ...(expiresAt !== undefined ? { expiresAt } : {}) }
  }

  ctx.provide(componentId, {
    version,
    health: () => true,
    async managementSnapshot() {
      return { sources: sources.map(({ key, kind, name }) => ({ key, kind, name })) }
    },
    async configure(values: RuntimeConfigValues) {
      const key = values.key
      if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return fail(400, 'invalid auth source key')
      const kind = values.kind
      let entry: AuthSourceConfig
      try {
        const ttlSeconds = parseNumber(values.ttlSeconds, 'api-token ttlSeconds')
        const sessionTtlSeconds = parseNumber(values.sessionTtlSeconds, 'oauth2 sessionTtlSeconds')
        const loginBody = parseLoginBody(values.loginBody)
        if (kind === 'api-token') {
          const extraHeaders = parseExtraHeaders(values.extraHeaders)
          entry = checkedSourceConfig({
            key, kind: 'api-token', name: values.name, targetBaseUrl: values.targetBaseUrl,
            apiToken: {
              exchangeUrl: values.exchangeUrl,
              responsePath: splitList(values.responsePath),
              headerName: values.headerName,
              ...(extraHeaders !== undefined ? { extraHeaders } : {}),
              ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
              ...(loginBody !== undefined ? { loginBody } : {}),
            },
          })
        } else if (kind === 'server-exchange-token') {
          const configuredPaths = splitList(values.responsePath)
          const responsePath = configuredPaths.length ? configuredPaths : [...DEFAULT_SERVER_EXCHANGE_RESPONSE_PATHS]
          const headerName = typeof values.headerName === 'string' && values.headerName.trim() ? values.headerName.trim() : DEFAULT_X_AUTH_TOKEN_HEADER
          const envVar = typeof values.envVar === 'string' && values.envVar.trim() ? values.envVar.trim() : undefined
          const targetBaseUrl = typeof values.targetBaseUrl === 'string' && values.targetBaseUrl.trim() ? values.targetBaseUrl.trim() : undefined
          entry = checkedSourceConfig({
            key, kind: 'server-exchange-token', name: values.name,
            ...(targetBaseUrl !== undefined ? { targetBaseUrl } : {}),
            serverExchange: {
              exchangeUrl: values.exchangeUrl,
              responsePath,
              headerName,
              ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
              ...(envVar !== undefined ? { envVar } : {}),
            },
          })
        } else {
          entry = checkedSourceConfig({
            key, kind: 'oauth2', name: values.name, targetBaseUrl: values.targetBaseUrl,
            oauth2: {
              clientId: values.clientId,
              authorizeUrl: values.authorizeUrl,
              exchangeUrl: values.exchangeUrl,
              userinfoUrl: values.userinfoUrl,
              userinfoMethod: values.userinfoMethod as 'get' | 'post',
              ...(values.callbackHost !== undefined && values.callbackHost !== '' ? { callbackHost: values.callbackHost as '127.0.0.1' | 'localhost' } : {}),
              ...(sessionTtlSeconds !== undefined ? { sessionTtlSeconds } : {}),
              ...(values.scope !== undefined && values.scope !== '' ? { scope: values.scope } : {}),
              subjectClaims: splitList(values.subjectClaims),
              displayNameClaims: splitList(values.displayNameClaims),
            },
          })
        }
        await save([...sources.filter(item => item.key !== key), entry])
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : String(error))
      }
      return { ok: true, key }
    },
    async call(value: unknown, principal?: BusinessPrincipal): Promise<AuthServerResult> {
      if (!principal) return fail(401, 'business identity is required')
      const input = value as AuthServerCommand
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(400, 'invalid auth server command')
      if (input.action === 'sources') return sources satisfies AuthServerResponses['sources']
      if (input.action === 'exchange-key') {
        return { keyId: exchangeKey.keyId, alg: ENVELOPE_ALG, publicKeyPem: exchangeKey.publicKeyPem } satisfies AuthServerResponses['exchange-key']
      }
      if (input.action === 'token-exchange') {
        const entry = serverExchangeSource(input.key)
        let payload: ReturnType<typeof decryptEnvelope>
        try {
          payload = decryptEnvelope(exchangeKey.privateKeyPem, exchangeKey.keyId, input.encrypted)
        } catch (error) {
          if (error instanceof ExchangeKeyMismatchError) return fail(409, error.message)
          return fail(400, error instanceof Error ? error.message : String(error))
        }
        if (payload.sourceKey !== entry.key) return fail(400, 'envelope sourceKey does not match requested key')
        if (payload.subject !== principal.subject) return fail(403, 'envelope subject does not match authenticated user')
        const nowMs = Date.now()
        const nowSeconds = Math.floor(nowMs / 1_000)
        if (Math.abs(nowSeconds - payload.timestamp) > ENVELOPE_WINDOW_SECONDS) return fail(400, 'envelope timestamp outside allowed 60s window')
        consumeNonce(`${principal.subject}:${entry.key}:${payload.nonce}`, nowMs)
        const account = payload.account.trim()
        const password = payload.password
        if (!account || !password) return fail(400, 'account and password are required')
        const { hwId, hwAppKey } = hwCredentialsFor(entry)
        return ctx.observe.run('auth-server.token-exchange', { componentId, version, 'component.role': 'server', key: entry.key }, async operation => {
          let upstream: Awaited<ReturnType<typeof requestJson>>
          try {
            upstream = await requestJson(entry.serverExchange.exchangeUrl, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'X-HW-ID': hwId,
                'X-HW-APPKEY': hwAppKey,
              },
              body: JSON.stringify({ account, password }),
              timeoutMs: 15_000,
            })
          } catch (error) {
            return fail(502, `upstream-unavailable: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (upstream.status === 401 || upstream.status === 403) {
            return fail(401, `invalid-credentials: ${extractUpstreamError(upstream.body)}`)
          }
          if (upstream.status >= 500) {
            return fail(502, `upstream-unavailable: token endpoint failed (${upstream.status})`)
          }
          const token = upstream.status === 200 ? extractExchangeToken(upstream.body, entry.serverExchange.responsePath) : undefined
          if (!token) {
            const detail = extractUpstreamError(upstream.body)
            return fail(401, `invalid-credentials: ${detail}`)
          }
          const ttlSeconds = entry.serverExchange.ttlSeconds ?? 86_400
          const expiresAt = Date.now() + ttlSeconds * 1_000
          operation.event('token-exchange.completed', { key: entry.key, subject: account })
          operation.result({ outcome: 'exchanged', key: entry.key, subject: account })
          return { subject: { userId: account }, accessToken: token, expiresAt } satisfies AuthServerResponses['token-exchange']
        })
      }
      if (input.action === 'oauth-config') {
        const entry = oauthSource(input.key)
        return { authorizeUrl: entry.oauth2.authorizeUrl, clientId: entry.oauth2.clientId, ...(entry.oauth2.scope !== undefined ? { scope: entry.oauth2.scope } : {}) } satisfies AuthServerResponses['oauth-config']
      }
      if (input.action === 'oauth-exchange') {
        const entry = oauthSource(input.key)
        const code = input.code
        const redirectUri = input.redirectUri
        const codeVerifier = input.codeVerifier
        if (typeof code !== 'string' || !code || code.length > 4096) return fail(400, 'invalid authorization code')
        if (typeof redirectUri !== 'string' || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/callback$/.test(redirectUri)) return fail(400, 'redirect URI must be the loopback callback')
        if (typeof codeVerifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(codeVerifier)) return fail(400, 'invalid PKCE code verifier')
        return ctx.observe.run('auth-server.oauth-exchange', { componentId, version, 'component.role': 'server', key: entry.key }, async operation => {
          const session = await exchange(entry, { code, redirectUri, codeVerifier })
          operation.event('exchange.userinfo-resolved', { key: entry.key, subject: session.subject.userId })
          operation.result({ outcome: 'exchanged', key: entry.key, subject: session.subject.userId })
          return session satisfies AuthServerResponses['oauth-exchange']
        })
      }
      if (input.action === 'oauth-refresh') {
        const entry = oauthSource(input.key)
        const refreshToken = input.refreshToken
        if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 4096) return fail(400, 'invalid refresh token')
        return ctx.observe.run('auth-server.oauth-refresh', { componentId, version, 'component.role': 'server', key: entry.key }, async operation => {
          const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: entry.oauth2.clientId, client_secret: secretFor(entry) })
          const tokenResult = await requestJson(entry.oauth2.exchangeUrl, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), timeoutMs: 15_000,
          })
          if (tokenResult.status !== 200) return fail(502, `oauth token endpoint rejected the refresh (${tokenResult.status})`)
          const tokens = await readTokenResponse(tokenResult.body)
          operation.result({ outcome: 'refreshed', key: entry.key })
          return tokens satisfies AuthServerResponses['oauth-refresh']
        })
      }
      return unsupportedCommand(input)
    },
  })
}

authManagementServer.inject = ['observe']
