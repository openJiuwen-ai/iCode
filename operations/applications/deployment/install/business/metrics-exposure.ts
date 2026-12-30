// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const metricsInvalidProbeToken = 'invalid-metrics-probe-token-0123456789'

export interface MetricsResponse {
  status: number
  text(): Promise<string>
}

export type MetricsRequest = (url: string, init?: {
  method?: string
  headers?: Record<string, string>
  redirect?: 'error'
  signal?: AbortSignal
}) => Promise<MetricsResponse>

export interface MetricsExposureResult {
  publicClosed: true
  loopback: 'disabled' | 'authenticated'
}

interface LoopbackProbe {
  status: number
  contentType: string | null
  prometheus: boolean
}

function profileName(profile: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(profile)) throw new Error('invalid server installation profile')
  return profile
}

export function metricsLoopbackScript(profile: string): string {
  const checked = profileName(profile)
  return `const fs = require('node:fs')
const lines = fs.readFileSync('/opt/icode-teams/' + ${JSON.stringify(checked)} + '/stack.env', 'utf8').split(/\\r?\\n/)
const value = name => {
  const line = lines.find(item => item.startsWith(name + '='))
  return line === undefined ? '' : line.slice(name.length + 1)
}
const port = value('ICODE_CONTROL_BIND_PORT')
if (!/^\\d+$/.test(port)) {
  console.error('installed stack.env has no control bind port')
  process.exit(1)
}
const token = value('ICODE_METRICS_TOKEN')
const probe = async authorization => {
  const response = await fetch('http://127.0.0.1:' + port + '/metrics', {
    redirect: 'error',
    headers: authorization === undefined ? {} : { authorization },
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  return { status: response.status, contentType: response.headers.get('content-type'), prometheus: text.includes('# TYPE icode_') }
}
Promise.resolve().then(async () => {
  if (token === '') {
    console.log(JSON.stringify({ configured: false, closed: await probe() }))
    return
  }
  console.log(JSON.stringify({
    configured: true,
    unauthenticated: await probe(),
    invalid: await probe('Bearer ' + ${JSON.stringify(metricsInvalidProbeToken)}),
    authenticated: await probe('Bearer ' + token),
  }))
}).catch(error => {
  console.error(error && error.message ? error.message : String(error))
  process.exit(1)
})`
}

function probeValue(value: unknown, label: string): LoopbackProbe {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid loopback metrics report: ${label}`)
  const record = value as Record<string, unknown>
  if (typeof record.status !== 'number' || !Number.isSafeInteger(record.status)) throw new Error(`invalid loopback metrics report: ${label} status`)
  if (record.contentType !== null && typeof record.contentType !== 'string') throw new Error(`invalid loopback metrics report: ${label} contentType`)
  if (typeof record.prometheus !== 'boolean') throw new Error(`invalid loopback metrics report: ${label} prometheus`)
  return { status: record.status, contentType: record.contentType as string | null, prometheus: record.prometheus }
}

export function parseLoopbackMetricsReport(raw: string): 'disabled' | 'authenticated' {
  const line = raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean).pop()
  if (!line) throw new Error('empty loopback metrics report')
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { throw new Error('invalid loopback metrics report: not JSON') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid loopback metrics report: object required')
  const record = parsed as Record<string, unknown>
  if (record.configured === false) {
    const closed = probeValue(record.closed, 'closed')
    if (closed.status !== 404) throw new Error(`loopback /metrics must stay closed without a configured token (HTTP ${closed.status})`)
    return 'disabled'
  }
  if (record.configured !== true) throw new Error('invalid loopback metrics report: configured flag required')
  const unauthenticated = probeValue(record.unauthenticated, 'unauthenticated')
  const invalid = probeValue(record.invalid, 'invalid')
  const authenticated = probeValue(record.authenticated, 'authenticated')
  if (unauthenticated.status !== 401) throw new Error(`loopback /metrics must reject missing credentials (HTTP ${unauthenticated.status})`)
  if (invalid.status !== 401) throw new Error(`loopback /metrics must reject invalid credentials (HTTP ${invalid.status})`)
  if (authenticated.status !== 200) throw new Error(`loopback /metrics must accept the configured token (HTTP ${authenticated.status})`)
  if (authenticated.contentType === null || !authenticated.contentType.startsWith('text/plain; version=0.0.4')) throw new Error('loopback /metrics returned an unexpected content type')
  if (!authenticated.prometheus) throw new Error('loopback /metrics did not return Prometheus metric families')
  return 'authenticated'
}

export async function verifyPublicMetricsClosed(origin: string, token?: string, request: MetricsRequest = (url, init) => fetch(url, init)): Promise<void> {
  if (token !== undefined && token === metricsInvalidProbeToken) throw new Error('metrics probe token must differ from the configured token')
  const probes: Array<{ label: string; authorization?: string }> = [
    { label: 'unauthenticated' },
    { label: 'invalid bearer', authorization: `Bearer ${metricsInvalidProbeToken}` },
  ]
  if (token) probes.push({ label: 'configured bearer', authorization: `Bearer ${token}` })
  for (const method of ['GET', 'HEAD'] as const) {
    for (const probe of probes) {
      const response = await request(`${origin.replace(/\/$/, '')}/metrics`, {
        method, redirect: 'error', signal: AbortSignal.timeout(20_000),
        ...(probe.authorization ? { headers: { authorization: probe.authorization } } : {}),
      })
      const body = await response.text()
      if (response.status !== 404) throw new Error(`public ingress must reject /metrics (${method} ${probe.label}: HTTP ${response.status})`)
      if (/# (?:HELP|TYPE) icode_/.test(body)) throw new Error(`public ingress leaked Prometheus metrics (${method} ${probe.label})`)
    }
  }
}

export async function verifyMetricsExposure(options: {
  origin: string
  profile: string
  token?: string
  request?: MetricsRequest
  run: (script: string) => Promise<string>
}): Promise<MetricsExposureResult> {
  await verifyPublicMetricsClosed(options.origin, options.token, options.request)
  const loopback = parseLoopbackMetricsReport(await options.run(metricsLoopbackScript(options.profile)))
  return { publicClosed: true, loopback }
}
