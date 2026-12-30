// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginRetirement } from '../contracts/plugin-retirement.js'
import { isClientPlatformId } from '../contracts/client-platform.js'
import authoredPluginRetirements from '../plugin-retirements.json' with { type: 'json' }

const protectedIds = new Set(['control-host', 'business-host', 'platform', 'bootstrap', 'server-install', 'server-runtime', 'server-deployment', 'control-cli',
  'account-access', 'account-access-server', 'auth-management', 'auth-management-server', 'team-groups', 'team-groups-server', 'chrys-release-catalog-server'])

export function checkedPluginRetirements(value: unknown, memberIds: ReadonlySet<string>): PluginRetirement[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('invalid plugin retirements')
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || Object.keys(item).sort().join() !== 'action,componentId,host,reason'
      || typeof item.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(item.componentId)
      || protectedIds.has(item.componentId) || isClientPlatformId(item.componentId) || ids.has(item.componentId)
      || memberIds.has(item.componentId) || !['core', 'service'].includes(item.host) || item.action !== 'disable'
      || typeof item.reason !== 'string' || !item.reason.trim() || item.reason.length > 1024) throw new Error('invalid or conflicting plugin retirement')
    ids.add(item.componentId)
  }
  return structuredClone(value)
}

export function declaredPluginRetirements(memberIds: ReadonlySet<string> = new Set()): PluginRetirement[] {
  return checkedPluginRetirements(authoredPluginRetirements, memberIds)
}
