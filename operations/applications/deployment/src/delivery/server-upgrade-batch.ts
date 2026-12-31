// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

export interface ServerUpgradeBatch {
  id: string
  createdBy: string
  createdAt: string
  status: 'planned' | 'running' | 'pending-confirmation' | 'completed' | 'partial-failure'
  items: Array<{
    componentId: string
    fromVersion: string
    toVersion: string
    release: ReleaseManifest
    previousRelease?: ReleaseManifest
    dependencies: Array<{ componentId: string; range: string }>
    status: 'planned' | 'blocked' | 'pending' | 'pending-confirmation' | 'completed' | 'failed' | 'skipped'
    reason?: string
    deploymentId?: string
  }>
}
