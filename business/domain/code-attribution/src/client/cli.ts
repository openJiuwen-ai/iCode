// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  assertAllowedKeys, executeCachedWrite, invalidInput, isCliInput, mapCliError, parseInputPayload,
  transportCliError, validateEnvelope,
  type CliDispatch, type CliResult,
} from '@icode-teams/internal-data-tools/cli'
import { checkedCommand } from '../contract.js'
import { AttributionBlocked } from './attribution.js'
import { TransportError } from '@icode-teams/internal-data-tools/call-channel'
import { codeAttributionCliContributionByAction } from './cli-docs.js'

export {
  createCliOperationCache as createCodeAttributionCliOperationCache,
  type CliOperationCache as CodeAttributionCliOperationCache,
  type CliErrorCode as CodeAttributionCliErrorCode,
} from '@icode-teams/internal-data-tools/cli'
export type CodeAttributionCliResult = CliResult
export type CodeAttributionCliDispatch = CliDispatch

export { codeAttributionCliContributions } from './cli-docs.js'

export function isCodeAttributionCliInput(value: unknown): value is { action: string; values: Record<string, unknown> } {
  return isCliInput(value, codeAttributionCliContributionByAction)
}

export function mapCodeAttributionCliError(error: unknown): CodeAttributionCliResult {
  if (error instanceof AttributionBlocked) {
    const code = error.code === 'repository_unmapped' ? 'not-found'
      : error.code === 'ambiguous_connection' || error.code === 'commit_judgment_exists' ? 'revision-conflict'
        : error.code === 'scm_unavailable' || error.code === 'similarity_uncalibrated' ? 'unsupported'
          : 'invalid-input'
    return { status: 'rejected', error: { code, message: `${error.code}: ${error.message}` } }
  }
  if (error instanceof TransportError) return transportCliError(error)
  return mapCliError(error, 'code-attribution', {
    'invalid-input': /^(?:invalid code-attribution command:|不是 git 仓库：)/i,
    'permission-denied': /未登录|登录已过期|采集授权未开启|content_forbidden/,
    'not-found': /不存在|未找到/,
    'revision-conflict': /同名条目.*未覆盖|revision conflict|Hook revision conflict|changed during/i,
    'unsupported': /已选择本机 Git AI|已选择原生 Git AI|需要宿主提供的 callPlugin|hook-management 不可用|未配置会话根目录|会话根目录未配置/,
  })
}

