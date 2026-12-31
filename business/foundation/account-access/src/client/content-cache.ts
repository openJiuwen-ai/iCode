// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rm, stat, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { saveContentResponse } from '@icode-teams/plugin-sdk/node/content-file'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { contentUploadReferenceLimit, type ContentDownloadPlan, type ContentUploadPlan } from '@icode-teams/plugin-sdk/host/content-stream'

const maxFiles = 512, maxBytes = 512 * 1024 * 1024, maxChunk = 256 * 1024 * 1024
const defaultDownloadTimeoutMs = 25_000, defaultUploadTimeoutMs = 120_000, maxTimeoutMs = 600_000
const invalid = (message: string, status = 400, code?: string): never => {
  throw Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}
const parseJsonObject = (text: string, label: string): Record<string, unknown> => {
  let value: unknown
  try { value = JSON.parse(text) } catch { invalid(`invalid ${label} response`, 502) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`invalid ${label} response`, 502)
  return value as Record<string, unknown>
}
const checkedTicketUrl = (raw: unknown, label: string): string => {
  if (typeof raw !== 'string' || !raw || raw.length > 8192 || !URL.canParse(raw)) return invalid(`invalid ${label} url`, 502)
  const parsed = new URL(raw)
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || parsed.hash) {
    return invalid(`invalid ${label} url`, 502)
  }
  return raw
}
const checkedTicketHeaders = (raw: unknown, label: string): Record<string, string> => {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid(`invalid ${label} headers`, 502)
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 32) return invalid(`invalid ${label} headers`, 502)
  const out: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (!name || /[\r\n]/.test(name) || typeof value !== 'string' || /[\r\n]/.test(value)) return invalid(`invalid ${label} headers`, 502)
    out[name] = value
  }
  return out
}
const checkedSuccessStatuses = (raw: unknown, label: string): number[] => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16 || raw.some(status => !Number.isSafeInteger(status) || status < 200 || status >= 300)) {
    invalid(`invalid ${label} successStatuses`, 502)
  }
  return raw as number[]
}
export interface ContentDownload {
  timeoutMs?: number; componentId: string; reference: Record<string, unknown>; sha256: string; sizeBytes: number
}
export interface ContentUpload {
  timeoutMs?: number; componentId: string; reference: Record<string, unknown>; path: string; sha256: string; sizeBytes: number
}
export class AccountContentCache {
  private readonly active = new Map<AbortController, number>()
  private admitting: Promise<void> = Promise.resolve()
  private closed = false
  constructor(private readonly root: string) {}
  private partition(identity: ClientRequestIdentity, caller: string) {
    return join(this.root, createHash('sha256').update(JSON.stringify([identity.subject, identity.serviceBindingId, caller])).digest('hex'))
  }
  async download(identity: ClientRequestIdentity, caller: string, input: ContentDownload,
    get: (signal: AbortSignal) => Promise<Response>, check: () => void) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(input.componentId) || !input.reference || typeof input.reference !== 'object' || Array.isArray(input.reference)
      || Buffer.byteLength(JSON.stringify(input.reference)) > 16 * 1024 || !/^[a-f0-9]{64}$/.test(input.sha256)
      || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > maxChunk) invalid('invalid content download')
    if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > maxTimeoutMs)) invalid('invalid content download timeout')
    const preceding = this.admitting
    let unlock!: () => void
    this.admitting = new Promise<void>(resolve => { unlock = resolve })
    const controller = new AbortController()
    const directory = this.partition(identity, caller), downloadId = randomUUID(), path = join(directory, `${downloadId}.bin`)
    try {
      await preceding
      check()
      if (this.closed || this.active.size >= 4) invalid('content download capacity exceeded', 429)
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      let count = 0, bytes = 0
      for (const partition of await readdir(this.root, { withFileTypes: true })) {
        if (!partition.isDirectory() || !/^[a-f0-9]{64}$/.test(partition.name)) invalid('invalid content cache partition', 500)
        for (const entry of await readdir(join(this.root, partition.name), { withFileTypes: true })) {
          if (!entry.isFile()) invalid('invalid content cache entry', 500)
          try { bytes += (await stat(join(this.root, partition.name, entry.name))).size; count++ }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
      }
      if (count + this.active.size >= maxFiles || bytes + [...this.active.values()].reduce((a,b) => a+b, 0) + input.sizeBytes > maxBytes) invalid('content cache quota exceeded; release prepared transfers', 429)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      this.active.set(controller, input.sizeBytes)
    } finally { unlock() }
    const timer = setTimeout(() => controller.abort(new DOMException('Content download timed out', 'TimeoutError')), input.timeoutMs ?? defaultDownloadTimeoutMs)
    try {
      const response = await get(controller.signal)
      const receipt = await saveContentResponse(response, path, controller.signal, input.sizeBytes)
      if (receipt.sha256 !== input.sha256 || receipt.sizeBytes !== input.sizeBytes) invalid('content does not match the selected version', 409)
      check()
      return { downloadId, ...receipt }
    } catch (error) {
      await rm(path, { force: true })
      throw error
    } finally { clearTimeout(timer); this.active.delete(controller) }
  }
  async transferDownload(
    identity: ClientRequestIdentity,
    caller: string,
    input: ContentDownload,
    fetchPlan: (signal: AbortSignal) => Promise<Response>,
    fetchProxy: (signal: AbortSignal) => Promise<Response>,
    check: () => void,
  ) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(input.componentId) || !input.reference || typeof input.reference !== 'object' || Array.isArray(input.reference)
      || Buffer.byteLength(JSON.stringify(input.reference)) > 16 * 1024 || !/^[a-f0-9]{64}$/.test(input.sha256)
      || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > maxChunk) invalid('invalid content download')
    if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > maxTimeoutMs)) invalid('invalid content download timeout')
    const preceding = this.admitting
    let unlock!: () => void
    this.admitting = new Promise<void>(resolve => { unlock = resolve })
    const controller = new AbortController()
    const directory = this.partition(identity, caller), downloadId = randomUUID(), path = join(directory, `${downloadId}.bin`)
    try {
      await preceding
      check()
      if (this.closed || this.active.size >= 4) invalid('content download capacity exceeded', 429)
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      let count = 0, bytes = 0
      for (const partition of await readdir(this.root, { withFileTypes: true })) {
        if (!partition.isDirectory() || !/^[a-f0-9]{64}$/.test(partition.name)) invalid('invalid content cache partition', 500)
        for (const entry of await readdir(join(this.root, partition.name), { withFileTypes: true })) {
          if (!entry.isFile()) invalid('invalid content cache entry', 500)
          try { bytes += (await stat(join(this.root, partition.name, entry.name))).size; count++ }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
      }
      if (count + this.active.size >= maxFiles || bytes + [...this.active.values()].reduce((a, b) => a + b, 0) + input.sizeBytes > maxBytes) invalid('content cache quota exceeded; release prepared transfers', 429)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      this.active.set(controller, input.sizeBytes)
    } finally { unlock() }
    const timer = setTimeout(() => controller.abort(new DOMException('Content download timed out', 'TimeoutError')), input.timeoutMs ?? defaultDownloadTimeoutMs)
    try {
      const planResponse = await fetchPlan(controller.signal)
      const planText = await planResponse.text()
      if (planResponse.status !== 200) {
        const detail = /"(?:error|code)"\s*:\s*"([^"\\]{1,200})"/.exec(planText)?.[1]
        invalid(detail ? `content download plan failed (${planResponse.status}): ${detail}` : `content download plan failed (${planResponse.status})`, planResponse.status)
      }
      const plan = parseJsonObject(planText, 'content download plan') as unknown as ContentDownloadPlan
      if (!plan || (plan.mode !== 'direct' && plan.mode !== 'proxy') || plan.sha256 !== input.sha256 || plan.sizeBytes !== input.sizeBytes) {
        invalid('content download plan does not match the selected version', 409)
      }
      if (plan.mode === 'direct') {
        if (!plan.ticket || plan.ticket.method !== 'GET') invalid('invalid direct download ticket', 502)
        const ticketUrl = checkedTicketUrl(plan.ticket.url, 'direct download ticket')
        const ticketHeaders = checkedTicketHeaders(plan.ticket.headers, 'direct download ticket')
        const successStatuses = checkedSuccessStatuses(plan.ticket.successStatuses, 'direct download ticket')
        if (!successStatuses.includes(200)) invalid('invalid direct download ticket successStatuses', 502)
        const response = await fetch(ticketUrl, { method: 'GET', headers: { ...ticketHeaders, 'accept-encoding': 'identity' }, signal: controller.signal, redirect: 'error' })
        const receipt = await saveContentResponse(response, path, controller.signal, input.sizeBytes, { sizeBytes: input.sizeBytes, sha256: input.sha256 })
        check()
        return { downloadId, mode: 'direct' as const, ...receipt }
      }
      const response = await fetchProxy(controller.signal)
      const receipt = await saveContentResponse(response, path, controller.signal, input.sizeBytes)
      if (receipt.sha256 !== input.sha256 || receipt.sizeBytes !== input.sizeBytes) invalid('content does not match the selected version', 409)
      check()
      return { downloadId, mode: 'proxy' as const, ...receipt }
    } catch (error) {
      await rm(path, { force: true })
      throw error
    } finally { clearTimeout(timer); this.active.delete(controller) }
  }
  async transferUpload(
    identity: ClientRequestIdentity,
    caller: string,
    input: ContentUpload,
    fetchPlan: (contentMd5Base64: string, signal: AbortSignal) => Promise<Response>,
    fetchProxy: (encodedReference: string, body: BodyInit, signal: AbortSignal) => Promise<Response>,
    check: () => void,
  ) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(input.componentId) || !input.reference || typeof input.reference !== 'object' || Array.isArray(input.reference)
      || typeof input.path !== 'string' || !isAbsolute(input.path)
      || !/^[a-f0-9]{64}$/.test(input.sha256)
      || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > maxChunk) invalid('invalid content upload')
    const referenceBytes = Buffer.from(JSON.stringify(input.reference), 'utf8')
    if (referenceBytes.length > contentUploadReferenceLimit) invalid('invalid content upload')
    const encodedReference = referenceBytes.toString('base64url')
    if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > maxTimeoutMs)) invalid('invalid content upload timeout')
    void identity; void caller
    const preceding = this.admitting
    let unlock!: () => void
    this.admitting = new Promise<void>(resolve => { unlock = resolve })
    const controller = new AbortController()
    try {
      await preceding
      check()
      if (this.closed || this.active.size >= 4) invalid('content upload capacity exceeded', 429)
      this.active.set(controller, 0)
    } finally { unlock() }
    let file: FileHandle | undefined
    let stream: Readable | undefined
    let generatorStarted = false
    let streamFinished: Promise<void> | undefined
    const timer = setTimeout(() => controller.abort(new DOMException('Content upload timed out', 'TimeoutError')), input.timeoutMs ?? defaultUploadTimeoutMs)
    try {
      const before = await lstat(input.path)
      if (!before.isFile() || before.isSymbolicLink()) invalid('content upload path must be a regular file')
      if (before.size !== input.sizeBytes) invalid('content upload file size does not match declaration', 409)
      file = await open(input.path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await file.stat()
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== input.sizeBytes
        || process.getuid && info.uid !== process.getuid()) invalid('content upload file identity or ownership changed', 409)
      const shaHash = createHash('sha256')
      const md5Hash = createHash('md5')
      let scanned = 0
      while (scanned < input.sizeBytes) {
        controller.signal.throwIfAborted()
        const chunk = Buffer.alloc(Math.min(64 * 1024, input.sizeBytes - scanned))
        const { bytesRead } = await file.read(chunk, 0, chunk.length, scanned)
        if (bytesRead !== chunk.length) invalid('content upload file changed while reading', 409)
        scanned += bytesRead
        shaHash.update(chunk)
        md5Hash.update(chunk)
      }
      if (shaHash.digest('hex') !== input.sha256) invalid('content upload digest mismatch', 409)
      const contentMd5Base64 = md5Hash.digest('base64')
      const planResponse = await fetchPlan(contentMd5Base64, controller.signal)
      const planText = await planResponse.text()
      if (planResponse.status !== 200) {
        const detail = /"(?:error|code)"\s*:\s*"([^"\\]{1,200})"/.exec(planText)?.[1]
        invalid(detail ? `content upload plan failed (${planResponse.status}): ${detail}` : `content upload plan failed (${planResponse.status})`, planResponse.status)
      }
      const plan = parseJsonObject(planText, 'content upload plan') as unknown as ContentUploadPlan
      if (!plan || (plan.mode !== 'direct' && plan.mode !== 'proxy') || plan.sha256 !== input.sha256 || plan.sizeBytes !== input.sizeBytes) {
        invalid('content upload plan does not match the selected file', 409)
      }
      if (typeof plan.contentType !== 'string' || !plan.contentType || plan.contentType.length > 256 || /[\r\n]/.test(plan.contentType)) {
        invalid('invalid content upload plan contentType', 502)
      }
      const handle = file
      let verified = false
      let resolveStream!: () => void
      streamFinished = new Promise<void>(resolve => { resolveStream = resolve })
      async function* streamFile(prefix?: Buffer, suffix?: Buffer) {
        generatorStarted = true
        try {
          if (prefix?.length) yield prefix
          const pass2Hash = createHash('sha256')
          let offset = 0
          let tail: Buffer | undefined
          while (offset < input.sizeBytes) {
            controller.signal.throwIfAborted()
            const chunk = Buffer.alloc(Math.min(64 * 1024, input.sizeBytes - offset))
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
            if (bytesRead !== chunk.length) invalid('content upload file changed while uploading', 409)
            offset += bytesRead
            pass2Hash.update(chunk)
            if (tail) yield tail
            tail = chunk
          }
          if (offset !== input.sizeBytes || pass2Hash.digest('hex') !== input.sha256) invalid('content upload digest mismatch', 409)
          const after = await handle.stat()
          if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) invalid('content upload file changed during upload', 409)
          verified = true
          if (tail) yield tail
          if (suffix?.length) yield suffix
        } finally { resolveStream() }
      }
      if (plan.mode === 'direct') {
        const ticket = plan.ticket
        if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) invalid('invalid direct upload ticket', 502)
        const ticketUrl = checkedTicketUrl(ticket.url, 'direct upload ticket')
        const ticketHeaders = checkedTicketHeaders(ticket.headers, 'direct upload ticket')
        const successStatuses = checkedSuccessStatuses(ticket.successStatuses, 'direct upload ticket')
        const headers = new Headers(ticketHeaders)
        let prefix: Buffer | undefined, suffix: Buffer | undefined
        if (ticket.method === 'POST' && ticket.body?.kind === 'multipart-form') {
          if (!ticket.body.fields || typeof ticket.body.fields !== 'object' || Array.isArray(ticket.body.fields)) invalid('invalid direct upload multipart fields', 502)
          const fields = Object.entries(ticket.body.fields)
          if (fields.length > 64 || fields.some(([name, value]) => !name || /[\r\n"\\]/.test(name) || typeof value !== 'string')) invalid('invalid direct upload multipart fields', 502)
          if (typeof ticket.body.fileField !== 'string' || !ticket.body.fileField || /[\r\n"\\]/.test(ticket.body.fileField)) invalid('invalid direct upload fileField', 502)
          const boundary = `teams-direct-${randomUUID()}`
          prefix = Buffer.from(fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('') + `--${boundary}\r\nContent-Disposition: form-data; name="${ticket.body.fileField}"; filename="content.bin"\r\nContent-Type: ${plan.contentType}\r\n\r\n`)
          if (prefix.length > 64 * 1024) invalid('direct upload multipart header exceeds limit', 502)
          suffix = Buffer.from(`\r\n--${boundary}--\r\n`)
          headers.set('content-type', `multipart/form-data; boundary=${boundary}`)
          headers.set('content-length', String(prefix.length + input.sizeBytes + suffix.length))
        } else if (ticket.method === 'PUT' && ticket.body?.kind === 'raw') {
          headers.set('content-length', String(input.sizeBytes))
        } else invalid('unsupported direct upload ticket shape', 502)
        let streamFailure: unknown
        stream = Readable.from(streamFile(prefix, suffix), { objectMode: false, highWaterMark: 64 * 1024 })
        stream.on('error', error => { streamFailure = error })
        let uploadResp: Response
        try {
          uploadResp = await fetch(ticketUrl, { method: ticket.method, headers, body: stream as unknown as BodyInit, duplex: 'half', signal: controller.signal, redirect: 'error' } as RequestInit & { duplex: 'half' })
        } catch (error) {
          if (streamFailure) throw streamFailure
          throw error
        }
        await uploadResp.body?.cancel()
        if (streamFailure) throw streamFailure
        if (uploadResp.status === 409 || uploadResp.status === 412) invalid('content upload rejected due to existing object', 409, 'object-exists')
        if (!verified) invalid('content upload file changed during upload', 409)
        if (!successStatuses.includes(uploadResp.status)) invalid(`direct content upload failed (${uploadResp.status})`, uploadResp.status === 400 ? 400 : 503)
        check()
        return { uploaded: true as const, mode: 'direct' as const, sizeBytes: input.sizeBytes, sha256: input.sha256, contentMd5Base64 }
      }
      let streamFailure: unknown
      stream = Readable.from(streamFile(), { objectMode: false, highWaterMark: 64 * 1024 })
      stream.on('error', error => { streamFailure = error })
      let response: Response
      try {
        response = await fetchProxy(encodedReference, stream as unknown as BodyInit, controller.signal)
      } catch (error) {
        if (streamFailure) throw streamFailure
        throw error
      }
      const bodyText = await response.text()
      if (streamFailure) throw streamFailure
      if (response.status !== 200) {
        const detail = /"(?:error|code)"\s*:\s*"([^"\\]{1,200})"/.exec(bodyText)?.[1]
        const upstreamCode = response.status === 409 && verified && detail === 'content-changed' ? 'object-exists' : undefined
        invalid(detail ? `content upload failed (${response.status}): ${detail}` : `content upload failed (${response.status})`, response.status, upstreamCode)
      }
      const receipt = parseJsonObject(bodyText, 'content upload receipt')
      if (!verified || receipt.uploaded !== true || receipt.sizeBytes !== input.sizeBytes || receipt.sha256 !== input.sha256) invalid('content upload receipt mismatch', 502)
      check()
      return { uploaded: true as const, mode: 'proxy' as const, sizeBytes: input.sizeBytes, sha256: input.sha256, contentMd5Base64 }
    } finally {
      clearTimeout(timer)
      this.active.delete(controller)
      if (!controller.signal.aborted) controller.abort(new DOMException('Content upload closed', 'AbortError'))
      stream?.destroy()
      if (generatorStarted && streamFinished) await streamFinished
      await file?.close()
    }
  }
  async upload(identity: ClientRequestIdentity, caller: string, input: ContentUpload,
    send: (encodedReference: string, body: BodyInit, signal: AbortSignal) => Promise<Response>, check: () => void) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(input.componentId) || !input.reference || typeof input.reference !== 'object' || Array.isArray(input.reference)
      || typeof input.path !== 'string' || !isAbsolute(input.path)
      || !/^[a-f0-9]{64}$/.test(input.sha256)
      || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0 || input.sizeBytes > maxChunk) invalid('invalid content upload')
    const referenceBytes = Buffer.from(JSON.stringify(input.reference), 'utf8')
    if (referenceBytes.length > contentUploadReferenceLimit) invalid('invalid content upload')
    const encodedReference = referenceBytes.toString('base64url')
    if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > maxTimeoutMs)) invalid('invalid content upload timeout')
    void identity; void caller
    const preceding = this.admitting
    let unlock!: () => void
    this.admitting = new Promise<void>(resolve => { unlock = resolve })
    const controller = new AbortController()
    try {
      await preceding
      check()
      if (this.closed || this.active.size >= 4) invalid('content upload capacity exceeded', 429)
      this.active.set(controller, 0)
    } finally { unlock() }
    let file: FileHandle | undefined
    let stream: Readable | undefined
    let generatorStarted = false
    let streamFinished: Promise<void> | undefined
    const timer = setTimeout(() => controller.abort(new DOMException('Content upload timed out', 'TimeoutError')), input.timeoutMs ?? defaultUploadTimeoutMs)
    try {
      const before = await lstat(input.path)
      if (!before.isFile() || before.isSymbolicLink()) invalid('content upload path must be a regular file')
      if (before.size !== input.sizeBytes) invalid('content upload file size does not match declaration', 409)
      file = await open(input.path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await file.stat()
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== input.sizeBytes
        || process.getuid && info.uid !== process.getuid()) invalid('content upload file identity or ownership changed', 409)
      if (input.sizeBytes === 0 && createHash('sha256').digest('hex') !== input.sha256) invalid('content upload digest mismatch', 409)
      const handle = file
      let verified = input.sizeBytes === 0
      let resolveStream!: () => void
      streamFinished = new Promise<void>(resolve => { resolveStream = resolve })
      async function* fileStream() {
        generatorStarted = true
        try {
          const hash = createHash('sha256')
          let offset = 0
          let tail: Buffer | undefined
          while (offset < input.sizeBytes) {
            controller.signal.throwIfAborted()
            const chunk = Buffer.alloc(Math.min(64 * 1024, input.sizeBytes - offset))
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
            if (bytesRead !== chunk.length) invalid('content upload file changed while reading', 409)
            offset += bytesRead
            hash.update(chunk)
            if (tail) yield tail
            tail = chunk
          }
          if (offset !== input.sizeBytes || hash.digest('hex') !== input.sha256) invalid('content upload digest mismatch', 409)
          const after = await handle.stat()
          if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) invalid('content upload file changed during upload', 409)
          verified = true
          if (tail) yield tail
        } finally { resolveStream() }
      }
      let streamFailure: unknown
      stream = Readable.from(fileStream(), { objectMode: false, highWaterMark: 64 * 1024 })
      stream.on('error', error => { streamFailure = error })
      let response: Response
      try {
        response = await send(encodedReference, stream as unknown as BodyInit, controller.signal)
      } catch (error) {
        if (streamFailure) throw streamFailure
        throw error
      }
      const bodyText = await response.text()
      if (streamFailure) throw streamFailure
      if (response.status !== 200) {
        const detail = /"(?:error|code)"\s*:\s*"([^"\\]{1,200})"/.exec(bodyText)?.[1]
        const upstreamCode = response.status === 409 && verified && detail === 'content-changed' ? 'object-exists' : undefined
        invalid(detail ? `content upload failed (${response.status}): ${detail}` : `content upload failed (${response.status})`, response.status, upstreamCode)
      }
      const receipt = parseJsonObject(bodyText, 'content upload receipt')
      if (!verified || !receipt || receipt.uploaded !== true || receipt.sizeBytes !== input.sizeBytes || receipt.sha256 !== input.sha256) {
        invalid('content upload receipt mismatch', 502)
      }
      check()
      return { uploaded: true as const, sizeBytes: input.sizeBytes, sha256: input.sha256 }
    } finally {
      clearTimeout(timer)
      this.active.delete(controller)
      if (!controller.signal.aborted) controller.abort(new DOMException('Content upload closed', 'AbortError'))
      stream?.destroy()
      if (generatorStarted && streamFinished) await streamFinished
      await file?.close()
    }
  }
  async release(identity: ClientRequestIdentity, caller: string, downloadId: string) {
    if (typeof downloadId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(downloadId)) invalid('invalid content receipt')
    await rm(join(this.partition(identity, caller), `${downloadId}.bin`), { force: true })
    return { released: true }
  }
  close() { this.closed = true; for (const controller of this.active.keys()) controller.abort(new DOMException('Account plugin is closing', 'AbortError')) }
}
