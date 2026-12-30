// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedConfiguration, type SavedClientConfiguration } from '../../../shared/plugin-contracts/client-configuration.js'
import { createClientInstallationServices } from '../../plugins/src/installation-services.js'
import { createInstallationValidationHost } from '../../plugins/src/validation-host.js'
import { createPlatformUiHostCapabilitiesReader } from '../../installation/src/platform-component-store.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'

export interface ClientStartupConfigurationReader {
  read(input: { dataDir: string; businessUrl: string; nodeId: string; pending: boolean; validate: boolean }): Promise<SavedClientConfiguration | undefined>
}

export const clientStartupConfiguration: ClientStartupConfigurationReader = {
  async read(input) {
    try { await stat(join(input.dataDir, 'plugins/client-configuration/data/configuration.json')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    const inventoryFile = join(input.dataDir, 'native-inventory.json')
    await stat(inventoryFile)
    const context = new Context()
    const telemetry = setupTelemetry({ serviceName: 'client-startup' })
    telemetry.provide(context)
    const readUiHostCapabilities = createPlatformUiHostCapabilitiesReader(input.dataDir)
    const host = createInstallationValidationHost(context, { ...input, uiHostCapabilities: (uiApi, readOptions) => readUiHostCapabilities(uiApi, readOptions) }, createClientInstallationServices(join(input.dataDir, 'native-artifacts'), inventoryFile))
    try {
      await host.restore(undefined, false)
      const provider = host.installed().find(entry => entry.current.manifest.id === 'client-configuration')
      if (!provider?.enabled || provider.current.manifest.sourceKind !== 'teams') throw new Error('客户端配置插件不可用')
      await host.activateOnly(['client-configuration'])
      const component = host.components().find(item => item.id === 'client-configuration')
      if (!host.hasLoaded('client-configuration') || component?.health === 'critical') {
        throw new Error(component?.lastError ?? '客户端配置插件启动失败')
      }
      const result = await host.call('client-configuration', { action: input.validate ? 'prepare-startup' : 'read' }) as { saved?: unknown }
      if (!result || typeof result !== 'object') throw new Error('客户端配置插件返回了无效状态')
      return result.saved === undefined ? undefined : checkedConfiguration({ schema: 1, ...result.saved as object })
    } finally {
      try { await host.close() } finally { try { await context.fiber.dispose() } finally { await telemetry.shutdown() } }
    }
  },
}
