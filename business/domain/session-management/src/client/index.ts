// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import {
  checkedClientRequestIdentity,
  type CallClientPlugin,
  type ClientPluginCaller,
  type ClientPluginConfig,
  type ClientPluginRequestContext,
} from '@icode-teams/plugin-sdk/host'
import type { SessionMaterializeRequest } from '@icode-teams/internal-session-ui/session-sharing'
import {
  createSessionManagementCliOperationCache,
  executeSessionManagementCli,
  isSessionManagementCliInput,
} from './cli.js'
import {
  BUSINESS_SCOPE,
  COMPONENT_ID,
  DATA_ACCESS_SERVER_COMPONENT_ID,
  SERVER_COMPONENT_ID,
} from './client-runtime.js'
import { SessionMaterializer } from './materialize.js'
import { PersonalSessionClient, isPersonalSessionAction } from './personal-client.js'
import { ProjectSessionClient, isProjectSessionAction } from './project-client.js'
import { UiOperations } from './ui-operations.js'

declare const BUNDLE_VERSION: string

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.0.0-dev'

const PERSONAL_RECORDS_ACTIONS = new Set([
  'personal-records.products.list',
  'personal-records.items.query',
  'personal-records.stats.query',
  'personal-records.items.get',
  'personal-records.session.tree',
  'personal-records.objects.get',
  'personal-records.sync.run',
  'personal-records.options.list',
])

const PERSONAL_RECORDS_MINE_ACTIONS = new Set([
  'products.list',
  'items.query',
  'stats.query',
])

function isPersonalRecordsAction(value: unknown): value is Record<string, unknown> & { action: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const action = (value as { action?: unknown }).action
  return typeof action === 'string' && PERSONAL_RECORDS_ACTIONS.has(action)
}

function isMaterializeAction(value: unknown): value is SessionMaterializeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return (value as { action?: unknown }).action === 'shared-session.materialize'
}

export interface SessionManagementClientService {
  version: string
  health(): boolean
  call(
    input: unknown,
    callPlugin?: CallClientPlugin,
    caller?: ClientPluginCaller,
    context?: ClientPluginRequestContext,
  ): Promise<unknown>
}

