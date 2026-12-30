// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../contracts/evidence.js'

export function checkedTelemetryRecord(value: unknown, nodeId?: string): TelemetryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid telemetry record')
  const record = value as Record<string, unknown>
  const text = (name: string, max: number) => {
    const field = record[name]
    if (typeof field !== 'string' || !field || field.length > max) throw new Error(`invalid telemetry ${name}`)
    return field
  }
  const checked: TelemetryRecord = {
    traceId: text('traceId', 64), spanId: text('spanId', 64), name: safeText(text('name', 128), 128),
    startedAt: text('startedAt', 64), endedAt: text('endedAt', 64),
    status: record.status === 'ok' || record.status === 'error' ? record.status : (() => { throw new Error('invalid telemetry status') })(),
    nodeId: text('nodeId', 128), componentId: text('componentId', 128), version: text('version', 128),
  }
  if (record.kind !== undefined) checked.kind = ['span', 'event', 'snapshot'].includes(String(record.kind)) ? record.kind as TelemetryRecord['kind'] : (() => { throw new Error('invalid telemetry kind') })()
  for (const field of ['operationId', 'transactionId', 'rolloutId'] as const) if (record[field] !== undefined) checked[field] = text(field, 128)
  if (nodeId && checked.nodeId !== nodeId) throw new Error('telemetry node does not match owner')
  if (!Number.isFinite(Date.parse(checked.startedAt)) || !Number.isFinite(Date.parse(checked.endedAt))) throw new Error('invalid telemetry timestamp')
  if (record.parentSpanId !== undefined) checked.parentSpanId = text('parentSpanId', 64)
  if (record.attributes !== undefined) {
    if (!record.attributes || typeof record.attributes !== 'object' || Array.isArray(record.attributes) || Object.keys(record.attributes).length > 50) throw new Error('invalid telemetry attributes')
    checked.attributes = {}
    for (const [key, item] of Object.entries(record.attributes)) {
      if (!key || key.length > 128 || !['string', 'number', 'boolean'].includes(typeof item) || typeof item === 'string' && item.length > 1_024 || typeof item === 'number' && !Number.isFinite(item)) throw new Error('invalid telemetry attribute')
      if (sensitiveAttribute(key)) continue
      checked.attributes[key] = typeof item === 'string' ? safeText(item, 1_024) : item as number | boolean
    }
  }
  if (record.error !== undefined) {
    if (!record.error || typeof record.error !== 'object' || Array.isArray(record.error)) throw new Error('invalid telemetry error')
    const error = record.error as Record<string, unknown>
    if (typeof error.type !== 'string' || !error.type || error.type.length > 256 || typeof error.message !== 'string' || !error.message || error.message.length > 4_096 || error.stack !== undefined && (typeof error.stack !== 'string' || error.stack.length > 8_192)) throw new Error('invalid telemetry error')
    checked.error = {
      type: safeText(error.type, 256), message: safeText(error.message, 4_096),
      ...(error.stack ? { stack: safeText(error.stack as string) } : {}),
    }
  }
  if (record.events !== undefined) {
    if (!Array.isArray(record.events) || record.events.length > 20) throw new Error('invalid telemetry events')
    checked.events = record.events.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid telemetry event')
      const event = value as Record<string, unknown>
      if (typeof event.name !== 'string' || !event.name || event.name.length > 128 || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) throw new Error('invalid telemetry event')
      const attributes = event.attributes === undefined ? undefined : checkedTelemetryRecord({ ...checked, attributes: event.attributes }).attributes
      return { name: safeText(event.name, 128), at: event.at, ...(attributes ? { attributes } : {}) }
    })
  }
  if (record.breadcrumbs !== undefined) {
    if (!Array.isArray(record.breadcrumbs) || record.breadcrumbs.length > 20 || record.breadcrumbs.some(value => typeof value !== 'string' || value.length > 512)) throw new Error('invalid telemetry breadcrumbs')
    checked.breadcrumbs = (record.breadcrumbs as string[]).map(value => safeText(value, 512))
  }
  return checked
}

export const SENSITIVE_KEY_PATTERN = /authorization|cookie|password|passwd|secret|token|prompt|credentials?$|(?:^|[._-])signature$|(?:api|private|access)[_-]?key|(?:^|\.)gen_ai\.(?:(?:input|output)\.messages|completion|system_instructions|tool\.call\.(?:arguments|result))(?:\.|$)|(?:^|[._-])(?:session|chat|model)[._-]?(?:text|content|messages|transcript)$/i

export function sensitiveAttribute(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || redactSensitiveText(key) !== key
}

