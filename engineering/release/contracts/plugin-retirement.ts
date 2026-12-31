// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PluginRetirement {
  componentId: string
  host: 'core' | 'service'
  action: 'disable'
  reason: string
}
