// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { HttpResponseError, requestJson } from '../../../framework/shared/http/http.js'
import { checkedTestUsersConfig } from './contract.js'

export async function prepareLocalTestUsers(configFile: string, businessUrl: string): Promise<void> {
  const config = checkedTestUsersConfig(JSON.parse(await readFile(configFile, 'utf8')))
  if (config.businessUrl !== businessUrl) throw new Error('Test-user configuration does not match the development Service')
  const call = (input: unknown) => requestJson<{ accessToken: string; refreshToken: string }>(`${businessUrl}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }), signal: AbortSignal.timeout(15_000) })
  for (const { username, password } of config.users) {
    let session
    try { session = await call({ action: 'register', username, password }) }
    catch (cause) {
      if (!(cause instanceof HttpResponseError) || cause.responseStatus !== 409) throw cause
      session = await call({ action: 'login', username, password })
    }
    if (typeof session.refreshToken !== 'string' || !session.refreshToken) throw new Error('Invalid test-user registration session')
    await call({ action: 'logout', refreshToken: session.refreshToken })
  }
}
