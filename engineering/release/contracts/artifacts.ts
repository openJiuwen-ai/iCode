// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface NpmArtifactRef {
  registry: string
  name: string
  version: string
  integrity: string
  tarball: string
  releaseFormat?: 2
  description?: { sha256: string; size: number }
}

export interface FrozenNpmLock {
  schemaVersion: 1
  host: 'core' | 'service'
  pnpmVersion: '11.19.0'
  roots: NpmArtifactRef[]
  lockfile: string
  sha256: string
}

export interface ReleaseWithdrawal {
  componentId: string
  version: string
  channel: 'test' | 'prod'
  reason: string
  at: string
}
