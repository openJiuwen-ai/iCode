// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function randomState(): string {
  return randomBytes(24).toString('base64url')
}

function windowsSystemRoot(environment: NodeJS.ProcessEnv): string {
  const roots = Object.entries(environment).filter(([name]) => name.toLowerCase() === 'systemroot').map(([, value]) => value)
  if (!roots.length || roots.some(value => !value)) throw new Error('SystemRoot is required to open the browser')
  if (new Set(roots).size !== 1) throw new Error('conflicting SystemRoot environment entries')
  return roots[0]!
}

export function browserOpenCommand(url: string, platform: NodeJS.Platform = process.platform, systemRoot?: string): { command: string; args: string[] } {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? join(windowsSystemRoot(systemRoot === undefined ? process.env : { SystemRoot: systemRoot }), 'System32/WindowsPowerShell/v1.0/powershell.exe') : 'xdg-open'
  const args = platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Start-Process '${url.replace(/'/g, "''")}'`] : [url]
  return { command, args }
}

export async function openBrowser(url: string, options: {
  platform?: NodeJS.Platform
  systemRoot?: string
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
} = {}): Promise<void> {
  if (process.env.ICODE_ACCOUNT_OAUTH_BROWSER === 'off') throw new Error('automatic browser opening is disabled (ICODE_ACCOUNT_OAUTH_BROWSER=off); open the authorize link manually')
  const platform = options.platform ?? process.platform
  const { command, args } = browserOpenCommand(url, platform, options.systemRoot)
  await new Promise<void>((resolve, reject) => {
    const child = (options.spawn ?? spawn)(command, args, {
      stdio: platform === 'win32' ? ['ignore', 'ignore', 'pipe'] : 'ignore',
      windowsHide: true, timeout: platform === 'win32' ? 10_000 : undefined,
    })
    child.once('error', error => reject(new Error(`system browser could not be opened (${command}): ${error.message}`)))
    if (platform !== 'win32') { child.once('spawn', () => { child.unref(); resolve() }); return }
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`system browser could not be opened (${command}, ${signal ?? code}): ${stderr.trim()}`))
    })
  })
}

export interface LoopbackWaiter {
  redirectUri: string
  waitForCode(state: string, timeoutMs: number): Promise<string>
  close(): void
}

export function startLoopback(urlHost = '127.0.0.1', port = 0): Promise<LoopbackWaiter> {
  const waiters: { state: string; resolve: (code: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = []
  const server = createServer((request, response) => {
    response.setHeader('connection', 'close')
    response.setHeader('cache-control', 'no-store')
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const hasCallbackParameters = url.searchParams.has('code') || url.searchParams.has('error') || url.searchParams.has('state')
    if (request.method !== 'GET' || url.pathname !== '/callback' || !hasCallbackParameters) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
      return
    }
    const waiter = waiters[0]
    const error = url.searchParams.get('error')
    if (!waiter) {
      response.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' }).end('no pending authorization request')
      return
    }
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state') ?? ''
    const expected = Buffer.from(waiter.state)
    const received = Buffer.from(state)
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('authorization rejected')
      return
    }
    waiters.shift()
    if (error || !code) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(error ? `authorization failed: ${error}` : 'authorization callback is missing the code'))
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('authorization failed')
      return
    }
    response.once('finish', () => {
      clearTimeout(waiter.timer)
      waiter.resolve(code)
    })
    response.once('close', () => {
      if (response.writableFinished) return
      clearTimeout(waiter.timer)
      waiter.reject(new Error('authorization callback closed before acknowledgement'))
    })
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><meta charset="utf-8"><p>授权完成，可以关闭此页面。</p>')
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', error => reject((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? Object.assign(new Error(`OAuth callback port 127.0.0.1:${port} is already in use; finish or cancel any active login, or configure a free ICODE_ACCOUNT_OAUTH_CALLBACK_PORT and restart`, { cause: error }), { code: 'EADDRINUSE' })
      : error))
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('loopback callback listener did not receive a port'))
        return
      }
      resolve({
        redirectUri: `http://${urlHost}:${address.port}/callback`,
        waitForCode(state, timeoutMs) {
          return new Promise<string>((resolveCode, rejectCode) => {
            const timer = setTimeout(() => {
              const index = waiters.findIndex(entry => entry.state === state)
              if (index >= 0) waiters.splice(index, 1)
              rejectCode(new Error('authorization timed out before the browser returned'))
            }, timeoutMs)
            waiters.push({ state, resolve: resolveCode, reject: rejectCode, timer })
          })
        },
        close() {
          for (const waiter of waiters.splice(0)) {
            clearTimeout(waiter.timer)
            waiter.reject(new Error('loopback callback listener was closed'))
          }
          server.close()
          server.closeAllConnections()
        },
      })
    })
  })
}

