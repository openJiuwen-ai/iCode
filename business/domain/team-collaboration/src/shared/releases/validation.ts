// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { controlSelection } from './control-input.js'
import { checkedReleaseAssociationCommand, isReleaseAssociationCommand } from './association-validation.js'
import type { ReleaseCommand } from './contract.js'

import { array, digest, enumeration, identifier, integer, nullable, optional, reject, shape, string, timestamp, url } from './validation-fields.js'
export { ReleaseError, reject, identifier, timestamp } from './validation-fields.js'
const task = shape({ taskId: identifier, revision: integer(1) })
const component = shape({ componentId: identifier, version: identifier })
const feature = shape({ featureId: identifier, title: string(240), impact: string(2000), ownerId: identifier, participantIds: optional(array(identifier, 40)), tasks: array(task, 100) })
const plan = shape({ label: string(120), goal: string(2000), targetAt: nullable(timestamp), ownerId: identifier, participantIds: optional(array(identifier, 40)),
  readiness: enumeration('draft', 'ready'), preparation: string(4000, true), features: array(feature, 40) })
const fact = shape({ provider: enumeration('control', 'engineering'), recordId: identifier, url, environment: identifier,
  releasedAt: timestamp, components: array(component, 50, 1) })
const mapping = shape({ componentId: identifier, version: identifier, nodeIds: array(identifier, 200, 1) })
const observation = shape({ observationId: identifier, releaseId: identifier, featureIds: array(identifier, 40, 1), metric: enumeration('component-version-snapshot'), mapping,
  source: shape({ kind: enumeration('control-cli'), context: identifier, environment: identifier, cliVersion: identifier, catalogRevision: digest, serverFingerprint: nullable(digest), command: enumeration('clients list'), digest: nullable(digest) }),
  startedAt: timestamp, collectedAt: timestamp, window: shape({ from: timestamp, to: timestamp }),
  state: enumeration('available', 'no-data', 'failed', 'unsupported'), completeness: enumeration('selected-clients-snapshot', 'partial', 'none'),
  counts: nullable(shape({ matched: integer(0), different: integer(0), unknown: integer(0), missing: integer(0), total: integer(1, 200) })),
  diagnostic: nullable(string(500)),
})
const evidenceRef = shape({ evidenceId: identifier, version: integer(1) })
const evidence = shape({ evidenceId: identifier, releaseId: identifier, featureId: identifier, kind: enumeration('manual-verification'),
  dimension: enumeration('behavior', 'usage'), statement: string(4000), performedAt: timestamp,
  target: shape({ description: string(2000), componentId: identifier, version: identifier }),
  references: array(shape({ provider: identifier, id: identifier, revision: identifier, url }), 20) })
const confirmation = shape({ confirmationId: identifier, releaseId: identifier, featureId: identifier, observationId: nullable(identifier), dimension: enumeration('upgrade', 'behavior', 'usage'), evidenceRefs: array(evidenceRef, 20),
  conclusion: enumeration('confirmed', 'needs-follow-up', 'inconclusive'), note: string(4000) })
const issue = shape({ issueId: identifier, releaseId: identifier, featureId: identifier, observationId: nullable(identifier), evidenceRefs: array(evidenceRef, 20),
  source: shape({ provider: identifier, id: identifier, url }), note: string(4000), followUp: nullable(task) })
const location = { projectId: identifier, versionId: identifier }
const mutation = { ...location, operationId: identifier, expectedRevision: integer(0) }
const paging = { offset: optional(integer(0)), limit: optional(integer(1, 50)) }
export const isReleaseCommand = (value: unknown): boolean => Boolean(value && typeof value === 'object' && typeof (value as { action?: unknown }).action === 'string' && (value as { action: string }).action.startsWith('release.'))
export function checkedReleaseCommand(value: unknown): ReleaseCommand {
  if (Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') > 48 * 1024) reject(400, 'invalid-input', 'release command exceeds 48 KiB')
  if (isReleaseAssociationCommand(value)) return checkedReleaseAssociationCommand(value)
  const action = (value as { action?: unknown } | null)?.action
  const exact = (name: string) => enumeration(name)
  let command: ReleaseCommand
  switch (action) {
    case 'release.list': command = shape({ action: exact(action), projectId: identifier, query: optional(string(240)), ...paging })(value) as ReleaseCommand; break
    case 'release.get': command = shape({ action: exact(action), ...location })(value) as ReleaseCommand; break
    case 'release.context': command = shape({ action: exact(action), ...location, featureId: optional(identifier), releaseId: optional(identifier), expectedVersionRevision: optional(integer(1)), guidance: optional(shape({ id: exact('teams-collaboration'), componentId: exact('skill-teams-collaboration') })) })(value) as ReleaseCommand; break
    case 'release.control-tool': command = shape({ action: exact(action), ...location, expectedVersionRevision: integer(1), ...controlSelection })(value) as ReleaseCommand; break
    case 'release.task-versions': command = shape({ action: exact(action), projectId: identifier, taskId: identifier, ...paging })(value) as ReleaseCommand; break
    case 'release.history': command = shape({ action: exact(action), ...location, ...paging })(value) as ReleaseCommand; break
    case 'release.create': case 'release.plan': command = shape({ action: exact(action), ...mutation, plan })(value) as ReleaseCommand; break
    case 'release.record': command = shape({ action: exact(action), ...mutation, releaseId: identifier, fact })(value) as ReleaseCommand; break
    case 'release.observe': command = shape({ action: exact(action), ...mutation, observation })(value) as ReleaseCommand; break
    case 'release.evidence': command = shape({ action: exact(action), ...mutation, evidence })(value) as ReleaseCommand; break
    case 'release.confirm': command = shape({ action: exact(action), ...mutation, confirmation })(value) as ReleaseCommand; break
    case 'release.issue': command = shape({ action: exact(action), ...mutation, issue })(value) as ReleaseCommand; break
    default: return reject(400, 'invalid-input', 'unknown release action')
  }
  return command
}
export { unique } from './validation-fields.js'
