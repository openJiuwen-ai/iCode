// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PageNavigation } from './navigation.js'

export interface SlotContribution extends PageNavigation {
  id: string
  slot: 'page' | 'settings' | 'card' | 'startup' | 'region' | 'global-tool'
  title: string
  routeLifecycle?: 'retained'
  href?: string
  hostPage?: string
  hostTab?: string
  navigation?: 'hidden'
  region?: 'main' | 'additional'
  target?: string
  layout?: 'overview' | 'board' | 'catalog' | 'detail' | 'settings' | 'list'
  workspace?: 'full'
}
