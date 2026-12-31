// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServiceDeploymentRequest, ServiceDeploymentRecord } from './service-deployment.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export interface ServiceDeploymentClient {
  disable?(componentId: string): Promise<void>
  applyTool?(tool: { name: string; version: string; platform: string; sha256: string }, bytes: Buffer): Promise<void>
  prepareDeployment?(request: ServiceDeploymentRequest): Promise<ServiceDeploymentRecord>
  executeDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  admitDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  restoreDeployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  deployment?(preparationId: string): Promise<ServiceDeploymentRecord>
  executeOperation?(operation: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer): Promise<ComponentOperationRecord>
}
