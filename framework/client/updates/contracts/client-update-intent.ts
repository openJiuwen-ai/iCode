// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstallationTarget } from './installation.js'

export interface ClientUpdateTarget extends InstallationTarget {
  releaseSnapshotId: string
}
export type ClientUpdatePhase = 'preparing' | 'prepared' | 'applying' | 'applied' | 'rolled-back' | 'failed' | 'cancelled'
export interface ClientUpdateReport {
  targetId: string
  revision: number
  phase: ClientUpdatePhase
  error?: string
}
export interface KnownClientUpdateTarget {
  id: string
  revision: number
  refreshUrls?: true
}
export interface ClientUpdateTargetUnchanged {
  id: string
  revision: number
}
