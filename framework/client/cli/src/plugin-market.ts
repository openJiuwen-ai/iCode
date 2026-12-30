// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context, propagation } from '@opentelemetry/api'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { loadInstallation, parseClientEnvironment } from '../../installation/src/management/installation.js'
import { join } from 'node:path'
import { pluginCliBindingHeader } from '../../../shared/plugin-contracts/cli-contribution.js'
import { checkedPluginCliBinding } from '../../../shared/plugin-validation/cli-scope.js'
import { formatDelegatedOfflineMessage, isDelegatedOfflineError, requestCoreOverSocket, resolveRemoteCoreSocket } from './core-transport.js'

export class CoreHttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message) }
}

export type MarketRequest = (path: string, input?: unknown, binary?: Buffer) => Promise<unknown>

export function createMarketRequest(root: string | undefined, profile: string | undefined, defaultCoreUrl: string) {
  let cachedBinding: Promise<{ coreUrl: string; socketPath?: string; credential: string }> | undefined
  const resolveBinding = () => cachedBinding ??= (async () => {
    const socketPath = resolveRemoteCoreSocket()
    const installation = !socketPath && root && profile ? await loadInstallation(root, profile) : undefined
    const env = !socketPath && root && profile ? parseClientEnvironment(await readFile(join(root, 'state/client.env'), 'utf8')) : undefined
    const credential = env?.ICODE_LOCAL_CREDENTIAL ?? process.env.ICODE_LOCAL_CREDENTIAL ?? process.env.ICODE_REMOTE_CORE_TOKEN
    if (!credential) throw new Error('local Core credential is required')
    return {
      coreUrl: installation ? `http://127.0.0.1:${installation.ports.core}` : defaultCoreUrl,
      ...(socketPath ? { socketPath } : {}),
      credential,
    }
  })()
  return async (path: string, input?: unknown, binary?: Buffer) => {
    const { coreUrl, socketPath, credential } = await resolveBinding()
    const headers: Record<string, string> = { authorization: `Bearer ${credential}`, ...(binary ? { 'content-type': 'application/octet-stream' } : input === undefined ? {} : { 'content-type': 'application/json' }) }
    if (process.env.ICODE_PLUGIN_CLI_BINDING) headers[pluginCliBindingHeader] = Buffer.from(JSON.stringify(checkedPluginCliBinding(process.env.ICODE_PLUGIN_CLI_BINDING))).toString('base64url')
    propagation.inject(context.active(), headers)
    const method = input === undefined && !binary ? 'GET' : 'POST'
    let ok: boolean
    let httpStatus: number
    let result: { error?: string; status?: unknown; code?: unknown }
    if (socketPath) {
      const response = await requestCoreOverSocket(socketPath, {
        method,
        path,
        headers,
        body: binary ?? (input === undefined ? undefined : JSON.stringify(input)),
        timeoutMs: 180_000,
      })
      httpStatus = response.status
      ok = httpStatus >= 200 && httpStatus < 300
      result = JSON.parse(response.bodyText) as typeof result
    } else {
      const target = new URL(path, coreUrl)
      const response = await fetch(target, { method,
        headers,
        body: binary ? Uint8Array.from(binary) : input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(180_000) })
      httpStatus = response.status
      ok = response.ok
      result = await response.json() as typeof result
    }
    if (!ok) {
      const status = typeof result.status === 'number' && Number.isSafeInteger(result.status) && result.status >= 400 && result.status < 600
        ? result.status
        : httpStatus
      const code = typeof result.code === 'string' && result.code ? result.code : undefined
      const rawMessage = result.error ?? `Core plugin market request failed (${httpStatus})`
      const message = isDelegatedOfflineError(code, rawMessage) ? formatDelegatedOfflineMessage(rawMessage) : rawMessage
      throw new CoreHttpError(status, message, code)
    }
    return result
  }
}

export async function writePluginAuthFile(marketRequest: MarketRequest, output: string) {
    const identity = await marketRequest('/api/plugin-market/credential') as { registry: string; accessToken: string }
    const source = new URL(identity.registry)
    if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.search || source.hash
      || source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)
      || !/^[A-Za-z0-9_-]{43}$/.test(identity.accessToken)) throw new Error('invalid business npm registry credentials')
    const authKey = `${source.href.replace(/^https?:/, '').replace(/\/?$/, '/')}:_authToken`
    await writeFile(output, `${authKey}=${identity.accessToken}\n`, { mode: 0o600, flag: 'wx' })
    return { path: output, registry: source.href, reminder: 'Remove this credential file immediately after npm publish.' }
}

export async function publishPluginTarball(marketRequest: MarketRequest, registry: unknown, path: string) {
    const market = await marketRequest('/api/plugin-market') as { registry?: string }
    if (market.registry !== registry) throw new Error('requested registry differs from the verified market registry')
    const file = await stat(path)
    if (!file.isFile() || file.size < 1 || file.size > 200 * 1024 * 1024) throw new Error(`npm pack tarball size ${file.size} bytes exceeds allowed upload 209715200 bytes`)
    return marketRequest('/api/plugin-market/publish', undefined, await readFile(path))
}
