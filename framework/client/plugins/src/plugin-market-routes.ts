// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { rm } from 'node:fs/promises'
import { json, jsonBody } from '../../../shared/http/http.js'
import type { ClientDeviceManagement } from '../../../shared/plugin-contracts/client-service.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { InstalledBundle } from '../../../shared/installation-contracts/bundle-installation.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { npmPluginVersions, prepareNpmPlugin, publishNpmPlugin } from './npm-plugin-package.js'

export interface MarketBundlePort {
  call(id: string, input: unknown): Promise<unknown>
  installed(): InstalledBundle[]
  installedReferences(): readonly InstalledBundle[]
  components(): ComponentState[]
  enable(id: string): Promise<ComponentState>
  disable(id: string): Promise<void>
  rollback(id: string): Promise<ComponentState>
  removeMarket(id: string): Promise<void>
  applyMarket(manifest: FeatureBundleManifest, artifactPath: string, market: { name: string; registry: string }): Promise<ComponentState>
}

async function pluginTarball(request: IncomingMessage): Promise<Buffer> {
  if (request.headers['content-type'] !== 'application/octet-stream') throw new Error('npm pack tarball content type required')
  if (Number(request.headers['content-length'] ?? 0) > 200 * 1024 * 1024) throw new Error(`npm plugin package ${request.headers['content-length']} bytes exceeds page upload limit 209715200 bytes`)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 200 * 1024 * 1024) throw new Error(`npm plugin package ${size} bytes exceeds page upload limit 209715200 bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, size)
}

export async function handlePluginMarketRoute(request: IncomingMessage, response: ServerResponse, url: URL, options: {
  device?: ClientDeviceManagement
  account: { status(): Promise<unknown>; marketCredential(): Promise<unknown> }
  bundles: MarketBundlePort
  nodeId?: string
  dataDir?: string
  onChanged(): void
  allComponents(): ComponentState[]
}): Promise<boolean> {
  const { device, account, bundles, nodeId, dataDir, onChanged, allComponents } = options
  const respond = (status: number, value: unknown) => { json(response, status, value); return true }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market') {
            if (!device?.pluginMarket) return respond( 503, { error: 'verified plugin market is unavailable' })
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown; entries?: unknown }
            const status = await account.status() as { account?: { userId?: string } | null }
            if (market.nodeId !== nodeId || !status.account || status.account.userId !== market.accountUserId || !Array.isArray(market.entries)) throw new Error('plugin market is not bound to the local account')
            return respond( 200, market)
          }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market/credential') {
            if (!device?.pluginMarket) return respond( 503, { error: 'verified plugin market is unavailable' })
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown }
            const session = await account.marketCredential() as { userId?: string; accessToken?: string }
            if (market.nodeId !== nodeId || market.accountUserId !== session.userId || typeof session.accessToken !== 'string'
              || typeof market.registry !== 'string') throw new Error('business npm token is not bound to the local device account')
            return respond( 200, { registry: market.registry, userId: session.userId, accessToken: session.accessToken })
          }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market/versions') {
            if (!device?.pluginMarket) return respond( 503, { error: 'verified plugin market is unavailable' })
            const name = url.searchParams.get('name')
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown; entries?: Array<{ name?: string }> }
            const session = await account.marketCredential() as { userId?: string; accessToken?: string }
            if (!name || market.nodeId !== nodeId || market.accountUserId !== session.userId || typeof session.accessToken !== 'string'
              || typeof market.registry !== 'string' || !market.entries?.some(entry => entry.name === name)) throw new Error('npm plugin is not available to the current account')
            return respond( 200, { name, versions: await npmPluginVersions(name, market.registry, session.accessToken) })
          }
          if (request.method === 'POST' && ['/api/plugin-market/subscribe', '/api/plugin-market/unsubscribe'].includes(url.pathname)) {
            if (!device?.pluginSubscription || !device.pluginMarket) return respond( 503, { error: 'verified plugin subscription is unavailable' })
            const input = await jsonBody<{ name?: unknown }>(request, 1024)
            if (!input || typeof input.name !== 'string' || Object.keys(input).length !== 1) throw new Error('invalid plugin subscription request')
            const market = await device.pluginMarket() as { accountUserId?: unknown }
            const status = await account.status() as { account?: { userId?: string } | null }
            if (!status.account || status.account.userId !== market.accountUserId) throw new Error('plugin subscription is not bound to the local account')
            return respond( 200, { result: await device.pluginSubscription(input.name, url.pathname.endsWith('/subscribe')) })
          }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market/installed') {
            return respond( 200, { plugins: bundles.installedReferences().filter(entry => entry.market).map(entry => ({
              id: entry.current.manifest.id, version: entry.current.manifest.version, market: entry.market,
              enabled: entry.enabled, previousVersion: entry.previous?.manifest.version,
              component: bundles.components().find(component => component.id === entry.current.manifest.id),
            })) })
          }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market/publications') {
            if (!device?.pluginPublications) return respond( 503, { error: 'verified plugin publications are unavailable' })
            return respond( 200, await device.pluginPublications())
          }
          if (request.method === 'GET' && url.pathname === '/api/plugin-market/publisher-groups') {
            if (!device?.pluginPublisherGroups) return respond( 503, { error: 'publisher groups are unavailable' })
            return respond( 200, await device.pluginPublisherGroups())
          }
          if (request.method === 'POST' && ['/api/plugin-market/register', '/api/plugin-market/withdraw'].includes(url.pathname)) {
            if (!device?.pluginMarket || !device.registerPlugin || !device.withdrawPlugin) return respond( 503, { error: 'verified plugin publication is unavailable' })
            const input = await jsonBody<Record<string, unknown>>(request, 4096)
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid plugin publication request')
            if (url.pathname.endsWith('/withdraw') && (typeof input.name !== 'string' || Object.keys(input).length !== 1)) throw new Error('invalid plugin withdrawal request')
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown }
            const session = await account.marketCredential() as { userId?: string; accessToken?: string }
            if (market.nodeId !== nodeId || market.accountUserId !== session.userId || typeof session.accessToken !== 'string') throw new Error('plugin publication is not bound to the local account')
            const result = url.pathname.endsWith('/register')
              ? await device.registerPlugin(session.accessToken, input)
              : await device.withdrawPlugin(session.accessToken, input.name as string)
            return respond( 200, result)
          }
          if (request.method === 'POST' && url.pathname === '/api/plugin-market/publish') {
            if (!device?.pluginMarket) return respond( 503, { error: 'verified plugin publication is unavailable' })
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown }
            const session = await account.marketCredential() as { userId?: string; accessToken?: string }
            if (market.nodeId !== nodeId || market.accountUserId !== session.userId || typeof session.accessToken !== 'string'
              || typeof market.registry !== 'string') throw new Error('plugin publication is not bound to the local account')
            const bytes = await pluginTarball(request)
            return respond( 200, { npm: await publishNpmPlugin(bytes, market.registry, session.accessToken) })
          }
          const marketAction = url.pathname.match(/^\/api\/plugin-market\/([a-z0-9][a-z0-9-]*)\/(enable|disable|uninstall|rollback)$/)
          if (request.method === 'POST' && marketAction) {
            const [, id, action] = marketAction
            if (!bundles.installedReferences().some(entry => entry.market && entry.current.manifest.id === id)) throw new Error('npm plugin is not installed')
            if (action === 'enable') await bundles.enable(id)
            if (action === 'disable') await bundles.disable(id)
            if (action === 'rollback') await bundles.rollback(id)
            if (action === 'uninstall') await bundles.removeMarket(id)
            onChanged()
            return respond( 200, { plugins: bundles.installedReferences().filter(entry => entry.market).map(entry => ({
              id: entry.current.manifest.id, version: entry.current.manifest.version, market: entry.market,
              enabled: entry.enabled, previousVersion: entry.previous?.manifest.version,
              component: bundles.components().find(component => component.id === entry.current.manifest.id),
            })) })
          }
          if (request.method === 'POST' && url.pathname === '/api/plugin-market/install') {
            if (!device?.pluginMarket || !dataDir) return respond( 503, { error: 'persistent plugin market is unavailable' })
            const input = await jsonBody<{ name?: unknown; version?: unknown; registry?: unknown }>(request, 4096)
            if (!input || typeof input.name !== 'string' || typeof input.version !== 'string' || typeof input.registry !== 'string'
              || Object.keys(input).some(key => !['name', 'version', 'registry'].includes(key))) throw new Error('invalid npm plugin installation request')
            const market = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown; entries?: Array<{ name?: string }> }
            const session = await account.marketCredential() as { userId?: string; accessToken?: string }
            if (!nodeId || market.nodeId !== nodeId || typeof session.userId !== 'string' || !session.userId || session.userId !== market.accountUserId || typeof session.accessToken !== 'string'
              || market.registry !== input.registry || !market.entries?.some(entry => entry.name === input.name)) throw new Error('npm plugin is not available to the current device account')
            const prepared = await prepareNpmPlugin({ name: input.name, version: input.version, registry: input.registry,
              token: session.accessToken, root: dataDir })
            let component: ComponentState
            try {
              const latest = await device.pluginMarket() as { nodeId?: unknown; accountUserId?: unknown; registry?: unknown; entries?: Array<{ name?: string }> }
              const status = await account.status() as { account?: { userId?: string } | null }
              if (status.account?.userId !== session.userId || latest.nodeId !== nodeId || latest.accountUserId !== session.userId || latest.registry !== input.registry
                || !latest.entries?.some(entry => entry.name === input.name)) throw new Error('npm plugin market audience changed during installation')
              component = await bundles.applyMarket(prepared.manifest, prepared.bundleDirectory, { name: prepared.packageName, registry: input.registry })
            } finally { await rm(prepared.workspace, { recursive: true, force: true }) }
            onChanged()
            return respond( 200, { component, components: allComponents() })
          }
  return false
}
