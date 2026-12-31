// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  CliError, assertAllowedKeys, boundedText, checkedNativeOwner, executeCachedWrite, invalidInput,
  isCliInput, mapCliError, opaqueId, parseInputPayload, parseJsonObject, plainObject,
  safeInt, validateEnvelope, type CliDispatch, type CliResult,
} from '@icode-teams/internal-data-tools/cli'
import { forkMode, sharedSessionCliError } from '@icode-teams/internal-session-ui/session-sharing'
import { sessionManagementCliContributionByAction } from './cli-docs.js'

export {
  createCliOperationCache as createSessionManagementCliOperationCache,
  type CliOperationCache as SessionManagementCliOperationCache,
  type CliErrorCode as SessionManagementCliErrorCode,
} from '@icode-teams/internal-data-tools/cli'
export type SessionManagementCliResult = CliResult
export interface SessionManagementCliDispatch extends CliDispatch {
  claimProjectStream?(projectId: string, streamId: string): Promise<unknown>
}

export { sessionManagementCliContributions } from './cli-docs.js'

interface ProjectSessionSummary {
  scope?: unknown
  bindingId?: unknown
  scopeRevision?: unknown
  identity?: unknown
  latestReadySnapshotRef?: { snapshotId?: unknown }
}

export function isSessionManagementCliInput(value: unknown): value is { action: string; values: Record<string, unknown> } {
  return isCliInput(value, sessionManagementCliContributionByAction)
}

export function mapSessionManagementCliError(error: unknown): SessionManagementCliResult {
  const sessionError = sharedSessionCliError(error)
  if (sessionError) return sessionError
  return mapCliError(error, 'session-management', {
    'invalid-input': /^(?:Invalid (?:project |personal )?session |invalid (?:opaque |session |export |message )|Select an exact local (?:iCode|Agent) instance|Project session request exceeds byte budget|Personal session request exceeds byte budget|Invalid recipient)/i,
    'permission-denied': /^(?:permission-denied:|account-request-identity-changed|collection-consent-disabled)|未登录|登录已过期/,
    'not-found': /^(?:not-found:|source-session-unavailable|Project fork request is not prepared|Personal fork request is not prepared)/,
    'revision-conflict': /^(?:revision-conflict:|operation-conflict:|project-session-operation-conflict|source-owner-changed|session-instance-identity-changed|Fixed project snapshot changed|Fixed project session changed|Fixed personal snapshot changed|Fixed personal session changed|Account service binding changed|Project claim identity changed|Native fork receipt differs)/,
    'unsupported': /^(?:unsupported-capability:|unsupported-format:|source-owner-unavailable|publication-pending:|Project work directory is unavailable|A bound service is required|Unsupported project session action)|requires? managed plugin calls/,
  })
}

