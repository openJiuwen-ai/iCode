// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestJson } from '../../../../shared/http/http.js'

export function accountDeviceRequests(url: URL, credential: string) {
  return { async bind(claimToken: string) {
    if (typeof claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(claimToken)) throw new Error('invalid device claim token')
    return requestJson(new URL('/api/node/bind-account', url).href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken }) })
  } }
}
