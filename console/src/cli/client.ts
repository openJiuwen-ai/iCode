// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestJson, HttpResponseError } from '../../../framework/shared/http/http.js'
import type { Session } from '../../../business/foundation/account-access/contracts/session.js'
import type { ControlCliConfig, ControlContext } from './config.js'
import { writeControlConfig } from './config.js'

export class ControlApiClient {
  constructor(private readonly config: ControlCliConfig, readonly contextName: string, readonly context: ControlContext,
    private readonly configPath?: string) {}

  private token() { return process.env.ICODE_TEAMS_CONTROL_TOKEN ?? this.context.accessToken }

  async request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
    const headers = new Headers(init.headers)
    const token = this.token()
    if (token) headers.set('authorization', `Bearer ${token}`)
    if (init.body) headers.set('content-type', 'application/json')
    try { return await requestJson<T>(new URL(path, this.context.server).href, { ...init, headers }) }
    catch (error) {
      if (!(error instanceof HttpResponseError) || error.responseStatus !== 401 || !retry || process.env.ICODE_TEAMS_CONTROL_TOKEN || !this.context.refreshToken) throw error
      const session = await requestJson<Session>(new URL('/api/auth/refresh', this.context.server).href, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: this.context.refreshToken }), signal: init.signal,
      })
      Object.assign(this.context, { accessToken: session.accessToken, refreshToken: session.refreshToken })
      await writeControlConfig(this.config, this.configPath)
      return this.request(path, init, false)
    }
  }
}

export function selectedContext(config: ControlCliConfig, explicit?: string): { name: string; context: ControlContext } {
  const name = explicit ?? process.env.ICODE_TEAMS_CONTROL_CONTEXT ?? config.current
  if (!name || !config.contexts[name]) throw new Error('Control context is not configured; run contexts set and contexts use')
  return { name, context: config.contexts[name] }
}
