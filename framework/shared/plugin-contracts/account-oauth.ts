// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const accountOAuthCallbackPortKey = 'ICODE_ACCOUNT_OAUTH_CALLBACK_PORT'

export function accountOAuthCallbackPort(value: string | undefined, reserved: Record<string, string | number | undefined> = {}): number | undefined {
  if (value === undefined) return undefined
  if (!/^[1-9][0-9]{3,4}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
    throw new Error(`${accountOAuthCallbackPortKey} must be a port from 1024 through 65535`)
  }
  const port = Number(value)
  for (const [name, occupied] of Object.entries(reserved)) {
    if (port === Number(occupied)) throw new Error(`${accountOAuthCallbackPortKey} (${port}) conflicts with ${name}`)
  }
  return port
}
