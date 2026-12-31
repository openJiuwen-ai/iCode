// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { FsStorage, fsStorageMaximumBytes } from './fs.js'
import { createHash, randomUUID } from 'node:crypto'
import { ObjectStorageError, type CreateDownloadAccess, type DownloadAccess, type CreateUploadAccess, type UploadAccess, type ObjectStorageDeclaration, type ObjectStorageLimits, type ObjectStoragePermission, type ObjectStorageResult, type PluginObjectStorageTarget } from '../../../../shared/plugin-contracts/object-storage.js'
import { checkedContentMd5Base64, checkedDownloadCondition, checkedObjectContentType, checkedObjectKey, checkedObjectStorageDeclaration, checkedStorageCapabilities, checkedUploadCondition, storageInteger, storageRecord } from '../../../../shared/plugin-validation/object-storage.js'
import type { ObjectStorageConfig, ObsStoreConfig } from '../../../../shared/plugin-contracts/object-storage-deployment.js'
import { checkedObjectStorageConfig } from '../../../../shared/plugin-validation/object-storage-config.js'
import type { StorageProvider } from './contracts.js'
import { EcsStorageCredentials, readEcsCredential, storageWait } from './ecs-credentials.js'
import { HuaweiObsStorage } from './huawei-obs.js'
import { FileStorageCredentials } from './file-credentials.js'