export default async function sessionManagementClient(ctx: Context, config: ClientPluginConfig): Promise<void> {
  const materializer = new SessionMaterializer(config.dataDir)
  const projectSessions = new ProjectSessionClient(config, materializer)
  const personalSessions = new PersonalSessionClient(config, materializer)
  const uiOperations = new UiOperations()
  const cliOperations = createSessionManagementCliOperationCache()

  const backgroundCall: CallClientPlugin | undefined = typeof config.dependencies?.call === 'function'
    ? config.dependencies.call.bind(config.dependencies)
    : undefined

  const dispatch = async (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
    if (isPersonalRecordsAction(input)) {
      const targetAction = input.action.slice('personal-records.'.length)
      const forwarded: Record<string, unknown> = { ...input, action: targetAction }
      delete forwarded.expectedIdentity
      if (PERSONAL_RECORDS_MINE_ACTIONS.has(targetAction)) {
        delete forwarded.group_ids
        forwarded.mine = true
      }
      return await ctx.observe.run(`session-management.client.personal-records.${targetAction}`, {
        componentId: COMPONENT_ID,
        version,
        'business.scope': BUSINESS_SCOPE,
        'component.role': 'client',
        'release.id': `${BUSINESS_SCOPE}@${version}`,
      }, async operation => {
        if (!callPlugin) throw new Error('data service channel is required')
        try {
          return await callPlugin('account-access', {
            action: 'invoke',
            componentId: DATA_ACCESS_SERVER_COMPONENT_ID,
            input: forwarded,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message === 'business login is required' || /business request failed \(401\)/.test(message)) {
            operation.event('channel.auth-failed', { source: 'account-access' })
            throw new Error('登录已过期或未登录，请重新登录后重试')
          }
          throw error
        }
      })
    }
    if (isPersonalSessionAction(input)) {
      if (!callPlugin) throw new Error('Personal session commands require managed plugin calls')
      return await ctx.observe.run('session-management.client.personal-session', {
        componentId: COMPONENT_ID,
        version,
        'business.scope': BUSINESS_SCOPE,
      }, () => personalSessions.call(input, callPlugin))
    }
    if (isProjectSessionAction(input)) {
      if (!callPlugin) throw new Error('Project session commands require managed plugin calls')
      return await ctx.observe.run('session-management.client.project-session', {
        componentId: COMPONENT_ID,
        version,
        'business.scope': BUSINESS_SCOPE,
      }, () => projectSessions.call(input, callPlugin, caller?.componentId))
    }
    if (isMaterializeAction(input)) {
      if (!callPlugin) throw new Error('shared session commands require managed plugin calls')
      return await ctx.observe.run('session-management.client.shared-session.materialize', {
        componentId: COMPONENT_ID,
        version,
        'business.scope': BUSINESS_SCOPE,
      }, () => materializer.prepare(input, callPlugin))
    }
    const action = input && typeof input === 'object' && !Array.isArray(input)
      ? String((input as Record<string, unknown>).action ?? '')
      : ''
    throw Object.assign(new Error(`unsupported session-management action: ${action || 'unknown'}`), { status: 400 })
  }

  const service: SessionManagementClientService = {
    version,
    health() {
      return true
    },
    async call(
      input: unknown,
      callPlugin?: CallClientPlugin,
      caller?: ClientPluginCaller,
      context?: ClientPluginRequestContext,
    ) {
      if (input && typeof input === 'object' && !Array.isArray(input) && 'action' in input) {
        if (input.action === 'ui.result' && 'id' in input && typeof input.id === 'string') {
          const receiptIdentity = uiOperations.identityFor(input.id)
          const requestIdentity = JSON.stringify(context?.expectedIdentity)
          if (receiptIdentity === undefined) return uiOperations.read(input.id, requestIdentity)
          if (receiptIdentity !== requestIdentity) throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          if (!callPlugin) throw new Error('无法核对页面请求身份')
          const current = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
          return uiOperations.read(input.id, JSON.stringify(current))
        }
        if (input.action === 'ui.submit' && 'command' in input) {
          if (!backgroundCall) throw new Error('页面任务需要宿主后台调用通道')
          const raw = input.command
          if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('action' in raw)) {
            throw new Error('无效的页面命令')
          }
          if (
            !isPersonalRecordsAction(raw)
            && !isPersonalSessionAction(raw)
            && !isProjectSessionAction(raw)
            && !isMaterializeAction(raw)
          ) {
            throw Object.assign(new Error(`unsupported session-management action: ${String((raw as { action?: unknown }).action ?? 'unknown')}`), { status: 400 })
          }
          const identity = JSON.stringify(context?.expectedIdentity)
          if ('expectedIdentity' in raw && JSON.stringify(checkedClientRequestIdentity(raw.expectedIdentity)) !== identity) {
            throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          }
          return uiOperations.submit(() => dispatch(raw, backgroundCall, caller), identity)
        }
      }
      if (isSessionManagementCliInput(input)) {
        return executeSessionManagementCli(input, {
          call: request => dispatch(request, callPlugin, caller),
          claimProjectStream: async (projectId, streamId) => {
            if (!callPlugin) throw new Error('Project session commands require managed plugin calls')
            const identity = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
            return callPlugin('account-access', {
              action: 'invoke-bound',
              expectedIdentity: identity,
              componentId: SERVER_COMPONENT_ID,
              input: { action: 'project-session.claim', projectId, streamId },
              timeoutMs: 10_000,
            })
          },
          operations: cliOperations,
        })
      }
      return dispatch(input, callPlugin, caller)
    },
  }

  ctx.provide(COMPONENT_ID, service)
}
