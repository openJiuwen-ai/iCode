// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestJson } from '../../../../shared/http/http.js'

export function applicationDeviceRequests(url: URL, credential: string) {
  return { async pluginUsage() {
    return requestJson(new URL('/api/node/plugin-usage', url).href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { authorization: `Bearer ${credential}` } })
  }, async pluginMarket() {
    return requestJson(new URL('/api/node/plugin-market', url).href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${credential}` } })
  }, async pluginSubscription(name: string, subscribed: boolean) {
    return requestJson(new URL(`/api/node/plugin-market/${subscribed ? 'subscribe' : 'unsubscribe'}`, url).href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
  }, async pluginPublications() {
    return requestJson(new URL('/api/node/plugin-market/publications', url).href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${credential}` } })
  }, async pluginPublisherGroups() {
    return requestJson(new URL('/api/node/plugin-market/publisher-groups', url).href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${credential}` } })
  }, async registerPlugin(token: string, input: unknown) {
    return requestJson(new URL('/api/plugin-market/register', url).href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input) })
  }, async withdrawPlugin(token: string, name: string) {
    return requestJson(new URL('/api/plugin-market/withdraw', url).href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
  } }
}
