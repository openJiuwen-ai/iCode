// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

import type { HostDeploymentState, ServerDeploymentState } from './host-state.js'

export interface ServerComponentQuery { componentIds: string[]; releases?: ReleaseManifest[] }

export interface ServerComponentSnapshot {
  hostDeployments: HostDeploymentState[]
  serverDeployments: ServerDeploymentState[]
  hostDeploymentOwners: Array<{ planId: string; phase: string; error?: string }>
}
