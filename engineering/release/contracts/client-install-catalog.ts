// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientInstallPlatform } from './client-install.js'

export interface InstallRuntimeRelease {
  componentId: string
  version: string
  platform: ClientInstallPlatform
  fileName: string
  size: number
  sha256: string
}
export interface ClientInstallCatalog {
  runtimes: InstallRuntimeRelease[]
  artifacts: Record<string, { size: number }>
}
