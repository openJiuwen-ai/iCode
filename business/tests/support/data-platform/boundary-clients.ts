// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CodeAttributionService } from '../../../domain/code-attribution/src/client/index.js'
import type { DataPlatformService } from '../../../domain/data-platform/src/client/index.js'

interface ClientOptions {
  businessUrl?: string
  dependencies?: ClientPluginConfig['dependencies']
  version?: string
}

async function startClient<Service>(
  initialize: (context: Context, config: ClientPluginConfig) => Promise<void>,
  dataDir: string,
  options: ClientOptions,
) {
  const disposers: Array<() => void | Promise<void>> = []
  let provided: Service | undefined
  const logger = { info: () => {}, warn: () => {}, error: () => {} }
  const context = {
    logger: () => logger,
    provide: (_id: string, value: Service) => { provided = value },
    observe: {
      run: async (_name: string, _attributes: unknown, body: (operation: { event: () => void; result: () => void }) => unknown) =>
        body({ event: () => {}, result: () => {} }),
      event: () => {},
    },
    effect: (register: () => (() => void | Promise<void>) | void) => {
      const cleanup = register()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
  } as unknown as Context
  await initialize(context, {
    dataDir,
    businessUrl: options.businessUrl ?? 'https://hub.example.invalid',
    lifecycle: 'installation-validation',
    ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
  } as ClientPluginConfig)
  if (!provided) throw new Error(`${initialize.name} did not provide its service`)
  return {
    service: provided as Service,
    dispose: async () => {
      for (const cleanup of disposers.splice(0).reverse()) await cleanup()
    },
  }
}

export async function startRealDataPlatformClient(dataDir: string, options: ClientOptions = {}) {
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = options.version ?? '1.0.0-boundary'
  ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = 'export default undefined\n'
  const { default: initialize } = await import('../../../domain/data-platform/src/client/index.js')
  return startClient<DataPlatformService>(initialize, dataDir, options)
}

export async function startRealCodeAttributionClient(dataDir: string, options: ClientOptions = {}) {
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = options.version ?? '1.0.0-boundary'
  const { default: initialize } = await import('../../../domain/code-attribution/src/client/index.js')
  return startClient<CodeAttributionService>(initialize, dataDir, options)
}
