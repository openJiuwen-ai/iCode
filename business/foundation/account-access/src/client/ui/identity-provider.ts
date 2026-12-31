// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { UiExtensionsDeclaration, UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState, accountSessionRefreshRequested, checkedAccountRequestIdentity, type AccountIdentitySnapshot, type AccountRequestIdentity } from '../../contract.js'

export const uiExtensions: UiExtensionsDeclaration = { provides: [accountIdentityState], consumes: [] }

class CoreStartingError extends Error {
  constructor(message: string) { super(message) }
}

const FOREGROUND_REFRESH_THROTTLE_MS = 60_000

export function installAccountIdentity(config: UiPluginConfig) {
  let current: AccountIdentitySnapshot | undefined, pending: Promise<AccountIdentitySnapshot> | undefined
  let observation: AbortController | undefined
  let healthy = false, revision = 0, requestedRevision = 0
  let lastRefreshAt = 0
  const owner = config.provide(accountIdentityState, async (action, signal) => {
    if (action.type !== 'refresh') throw new Error('Unknown account identity action')
    signal.throwIfAborted()
    const value = await refresh()
    signal.throwIfAborted()
    return value
  })
  const call = async (action: 'status' | 'request-identity', signal: AbortSignal) => {
    const timeout = AbortSignal.timeout(10_000)
    let response: Response
    let value: { result?: unknown; error?: string; code?: string }
    try {
      const reply = await config.observation.tracedJson<{ result?: unknown; error?: string; code?: string }>('account-access.identity', '/api/bundles/account-access/call', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }), signal: AbortSignal.any([signal, config.signal, timeout]),
      })
      response = reply.response
      value = reply.value
    } catch (cause) {
      if (timeout.aborted && !signal.aborted && !config.signal.aborted) {
        throw new Error('读取账号身份超时，请检查网络后重试', { cause })
      }
      throw cause
    }
    signal.throwIfAborted(); config.signal.throwIfAborted()
    if (!response.ok) {
      if (response.status === 503 && value.code === 'core-starting') throw withDiagnosticId(new CoreStartingError(value.error ?? 'Core is starting and initializing plugins'), response)
      throw withDiagnosticId(new Error(value.error ?? `账号身份读取失败 (${response.status})`), response)
    }
    return value.result
  }
  const refresh = (): Promise<AccountIdentitySnapshot> => {
    if (pending) return pending
    lastRefreshAt = Date.now()
    const task = (async () => {
      let activationDeadline: number | undefined
      const waitForActivationRefresh = async (signal: AbortSignal) => {
        healthy = false
        owner.pending()
        activationDeadline ??= Date.now() + 60_000
        const timeout = AbortSignal.timeout(Math.max(0, activationDeadline - Date.now()))
        const resume = AbortSignal.any([signal, config.signal, timeout])
        if (!resume.aborted) await new Promise<void>(resolve => resume.addEventListener('abort', () => resolve(), { once: true }))
        config.signal.throwIfAborted()
        if (timeout.aborted) throw new Error('设备激活超时，请检查客户端恢复状态')
      }
      try {
        for (;;) {
          const observedRevision = requestedRevision
          const request = new AbortController(); observation = request
          try {
            const status = await call('status', request.signal) as { account?: { userId?: string } | null; deviceBindingPending?: true; deviceActivationPending?: true }
            if (observedRevision !== requestedRevision) continue
            if (!status || !Object.hasOwn(status, 'account') || status.account !== null && (!status.account || typeof status.account.userId !== 'string' || !status.account.userId)) throw new Error('账号状态缺少真实主体')
            if (status.deviceBindingPending !== undefined && (status.deviceBindingPending !== true || !status.account)) throw new Error('设备绑定状态无效')
            if (status.deviceActivationPending !== undefined && (status.deviceActivationPending !== true || !status.account)) throw new Error('设备激活状态无效')
            if (status.deviceBindingPending) {
              healthy = false
              owner.pending()
              const wait = AbortSignal.any([request.signal, config.signal, AbortSignal.timeout(250)])
              if (!wait.aborted) await new Promise<void>(resolve => wait.addEventListener('abort', () => resolve(), { once: true }))
              config.signal.throwIfAborted()
              continue
            }
            if (status.deviceActivationPending) {
              await waitForActivationRefresh(request.signal)
              continue
            }
            const identity: AccountRequestIdentity | null = status.account === null ? null : checkedAccountRequestIdentity(await call('request-identity', request.signal))
            if (observedRevision !== requestedRevision) continue
            if (identity && identity.subject !== status.account?.userId) throw new Error('读取期间账号身份已变化，请重新读取')
            const changed = !current || JSON.stringify(current.identity) !== JSON.stringify(identity)
            const previous = current
            if (changed) current = { identity, identityRevision: `${Date.now()}:${++revision}` }
            if (changed || !healthy) { owner.publish(current!); healthy = true }
            if (previous && changed && typeof window !== 'undefined') window.dispatchEvent(new Event('teams-account-state-changed'))
            return current!
          } catch (cause) {
            config.signal.throwIfAborted()
            if (observedRevision !== requestedRevision && request.signal.aborted) continue
            if (activationDeadline !== undefined && cause instanceof CoreStartingError) {
              await waitForActivationRefresh(request.signal)
              continue
            }
            throw cause
          } finally { if (observation === request) observation = undefined }
        }
      } catch (cause) {
        if (!config.signal.aborted) {
          healthy = false
          if (cause instanceof CoreStartingError) owner.pending()
          else owner.fail(cause)
        }
        throw cause
      }
    })()
    pending = task
    task.then(() => { if (pending === task) pending = undefined }, () => { if (pending === task) pending = undefined })
    return task
  }
  const observe = () => {
    void refresh().catch(cause => {
      if (!config.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError') && !(cause instanceof CoreStartingError)) owner.fail(cause)
    })
  }
  const observeForeground = () => {
    if (Date.now() - lastRefreshAt < FOREGROUND_REFRESH_THROTTLE_MS) return
    observe()
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') observeForeground()
  }
  const changed = () => { requestedRevision++; observation?.abort(new DOMException('Account identity observation replaced', 'AbortError')); observe() }
  config.onRefresh(changed)
  if (typeof window !== 'undefined') {
    window.addEventListener(accountSessionRefreshRequested, changed, { signal: config.signal })
    window.addEventListener('focus', observeForeground, { signal: config.signal })
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange, { signal: config.signal })
  }
  observe()
}
