// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  TEAMS_ENV_VAR_PATTERN,
  checkedAuthCommand, checkedExchangeKeyInfo, checkedHandoffCredentials, checkedOAuthClientPublicConfig,
  checkedOAuthExternalSession, checkedOAuthTokenRenewal, checkedServerTokenExchangeResult, checkedSourceList,
  type AuthCommand, type AuthProviderState, type AuthServerCommand, type AuthServerResponses, type AuthSourceConfig,
  type AuthTokenResult, type ExchangeKeyInfo, type InvokeResult, type ResolveEnvResult, type ResolveEnvStatus, type StoredAuthSession,
} from '../contract.js'
import type { AccountCommand } from '../../../account-access/src/contract.js'
import { accountServiceCall } from '../../../account-access/src/contract/service-call.js'
import { ProviderInstances } from './registry.js'
import { LocalSecretStore } from './secret-store.js'
import { SessionStore } from './storage.js'
import { requestJson } from '../shared/request.js'
import { ApiTokenProvider } from './api-token/provider.js'
import { OAuth2Provider } from './oauth2/provider.js'
import { ServerExchangeProvider, isInvalidCredentialsError } from './server-exchange/provider.js'
import { createAuthCliOperationCache, executeAuthCli } from './cli.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const componentId = 'auth-management'
const PROACTIVE_REFRESH_WINDOW_MS = 300_000

const serverCall = async (callPlugin: CallClientPlugin | undefined, input: AuthServerCommand) => {
  if (!callPlugin) throw new Error('cross-plugin calls are not available in this host')
  return accountServiceCall<AuthServerCommand>(callPlugin, 'auth-management-server')(input)
}

const currentPlatformSubject = async (callPlugin: CallClientPlugin | undefined): Promise<string> => {
  if (!callPlugin) throw new Error('cross-plugin calls are not available in this host')
  const identity = await callPlugin('account-access', { action: 'request-identity' } satisfies AccountCommand) as { subject?: unknown } | undefined
  if (!identity || typeof identity.subject !== 'string' || !identity.subject) throw new Error('business login is required')
  return identity.subject
}

const channel = (callPlugin: CallClientPlugin | undefined) => ({
  sources: async (): Promise<AuthServerResponses['sources']> => checkedSourceList(await serverCall(callPlugin, { action: 'sources' })),
  exchangeKey: async (): Promise<AuthServerResponses['exchange-key']> => checkedExchangeKeyInfo(await serverCall(callPlugin, { action: 'exchange-key' })),
  tokenExchange: async (input: { key: string; encrypted: Extract<AuthServerCommand, { action: 'token-exchange' }>['encrypted'] }): Promise<AuthServerResponses['token-exchange']> =>
    checkedServerTokenExchangeResult(await serverCall(callPlugin, { action: 'token-exchange', ...input })),
  config: async (key: string): Promise<AuthServerResponses['oauth-config']> => checkedOAuthClientPublicConfig(await serverCall(callPlugin, { action: 'oauth-config', key })),
  exchange: async (input: { key: string; code: string; redirectUri: string; codeVerifier: string }): Promise<AuthServerResponses['oauth-exchange']> => checkedOAuthExternalSession(await serverCall(callPlugin, { action: 'oauth-exchange', ...input })),
  refresh: async (input: { key: string; refreshToken: string }): Promise<AuthServerResponses['oauth-refresh']> => checkedOAuthTokenRenewal(await serverCall(callPlugin, { action: 'oauth-refresh', ...input })),
})
const mergeHeaders = (...layers: Array<Record<string, string> | undefined>): Record<string, string> => {
  const merged = new Map<string, [string, string]>()
  for (const layer of layers) for (const [name, value] of Object.entries(layer ?? {})) merged.set(name.toLowerCase(), [name, value])
  return Object.fromEntries(merged.values())
}

const OFFLINE_AUTH_ERROR_CODES = new Set<string>([
  'remote-delegation-offline',
  'delegation-offline',
  'upstream-unreachable',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
])

function isOfflineDelegationError(error: unknown): boolean {
  const status = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined
  if (status !== undefined && status >= 400 && status < 500) return false
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  const message = error instanceof Error ? error.message : String(error)
  return (code !== undefined && OFFLINE_AUTH_ERROR_CODES.has(code))
    || status === 502 || status === 503 || status === 504
    || /tunnel.*disconnect|delegation.*offline|upstream.*unreachable|connection.*closed|socket hang up|fetch failed/i.test(message)
}

