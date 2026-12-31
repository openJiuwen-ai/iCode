// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseCatalogSnapshot } from './catalog.js'
import type { ProductionConfirmationIdentity } from './production-confirmation-identity.js'

export interface ProductionConfirmation extends ProductionConfirmationIdentity {
  schemaVersion: 1
  catalog: ReleaseCatalogSnapshot
}
