// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientInstallPlatform } from './client-install.js'
import type { ReleaseCatalogSnapshot } from './catalog.js'

export interface LocalReleaseSource {
  catalog(platform?: ClientInstallPlatform): Promise<ReleaseCatalogSnapshot>
  artifact(sha256: string): Promise<Buffer>
}
