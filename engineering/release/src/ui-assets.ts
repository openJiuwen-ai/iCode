// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

export function controlAssetDigest(body: Uint8Array): string {
  return createHash('sha256').update(body).digest('hex')
}
