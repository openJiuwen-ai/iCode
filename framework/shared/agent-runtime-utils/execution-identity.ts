// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function instanceKey(owner: { adapterId: string; environment: 'local'; instanceId: string }) {
  return digest(owner.adapterId, owner.environment, owner.instanceId)
}
