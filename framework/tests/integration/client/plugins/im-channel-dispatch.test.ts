// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import {
  IM_CHANNEL_CAPABILITY,
  readIMChannelErrorKind,
  type IMChannelDescriptor,
  type IMConnectionStatus,
  type IMCursorHistoryPage,
  type IMSendResult,
} from '../../../../shared/plugin-contracts/im-channel.js'


caseTest('BundleHost discovers third-party im-channel-v1 providers, enforces dispatchActions, and preserves IMChannelError across workers', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Verifies capability-based discovery and hostDispatch authorization between a channel-agnostic business plugin and an isolated Host API 6 third-party im-channel-v1 provider without hardcoded provider IDs.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-im-dispatch-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'im-channel-dispatch', emit: () => {} })
  telemetry.provide(ctx)
  const host = new BundleHost(
    ctx,
    createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')),
    createPluginIsolationObservation,
    5_000,
  )
  host.setUsageGuard(async () => {}, () => true, async () => {})

  const install = async (manifest: FeatureBundleManifest, code: string) => {
    const dir = join(root, 'sources', manifest.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'business.mjs'), code, 'utf8')
    await writeFile(join(dir, 'contract.mjs'), 'export {}', 'utf8')
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
    await host.apply(manifest, dir)
  }

  try {
    await host.restore()

    await install({
      id: 'task-notifier-demo',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'task-notifier-demo' },
      hostDispatch: true,
    }, `
      export const version = '1.0.0'
      export default (ctx, config) => ctx.provide('task-notifier-demo', {
        version,
        health: () => true,
        async call(input) {
          if (input.action === 'discover') {
            return config.components.getSnapshot().components
              .filter(c => c.active && Array.isArray(c.capabilities) && c.capabilities.includes('${IM_CHANNEL_CAPABILITY}'))
              .map(c => c.id)
          }
          return await config.dispatch.call(input.providerId, input.command)
        },
      })
    `)

    await install({
      id: 'no-dispatch-consumer',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'no-dispatch-consumer' },
    }, `
      export const version = '1.0.0'
      export default (ctx, config) => ctx.provide('no-dispatch-consumer', {
        version,
        health: () => true,
        call: () => ({ hasDispatch: Boolean(config.dispatch) }),
      })
    `)

    assert.deepEqual(await host.call('task-notifier-demo', { action: 'discover' }), [])
    await assert.rejects(
      host.call('task-notifier-demo', { providerId: 'intranet-im', command: { action: 'im.connection.probe' } }),
      /not installed or active/,
    )

    await install({
      id: 'intranet-im',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'third-party',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'intranet-im' },
      capabilities: [IM_CHANNEL_CAPABILITY],
      dispatchActions: [
        'im.capabilities.get',
        'im.connection.probe',
        'im.message.send',
        'im.message.history',
      ],
    }, `
      export const version = '1.0.0'
      export default ctx => ctx.provide('intranet-im', {
        version,
        health: () => true,
        async call(input) {
          if (input.action === 'im.capabilities.get') {
            return {
              channel: 'intranet',
              pluginId: 'intranet-im',
              execution: 'client',
              authModel: 'user-interactive',
              capabilities: ['connection.probe', 'message.send', 'history.cursor'],
            }
          }
          if (input.action === 'im.connection.probe') {
            return {
              state: 'ready',
              channel: 'intranet',
              connectionId: 'local',
              identity: { kind: 'user', id: 'emp001' },
              checkedAtMs: 1730000000000,
            }
          }
          if (input.action === 'im.message.send') {
            if (input.text === 'TRIGGER_429') {
              throw Object.assign(new Error('provider throttled'), { code: 'im.rate-limited', status: 429 })
            }
            return {
              channel: 'intranet',
              connectionId: 'local',
              target: input.target,
              deliveryState: 'sent',
              messageIds: ['12345678901234567890122'],
              serverTimestampMs: '1730000000123',
            }
          }
          if (input.action === 'im.message.history') {
            return {
              channel: 'intranet',
              connectionId: 'local',
              conversationId: input.target.id,
              direction: input.direction,
              messages: [{
                messageId: '12345678901234567890122',
                conversationId: input.target.id,
                channel: 'intranet',
                connectionId: 'local',
                sender: { kind: 'user', id: 'emp001' },
                createdAtMs: 1730000000000,
                rawMessageType: 'TEXT_MSG',
                content: { kind: 'text', text: 'hello' },
                recallState: 'unknown',
              }],
            }
          }
          if (input.action === 'intranet.cli.status') {
            return { state: 'installed' }
          }
          throw Object.assign(new Error('unsupported action'), { code: 'im.unsupported', status: 501 })
        },
      })
    `)

    assert.deepEqual(await host.call('task-notifier-demo', { action: 'discover' }), ['intranet-im'])

    const descriptor = await host.call('task-notifier-demo', {
      providerId: 'intranet-im',
      command: { action: 'im.capabilities.get' },
    }) as IMChannelDescriptor
    assert.equal(descriptor.channel, 'intranet')

    const status = await host.call('task-notifier-demo', {
      providerId: 'intranet-im',
      command: { action: 'im.connection.probe' },
    }) as IMConnectionStatus
    assert.equal(status.state, 'ready')

    const sent = await host.call('task-notifier-demo', {
      providerId: 'intranet-im',
      command: { action: 'im.message.send', target: { type: 'group', id: '98765432109876543210987' }, text: 'node ready' },
    }) as IMSendResult
    assert.equal(sent.deliveryState, 'sent')
    assert.deepEqual(sent.messageIds, ['12345678901234567890122'])

    const history = await host.call('task-notifier-demo', {
      providerId: 'intranet-im',
      command: { action: 'im.message.history', target: { type: 'group', id: '98765432109876543210987' }, direction: 'older', limit: 10 },
    }) as IMCursorHistoryPage
    assert.equal(history.messages[0]!.recallState, 'unknown')

    await assert.rejects(
      host.call('task-notifier-demo', {
        providerId: 'intranet-im',
        command: { action: 'im.message.send', target: { type: 'group', id: '98765432109876543210987' }, text: 'TRIGGER_429' },
      }),
      (error: unknown) => readIMChannelErrorKind(error) === 'rate-limited',
    )

    await assert.rejects(
      host.call('task-notifier-demo', { providerId: 'intranet-im', command: { action: 'im.conversation.recent' } }),
      /did not open.*\(im\.conversation\.recent\)/,
    )
    await assert.rejects(
      host.call('task-notifier-demo', { providerId: 'intranet-im', command: { action: 'intranet.cli.status' } }),
      /did not open.*\(intranet\.cli\.status\)/,
    )

    assert.deepEqual(await host.call('intranet-im', { action: 'intranet.cli.status' }), { state: 'installed' })

    assert.deepEqual(await host.call('no-dispatch-consumer', {}), { hasDispatch: false })
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
