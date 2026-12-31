// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface BrowserOperation {
  event(name: string, attributes: Record<string, string | number | boolean>, error?: unknown): void
}

export interface BrowserRequestInit extends RequestInit {
  quietWhenOk?: boolean
}

export interface BrowserObservation {
  observeBrowserOperation<T>(name: string, attributes: Record<string, string | number | boolean>, body: (operation: BrowserOperation) => Promise<T>): Promise<T>
  tracedFetch(name: string, input: RequestInfo | URL, init?: BrowserRequestInit): Promise<Response>
  tracedJson<T = unknown>(name: string, input: RequestInfo | URL, init?: BrowserRequestInit): Promise<{ response: Response; value: T }>
}

const diagnosticTraceId: unique symbol = Symbol.for('icode-teams.diagnostic-trace-id')
const pluginFailureRecorder: unique symbol = Symbol.for('icode-teams.plugin-failure-recorder')
type FailureRecorder = (error: unknown) => string | undefined
type ObservedDocument = Document & { [pluginFailureRecorder]?: FailureRecorder }

export function installPluginFailureRecorder(target: Document, record: FailureRecorder): void {
  Object.defineProperty(target, pluginFailureRecorder, { value: record, configurable: true })
}

function validTraceId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && id !== '0'.repeat(32)
}

export function attachDiagnosticTraceId(error: unknown, traceId: string): void {
  if (!validTraceId(traceId) || !error || typeof error !== 'object' || !Object.isExtensible(error)) return
  if (Object.getOwnPropertyDescriptor(error, diagnosticTraceId)?.configurable === false) return
  Object.defineProperty(error, diagnosticTraceId, { value: traceId, configurable: true })
}

export function diagnosticTraceIdOf(error: unknown): string | undefined {
  for (let depth = 0; depth < 8 && error && typeof error === 'object'; depth++) {
    const id = Object.getOwnPropertyDescriptor(error, diagnosticTraceId)?.value
    if (validTraceId(id)) return id
    error = Object.getOwnPropertyDescriptor(error, 'cause')?.value
  }
  return undefined
}

export function withDiagnosticId<T>(error: T, source: unknown): T {
  const id = diagnosticTraceIdOf(source)
  if (id) attachDiagnosticTraceId(error, id)
  return error
}

export function failureMessage(error: unknown, localizedText?: string): string {
  const message = localizedText ?? (error instanceof Error ? error.message : String(error))
  if (/（诊断 ID：[a-f0-9]{32}）$/.test(message)) return message
  const id = diagnosticIdForFailure(error)
  return id ? `${message}（诊断 ID：${id}）` : message
}

export function diagnosticIdForFailure(error: unknown): string | undefined {
  const id = diagnosticTraceIdOf(error) ?? (typeof document === 'undefined' ? undefined
    : (document as ObservedDocument)[pluginFailureRecorder]?.(error))
  return validTraceId(id) ? id : undefined
}

export interface PresignedTransferTarget {
  readonly url: string
  readonly method: string
}

export function presignedFetch(target: PresignedTransferTarget, init?: Omit<RequestInit, 'method'>): Promise<Response> {
  const parsed = new URL(target.url)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported presigned transfer protocol: ${parsed.protocol}`)
  }
  return globalThis.fetch(target.url, { ...init, method: target.method })
}
