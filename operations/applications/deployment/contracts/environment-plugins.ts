// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '../../../../framework/shared/plugin-contracts/configuration.js'

export interface EnvironmentPlugins {
  defaults: string[]
  disabled: string[]
  config: Record<string, RuntimeConfigValues>
  secrets?: Record<string, Record<string, string>>
}
