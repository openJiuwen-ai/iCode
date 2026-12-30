// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseWithdrawal } from './artifacts.js'
import type { ClientInstallCatalog } from './client-install-catalog.js'
import type { ReleaseCombination } from './release-combination.js'
import type { EnvironmentReleases } from './environment-releases.js'
import type { ProductionConfirmationIdentity } from './production-confirmation-identity.js'

export interface ReleaseCatalogSnapshot {
  schemaVersion: 2
  revision: string
  environmentReleases?: EnvironmentReleases
  selectedRelease?: { candidateId: string; combinationId: string }
  productionConfirmation?: ProductionConfirmationIdentity & { versions: Record<string, string> }
  withdrawn?: ReleaseWithdrawal[]
  install?: ClientInstallCatalog
  releases: Record<string, Record<string, unknown>>
  platform: Record<string, unknown>
  bootstrap: Record<string, unknown>
  features: Record<string, Record<string, unknown>>
  combinations: Record<string, ReleaseCombination>
}
