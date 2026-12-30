// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'

interface Snapshot { nodeId: string; accountUserId: string | null; allowedPluginIds: string[] }
const id = (value: unknown) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(value)

export class PluginUsageState {
  private snapshot?: Snapshot
  private subject: string | null = null

  constructor(private readonly nodeId: string, private readonly accountStatus: () => Promise<unknown>) {}

  clear(): void { this.snapshot = undefined; this.subject = null }

  setSnapshot(value: unknown): void {
    const input = value as Snapshot
    if (!input || input.nodeId !== this.nodeId || input.accountUserId !== null && (typeof input.accountUserId !== 'string' || !input.accountUserId)
      || !Array.isArray(input.allowedPluginIds) || input.allowedPluginIds.some(item => !id(item))
      || new Set(input.allowedPluginIds).size !== input.allowedPluginIds.length
      || input.accountUserId === null && input.allowedPluginIds.length) throw new Error('invalid plugin usage projection')
    this.snapshot = { nodeId: input.nodeId, accountUserId: input.accountUserId, allowedPluginIds: [...input.allowedPluginIds] }
  }

  async refreshSubject(): Promise<void> {
    this.subject = null
    const result = this.accountStatus() as Promise<{ account?: { userId?: unknown } | null }>
    const status = await result
    if (!status || !Object.hasOwn(status, 'account') || status.account !== null && (typeof status.account !== 'object'
      || typeof status.account.userId !== 'string' || !status.account.userId)) throw new Error('invalid account status for plugin usage')
    this.subject = status.account ? status.account.userId as string : null
  }

  visible(manifest: BundleManifest): boolean {
    return manifest.sourceKind !== 'third-party' || !!this.snapshot && !!this.subject
      && this.subject === this.snapshot.accountUserId && this.snapshot.allowedPluginIds.includes(manifest.id)
  }

  async require(manifest: BundleManifest): Promise<void> {
    if (manifest.sourceKind !== 'third-party') return
    await this.refreshSubject()
    if (!this.visible(manifest)) throw new Error(`plugin ${manifest.id} is outside the current account usage scope`)
  }
}
