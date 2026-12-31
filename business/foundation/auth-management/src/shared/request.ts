// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface RequestResult { status: number; body: unknown }

const limitBytes = 1_048_576

export async function requestJson(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}): Promise<RequestResult> {
  const parsed = new URL(url)
  if (parsed.username || parsed.password || parsed.hash
    || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)))) throw new Error('auth request target must be HTTPS or a local test origin')
  let response: Awaited<ReturnType<typeof fetch>>
  try {
    response = await fetch(url, {
      method: init.method ?? 'GET',
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
      redirect: 'error',
    })
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error
    const causeCode = cause instanceof Error && 'code' in cause && typeof (cause as { code: unknown }).code === 'string'
      ? (cause as { code: string }).code
      : cause instanceof Error && cause.name !== 'Error' ? cause.name : ''
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw Object.assign(new Error(`auth endpoint unreachable: ${detail}${causeCode ? ` (${causeCode})` : ''}`), { cause: error })
  }
  if (!response.body) throw new Error('auth response body is missing')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limitBytes) { await reader.cancel(); throw new Error('auth response exceeds 1 MiB') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return { status: response.status, body: undefined }
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text }
  }
}
