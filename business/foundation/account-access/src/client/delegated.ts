// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import type { ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import type { RemoteDelegationBridge, RemoteIdentityChangeEvent } from '@icode-teams/plugin-sdk/host'
import { accountRequestIdentityChanged, checkedAccountRequestIdentity, checkedDirectoryCommand, checkedEnterpriseCommand } from '../contract.js'
import { createAccountCliOperationCache, executeAccountCli } from './cli.js'
import { AccountContentCache, type ContentDownload, type ContentUpload } from './content-cache.js'

const DELEGATED_ALLOWED_ACTIONS = new Set<string>([
  'status',
  'request-identity',
  'invoke',
  'invoke-bound',
  'directory',
  'enterprise',
  'avatar-get',
  'avatar-image',
  'profile-get',
])

const CONTENT_TRANSFER_ACTIONS = new Set<string>([
  'content.download',
  'content.upload',
  'content.release',
  'content.transfer.download',
  'content.transfer.upload',
])

const OFFLINE_ERROR_CODES = new Set<string>([
  'remote-delegation-offline',
  'delegation-offline',
  'upstream-unreachable',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
])

const defaultBusinessCallTimeoutMs = 10_000
const maxBusinessCallTimeoutMs = 25_000
const maxAgentResourcePublishCallTimeoutMs = 600_000

function checkedDelegatedTimeout(value: unknown, componentId: unknown, input: unknown): number {
  const action = input && typeof input === 'object' && !Array.isArray(input) ? (input as { action?: unknown }).action : undefined
  const maximum = componentId === 'agent-resources-server' && action === 'version.publish'
    ? maxAgentResourcePublishCallTimeoutMs
    : maxBusinessCallTimeoutMs
  if (!Number.isSafeInteger(value) || (value as number) < 1_000 || (value as number) > maximum) {
    throw Object.assign(new Error(`business call timeout must be an integer between 1000 and ${maximum} ms`), { status: 400 })
  }
  return value as number
}

function classifyDelegationError(error: unknown): { offline: boolean; status?: number; code?: string; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  const status = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  if (status !== undefined && status >= 400 && status < 500) {
    return { offline: false, status, code, message }
  }
  const offline = (code !== undefined && OFFLINE_ERROR_CODES.has(code))
    || status === 502 || status === 503 || status === 504
    || /tunnel.*disconnect|delegation.*offline|upstream.*unreachable|connection.*closed|socket hang up|fetch failed/i.test(message)
  return { offline, status, code, message }
}

