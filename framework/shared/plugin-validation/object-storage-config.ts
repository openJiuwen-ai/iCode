// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObjectStorageBinding, ObjectStorageConfig, ObsCredentialsConfig, ObsStoreConfig, FsStoreConfig } from '../plugin-contracts/object-storage-deployment.js'
import { ObjectStorageError, type ObjectStorageCapabilities } from '../plugin-contracts/object-storage.js'
import { acceptsObsEndpoint } from './obs-endpoint-policy.js'
import { checkedObjectKey, checkedObjectStorageDeclaration, checkedTransferMode, storageRecord } from './object-storage.js'

export function configuredStoreCapabilities(store: ObsStoreConfig | FsStoreConfig): ObjectStorageCapabilities {
  if (store.provider === 'fs') return { createOnlyUpload: true, matchChangeTagDownload: true }
  if (!store.conditionalAccess) return { createOnlyUpload: false, matchChangeTagDownload: false }
  if (store.conditionalAccess.downloadProbe !== undefined) return { createOnlyUpload: false, matchChangeTagDownload: true }
  return { createOnlyUpload: true, matchChangeTagDownload: true }
}

const id = /^[a-z0-9][a-z0-9-]{0,127}$/
const fsRootIdentity = (root: string): string => {
  const windows = /^[A-Za-z]:[\\/]/.test(root)
  const path = (windows ? root.replace(/\\/g, '/').toLowerCase() : root).replace(/\/+/g, '/')
  return path.replace(/\/$/, '') || '/'
}
export function checkedObsCredentialFile(value: unknown): string {
  const windows = typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value)
  if (typeof value !== 'string' || !(windows || value.startsWith('/')) || /[\x00-\x1f]/.test(value)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS credential file path')
  const relative = value.slice(windows ? 3 : 1)
  if (!relative || relative.includes(':') || relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS credential file path')
  return value
}
function checkedCredentials(value: unknown): ObsCredentialsConfig {
  const fields = storageRecord(value, ['type', 'metadataApi', 'file'])
  if (fields.type === 'ecs-agency') {
    const credentials = storageRecord(value, ['type', 'metadataApi'])
    if (!['openstack', 'imds-v2'].includes(String(credentials.metadataApi))) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS metadata API')
    return { type: 'ecs-agency', metadataApi: credentials.metadataApi as 'openstack' | 'imds-v2' }
  }
  if (fields.type === 'ak-sk-file') {
    const credentials = storageRecord(value, ['type', 'file'])
    return { type: 'ak-sk-file', file: checkedObsCredentialFile(credentials.file) }
  }
  throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS credential source')
}
export function checkedObsAddress(endpoint: unknown, bucket: unknown, pathStyle: unknown): Pick<ObsStoreConfig, 'endpoint' | 'bucket' | 'pathStyle'> {
  if (typeof endpoint !== 'string' || typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
    || !acceptsObsEndpoint(endpoint, pathStyle)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS store configuration')
  return { endpoint, bucket, ...(pathStyle ? { pathStyle } : {}) }
}

export function checkedObjectStorageConfig(value: unknown): ObjectStorageConfig {
  const config = storageRecord(value, ['schemaVersion', 'stores', 'bindings'])
  if (config.schemaVersion !== 1) throw new ObjectStorageError('INVALID_ARGUMENT', 'Unsupported object storage configuration')
  const map = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !id.test(key))) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid storage configuration map')
    return Object.entries(value)
  }
  const stores = Object.fromEntries(map(config.stores).map(([name, raw]) => {
    const fields = storageRecord(raw, ['provider', 'endpoint', 'bucket', 'basePrefix', 'credentials', 'root', 'pathStyle', 'conditionalAccess', 'transferMode'])
    if (fields.provider === 'fs') {
      const item = storageRecord(raw, ['provider', 'root', 'basePrefix'])
      if (typeof item.root !== 'string' || !(/^(?:\/|[A-Za-z]:[\\/])/.test(item.root)) || /[\x00-\x1f]/.test(item.root) || item.root.split(/[\\/]/).some(part => part === '.' || part === '..')
        || typeof item.basePrefix !== 'string' || !item.basePrefix.endsWith('/')) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid filesystem store configuration')
      checkedObjectKey(item.basePrefix.slice(0, -1))
      return [name, { provider: 'fs', root: item.root, basePrefix: item.basePrefix } as FsStoreConfig]
    }
    const item = storageRecord(raw, ['provider', 'endpoint', 'bucket', 'basePrefix', 'credentials', 'pathStyle', 'conditionalAccess', 'transferMode'])
    const address = checkedObsAddress(item.endpoint, item.bucket, item.pathStyle)
    if (item.provider !== 'huawei-obs' || typeof item.basePrefix !== 'string' || !item.basePrefix.endsWith('/')) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid OBS store configuration')
    checkedObjectKey(item.basePrefix.slice(0, -1))
    const credentials = checkedCredentials(item.credentials)
    let conditionalAccess: ObsStoreConfig['conditionalAccess']
    if (item.conditionalAccess !== undefined) {
      const selected = storageRecord(item.conditionalAccess, ['protocol', 'region', 'probePrefix', 'downloadProbe'])
      if ((selected.protocol !== 's3-v4' && selected.protocol !== 'obs-post-s3-v4') || typeof selected.region !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(selected.region)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Conditional access requires an explicit S3 protocol and region')
      if (selected.protocol === 'obs-post-s3-v4' && (address.pathStyle || selected.downloadProbe !== undefined)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Native OBS POST requires virtual-hosted access and an owned probe prefix')
      if (selected.downloadProbe !== undefined) {
        const probe = storageRecord(selected.downloadProbe, ['key', 'sizeBytes', 'sha256'])
        if (selected.probePrefix !== undefined || typeof probe.key !== 'string' || !probe.key.startsWith(item.basePrefix) || probe.key.endsWith('/') || !Number.isSafeInteger(probe.sizeBytes) || Number(probe.sizeBytes) < 1 || Number(probe.sizeBytes) > 65536 || typeof probe.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(probe.sha256)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Conditional download verification requires one owned bounded object and its SHA256')
        checkedObjectKey(probe.key)
        conditionalAccess = { protocol: 's3-v4', region: selected.region, downloadProbe: { key: probe.key, sizeBytes: Number(probe.sizeBytes), sha256: probe.sha256 } }
      } else {
        if (typeof selected.probePrefix !== 'string' || !selected.probePrefix.startsWith(item.basePrefix) || selected.probePrefix === item.basePrefix || !selected.probePrefix.endsWith('/')) throw new ObjectStorageError('INVALID_ARGUMENT', 'Conditional access requires an owned probe prefix')
        checkedObjectKey(selected.probePrefix.slice(0, -1))
        conditionalAccess = { protocol: selected.protocol, region: selected.region, probePrefix: selected.probePrefix }
      }
    }
    const transferMode = checkedTransferMode(item.transferMode)
    return [name, { provider: 'huawei-obs', ...address, basePrefix: item.basePrefix,
      credentials, ...(conditionalAccess ? { conditionalAccess } : {}), ...(transferMode ? { transferMode } : {}) } as ObsStoreConfig]
  }))
  const bindings = Object.fromEntries(map(config.bindings).map(([componentId, raw]) => {
    const binding = storageRecord(raw, ['store', 'permissions', 'maxUploadBytes', 'maxAccessTtlSeconds', 'transferMode'])
    if (typeof binding.store !== 'string' || !Object.hasOwn(stores, binding.store)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Storage binding references an unknown store')
    const { store, transferMode: rawTransferMode, ...declaration } = binding
    const transferMode = checkedTransferMode(rawTransferMode)
    if (transferMode === 'direct' && stores[store].provider === 'fs') throw new ObjectStorageError('INVALID_ARGUMENT', 'Filesystem storage cannot use direct transferMode')
    const { requiredCapabilities: _ignored, ...grant } = checkedObjectStorageDeclaration(declaration)
    if (new TextEncoder().encode(stores[store].basePrefix + componentId + '/').length >= 1024) throw new ObjectStorageError('INVALID_ARGUMENT', 'Storage prefix is too long')
    return [componentId, { ...grant, store, ...(transferMode ? { transferMode } : {}) } as ObjectStorageBinding]
  }))
  const spaces = Object.entries(bindings).map(([component, binding]) => ({
    store: stores[binding.store], prefix: stores[binding.store].basePrefix + component + '/',
  }))
  for (let a = 0; a < spaces.length; a++) for (let b = a + 1; b < spaces.length; b++) {
    const left = spaces[a], right = spaces[b]
    if (((left.store.provider === 'huawei-obs' && right.store.provider === 'huawei-obs' && left.store.endpoint === right.store.endpoint && left.store.bucket === right.store.bucket)
      || (left.store.provider === 'fs' && right.store.provider === 'fs' && fsRootIdentity(left.store.root) === fsRootIdentity(right.store.root)))
      && (left.prefix.startsWith(right.prefix) || right.prefix.startsWith(left.prefix))) throw new ObjectStorageError('INVALID_ARGUMENT', 'Overlapping plugin object storage spaces')
  }
  return { schemaVersion: 1, stores, bindings }
}
