// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { ExtensionType } from '../extension-type/extension-type.js'
import type { PageNavigation } from '../../ui/src/contracts/navigation.js'
import type { UiApiVersion } from '../../ui/src/contracts/ui.js'

export interface ExtensionPageContribution extends PageNavigation {
  id: string
  title: string
  path?: string
}

export interface ExtensionContributions {
  pages?: ExtensionPageContribution[]
  settings?: Array<{ id: string, title: string }>
  commands?: Array<{ id: string, title: string }>
}

export interface ExtensionManifest {
  id: string
  name: string
  version: string
  publisher: string
  type: ExtensionType
  hostApi: string
  uiApi?: UiApiVersion
  entry?: string
  bundle?: Pick<FeatureBundleManifest, 'business' | 'ui' | 'contract'>
  permissions: string[]
  contributions: ExtensionContributions
}
