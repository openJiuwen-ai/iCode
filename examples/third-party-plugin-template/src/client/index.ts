// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientPluginConfig, PluginContext } from '@icode-teams/plugin-sdk/host'
import { isAcmeClientRequest, type AcmeConnectorStatus } from '../shared/contract.js'

declare const BUNDLE_VERSION: string | undefined

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.1.0'

export function createAcmeConnectorClient(ctx: PluginContext, config: ClientPluginConfig) {
  const logger = ctx.logger('acme-connector')

  const call = async (input: unknown): Promise<AcmeConnectorStatus> => {
    if (!isAcmeClientRequest(input)) {
      throw new Error('unsupported acme-connector client action')
    }
    if (!config.dependencies) {
      throw new Error('acme-connector-server dependency bridge is unavailable')
    }
    const response = await config.dependencies.call('acme-connector-server', { action: 'acme.health' })
    logger.info('fetched acme-connector status')
    return response as AcmeConnectorStatus
  }

  return { call }
}

export default function acmeConnectorClient(ctx: PluginContext, config: ClientPluginConfig = {}) {
  const client = createAcmeConnectorClient(ctx, config)
  ctx.provide('acme-connector', {
    version,
    health: () => true,
    call: client.call,
  })
}
