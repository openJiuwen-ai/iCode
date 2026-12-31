// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createStreamingSecretScanner } from '@icode-teams/plugin-sdk/node/secret-scanner'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { publicationOwnerKey, publicationScopeKey, acquisitionRevision } from './publication-policy.js'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { acquisitionRecordKey, packageObjectKey, type AcquisitionRemovalReceipt, type AcquisitionEntry, type PublishedResource, type PublishManifest, releaseClaimsObjectKey, type UploadTicketTransport } from '@icode-teams/internal-agent-domain/agent-resources'
import { ObjectStorageError, type PluginObjectStorage, type StoredObjectStat, type UploadAccess } from '@icode-teams/plugin-sdk/host/object-storage'
import { checkedPublishManifest, needsSkillPathV2, validName, validResourceId as validId, validVersion } from '../shared/validation.js'

interface UploadTokenRecord { key: string; sizeBytes: number; sha256: string; subject: string; resourceId: string; version: string; issuedAt: string; repair?: true }
interface Catalog { schemaVersion: 1; resources: PublishedResource[]; uploadTokens?: Record<string, UploadTokenRecord> }
const empty = (): Catalog => ({ schemaVersion: 1, resources: [] })
const objectKeyPattern = /^skills\/[0-9a-f]{2}\/[0-9a-f]{64}(?:-[0-9a-f]{32})?$/
const validOwner = (value: PublishedResource['owner']) => value?.kind === 'personal' ? validName(value.subject) : value?.kind === 'group' && validId(value.groupId)
const validVisibility = (value: PublishedResource['visibility']) => value?.kind === 'private' || value?.kind === 'public' || value?.kind === 'group' && validId(value.groupId)

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
let verifying = false
const verifyWaiters: Array<() => void> = []
const maxVerifyWaiters = 8
function acquireVerifySlot(): Promise<() => void> {
  const release = () => { const next = verifyWaiters.shift(); if (next) next(); else verifying = false }
  if (verifying) {
    if (verifyWaiters.length >= maxVerifyWaiters) fail(429, '发布校验排队已满，请稍后重试')
    return new Promise(resolve => verifyWaiters.push(() => resolve(release)))
  }
  verifying = true
  return Promise.resolve(release)
}

class PackageStreamReader {
  private iterator: AsyncIterator<Buffer>
  private stream: NodeJS.ReadableStream
  private chunk: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private offset = 0
  constructor(stream: NodeJS.ReadableStream) {
    this.stream = stream
    this.iterator = (async function* () { for await (const value of stream) yield Buffer.isBuffer(value) ? value : Buffer.from(value) })()[Symbol.asyncIterator]()
  }
  private async nextChunk(): Promise<boolean> {
    const next = await this.iterator.next()
    if (next.done) return false
    this.chunk = next.value; this.offset = 0
    return true
  }
  async expect(value: string): Promise<void> {
    const expected = Buffer.from(value)
    for (const byte of expected) {
      while (this.offset >= this.chunk.length) if (!await this.nextChunk()) fail(409, '封存资源包结构不符')
      if (this.chunk[this.offset++] !== byte) fail(409, '封存资源包与发布清单不一致')
    }
  }
  async optional(value: string): Promise<boolean> {
    while (this.offset >= this.chunk.length) if (!await this.nextChunk()) return false
    if (this.chunk[this.offset] !== Buffer.from(value)[0]) return false
    await this.expect(value)
    return true
  }
  async base64Digest(filePath?: string): Promise<string> {
    const hash = createHash('sha256')
    const scanner = createStreamingSecretScanner()
    let pending = ''
    let padding = false
    for (;;) {
      while (this.offset >= this.chunk.length) if (!await this.nextChunk()) fail(409, '封存资源包内容被截断')
      const quote = this.chunk.indexOf(34, this.offset)
      const end = quote < 0 ? this.chunk.length : quote
      const rawSegment = this.chunk.subarray(this.offset, end)
      for (const byte of rawSegment) {
        const base64Byte = byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122 || byte >= 48 && byte <= 57 || byte === 43 || byte === 47
        if (!base64Byte && byte !== 61 || padding && byte !== 61) fail(409, '封存资源包 base64 内容无效')
        if (byte === 61) padding = true
      }
      const segment = rawSegment.toString('ascii')
      this.offset = end + (quote < 0 ? 0 : 1)
      const joined = pending + segment
      if (quote < 0) {
        const length = joined.length - (joined.length % 4)
        const emitLength = Math.max(0, length - 4)
        if (emitLength) {
          const decodedChunk = Buffer.from(joined.slice(0, emitLength), 'base64')
          const finding = scanner.push(decodedChunk)
          if (finding) fail(400, `资源包文件 ${filePath ?? '<unknown>'} 包含疑似敏感凭据（${finding.label}），禁止发布`)
          hash.update(decodedChunk)
        }
        pending = joined.slice(emitLength)
        continue
      }
      if (joined.length % 4 !== 0 || (joined.includes('=') && !/^[A-Za-z0-9+/]+={1,2}$/.test(joined.slice(-4)))) fail(409, '封存资源包 base64 长度无效')
      const decoded = Buffer.from(joined, 'base64')
      if (decoded.toString('base64') !== joined) fail(409, '封存资源包 base64 编码非规范形式')
      const finding = scanner.push(decoded) ?? scanner.finish()
      if (finding) fail(400, `资源包文件 ${filePath ?? '<unknown>'} 包含疑似敏感凭据（${finding.label}），禁止发布`)
      hash.update(decoded)
      return hash.digest('hex')
    }
  }
  async finish(): Promise<void> {
    while (this.offset >= this.chunk.length) if (!await this.nextChunk()) return
    fail(409, '封存资源包包含尾随数据')
  }
  dispose(): void { (this.stream as Readable).destroy() }
}