export class EnterpriseLoginFlow {
  private pending: { state: string; verifier: string; redirectUri: string; authorizeUrl: string; startedAt: number; captured?: { code: string }; failure?: string; waiter: LoopbackWaiter } | undefined

  constructor(private readonly options: { openBrowser?: (url: string) => Promise<void>; now?: () => number; timeoutMs?: number; callbackPort?: number } = {}) {}

  phase(): 'authorizing' | 'awaiting-completion' | undefined {
    const pending = this.settled()
    if (!pending) return undefined
    if (pending.failure || pending.captured) return 'awaiting-completion'
    return 'authorizing'
  }

  async start(clientConfig: { authorizeUrl: string; clientId: string; scope?: string; callbackHost?: '127.0.0.1' | 'localhost' }, browserMode?: 'manual'): Promise<{ authorizeUrl: string; browserError?: string; browserMode?: 'manual' }> {
    const active = this.settled()
    if (active?.failure || active?.captured) this.clear()
    else if (active) throw new Error('login already in progress')
    const { verifier, challenge } = pkcePair()
    const state = randomState()
    const waiter = await startLoopback(clientConfig.callbackHost ?? '127.0.0.1', this.options.callbackPort)
    const url = new URL(clientConfig.authorizeUrl)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', clientConfig.clientId)
    url.searchParams.set('redirect_uri', waiter.redirectUri)
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (clientConfig.scope) url.searchParams.set('scope', clientConfig.scope)
    const pending = { state, verifier, redirectUri: waiter.redirectUri, authorizeUrl: url.toString(), startedAt: (this.options.now ?? Date.now)(), captured: undefined as { code: string } | undefined, failure: undefined as string | undefined, waiter }
    this.pending = pending
    void waiter.waitForCode(state, this.options.timeoutMs ?? 120_000).then(
      code => { if (this.pending === pending) pending.captured = { code } },
      error => {
        if (this.pending !== pending) return
        pending.failure = error instanceof Error ? error.message : String(error)
        pending.waiter.close()
      },
    )
    if (browserMode === 'manual') return { authorizeUrl: pending.authorizeUrl, browserMode }
    let browserError: string | undefined
    try {
      await (this.options.openBrowser ?? openBrowser)(pending.authorizeUrl)
    } catch (error) {
      browserError = error instanceof Error ? error.message : String(error)
    }
    return { authorizeUrl: pending.authorizeUrl, browserError }
  }

  consume(): { code: string; verifier: string; redirectUri: string } {
    const pending = this.settled()
    if (!pending) throw new Error('no authorization flow is in progress')
    if (pending.failure) {
      this.clear()
      throw new Error(`authorization failed: ${pending.failure}`)
    }
    if (!pending.captured) throw new Error('authorization has not returned yet; complete again after the browser redirects back')
    const result = { code: pending.captured.code, verifier: pending.verifier, redirectUri: pending.redirectUri }
    this.clear()
    return result
  }

  abort(): void { this.clear() }

  private clear(): void {
    const pending = this.pending
    this.pending = undefined
    pending?.waiter.close()
  }

  private settled() {
    const pending = this.pending
    if (!pending || pending.failure || pending.captured || (this.options.now ?? Date.now)() - pending.startedAt <= (this.options.timeoutMs ?? 120_000)) return pending
    pending.failure = 'authorization flow expired; login again'
    pending.waiter.close()
    return pending
  }
}
