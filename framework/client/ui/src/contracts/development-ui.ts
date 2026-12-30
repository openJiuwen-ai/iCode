// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiBundle } from './ui-bundle.js'

export interface DevelopmentUiPreview {
  id: string
  title: string
  entry: string
  exit: string
  routes: string[]
  bundles: UiBundle[]
}

export interface DevelopmentUiManifest {
  previews: DevelopmentUiPreview[]
}
