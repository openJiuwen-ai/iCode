// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseSource } from './releases.js'
import type { NpmArtifactRef, LegacyNpmLock } from './artifacts.js'
import type { ClientInstallPlatform } from './client-install.js'

export interface CombinationMember {
  npmArtifact?: NpmArtifactRef
  componentId: string
  version: string
  sha256: string
  metadataSha256: string
  source: ReleaseSource
  builtAt: string
  hostApi: string
  dependencies: Array<{ componentId: string; range: string; host?: 'core' | 'service' | 'resource'; optional?: true }>
  publicationBatch?: string
}

export interface ReleaseCombination {
  npmLocks?: LegacyNpmLock[]
  schemaVersion: 1 | 2
  id: string
  channel?: 'test' | 'prod'
  source: ReleaseSource
  baselineId?: string
  version?: string
  product?: { role: 'client' | 'server'; requiredComponentIds: string[]; materials?: CombinationMember[]; assemblyInputSha256?: string }
  scope: string
  operationKey: string
  projectDefault: boolean
  createdAt: string
  members: CombinationMember[]
  runtimes: Array<{ componentId: 'chrys-engine'; platform: ClientInstallPlatform; version: string; fileName: string; size: number; sha256: string }>
}