async function verifyPackageFile(path: string, manifest: PublishManifest): Promise<void> {
  const reader = new PackageStreamReader(createReadStream(path))
  const definition = manifest.definition
  const expectedSkillContentSha = definition.category === 'skill' && definition.payload.kind === 'skill'
    ? createHash('sha256').update(definition.payload.content, 'utf8').digest('hex')
    : undefined
  try {
    await reader.expect(`{"definition":${JSON.stringify(manifest.definition)},"files":[`)
    for (let index = 0; index < manifest.files.length; index += 1) {
      if (index) await reader.expect(',')
      const file = manifest.files[index]!
      await reader.expect(`{"path":${JSON.stringify(file.path)},"content":"`)
      const fileSha256 = await reader.base64Digest(file.path)
      if (fileSha256 !== file.sha256) fail(409, '资源包文件摘要与发布清单不符')
      if (file.path === 'SKILL.md' && expectedSkillContentSha !== undefined && fileSha256 !== expectedSkillContentSha) fail(409, 'Skill 主文件与资源定义不一致')
      await reader.expect(`,"sha256":${JSON.stringify(file.sha256)}`)
      if (file.executable === true) await reader.expect(',"executable":true')
      else await reader.optional(',"executable":false')
      await reader.expect('}')
    }
    await reader.expect(`],"dependencies":${JSON.stringify(manifest.dependencies)}}`)
    await reader.finish()
  } finally { reader.dispose() }
}

function storageFailure(operation: string, error: unknown): never {
  if (error instanceof ObjectStorageError) {
    const diagnostic = error.diagnosticId === undefined ? '' : `；诊断标识 ${error.diagnosticId}`
    switch (error.code) {
      case 'INVALID_ARGUMENT': case 'UNSUPPORTED': return fail(400, `${operation}：对象存储拒绝参数（${error.code}${diagnostic}）`)
      case 'NOT_GRANTED': return fail(403, `${operation}：对象存储操作未获授权（NOT_GRANTED${diagnostic}）`)
      case 'LIMIT_EXCEEDED': return fail(429, `${operation}：超出对象存储限制（LIMIT_EXCEEDED${diagnostic}）`)
      case 'CREDENTIAL_UNAVAILABLE':
      case 'STORAGE_ACCESS_DENIED':
      case 'STORAGE_UNAVAILABLE':
      case 'STORAGE_THROTTLED':
      case 'TIMEOUT':
      case 'CANCELLED':
      case 'CLOSING':
        return fail(503, `${operation}：对象存储暂不可用（${error.code}${diagnostic}）`)
      case 'INTERNAL':
        return fail(500, `${operation}：对象存储内部故障（INTERNAL${diagnostic}）`)
    }
  }
  throw error
}

