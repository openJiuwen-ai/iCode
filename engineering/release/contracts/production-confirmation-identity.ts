// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ProductionConfirmationIdentity {
  id: string
  main: { runId: number; attempt: number; selectionId: string; deploymentId: string }
  confirmedBy: string
  confirmedAt: string
}
