// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AccountManagementSnapshot, DirectoryUser } from '../contract.js'
import { HttpError } from '@icode-teams/plugin-sdk/host'

export function verifiedDeviceClaim(accounts: Pick<AccountManagementSnapshot, 'users' | 'deviceClaims'>, nodeId: string, claimHash: string, now: number): DirectoryUser {
  const claim = accounts.deviceClaims?.find(claim => claim.nodeId === nodeId && claim.claimHash === claimHash && claim.expiresAt > now)
  if (!claim) throw new HttpError(401, 'invalid or expired device claim')
  return accounts.users.find(user => user.id === claim.userId)!
}
