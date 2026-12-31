// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleManifest } from '../plugin-contracts/bundle-manifest.js'

export interface BundleRevision {
  manifest: BundleManifest
  digest: string
  sourceSha256?: string
}

export interface PreparedBundleRelease extends BundleRevision {
  sourceSha256: string
}

export interface InstalledBundle {
  current: BundleRevision
  previous?: BundleRevision
  enabled: boolean
  market?: { name: string; registry: string }
  local?: { path: string }
  operationId?: string
}