export function registerDelegatedAccountAccess(
  ctx: Context,
  delegation: RemoteDelegationBridge,
  version: string,
  dataDir?: string,
): void {
  let cliOperations = createAccountCliOperationCache()
  let lastIdentityEvent: RemoteIdentityChangeEvent | undefined
  let identityRevision = 0
  const contentCache = dataDir ? new AccountContentCache(join(dataDir, 'content-transfers')) : undefined
  if (contentCache) ctx.effect(() => () => contentCache.close())

  if (delegation.onIdentityChanged) {
    const unsubscribe = delegation.onIdentityChanged(event => {
      identityRevision += 1
      lastIdentityEvent = event
      cliOperations = createAccountCliOperationCache()
      ctx.observe.event('account.identity.changed', {
        componentId: 'account-access',
        version,
        endpointId: delegation.endpointId,
        reason: event.reason,
        revision: identityRevision,
        ...(event.userId ? { userId: event.userId } : {}),
        ...(event.username ? { username: event.username } : {}),
      })
    })
    ctx.effect(() => () => unsubscribe())
  }

  const call = async (
    input: unknown,
    _callPlugin?: unknown,
    _caller?: unknown,
    context?: ClientPluginRequestContext,
  ): Promise<unknown> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw Object.assign(new Error('invalid account command'), { status: 400 })
    }
    const raw = input as Record<string, unknown>
    if (typeof raw.action === 'string' && raw.action.startsWith('account-cli.')) {
      return executeAccountCli(input, mapped => call(mapped, undefined, undefined, context), cliOperations)
    }
    const action = raw.action
    if (typeof action !== 'string' || !action) {
      throw Object.assign(new Error('invalid account command'), { status: 400 })
    }
    if (CONTENT_TRANSFER_ACTIONS.has(action)) {
      if (!contentCache) {
        throw Object.assign(new Error('content transfer cache is unavailable in remote-headless mode'), { status: 503 })
      }
      const callerInfo = _caller as { componentId?: unknown; sourceKind?: unknown } | undefined
      const caller = callerInfo?.componentId
      if (typeof caller !== 'string' || !caller || callerInfo?.sourceKind !== 'teams') {
        throw Object.assign(new Error('content transfers require an authorized official peer caller'), { status: 403 })
      }
      const expected = checkedAccountRequestIdentity(raw.expectedIdentity)
      const fields = action === 'content.download' || action === 'content.transfer.download'
        ? 'action,componentId,expectedIdentity,reference,sha256,sizeBytes'
        : action === 'content.upload' || action === 'content.transfer.upload'
          ? 'action,componentId,expectedIdentity,path,reference,sha256,sizeBytes'
          : 'action,downloadId,expectedIdentity'
      if (Object.keys(raw).filter(key => key !== 'timeoutMs').sort().join(',') !== fields || action === 'content.release' && raw.timeoutMs !== undefined) {
        throw Object.assign(new Error('invalid content transfer fields'), { status: 400 })
      }
      if (context?.expectedIdentity && (context.expectedIdentity.subject !== expected.subject || context.expectedIdentity.serviceBindingId !== expected.serviceBindingId)) {
        throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      const startRevision = identityRevision
      const checkIdentity = () => {
        if (identityRevision !== startRevision) {
          throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
        }
        if (lastIdentityEvent && (lastIdentityEvent.reason === 'logout' || (lastIdentityEvent.reason === 'switch' && lastIdentityEvent.userId && lastIdentityEvent.userId !== expected.subject))) {
          throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
        }
      }
      checkIdentity()
      if (action === 'content.release') {
        return contentCache.release(expected, caller, raw.downloadId as string)
      }
      const callPlan = async (planInput: Record<string, unknown>, signal: AbortSignal): Promise<Response> => {
        try {
          const response = await delegation.callAccount(planInput, { timeoutMs: maxBusinessCallTimeoutMs, signal }) as { status?: unknown; text?: unknown }
          if (!response || typeof response.status !== 'number' || typeof response.text !== 'string') {
            throw Object.assign(new Error('invalid delegated content plan response'), { status: 502 })
          }
          return new Response(response.text, { status: response.status })
        } catch (error) {
          const classified = classifyDelegationError(error)
          if (classified.offline) {
            ctx.observe.event('account.request.transport-failed', {
              'request.component': 'remote-delegation',
              'request.action': String(planInput.action ?? action),
              'error.cause.codes': 'REMOTE_DELEGATION_OFFLINE',
            }, error)
            throw Object.assign(
              new Error(`desktop delegation tunnel is disconnected: ${classified.message}`),
              { status: 503, code: 'remote-delegation-offline' },
            )
          }
          throw error
        }
      }
      const rejectProxyMode = (): Promise<Response> => Promise.reject(
        Object.assign(
          new Error('remote-headless content transfer requires direct object storage mode'),
          { status: 422, code: 'remote-direct-transfer-required' },
        ),
      )
      if (action === 'content.upload' || action === 'content.transfer.upload') {
        return contentCache.transferUpload(
          expected,
          caller,
          raw as unknown as ContentUpload,
          (contentMd5Base64, signal) => callPlan({
            action: 'content-upload-plan',
            delegatedCaller: caller,
            componentId: raw.componentId,
            expectedIdentity: expected,
            reference: raw.reference,
            contentMd5Base64,
          }, signal),
          rejectProxyMode,
          checkIdentity,
        )
      }
      return contentCache.transferDownload(
        expected,
        caller,
        raw as unknown as ContentDownload,
        signal => callPlan({
          action: 'content-download-plan',
          delegatedCaller: caller,
          componentId: raw.componentId,
          expectedIdentity: expected,
          reference: raw.reference,
        }, signal),
        rejectProxyMode,
        checkIdentity,
      )
    }
    if (!DELEGATED_ALLOWED_ACTIONS.has(action)) {
      throw Object.assign(
        new Error(`account action "${action}" is forbidden in remote-headless delegated mode`),
        { status: 403, code: 'remote-delegation-forbidden' },
      )
    }

    let delegatedInput: Record<string, unknown> = { ...raw }
    let timeoutMs: number | undefined

    if (action === 'directory') {
      if (Object.keys(raw).sort().join(',') !== 'action,input') {
        throw Object.assign(new Error('invalid account directory fields'), { status: 400 })
      }
      delegatedInput = { action: 'directory', input: checkedDirectoryCommand(raw.input) }
    } else if (action === 'enterprise') {
      if (Object.keys(raw).sort().join(',') !== 'action,input') {
        throw Object.assign(new Error('invalid enterprise command fields'), { status: 400 })
      }
      const checked = checkedEnterpriseCommand(raw.input)
      if (checked.action === 'save') {
        throw Object.assign(
          new Error('enterprise configuration mutation is forbidden in remote-headless delegated mode'),
          { status: 403, code: 'remote-delegation-forbidden' },
        )
      }
      delegatedInput = { action: 'enterprise', input: checked }
    } else if (action === 'invoke' || action === 'invoke-bound') {
      const explicit = action === 'invoke-bound' && raw.expectedIdentity !== undefined
        ? checkedAccountRequestIdentity(raw.expectedIdentity)
        : undefined
      const contextIdentity = context?.expectedIdentity !== undefined
        ? checkedAccountRequestIdentity(context.expectedIdentity)
        : undefined
      if (explicit && contextIdentity && (explicit.subject !== contextIdentity.subject || explicit.serviceBindingId !== contextIdentity.serviceBindingId)) {
        throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      const expectedIdentity = explicit ?? contextIdentity
      if (action === 'invoke-bound' && !expectedIdentity) {
        throw Object.assign(new Error('bound business invocation requires its host request identity'), { status: 400 })
      }
      if (expectedIdentity && lastIdentityEvent && (lastIdentityEvent.reason === 'logout' || (lastIdentityEvent.reason === 'switch' && lastIdentityEvent.userId && lastIdentityEvent.userId !== expectedIdentity.subject))) {
        throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
      }
      if (typeof raw.componentId !== 'string' || !raw.componentId) {
        throw Object.assign(new Error('business component is required'), { status: 400 })
      }
      if (raw.componentId === 'account-access-server' && (!raw.input || typeof raw.input !== 'object' || Array.isArray(raw.input) || (raw.input as { action?: unknown }).action !== 'status')) {
        throw Object.assign(new Error('session operations require the dedicated account commands'), { status: 403, code: 'remote-delegation-forbidden' })
      }
      timeoutMs = raw.timeoutMs === undefined
        ? defaultBusinessCallTimeoutMs
        : checkedDelegatedTimeout(raw.timeoutMs, raw.componentId, raw.input)
      delegatedInput = expectedIdentity
        ? { ...raw, action: 'invoke-bound', expectedIdentity, timeoutMs }
        : { ...raw, timeoutMs }
    } else if (action === 'request-identity') {
      if (Object.keys(raw).join(',') !== 'action') {
        throw Object.assign(new Error('invalid account request identity fields'), { status: 400 })
      }
    } else if (action === 'profile-get') {
      if (Object.keys(raw).some(key => key !== 'action' && key !== 'confirmation')) {
        throw Object.assign(new Error('invalid profile command'), { status: 400 })
      }
    }

    try {
      const result = await delegation.callAccount(delegatedInput, timeoutMs !== undefined ? { timeoutMs } : undefined)
      if (action === 'status' && result && typeof result === 'object' && !Array.isArray(result)) {
        return {
          ...(result as Record<string, unknown>),
          delegated: true,
          endpointId: delegation.endpointId,
          identityRevision,
        }
      }
      return result
    } catch (error) {
      const classified = classifyDelegationError(error)
      if (classified.offline) {
        ctx.observe.event('account.request.transport-failed', {
          'request.component': 'remote-delegation',
          'request.action': action,
          'error.cause.codes': 'REMOTE_DELEGATION_OFFLINE',
        }, error)
        throw Object.assign(
          new Error(`desktop delegation tunnel is disconnected: ${classified.message}`),
          { status: 503, code: 'remote-delegation-offline' },
        )
      }
      throw error
    }
  }

  ctx.provide('account-access', { version, health: () => true, call })
}
