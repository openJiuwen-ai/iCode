// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  assertAllowedKeys, boundedText, checkedNativeOwner, executeCachedWrite, invalidInput, isCliInput,
  mapCliError, opaqueId, parseInputPayload, parseJsonObject, plainObject, safeInt,
  transportCliError, validateEnvelope, type CliDispatch, type CliResult,
} from '@icode-teams/internal-data-tools/cli'
import { sharedSessionCliError } from '@icode-teams/internal-session-ui/session-sharing'
import {
  checkedCommand, MAX_FLUSH_BUDGET_MS, MAX_PAGE_LIMIT,
  type ManagedSessionRow, type LocalSessionsResult, type LocalSyncState,
} from '../contract.js'
import { TransportError } from '@icode-teams/internal-data-tools/call-channel'
import { matchSession } from './session-filter.js'
import { dataPlatformCliContributionByAction } from './cli-docs.js'

export {
  createCliOperationCache as createDataPlatformCliOperationCache,
  type CliOperationCache as DataPlatformCliOperationCache,
  type CliErrorCode as DataPlatformCliErrorCode,
} from '@icode-teams/internal-data-tools/cli'
export type DataPlatformCliResult = CliResult
export type DataPlatformCliDispatch = CliDispatch

export { dataPlatformCliContributions } from './cli-docs.js'

const LOCAL_SYNC_STATES: readonly LocalSyncState[] = ['unreported', 'in-sync', 'out-of-sync', 'unknown']

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalidInput(`${field} must be a boolean`)
  return value
}

function checkedSessionStorageScope(value: unknown): { kind: 'personal-session'; sessionSpaceId: string } | { kind: 'project-session'; projectId: string } {
  const scope = plainObject(value, 'scope')
  if (scope.kind === 'personal-session') {
    assertAllowedKeys(scope, ['kind', 'sessionSpaceId'], 'scope')
    return { kind: 'personal-session', sessionSpaceId: opaqueId(scope.sessionSpaceId, 'scope.sessionSpaceId') }
  }
  if (scope.kind === 'project-session') {
    assertAllowedKeys(scope, ['kind', 'projectId'], 'scope')
    return { kind: 'project-session', projectId: opaqueId(scope.projectId, 'scope.projectId') }
  }
  invalidInput('scope.kind must be "personal-session" or "project-session"')
}

export function isDataPlatformCliInput(value: unknown): value is { action: string; values: Record<string, unknown> } {
  return isCliInput(value, dataPlatformCliContributionByAction)
}

export function mapDataPlatformCliError(error: unknown): DataPlatformCliResult {
  const sessionError = sharedSessionCliError(error)
  if (sessionError) return sessionError
  if (error instanceof TransportError) return transportCliError(error)
  return mapCliError(error, 'data-platform', {
    'invalid-input': /^(?:invalid data-platform command:|Invalid project session |invalid (?:opaque |session |export |message )|Select an exact local iCode instance|personal session scope required|explicit sharing selection|Project session request exceeds byte budget|不是 git 仓库：|iCode 配置目录必须是绝对路径：)/i,
    'permission-denied': /^(?:permission-denied:|account-request-identity-changed|collection-consent-disabled)|未登录|登录已过期|采集授权未开启/,
    'not-found': /^(?:not-found:|source-session-unavailable|Project fork request is not prepared|capture-operation-not-found|capture-not-found)|不在已知仓库集合里：|会话目录不存在：|该绑定下没有本插件的登记/,
    'revision-conflict': /^(?:revision-conflict:|operation-conflict:|capture-operation-conflict|capture-operation-requires-reconciliation|capture-operation-not-uncertain|source-owner-changed|session-instance-identity-changed|Fixed project snapshot changed|Account service binding changed|Project claim identity changed|Native fork receipt differs)/,
    'unsupported': /^(?:unsupported-capability:|source-owner-unavailable|publication-pending:|Project work directory is unavailable|A bound service is required|Session capture is stopping|Unsupported project session action)|requires? managed plugin calls|需要宿主提供的 callPlugin/,
  })
}

