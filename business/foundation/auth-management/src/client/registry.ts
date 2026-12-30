// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AuthSourceConfig } from '../contract.js'
import { ApiTokenProvider, type ApiTokenCredentials } from './api-token/provider.js'
import type { OAuth2Provider } from './oauth2/provider.js'

export class ProviderInstances {
  private readonly providers = new Map<string, OAuth2Provider | ApiTokenProvider>()
  private readonly restored = new Map<string, ApiTokenCredentials>()

  get(sourceKey: string): OAuth2Provider | ApiTokenProvider | undefined { return this.providers.get(sourceKey) }

  start(sourceKey: string, provider: OAuth2Provider | ApiTokenProvider): void {
    this.providers.get(sourceKey)?.dispose()
    this.providers.set(sourceKey, provider)
  }

  clear(sourceKey: string): void {
    this.restored.delete(sourceKey)
    const provider = this.providers.get(sourceKey)
    this.providers.delete(sourceKey)
    provider?.dispose()
  }

  apiTokenProvider(source: AuthSourceConfig & { kind: 'api-token' }): ApiTokenProvider {
    const existing = this.providers.get(source.key)
    if (existing instanceof ApiTokenProvider) return existing
    const provider = new ApiTokenProvider(source)
    const materials = this.restored.get(source.key)
    if (materials) provider.restoreMaterials(materials)
    return provider
  }

  exportHandoff(): Array<{ sourceKey: string; account: string; password: string }> {
    const merged = new Map<string, { account: string; password: string }>(this.restored)
    for (const [sourceKey, provider] of this.providers) {
      if (!(provider instanceof ApiTokenProvider)) continue
      const materials = provider.exportMaterials()
      if (materials) merged.set(sourceKey, materials)
    }
    return [...merged].map(([sourceKey, materials]) => ({ sourceKey, ...materials }))
  }

  importHandoff(entries: ReadonlyArray<{ sourceKey: string; account: string; password: string }>): void {
    this.restored.clear()
    for (const entry of entries) this.restored.set(entry.sourceKey, { account: entry.account, password: entry.password })
  }

  dispose(): void {
    for (const key of [...this.providers.keys()]) this.clear(key)
  }
}
