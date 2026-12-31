// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from './identity.js'

export const CONTROL_SECURITY_AUDIT_CATEGORIES = [
  'identity',
  'automation-token',
  'deployment',
  'operation',
  'config',
  'diagnostics-export',
] as const

export type ControlSecurityAuditCategory = typeof CONTROL_SECURITY_AUDIT_CATEGORIES[number]

export interface ControlSecurityAuditInput {
  actor: Pick<AdminActor, 'userId' | 'type' | 'credentialId' | 'credentialName'>
  category: ControlSecurityAuditCategory
  action: string
  method: string
  path: string
  outcome: 'allowed' | 'denied'
  target?: Record<string, string | number | boolean | null>
  returnedCount?: number
}

export interface ControlSecurityAuditRecord extends ControlSecurityAuditInput {
  seq: number
  at: string
}

export interface ControlSecurityAuditQueryFilter {
  category?: ControlSecurityAuditCategory
  actorUserId?: string
  since?: string
  until?: string
  limit?: number
}

export interface ControlSecurityAuditQueryResult {
  items: ControlSecurityAuditRecord[]
  truncated: boolean
  observedAt: string
}
