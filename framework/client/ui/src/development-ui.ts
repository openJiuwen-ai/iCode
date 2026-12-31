// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DevelopmentUiPreview } from './contracts/development-ui.js'
import type { UiBundle } from './contracts/ui-bundle.js'
import { declaresUiContributions, isSupportedUiApi } from './contracts/ui.js'
import { validateUiContribution } from './contracts/ui-contributions.js'
import { validateUiExtensions } from './contracts/ui-state.js'
import { navigationLocation } from './ui-navigation.js'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.trim() === value
const identity = (value: unknown): value is string => text(value) && /^[a-z0-9][a-z0-9._-]*$/.test(value)
const route = (value: unknown): value is string => text(value) && !/[?#\s\\]/.test(value) && !value.startsWith('/') && value.split('/').every(part => !!part && !['.', '..'].includes(part))
function hash(value: unknown): string {
  if (!text(value) || !value.startsWith('#') || !route(navigationLocation(value).path)) throw new Error('开发预览入口必须是本地页面路由')
  return navigationLocation(value).path
}

export function selectDevelopmentUiPreview(value: unknown, id: string): DevelopmentUiPreview {
  if (!record(value) || Object.keys(value).some(key => key !== 'previews') || !Array.isArray(value.previews) || !value.previews.length) throw new Error('开发预览声明格式错误')
  const ids = new Set<string>()
  for (const preview of value.previews) {
    if (!record(preview) || Object.keys(preview).some(key => !['id', 'title', 'entry', 'exit', 'routes', 'bundles'].includes(key)) || !identity(preview.id) || !text(preview.title)) throw new Error('开发预览标识或标题无效')
    if (ids.has(preview.id)) throw new Error(`开发预览标识重复：${preview.id}`)
    ids.add(preview.id)
    if (!Array.isArray(preview.routes) || !preview.routes.length || !preview.routes.every(route) || new Set(preview.routes).size !== preview.routes.length) throw new Error('开发预览路由范围无效')
    if (!preview.routes.includes(hash(preview.entry)) || preview.routes.includes(hash(preview.exit))) throw new Error('开发预览入口必须在预览范围内，退出入口必须在范围外')
    if (!Array.isArray(preview.bundles) || !preview.bundles.length) throw new Error('开发预览必须声明 UI 资源')
    const bundles = new Set<string>()
    for (const bundle of preview.bundles) {
      if (!record(bundle) || Object.keys(bundle).some(key => !['id', 'version', 'module', 'uiApi', 'contributions', 'uiExtensions'].includes(key)) || !identity(bundle.id) || !text(bundle.version) || !text(bundle.module)) throw new Error('开发预览 UI 资源声明无效')
      if (bundles.has(bundle.id)) throw new Error(`开发预览 UI 资源重复：${bundle.id}`)
      bundles.add(bundle.id)
      if (!bundle.module.startsWith('/development-ui/') || /[\\#\s]/.test(bundle.module) || bundle.module.split('?')[0].split('/').some(part => ['.', '..'].includes(decodeURIComponent(part)))) throw new Error('开发预览 UI 资源必须由本机 development-ui 提供')
      if (bundle.uiApi !== undefined && !isSupportedUiApi(bundle.uiApi)) throw new Error('开发预览 UI API 不受支持')
      if (declaresUiContributions(bundle.uiApi) && !Array.isArray(bundle.contributions) || bundle.contributions !== undefined && !Array.isArray(bundle.contributions)) throw new Error('开发预览 UI 贡献声明无效')
      const contributions = new Set<string>()
      for (const item of bundle.contributions ?? []) {
        validateUiContribution(item, bundle.uiApi)
        if (contributions.has(item.id)) throw new Error(`开发预览 UI 贡献重复：${item.id}`)
        contributions.add(item.id)
      }
      validateUiExtensions(bundle.id, bundle.uiApi, bundle.uiExtensions)
    }
  }
  const preview = value.previews.find(preview => preview.id === id)
  if (!preview) throw new Error(`开发预览未声明：${id}`)
  return preview as DevelopmentUiPreview
}

export function developmentUiMode(preview: DevelopmentUiPreview | undefined, path: string, attempt: number): string {
  return preview?.routes.includes(path) ? `${preview.id}:${attempt}` : 'installed'
}

export function developmentUiBundles(installed: UiBundle[], preview: DevelopmentUiPreview, attempt: number): UiBundle[] {
  const replacements = new Set(preview.bundles.map(bundle => bundle.id))
  const selected = preview.bundles.map(bundle => {
    if (!attempt) return bundle
    const module = new URL(bundle.module, 'http://development.invalid')
    module.searchParams.set('development-retry', String(attempt))
    return { ...bundle, module: module.pathname + module.search }
  })
  return [...installed.filter(bundle => !replacements.has(bundle.id)), ...selected]
}
