// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentType } from '../../../engineering/release/contracts/component-types.js'
import type { InstalledToolState } from './tool-inventory.js'
import type { ComponentDependency } from '../plugin-contracts/declarations.js'
import type { ExtensionType } from '../../client/shared/extension-type/extension-type.js'


export type Health = 'healthy' | 'pending' | 'critical' | 'offline'

export interface ComponentInstallation {
  version: string
  digest: string
  artifactSha256?: string
  enabled: boolean
  operationId?: string
}

export interface ComponentState {
  tools?: InstalledToolState[]
  id: string
  type: ComponentType
  version: string
  desiredVersion?: string
  dependencies?: ComponentDependency[]
  hostApi?: string
  uiApi?: string
  health: Health
  lastError?: string
  extensionType?: ExtensionType
  publisher?: string
  source?: string
  permissions?: string[]
  enabled?: boolean
  installation?: ComponentInstallation
}
