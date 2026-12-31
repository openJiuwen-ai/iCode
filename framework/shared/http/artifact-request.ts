// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Agent, ProxyAgent, fetch, type Dispatcher, type RequestInit, type Response } from 'undici'

const agents = new Map<string, Dispatcher>()

function dispatcher(url: URL, connections: number, noProxy?: string): Dispatcher {
  const env = process.env
  const bypass = (noProxy || env.no_proxy || env.NO_PROXY || env.NOPROXY || '').toLowerCase().split(/[,\s]+/).some(entry => {
    if (entry === '*') return true
    const host = entry.replace(/^\*?\./, '').replace(/:\d+$/, '')
    const port = entry.match(/:(\d+)$/)?.[1]
    return (!port || port === (url.port || (url.protocol === 'https:' ? '443' : '80')))
      && !!host && (url.hostname === host || url.hostname.endsWith('.' + host))
  })
  const https = env.https_proxy || env.HTTPS_PROXY
  const proxy = bypass ? undefined : url.protocol === 'https:' ? https : https || env.http_proxy || env.HTTP_PROXY || env.proxy || env.PROXY
  const key = JSON.stringify([connections, proxy])
  const cached = agents.get(key)
  if (cached) return cached
  const tls = { rejectUnauthorized: true }
  let agent: Dispatcher
  if (proxy) {
    if (!/^https?:\/\//i.test(proxy) || !URL.canParse(proxy)) throw new Error('invalid artifact proxy')
    try { agent = new ProxyAgent({ uri: proxy, connections, proxyTunnel: false, proxyTls: tls, requestTls: tls }) }
    catch { throw new Error('invalid artifact proxy') }
  } else agent = new Agent({ connections, connect: tls })
  if (agents.size >= 20) {
    const [oldest, retired] = agents.entries().next().value!
    agents.delete(oldest)
    void retired.close()
  }
  agents.set(key, agent)
  return agent
}

export async function artifactRequest(url: URL, options: {
  timeout: number
  connections?: number
  noProxy?: string
  signal?: AbortSignal
  headers?: Record<string, string>
  body?: RequestInit['body']
  manualRedirect?: boolean
}): Promise<Response> {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid artifact URL')
  const deadline = AbortSignal.timeout(options.timeout)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  const agent = dispatcher(url, options.connections ?? 15, options.noProxy)
  let response: Response
  try {
    response = await fetch(url, {
      dispatcher: agent, signal, redirect: 'manual',
      headers: options.headers,
      ...(options.body === undefined ? {} : { method: 'PUT', body: options.body, duplex: 'half' }),
    })
  } catch (error) {
    signal.throwIfAborted()
    const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code
    throw Object.assign(new Error('artifact request failed' + (code ? ' (' + code + ')' : '')), { code })
  }
  if (!options.manualRedirect && [301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel()
    throw new Error('artifact redirect refused')
  }
  return response
}

export async function boundedResponse(response: Response, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.byteLength) > maximum) throw new Error('registry response exceeds byte budget')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, size)
}