function checkedDelegatedResolveEnvResult(value: unknown): ResolveEnvResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid delegated resolve-env response')
  }
  const raw = value as Record<string, unknown>
  if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
    throw new Error('invalid delegated resolve-env env map')
  }
  if (!raw.statuses || typeof raw.statuses !== 'object' || Array.isArray(raw.statuses)) {
    throw new Error('invalid delegated resolve-env statuses map')
  }
  const env: Record<string, string> = {}
  for (const [key, entry] of Object.entries(raw.env as Record<string, unknown>)) {
    if (!TEAMS_ENV_VAR_PATTERN.test(key) || typeof entry !== 'string') {
      throw new Error('invalid delegated auth envVar: must start with ICODE_TEAMS_')
    }
    env[key] = entry
  }
  const allowedStatuses = new Set<ResolveEnvStatus>(['injected', 'unconfigured', 'credentials-invalid', 'unavailable'])
  const statuses: Record<string, ResolveEnvStatus> = {}
  for (const [key, entry] of Object.entries(raw.statuses as Record<string, unknown>)) {
    if (typeof entry !== 'string' || !allowedStatuses.has(entry as ResolveEnvStatus)) {
      throw new Error('invalid delegated resolve-env status value')
    }
    statuses[key] = entry as ResolveEnvStatus
  }
  if (raw.expiresAt !== undefined && (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt))) {
    throw new Error('invalid delegated resolve-env expiresAt')
  }
  return {
    env,
    statuses,
    ...(raw.expiresAt !== undefined ? { expiresAt: raw.expiresAt as number } : {}),
  }
}

function isDelegatedResolveEnvDisabled(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code
  return code === 'DELEGATION_AUTH_RESOLVE_ENV_DISABLED'
}

