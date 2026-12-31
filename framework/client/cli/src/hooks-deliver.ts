// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { readBoundInstallation } from '../../application/src/bound-installation.js'
import { CliUsageError, type CliRegistry, type CliResult } from './registry.js'
import type { CliValues } from '../../../shared/cli/cli.js'
import { checkedHookDeliveryRequest, hookDeliveryPath, type HookDeliveryRequest } from '../../../shared/hook-delivery/hook-delivery.js'
import { formatDelegatedOfflineMessage, isDelegatedOfflineError, requestCoreOverSocket, resolveRemoteCoreSocket } from './core-transport.js'

export interface HookDeliveryBinding {
  root?: string
  profile?: string
  defaultCoreUrl: string
}

export interface HookDeliveryOutcome {
  exitCode: 0 | 1 | 2
  value?: unknown
  error?: string
  failure?: 'unavailable' | 'timeout'
}

export async function resolveHookDeliveryUrl(binding: HookDeliveryBinding): Promise<string> {
  const remoteSocket = resolveRemoteCoreSocket()
  if (remoteSocket) return `unix://${remoteSocket}`
  const base = binding.root && binding.profile
    ? `http://127.0.0.1:${(await readBoundInstallation(binding.root, binding.profile)).ports.core}`
    : binding.defaultCoreUrl
  return new URL(hookDeliveryPath, base).href
}

export async function requestHookDelivery(endpoint: string, request: HookDeliveryRequest, deadlineMs: number,
  fetchImpl: typeof fetch = fetch): Promise<HookDeliveryOutcome> {
  if (endpoint.startsWith('unix://')) {
    const socketPath = endpoint.slice('unix://'.length)
    let response
    try {
      response = await requestCoreOverSocket(socketPath, {
        method: 'POST',
        path: hookDeliveryPath,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        timeoutMs: deadlineMs,
      })
    } catch (error) {
      return { exitCode: 2, failure: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unavailable', error: `Hook delivery did not complete: ${error instanceof Error ? error.message : String(error)}` }
    }
    let body: { result?: unknown; error?: string; code?: string }
    try { body = JSON.parse(response.bodyText) as typeof body }
    catch (error) { return { exitCode: 2, failure: 'unavailable', error: `Invalid Core Hook response: ${error instanceof Error ? error.message : String(error)}` } }
    if (response.status >= 200 && response.status < 300) return { exitCode: 0, value: body.result ?? body }
    const rawMessage = typeof body.error === 'string' && body.error ? body.error : `Hook delivery failed (${response.status})`
    const message = isDelegatedOfflineError(body.code, rawMessage) ? formatDelegatedOfflineMessage(rawMessage) : rawMessage
    return { exitCode: response.status === 504 ? 2 : 1, error: message }
  }
  let response: Response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(deadlineMs),
    })
  } catch (error) {
    return { exitCode: 2, failure: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unavailable', error: `Hook delivery did not complete: ${error instanceof Error ? error.message : String(error)}` }
  }
  let body: {result?:unknown;error?:string;code?:string}
  try { body = await response.json() as typeof body }
  catch (error) { return {exitCode:2,failure:'unavailable',error:`Invalid Core Hook response: ${error instanceof Error ? error.message : String(error)}`} }
  if (response.ok) return { exitCode: 0, value: body.result ?? body }
  const rawMessage = typeof body.error === 'string' && body.error ? body.error : `Hook delivery failed (${response.status})`
  const message = isDelegatedOfflineError(body.code, rawMessage) ? formatDelegatedOfflineMessage(rawMessage) : rawMessage
  return { exitCode: response.status === 504 ? 2 : 1, error: message }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}

export const hookPayloadFileEnv = 'CHRYS_HOOK_PAYLOAD_FILE'
export const hookResultFileEnv = 'CHRYS_HOOK_RESULT'

export async function readHookPayload(source: string | number | boolean | undefined): Promise<unknown> {
  if (source === undefined) return undefined
  const text = source === '-' ? await readStdin() : await readFile(String(source), 'utf8')
  try { return JSON.parse(text) } catch (error) {
    throw new CliUsageError(`--payload-file must contain valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function registerHooksDeliver(registry: CliRegistry, binding: HookDeliveryBinding): void {
  registry.register({ definition: {
    path: ['hooks', 'deliver'], description: 'Deliver one Hook event to the local Core Hook transport',
    options: [
      { name: 'registration', type: 'string', required: true, description: 'Stable Hook registration id' },
      { name: 'event', type: 'string', required: true, description: 'Hook event name' },
      { name: 'auth', type: 'string', description: 'Opaque authentication material (defaults to ICODE_HOOK_AUTH)' },
      { name: 'payload-file', type: 'string', description: `JSON payload file, or - to read stdin (defaults to ${hookPayloadFileEnv})` },
      { name: 'deadline-ms', type: 'integer', description: 'Delivery deadline in milliseconds (default 30000)' },
    ],
  }, async execute(values: CliValues): Promise<CliResult> {
    const auth = typeof values.auth === 'string' && values.auth ? values.auth : process.env.ICODE_HOOK_AUTH
    const deadlineMs = values['deadline-ms'] === undefined ? 30_000 : Number(values['deadline-ms'])
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new CliUsageError('--deadline-ms must be a positive integer')
    const payload = await readHookPayload(typeof values['payload-file'] === 'string' ? values['payload-file'] : process.env[hookPayloadFileEnv])
    const request = checkedHookDeliveryRequest({ registrationId: values.registration, event: values.event, deadlineMs,
      ...(payload === undefined ? {} : { payload }), ...(auth === undefined || auth === '' ? {} : { auth }) })
    const outcome = await requestHookDelivery(await resolveHookDeliveryUrl(binding), request, deadlineMs+5000)
    if (outcome.exitCode === 0) return { exitCode: 0, value: outcome.value }
    if (outcome.exitCode === 2) throw new CliUsageError(outcome.error)
    throw new Error(outcome.error)
  } })
}
