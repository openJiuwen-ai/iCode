// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationCatalog, ResourceCategory } from './configuration-contract.js'
import type { ClientComponents } from '../../../../../framework/shared/plugin-contracts/client-components.js'

export function supportsMcpUnapply(components: ClientComponents | undefined, peer: string) {
  return components?.getSnapshot().components.some(item => item.id === peer && item.capabilities?.includes('mcp-unapply-v2'))
}

export const mcpUnapplyUpgradeMessage = '请配套升级「我的资源」和「Agent 管理」后，再取消 MCP 应用。'

export type UnreachableReason = 'adapter-unsupported' | 'discovery-failed' | 'instance-missing' | 'binding-changed' | 'configuration-unavailable'

export class ApplicationTargetUnavailable extends Error {
  constructor(readonly reason: UnreachableReason, message: string) { super(message); this.name = 'ApplicationTargetUnavailable' }
}

export type UnapplyEffect =
  | { kind: 'role-path'; role: string; state: 'removed' | 'absent' | 'unknown' }
  | { kind: 'declaration'; state: 'removed' | 'unknown' }
  | { kind: 'activation'; state: 'disabled' | 'unchanged' | 'restored' | 'unknown'; restoration?: 'succeeded' | 'failed' }
  | { kind: 'installation'; state: 'removed' | 'retained' | 'missing' | 'modified' | 'unknown'; target?: string; reason?: 'other-references' }
  | { kind: 'entry'; state: 'removed' | 'untouched' | 'missing' | 'unknown' }

export type NativeUnapplyReply =
  | { status: 'completed'; effects: UnapplyEffect[] }
  | { status: 'confirmation-required'; reason: 'local-modifications'; target: string; effects: UnapplyEffect[] }
  | { status: 'unreachable'; reason: UnreachableReason; message: string; effects: UnapplyEffect[] }
  | { status: 'failed'; message: string; effects: UnapplyEffect[] }

export interface UnapplyAddress { mcpRemovalRevision?: string; mcpBindingId?: string; resourceId: string; target: string; nativeId: string; expectedRevision: string }
export interface UnapplyRequest extends UnapplyAddress {
  expectedPlanKey?: string
  allowUnreachable?: true
  confirmModified?: true
  confirmHandover?: true
  owner?: { adapterId: string; instanceId: string; environment: 'local' }
}
export type UnapplyPolicy =
  | { kind: 'record-only'; reason: 'existing-native' | 'inventory' | 'already-absent' | 'unreachable' | 'foreign-installation' | 'legacy-address' | 'ownership-lost' }
  | { kind: 'remove-entry'; modified?: true }
  | { kind: 'remove-role'; role: string }
  | { kind: 'remove-declaration' }
  | { kind: 'remove-installation' }

export interface UnapplyPlan {
  endHandover?: true
  mcpBindingId?: string
  resourceId: string
  resourceName: string
  category: ResourceCategory
  target: string
  targetName: string
  nativeId: string
  revision: string
  key: string
  policy: UnapplyPolicy
  unreachable?: { reason: UnreachableReason; message: string }
}
export type UnapplyCompleted = ConfigurationCatalog & { status: 'completed'; effects: UnapplyEffect[]; binding: 'removed'; rescued?: true; warnings?: string[]; change?: import('./configuration-contract.js').ConfigurationChange }
export type UnapplyResult =
  | UnapplyCompleted
  | { status: 'plan-changed'; plan: UnapplyPlan; effects: []; binding: 'retained' }
  | { status: 'confirmation-required'; reason: 'local-modifications'; target: string; effects: UnapplyEffect[]; binding: 'retained' }
  | { status: 'confirmation-required'; reason: 'unreachable'; plan: UnapplyPlan; effects: UnapplyEffect[]; binding: 'retained' }
  | { status: 'failed'; message: string; effects: UnapplyEffect[]; binding: 'retained' | 'unknown' }

export interface ResourceRemovalPlan {
  mcp?: { key: string; hasOriginal: boolean; installations: Array<{ id: string; directory: string; expectedKey: string; blocked: boolean; reason: string }>; account?: { key: string; revision?: string; unavailable?: string } }
  resourceId: string
  resourceName: string
  resourceRevision: string
  revision: string
  operation: 'remove' | 'unshare'
  applications: UnapplyPlan[]
  hasRecoverableSource: boolean
  contentKey?: string
  contentModified?: boolean
}
