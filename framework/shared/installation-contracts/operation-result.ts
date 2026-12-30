// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface OperationResult {
  status: 'succeeded' | 'failed' | 'indeterminate'
  result?: Record<string, string | number | boolean>
  error?: string
}