export default async function authManagement(ctx: Context, config: ClientPluginConfig) {
  if (config.remoteDelegation?.mode === 'remote-headless') {
    const delegation = config.remoteDelegation
    const cliOperations = createAuthCliOperationCache()
    const delegatedCall = async (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
      if (input && typeof input === 'object' && !Array.isArray(input) && typeof (input as { action?: unknown }).action === 'string' && (input as { action: string }).action.startsWith('auth-cli.')) {
        return executeAuthCli(input, mapped => delegatedCall(mapped, callPlugin, undefined), cliOperations)
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw Object.assign(new Error('invalid auth command'), { status: 400 })
      }
      const raw = input as Record<string, unknown>
      const action = raw.action
      if (typeof action !== 'string' || !action) {
        throw Object.assign(new Error('invalid auth command'), { status: 400 })
      }
      if (action === 'status' || action === 'list') {
        if (Object.keys(raw).join(',') !== 'action') {
          throw Object.assign(new Error(`invalid auth ${action} command`), { status: 400 })
        }
        return ctx.observe.run(`auth.provider.${action}`, { componentId, version, action, endpointId: delegation.endpointId }, async operation => {
          try {
            const result = await delegation.callAuth({ action })
            operation.result({ outcome: 'delegated' })
            return result
          } catch (error) {
            if (isOfflineDelegationError(error)) {
              const message = error instanceof Error ? error.message : String(error)
              throw Object.assign(new Error(`desktop delegation tunnel is disconnected: ${message}`), { status: 503, code: 'remote-delegation-offline' })
            }
            throw error
          }
        })
      }
      if (action === 'resolve-env') {
        const callerComponentId = caller?.componentId
        if (!callerComponentId) {
          throw Object.assign(new Error('resolve-env is only available to client plugins'), { status: 403 })
        }
        if (caller?.sourceKind === 'third-party') {
          throw Object.assign(new Error('resolve-env is not available to third-party plugins'), { status: 403 })
        }
        const command = checkedAuthCommand(input)
        return ctx.observe.run('auth.provider.resolve-env', { componentId, version, action: 'resolve-env', endpointId: delegation.endpointId }, async operation => {
          try {
            const result = checkedDelegatedResolveEnvResult(await delegation.callAuth({
              ...command,
              delegatedCaller: callerComponentId,
            }))
            operation.event('env.resolved', { caller: callerComponentId, injected: Object.keys(result.env).length, statuses: JSON.stringify(result.statuses) })
            operation.result({ outcome: 'resolved', caller: callerComponentId, injected: Object.keys(result.env).length })
            return result
          } catch (error) {
            if (isDelegatedResolveEnvDisabled(error)) {
              operation.event('env.skipped', { caller: callerComponentId, reason: 'delegation-disabled' })
              operation.result({ outcome: 'skipped-disabled', caller: callerComponentId, injected: 0 })
              return { env: {}, statuses: {} }
            }
            if (isOfflineDelegationError(error)) {
              const message = error instanceof Error ? error.message : String(error)
              throw Object.assign(new Error(`desktop delegation tunnel is disconnected: ${message}`), { status: 503, code: 'remote-delegation-offline' })
            }
            throw error
          }
        })
      }
      throw Object.assign(
        new Error(`auth action "${action}" is forbidden in remote-headless delegated mode`),
        { status: 403, code: 'remote-delegation-forbidden' },
      )
    }
    ctx.provide(componentId, {
      version,
      health: () => true,
      call: delegatedCall,
    })
    return
  }

  const sessions = await SessionStore.open(config.dataDir)
  const secrets = await LocalSecretStore.open(config.dataDir)
  const instances = new ProviderInstances()
  const inFlightRefresh = new Map<string, Promise<StoredAuthSession>>()
  let cachedExchangeKey: ExchangeKeyInfo | undefined
  ctx.effect(() => () => instances.dispose())

  const stateOf = (source: AuthSourceConfig): AuthProviderState => {
    const session = sessions.get(source.key)
    if (source.kind === 'server-exchange-token') return new ServerExchangeProvider(source).state(session)
    const existing = instances.get(source.key)
    return existing
      ? existing.state(session)
      : (source.kind === 'oauth2' ? new OAuth2Provider(source) : new ApiTokenProvider(source)).state(session)
  }

  const refresh = async (source: AuthSourceConfig, callPlugin: CallClientPlugin | undefined, session?: StoredAuthSession): Promise<StoredAuthSession> => {
    const existingFlight = inFlightRefresh.get(source.key)
    if (existingFlight) return existingFlight
    const work = (async (): Promise<StoredAuthSession> => {
      if (source.kind === 'oauth2') {
        if (!session) throw new Error('login is required before refreshing this source')
        const provider = instances.get(source.key)
        const renewed = await (provider instanceof OAuth2Provider ? provider : new OAuth2Provider(source)).refreshSession(channel(callPlugin), session)
        await sessions.upsert(renewed)
        return renewed
      }
      if (source.kind === 'server-exchange-token') {
        const current = session ?? sessions.get(source.key)
        if (current?.credentialsInvalid) {
          throw new Error('invalid-credentials: stored department credentials are invalid; update account and password')
        }
        const stored = secrets.get(source.key)
        if (!stored) throw new Error('login is required before refreshing this source')
        const subject = await currentPlatformSubject(callPlugin)
        const provider = new ServerExchangeProvider(source)
        try {
          const exchanged = await provider.exchange(channel(callPlugin), subject, stored, cachedExchangeKey)
          cachedExchangeKey = exchanged.key
          await sessions.upsert(exchanged.session)
          return exchanged.session
        } catch (error) {
          if (isInvalidCredentialsError(error)) {
            const message = error instanceof Error ? error.message : String(error)
            const invalidSession: StoredAuthSession = current
              ? { ...current, credentialsInvalid: true, lastError: message.slice(0, 512) }
              : { sourceKey: source.key, kind: 'server-exchange-token', subject: { userId: stored.account }, accessToken: 'invalid-placeholder', obtainedAt: Date.now(), credentialsInvalid: true, lastError: message.slice(0, 512) }
            await sessions.upsert(invalidSession)
          }
          throw error
        }
      }
      const provider = instances.get(source.key)
      const apiToken = provider instanceof ApiTokenProvider ? provider : instances.apiTokenProvider(source)
      const renewed = await apiToken.refreshFromMemory()
      if (provider !== apiToken) instances.start(source.key, apiToken)
      await sessions.upsert(renewed)
      return renewed
    })()
    inFlightRefresh.set(source.key, work)
    try {
      return await work
    } finally {
      if (inFlightRefresh.get(source.key) === work) inFlightRefresh.delete(source.key)
    }
  }

  const acquireSession = async (
    source: AuthSourceConfig,
    callPlugin: CallClientPlugin | undefined,
    recordRefresh: (reason: string) => void,
    forceRefresh = false,
  ): Promise<StoredAuthSession> => {
    let session = sessions.get(source.key)
    if (!session) {
      if (source.kind === 'server-exchange-token' && secrets.get(source.key)) {
        recordRefresh('missing-session')
        return refresh(source, callPlugin, undefined)
      }
      throw new Error('login is required before using this auth source')
    }
    if (session.credentialsInvalid) {
      throw new Error('invalid-credentials: stored department credentials are invalid; update account and password')
    }
    const expired = session.expiresAt !== undefined && Date.now() >= session.expiresAt
    const expiringSoon = source.kind === 'server-exchange-token' && session.expiresAt !== undefined
      && session.expiresAt - Date.now() <= PROACTIVE_REFRESH_WINDOW_MS
    if (forceRefresh || expired || expiringSoon) {
      recordRefresh(forceRefresh ? 'forced' : expired ? 'expired-before-request' : 'proactive-window')
      session = await refresh(source, callPlugin, session)
    }
    return session
  }

  const headerLayers = (source: AuthSourceConfig, token: string)
    : { staticHeaders: Record<string, string> | undefined; credential: Record<string, string> } => {
    if (source.kind === 'oauth2') return { staticHeaders: undefined, credential: { authorization: `Bearer ${token}` } }
    if (source.kind === 'server-exchange-token') return { staticHeaders: undefined, credential: { [source.serverExchange.headerName]: token } }
    const live = instances.get(source.key)
    const provider = live instanceof ApiTokenProvider ? live : new ApiTokenProvider(source)
    return { staticHeaders: provider.staticHeaders(), credential: provider.credentialHeaders(token) }
  }

  const send = async (
    source: AuthSourceConfig,
    command: Extract<AuthCommand, { action: 'invoke' }>,
    session: StoredAuthSession,
  ): Promise<InvokeResult> => {
    if (!source.targetBaseUrl) throw new Error(`auth source ${source.key} has no targetBaseUrl configured for invoke`)
    const base = new URL(source.targetBaseUrl)
    const target = new URL(command.request.path, base)
    if (target.origin !== base.origin) throw new Error('invoke path must stay on the configured target origin')
    const { staticHeaders, credential } = headerLayers(source, session.accessToken)
    const [credentialHeader] = Object.keys(credential)
    if (command.request.headers && Object.keys(command.request.headers).some(name => name.toLowerCase() === credentialHeader.toLowerCase())) throw new Error('invoke request header collides with the credential header')
    return requestJson(target.toString(), {
      method: command.request.method ?? (command.request.body !== undefined ? 'POST' : 'GET'),
      headers: mergeHeaders(staticHeaders, command.request.headers, ctx.observe.headers(), credential,
        command.request.body !== undefined ? { 'content-type': 'application/json' } : undefined),
      ...(command.request.body !== undefined ? { body: JSON.stringify(command.request.body) } : {}),
    })
  }

  const cliOperations = createAuthCliOperationCache()
  const call = async (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
      if (input && typeof input === 'object' && !Array.isArray(input) && typeof (input as { action?: unknown }).action === 'string' && (input as { action: string }).action.startsWith('auth-cli.')) {
        return executeAuthCli(input, mapped => call(mapped, callPlugin, undefined), cliOperations)
      }
      const command = checkedAuthCommand(input)
      return ctx.observe.run(`auth.provider.${command.action}`, {
        componentId, version, action: command.action,
        ...('sourceKey' in command ? { sourceKey: command.sourceKey } : {}),
      }, async operation => {
        if (command.action === 'list') {
          try {
            const sources = await channel(callPlugin).sources()
            const providers = sources.map(stateOf)
            operation.result({ outcome: 'listed', providers: providers.length })
            return { providers }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            operation.result({ outcome: 'listed', providers: 0, sourcesUnavailable: message })
            return { providers: [], sourcesUnavailable: message }
          }
        }
        if (command.action === 'resolve-env') {
          if (!caller?.componentId) {
            throw Object.assign(new Error('resolve-env is only available to client plugins'), { status: 403 })
          }
          if (caller.sourceKind === 'third-party') {
            throw Object.assign(new Error('resolve-env is not available to third-party plugins'), { status: 403 })
          }
          let sources: AuthSourceConfig[]
          try {
            sources = await channel(callPlugin).sources()
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            operation.event('env.sources-unavailable', { caller: caller.componentId, reason: message })
            const statuses: Record<string, ResolveEnvStatus> = {}
            for (const key of command.credentialKeys ?? []) statuses[key] = 'unavailable'
            operation.result({ outcome: 'unavailable', caller: caller.componentId })
            return { env: {}, statuses } satisfies ResolveEnvResult
          }
          const candidates = sources.filter((source): source is AuthSourceConfig & { kind: 'server-exchange-token' } =>
            source.kind === 'server-exchange-token' && typeof source.serverExchange.envVar === 'string'
            && (!command.credentialKeys || command.credentialKeys.includes(source.key)))
          const env: Record<string, string> = {}
          const statuses: Record<string, ResolveEnvStatus> = {}
          let minExpiresAt: number | undefined
          for (const requested of command.credentialKeys ?? []) {
            if (!candidates.some(item => item.key === requested)) statuses[requested] = 'unconfigured'
          }
          for (const source of candidates) {
            const envVar = source.serverExchange.envVar!
            if (!TEAMS_ENV_VAR_PATTERN.test(envVar)) throw new Error('invalid auth envVar: must start with ICODE_TEAMS_')
            let session = sessions.get(source.key)
            const hasSecret = secrets.get(source.key) !== undefined
            if (!session && !hasSecret) {
              statuses[source.key] = 'unconfigured'
              continue
            }
            if (session?.credentialsInvalid) {
              statuses[source.key] = 'credentials-invalid'
              continue
            }
            const needsRefresh = !session
              || (session.expiresAt !== undefined && session.expiresAt - Date.now() <= PROACTIVE_REFRESH_WINDOW_MS)
            if (needsRefresh) {
              try {
                session = await refresh(source, callPlugin, session)
              } catch (error) {
                const invalid = isInvalidCredentialsError(error)
                statuses[source.key] = invalid ? 'credentials-invalid' : 'unavailable'
                operation.event('env.refresh-skipped', {
                  caller: caller.componentId,
                  sourceKey: source.key,
                  status: statuses[source.key],
                })
                continue
              }
            }
            env[envVar] = session!.accessToken
            statuses[source.key] = 'injected'
            if (session!.expiresAt !== undefined && (minExpiresAt === undefined || session!.expiresAt < minExpiresAt)) {
              minExpiresAt = session!.expiresAt
            }
          }
          operation.event('env.resolved', { caller: caller.componentId, injected: Object.keys(env).length, statuses: JSON.stringify(statuses) })
          operation.result({ outcome: 'resolved', caller: caller.componentId, injected: Object.keys(env).length })
          return { env, statuses, ...(minExpiresAt !== undefined ? { expiresAt: minExpiresAt } : {}) } satisfies ResolveEnvResult
        }

        const sources = await channel(callPlugin).sources()
        const source = sources.find(item => item.key === command.sourceKey)
        if (!source) throw new Error(`unknown auth source: ${command.sourceKey}`)

        if (command.action === 'login') {
          if (source.kind === 'oauth2') {
            if (command.input) throw new Error('oauth2 login takes no credentials; the browser flow performs them')
            const provider = new OAuth2Provider(source)
            const started = await provider.login(channel(callPlugin))
            instances.start(source.key, provider)
            operation.event('login.authorize-started', { sourceKey: source.key, kind: 'oauth2', ...(started.browserError ? { browserError: started.browserError } : {}) })
            operation.result({ outcome: 'authorizing', sourceKey: source.key })
            return { state: stateOf(source), authorizeUrl: started.authorizeUrl, ...(started.browserError ? { browserError: started.browserError } : {}) }
          }
          if (!command.input) throw new Error(`${source.kind} login requires account and password`)
          if (source.kind === 'server-exchange-token') {
            const subject = await currentPlatformSubject(callPlugin)
            const provider = new ServerExchangeProvider(source)
            const exchanged = await provider.exchange(channel(callPlugin), subject, command.input, cachedExchangeKey)
            cachedExchangeKey = exchanged.key
            await secrets.set(source.key, { account: command.input.account.trim(), password: command.input.password })
            await sessions.upsert(exchanged.session)
            operation.event('login.completed', { sourceKey: source.key, kind: 'server-exchange-token', subject: exchanged.session.subject.userId })
            operation.result({ outcome: 'authenticated', sourceKey: source.key })
            return { state: stateOf(source) }
          }
          const provider = new ApiTokenProvider(source)
          const session = await provider.login(command.input)
          instances.start(source.key, provider)
          await sessions.upsert(session)
          operation.event('login.completed', { sourceKey: source.key, kind: 'api-token', subject: session.subject.userId })
          operation.result({ outcome: 'authenticated', sourceKey: source.key })
          return { state: stateOf(source) }
        }
        if (command.action === 'complete') {
          const flow = instances.get(source.key)
          if (!(flow instanceof OAuth2Provider)) throw new Error('no authorization flow is in progress')
          const session = await flow.complete(channel(callPlugin))
          await sessions.upsert(session)
          operation.event('login.completed', { sourceKey: source.key, kind: 'oauth2', subject: session.subject.userId })
          operation.result({ outcome: 'authenticated', sourceKey: source.key })
          return { state: stateOf(source) }
        }
        if (command.action === 'logout') {
          await sessions.remove(source.key)
          await secrets.remove(source.key)
          instances.clear(source.key)
          operation.result({ outcome: 'logged-out', sourceKey: source.key })
          return { state: stateOf(source) }
        }
        if (command.action === 'refresh') {
          const session = sessions.get(source.key)
          if (!session && !(source.kind === 'server-exchange-token' && secrets.get(source.key))) {
            throw new Error('login is required before refreshing this source')
          }
          const renewed = await refresh(source, callPlugin, session)
          operation.event('credential.refreshed', { sourceKey: source.key, kind: source.kind, subject: renewed.subject.userId })
          operation.result({ outcome: 'refreshed', sourceKey: source.key })
          return { state: stateOf(source) }
        }
        if (command.action === 'diagnose') {
          const session = sessions.get(source.key)
          const state = source.kind === 'oauth2'
            ? await new OAuth2Provider(source).diagnose(channel(callPlugin), session)
            : source.kind === 'server-exchange-token'
              ? await new ServerExchangeProvider(source).diagnose(channel(callPlugin), session)
              : await new ApiTokenProvider(source).diagnose(session)
          operation.event('provider.diagnosis.completed', { sourceKey: source.key, status: state.status })
          operation.result({ outcome: 'diagnosed', sourceKey: source.key, status: state.status })
          return { state }
        }
        if (command.action === 'get-token') {
          if (!caller?.componentId) {
            throw new Error('get-token is only available to client plugins')
          }
          const session = await acquireSession(
            source,
            callPlugin,
            reason => operation.event('credential.refreshed', { sourceKey: source.key, kind: source.kind, reason }),
            command.forceRefresh === true,
          )
          const headerName = source.kind === 'oauth2'
            ? 'Authorization'
            : source.kind === 'server-exchange-token'
              ? source.serverExchange.headerName
              : source.apiToken.headerName
          operation.result({ outcome: 'acquired', sourceKey: source.key, caller: caller.componentId })
          return {
            token: session.accessToken,
            headerName,
            subject: session.subject,
            ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
          } satisfies AuthTokenResult
        }
        if (command.action !== 'invoke') throw new Error('unsupported auth command')
        let session = await acquireSession(
          source,
          callPlugin,
          reason => operation.event('credential.refreshed', { sourceKey: source.key, kind: source.kind, reason }),
        )
        let result = await send(source, command, session)
        if (result.status === 401) {
          operation.event('credential.refreshed', { sourceKey: source.key, kind: source.kind, reason: 'rejected-401' })
          session = await refresh(source, callPlugin, session)
          result = await send(source, command, session)
          if (result.status === 401) {
            throw new Error('external system rejected the credential after a refresh (401)')
          }
        }
        operation.event('invoke.completed', { sourceKey: command.sourceKey, status: result.status })
        operation.result({ outcome: 'invoked', sourceKey: command.sourceKey, status: result.status })
        return result
      })
    }

  ctx.provide(componentId, {
    version,
    health: () => true,
    call,
    async handoffExport() {
      return ctx.observe.run('auth.handoff.export', { componentId, version }, async operation => {
        const entries = instances.exportHandoff()
        operation.event('handoff.exported', { sources: entries.length, sourceKeys: entries.map(entry => entry.sourceKey).join(',') })
        operation.result({ outcome: 'exported', sources: entries.length })
        return entries
      })
    },
    async handoffImport(state: unknown) {
      return ctx.observe.run('auth.handoff.import', { componentId, version }, async operation => {
        const entries = checkedHandoffCredentials(state)
        instances.importHandoff(entries)
        operation.event('handoff.imported', { sources: entries.length, sourceKeys: entries.map(entry => entry.sourceKey).join(',') })
        operation.result({ outcome: 'imported', sources: entries.length })
      })
    },
  })
}

authManagement.inject = ['observe']
