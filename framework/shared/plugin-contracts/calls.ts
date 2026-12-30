// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CliSessionContext {
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
}

export interface ClientRequestIdentity { contractVersion: 1; subject: string; serviceBindingId: string }
export interface ClientPluginRequestContext { readonly expectedIdentity?: ClientRequestIdentity; readonly browserLocation?: 'remote'; readonly hostOperation?: 'content-credential' | 'market-credential' | 'remote-content-plan' | 'bundle-upload'; readonly cliSessionContext?: CliSessionContext }
export const clientBrowserLocationHeader = 'x-icode-browser-location'
export const clientRequestIdentityHeader = 'x-icode-expected-identity'
export function checkedCliSessionContext(value: unknown): CliSessionContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid cli session context')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'env' && key !== 'cwd')) throw new Error('invalid cli session context fields')
  let env: Record<string, string> | undefined
  if (record.env !== undefined) {
    if (!record.env || typeof record.env !== 'object' || Array.isArray(record.env)) throw new Error('invalid cli session env')
    const entries = Object.entries(record.env as Record<string, unknown>)
    if (entries.length > 32) throw new Error('too many cli session env entries')
    env = {}
    for (const [key, raw] of entries) {
      if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key) || typeof raw !== 'string') throw new Error('invalid cli session env entry')
      const trimmed = raw.trim()
      if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed) || trimmed.includes('\0')) throw new Error('invalid cli session env value')
      env[key] = trimmed
    }
  }
  let cwd: string | undefined
  if (record.cwd !== undefined) {
    if (typeof record.cwd !== 'string' || !record.cwd.trim() || record.cwd.length > 4096 || record.cwd.includes('\0')) throw new Error('invalid cli session cwd')
    cwd = record.cwd
  }
  return { ...(env && Object.keys(env).length > 0 ? { env } : {}), ...(cwd ? { cwd } : {}) }
}
export function checkedClientRequestIdentity(value: unknown): ClientRequestIdentity {
  const v = value as ClientRequestIdentity | undefined
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'contractVersion,serviceBindingId,subject'
    || v.contractVersion !== 1 || typeof v.subject !== 'string' || !v.subject || v.subject.length > 128 || v.subject.includes('\0')
    || typeof v.serviceBindingId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(v.serviceBindingId)) throw new Error('invalid client request identity')
  return { contractVersion: 1, subject: v.subject, serviceBindingId: v.serviceBindingId }
}

export type CallBusinessPlugin = (componentId: string, input: unknown) => Promise<unknown>
export type CallClientPlugin = (pluginId: string, input: unknown) => Promise<unknown>

export type PluginCall<Command, Result = unknown> = (input: Command) => Promise<Result>

export const businessCallLimit = 4 * 1024 * 1024

export const bundleUploadLimit = 4 * 1024 * 1024 * 1024

export const bundleUploadChunkLimit = 64 * 1024 * 1024


export const businessResponseLimit = 256 * 1024 * 1024

export const bindPluginCall = <Command>(call: CallClientPlugin | CallBusinessPlugin, componentId: string): PluginCall<Command> =>
  input => call(componentId, input)

export const BUSINESS_CALL_TIMEOUT_CODE = 'business-call-timeout' as const
export const BUSINESS_TRANSPORT_UNREACHABLE_CODE = 'business-transport-unreachable' as const
const OFFLINE_TRANSPORT_CODES = new Set<string>([
  BUSINESS_CALL_TIMEOUT_CODE,
  BUSINESS_TRANSPORT_UNREACHABLE_CODE,
  'remote-delegation-offline',
])

export type BusinessFailureKind = 'offline' | 'auth' | 'forbidden' | 'not-found' | 'server' | 'other'

export interface ClassifiedBusinessFailure {
  readonly kind: BusinessFailureKind
  readonly message: string
  readonly status?: number
  readonly code?: string
}

