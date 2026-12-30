// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  AuthProviderState, AuthSourceConfig, EncryptedEnvelope, ExchangeKeyInfo, ServerTokenExchangeResult, StoredAuthSession,
} from '../../contract.js'
import { deriveKeyId, encryptEnvelope, generateNonce } from '../../shared/envelope.js'

export interface ServerExchangeChannel {
  exchangeKey(): Promise<ExchangeKeyInfo>
  tokenExchange(input: { key: string; encrypted: EncryptedEnvelope }): Promise<ServerTokenExchangeResult>
}

export interface ServerExchangeProviderOptions {
  now?: () => number
}

export const isInvalidCredentialsError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error)
  return /invalid-credentials|token endpoint rejected the credentials/i.test(message)
}

export const isExchangeKeyMismatchError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error)
  return /exchange-key-mismatch/i.test(message)
}

export class ServerExchangeProvider {
  readonly kind = 'server-exchange-token' as const

  constructor(
    readonly config: AuthSourceConfig & { kind: 'server-exchange-token' },
    private readonly options: ServerExchangeProviderOptions = {},
  ) {}

  private get settings() { return this.config.serverExchange }
  private get now() { return this.options.now ?? Date.now }

  state(session: StoredAuthSession | undefined): AuthProviderState {
    const status = session === undefined
      ? 'anonymous'
      : session.credentialsInvalid
        ? 'credentials-invalid'
        : this.now() >= (session.expiresAt ?? Number.POSITIVE_INFINITY)
          ? 'expired'
          : 'authenticated'
    return {
      id: this.config.key,
      kind: 'server-exchange-token',
      name: this.config.name,
      status,
      ...(session ? { subject: session.subject } : {}),
      ...(session?.expiresAt !== undefined && !session.credentialsInvalid ? { expiresAt: session.expiresAt } : {}),
      ...(session?.lastError ? { lastError: session.lastError } : {}),
      ...(this.settings.envVar ? { envVar: this.settings.envVar } : {}),
    }
  }

  async diagnose(channel: ServerExchangeChannel, session: StoredAuthSession | undefined): Promise<AuthProviderState> {
    try {
      const key = await channel.exchangeKey()
      if (deriveKeyId(key.publicKeyPem) !== key.keyId) throw new Error('server exchange public key digest mismatch')
    } catch (error) {
      return { ...this.state(session), status: 'error', lastError: error instanceof Error ? error.message : String(error) }
    }
    return this.state(session)
  }

  async exchange(
    channel: ServerExchangeChannel,
    subject: string,
    credentials: { account: string; password: string },
    cachedKey?: ExchangeKeyInfo,
  ): Promise<{ session: StoredAuthSession; key: ExchangeKeyInfo }> {
    const account = credentials.account.trim()
    const password = credentials.password
    if (!account || !password) throw new Error('account and password are required')

    const verifiedKey = async (forceRefresh: boolean): Promise<ExchangeKeyInfo> => {
      const info = !forceRefresh && cachedKey ? cachedKey : await channel.exchangeKey()
      if (deriveKeyId(info.publicKeyPem) !== info.keyId) throw new Error('server exchange public key digest mismatch')
      return info
    }

    const attempt = async (key: ExchangeKeyInfo): Promise<ServerTokenExchangeResult> => {
      const encrypted = encryptEnvelope(key.publicKeyPem, key.keyId, {
        account,
        password,
        sourceKey: this.config.key,
        subject,
        timestamp: Math.floor(this.now() / 1_000),
        nonce: generateNonce(),
      })
      return channel.tokenExchange({ key: this.config.key, encrypted })
    }

    let key = await verifiedKey(false)
    let result: ServerTokenExchangeResult
    try {
      result = await attempt(key)
    } catch (error) {
      if (!isExchangeKeyMismatchError(error)) throw error
      key = await verifiedKey(true)
      result = await attempt(key)
    }

    return {
      key,
      session: {
        sourceKey: this.config.key,
        kind: 'server-exchange-token',
        subject: result.subject,
        accessToken: result.accessToken,
        obtainedAt: this.now(),
        expiresAt: result.expiresAt,
      },
    }
  }
}
