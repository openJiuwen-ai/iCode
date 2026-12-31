// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { ClientInstallationServices } from '../contracts/installation.js'
import { BundleHost,type UiHostCapabilities } from './bundle-host.js'

export function createInstallationValidationHost(context: Context, options: { dataDir: string; businessUrl: string; nodeId: string; pending: boolean; uiHostCapabilities?: UiHostCapabilities }, installations: ClientInstallationServices) {
  const host = new BundleHost(context, installations, createPluginIsolationObservation, 5_000, options.businessUrl, {
    nodeId: options.nodeId, ...(options.pending ? { pending: true } : {}),
    async bind() { throw new Error('device binding is not allowed during installation') },
  }, 30_000, 'installation-validation', options.uiHostCapabilities)
  return {
    setBuiltinResources: (resources: Parameters<BundleHost['setBuiltinResources']>[0]) => host.setBuiltinResources(resources),
    restore: (file: string | undefined, activate: boolean) => host.restore(file, activate),
    applyRelease: (release: Parameters<BundleHost['applyRelease']>[0], key: string, signal: AbortSignal | undefined, transactionId: string, bytes: Buffer) => host.applyRelease(release, key, signal, transactionId, bytes),
    installed: () => host.installed(),
    disable: (id: string) => host.disable(id),
    async activateOnly(ids: string[]): Promise<void> {
      const installed = new Map(host.installed().map(entry => [entry.current.manifest.id, entry]))
      const selected = new Set<string>()
      const visit = (id: string) => {
        if (selected.has(id)) return
        const entry = installed.get(id)
        if (!entry?.enabled) throw new Error(`startup plugin is unavailable: ${id}`)
        selected.add(id)
        for (const dependency of entry.current.manifest.dependencies ?? []) if ((!dependency.host || dependency.host === 'core') && !isClientPlatformId(dependency.componentId)) visit(dependency.componentId)
      }
      for (const id of ids) visit(id)
      await host.activateRestored({ deferred: new Set([...installed.keys()].filter(id => !selected.has(id) || host.loaded.has(id))), rejected: new Map(), includeOnDemand: true })
    },
    call: (id: string, input: unknown) => host.call(id, input),
    hasLoaded: (id: string) => host.loaded.has(id),
    apply: (manifest: Parameters<BundleHost['apply']>[0], path: string) => host.apply(manifest, path),
    async verifyLoadedHealth(): Promise<void> {
      for (const plugin of host.loaded.values()) if (await plugin.service.health() !== true) throw new Error(`install plugin health failed: ${plugin.manifest.id}`)
    },
    components: () => host.components(),
    close: () => host.close(),
  }
}
