// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AuthProviderState, AuthSourceConfig, StoredAuthSession } from '../../contract.js'
import { requestJson, type RequestResult } from '../../shared/request.js'

export interface ApiTokenCredentials { account: string; password: string }

export interface ApiTokenProviderOptions {
  request?: typeof requestJson
  now?: () => number
}

export class ApiTokenProvider {
  readonly kind = 'api-token' as const
  private materials: ApiTokenCredentials | undefined

  constructor(readonly config: AuthSourceConfig & { kind: 'api-token' }, private readonly options: ApiTokenProviderOptions = {}) {}

  private get settings() { return this.config.apiToken }
  private get now() { return this.options.now ?? Date.now }

  state(session: StoredAuthSession | undefined): AuthProviderState {
    const status = session === undefined ? 'anonymous' : this.now() >= (session.expiresAt ?? Number.POSITIVE_INFINITY) ? 'expired' : 'authenticated'
    return {
      id: this.config.key, kind: 'api-token', name: this.config.name, status,
      ...(session ? { subject: session.subject } : {}),
      ...(session?.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
    }
  }

  dispose(): void { this.forgetMaterials() }

  async diagnose(session: StoredAuthSession | undefined): Promise<AuthProviderState> {
    try {
      await (this.options.request ?? requestJson)(this.settings.exchangeUrl, { method: 'GET', headers: this.settings.extraHeaders })
    } catch (error) {
      return { ...this.state(session), status: 'error', lastError: error instanceof Error ? error.message : String(error) }
    }
    return this.state(session)
  }

  async login(input: ApiTokenCredentials): Promise<StoredAuthSession> {
    const account = input.account.trim()
    const password = input.password
    if (!account || !password) throw new Error('api-token login requires account and password')
    const request = this.options.request ?? requestJson
    const result = await request(this.settings.exchangeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.settings.extraHeaders ?? {}) },
      body: JSON.stringify(this.loginBody({ account, password })),
    })
    if (result.status !== 200) throw new Error(`token endpoint rejected the credentials (${result.status})`)
    const token = this.extractToken(result)
    if (token === undefined) throw new Error('token endpoint response has no token at the configured paths')
    this.materials = { account, password }
    const obtainedAt = this.now()
    const ttlSeconds = this.settings.ttlSeconds ?? 86_400
    return {
      sourceKey: this.config.key, kind: 'api-token', subject: { userId: account },
      accessToken: token, obtainedAt, expiresAt: obtainedAt + ttlSeconds * 1_000,
    }
  }

  async refreshFromMemory(): Promise<StoredAuthSession> {
    if (!this.materials) throw new Error('api-token refresh requires the credentials from this session; login again')
    return this.login(this.materials)
  }

  exportMaterials(): ApiTokenCredentials | undefined {
    return this.materials ? { ...this.materials } : undefined
  }

  restoreMaterials(credentials: ApiTokenCredentials): void {
    this.materials = { ...credentials }
  }

  staticHeaders(): Record<string, string> {
    return { ...(this.settings.extraHeaders ?? {}) }
  }

  credentialHeaders(token: string): Record<string, string> {
    return { [this.settings.headerName]: token }
  }

  forgetMaterials(): void { this.materials = undefined }

  private loginBody(input: ApiTokenCredentials): Record<string, string> {
    const template = this.settings.loginBody
    if (!template) return { account: input.account, password: input.password }
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, value.replace(/\$(?:account|password)/g, field => field === '$account' ? input.account : input.password)]))
  }

  private extractToken(result: RequestResult): string | undefined {
    for (const path of this.settings.responsePath) {
      let current: unknown = result.body
      for (const segment of path.split('.')) {
        if (!current || typeof current !== 'object' || Array.isArray(current)) { current = undefined; break }
        current = (current as Record<string, unknown>)[segment]
      }
      if (typeof current === 'string') {
        const trimmed = current.trim()
        if (/^[A-Za-z0-9._~+/=:-]{8,4096}$/.test(trimmed)) return trimmed
      }
    }
    return undefined
  }
}
