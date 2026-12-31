// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureBundleManifest } from './declarations.js'

export interface BundleManifest extends FeatureBundleManifest {
  contract: string
}


export function bundleFiles(manifest: BundleManifest): string[] {
  return [manifest.business, manifest.contract, ...(manifest.ui === undefined ? [] : [manifest.ui]), ...(manifest.assets ?? [])]
}