export async function executeSessionManagementCli(
  input: unknown,
  dispatch: SessionManagementCliDispatch,
): Promise<SessionManagementCliResult> {
  try {
    const { action, values, operationId } = validateEnvelope(input, 'session-management', sessionManagementCliContributionByAction)
    switch (action) {
      case 'project-session.list': {
        const parsed = parseInputPayload(values, ['project', 'limit', 'after'])
        let projectId: string
        let limit: number | undefined
        let after: string | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'limit', 'after'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          if (parsed.limit !== undefined) limit = safeInt(parsed.limit, 'limit', 1, 100)
          if (parsed.after !== undefined) after = opaqueId(parsed.after, 'after')
        } else {
          projectId = opaqueId(values.project, 'project')
          if (values.limit !== undefined) limit = safeInt(values.limit, 'limit', 1, 100)
          if (values.after !== undefined) after = opaqueId(values.after, 'after')
        }
        return {
          status: 'ok',
          value: await dispatch.call({
            action: 'project-session.list',
            projectId,
            ...(limit === undefined ? {} : { limit }),
            ...(after === undefined ? {} : { after }),
          }),
        }
      }

      case 'project-session.get':
      case 'project-session.references.get':
      case 'project-session.revoke': {
        const parsed = parseInputPayload(values, ['project', 'session-id'], operationId)
        let projectId: string
        let sessionId: string
        if (parsed) {
          assertAllowedKeys(parsed, operationId === undefined ? ['projectId', 'sessionId'] : ['projectId', 'sessionId', 'operationId'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
        } else {
          projectId = opaqueId(values.project, 'project')
          sessionId = opaqueId(values['session-id'], 'session-id')
        }
        const request = { action, projectId, sessionId }
        if (action === 'project-session.revoke') {
          return await executeCachedWrite(dispatch, operationId!, action, request, () => dispatch.call(request))
        }
        return { status: 'ok', value: await dispatch.call(request) }
      }

      case 'project-session.assignment.get': {
        const parsed = parseInputPayload(values, ['session-id', 'instance-id', 'native-owner'])
        let sessionId: string
        let nativeOwner: { adapterId: string; instanceId: string; environment: 'local' }
        if (parsed) {
          assertAllowedKeys(parsed, ['sessionId', 'nativeOwner'], 'input')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
          nativeOwner = checkedNativeOwner(parsed.nativeOwner)
        } else {
          sessionId = opaqueId(values['session-id'], 'session-id')
          if (values['instance-id'] !== undefined && values['native-owner'] !== undefined) {
            invalidInput('specify at most one of --instance-id or --native-owner')
          }
          if (values['instance-id'] !== undefined) {
            nativeOwner = { adapterId: 'chrys', instanceId: boundedText(values['instance-id'], 'instance-id', 8192), environment: 'local' }
          } else if (values['native-owner'] !== undefined) {
            nativeOwner = checkedNativeOwner(parseJsonObject(values['native-owner'], 'native-owner'))
          } else {
            invalidInput('either --instance-id or --native-owner is required')
          }
        }
        return {
          status: 'ok',
          value: await dispatch.call({ action: 'project-session.assignment.get', sessionId, nativeOwner }),
        }
      }

      case 'project-session.claim': {
        const parsed = parseInputPayload(values, ['project', 'session-id', 'instance-id', 'native-owner', 'stream-id'], operationId)
        let projectId: string
        let sessionId: string | undefined
        let nativeOwner: { adapterId: string; instanceId: string; environment: 'local' } | undefined
        let streamId: string | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'sessionId', 'nativeOwner', 'streamId', 'operationId'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          if (parsed.sessionId !== undefined) sessionId = opaqueId(parsed.sessionId, 'sessionId')
          if (parsed.nativeOwner !== undefined) nativeOwner = checkedNativeOwner(parsed.nativeOwner)
          if (parsed.streamId !== undefined) streamId = opaqueId(parsed.streamId, 'streamId')
        } else {
          projectId = opaqueId(values.project, 'project')
          if (values['session-id'] !== undefined) sessionId = opaqueId(values['session-id'], 'session-id')
          if (values['stream-id'] !== undefined) streamId = opaqueId(values['stream-id'], 'stream-id')
          if (values['instance-id'] !== undefined && values['native-owner'] !== undefined) {
            invalidInput('specify at most one of --instance-id or --native-owner')
          }
          if (values['instance-id'] !== undefined) {
            nativeOwner = { adapterId: 'chrys', instanceId: boundedText(values['instance-id'], 'instance-id', 8192), environment: 'local' }
          } else if (values['native-owner'] !== undefined) {
            nativeOwner = checkedNativeOwner(parseJsonObject(values['native-owner'], 'native-owner'))
          }
        }
        if (streamId !== undefined && (sessionId !== undefined || nativeOwner !== undefined)) {
          invalidInput('specify either --stream-id OR (--session-id with --instance-id/--native-owner), not both')
        }
        if (streamId !== undefined) {
          if (!dispatch.claimProjectStream) {
            throw new CliError('unsupported', 'Direct project-session.claim stream dispatch is unavailable')
          }
          const claimStream = dispatch.claimProjectStream
          return await executeCachedWrite(
            dispatch,
            operationId!,
            action,
            { action: 'project-session.claim', projectId, streamId },
            () => claimStream(projectId, streamId),
          )
        }
        if (sessionId === undefined || nativeOwner === undefined) {
          invalidInput('provide --session-id with --instance-id/--native-owner (run `sessions project options --project <id>` to inspect instances) or provide --stream-id')
        }
        const assignRequest = { action: 'project-session.assign', projectId, sessionId, nativeOwner }
        return await executeCachedWrite(dispatch, operationId!, action, assignRequest, () => dispatch.call(assignRequest))
      }

      case 'project-session.versions.list': {
        const parsed = parseInputPayload(values, ['project', 'session-id', 'limit', 'before'])
        let projectId: string
        let sessionId: string
        let limit: number | undefined
        let before: number | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'sessionId', 'limit', 'before'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
          if (parsed.limit !== undefined) limit = safeInt(parsed.limit, 'limit', 1, 100)
          if (parsed.before !== undefined) before = safeInt(parsed.before, 'before', 1, Number.MAX_SAFE_INTEGER)
        } else {
          projectId = opaqueId(values.project, 'project')
          sessionId = opaqueId(values['session-id'], 'session-id')
          if (values.limit !== undefined) limit = safeInt(values.limit, 'limit', 1, 100)
          if (values.before !== undefined) before = safeInt(values.before, 'before', 1, Number.MAX_SAFE_INTEGER)
        }
        return {
          status: 'ok',
          value: await dispatch.call({
            action: 'project-session.versions.list',
            projectId,
            sessionId,
            ...(limit === undefined ? {} : { limit }),
            ...(before === undefined ? {} : { before }),
          }),
        }
      }

      case 'project-session.children.get': {
        const parsed = parseInputPayload(values, ['project', 'session-id', 'direction', 'limit', 'after'])
        let projectId: string
        let sessionId: string
        let direction: 'both' | 'origin' | 'children' = 'both'
        let limit: number | undefined
        let after: string | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'sessionId', 'direction', 'limit', 'after'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
          if (parsed.direction !== undefined) {
            if (parsed.direction !== 'both' && parsed.direction !== 'origin' && parsed.direction !== 'children') {
              invalidInput('direction must be one of: both, origin, children')
            }
            direction = parsed.direction
          }
          if (parsed.limit !== undefined) limit = safeInt(parsed.limit, 'limit', 1, 100)
          if (parsed.after !== undefined) after = opaqueId(parsed.after, 'after')
        } else {
          projectId = opaqueId(values.project, 'project')
          sessionId = opaqueId(values['session-id'], 'session-id')
          if (values.direction !== undefined) direction = values.direction as 'both' | 'origin' | 'children'
          if (values.limit !== undefined) limit = safeInt(values.limit, 'limit', 1, 100)
          if (values.after !== undefined) after = opaqueId(values.after, 'after')
        }
        if (direction === 'origin' && (limit !== undefined || after !== undefined)) {
          invalidInput('--limit and --after cannot be used with --direction origin')
        }
        const out: Record<string, unknown> = { projectId, sessionId }
        if (direction === 'both' || direction === 'origin') {
          const entry = plainObject(await dispatch.call({ action: 'project-session.get', projectId, sessionId }), 'project-session.get result') as ProjectSessionSummary
          const identity = plainObject(entry.identity, 'session identity')
          out.origin = await dispatch.call({
            action: 'shared-session.lineage.origin.get',
            scope: entry.scope,
            bindingId: entry.bindingId,
            scopeRevision: entry.scopeRevision,
            child: {
              adapterId: opaqueId(identity.adapterId, 'identity.adapterId'),
              instanceId: opaqueId(identity.instanceId, 'identity.instanceId'),
              nativeSessionId: opaqueId(identity.nativeSessionId, 'identity.nativeSessionId'),
            },
          })
        }
        if (direction === 'both' || direction === 'children') {
          const childrenResult = plainObject(await dispatch.call({
            action: 'project-session.children.get',
            projectId,
            sessionId,
            ...(limit === undefined ? {} : { limit }),
            ...(after === undefined ? {} : { after }),
          }), 'project-session.children.get result')
          out.children = childrenResult.children
          if (childrenResult.next !== undefined) out.next = childrenResult.next
        }
        return { status: 'ok', value: out }
      }

      case 'project-session.read': {
        const parsed = parseInputPayload(values, ['project', 'session-id', 'snapshot-id', 'offset', 'page', 'limit'])
        let projectId: string
        let sessionId: string
        let snapshotId: string | undefined
        let offset: number | undefined
        let page: number | undefined
        let limit = 30
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'sessionId', 'snapshotId', 'offset', 'page', 'limit'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
          if (parsed.snapshotId !== undefined) snapshotId = opaqueId(parsed.snapshotId, 'snapshotId')
          if (parsed.offset !== undefined) offset = safeInt(parsed.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
          if (parsed.page !== undefined) page = safeInt(parsed.page, 'page', 1, 1_000_000)
          if (parsed.limit !== undefined) limit = safeInt(parsed.limit, 'limit', 1, 100)
        } else {
          projectId = opaqueId(values.project, 'project')
          sessionId = opaqueId(values['session-id'], 'session-id')
          if (values['snapshot-id'] !== undefined) snapshotId = opaqueId(values['snapshot-id'], 'snapshot-id')
          if (values.offset !== undefined) offset = safeInt(values.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
          if (values.page !== undefined) page = safeInt(values.page, 'page', 1, 1_000_000)
          if (values.limit !== undefined) limit = safeInt(values.limit, 'limit', 1, 100)
        }
        if (offset !== undefined && page !== undefined) {
          invalidInput('specify at most one of --offset or --page')
        }
        const effectiveOffset = page !== undefined ? (page - 1) * limit : (offset ?? 0)
        if (snapshotId === undefined) {
          const entry = plainObject(await dispatch.call({ action: 'project-session.get', projectId, sessionId }), 'project-session.get result') as ProjectSessionSummary
          const latestSnapshotId = entry.latestReadySnapshotRef?.snapshotId
          if (typeof latestSnapshotId !== 'string' || !latestSnapshotId) {
            throw new CliError('not-found', `Project session ${sessionId} has no ready cloud snapshot yet; wait for sync or pass --snapshot-id explicitly`)
          }
          snapshotId = latestSnapshotId
        }
        const readResult = plainObject(await dispatch.call({
          action: 'project-session.read',
          projectId,
          sessionId,
          snapshotId,
          offset: effectiveOffset,
          limit,
        }), 'project-session.read result')
        return {
          status: 'ok',
          value: {
            projectId,
            sessionId,
            snapshotId,
            offset: effectiveOffset,
            limit,
            ...readResult,
          },
        }
      }

      case 'project-session.options': {
        const parsed = parseInputPayload(values, ['project', 'binding-id', 'cursor'])
        let projectId: string
        let bindingId: string | undefined
        let cursor: string | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'bindingId', 'cursor'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          if (parsed.bindingId !== undefined) bindingId = opaqueId(parsed.bindingId, 'bindingId')
          if (parsed.cursor !== undefined) cursor = boundedText(parsed.cursor, 'cursor', 4096)
        } else {
          projectId = opaqueId(values.project, 'project')
          if (values['binding-id'] !== undefined) bindingId = opaqueId(values['binding-id'], 'binding-id')
          if (values.cursor !== undefined) cursor = boundedText(values.cursor, 'cursor', 4096)
        }
        return {
          status: 'ok',
          value: await dispatch.call({
            action: 'project-session.options',
            projectId,
            ...(bindingId === undefined ? {} : { bindingId }),
            ...(cursor === undefined ? {} : { cursor }),
          }),
        }
      }

      case 'project-session.fork.prepare': {
        const parsed = parseInputPayload(values, [
          'project', 'session-id', 'mode', 'text-version', 'snapshot-id', 'instance-id',
          'binding-id', 'directory-revision', 'role', 'model',
        ], operationId)
        let request: Record<string, unknown>
        if (parsed) {
          assertAllowedKeys(parsed, ['projectId', 'sessionId', 'mode', 'textVersion', 'snapshotId', 'requestId', 'owner', 'directory', 'configuration', 'operationId'], 'input')
          if (parsed.requestId !== undefined && parsed.requestId !== operationId) {
            invalidInput('input.requestId must match --operation-id when both are supplied')
          }
          const directory = plainObject(parsed.directory, 'directory')
          assertAllowedKeys(directory, ['bindingId', 'expectedRevision'], 'directory')
          const configuration = plainObject(parsed.configuration, 'configuration')
          assertAllowedKeys(configuration, ['role', 'model'], 'configuration')
          request = {
            action: 'project-session.fork.prepare',
            projectId: opaqueId(parsed.projectId, 'projectId'),
            sessionId: opaqueId(parsed.sessionId, 'sessionId'),
            ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
            ...(parsed.textVersion !== undefined ? { textVersion: opaqueId(parsed.textVersion, 'textVersion') } : {}),
            ...(parsed.snapshotId !== undefined ? { snapshotId: opaqueId(parsed.snapshotId, 'snapshotId') } : {}),
            requestId: operationId!,
            owner: checkedNativeOwner(parsed.owner),
            directory: {
              bindingId: opaqueId(directory.bindingId, 'directory.bindingId'),
              expectedRevision: safeInt(directory.expectedRevision, 'directory.expectedRevision', 1, Number.MAX_SAFE_INTEGER),
            },
            configuration: {
              role: boundedText(configuration.role, 'configuration.role', 4096),
              model: boundedText(configuration.model, 'configuration.model', 4096),
            },
          }
        } else {
          request = {
            action: 'project-session.fork.prepare',
            projectId: opaqueId(values.project, 'project'),
            sessionId: opaqueId(values['session-id'], 'session-id'),
            ...(values.mode !== undefined ? { mode: values.mode } : {}),
            ...(values['text-version'] !== undefined ? { textVersion: opaqueId(values['text-version'], 'textVersion') } : {}),
            ...(values['snapshot-id'] !== undefined ? { snapshotId: opaqueId(values['snapshot-id'], 'snapshotId') } : {}),
            requestId: operationId!,
            owner: {
              adapterId: 'chrys',
              instanceId: boundedText(values['instance-id'], 'instance-id', 8192),
              environment: 'local',
            },
            directory: {
              bindingId: opaqueId(values['binding-id'], 'binding-id'),
              expectedRevision: safeInt(values['directory-revision'], 'directory-revision', 1, Number.MAX_SAFE_INTEGER),
            },
            configuration: {
              role: boundedText(values.role, 'role', 4096),
              model: boundedText(values.model, 'model', 4096),
            },
          }
        }
        forkMode(request)
        return { status: 'ok', value: await dispatch.call(request) }
      }

      case 'project-session.fork.get':
      case 'project-session.fork.load':
      case 'project-session.fork.open': {
        const parsed = parseInputPayload(values, ['project', 'request-id'], operationId)
        let projectId: string
        let requestId: string
        if (parsed) {
          assertAllowedKeys(parsed, operationId === undefined ? ['projectId', 'requestId'] : ['projectId', 'requestId', 'operationId'], 'input')
          projectId = opaqueId(parsed.projectId, 'projectId')
          requestId = opaqueId(parsed.requestId, 'requestId')
        } else {
          projectId = opaqueId(values.project, 'project')
          requestId = opaqueId(values['request-id'], 'request-id')
        }
        const request = { action, projectId, requestId }
        if (action !== 'project-session.fork.get') {
          return await executeCachedWrite(dispatch, operationId!, action, request, () => dispatch.call(request))
        }
        return { status: 'ok', value: await dispatch.call(request) }
      }

      default:
        invalidInput(`Unsupported session-management CLI action: ${action}`)
    }
  } catch (error) {
    return mapSessionManagementCliError(error)
  }
}
