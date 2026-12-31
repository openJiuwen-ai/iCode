// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, createHmac, randomUUID } from 'node:crypto'
import { ObjectStorageError, type CreateDownloadAccess, type CreateUploadAccess, type DownloadAccess, type StoredObjectStat, type UploadAccess } from '../plugin-contracts/object-storage.js'
import { checkedObsAddress } from '../plugin-validation/object-storage-config.js'
import { obsAddressing } from './obs-addressing.js'
import { encode, sign, type ObsAddressing, type ObsRequestConfig } from './obs-requests.js'
import { checkedContentMd5Base64, checkedDownloadCondition, checkedUploadCondition } from '../plugin-validation/object-storage.js'
import type { ObsStoreConfig } from '../plugin-contracts/object-storage-deployment.js'
import type { StorageCredential, StorageCredentials, StorageProvider } from './contracts.js'

export class HuaweiObsStorage implements StorageProvider {
  private createOnlyVerified = false
  private matchingDownloadVerified = false
  private conditionalProbe?: Promise<void>
  get capabilities() { return Object.freeze({ createOnlyUpload: this.createOnlyVerified, matchChangeTagDownload: this.matchingDownloadVerified }) }
  private readonly addressing: ObsAddressing
  private readonly config: ObsRequestConfig
  private get origin() { return this.addressing.origin }
  constructor(config: ObsStoreConfig, private credentials: StorageCredentials,
    private http: typeof fetch = fetch, private now = Date.now) {
    const address = checkedObsAddress(config.endpoint, config.bucket, config.pathStyle)
    const conditionalAccess = config.conditionalAccess
    if (address.pathStyle && conditionalAccess?.protocol === 'obs-post-s3-v4') throw new ObjectStorageError('INVALID_ARGUMENT', 'Native OBS POST requires virtual-hosted access and an owned probe prefix')
    this.config = { ...address, conditionalAccess: conditionalAccess && { ...conditionalAccess } }
    this.addressing = obsAddressing(this.config, this.now)
  }
  private signed(method: 'GET' | 'HEAD' | 'DELETE', key: string, credential: StorageCredential, ttl: number) {
    const expires = Math.floor(this.now() / 1000) + ttl
    const path = key.split('/').map(encode).join('/')
    const resource = `/${this.config.bucket}/${path}` + (credential.securityToken ? `?x-obs-security-token=${credential.securityToken}` : '')
    const signature = sign(credential.secretKey, `${method}\n\n\n${expires}\n${resource}`)
    const query = new URLSearchParams({ [this.addressing.accessKeyParameter]: credential.accessKey,
      Expires: String(expires), ...(credential.securityToken ? { 'x-obs-security-token': credential.securityToken } : {}), Signature: signature })
    return { url: `${this.origin}/${path}?${query}`, expiresAt: new Date(expires * 1000).toISOString() }
  }
  private conditionalSigned(method: 'GET' | 'PUT', key: string, credential: StorageCredential, ttl: number, headers: Record<string, string>) {
    const selected = this.config.conditionalAccess
    if (!selected) throw new ObjectStorageError('UNSUPPORTED', 'Conditional protocol was not selected')
    const url = new URL(`${this.origin}/${key.split('/').map(encode).join('/')}`)
    const date = new Date(this.now()).toISOString().replace(/[-:]|\.\d{3}/g, ''), day = date.slice(0, 8), scope = `${day}/${selected.region}/s3/aws4_request`
    const signed = Object.keys({ ...headers, host: url.host }).sort(), signedHeaders = signed.join(';')
    const canonicalHeaders = signed.map(name => `${name}:${name === 'host' ? url.host : headers[name]!.trim().replace(/\s+/g, ' ')}\n`).join('')
    const query: Record<string, string> = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${credential.accessKey}/${scope}`, 'X-Amz-Date': date, 'X-Amz-Expires': String(ttl), 'X-Amz-SignedHeaders': signedHeaders, ...(credential.securityToken ? { 'X-Amz-Security-Token': credential.securityToken } : {}) }
    const canonicalQuery = Object.entries(query).map(([key,value]) => [encode(key), encode(value)]).sort(([a],[b]) => a! < b! ? -1 : a! > b! ? 1 : 0).map(([key,value]) => `${key}=${value}`).join('&')
    const digest = (value: string) => createHash('sha256').update(value).digest('hex')
    const request = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n')
    const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest()
    const signing = hmac(hmac(hmac(hmac(`AWS4${credential.secretKey}`, day), selected.region), 's3'), 'aws4_request')
    const signature = createHmac('sha256', signing).update(`AWS4-HMAC-SHA256\n${date}\n${scope}\n${digest(request)}`).digest('hex')
    return { url: `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`, headers, expiresAt: new Date(this.now() + ttl * 1000).toISOString() }
  }
  private async head(key: string, signal: AbortSignal): Promise<Response> {
    const credential = await this.credentials.get(60, signal)
    try { return await this.http(this.signed('HEAD', key, credential, 60).url, { method: 'HEAD', signal, redirect: 'error' }) }
    catch { if (signal.aborted) throw signal.reason; throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'OBS connection or TLS verification failed') }
  }
  private rejected(status: number): never {
    const code = status === 401 || status === 403 ? 'STORAGE_ACCESS_DENIED' : status === 429 ? 'STORAGE_THROTTLED' : 'STORAGE_UNAVAILABLE'
    throw new ObjectStorageError(code, 'OBS rejected the storage request')
  }
  async ready(signal: AbortSignal) {
    await this.bucketReady(signal)
    if (this.config.conditionalAccess) await (this.conditionalProbe ??= this.verifyConditionalProtocol(signal).catch(error => {
      this.conditionalProbe = undefined
      throw error
    }))
  }
  private async bucketReady(signal: AbortSignal) {
    const response = await this.head('', signal)
    if (response.status !== 200) this.rejected(response.status)
  }
  private async probePut(key: string, body: Buffer, credential: StorageCredential, signal: AbortSignal, conditional: boolean, altered?: 'removed' | 'changed'): Promise<number> {
    const signedHeaders: Record<string, string> = conditional
      ? { 'content-length': String(body.length), 'content-type': 'application/octet-stream', 'if-none-match': '*' }
      : { 'content-length': String(body.length) }
    const access = this.conditionalSigned('PUT', key, credential, 60, signedHeaders)
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream', ...access.headers }
    if (altered === 'removed') delete headers['if-none-match']
    if (altered === 'changed') headers['if-none-match'] = 'modified'
    const response = await this.http(access.url, { method: 'PUT', headers, body: body as Uint8Array<ArrayBuffer>, signal, redirect: 'error' })
    await response.body?.cancel()
    if (response.status === 429 || response.status >= 500) this.rejected(response.status)
    return response.status
  }
  private async probeGet(key: string, changeTag: string, credential: StorageCredential, signal: AbortSignal, altered?: 'removed' | 'changed'): Promise<Response> {
    const access = this.conditionalSigned('GET', key, credential, 60, { 'if-match': changeTag })
    const headers: Record<string, string> = altered === 'removed' ? {} : altered === 'changed' ? { 'if-match': 'modified' } : access.headers
    const response = await this.http(access.url, { headers, signal, redirect: 'error' })
    if (response.status === 429 || response.status >= 500) { await response.body?.cancel(); this.rejected(response.status) }
    return response
  }
  private async verifyMatchingDownload(key: string, expected: { sizeBytes: number; sha256: string }, credential: StorageCredential, signal: AbortSignal): Promise<boolean> {
    const original = await this.stat(key, signal)
    if (!original.found || original.sizeBytes !== expected.sizeBytes) return false
    const same = await this.probeGet(key, original.changeTag, credential, signal)
    if (same.status !== 200 || !same.body) { await same.body?.cancel(); return false }
    const reader = same.body.getReader(), body = new Uint8Array(expected.sizeBytes); let offset = 0
    try {
      for (;;) { const next = await reader.read(); if (next.done) break; if (offset + next.value.length > body.length) return false; body.set(next.value, offset); offset += next.value.length }
      if (offset !== body.length || createHash('sha256').update(body).digest('hex') !== expected.sha256) return false
    } finally { await reader.cancel(); reader.releaseLock() }
    for (const altered of ['removed', 'changed'] as const) {
      const response = await this.probeGet(key, original.changeTag, credential, signal, altered)
      await response.body?.cancel()
      if (![400,401,403].includes(response.status)) return false
    }
    const nonmatching = await this.probeGet(key, '"nonmatching-' + randomUUID() + '"', credential, signal)
    await nonmatching.body?.cancel()
    return nonmatching.status === 412
  }
  private async verifyCreateOnly(prefix: string, credential: StorageCredential, signal: AbortSignal): Promise<boolean> {
    const key = prefix + 'create-' + randomUUID(), first = Buffer.from('initial-' + randomUUID()), second = Buffer.from('replacement-' + randomUUID())
    let attempted = false
    try {
      attempted = true
      if (await this.probePut(key, first, credential, signal, true) !== 200) return false
      const original = await this.stat(key, signal); if (!original.found || original.sizeBytes !== first.length) return false
      if (await this.probePut(key, second, credential, signal, true) !== 412) return false
      const unchanged = await this.stat(key, signal); if (!unchanged.found || unchanged.changeTag !== original.changeTag) return false
      for (const altered of ['removed', 'changed'] as const) if (![400,401,403].includes(await this.probePut(key, first, credential, signal, true, altered))) return false
      return true
    } finally { if (attempted) await this.delete(key, AbortSignal.timeout(1500)) }
  }
  private async verifyNativeCreateOnly(prefix: string, credential: StorageCredential, signal: AbortSignal): Promise<boolean> {
    const key = prefix + 'native-create-' + randomUUID(), body = Buffer.from('initial-' + randomUUID())
    const ticket = this.postAccess({ key, sizeBytes: body.length, contentType: 'application/octet-stream', expiresInSeconds: 60 }, credential, true)
    if (ticket.body.kind !== 'multipart-form') throw new ObjectStorageError('INTERNAL', 'Native POST policy is missing')
    const fields = ticket.body.fields
    const send = async (bytes: Buffer, changes: Record<string, string | undefined> = {}) => {
      const form = new FormData()
      for (const [name, value] of Object.entries({ ...fields, ...changes })) if (value !== undefined) form.append(name, value)
      form.append('file', new Blob([new Uint8Array(bytes)]), 'probe')
      const response = await this.http(ticket.url, { method: 'POST', body: form, signal, redirect: 'error' })
      await response.body?.cancel()
      if (response.status === 429 || response.status >= 500) this.rejected(response.status)
      return response.status
    }
    try {
      if (await send(body) !== 201) return false
      const original = await this.stat(key, signal)
      if (!original.found || original.sizeBytes !== body.length) return false
      if (await send(Buffer.alloc(body.length, 120)) !== 409) return false
      const unchanged = await this.stat(key, signal)
      if (!unchanged.found || unchanged.changeTag !== original.changeTag) return false
      for (const changes of [{ 'x-obs-forbid-overwrite': undefined }, { 'x-obs-forbid-overwrite': 'false' }, { 'Content-Type': 'text/plain' }]) {
        if (![400, 401, 403].includes(await send(body, changes))) return false
      }
      for (const size of [body.length - 1, body.length + 1]) if (await send(Buffer.alloc(size)) !== 400) return false
      return true
    } finally { await this.delete(key, AbortSignal.timeout(1500)) }
  }
  private async verifyConditionalProtocol(signal: AbortSignal): Promise<void> {
    const selected = this.config.conditionalAccess!
    let matchingDownload = false, createOnly = false
    try {
      const credential = await this.credentials.get(60, signal)
      if (selected.downloadProbe) matchingDownload = await this.verifyMatchingDownload(selected.downloadProbe.key, selected.downloadProbe, credential, signal)
      else {
        const key = selected.probePrefix + 'read-' + randomUUID(), body = Buffer.from('download-' + randomUUID())
        let attempted = false
        try {
          attempted = true
          if (await this.probePut(key, body, credential, signal, false) === 200) matchingDownload = await this.verifyMatchingDownload(key, { sizeBytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }, credential, signal)
        } finally { if (attempted) await this.delete(key, AbortSignal.timeout(1500)) }
        createOnly = selected.protocol === 'obs-post-s3-v4'
          ? await this.verifyNativeCreateOnly(selected.probePrefix, credential, signal)
          : await this.verifyCreateOnly(selected.probePrefix, credential, signal)
      }
    } catch (error) {
      if (error instanceof ObjectStorageError) throw error
      if (signal.aborted) throw signal.reason
      throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'Conditional object endpoint verification failed')
    }
    this.createOnlyVerified = createOnly
    this.matchingDownloadVerified = matchingDownload
  }
  async createUploadAccess(input: CreateUploadAccess, signal: AbortSignal): Promise<UploadAccess> {
    const condition = checkedUploadCondition(input.condition)
    const contentMd5Base64 = checkedContentMd5Base64(input.contentMd5Base64)
    if (condition) {
      if (!this.capabilities.createOnlyUpload) throw new ObjectStorageError('UNSUPPORTED', 'Selected OBS protocol cannot bind create-only uploads')
      const credential = await this.credentials.get(input.expiresInSeconds, signal)
      if (this.config.conditionalAccess?.protocol === 'obs-post-s3-v4') return { ...this.postAccess({ ...input, contentMd5Base64 }, credential, true), condition }
      return { key: input.key, ...this.conditionalSigned('PUT', input.key, credential, input.expiresInSeconds, { 'if-none-match': '*', 'content-length': String(input.sizeBytes), 'content-type': input.contentType, ...(contentMd5Base64 ? { 'content-md5': contentMd5Base64 } : {}) }), condition, method: 'PUT', successStatuses: [200], body: { kind: 'raw' } }
    }
    const credential = await this.credentials.get(input.expiresInSeconds, signal)
    if (this.addressing.upload) return this.addressing.upload({ ...input, contentMd5Base64 }, credential)
    return this.postAccess({ ...input, contentMd5Base64 }, credential, false)
  }
  private postAccess(input: CreateUploadAccess, credential: StorageCredential, createOnly: boolean): UploadAccess {
    const expiresAt = new Date((Math.floor(this.now() / 1000) + input.expiresInSeconds) * 1000).toISOString()
    const fields: Record<string, string> = { key: input.key, 'Content-Type': input.contentType, 'x-obs-acl': 'private',
      ...(input.contentMd5Base64 ? { 'Content-MD5': input.contentMd5Base64 } : {}),
      ...(createOnly ? { 'x-obs-forbid-overwrite': 'true' } : {}),
      ...(credential.securityToken ? { 'x-obs-security-token': credential.securityToken } : {}), success_action_status: '201' }
    const policy = Buffer.from(JSON.stringify({ expiration: expiresAt, conditions: [
      { bucket: this.config.bucket }, ...Object.entries(fields).map(([key, value]) => ({ [key]: value })),
      ['content-length-range', input.sizeBytes, input.sizeBytes],
    ] })).toString('base64')
    return { key: input.key, url: this.origin + '/', method: 'POST', headers: {}, expiresAt, successStatuses: [201],
      body: { kind: 'multipart-form', fileField: 'file', fields: { ...fields, AccessKeyId: credential.accessKey,
        policy, signature: sign(credential.secretKey, policy) } } }
  }
  async createDownloadAccess(input: CreateDownloadAccess, signal: AbortSignal): Promise<DownloadAccess> {
    const condition = checkedDownloadCondition(input.condition)
    if (condition) {
      if (!this.capabilities.matchChangeTagDownload) throw new ObjectStorageError('UNSUPPORTED', 'Selected OBS protocol cannot bind conditional downloads')
      const credential = await this.credentials.get(input.expiresInSeconds, signal)
      return { key: input.key, ...this.conditionalSigned('GET', input.key, credential, input.expiresInSeconds, { 'if-match': condition.changeTag }), condition, method: 'GET', successStatuses: [200] }
    }
    const credential = await this.credentials.get(input.expiresInSeconds, signal)
    return { key: input.key, ...this.signed('GET', input.key, credential, input.expiresInSeconds), method: 'GET', headers: {}, successStatuses: [200] }
  }
  async stat(key: string, signal: AbortSignal): Promise<StoredObjectStat> {
    const response = await this.head(key, signal)
    if (response.status === 404) { await this.bucketReady(signal); return { found: false } }
    if (response.status !== 200) this.rejected(response.status)
    const length = response.headers.get('content-length'), etag = response.headers.get('etag')
    if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || !etag) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'OBS returned invalid object metadata')
    const contentType = response.headers.get('content-type'), modified = response.headers.get('last-modified')
    if (modified !== null && !Number.isFinite(Date.parse(modified))) throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'OBS returned invalid modification time')
    return { found: true, sizeBytes: Number(length), changeTag: etag,
      ...(contentType === null ? {} : { contentType }), ...(modified === null ? {} : { lastModified: new Date(modified).toISOString() }) }
  }
  async delete(key: string, signal: AbortSignal) {
    const credential = await this.credentials.get(60, signal)
    let response: Response
    try {
      response = this.addressing.deleteRequest
        ? await this.addressing.deleteRequest(key, credential, signal, this.http)
        : await this.http(this.signed('DELETE', key, credential, 60).url, { method: 'DELETE', signal, redirect: 'error' })
    }
    catch { if (signal.aborted) throw signal.reason; throw new ObjectStorageError('STORAGE_UNAVAILABLE', 'OBS connection or TLS verification failed') }
    await response.body?.cancel()
    if (response.status === 404) { await this.bucketReady(signal); return }
    if (response.status !== 204 && response.status !== 200) this.rejected(response.status)
  }
  close() { this.credentials.close() }
}
