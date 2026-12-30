// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { ExtensionType } from '../../shared/extension-type/extension-type.js'

export interface ExtensionState extends ComponentState {
  type: 'feature'
  extensionType: ExtensionType
  name: string
  publisher: string
  source: string
  permissions: string[]
  enabled: boolean
}
