// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { HttpError } from '@icode-teams/plugin-sdk/host'

export async function authenticateManagementAccount(businessUrl: string | undefined, accessToken: string): Promise<{ userId: string }> {
  if (!businessUrl) throw new HttpError(503, 'business identity is unavailable')
  const response = await fetch(new URL('/business/account-access-server/call', businessUrl), {
    method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ input: { action: 'status' } }), signal: AbortSignal.timeout(5_000), redirect: 'error',
  })
  if (response.status === 401) throw new HttpError(401, 'business session is invalid')
  if (!response.ok) throw new HttpError(503, `business identity verification failed (${response.status})`)
  const user = await response.json() as { userId?: unknown }
  if (typeof user.userId !== 'string' || !/^[a-f0-9-]{36}$/.test(user.userId)) throw new HttpError(503, 'business identity response is invalid')
  return { userId: user.userId }
}