export interface PluginObjectStorages {
  provision(componentId: string, declaration: ObjectStorageDeclaration): Promise<PluginObjectStorageTarget>
  provisionContentStream?(componentId: string, declaration: { uploadAction?: string }): Promise<PluginObjectStorageTarget | undefined>
  close(): Promise<void>
}
export type StorageAudit = (attributes: Record<string, string | number | boolean>) => void
const storageOperations: Record<string, ObjectStoragePermission> = {
  'storage.createUploadAccess': 'upload', 'storage.createDownloadAccess': 'download', 'storage.stat': 'stat', 'storage.delete': 'delete',
}
const errorResult = (error: unknown): Extract<ObjectStorageResult, { ok: false }> => {
  const safe = error instanceof ObjectStorageError ? error : new ObjectStorageError('INTERNAL', 'Object storage request failed', randomUUID())
  return { ok: false, error: { code: safe.code, message: safe.message, ...(safe.diagnosticId ? { diagnosticId: safe.diagnosticId } : {}) } }
}
export class PluginObjectStorageGateway implements PluginObjectStorages {
  private config: ObjectStorageConfig
  private providers = new Map<string, StorageProvider>()
  private sessions = new Set<StorageSession>()
  private closed = false
  private filesystemPreparation?: Promise<void>
  private transferOrigin = () => ''
  constructor(config: ObjectStorageConfig, private audit: StorageAudit = () => {},
    private factory: (config: ObsStoreConfig) => StorageProvider = config => {
      const credentials = config.credentials
      return new HuaweiObsStorage(config, credentials.type === 'ak-sk-file' ? new FileStorageCredentials(credentials.file)
        : new EcsStorageCredentials(signal => readEcsCredential(credentials.metadataApi, signal)))
    },
    private limits = { maxInFlight: 16, timeoutMs: 10000 }, private defaultLocalStore?: string) {
    this.config = checkedObjectStorageConfig(config)
    if (!Number.isSafeInteger(limits.maxInFlight) || limits.maxInFlight < 1 || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1) throw new Error('Invalid storage request limits')
  }
  setTransferOrigin(origin: () => string) { this.transferOrigin = origin }
  private prepareFilesystems(): Promise<void> {
    return this.filesystemPreparation ??= (async () => {
      const stores = { ...this.config.stores }
      const roots = new Map<string, string>()
      const used = new Set(Object.values(this.config.bindings).map(binding => binding.store))
      if (this.defaultLocalStore) used.add(this.defaultLocalStore)
      const signal = AbortSignal.timeout(this.limits.timeoutMs)
      for (const name of used) {
        if (this.closed) throw new ObjectStorageError('CLOSING', 'Object storage gateway is closing')
        const selected = stores[name]
        if (selected.provider !== 'fs') continue
        const provider = new FsStorage(selected, () => this.transferOrigin())
        this.providers.set(name, provider)
        await storageWait(provider.ready(signal), signal)
        let root = roots.get(provider.directoryIdentity)
        if (root === undefined) {
          root = process.platform === 'win32' ? provider.root.replace(/\\/g, '/').toLowerCase() : provider.root
          roots.set(provider.directoryIdentity, root)
        }
        stores[name] = { ...selected, root }
      }
      checkedObjectStorageConfig({ ...this.config, stores })
    })()
  }
  async transfer(request: IncomingMessage, response: ServerResponse, url: URL) {
    const provider = [...this.providers.values()].find(value => value instanceof FsStorage && value.id === url.searchParams.get('store'))
    if (!(provider instanceof FsStorage)) throw Object.assign(new Error('invalid storage ticket'), { status: 403 })
    return provider.transfer(request, response, url)
  }
  async provision(componentId: string, declaration: ObjectStorageDeclaration): Promise<PluginObjectStorageTarget> {
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Object storage gateway is closing')
    const requested = checkedObjectStorageDeclaration(declaration)
    let binding = Object.hasOwn(this.config.bindings, componentId) ? this.config.bindings[componentId] : undefined
    if (!binding && this.defaultLocalStore) binding = { ...requested, store: this.defaultLocalStore,
      maxAccessTtlSeconds: Math.min(requested.maxAccessTtlSeconds, 60),
      ...(requested.maxUploadBytes === undefined ? {} : { maxUploadBytes: Math.min(requested.maxUploadBytes, fsStorageMaximumBytes) }) }

    if (!binding) {
      throw new ObjectStorageError(
        'NOT_GRANTED',
        `Plugin object storage is not fully granted for ${componentId}: missing storage binding (requires permissions: [${requested.permissions.join(', ')}])`,
      )
    }
    const missingPermissions = requested.permissions.filter(permission => !binding.permissions.includes(permission))
    if (missingPermissions.length) {
      throw new ObjectStorageError(
        'NOT_GRANTED',
        `Plugin object storage is not fully granted for ${componentId}: missing permissions [${missingPermissions.join(', ')}] (granted: [${binding.permissions.join(', ')}])`,
      )
    }
    await this.prepareFilesystems()
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Object storage gateway is closing')
    let provider = this.providers.get(binding.store)
    if (!provider) { const selected = this.config.stores[binding.store]; provider = selected.provider === 'fs' ? new FsStorage(selected, () => this.transferOrigin()) : this.factory(selected); this.providers.set(binding.store, provider) }
    if (requested.permissions.includes('delete') && !provider.delete) throw new ObjectStorageError('NOT_GRANTED', 'Storage provider does not support deletion')
    await storageWait(provider.ready(AbortSignal.timeout(this.limits.timeoutMs)), AbortSignal.timeout(this.limits.timeoutMs))
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Object storage gateway is closing')
    const capabilities = Object.freeze(checkedStorageCapabilities(provider.capabilities))
    const missingCapabilities = (requested.requiredCapabilities ?? []).filter(capability => !capabilities[capability])
    if (missingCapabilities.length) {
      throw new ObjectStorageError('UNSUPPORTED', `Storage provider for store "${binding.store}" does not support required capabilities for ${componentId}: ${missingCapabilities.join(', ')}`)
    }
    const effective: ObjectStorageLimits = Object.freeze({ capabilities, permissions: Object.freeze([...requested.permissions]),
      maxAccessTtlSeconds: Math.min(requested.maxAccessTtlSeconds, binding.maxAccessTtlSeconds),
      ...(requested.permissions.includes('upload') ? { maxUploadBytes: Math.min(requested.maxUploadBytes!, binding.maxUploadBytes!, this.config.stores[binding.store].provider === 'fs' ? fsStorageMaximumBytes : 1024 ** 3) } : {}) })
    const selectedStore = this.config.stores[binding.store]
    const transferMode: 'direct' | 'proxy' = binding.transferMode ?? (selectedStore.provider === 'huawei-obs' ? (selectedStore.transferMode ?? 'proxy') : 'proxy')
    const session = new StorageSession(componentId, binding.store, selectedStore.basePrefix + componentId + '/',
      effective, transferMode, provider, this.limits, this.audit, () => this.sessions.delete(session))
    this.sessions.add(session)
    return session
  }
  async provisionContentStream(componentId: string, declaration: { uploadAction?: string }): Promise<PluginObjectStorageTarget | undefined> {
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Object storage gateway is closing')
    const binding = Object.hasOwn(this.config.bindings, componentId) ? this.config.bindings[componentId] : undefined
    if (!binding && !this.defaultLocalStore) return undefined
    const wantsUpload = typeof declaration.uploadAction === 'string' && declaration.uploadAction.length > 0
    const permissions: ObjectStoragePermission[] = wantsUpload ? ['upload', 'download'] : ['download']
    return this.provision(componentId, {
      permissions,
      maxAccessTtlSeconds: binding?.maxAccessTtlSeconds ?? 60,
      ...(wantsUpload ? { maxUploadBytes: binding?.maxUploadBytes ?? fsStorageMaximumBytes } : {}),
    })
  }
  async close() {
    this.closed = true
    for (const session of [...this.sessions]) session.close()
    if (this.filesystemPreparation) await Promise.allSettled([this.filesystemPreparation])
    for (const provider of this.providers.values()) { if (provider instanceof FsStorage) await provider.drain(); else provider.close() }
    this.providers.clear()
  }
}
class StorageSession implements PluginObjectStorageTarget {
  private readonly sessionId = randomUUID()
  private closing = false
  private active = new Map<number, { controller: AbortController; done: Promise<unknown> }>()
  constructor(private componentId: string, private store: string, private prefix: string,
    readonly limits: ObjectStorageLimits, readonly transferMode: 'direct' | 'proxy', private provider: StorageProvider,
    private bounds: { maxInFlight: number; timeoutMs: number }, private audit: StorageAudit, private release: () => void) {}
  private contentSequence = 0
  async withContentDownload(input: CreateDownloadAccess, signal: AbortSignal, consume: (access: DownloadAccess, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.closing) throw new ObjectStorageError('CLOSING', 'Plugin object storage is closing')
    if (this.active.size >= this.bounds.maxInFlight) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Too many object storage requests')
    const id = --this.contentSequence
    const controller = new AbortController()
    const cancellation = AbortSignal.any([signal, controller.signal])
    const attrs: Record<string, string | number | boolean> = { componentId: this.componentId, store: this.store, sessionId: this.sessionId, operation: 'content-download' }
    const done = Promise.resolve().then(async () => {
      const signing = AbortSignal.any([cancellation, AbortSignal.timeout(this.bounds.timeoutMs)])
      const access = await storageWait(this.execute('storage.createDownloadAccess', [input], signing, attrs), signing) as DownloadAccess
      await consume(access, cancellation)
    })
    this.active.set(id, { controller, done })
    try { await done; this.audit({ ...attrs, outcome: 'ok' }) }
    catch (error) { this.audit({ ...attrs, outcome: 'error' }); throw error }
    finally { this.active.delete(id) }
  }
  async withContentUpload(input: CreateUploadAccess, signal: AbortSignal, consume: (access: UploadAccess, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.closing) throw new ObjectStorageError('CLOSING', 'Plugin object storage is closing')
    if (this.active.size >= this.bounds.maxInFlight) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Too many object storage requests')
    const id = --this.contentSequence
    const controller = new AbortController()
    const cancellation = AbortSignal.any([signal, controller.signal])
    const attrs: Record<string, string | number | boolean> = { componentId: this.componentId, store: this.store, sessionId: this.sessionId, operation: 'content-upload' }
    const done = Promise.resolve().then(async () => {
      const signing = AbortSignal.any([cancellation, AbortSignal.timeout(this.bounds.timeoutMs)])
      const access = await storageWait(this.execute('storage.createUploadAccess', [input], signing, attrs), signing) as UploadAccess
      await consume(access, cancellation)
    })
    this.active.set(id, { controller, done })
    try { await done; this.audit({ ...attrs, outcome: 'ok' }) }
    catch (error) { this.audit({ ...attrs, outcome: 'error' }); throw error }
    finally { this.active.delete(id) }
  }
  async issueDirectUploadAccess(input: CreateUploadAccess, signal: AbortSignal): Promise<UploadAccess> {
    if (this.transferMode !== 'direct') throw new ObjectStorageError('UNSUPPORTED', 'Direct upload access is not enabled for this binding')
    if (this.closing) throw new ObjectStorageError('CLOSING', 'Plugin object storage is closing')
    if (this.active.size >= this.bounds.maxInFlight) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Too many object storage requests')
    const id = --this.contentSequence
    const controller = new AbortController()
    const cancellation = AbortSignal.any([signal, controller.signal])
    const attrs: Record<string, string | number | boolean> = { componentId: this.componentId, store: this.store, sessionId: this.sessionId, operation: 'content-direct-upload' }
    const done = Promise.resolve().then(() => {
      const signing = AbortSignal.any([cancellation, AbortSignal.timeout(this.bounds.timeoutMs)])
      return storageWait(this.execute('storage.createUploadAccess', [input], signing, attrs), signing) as Promise<UploadAccess>
    })
    this.active.set(id, { controller, done })
    try { const access = await done; this.audit({ ...attrs, outcome: 'ok' }); return access }
    catch (error) { this.audit({ ...attrs, outcome: 'error' }); throw error }
    finally { this.active.delete(id) }
  }
  async issueDirectDownloadAccess(input: CreateDownloadAccess, signal: AbortSignal): Promise<DownloadAccess> {
    if (this.transferMode !== 'direct') throw new ObjectStorageError('UNSUPPORTED', 'Direct download access is not enabled for this binding')
    if (this.closing) throw new ObjectStorageError('CLOSING', 'Plugin object storage is closing')
    if (this.active.size >= this.bounds.maxInFlight) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Too many object storage requests')
    const id = --this.contentSequence
    const controller = new AbortController()
    const cancellation = AbortSignal.any([signal, controller.signal])
    const attrs: Record<string, string | number | boolean> = { componentId: this.componentId, store: this.store, sessionId: this.sessionId, operation: 'content-direct-download' }
    const done = Promise.resolve().then(() => {
      const signing = AbortSignal.any([cancellation, AbortSignal.timeout(this.bounds.timeoutMs)])
      return storageWait(this.execute('storage.createDownloadAccess', [input], signing, attrs), signing) as Promise<DownloadAccess>
    })
    this.active.set(id, { controller, done })
    try { const access = await done; this.audit({ ...attrs, outcome: 'ok' }); return access }
    catch (error) { this.audit({ ...attrs, outcome: 'error' }); throw error }
    finally { this.active.delete(id) }
  }
  async handle(id: number, method: string, args: unknown[]): Promise<ObjectStorageResult> {
    const operation = typeof method === 'string' && Object.hasOwn(storageOperations, method) ? storageOperations[method]
      : method === 'storage.cancel' ? 'cancel' : 'unknown'
    const attrs: Record<string, string | number | boolean> = { componentId: this.componentId, store: this.store, sessionId: this.sessionId,
      operation, ...(Number.isSafeInteger(id) && id > 0 ? { requestId: id } : {}) }
    let result: ObjectStorageResult
    try { result = { ok: true, value: await this.dispatch(id, method, args, attrs) } }
    catch (error) { result = errorResult(error) }
    this.audit({ ...attrs, outcome: result.ok ? 'ok' : 'error', ...(result.ok ? {} : {
      code: result.error.code, ...(result.error.diagnosticId ? { diagnosticId: result.error.diagnosticId } : {}),
    }) })
    return result
  }
  private async dispatch(id: number, method: string, args: unknown[], attrs: Record<string, string | number | boolean>) {
    if (!Array.isArray(args)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid storage request arguments')
    if (method === 'storage.cancel') {
      if (args.length !== 1 || !Number.isSafeInteger(args[0]) || Number(args[0]) < 1) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid storage cancellation')
      this.active.get(Number(args[0]))?.controller.abort(new ObjectStorageError('CANCELLED', 'Object storage request cancelled'))
      return undefined
    }
    if (this.closing) throw new ObjectStorageError('CLOSING', 'Plugin object storage is closing')
    if (!Number.isSafeInteger(id) || id < 1 || this.active.has(id)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid storage request identity')
    if (this.active.size >= this.bounds.maxInFlight) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Too many object storage requests')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new ObjectStorageError('TIMEOUT', 'Object storage request timed out')), this.bounds.timeoutMs)
    const done = Promise.resolve().then(() => this.execute(method, args, controller.signal, attrs))
    this.active.set(id, { controller, done })
    try { return await storageWait(done, controller.signal) }
    finally { clearTimeout(timer); this.active.delete(id) }
  }
  private async execute(method: string, args: unknown[], signal: AbortSignal, attrs: Record<string, string | number | boolean>) {
    if (signal.aborted) throw signal.reason
    const operation = (Object.hasOwn(storageOperations, method) ? storageOperations[method] : undefined)
    if (!operation || !this.limits.permissions.includes(operation)) throw new ObjectStorageError('NOT_GRANTED', 'Object storage operation is not granted')
    if (args.length !== 1) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid storage request arguments')
    const input = storageRecord(args[0], operation === 'upload' ? ['key', 'sizeBytes', 'contentType', 'expiresInSeconds', 'condition', 'contentMd5Base64'] : operation === 'download' ? ['key', 'expiresInSeconds', 'condition'] : ['key'])
    const relative = checkedObjectKey(input.key), key = this.prefix + relative
    if (Buffer.byteLength(key) > 1024) throw new ObjectStorageError('INVALID_ARGUMENT', 'Physical object key exceeds limit')
    attrs.keyDigest = createHash('sha256').update(relative).digest('hex')
    let value: unknown
    if (operation === 'stat') value = await this.provider.stat(key, signal)
    else if (operation === 'delete') {
      if (!this.provider.delete) throw new ObjectStorageError('NOT_GRANTED', 'Storage provider does not support deletion')
      value = await this.provider.delete(key, signal)
    }
    else {
      const ttl = storageInteger(input.expiresInSeconds, 1, 3600)
      attrs.expiresInSeconds = ttl
      if (ttl > this.limits.maxAccessTtlSeconds) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Object storage lifetime exceeds grant')
      if (operation === 'upload') {
        const sizeBytes = storageInteger(input.sizeBytes, 0, 1024 ** 3)
        attrs.sizeBytes = sizeBytes
        if (sizeBytes > this.limits.maxUploadBytes!) throw new ObjectStorageError('LIMIT_EXCEEDED', 'Object size exceeds grant')
        const condition = checkedUploadCondition(input.condition)
        const contentMd5Base64 = checkedContentMd5Base64(input.contentMd5Base64)
        if (condition && !this.limits.capabilities?.createOnlyUpload) throw new ObjectStorageError('UNSUPPORTED', 'Storage provider does not support create-only uploads')
        const access = await this.provider.createUploadAccess({ key, sizeBytes, contentType: checkedObjectContentType(input.contentType), expiresInSeconds: ttl, ...(condition ? { condition } : {}), ...(contentMd5Base64 ? { contentMd5Base64 } : {}) }, signal)
        try {
          if (JSON.stringify(checkedUploadCondition(access.condition)) !== JSON.stringify(condition)) throw new Error('condition mismatch')
        } catch { throw new ObjectStorageError('INTERNAL', 'Storage provider did not preserve the upload condition') }
        value = { ...access, key: relative }
      } else {
        const condition = checkedDownloadCondition(input.condition)
        if (condition && !this.limits.capabilities?.matchChangeTagDownload) throw new ObjectStorageError('UNSUPPORTED', 'Storage provider does not support change-tag-bound downloads')
        const access = await this.provider.createDownloadAccess({ key, expiresInSeconds: ttl, ...(condition ? { condition } : {}) }, signal)
        try {
          if (JSON.stringify(checkedDownloadCondition(access.condition)) !== JSON.stringify(condition)) throw new Error('condition mismatch')
        } catch { throw new ObjectStorageError('INTERNAL', 'Storage provider did not preserve the download condition') }
        value = { ...access, key: relative }
      }
    }
    if (signal.aborted) throw signal.reason
    return value
  }
  async drain(timeoutMs: number) {
    this.closing = true
    if (this.active.size) {
      const timeout = setTimeout(() => this.close(), timeoutMs)
      try { await Promise.allSettled([...this.active.values()].map(item => storageWait(item.done, item.controller.signal))) }
      finally { clearTimeout(timeout) }
    }
    this.close()
  }
  close() {
    this.closing = true
    for (const request of this.active.values()) request.controller.abort(new ObjectStorageError('CLOSING', 'Plugin object storage is closing'))
    this.release()
  }
}
