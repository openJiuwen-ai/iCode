// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObjectStorageCapability, ObjectStoragePermission } from '../../../framework/shared/plugin-contracts/object-storage.js'

export interface PluginCatalogEntry {
  id: string
  client?: string
  service?: string
  requiredStoragePermissions?: readonly ObjectStoragePermission[]
  requiredStorageCapabilities?: readonly ObjectStorageCapability[]
}
