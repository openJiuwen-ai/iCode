// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObjectStorageDeclaration } from './object-storage.js'

export type ObsCredentialsConfig =
  | { type: 'ecs-agency'; metadataApi: 'openstack' | 'imds-v2' }
  | { type: 'ak-sk-file'; file: string }

export interface FsStoreConfig { provider: 'fs'; root: string; basePrefix: string }

export type ObsConditionalAccess = { protocol: 's3-v4' | 'obs-post-s3-v4'; region: string } & (
  | { probePrefix: string; downloadProbe?: never }
  | { probePrefix?: never; downloadProbe: { key: string; sizeBytes: number; sha256: string } }
)

export type ObjectStorageTransferMode = 'direct' | 'proxy'

export interface ObsStoreConfig {
  provider: 'huawei-obs'; endpoint: string; bucket: string; basePrefix: string
  credentials: ObsCredentialsConfig
  pathStyle?: false
  conditionalAccess?: ObsConditionalAccess
  transferMode?: ObjectStorageTransferMode
}
export type ObjectStorageBinding = Omit<ObjectStorageDeclaration, 'requiredCapabilities'> & { store: string; transferMode?: ObjectStorageTransferMode }
export interface ObjectStorageConfig {
  schemaVersion: 1
  stores: Record<string, ObsStoreConfig | FsStoreConfig>
  bindings: Record<string, ObjectStorageBinding>
}
