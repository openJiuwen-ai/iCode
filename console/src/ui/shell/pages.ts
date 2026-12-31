// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ControlView } from './navigation.js'

export type ControlPageRenderer = 'legacy' | 'react'

export interface ControlPage {
  view: ControlView
  label: string
  renderer: ControlPageRenderer
}

export const controlPages: readonly ControlPage[] = [
  { view: 'clients', label: '客户端', renderer: 'react' },
  { view: 'server', label: '服务端', renderer: 'react' },
  { view: 'diagnostics', label: '问题中心', renderer: 'react' },
  { view: 'agents', label: 'Agent 资产', renderer: 'react' },
  { view: 'business', label: '组件发布', renderer: 'react' },
  { view: 'dependencies', label: '组件依赖', renderer: 'react' },
  { view: 'versions', label: '版本对照', renderer: 'react' },
]

const pagesByView = new Map(controlPages.map(page => [page.view, page]))

export function controlPage(view: ControlView): ControlPage {
  const page = pagesByView.get(view)
  if (!page) throw new Error(`unknown Control page: ${view}`)
  return page
}
