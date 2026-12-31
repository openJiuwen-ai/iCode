// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseControlToolInput } from './contract.js'
import { array, identifier, integer, shape, timestamp, reject } from './validation-fields.js'
export const controlSelection = {
  observationId: identifier, releaseId: identifier, featureId: identifier, context: identifier,
  componentId: identifier, componentVersion: identifier, nodeIds: array(identifier, 200, 1),
  window: shape({ from: timestamp, to: timestamp }),
}
export function checkedControlToolInput(value: unknown): ReleaseControlToolInput {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > 48 * 1024) reject(400, 'invalid-input', 'control tool input exceeds 48 KiB')
  return shape({ contractVersion: integer(1, 1), projectId: identifier, versionId: identifier, versionRevision: integer(1),
    query: shape({ observationId: identifier, releaseId: identifier, featureIds: array(identifier, 40, 1), context: identifier, environment: identifier,
      mapping: shape({ componentId: identifier, version: identifier, nodeIds: array(identifier, 200, 1) }), window: shape({ from: timestamp, to: timestamp }) }) })(value) as ReleaseControlToolInput
}
