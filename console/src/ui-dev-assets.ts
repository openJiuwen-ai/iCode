// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { buildControlBrowserAssets } from '../../engineering/release/build/browser.js'
import { createControlAssets } from './ui-assets.js'

export async function buildDevelopmentControlAssets() {
  const built = await buildControlBrowserAssets()
  return createControlAssets(built.manifest, built.files)
}
