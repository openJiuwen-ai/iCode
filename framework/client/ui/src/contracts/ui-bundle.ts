// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SlotContribution } from './slot-contribution.js'
import type { UiApiVersion } from './ui.js'
import type { UiExtensionsDeclaration } from './ui-state.js'

export interface UiBundle {
  id: string
  version: string
  module: string
  uiApi?: UiApiVersion
  contributions?: SlotContribution[]
  uiExtensions?: UiExtensionsDeclaration
}
