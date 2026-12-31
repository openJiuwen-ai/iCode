// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiApiVersion } from './contracts/ui.js'
import type { ExtensionPageContribution } from '../../shared/extension-contracts/extension-manifest.js'

export type AppView = 'home' | 'collaboration' | 'agent' | 'compat' | 'knowledge' | 'data' | 'configuration' | 'custom' | 'extensions' | 'settings' | 'diagnostics' | `custom:${string}` | `bundle:${string}`

export interface CustomPage extends Omit<ExtensionPageContribution, 'id'> {
  id: string
  pageId: string
  version: string
  uiApi?: UiApiVersion
  type: 'h5' | 'miniapp'
  entry?: string
}
