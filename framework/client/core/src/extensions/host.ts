// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { extname } from 'node:path'
import type { ExtensionManifest } from '../../../shared/extension-contracts/extension-manifest.js'
import { object, safePath } from '../../../shared/extension-contracts/validation.js'
import type { CustomExtensionInstallation, CustomExtensionRuntime, ExtensionView } from '../../../plugins/contracts/custom-extension.js'
import type { BundleHost } from '../../../plugins/src/bundle-host.js'
import type { BundleManifest } from '../../../../shared/plugin-contracts/bundle-manifest.js'

const BRIDGE_PROTOCOL = 'icode-teams'
const BRIDGE_VERSION = 1

export interface BridgeMessage {
  protocol: string
  version: number
  id: string
  method: string
  params: unknown
}

function nativeManifest(manifest: BundleManifest, packageName?: string): ExtensionManifest {
  const pages = (manifest.contributions ?? []).filter(item => item.slot === 'page').map(item => ({
    id: item.id, title: item.title,
    ...(item.groupId === undefined ? {} : { groupId: item.groupId }),
    ...(item.icon === undefined ? {} : { icon: item.icon }),
    ...(item.order === undefined ? {} : { order: item.order }),
    ...(item.when === undefined ? {} : { when: item.when }),
    ...(item.href ? { path: item.href.replace(/^\//, '') } : {}),
  }))
  return {
    id: manifest.id, name: pages[0]?.title ?? manifest.id, version: manifest.version, publisher: packageName ?? manifest.publisher ?? 'iCode Teams', type: 'native', hostApi: manifest.hostApi,
    ...(manifest.uiApi === undefined ? {} : { uiApi: manifest.uiApi }),
    bundle: { business: manifest.business, ui: manifest.ui, contract: manifest.contract }, permissions: [], contributions: { pages },
  }
}

function contentType(path: string): string {
  return ({ '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream'
}

export class CustomExtensionHost {
  private readonly installation: CustomExtensionInstallation

  constructor(private bundles: BundleHost, private options: { components(): Array<{ id: string; version: string; health: string }> }, createInstallation: (runtime: CustomExtensionRuntime) => CustomExtensionInstallation) {
    this.installation = createInstallation({
      refresh: () => { this.list() }, view: id => this.get(id),
      nativePersistent: bundles.persistent, nativeLoaded: id => bundles.loaded.has(id),
      enableNative: id => bundles.enable(id), applyNative: (manifest, artifactPath) => bundles.apply(manifest, artifactPath), disableNative: id => bundles.disable(id),
    })
  }

  restore(): Promise<void> { return this.installation.restore() }
  install(input: unknown): Promise<ExtensionView> { return this.installation.install(input) }
  enable(id: string): Promise<ExtensionView> { return this.installation.enable(id) }
  disable(id: string): Promise<ExtensionView> { return this.installation.disable(id) }
  checkUpdate(id: string): Promise<{ extension: ExtensionView; update: { available: boolean; version?: string } }> { return this.installation.checkUpdate(id) }
  update(id: string): Promise<ExtensionView> { return this.installation.update(id) }
  show(id: string, visible: boolean): Promise<ExtensionView> { return this.installation.setLifecycle(id, visible ? 'shown' : 'hidden') }

  list(): ExtensionView[] {
    const inventory = this.bundles.installedReferences()
    const runtime = new Map(this.bundles.components().map(component => [component.id, component]))
    const nativeIds = new Set([...inventory.map(entry => entry.current.manifest.id), ...this.bundles.loaded.keys()])
    for (const [id, item] of this.installation.entries()) if (this.bundles.persistent && item.native && !nativeIds.has(id)) this.installation.dropNative(id)
    for (const entry of inventory) {
      const manifest = entry.current.manifest
      const existing = this.installation.read(manifest.id)
      const component = runtime.get(manifest.id)!
      this.installation.projectNative(manifest.id, {
        manifest: nativeManifest(manifest, entry.market?.name),
        source: entry.market ? `npm:${entry.market.registry}${entry.market.name}` : entry.local ? `local:${entry.local.path}` : `release:${manifest.publisher ?? 'icode-teams'}`,
        origin: 'native',
        enabled: entry.enabled, health: component.health, ...(component.lastError ? { lastError: component.lastError } : {}),
        lifecycle: !entry.enabled ? 'unloaded' : this.bundles.loaded.has(manifest.id) ? existing?.lifecycle ?? 'active' : 'installed',
        native: { manifest, artifactPath: this.bundles.directory(entry.current.digest) },
      })
    }
    for (const [id, bundle] of this.bundles.loaded) {
      const existing = this.installation.read(id)
      if (!existing || existing.manifest.version !== bundle.manifest.version) {
        this.installation.projectNative(id, { manifest: nativeManifest(bundle.manifest), source: `release:${bundle.manifest.publisher ?? 'icode-teams'}`, origin: 'native', enabled: true, health: 'healthy', lifecycle: 'active', native: { manifest: bundle.manifest, artifactPath: bundle.directory } })
      } else {
        this.installation.projectNative(id, { ...existing, enabled: true, health: 'healthy', lifecycle: 'active' })
      }
    }
    const actual = runtime
    const inventoryById = new Map(inventory.map(entry => [entry.current.manifest.id, entry]))
    for (const item of this.installation.values()) {
      if (!item.native) continue
      const component = actual.get(item.manifest.id)
      const inv = inventoryById.get(item.manifest.id)
      const enabled = this.bundles.loaded.has(item.manifest.id) || inv?.enabled === true
      const lifecycle = !enabled ? 'unloaded' : this.bundles.loaded.has(item.manifest.id) ? (item.lifecycle === 'hidden' ? 'hidden' : 'active') : (component?.health === 'healthy' ? 'active' : 'installed')
      this.installation.projectNative(item.manifest.id, { ...item, enabled, health: component?.health ?? 'offline', lastError: component?.lastError, lifecycle })
    }
    return [...this.installation.values()].map(item => ({
      id: item.manifest.id, type: 'feature' as const, extensionType: item.manifest.type, name: item.manifest.name,
      version: item.manifest.version, publisher: item.manifest.publisher, source: item.source,
      permissions: [...item.manifest.permissions], enabled: item.enabled, health: item.health,
      ...(item.manifest.uiApi === undefined ? {} : { uiApi: item.manifest.uiApi }),
      ...(item.native ? { hostApi: item.native.manifest.hostApi, dependencies: actual.get(item.manifest.id)?.dependencies ?? item.native.manifest.dependencies ?? [] } : {}),
      ...(actual.get(item.manifest.id)?.installation ? { installation: actual.get(item.manifest.id)!.installation } : {}),
      ...(item.lastError ? { lastError: item.lastError } : {}), ...(item.entry ? { entry: item.entry } : {}),
      contributions: item.manifest.contributions, ...(item.lifecycle ? { lifecycle: item.lifecycle } : {}),
    })).sort((a, b) => a.id.localeCompare(b.id))
  }

  nativeApplied(manifest: BundleManifest, artifactPath: string): void {
    this.installation.projectNative(manifest.id, { manifest: nativeManifest(manifest), source: `release:${manifest.publisher ?? 'icode-teams'}`, origin: 'native', enabled: true, health: 'healthy', lifecycle: 'active', native: { manifest, artifactPath } })
  }

  get(id: string): ExtensionView {
    const item = this.list().find(item => item.id === id)
    if (!item) throw new Error(`extension ${id} is not installed`)
    return item
  }

  bridge(id: string, claimedOrigin: unknown, input: unknown): unknown {
    const extension = this.installation.read(id)
    if (!extension || !extension.enabled) throw new Error(`extension ${id} is not enabled`)
    if (claimedOrigin !== extension.origin) throw new Error('extension origin mismatch')
    const message = object(input, 'invalid bridge message')
    if (message.protocol !== BRIDGE_PROTOCOL || message.version !== BRIDGE_VERSION || typeof message.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(message.id) || typeof message.method !== 'string') throw new Error('invalid bridge envelope')
    if (Object.keys(message).some(key => !['protocol', 'version', 'id', 'method', 'params'].includes(key))) throw new Error('unknown bridge envelope field')
    const method = message.method
    if (!extension.manifest.permissions.includes(method)) throw new Error('extension method is not permitted')
    const params = object(message.params, 'invalid bridge params')
    let result: unknown
    if (method === 'client.state.read') {
      if (Object.keys(params).length) throw new Error('client.state.read takes no parameters')
      const components = new Map([...this.options.components(), ...this.list()].map(({ id, version, health }) => [id, { id, version, health }]))
      result = { connected: true, components: [...components.values()] }
    } else if (method === 'action.invoke') {
      if (params.action !== 'sample.echo' || Object.keys(params).some(key => !['action', 'input'].includes(key)) || params.input !== undefined && (typeof params.input !== 'string' || params.input.length > 256)) throw new Error('invalid action.invoke params')
      result = { ok: true, output: params.input ?? '' }
    } else if (method === 'navigation.open') {
      if (!['agent-workbench', 'extensions'].includes(String(params.target)) || Object.keys(params).some(key => key !== 'target')) throw new Error('invalid navigation.open params')
      result = { intent: params.target }
    } else {
      throw new Error('unknown bridge method')
    }
    return { protocol: BRIDGE_PROTOCOL, version: BRIDGE_VERSION, id: message.id, result }
  }

  resource(id: string, path: string): { body: Buffer, contentType: string } | undefined {
    const item = this.installation.read(id)
    if (!item?.enabled || item.manifest.type !== 'miniapp') return
    const checked = safePath(path, 'resource path')
    const source = item.files?.[checked]
    return source === undefined ? undefined : { body: Buffer.from(source), contentType: contentType(checked) }
  }
}