export function resourcePublicationStore(dataDir: string, objectStorage: PluginObjectStorage) {
  const maxUploadBytes = objectStorage.limits.maxUploadBytes ?? 1024 * 1024 * 1024
  const ticketTtl = () => Math.min(300, objectStorage.limits.maxAccessTtlSeconds)
  const catalogFile = join(dataDir, 'catalog.json')
  const lockFile = join(dataDir, 'catalog.lock')
  async function read(): Promise<Catalog> {
    let size: number
    try { size = (await lstat(catalogFile)).size } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error }
    if (size > 4 * 1024 * 1024) throw new Error('资源目录超过大小限制')
    const raw = await readFile(catalogFile, 'utf8')
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('资源目录超过大小限制')
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || (value as Catalog).schemaVersion !== 1 || !Array.isArray((value as Catalog).resources)) throw new Error('资源目录损坏')
    const data = value as Catalog
    if (new Set(data.resources.map(item => item.id)).size !== data.resources.length || data.resources.some(item => !item || !validId(item.id) || !validName(item.name) || item.description !== undefined && (typeof item.description !== 'string' || item.description.length > 16384) || !['agent','model','skill','mcp','hook','plugin'].includes(item.category) || item.toolType !== null && !validName(item.toolType) || !['draft','published','withdrawn'].includes(item.status) || !validOwner(item.owner) || !validVisibility(item.visibility) || typeof item.createdAt !== 'string' || item.withdrawnImplicitly !== undefined && typeof item.withdrawnImplicitly !== 'boolean' || !Array.isArray(item.versions) || new Set(item.versions.map(v => v.version)).size !== item.versions.length || item.versions.some(v => v.skillPathVersion !== undefined && (v.skillPathVersion !== 2 || item.category !== 'skill') || !validVersion(v.version) || !/^[0-9a-f]{64}$/.test(v.sha256) || !Number.isSafeInteger(v.bytes) || v.bytes < 0 || v.objectKey !== undefined && (typeof v.objectKey !== 'string' || !objectKeyPattern.test(v.objectKey)) || !Array.isArray(v.credentialRefs) || v.credentialRefs.some(ref => typeof ref !== 'string') || typeof v.createdAt !== 'string' || v.note !== undefined && (typeof v.note !== 'string' || v.note.length > 2048) || v.dependencyCount !== undefined && (!Number.isSafeInteger(v.dependencyCount) || v.dependencyCount < 0 || v.dependencyCount > 32) || v.withdrawn !== undefined && typeof v.withdrawn !== 'boolean' || v.withdrawnAt !== undefined && (typeof v.withdrawnAt !== 'string' || !v.withdrawnAt) || v.publishedBy !== undefined && (typeof v.publishedBy !== 'string' || !validName(v.publishedBy))))) throw new Error('资源目录损坏')
    return data
  }
  async function update<T>(change: (value: Catalog) => Promise<T> | T): Promise<T> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(lockFile, { waitMs: 8_000 })
    const staged = catalogFile + '.part-' + randomUUID()
    try {
      const current = await read()
      const result = await change(current)
      const raw = JSON.stringify(current)
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('资源目录超过大小限制')
      await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
      await rename(staged, catalogFile)
      return result
    } finally { try { await rm(staged, { force: true }) } finally { await release() } }
  }
  const statObject = async (key: string): Promise<StoredObjectStat> => {
    try { return await objectStorage.stat({ key }) }
    catch (error) { storageFailure('对象存储 stat', error) }
  }
  const issueUploadAccess = async (key: string, sizeBytes: number, contentMd5Base64?: string): Promise<UploadAccess> => {
    try {
      return await objectStorage.createUploadAccess({
        key,
        sizeBytes,
        contentType: 'application/json',
        expiresInSeconds: ticketTtl(),
        ...(objectStorage.limits.capabilities?.createOnlyUpload ? { condition: { kind: 'create-only' as const } } : {}),
        ...(contentMd5Base64 !== undefined ? { contentMd5Base64 } : {}),
      })
    }
    catch (error) { storageFailure('对象存储签发上传票据', error) }
  }
  return {
    read, update,
    issueUploadAccess,
    async issueDirectUploadTicket(key: string, sizeBytes: number, options?: { repair?: true; contentMd5Base64?: string }): Promise<UploadTicketTransport> {
      if (options?.repair && !objectStorage.limits.capabilities?.createOnlyUpload) {
        fail(409, '存储后端不支持 create-only 上传，拒绝签发已引用对象的修复票据（对象缺失需运维介入恢复）')
      }
      const access = await issueUploadAccess(key, sizeBytes, options?.contentMd5Base64)
      return {
        key: access.key,
        url: access.url,
        headers: { ...access.headers },
        expiresAt: access.expiresAt,
        successStatuses: [...access.successStatuses],
        method: access.method,
        body: access.body.kind === 'raw'
          ? { kind: 'raw' as const }
          : { kind: 'multipart-form' as const, fields: { ...access.body.fields }, fileField: access.body.fileField },
      }
    },
    statObject,
    async checkUploadToken(token: string, key: string, sizeBytes: number, sha256?: string, options?: { repair?: true }): Promise<UploadTokenRecord> {
      const held = (await read()).uploadTokens?.[token]
      if (!held || held.key !== key || held.sizeBytes !== sizeBytes || sha256 !== undefined && held.sha256 !== sha256 || Boolean(held.repair) !== Boolean(options?.repair)) return fail(409, '发布上传令牌无效')
      return held
    },
    async hasPendingRepairToken(key: string): Promise<boolean> {
      const now = Date.now()
      const tokens = (await read()).uploadTokens ?? {}
      return Object.values(tokens).some(value => value.repair === true && value.key === key && now - Date.parse(value.issuedAt) <= 3600_000)
    },
    async verifyUploadedPackage(objectKey: string, manifest: PublishManifest): Promise<void> {
      const expectedSha256 = manifest.packageSha256
      const expectedBytes = manifest.packageBytes
      if (objectKey !== packageObjectKey(expectedSha256) && !objectKey.startsWith(packageObjectKey(expectedSha256) + '-')) fail(409, '校验对象键与内容摘要不匹配')
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maxUploadBytes) fail(409, '校验资源包超过存储边界')
      const releaseSlot = await acquireVerifySlot()
      const spool = join(dataDir, `.verify-${randomUUID()}.part`)
      try {
        const download = await objectStorage.createDownloadAccess({ key: objectKey, expiresInSeconds: ticketTtl() })
        const response = await fetch(download.url, { method: download.method, headers: { ...download.headers }, redirect: 'error', signal: AbortSignal.timeout(ticketTtl() * 1000) })
        if (!download.successStatuses.includes(response.status)) {
          await response.body?.cancel()
          throw new Error(`uploaded object download failed (${response.status})`)
        }
        if (!response.body) fail(409, '上传对象响应缺少内容')
        const rawHash = createHash('sha256')
        let received = 0
        const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length
          if (received > expectedBytes) { callback(Object.assign(new Error('上传对象超过声明尺寸'), { status: 409 })); return }
          rawHash.update(chunk); callback(null, chunk)
        } })
        await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), bounded, createWriteStream(spool, { flags: 'wx', mode: 0o600 }))
        if (received !== expectedBytes || rawHash.digest('hex') !== expectedSha256) fail(409, '上传对象尺寸或整包摘要不符')
        await verifyPackageFile(spool, manifest)
      } catch (error) {
        if ((error as { status?: number }).status) throw error
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) fail(503, '校验对象传输超时，请稍后重试')
        storageFailure('校验发布对象', error)
      }
      finally {
        try { await rm(spool, { force: true }) } finally { releaseSlot() }
      }
    },
    async issueUploadToken(key: string, sizeBytes: number, sha256: string, subject: string, resourceId: string, version: string, options?: { repair?: true }): Promise<string> {
      const token = randomUUID()
      const now = Date.now()
      await update(async current => {
        const claimed = current.resources.some(item => item.versions.some(release => releaseClaimsObjectKey(release, key)))
        if (claimed) {
          if (!options?.repair) fail(409, '对象已被发布引用，不能签发上传票据')
          const stat = await statObject(key)
          if (stat.found) fail(409, '对象已被发布引用且已存在，不能签发修复上传票据')
        }
        const tokens = (current.uploadTokens ??= {})
        for (const [held, value] of Object.entries(tokens)) if (now - Date.parse(value.issuedAt) > 3600_000) delete tokens[held]
        const heldBySubject = Object.values(tokens).filter(value => value.subject === subject).length
        if (heldBySubject >= 32) fail(429, '上传令牌数量超过账号配额')
        tokens[token] = { key, sizeBytes, sha256, subject, resourceId, version, issuedAt: new Date().toISOString(), ...(options?.repair ? { repair: true } : {}) }
      })
      return token
    },
    async claimUploadToken(token: string, key: string, sizeBytes: number, sha256?: string, options?: { repair?: true }): Promise<void> {
      await update(async current => {
        const held = current.uploadTokens?.[token]
        if (!held || held.key !== key || held.sizeBytes !== sizeBytes || sha256 !== undefined && held.sha256 !== sha256 || Boolean(held.repair) !== Boolean(options?.repair)) return fail(409, '发布上传令牌无效')
        if (!held.repair && current.resources.some(item => item.versions.some(release => releaseClaimsObjectKey(release, key)))) return fail(409, '对象已被其他发布引用')
        delete current.uploadTokens![token]
      })
    },
    async abortUpload(key: string, token: string): Promise<void> {
      await update(async current => {
        const held = current.uploadTokens?.[token]
        if (!held || held.key !== key) return fail(409, '发布上传令牌无效')
        if (!held.repair && current.resources.some(item => item.versions.some(release => releaseClaimsObjectKey(release, key)))) return fail(409, '对象已被发布引用，不能放弃')
        delete current.uploadTokens![token]
      })
    },
    async publish(item: { id: string; ownerKey: string; scopeKey: string }, version: string, manifest: PublishManifest, note: string | undefined, publishedBy: string) {
      const checked = checkedPublishManifest(manifest, maxUploadBytes)
      if (note !== undefined && (typeof note !== 'string' || note.length > 2048)) throw Object.assign(new Error('无效版本摘要'), { status: 400 })
      return update(async current => {
        const live = current.resources.find(r => r.id === item.id)
        if (!live || live.status === 'withdrawn') throw Object.assign(new Error('资源不可发布'), { status: 409 })
        if (publicationOwnerKey(live.owner) !== item.ownerKey) throw Object.assign(new Error('发布归属已变化，请重新读取后发布；对象可能已上传，本次未登记新版本'), { status: 409 })
        if (publicationScopeKey(live.visibility) !== item.scopeKey) throw Object.assign(new Error('共享范围已变化，请重新读取后发布；对象可能已上传，本次未登记新版本'), { status: 409 })
        if (live.versions.some(v => v.version === version)) throw Object.assign(new Error('该版本号已发布，不可覆盖；请改用新的版本号发布'), { status: 409 })
        if (checked.definition.category !== live.category || checked.definition.toolType !== live.toolType || checked.definition.name !== live.name) throw new Error('资源包与发布项不一致')
        const held = await statObject(checked.objectKey)
        if (!held.found || held.sizeBytes !== checked.packageBytes || /^[0-9a-f]{64}$/.test(held.changeTag) && held.changeTag !== checked.packageSha256) throw Object.assign(new Error('发布对象在登记前缺失，请重试发布'), { status: 409 })
        const payload = checked.definition.payload
        const credentialRefs = payload.kind === 'mcp' ? [...new Set([...payload.args ?? [], ...Object.values({ ...payload.env, ...payload.headers })].flatMap(value => [...value.matchAll(/\$\{credential:([A-Za-z][A-Za-z0-9_]*)\}/g)].map(match => match[1]!)))] : payload.kind === 'native' ? [...new Set([...payload.content.matchAll(/\$\{credential:([A-Za-z][A-Za-z0-9_]*)\}/g)].map(match => match[1]))] : []
        live.versions.push({ ...(needsSkillPathV2(checked) ? { skillPathVersion: 2 as const } : {}), ...(payload.kind === 'mcp' && payload.distribution ? { mcpDistributionVersion: 1 as const } : {}), version, sha256: checked.packageSha256, bytes: checked.packageBytes, objectKey: checked.objectKey, credentialRefs, createdAt: new Date().toISOString(), ...(note !== undefined ? { note } : {}), dependencyCount: checked.dependencies.length, publishedBy })
        live.status = 'published'
        if (checked.definition.description === undefined) delete live.description
        else live.description = checked.definition.description
        return structuredClone(live)
      })
    },
  }
}

