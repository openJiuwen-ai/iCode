// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ManageToolRequest {
  tool: string
  delayMs?: number
  handoffSet?: string
  handoffGet?: boolean
}

export interface ManageToolResponse extends ManageToolRequest {
  managed: true
  version: string
  serverVersion?: string
  handoffState?: string
}
