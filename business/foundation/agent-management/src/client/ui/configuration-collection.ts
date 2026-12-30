// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import { pathTooltip } from '@icode-teams/plugin-sdk/ui/agent'
import type { CollectionPlan } from '../configuration-library.js'

export function mountConfigurationCollection(host: HTMLElement, options: {
  signal: AbortSignal
  native?: boolean
  plan(): Promise<CollectionPlan | undefined>
  unavailable(): string | undefined
  busy(): boolean
  collect(plan: CollectionPlan): void
}) {
  const doc = host.ownerDocument, lifetime = new AbortController()
  const stop = () => lifetime.abort()
  options.signal.addEventListener('abort', stop, { once: true })
  const wrapper = doc.createElement('span'), action = doc.createElement('button'), retry = doc.createElement('button')
  wrapper.tabIndex = 0
  action.type = retry.type = 'button'
  action.className = retry.className = ui.button
  action.dataset[options.native ? 'nativeCollect' : 'collect'] = ''
  retry.dataset.collectionRetry = ''
  retry.textContent = '重试'
  wrapper.append(action); host.replaceChildren(wrapper, retry)
  let plan: CollectionPlan | undefined, failure = '', loading = false, epoch = 0, reason = ''
  const paint = () => {
    if (lifetime.signal.aborted) return
    reason = loading ? '' : failure || plan?.refusal || options.unavailable() || ''
    action.textContent = plan?.resource ? '更新到我的资源' : '添加到我的资源'
    action.dataset.fixed = String(loading || !!reason || !plan)
    action.disabled = options.busy() || loading || !!reason || !plan
    wrapper.setAttribute('aria-label', action.textContent)
    wrapper.setAttribute('aria-description', reason)
    wrapper.dataset.details = reason
    wrapper.tabIndex = reason ? 0 : -1
    retry.hidden = !failure
    retry.disabled = options.busy() || loading
  }
  pathTooltip(wrapper, () => reason, lifetime.signal)
  const refresh = async () => {
    const request = ++epoch
    plan = undefined; failure = ''; loading = true; paint()
    try {
      const result = await options.plan()
      if (lifetime.signal.aborted || request !== epoch) return
      if (!result) throw new Error('当前资源服务不支持添加判定，请升级后重试')
      plan = result
      return plan
    } catch (error) {
      if (lifetime.signal.aborted || request !== epoch) return
      failure = `资源状态读取失败：${failureMessage(error)}`
    } finally {
      if (!lifetime.signal.aborted && request === epoch) { loading = false; paint() }
    }
  }
  action.addEventListener('click', () => { paint(); if (!action.disabled && plan) options.collect(plan) }, { signal: lifetime.signal })
  retry.addEventListener('click', () => void refresh(), { signal: lifetime.signal })
  return {
    ready: refresh(),
    get plan() { return lifetime.signal.aborted ? undefined : plan },
    update: paint,
    refresh,
    dispose() { stop(); options.signal.removeEventListener('abort', stop); host.replaceChildren() },
  }
}