export async function executeCodeAttributionCli(
  input: unknown,
  dispatch: CodeAttributionCliDispatch,
): Promise<CodeAttributionCliResult> {
  try {
    const { action, values, operationId } = validateEnvelope(input, 'code-attribution', codeAttributionCliContributionByAction)
    switch (action) {
      case 'status': {
        const command = checkedCommand({
          action: 'status',
          ...(values.refresh === true ? { refresh: true } : {}),
        }) as unknown as Record<string, unknown>
        return { status: 'ok', value: await dispatch.call(command) }
      }

      case 'git-ai.inspect': {
        const command = checkedCommand({
          action: 'gitAi.inspect',
          ...(values.refresh === true ? { refresh: true } : {}),
        }) as unknown as Record<string, unknown>
        return { status: 'ok', value: await dispatch.call(command) }
      }

      case 'config.get':
        return { status: 'ok', value: await dispatch.call({ action: 'config.get' }) }

      case 'config.set': {
        const parsed = parseInputPayload(values, [
          'attribution-mode', 'author-note', 'uninstall-git-ai',
          'sessions-root', 'clear-sessions-root', 'icode-config-root', 'clear-icode-config-root',
        ], operationId)
        let rawCommand: Record<string, unknown>
        if (parsed) {
          assertAllowedKeys(parsed, ['attributionMode', 'authorNote', 'uninstallGitAi', 'sessionsRoot', 'icodeConfigRoot', 'operationId'], 'input')
          const copy = { ...parsed }
          delete copy.operationId
          rawCommand = { action: 'config.set', ...copy }
        } else {
          if (values['sessions-root'] !== undefined && values['clear-sessions-root'] === true) {
            invalidInput('specify at most one of --sessions-root or --clear-sessions-root')
          }
          if (values['icode-config-root'] !== undefined && values['clear-icode-config-root'] === true) {
            invalidInput('specify at most one of --icode-config-root or --clear-icode-config-root')
          }
          rawCommand = {
            action: 'config.set',
            ...(values['attribution-mode'] === undefined ? {} : { attributionMode: values['attribution-mode'] }),
            ...(values['author-note'] === undefined ? {} : { authorNote: values['author-note'] }),
            ...(values['uninstall-git-ai'] === true ? { uninstallGitAi: true } : {}),
            ...(values['clear-sessions-root'] === true ? { sessionsRoot: null } : values['sessions-root'] === undefined ? {} : { sessionsRoot: values['sessions-root'] }),
            ...(values['clear-icode-config-root'] === true ? { icodeConfigRoot: null } : values['icode-config-root'] === undefined ? {} : { icodeConfigRoot: values['icode-config-root'] }),
          }
        }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'git-ai.install':
      case 'git-ai.hooks.install':
      case 'git-ai.hooks.remove': {
        const mappedAction = action === 'git-ai.install'
          ? 'gitAi.install'
          : action === 'git-ai.hooks.install'
            ? 'gitAi.hooks.install'
            : 'gitAi.hooks.remove'
        const command = checkedCommand({ action: mappedAction }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'hooks.inspect': {
        const command = checkedCommand({
          action: 'hooks.inspect',
          ...(values.refresh === true ? { refresh: true } : {}),
        }) as unknown as Record<string, unknown>
        return { status: 'ok', value: await dispatch.call(command) }
      }

      case 'hooks.install':
      case 'hooks.remove': {
        const command = checkedCommand({
          action,
          ...(values.repository === undefined ? {} : { repository: values.repository }),
        }) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'hooks.executions': {
        const command = checkedCommand({
          action: 'hooks.executions',
          ...(values.limit === undefined ? {} : { limit: values.limit }),
        }) as unknown as Record<string, unknown>
        return { status: 'ok', value: await dispatch.call(command) }
      }

      case 'report.adoptions': {
        const parsed = parseInputPayload(values, ['repository-identity', 'commit-sha', 'session-id', 'page-cursor', 'limit'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repositoryIdentity', 'commitSha', 'sessionId', 'pageCursor', 'limit'], 'input')
            return { action: 'report.adoptions', ...parsed }
          })()
          : {
            action: 'report.adoptions',
            ...(values['repository-identity'] === undefined ? {} : { repositoryIdentity: values['repository-identity'] }),
            ...(values['commit-sha'] === undefined ? {} : { commitSha: values['commit-sha'] }),
            ...(values['session-id'] === undefined ? {} : { sessionId: values['session-id'] }),
            ...(values['page-cursor'] === undefined ? {} : { pageCursor: values['page-cursor'] }),
            ...(values.limit === undefined ? {} : { limit: values.limit }),
          }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'attribution.list': {
        const parsed = parseInputPayload(values, ['repository-key', 'verdict', 'source', 'from', 'to', 'page-cursor', 'limit'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repositoryKey', 'verdict', 'source', 'from', 'to', 'pageCursor', 'limit'], 'input')
            return { action: 'attribution.list', ...parsed }
          })()
          : {
            action: 'attribution.list',
            ...(values['repository-key'] === undefined ? {} : { repositoryKey: values['repository-key'] }),
            ...(values.verdict === undefined ? {} : { verdict: values.verdict }),
            ...(values.source === undefined ? {} : { source: values.source }),
            ...(values.from === undefined ? {} : { from: values.from }),
            ...(values.to === undefined ? {} : { to: values.to }),
            ...(values['page-cursor'] === undefined ? {} : { pageCursor: values['page-cursor'] }),
            ...(values.limit === undefined ? {} : { limit: values.limit }),
          }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'attribution.get': {
        const parsed = parseInputPayload(values, ['repository-key', 'number'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repositoryKey', 'number'], 'input')
            return { action: 'attribution.get', repositoryKey: parsed.repositoryKey, number: parsed.number }
          })()
          : { action: 'attribution.get', repositoryKey: values['repository-key'], number: values.number }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'attribution.refresh': {
        const parsed = parseInputPayload(values, ['repository-key', 'verdict', 'source', 'from', 'to', 'limit', 'budget-ms', 'window-days'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repositoryKey', 'verdict', 'source', 'from', 'to', 'limit', 'budgetMs', 'windowDays', 'operationId'], 'input')
            const copy = { ...parsed }
            delete copy.operationId
            return { action: 'attribution.refresh', ...copy }
          })()
          : {
            action: 'attribution.refresh',
            ...(values['repository-key'] === undefined ? {} : { repositoryKey: values['repository-key'] }),
            ...(values.verdict === undefined ? {} : { verdict: values.verdict }),
            ...(values.source === undefined ? {} : { source: values.source }),
            ...(values.from === undefined ? {} : { from: values.from }),
            ...(values.to === undefined ? {} : { to: values.to }),
            ...(values.limit === undefined ? {} : { limit: values.limit }),
            ...(values['budget-ms'] === undefined ? {} : { budgetMs: values['budget-ms'] }),
            ...(values['window-days'] === undefined ? {} : { windowDays: values['window-days'] }),
          }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'attribution.locate': {
        const parsed = parseInputPayload(values, ['url'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['url'], 'input')
            return { action: 'attribution.locate', url: parsed.url }
          })()
          : { action: 'attribution.locate', url: values.url }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'attribution.diff': {
        const parsed = parseInputPayload(values, ['repository-key', 'number', 'path', 'mode', 'cursor', 'max-bytes'])
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repositoryKey', 'number', 'path', 'mode', 'cursor', 'maxBytes'], 'input')
            return { action: 'attribution.diff', ...parsed }
          })()
          : {
            action: 'attribution.diff',
            repositoryKey: values['repository-key'],
            number: values.number,
            path: values.path,
            mode: values.mode,
            ...(values.cursor === undefined ? {} : { cursor: values.cursor }),
            ...(values['max-bytes'] === undefined ? {} : { maxBytes: values['max-bytes'] }),
          }
        return { status: 'ok', value: await dispatch.call(checkedCommand(rawCommand) as unknown as Record<string, unknown>) }
      }

      case 'attribution.commit': {
        const parsed = parseInputPayload(values, ['repository', 'sha'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['repository', 'sha', 'operationId'], 'input')
            return { action: 'attribution.commit', repository: parsed.repository, sha: parsed.sha }
          })()
          : { action: 'attribution.commit', repository: values.repository, sha: values.sha }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      case 'attribution.associate': {
        const parsed = parseInputPayload(values, ['url', 'budget-ms', 'cursor'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['url', 'budgetMs', 'cursor', 'operationId'], 'input')
            const copy = { ...parsed }
            delete copy.operationId
            return { action: 'attribution.associate', ...copy }
          })()
          : {
            action: 'attribution.associate',
            url: values.url,
            ...(values['budget-ms'] === undefined ? {} : { budgetMs: values['budget-ms'] }),
            ...(values.cursor === undefined ? {} : { cursor: values.cursor }),
          }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(
          dispatch,
          operationId!,
          action,
          command,
          () => dispatch.call(command),
          { shouldCache: value => (value as { outcome?: unknown } | null)?.outcome !== 'blocked' },
        )
      }

      case 'attribution.calibrate': {
        const parsed = parseInputPayload(values, ['limit', 'budget-ms'], operationId)
        const rawCommand = parsed
          ? (() => {
            assertAllowedKeys(parsed, ['limit', 'budgetMs', 'operationId'], 'input')
            const copy = { ...parsed }
            delete copy.operationId
            return { action: 'attribution.calibrate', ...copy }
          })()
          : {
            action: 'attribution.calibrate',
            ...(values.limit === undefined ? {} : { limit: values.limit }),
            ...(values['budget-ms'] === undefined ? {} : { budgetMs: values['budget-ms'] }),
          }
        const command = checkedCommand(rawCommand) as unknown as Record<string, unknown>
        return await executeCachedWrite(dispatch, operationId!, action, command, () => dispatch.call(command))
      }

      default:
        invalidInput(`Unsupported code-attribution CLI action: ${action}`)
    }
  } catch (error) {
    return mapCodeAttributionCliError(error)
  }
}
