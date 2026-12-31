// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { rm } from 'node:fs/promises'
import { json, jsonBody } from '../../../shared/http/http.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { InstalledBundle } from '../../../shared/installation-contracts/bundle-installation.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { prepareLocalPlugin } from './local-plugin-package.js'

export interface LocalPluginBundlePort {
  installedReferences(): readonly InstalledBundle[]
  components(): ComponentState[]
  enable(id: string): Promise<ComponentState>
  disable(id: string): Promise<void>
  rollback(id: string): Promise<ComponentState>
  removeLocal(id: string): Promise<void>
  applyLocal(manifest: FeatureBundleManifest, artifactPath: string, local: { path: string }, expected?: InstalledBundle): Promise<ComponentState>
}

function projectLocalPlugins(bundles: LocalPluginBundlePort) {
  const components = bundles.components()
  return bundles.installedReferences().filter(entry => entry.local).map(entry => ({
    id: entry.current.manifest.id,
    version: entry.current.manifest.version,
    local: entry.local,
    enabled: entry.enabled,
    previousVersion: entry.previous?.manifest.version,
    component: components.find(component => component.id === entry.current.manifest.id),
  }))
}

export async function handleLocalPluginRoute(request: IncomingMessage, response: ServerResponse, url: URL, options: {
  bundles: LocalPluginBundlePort
  dataDir?: string
  onChanged(): void
  allComponents(): ComponentState[]
}): Promise<boolean> {
  const { bundles, dataDir, onChanged, allComponents } = options
  const respond = (status: number, value: unknown) => { json(response, status, value); return true }
  if (request.method === 'GET' && url.pathname === '/api/local-plugins') {
    return respond(200, { plugins: projectLocalPlugins(bundles) })
  }
  if (request.method === 'POST' && url.pathname === '/api/local-plugins/install') {
    if (!dataDir) return respond(503, { error: 'persistent local plugin storage is unavailable' })
    const input = await jsonBody<{ path?: unknown }>(request, 4096)
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.path !== 'string'
      || Object.keys(input).some(key => key !== 'path')) throw new Error('invalid local plugin installation request')
    const prepared = await prepareLocalPlugin({ sourcePath: input.path, root: dataDir })
    let component: ComponentState
    try {
      component = await bundles.applyLocal(prepared.manifest, prepared.bundleDirectory, { path: prepared.sourcePath })
    } finally {
      if (prepared.workspace) await rm(prepared.workspace, { recursive: true, force: true })
    }
    onChanged()
    return respond(200, { component, local: { path: prepared.sourcePath }, components: allComponents() })
  }
  const localAction = url.pathname.match(/^\/api\/local-plugins\/([a-z0-9][a-z0-9-]*)\/(enable|disable|rollback|reload|uninstall)$/)
  if (request.method === 'POST' && localAction) {
    const [, id, action] = localAction
    const existing = bundles.installedReferences().find(entry => entry.local && entry.current.manifest.id === id)
    if (!existing?.local) throw new Error('local plugin is not installed')
    if (action === 'enable') await bundles.enable(id)
    if (action === 'disable') await bundles.disable(id)
    if (action === 'rollback') await bundles.rollback(id)
    if (action === 'uninstall') await bundles.removeLocal(id)
    if (action === 'reload') {
      if (!dataDir) return respond(503, { error: 'persistent local plugin storage is unavailable' })
      const input = await jsonBody<{ watchedPath?: unknown }>(request, 4096)
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'watchedPath')) {
        throw new Error('invalid local plugin reload request')
      }
      if (input.watchedPath !== undefined && (!existing.enabled || input.watchedPath !== existing.local.path)) {
        throw new Error('watched local plugin is disabled or its source path has changed')
      }
      const prepared = await prepareLocalPlugin({ sourcePath: existing.local.path, root: dataDir })
      try {
        if (prepared.sourcePath !== existing.local.path) throw new Error('local plugin source path has changed')
        if (prepared.manifest.id !== id) throw new Error(`local plugin source changed id from ${id} to ${prepared.manifest.id}`)
        await bundles.applyLocal(prepared.manifest, prepared.bundleDirectory, { path: prepared.sourcePath }, existing)
      } finally {
        if (prepared.workspace) await rm(prepared.workspace, { recursive: true, force: true })
      }
    }
    onChanged()
    return respond(200, { plugins: projectLocalPlugins(bundles) })
  }
  return false
}
