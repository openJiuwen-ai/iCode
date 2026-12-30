// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from '../../../console/contracts/identity.js'


export interface StoredOperationBatch {
  id: string
  requestHash: string
  createdBy: string
  actor: AdminActor
  createdAt: string
  kind: string
  accepted: Array<{ nodeId: string; operationId: string }>
  rejected: Array<{ nodeId: string; reason: string }>
}
export interface PluginUsageScope { pluginId: string; audience: 'all' | 'group'; groupId?: string; revision: number; updatedAt: string; updatedBy: string }
export interface PluginMarketEntry { name: string; publisherUserId: string; audience?: 'all' | 'group'; groupId?: string; description: string; registeredAt: string; withdrawnAt?: string; latestVersion?: string }
export interface PluginSubscription { name: string; userId: string; createdAt: string }