const BUSINESS_HTTP_STATUS_RE = /\bbusiness request failed \((\d{3})\)/
const TRANSPORT_OFFLINE_MESSAGE_RE = /\bbusiness call exceeded its \d+ms budget\b|\bfetch failed\b|\bFailed to fetch\b|\bNetworkError\b|\bLoad failed\b|\bThe operation was aborted due to timeout\b|\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)\b/i

function extractFailureFields(input: unknown): { message: string; status?: number; code?: string } {
  if (typeof input === 'string') return { message: input }
  if (input && typeof input === 'object') {
    const record = input as { message?: unknown; error?: unknown; status?: unknown; errorStatus?: unknown; code?: unknown; errorCode?: unknown }
    const message = typeof record.message === 'string'
      ? record.message
      : typeof record.error === 'string'
        ? record.error
        : input instanceof Error
          ? input.message
          : String(input)
    const rawStatus = typeof record.errorStatus === 'number' ? record.errorStatus : record.status
    const status = typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined
    const rawCode = typeof record.errorCode === 'string' && record.errorCode ? record.errorCode : record.code
    const code = typeof rawCode === 'string' && rawCode ? rawCode : undefined
    return { message, ...(status !== undefined ? { status } : {}), ...(code !== undefined ? { code } : {}) }
  }
  return { message: String(input ?? '') }
}

export function classifyBusinessFailure(input: unknown): ClassifiedBusinessFailure {
  const { message, status, code } = extractFailureFields(input)
  const embeddedMatch = BUSINESS_HTTP_STATUS_RE.exec(message)
  const embeddedStatus = embeddedMatch ? Number(embeddedMatch[1]) : undefined
  const explicitServerStatus = embeddedStatus !== undefined && embeddedStatus >= 400 && embeddedStatus < 600
    ? embeddedStatus
    : status !== undefined && (status === 401 || status === 403 || status === 404 || status >= 500)
      ? status
      : undefined
  if (explicitServerStatus !== undefined) {
    const kind: BusinessFailureKind = explicitServerStatus === 401 ? 'auth'
      : explicitServerStatus === 403 ? 'forbidden'
        : explicitServerStatus === 404 ? 'not-found'
          : explicitServerStatus >= 500 ? 'server'
            : 'other'
    return { kind, message, status: explicitServerStatus, ...(code ? { code } : {}) }
  }
  if (code && OFFLINE_TRANSPORT_CODES.has(code)) {
    return { kind: 'offline', message, ...(status !== undefined ? { status } : {}), code }
  }
  if (TRANSPORT_OFFLINE_MESSAGE_RE.test(message)) {
    return { kind: 'offline', message, ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) }
  }
  return { kind: 'other', message, ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) }
}

export function isBusinessOfflineError(input: unknown): boolean {
  return classifyBusinessFailure(input).kind === 'offline'
}

export function formatBusinessFailureSummary(
  input: unknown,
  options?: { offlineLabel?: string },
): { summary: string; detail: string; kind: BusinessFailureKind; status?: number } {
  const classified = classifyBusinessFailure(input)
  const detail = classified.message.trim() || '未知错误'
  if (classified.kind === 'offline') {
    return { summary: options?.offlineLabel ?? '云端服务暂不可达', detail, kind: classified.kind }
  }
  if (classified.kind === 'auth') {
    return { summary: '登录状态已失效，请重新登录', detail, kind: classified.kind, status: classified.status }
  }
  if (classified.kind === 'forbidden') {
    return { summary: '当前账号无权访问', detail, kind: classified.kind, status: classified.status }
  }
  if (classified.kind === 'server') {
    return { summary: classified.status ? `云端服务异常 (${classified.status})` : '云端服务异常', detail, kind: classified.kind, status: classified.status }
  }
  return { summary: detail, detail, kind: classified.kind, ...(classified.status !== undefined ? { status: classified.status } : {}) }
}