type StoredAcquisition = { subject: string } & AcquisitionEntry
const acquisitionKey = acquisitionRecordKey
export function accountAcquisitionStore(dataDir: string) {
  const file = join(dataDir, 'account-acquisitions.json')
  const lockFile = join(dataDir, 'account-acquisitions.lock')
  async function read(): Promise<StoredAcquisition[]> {
    let size: number
    try { size = (await lstat(file)).size } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    if (size > 4 * 1024 * 1024) throw new Error('账号获取记录超过大小限制')
    const raw = await readFile(file, 'utf8')
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('账号获取记录超过大小限制')
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.some(item => {
      if (!item || typeof item !== 'object') return true
      const record = item as StoredAcquisition
      return typeof record.subject !== 'string' || !record.subject || record.subject.length > 160
        || (record.kind !== 'shared' && record.kind !== 'published' && record.kind !== 'market')
        || ((record.kind === 'shared' || record.kind === 'published') && (!validId(record.publicationId) || 'skillId' in record || 'source' in record))
        || (record.kind === 'market' && (record.source !== 'mcp-market' && record.source !== 'skill-market' || typeof record.remoteId !== 'string' || !record.remoteId || record.remoteId.length > 160 || record.skillId !== undefined && (typeof record.skillId !== 'string' || !record.skillId || record.skillId.length > 160) || record.publisherId !== undefined && (typeof record.publisherId !== 'string' || !record.publisherId || record.publisherId.length > 64)))
        || !validVersion(record.version) || !validName(record.name) || !['agent','model','skill','mcp','plugin'].includes(record.category) || typeof record.acquiredAt !== 'string'
    })) throw new Error('账号获取记录损坏')
    return value
  }
  async function record(subject: string, entry: AcquisitionEntry): Promise<void> {
    const target: StoredAcquisition = { subject, ...entry, acquiredAt: new Date().toISOString() }
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(lockFile, { waitMs: 8_000 })
    const staged = file + '.part-' + randomUUID()
    try {
      const records = await read()
      const next = [...records.filter(item => !(item.subject === subject && acquisitionKey(item) === acquisitionKey(entry))), target]
      const raw = JSON.stringify(next)
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('账号获取记录超过大小限制')
      await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
      await rename(staged, file)
    } finally { try { await rm(staged, { force: true }) } finally { await release() } }
  }
  async function remove(subject: string, key: string, expectedRevision?: string): Promise<AcquisitionRemovalReceipt> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const release = await acquireFileLock(lockFile, { waitMs: 8_000 })
    const staged = file + '.part-' + randomUUID()
    try {
      const records = await read()
      const matches = records.filter(item => item.subject === subject && acquisitionKey(item) === key)
      if (expectedRevision !== undefined && matches.length > 1) throw Object.assign(new Error('账号获取记录不唯一，无法按旧确认清理'),{status:409})
      const target = matches[0]
      if (!target) return { key, state: 'already-absent' }
      if (expectedRevision !== undefined && acquisitionRevision(subject,target) !== expectedRevision) return { key, state: 'changed' }
      const next = records.filter(item => !(item.subject === subject && acquisitionKey(item) === key))
      const raw = JSON.stringify(next)
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('账号获取记录超过大小限制')
      await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
      await rename(staged, file)
      return { key, state: 'removed' }
    } finally { try { await rm(staged, { force: true }) } finally { await release() } }
  }
  async function subscriberCounts(targetIds?: ReadonlySet<string>): Promise<Map<string, number>> {
    const records = await read()
    if (targetIds?.size === 0) return new Map()
    const subjectsByPublication = new Map<string, Set<string>>()
    for (const item of records) {
      if (item.kind !== 'shared' || targetIds && !targetIds.has(item.publicationId)) continue
      let subjects = subjectsByPublication.get(item.publicationId)
      if (!subjects) {
        subjects = new Set<string>()
        subjectsByPublication.set(item.publicationId, subjects)
      }
      subjects.add(item.subject)
    }
    const counts = new Map<string, number>()
    for (const [publicationId, subjects] of subjectsByPublication) counts.set(publicationId, subjects.size)
    return counts
  }
  return { read, record, subscriberCounts, async remove(subject: string, key: string) { await remove(subject,key) }, removeIfCurrent: (subject: string, key: string, revision: string) => remove(subject,key,revision) }
}
