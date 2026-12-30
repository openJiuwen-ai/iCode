// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CodexAppServer, isRecord } from './app-server.js'

export async function verifyCodexAppServer(command: string, configRoot: string, deadlineMs?:number, environment?: NodeJS.ProcessEnv) {
  const connection = new CodexAppServer(command, configRoot, undefined, undefined, {deadlineMs,environment})
  try {
    await connection.start()
    const response = await connection.request('account/read', { refreshToken: false }, 10_000)
    if (!isRecord(response) || typeof response.requiresOpenaiAuth !== 'boolean') throw new Error('Codex returned an invalid account status')
    return { authenticated: !response.requiresOpenaiAuth || isRecord(response.account) }
  }
  finally { await connection.close() }
}
