// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  AuthProviderState, AuthSourceConfig, OAuthClientPublicConfig, OAuthExternalSession, OAuthTokenRenewal,
  StoredAuthSession,
} from '../../contract.js'
import { pkcePair, randomState, startLoopback, type LoopbackWaiter } from './loopback.js'
import { openBrowser } from './browser.js'

export interface OAuthChannel {
  config(key: string): Promise<OAuthClientPublicConfig>
  exchange(input: { key: string; code: string; redirectUri: string; codeVerifier: string }): Promise<OAuthExternalSession>
  refresh(input: { key: string; refreshToken: string }): Promise<OAuthTokenRenewal>
}

export interface OAuth2ProviderOptions {
  openBrowser?: (url: string) => Promise<void>
  now?: () => number
  flowTimeoutMs?: number
}

interface PendingFlow {
  state: string
  verifier: string
  redirectUri: string
  authorizeUrl: string
  startedAt: number
  captured: { code: string } | undefined
  failure: string | undefined
}

export class OAuth2Provider {
  readonly kind = 'oauth2' as const
  private pending: (PendingFlow & { waiter: LoopbackWaiter }) | undefined

  constructor(readonly config: AuthSourceConfig & { kind: 'oauth2' }, private readonly options: OAuth2ProviderOptions = {}) {}

  private get now() { return this.options.now ?? Date.now }
  private get timeoutMs() { return this.options.flowTimeoutMs ?? 120_000 }

  state(session: StoredAuthSession | undefined): AuthProviderState {
    const base = { id: this.config.key, kind: 'oauth2' as const, name: this.config.name }
    const pending = this.settledPending()
    if (pending) {
      if (pending.failure) return { ...base, status: 'error', lastError: pending.failure }
      if (pending.captured) return { ...base, status: 'awaiting-completion' }
      return { ...base, status: 'authorizing' }
    }
    const status = session === undefined ? 'anonymous' : session.expiresAt !== undefined && this.now() >= session.expiresAt ? 'expired' : 'authenticated'
    return { ...base, status, ...(session ? { subject: session.subject } : {}), ...(session?.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}) }
  }

  async login(channel: OAuthChannel): Promise<{ authorizeUrl: string; browserError: string | undefined }> {
    const active = this.settledPending()
    if (active) throw new Error(active.failure ? 'the previous authorization flow failed; its error is shown on the provider' : 'login already in progress')
    const clientConfig = await channel.config(this.config.key)
    const { verifier, challenge } = pkcePair()
    const state = randomState()
    const waiter = await startLoopback(this.config.oauth2.callbackHost ?? '127.0.0.1')
    const authorizeUrl = buildAuthorizeUrl(clientConfig, { challenge, state, redirectUri: waiter.redirectUri })
    const pending: PendingFlow & { waiter: LoopbackWaiter } = { state, verifier, redirectUri: waiter.redirectUri, authorizeUrl, startedAt: this.now(), captured: undefined, failure: undefined, waiter }
    this.pending = pending
    void waiter.waitForCode(state, this.timeoutMs).then(
      code => { if (this.pending === pending) pending.captured = { code } },
      error => {
        if (this.pending !== pending || pending.failure) return
        pending.failure = error instanceof Error ? error.message : String(error)
        pending.waiter.close()
      },
    )
    let browserError: string | undefined
    try {
      await (this.options.openBrowser ?? openBrowser)(authorizeUrl)
    } catch (error) {
      browserError = error instanceof Error ? error.message : String(error)
    }
    return { authorizeUrl, browserError }
  }

  async complete(channel: OAuthChannel): Promise<StoredAuthSession> {
    const pending = this.settledPending()
    if (!pending) throw new Error('no authorization flow is in progress')
    if (pending.failure) {
      this.clearPending()
      throw new Error(`authorization failed: ${pending.failure}`)
    }
    if (!pending.captured) throw new Error('authorization has not returned yet; complete again after the browser redirects back')
    const { code } = pending.captured
    this.clearPending()
    const external = await channel.exchange({ key: this.config.key, code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier })
    return {
      sourceKey: this.config.key, kind: 'oauth2', subject: external.subject, accessToken: external.accessToken,
      ...(external.refreshToken !== undefined ? { refreshToken: external.refreshToken } : {}),
      obtainedAt: this.now(), ...(external.expiresAt !== undefined ? { expiresAt: external.expiresAt } : {}),
    }
  }

  async refreshSession(channel: OAuthChannel, session: StoredAuthSession): Promise<StoredAuthSession> {
    if (session.refreshToken === undefined) throw new Error('this session cannot be refreshed; login again')
    const renewal = await channel.refresh({ key: this.config.key, refreshToken: session.refreshToken })
    return {
      ...session, accessToken: renewal.accessToken,
      ...(renewal.refreshToken !== undefined ? { refreshToken: renewal.refreshToken } : {}),
      obtainedAt: this.now(), ...(renewal.expiresAt !== undefined ? { expiresAt: renewal.expiresAt } : {}),
    }
  }

  async diagnose(channel: OAuthChannel, session: StoredAuthSession | undefined): Promise<AuthProviderState> {
    try {
      await channel.config(this.config.key)
    } catch (error) {
      return { ...this.state(session), status: 'error', lastError: error instanceof Error ? error.message : String(error) }
    }
    return this.state(session)
  }

  abort(): void { this.clearPending() }

  dispose(): void { this.clearPending() }

  private clearPending(): void {
    const pending = this.pending
    this.pending = undefined
    pending?.waiter.close()
  }

  private settledPending(): (PendingFlow & { waiter: LoopbackWaiter }) | undefined {
    const pending = this.pending
    if (!pending || pending.failure || pending.captured || this.now() - pending.startedAt <= this.timeoutMs) return pending
    pending.captured = undefined
    pending.failure = 'authorization timed out before the browser returned'
    pending.waiter.close()
    return pending
  }
}

function buildAuthorizeUrl(clientConfig: OAuthClientPublicConfig, input: { challenge: string; state: string; redirectUri: string }): string {
  const url = new URL(clientConfig.authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientConfig.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (clientConfig.scope) url.searchParams.set('scope', clientConfig.scope)
  return url.toString()
}
