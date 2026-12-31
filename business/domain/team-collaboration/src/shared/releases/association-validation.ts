// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseAssociationCommand } from './contract.js'
import { digest, enumeration, identifier, integer, optional, reject, shape } from './validation-fields.js'
export const isReleaseAssociationCommand = (value: unknown): value is ReleaseAssociationCommand => Boolean(value && typeof value === 'object' && typeof (value as { action?: unknown }).action === 'string' && (value as { action: string }).action.startsWith('release.association.'))
export function checkedReleaseAssociationCommand(value: unknown): ReleaseAssociationCommand {
  const guidance = shape({ id: enumeration('teams-collaboration'), componentId: enumeration('skill-teams-collaboration') })
  const target = shape({ jobKind: enumeration('plan-version', 'prepare-release', 'track-release', 'verify-feature'), releaseId: optional(identifier), featureId: optional(identifier) })
  const mode = (value: unknown) => {
    if ((value as { kind?: unknown } | null)?.kind === 'new') return shape({ kind: enumeration('new') })(value)
    return shape({ kind: enumeration('continue'), associationId: identifier, receiptId: identifier })(value)
  }
  const receipt = shape({ receiptSubject: identifier, requestId: identifier, requestDigest: digest, materialsDigest: digest,
    localReference: shape({ requestId: identifier, clientNodeId: optional(identifier) }), mode,
    context: shape({ versionRevision: integer(1), guidance, sha256: digest }), launch: enumeration('not-started', 'unknown', 'confirmed', 'failed') })
  const location = { projectId: identifier, versionId: identifier }
  const association = { ...location, associationId: identifier }
  const mutation = { ...association, operationId: identifier, expectedRevision: integer(0) }
  const action = (value as { action?: unknown } | null)?.action
  switch (action) {
    case 'release.association.record': return shape({ action: enumeration(action), ...mutation, target, receipt })(value)
    case 'release.association.get': return shape({ action: enumeration(action), ...association })(value)
    case 'release.association.list': return shape({ action: enumeration(action), ...location, offset: optional(integer(0)), limit: optional(integer(1, 50)) })(value)
    case 'release.association.reconcile': return shape({ action: enumeration(action), ...mutation,
      report: shape({ reportId: identifier, requestId: identifier, requestDigest: digest, materialsDigest: digest, launch: enumeration('not-started', 'unknown', 'confirmed', 'failed') }) })(value)
    default: return reject(400, 'invalid-input', 'unknown release association action')
  }
}
