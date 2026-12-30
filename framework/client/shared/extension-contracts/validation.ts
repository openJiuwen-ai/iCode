// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExtensionContributions, ExtensionManifest } from './extension-manifest.js'
import { validatePageNavigation, type PageNavigation } from '../../ui/src/contracts/navigation.js'
import { isSupportedUiApi, UI_NAVIGATION_API_VERSION } from '../../ui/src/contracts/ui.js'

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/
const HOST_APIS = new Set(['2', '3', '4', '5', '6'])
const PERMISSIONS = new Set(['client.state.read', 'action.invoke', 'navigation.open'])
function object(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message)
  return value as Record<string, unknown>
}

function safePath(value: unknown, label = 'path'): string {
  if (typeof value !== 'string' || !value || value.length > 256 || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..' || !/^[A-Za-z0-9._-]+$/.test(part))) {
    throw new Error(`invalid ${label}`)
  }
  return value
}

function pageContributions(value: unknown, uiApi: unknown): ExtensionContributions {
  const input = object(value, 'invalid extension contributions')
  const allowed = new Set(['pages', 'settings', 'commands'])
  if (Object.keys(input).some(key => !allowed.has(key))) throw new Error('unknown extension contribution')
  const result: ExtensionContributions = {}
  if (input.pages !== undefined) {
    if (!Array.isArray(input.pages) || input.pages.length > 20) throw new Error('invalid page contributions')
    const ids = new Set<string>()
    result.pages = input.pages.map(value => {
      const page = object(value, 'invalid page contribution')
      const navigationFields = ['groupId', 'icon', 'order', 'when']
      if (!ID.test(String(page.id)) || typeof page.title !== 'string' || !page.title || page.title.length > 80 || Object.keys(page).some(key => !['id', 'title', 'path', ...navigationFields].includes(key))) throw new Error('invalid page contribution')
      if (ids.has(String(page.id))) throw new Error('duplicate page contribution')
      ids.add(String(page.id))
      if (navigationFields.some(key => Object.hasOwn(page, key)) && uiApi !== UI_NAVIGATION_API_VERSION) throw new Error('Extension navigation metadata requires UI API 5')
      const navigation = Object.fromEntries(navigationFields.filter(key => page[key] !== undefined).map(key => [key, page[key]])) as PageNavigation
      validatePageNavigation(navigation)
      return { id: String(page.id), title: page.title, ...navigation, ...(page.path === undefined ? {} : { path: safePath(page.path, 'page path') }) }
    })
  }
  for (const field of ['settings', 'commands'] as const) {
    if (input[field] === undefined) continue
    if (!Array.isArray(input[field]) || input[field].length > 20) throw new Error(`invalid ${field} contributions`)
    result[field] = input[field].map(value => {
      const item = object(value, `invalid ${field} contribution`)
      if (!ID.test(String(item.id)) || typeof item.title !== 'string' || !item.title || item.title.length > 80 || Object.keys(item).some(key => !['id', 'title'].includes(key))) throw new Error(`invalid ${field} contribution`)
      return { id: String(item.id), title: item.title }
    })
  }
  return result
}

export function checkedExtensionManifest(value: unknown, expectedType?: ExtensionManifest['type']): ExtensionManifest {
  const input = object(value, 'invalid extension manifest')
  const allowed = new Set(['id', 'name', 'version', 'publisher', 'type', 'hostApi', 'uiApi', 'entry', 'bundle', 'permissions', 'contributions'])
  if (Object.keys(input).some(key => !allowed.has(key))) throw new Error('unknown extension manifest field')
  if (!ID.test(String(input.id)) || typeof input.name !== 'string' || !input.name || input.name.length > 100 || !VERSION.test(String(input.version)) || typeof input.publisher !== 'string' || !input.publisher || input.publisher.length > 100) throw new Error('invalid extension identity')
  if (!['native', 'h5', 'miniapp'].includes(String(input.type)) || expectedType && input.type !== expectedType || !HOST_APIS.has(String(input.hostApi))) throw new Error('invalid or incompatible extension type')
  if (input.uiApi !== undefined && (input.type === 'native' ? !isSupportedUiApi(input.uiApi) : input.uiApi !== UI_NAVIGATION_API_VERSION)) throw new Error('invalid or incompatible extension UI API')
  if (!Array.isArray(input.permissions) || input.permissions.length > 20 || input.permissions.some(item => typeof item !== 'string' || !PERMISSIONS.has(item)) || new Set(input.permissions).size !== input.permissions.length) throw new Error('invalid extension permissions')
  if (input.entry !== undefined && typeof input.entry !== 'string') throw new Error('invalid extension entry')
  if ((input.type === 'h5' || input.type === 'miniapp') && typeof input.entry !== 'string') throw new Error('extension entry is required')
  if (input.type === 'miniapp') safePath(input.entry, 'entry')
  if (input.type === 'native' && (!input.bundle || typeof input.bundle !== 'object')) throw new Error('native bundle is required')
  return {
    id: String(input.id), name: input.name, version: String(input.version), publisher: input.publisher,
    type: input.type as ExtensionManifest['type'], hostApi: String(input.hostApi),
    ...(input.uiApi === undefined ? {} : { uiApi: input.uiApi as ExtensionManifest['uiApi'] }),
    ...(input.entry === undefined ? {} : { entry: input.entry as string }),
    ...(input.bundle === undefined ? {} : { bundle: input.bundle as ExtensionManifest['bundle'] }),
    permissions: [...input.permissions] as string[], contributions: pageContributions(input.contributions, input.uiApi),
  }
}


export { ID, VERSION, HOST_APIS, object, safePath }
