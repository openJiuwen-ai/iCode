// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DeploymentCompatibilityWarning {
  nodeId: string
  componentId: string
  affectedFeature: string
  dependencyId: string
  requiredRange: string
  actualVersion?: string
  reason: string
}
