// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AccountManagementSnapshot } from '../contract.js'
import { uuid, date } from './validation.js'

export async function readBusinessAccounts(runtime: { managementSnapshot?: (componentId: string) => Promise<unknown> }): Promise<AccountManagementSnapshot> {
  if (!runtime.managementSnapshot) throw new Error('business management snapshots are unavailable')
  const accounts = await runtime.managementSnapshot('account-access-server') as AccountManagementSnapshot | null
  if (!accounts || !Array.isArray(accounts.users) || accounts.users.some(user => !user || !uuid(user.id) || typeof user.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(user.username))
    || new Set(accounts.users.map(user => user.id)).size !== accounts.users.length
    || new Set(accounts.users.map(user => user.username.toLowerCase())).size !== accounts.users.length) throw new Error('invalid business account projection')
  if (accounts.deviceClaims !== undefined && (!Array.isArray(accounts.deviceClaims) || accounts.deviceClaims.some(claim => !claim || !uuid(claim.nodeId)
    || !accounts.users.some(user => user.id === claim.userId) || typeof claim.claimHash !== 'string' || !/^[a-f0-9]{64}$/.test(claim.claimHash)
    || typeof claim.expiresAt !== 'number' || !Number.isFinite(claim.expiresAt)) || new Set(accounts.deviceClaims.map(claim => claim.userId)).size !== accounts.deviceClaims.length)) throw new Error('invalid device claim projection')
  if (accounts.commits !== undefined) {
    if (!accounts.commits || typeof accounts.commits !== 'object') throw new Error('invalid account commit projection')
    const { records, total } = accounts.commits
    const users = new Set(accounts.users.map(user => user.id))
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(records) || records.length !== Math.min(total, 100)
      || records.some(commit => !commit || !uuid(commit.id) || !users.has(commit.actorId) || !date(commit.committedAt)
        || typeof commit.operationId !== 'string' || !commit.operationId || commit.operationId.length > 128
        || typeof commit.version !== 'string' || !commit.version || commit.version.length > 128
        || !['register', 'login', 'refresh', 'logout', 'issue-device-claim', 'provision'].includes(commit.action)
        || (commit.action === 'provision' ? !uuid(commit.targetUserId) || !users.has(commit.targetUserId!) : commit.targetUserId !== undefined)
        || (commit.action === 'issue-device-claim' ? !uuid(commit.nodeId) : commit.nodeId !== undefined))
      || new Set(records.map(commit => commit.id)).size !== records.length) throw new Error('invalid account commit projection')
  }
  return accounts
}