function asLocalSessionsResult(value: unknown): LocalSessionsResult {
  const result = plainObject(value, 'local.sessions result')
  if (!Array.isArray(result.sessions)) throw new Error('Invalid local.sessions response')
  return result as unknown as LocalSessionsResult
}

function filterLocalSessions(
  result: LocalSessionsResult,
  query: string | undefined,
  syncState: LocalSyncState | undefined,
): LocalSessionsResult {
  if (query === undefined && syncState === undefined) return result
  const filtered = result.sessions.filter((row: ManagedSessionRow) => {
    if (syncState !== undefined && row.sync !== syncState) return false
    if (query !== undefined && !matchSession(row, query)) return false
    return true
  })
  return { ...result, sessions: filtered }
}

export async function executeDataPlatformCli(
  input: unknown,
  dispatch: DataPlatformCliDispatch,
): Promise<DataPlatformCliResult> {
  try {
    const { action, values, operationId } = validateEnvelope(input, 'data-platform', dataPlatformCliContributionByAction)
    switch (action) {
      case 'status':
      case 'diagnostics':
      case 'shared-session.queue.status':
      case 'hooks.inspect':
      case 'hooks.executions':
        return { status: 'ok', value: await dispatch.call({ action }) }

      case 'shared-session.drain':
      case 'hooks.install':
      case 'hooks.remove': {
        const command = { action }
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'consent.set': {
        const command = checkedCommand({ action: 'consent.set', enabled: values.enabled }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'hooks.repository.add':
      case 'hooks.repository.remove': {
        const command = checkedCommand({ action, path: values.path }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'hooks.repair':
      case 'hooks.forget': {
        const target = parseJsonObject(values.target, 'target')
        const command = checkedCommand({
          action,
          registrationId: values.registration,
          target,
          expectedRevision: values['expected-revision'],
        }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'hooks.discard': {
        const hasConfigRoot = values['config-root'] !== undefined
        const hasRepo = values.repo !== undefined
        const hasKind = values.kind !== undefined
        if (hasConfigRoot && (hasRepo || hasKind)) {
          invalidInput('--config-root cannot be combined with --repo or --kind')
        }
        if (!hasConfigRoot && !(hasRepo && hasKind)) {
          invalidInput('specify either --config-root OR both --repo and --kind')
        }
        const command = checkedCommand(hasConfigRoot
          ? { action: 'hooks.discard', configRoot: values['config-root'] }
          : { action: 'hooks.discard', repo: values.repo, kind: values.kind }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'local.sessions': {
        const parsed = parseInputPayload(values, ['root', 'limit', 'after-updated-ms', 'after-directory', 'refresh', 'query', 'sync-state'])
        let root: string | undefined
        let limit: number | undefined
        let after: { updatedMs: number; directory: string } | undefined
        let refresh: boolean | undefined
        let query: string | undefined
        let syncState: LocalSyncState | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['root', 'limit', 'after', 'refresh', 'query', 'syncState'], 'input')
          if (parsed.root !== undefined) root = boundedText(parsed.root, 'root', 1024)
          if (parsed.limit !== undefined) limit = safeInt(parsed.limit, 'limit', 1, MAX_PAGE_LIMIT)
          if (parsed.after !== undefined) {
            const cursor = plainObject(parsed.after, 'after')
            assertAllowedKeys(cursor, ['updatedMs', 'directory'], 'after')
            after = {
              updatedMs: safeInt(cursor.updatedMs, 'after.updatedMs', 0, Number.MAX_SAFE_INTEGER),
              directory: boundedText(cursor.directory, 'after.directory', 128),
            }
          }
          refresh = optionalBoolean(parsed.refresh, 'refresh')
          if (parsed.query !== undefined) query = boundedText(parsed.query, 'query', 240)
          if (parsed.syncState !== undefined) {
            if (typeof parsed.syncState !== 'string' || !LOCAL_SYNC_STATES.includes(parsed.syncState as LocalSyncState)) {
              invalidInput(`syncState must be one of: ${LOCAL_SYNC_STATES.join(', ')}`)
            }
            syncState = parsed.syncState as LocalSyncState
          }
        } else {
          if (values.root !== undefined) root = boundedText(values.root, 'root', 1024)
          if (values.limit !== undefined) limit = safeInt(values.limit, 'limit', 1, MAX_PAGE_LIMIT)
          const hasMs = values['after-updated-ms'] !== undefined
          const hasDir = values['after-directory'] !== undefined
          if (hasMs !== hasDir) invalidInput('--after-updated-ms and --after-directory must be supplied together')
          if (hasMs && hasDir) {
            after = {
              updatedMs: safeInt(values['after-updated-ms'], 'after-updated-ms', 0, Number.MAX_SAFE_INTEGER),
              directory: boundedText(values['after-directory'], 'after-directory', 128),
            }
          }
          refresh = optionalBoolean(values.refresh, 'refresh')
          if (values.query !== undefined) query = boundedText(values.query, 'query', 240)
          if (values['sync-state'] !== undefined) syncState = values['sync-state'] as LocalSyncState
        }
        const request = checkedCommand({
          action: 'local.sessions',
          ...(root === undefined ? {} : { root }),
          ...(limit === undefined ? {} : { limit }),
          ...(after === undefined ? {} : { after }),
          ...(refresh === undefined ? {} : { refresh }),
        })
        const raw = asLocalSessionsResult(await dispatch.call(request as unknown as Record<string, unknown>))
        return { status: 'ok', value: filterLocalSessions(raw, query, syncState) }
      }

      case 'local.sync': {
        const parsed = parseInputPayload(values, ['mode', 'layer', 'session-id', 'root', 'budget-ms', 'background'], operationId)
        let mode: 'local-sync' | 'trigger' | 'flush' = 'local-sync'
        let sessionIds: string[] | undefined
        let singleSessionId: string | undefined
        let root: string | undefined
        let budgetMs: number | undefined
        let background: boolean | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['mode', 'layer', 'sessionIds', 'sessionId', 'root', 'budgetMs', 'background', 'operationId'], 'input')
          if (parsed.mode !== undefined) {
            if (parsed.mode !== 'local-sync' && parsed.mode !== 'trigger' && parsed.mode !== 'flush') {
              invalidInput('mode must be one of: local-sync, trigger, flush')
            }
            mode = parsed.mode
          }
          if (parsed.sessionIds !== undefined && parsed.sessionId !== undefined) {
            invalidInput('specify at most one of sessionIds or sessionId')
          }
          if (parsed.sessionIds !== undefined) {
            if (!Array.isArray(parsed.sessionIds) || !parsed.sessionIds.length || parsed.sessionIds.some(item => typeof item !== 'string')) {
              invalidInput('sessionIds must be a non-empty array of session IDs')
            }
            sessionIds = parsed.sessionIds as string[]
          }
          if (parsed.sessionId !== undefined) singleSessionId = boundedText(parsed.sessionId, 'sessionId', 128)
          if (parsed.root !== undefined) root = boundedText(parsed.root, 'root', 1024)
          if (parsed.budgetMs !== undefined) budgetMs = safeInt(parsed.budgetMs, 'budgetMs', 1, MAX_FLUSH_BUDGET_MS)
          background = optionalBoolean(parsed.background, 'background')
        } else {
          if (values.mode !== undefined) mode = values.mode as 'local-sync' | 'trigger' | 'flush'
          if (values['session-id'] !== undefined) sessionIds = values['session-id'] as string[]
          if (values.root !== undefined) root = boundedText(values.root, 'root', 1024)
          if (values['budget-ms'] !== undefined) budgetMs = safeInt(values['budget-ms'], 'budget-ms', 1, MAX_FLUSH_BUDGET_MS)
          background = optionalBoolean(values.background, 'background')
        }

        const layer = parsed ? parsed.layer : values.layer
        if (layer !== undefined && mode !== 'local-sync') invalidInput('layer requires local-sync mode')
        let command: Record<string, unknown>
        if (mode === 'flush') {
          if (sessionIds !== undefined || singleSessionId !== undefined || root !== undefined || background !== undefined) {
            invalidInput('flush mode only accepts --budget-ms and --operation-id')
          }
          command = checkedCommand({ action: 'flush', ...(budgetMs === undefined ? {} : { budgetMs }) }) as unknown as Record<string, unknown>
        } else if (mode === 'trigger') {
          if (root !== undefined || budgetMs !== undefined || background !== undefined) {
            invalidInput('trigger mode does not accept --root, --budget-ms, or --background')
          }
          if (sessionIds !== undefined && sessionIds.length > 1) {
            invalidInput('trigger mode accepts at most one --session-id')
          }
          const targetSession = singleSessionId ?? sessionIds?.[0]
          command = checkedCommand({
            action: 'sync.trigger',
            source: 'manual',
            ...(targetSession === undefined ? {} : { sessionId: targetSession }),
          }) as unknown as Record<string, unknown>
        } else {
          const ids = sessionIds ?? (singleSessionId === undefined ? undefined : [singleSessionId])
          command = checkedCommand({
            action: 'local.sync',
            ...(layer === undefined ? {} : { layer }),
            ...(ids === undefined ? {} : { sessionIds: ids }),
            ...(root === undefined ? {} : { root }),
            ...(budgetMs === undefined ? {} : { budgetMs }),
            ...(background === undefined ? {} : { background }),
          }) as unknown as Record<string, unknown>
        }

        return await executeCachedWrite(
          dispatch,
          operationId!,
          'sessions-sync',
          command,
          () => dispatch.call(command),
          {
            wrapWithOperationId: true,
            shouldCache: value => {
              const outcome = (value as { outcome?: unknown } | null)?.outcome
              return outcome !== 'blocked' && outcome !== 'unavailable'
            },
          },
        )
      }

      case 'shared-session.capture.operation': {
        return {
          status: 'ok',
          value: await dispatch.call({
            action: 'shared-session.capture.operation',
            operationId: opaqueId(values['operation-id'], 'operation-id'),
          }),
        }
      }

      case 'shared-session.capture.abandon': {
        const parsed = parseInputPayload(values, ['target-operation-id', 'scope'], operationId)
        let targetOperationId: string
        let scope: { kind: 'personal-session'; sessionSpaceId: string } | { kind: 'project-session'; projectId: string }
        if (parsed) {
          assertAllowedKeys(parsed, ['targetOperationId', 'scope', 'operationId'], 'input')
          targetOperationId = opaqueId(parsed.targetOperationId, 'targetOperationId')
          scope = checkedSessionStorageScope(parsed.scope)
        } else {
          targetOperationId = opaqueId(values['target-operation-id'], 'target-operation-id')
          scope = checkedSessionStorageScope(parseJsonObject(values.scope, 'scope'))
        }
        const request = { action: 'shared-session.capture.abandon', operationId: targetOperationId, scope }
        return await executeCachedWrite(dispatch, operationId!, action, request, () => dispatch.call(request))
      }

      case 'shared-session.capture.abort': {
        const parsed = parseInputPayload(values, ['session-id', 'workspace-id', 'instance-id', 'native-owner', 'scope'], operationId)
        let sessionId: string
        let workspaceId: string
        let nativeOwner: { adapterId: string; instanceId: string; environment: 'local' }
        let scope: { kind: 'personal-session'; sessionSpaceId: string } | { kind: 'project-session'; projectId: string } | undefined
        if (parsed) {
          assertAllowedKeys(parsed, ['sessionId', 'workspaceId', 'nativeOwner', 'scope', 'operationId'], 'input')
          sessionId = opaqueId(parsed.sessionId, 'sessionId')
          workspaceId = opaqueId(parsed.workspaceId, 'workspaceId')
          nativeOwner = checkedNativeOwner(parsed.nativeOwner)
          if (parsed.scope !== undefined) scope = checkedSessionStorageScope(parsed.scope)
        } else {
          sessionId = opaqueId(values['session-id'], 'session-id')
          workspaceId = opaqueId(values['workspace-id'], 'workspace-id')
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
          if (values.scope !== undefined) scope = checkedSessionStorageScope(parseJsonObject(values.scope, 'scope'))
        }
        const request = {
          action: 'shared-session.capture.abort',
          sessionId,
          workspaceId,
          nativeOwner,
          ...(scope === undefined ? {} : { scope }),
        }
        return await executeCachedWrite(dispatch, operationId!, action, request, () => dispatch.call(request))
      }

      case 'report.query': {
        const kind = values.kind as 'sessions' | 'events' | 'stats' | 'body-status'
        const allFlatKeys = ['session-id', 'event-type', 'from', 'to', 'page-cursor', 'limit']
        const parsed = parseInputPayload(values, allFlatKeys)
        let rawCommand: Record<string, unknown>
        if (kind === 'sessions') {
          if (parsed) {
            assertAllowedKeys(parsed, ['pageCursor', 'limit'], 'input')
            rawCommand = { action: 'report.sessions', ...parsed }
          } else {
            const invalid = allFlatKeys.filter(key => key !== 'page-cursor' && key !== 'limit' && Object.hasOwn(values, key))
            if (invalid.length) invalidInput(`--kind sessions does not accept ${invalid.map(k => `--${k}`).join(', ')}`)
            rawCommand = {
              action: 'report.sessions',
              ...(values['page-cursor'] === undefined ? {} : { pageCursor: values['page-cursor'] }),
              ...(values.limit === undefined ? {} : { limit: values.limit }),
            }
          }
        } else if (kind === 'events') {
          if (parsed) {
            assertAllowedKeys(parsed, ['sessionId', 'eventType', 'pageCursor', 'limit'], 'input')
            rawCommand = { action: 'report.events', ...parsed }
          } else {
            const invalid = allFlatKeys.filter(key => !['session-id', 'event-type', 'page-cursor', 'limit'].includes(key) && Object.hasOwn(values, key))
            if (invalid.length) invalidInput(`--kind events does not accept ${invalid.map(k => `--${k}`).join(', ')}`)
            rawCommand = {
              action: 'report.events',
              sessionId: values['session-id'],
              ...(values['event-type'] === undefined ? {} : { eventType: values['event-type'] }),
              ...(values['page-cursor'] === undefined ? {} : { pageCursor: values['page-cursor'] }),
              ...(values.limit === undefined ? {} : { limit: values.limit }),
            }
          }
        } else if (kind === 'stats') {
          if (parsed) {
            assertAllowedKeys(parsed, ['from', 'to'], 'input')
            rawCommand = { action: 'report.stats', ...parsed }
          } else {
            const invalid = allFlatKeys.filter(key => key !== 'from' && key !== 'to' && Object.hasOwn(values, key))
            if (invalid.length) invalidInput(`--kind stats does not accept ${invalid.map(k => `--${k}`).join(', ')}`)
            rawCommand = { action: 'report.stats', from: values.from, to: values.to }
          }
        } else {
          if (parsed) {
            assertAllowedKeys(parsed, ['sessionId'], 'input')
            rawCommand = { action: 'report.bodyStatus', ...parsed }
          } else {
            const invalid = allFlatKeys.filter(key => key !== 'session-id' && Object.hasOwn(values, key))
            if (invalid.length) invalidInput(`--kind body-status does not accept ${invalid.map(k => `--${k}`).join(', ')}`)
            rawCommand = { action: 'report.bodyStatus', sessionId: values['session-id'] }
          }
        }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'shared-session.capture': {
        const parsed = parseInputPayload(values, [
          'session-id', 'session-space-id', 'binding-id', 'scope-revision',
          'workspace-id', 'instance-id', 'expected-instance-id', 'expected-checkpoint', 'refresh',
        ], operationId)
        let request: Record<string, unknown>
        if (parsed) {
          assertAllowedKeys(parsed, [
            'scope', 'bindingId', 'scopeRevision', 'nativeOwner', 'sessionId', 'workspaceId',
            'selection', 'refresh', 'expectedCheckpoint', 'expectedInstanceId', 'continuedFrom', 'operationId',
          ], 'input')
          const scope = plainObject(parsed.scope, 'scope')
          assertAllowedKeys(scope, ['kind', 'sessionSpaceId'], 'scope')
          if (scope.kind !== 'personal-session') invalidInput('scope.kind must be "personal-session"')
          const selection = parsed.selection ?? 'entire-session'
          if (selection !== 'entire-session') invalidInput('selection must be "entire-session"')
          request = {
            action: 'shared-session.capture',
            scope: { kind: 'personal-session', sessionSpaceId: opaqueId(scope.sessionSpaceId, 'scope.sessionSpaceId') },
            bindingId: opaqueId(parsed.bindingId, 'bindingId'),
            scopeRevision: safeInt(parsed.scopeRevision, 'scopeRevision', 1, Number.MAX_SAFE_INTEGER),
            nativeOwner: checkedNativeOwner(parsed.nativeOwner),
            sessionId: opaqueId(parsed.sessionId, 'sessionId'),
            workspaceId: opaqueId(parsed.workspaceId, 'workspaceId'),
            selection: 'entire-session',
            operationId: operationId!,
            ...(parsed.refresh === undefined ? {} : { refresh: optionalBoolean(parsed.refresh, 'refresh') }),
            ...(parsed.expectedCheckpoint === undefined ? {} : { expectedCheckpoint: boundedText(parsed.expectedCheckpoint, 'expectedCheckpoint', 256) }),
            ...(parsed.expectedInstanceId === undefined ? {} : { expectedInstanceId: boundedText(parsed.expectedInstanceId, 'expectedInstanceId', 256) }),
            ...(parsed.continuedFrom === undefined ? {} : { continuedFrom: plainObject(parsed.continuedFrom, 'continuedFrom') }),
          }
        } else {
          request = {
            action: 'shared-session.capture',
            scope: { kind: 'personal-session', sessionSpaceId: opaqueId(values['session-space-id'], 'session-space-id') },
            bindingId: opaqueId(values['binding-id'], 'binding-id'),
            scopeRevision: safeInt(values['scope-revision'], 'scope-revision', 1, Number.MAX_SAFE_INTEGER),
            nativeOwner: {
              adapterId: 'chrys',
              instanceId: boundedText(values['instance-id'], 'instance-id', 8192),
              environment: 'local',
            },
            sessionId: opaqueId(values['session-id'], 'session-id'),
            workspaceId: opaqueId(values['workspace-id'], 'workspace-id'),
            selection: 'entire-session',
            operationId: operationId!,
            ...(values.refresh === undefined ? {} : { refresh: optionalBoolean(values.refresh, 'refresh') }),
            ...(values['expected-checkpoint'] === undefined ? {} : { expectedCheckpoint: boundedText(values['expected-checkpoint'], 'expected-checkpoint', 256) }),
            ...(values['expected-instance-id'] === undefined ? {} : { expectedInstanceId: boundedText(values['expected-instance-id'], 'expected-instance-id', 256) }),
          }
        }
        return { status: 'ok', value: await dispatch.call(request) }
      }

      case 'queue.list': {
        const parsed = parseInputPayload(values, ['state', 'limit'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['state', 'limit'], 'input')
            return { action: 'queue.list', ...parsed }
          })()
          : {
            action: 'queue.list',
            ...(values.state === undefined ? {} : { state: values.state }),
            ...(values.limit === undefined ? {} : { limit: values.limit }),
          }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'queue.retry': {
        const parsed = parseInputPayload(values, ['unit-id'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['unitIds', 'operationId'], 'input')
            return { action: 'queue.retry', ...(parsed.unitIds === undefined ? {} : { unitIds: parsed.unitIds }) }
          })()
          : { action: 'queue.retry', ...(values['unit-id'] === undefined ? {} : { unitIds: values['unit-id'] }) }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'queue.discard': {
        const parsed = parseInputPayload(values, ['unit-id', 'reason'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['unitIds', 'reason', 'operationId'], 'input')
            return { action: 'queue.discard', unitIds: parsed.unitIds, reason: parsed.reason }
          })()
          : { action: 'queue.discard', unitIds: values['unit-id'], reason: values.reason }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'tasks.list': {
        const parsed = parseInputPayload(values, ['category', 'limit'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['category', 'limit'], 'input')
            return { action: 'tasks.list', ...parsed }
          })()
          : {
            action: 'tasks.list',
            ...(values.category === undefined ? {} : { category: values.category }),
            ...(values.limit === undefined ? {} : { limit: values.limit }),
          }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'tasks.retry': {
        const parsed = parseInputPayload(values, ['category', 'subject'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['category', 'subject', 'operationId'], 'input')
            return {
              action: 'tasks.retry',
              ...(parsed.category === undefined ? {} : { category: parsed.category }),
              ...(parsed.subject === undefined ? {} : { subject: parsed.subject }),
            }
          })()
          : {
            action: 'tasks.retry',
            ...(values.category === undefined ? {} : { category: values.category }),
            ...(values.subject === undefined ? {} : { subject: values.subject }),
          }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'collection.configure': {
        const parsed = parseInputPayload(values, [
          'sessions-root', 'clear-sessions-root', 'icode-config-root', 'clear-icode-config-root',
          'repository-path',
        ], operationId)
        let rawCommand: Record<string, unknown>
        if (parsed) {
          assertAllowedKeys(parsed, ['sessionsRoot', 'icodeConfigRoot', 'repositoryPath', 'operationId'], 'input')
          rawCommand = {
            action: 'collection.configure',
            ...(Object.hasOwn(parsed, 'sessionsRoot') ? { sessionsRoot: parsed.sessionsRoot } : {}),
            ...(Object.hasOwn(parsed, 'icodeConfigRoot') ? { icodeConfigRoot: parsed.icodeConfigRoot } : {}),
            ...(Object.hasOwn(parsed, 'repositoryPath') ? { repositoryPath: parsed.repositoryPath } : {}),
          }
        } else {
          if (values['sessions-root'] !== undefined && values['clear-sessions-root'] === true) {
            invalidInput('specify at most one of --sessions-root or --clear-sessions-root')
          }
          if (values['icode-config-root'] !== undefined && values['clear-icode-config-root'] === true) {
            invalidInput('specify at most one of --icode-config-root or --clear-icode-config-root')
          }
          rawCommand = {
            action: 'collection.configure',
            ...(values['clear-sessions-root'] === true ? { sessionsRoot: null } : values['sessions-root'] === undefined ? {} : { sessionsRoot: values['sessions-root'] }),
            ...(values['clear-icode-config-root'] === true ? { icodeConfigRoot: null } : values['icode-config-root'] === undefined ? {} : { icodeConfigRoot: values['icode-config-root'] }),
            ...(values['repository-path'] === undefined ? {} : { repositoryPath: values['repository-path'] }),
          }
        }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      default:
        invalidInput(`Unsupported data-platform CLI action: ${action}`)
    }
  } catch (error) {
    return mapDataPlatformCliError(error)
  }
}
