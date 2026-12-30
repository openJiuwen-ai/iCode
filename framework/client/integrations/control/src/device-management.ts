// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { accountDeviceRequests } from './account-device-requests.js'
import { applicationDeviceRequests } from './device-requests.js'
import type { ClientDeviceManagement } from '../../../../shared/plugin-contracts/client-service.js'
import { requestJson } from '../../../../shared/http/http.js'

export function deviceManagement(nodeId: string, origin: string, credential: string): ClientDeviceManagement {
  const url = new URL(origin)
  if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 128 || !credential
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('invalid device management configuration')
  return Object.freeze({ nodeId, ...accountDeviceRequests(url, credential), ...applicationDeviceRequests(url, credential) })
}

export function pendingDeviceManagement(nodeId: string, daemonOrigin: string, localCredential: string): ClientDeviceManagement {
  if (typeof nodeId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(nodeId)
    || !localCredential) throw new Error('invalid pending device configuration')
  const url = new URL(daemonOrigin)
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('invalid Daemon origin')
  return Object.freeze({ nodeId, pending: true as const, async bind(claimToken: string) {
    if (typeof claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(claimToken)) throw new Error('invalid device claim token')
    return requestJson(new URL('/api/device/register', url).href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${localCredential}`, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken }) })
  } })
}
