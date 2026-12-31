// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginMarketEntry, PluginSubscription } from '../contracts/management-state.js'
import { checkedPluginPackageName } from './plugin-market-policy.js'

export function checkedPluginMarketEntries(value: unknown): PluginMarketEntry[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new Error('invalid plugin market entries')
  const names = new Set<string>()
  for (const row of value) {
    if (!row || typeof row !== 'object' || typeof row.name !== 'string' || typeof row.publisherUserId !== 'string'
      || !/^[a-f0-9-]{36}$/.test(row.publisherUserId) || typeof row.description !== 'string' || row.description.length > 2048
      || typeof row.registeredAt !== 'string' || !Number.isFinite(Date.parse(row.registeredAt))
      || row.withdrawnAt !== undefined && (typeof row.withdrawnAt !== 'string' || !Number.isFinite(Date.parse(row.withdrawnAt)))
      || row.latestVersion !== undefined && (typeof row.latestVersion !== 'string' || row.latestVersion.length > 128 || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(row.latestVersion))
      || row.audience !== undefined && !['all', 'group'].includes(row.audience)
      || row.audience === 'group' && (typeof row.groupId !== 'string' || !/^[a-f0-9-]{36}$/.test(row.groupId))
      || row.audience !== 'group' && row.groupId !== undefined || names.has(row.name)) throw new Error('invalid plugin market entry')
    const owner = checkedPluginPackageName(row.name)
    if (owner.kind === 'user' && owner.ownerId !== row.publisherUserId) throw new Error('plugin market publisher differs from npm scope')
    names.add(row.name)
  }
  return value
}

export function checkedPluginSubscriptions(value: unknown): PluginSubscription[] {
  if (!Array.isArray(value) || value.length > 50_000) throw new Error('invalid plugin subscriptions')
  const identities = new Set<string>()
  for (const row of value) {
    if (!row || typeof row.name !== 'string' || typeof row.userId !== 'string' || !/^[a-f0-9-]{36}$/.test(row.userId)
      || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))) throw new Error('invalid plugin subscription')
    checkedPluginPackageName(row.name)
    const key = `${row.userId}:${row.name}`
    if (identities.has(key)) throw new Error('duplicate plugin subscription')
    identities.add(key)
  }
  return value
}