export function redactSensitiveText(value: string): string {
  if (!/[\s:=]|eyJ|gh[pousr]_|github_pat_|sk-|AKIA/.test(value)) return value
  let out = value
  if (out.includes('\\"')) {
    for (const field of out.matchAll(/\\"([^"\\\r\n]{1,128})\\+"\s*:/g)) {
      if (!SENSITIVE_KEY_PATTERN.test(field[1])) continue
      out = out.slice(0, field.index) + '[REDACTED]'
      break
    }
  }
  out = out
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 [REDACTED]')
    .replace(/((?:authorization|cookie|prompt|(?:session|chat|model)[._-]?(?:text|content|messages|transcript)|gen_ai\.(?:(?:input|output)\.messages|completion|system_instructions|tool\.call\.(?:arguments|result)))["']?\s*[=:]\s*)(?:"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\r\n]+)[^\r\n]*/gi, '$1[REDACTED]')
    .replace(/((?:password|passwd|secret|token|credentials?|signature|(?:api|private|access)[_-]?key(?:id)?)["']?\s*[=:]\s*)(?:"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s,;&]+)/gi, '$1[REDACTED]')
  if (out.includes('://')) {
    out = out
      .replace(/\b((?:postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?):\/\/)[^\s"']+/gi, '$1[REDACTED]')
      .replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@]*@/gi, '$1[REDACTED]@')
  }
  if (out.includes('eyJ')) {
    out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
  }
  if (out.includes('_') || out.includes('sk-') || out.includes('AKIA')) {
    out = out
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
      .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
      .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
  }
  if (out.includes('PRIVATE KEY')) {
    out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
  }
  return out
}

const redactionLookahead = 256

export function safeText(value: string, limit = 8_192): string {
  let prefix = value.slice(0, limit + redactionLookahead)
  if (prefix.length < value.length && prefix.includes('://')) {
    prefix = prefix.replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@]*$/i, '$1[REDACTED]')
  }
  return redactSensitiveText(prefix).slice(0, limit)
}

export function createLogRedactor(secrets: ReadonlyArray<string | undefined>) {
  const ordered = secrets.filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length)
  const lookahead = redactionLookahead + (ordered[0]?.length ?? 0) + 1
  return (text: string, limit = 8_192) => {
    let value = text.slice(0, limit + lookahead)
    for (const secret of ordered) value = value.replaceAll(secret, '[REDACTED]')
    return safeText(value, limit)
  }
}

export function redactLogLine(line: string, redact: (text: string) => string): string {
  let record: unknown
  try { record = JSON.parse(line) }
  catch { throw new Error('invalid JSON log record') }
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('invalid log record')
  return JSON.stringify(record, (key, value: unknown) => {
    if (redact(key) !== key) throw new Error('invalid log field name')
    if (SENSITIVE_KEY_PATTERN.test(key)) return '[REDACTED]'
    return typeof value === 'string' ? redact(value) : value
  })
}

export function safeAttributes(input: Record<string, unknown> | undefined, characterBudget = 4_096): Record<string, string | number | boolean> | undefined {
  if (!input) return
  const output: Record<string, string | number | boolean> = {}
  let examined = 0
  let truncated = false
  let characters = 0
  for (const key in input) {
    if (examined++ >= 49) { truncated = true; break }
    if (!Object.hasOwn(input, key)) continue
    if (!key || key.length > 128) { truncated = true; continue }
    if (sensitiveAttribute(key)) continue
    const descriptor = Object.getOwnPropertyDescriptor(input, key)
    if (!descriptor || !('value' in descriptor)) { truncated = true; continue }
    const value = descriptor.value
    const sanitized = typeof value === 'string' ? safeText(value, 1_024) : value
    characters += key.length + (typeof sanitized === 'string' ? sanitized.length : 8)
    if (characters > characterBudget) { truncated = true; break }
    if (typeof sanitized === 'string') { output[key] = sanitized; if (value.length > 1_024) truncated = true }
    else if (typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean') output[key] = value
    else if (value !== undefined) truncated = true
  }
  if (truncated) output['evidence.truncated'] = true
  return Object.keys(output).length ? output : undefined
}

export function errorEvidence(error: unknown): NonNullable<TelemetryRecord['error']> {
  const value = error instanceof Error ? error : new Error(['string', 'number', 'boolean', 'undefined'].includes(typeof error) || error === null ? String(error) : 'Non-Error thrown value')
  return { type: safeText(value.name?.trim() ? value.name : 'Error', 256),
    message: safeText(value.message?.trim() ? value.message : 'exception did not provide a message', 4_096),
    ...(value.stack ? { stack: safeText(value.stack, 8_192) } : {}) }
}
