// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { clientBrowserLocationHeader } from '../../../shared/plugin-contracts/calls.js'

interface ShareState { schemaVersion: 1; enabled: boolean; port: number; token: string | null }
const cookieName = 'icode_lan_share'
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const validPort = (port: number) => Number.isInteger(port) && port >= 0 && port <= 65535
const equal = (left: string, right: string) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right))

export function lanAddresses(): Array<{ address: string; netmask: string }> {
  return Object.entries(networkInterfaces()).filter(([name]) => !/^(?:docker\d*|veth.+|br-.+)$/.test(name)).flatMap(([, items]) => items ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal &&
    (/^10\./.test(item.address) || /^192\.168\./.test(item.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(item.address)))
    .map(item => ({ address: item.address, netmask: item.netmask }))
}

function readState(value: unknown): ShareState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid LAN share state')
  const state = value as Record<string, unknown>
  if (Object.keys(state).sort().join(',') !== 'enabled,port,schemaVersion,token' || state.schemaVersion !== 1 || typeof state.enabled !== 'boolean'
    || typeof state.port !== 'number' || !validPort(state.port) || state.port === 0 || (state.enabled ? typeof state.token !== 'string' || !tokenPattern.test(state.token) : state.token !== null)) {
    throw new Error('invalid LAN share state')
  }
  return state as unknown as ShareState
}

async function save(path: string, state: ShareState): Promise<void> {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(JSON.stringify(state) + '\n'); await file.sync() } finally { await file.close() }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary)
    throw error
  }
}

export class LanShare {
  private state: ShareState | undefined
  private listener: Server | undefined
  private readonly sockets = new Set<Duplex>()
  constructor(private readonly stateDirectory: string, private readonly gatewayPort: number) {}
  private get path() { return join(this.stateDirectory, 'lan-share.json') }

  async initialize(): Promise<void> {
    try {
      const info = await lstat(this.path)
      if (!info.isFile() || info.size > 1024 || process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('invalid LAN share state file')
      this.state = readState(JSON.parse(await readFile(this.path, 'utf8')))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!this.state) await this.start()
    else if (this.state.enabled) await this.listen(this.state.port)
  }

  status() {
    if (!this.state) throw new Error('LAN share is not initialized')
    return { enabled: this.state.enabled, port: this.state.port, token: this.state.token, addresses: lanAddresses().map(item => item.address) }
  }

  private async listen(port: number): Promise<number> {
    const listener = createServer((request, response) => this.forward(request, response))
    listener.on('connection', socket => { this.sockets.add(socket); socket.once('close', () => this.sockets.delete(socket)) })
    listener.on('upgrade', (request, socket, head) => this.upgrade(request, socket, head))
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(port, '0.0.0.0', () => { listener.off('error', reject); resolve() })
      })
    } catch (error) { listener.close(); throw error }
    this.listener = listener
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('invalid LAN share address')
    return address.port
  }

  private async closeListener(): Promise<void> {
    const listener = this.listener
    if (!listener) return
    this.listener = undefined
    const closed = new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
    for (const socket of this.sockets) socket.destroy()
    await closed
  }

  async start() {
    if (this.state?.enabled) return this.status()
    const port = await this.listen(this.state?.port ?? 0)
    const state: ShareState = { schemaVersion: 1, enabled: true, port, token: randomBytes(32).toString('base64url') }
    try { await save(this.path, state) } catch (error) { await this.closeListener(); throw error }
    this.state = state
    return this.status()
  }

  async stop() {
    if (!this.state) throw new Error('LAN share is not initialized')
    if (!this.state.enabled) return this.status()
    const state: ShareState = { schemaVersion: 1, enabled: false, port: this.state.port, token: null }
    await save(this.path, state)
    this.state = state
    await this.closeListener()
    return this.status()
  }

  async close() { await this.closeListener() }

  private admitted(request: IncomingMessage): boolean {
    if (!this.state?.enabled || !this.state.token) return false
    const host = request.headers.host
    const target = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined
    if (!target || Number(target.port) !== this.state.port || !lanAddresses().some(item => item.address === target.hostname) && target.hostname !== '127.0.0.1') return false
    const origin = request.headers.origin
    if (origin !== undefined && origin !== target.origin) return false
    if (!['GET', 'HEAD'].includes(request.method ?? '') && origin !== target.origin) return false
    if (request.headers['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(request.headers['sec-fetch-site'] as string)) return false
    const prefix = `${cookieName}=`
    const values = (request.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(prefix))
    return values.length === 1 && equal(values[0].slice(prefix.length), this.state.token)
  }

  private redeem(request: IncomingMessage, response: ServerResponse): boolean {
    const path = request.url
    if (request.method !== 'GET' || !path || !this.state?.enabled || path !== `/s/${this.state.token}`) return false
    const host = request.headers.host
    const target = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined
    if (!target || Number(target.port) !== this.state.port || !lanAddresses().some(item => item.address === target.hostname) && target.hostname !== '127.0.0.1') return false
    response.writeHead(303, { location: '/', 'set-cookie': `${cookieName}=${this.state.token}; HttpOnly; SameSite=Strict; Path=/`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
    return true
  }

  private forward(request: IncomingMessage, response: ServerResponse) {
    if (this.redeem(request, response)) return
    if (!this.admitted(request)) { response.writeHead(403).end(); return }
    const origin = `http://127.0.0.1:${this.gatewayPort}`
    const headers = { ...request.headers, [clientBrowserLocationHeader]: 'remote', host: `127.0.0.1:${this.gatewayPort}`, ...(request.headers.origin ? { origin } : {}) }
    const upstream = httpRequest({ hostname: '127.0.0.1', port: this.gatewayPort, path: request.url, method: request.method, headers }, result => {
      response.writeHead(result.statusCode ?? 502, result.headers)
      pipeline(result, response, error => { if (error) response.destroy() })
    })
    upstream.on('error', () => {
      if (response.headersSent || response.destroyed) response.destroy()
      else response.writeHead(502).end()
    })
    response.once('close', () => upstream.destroy())
    request.once('aborted', () => upstream.destroy())
    request.once('error', () => upstream.destroy())
    request.pipe(upstream)
  }

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!this.admitted(request)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
    const upstream = connect(this.gatewayPort, '127.0.0.1')
    upstream.once('connect', () => {
      const headers = { ...request.headers, host: `127.0.0.1:${this.gatewayPort}`, origin: `http://127.0.0.1:${this.gatewayPort}` }
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`)
      if (head.length) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.once('error', () => socket.destroy())
    socket.once('error', () => upstream.destroy())
    socket.once('close', () => upstream.destroy())
    upstream.once('close', () => socket.destroy())
  }
}
