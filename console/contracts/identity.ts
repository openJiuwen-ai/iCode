// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const AUTOMATION_TOKEN_PERMISSIONS = [
  'fleet:read',
  'deployments:write',
  'operations:write',
  'config:write',
  'diagnostics:read',
  'diagnostics:export',
  'audit:read',
  'admin:full',
] as const

export type AutomationTokenPermission = typeof AUTOMATION_TOKEN_PERMISSIONS[number]

export interface AutomationTokenScope {
  permissions: AutomationTokenPermission[]
  environments?: ('test' | 'prod')[]
  groupIds?: string[]
}

export interface User { id: string; username: string; passwordHash: string; role?: 'admin' | 'user' }
export interface StoredSession { userId: string; accessHash: string; refreshHash: string; accessExpiresAt: number; refreshExpiresAt: number }
export interface AdminActor {
  userId: string
  type: 'session' | 'automation-token'
  credentialId?: string
  credentialName?: string
  scope?: AutomationTokenScope
}
export interface StoredAutomationToken {
  id: string
  name: string
  userId: string
  createdAt: string
  tokenHash?: string
  revokedAt?: string
  scope?: AutomationTokenScope
  expiresAt?: string
}
