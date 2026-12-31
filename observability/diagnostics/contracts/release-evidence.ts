// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ReleaseEvidenceQuery {
  releaseId: string
  createdAt: string
  scopeId?: string
  components: Array<{ release: { componentId: string; businessScope?: { id?: string } } }>
  targets: Array<{ nodeId: string; componentId: string; upgrade: { operation: { version: string } } }>
}
