// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObsStoreConfig } from '../plugin-contracts/object-storage-deployment.js'

export function acceptsObsEndpoint(endpoint: string, pathStyle: unknown): pathStyle is ObsStoreConfig['pathStyle'] {
  return (pathStyle === undefined || pathStyle === false) && /^https:\/\/obs\.[a-z0-9-]+\.myhuaweicloud\.com$/.test(endpoint)
}
