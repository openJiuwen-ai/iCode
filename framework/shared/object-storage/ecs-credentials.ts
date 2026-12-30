// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http'
import { ObjectStorageError } from '../plugin-contracts/object-storage.js'
import type { StorageCredential, StorageCredentials } from './contracts.js'

export function storageWait<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}
type MetadataRequest = (options: RequestOptions, listener: (response: IncomingMessage) => void) => ClientRequest
async function metadata(send: MetadataRequest, method: 'GET' | 'PUT', path: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = send({ hostname: '169.254.169.254', port: 80, method, path, headers, signal, agent: false }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('Metadata request rejected')); return }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 131072) { response.destroy(); reject(new Error('Metadata response exceeded limit')) }
        else chunks.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    req.once('error', reject)
    req.end()
  })
}
export async function readEcsCredential(api: 'openstack' | 'imds-v2', signal: AbortSignal, send: MetadataRequest = request): Promise<StorageCredential> {
  const headers: Record<string, string> = {}
  if (api === 'imds-v2') {
    const token = await metadata(send, 'PUT', '/meta-data/latest/api/token', signal, { 'X-Metadata-Token-Ttl-Seconds': '600' })
    if (!token || /[\r\n]/.test(token)) throw new Error('Invalid metadata token')
    headers['X-Metadata-Token'] = token
  }
  const raw = JSON.parse(await metadata(send, 'GET', '/openstack/latest/securitykey', signal, headers))?.credential
  if (!raw || ['access', 'secret', 'securitytoken', 'expires_at'].some(key => typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 65536)
    || !raw.expires_at.endsWith('Z') || !Number.isFinite(Date.parse(raw.expires_at))) throw new Error('Invalid ECS credential response')
  return { accessKey: raw.access, secretKey: raw.secret, securityToken: raw.securitytoken, expiresAt: Date.parse(raw.expires_at) }
}

export class EcsStorageCredentials implements StorageCredentials {
  private cached?: StorageCredential
  private refreshing?: Promise<StorageCredential>
  private active?: AbortController
  private closed = false
  constructor(private load: (signal: AbortSignal) => Promise<StorageCredential>, private now = Date.now) {}
  async get(ttlSeconds: number, signal: AbortSignal): Promise<StorageCredential> {
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Storage credentials are closing')
    if (signal.aborted) throw signal.reason
    const remaining = this.cached ? this.cached.expiresAt - this.now() : 0
    if (!this.cached || remaining <= 600000 || remaining < (ttlSeconds + 60) * 1000) {
      if (!this.refreshing) {
        const controller = new AbortController()
        this.active = controller
        const timer = setTimeout(() => controller.abort(), 5000)
        this.refreshing = this.load(controller.signal).then(value => {
          if (this.closed) throw new Error('Credential source closed')
          if (!value.accessKey || !value.secretKey || !value.securityToken || !Number.isFinite(value.expiresAt)) throw new Error('Invalid credentials')
          this.cached = value
          return value
        }).catch(() => { throw new ObjectStorageError('CREDENTIAL_UNAVAILABLE', 'ECS storage credentials could not be refreshed') })
          .finally(() => { clearTimeout(timer); this.refreshing = undefined; this.active = undefined })
      }
      await storageWait(this.refreshing, signal)
    }
    const result = this.cached!
    if (result.expiresAt - this.now() < (ttlSeconds + 60) * 1000) throw new ObjectStorageError('CREDENTIAL_UNAVAILABLE', 'Storage credentials cannot cover the requested lifetime')
    return result
  }
  close() { this.closed = true; this.cached = undefined; this.active?.abort() }
}
