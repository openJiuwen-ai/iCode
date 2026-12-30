// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { BrowserCallContext } from '@icode-teams/plugin-sdk/host'
import type { AccountCommand } from '../../../account-access/src/contract.js'
import { checkedConfiguration, type ClientConfigurationCommand, type ClientConfigurationState } from '../contract.js'
import { executeClientConfigCli } from './cli.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export default function clientConfiguration(ctx: Context, config: ClientPluginConfig) {
  const file = join(config.dataDir, 'configuration.json')
  let writes = Promise.resolve()
  const read = async (): Promise<ClientConfigurationState> => {
    let text: string | undefined
    try { text = await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (text !== undefined && Buffer.byteLength(text) > 8192) throw new Error('客户端配置文件过大')
    let stored: unknown
    if (text !== undefined) { try { stored = JSON.parse(text) } catch { throw new Error('客户端配置文件无效') } }
    const saved = text === undefined ? undefined : checkedConfiguration(stored)
    return { revision: createHash('sha256').update(text ?? '').digest('hex'), ...(saved ? { saved: { serverUrl: saved.serverUrl, businessUrl: saved.businessUrl } } : {}) }
  }
  const call = async (input: unknown, browser?: BrowserCallContext, callPlugin?: CallClientPlugin): Promise<unknown> => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效的客户端配置请求')
      if (typeof (input as { action?: unknown }).action === 'string' && (input as { action: string }).action.startsWith('client-config-cli.')) {
        return executeClientConfigCli(input, () => call({ action: 'read' }, browser, callPlugin))
      }
      const command = input as ClientConfigurationCommand
      if (!['read', 'prepare-startup', 'save'].includes(command.action) || Object.keys(command).some(key => !(command.action === 'save' ? ['action', 'revision', 'serverUrl', 'businessUrl'] : ['action']).includes(key))) throw new Error('无效的客户端配置请求')
      return ctx.observe.run(`client.configuration.${command.action}`, { componentId: 'client-configuration', version }, async operation => {
        if (command.action === 'read') { const state = await read(); operation.result({ outcome: 'read', configured: Boolean(state.saved) }); return state }
        if (command.action === 'prepare-startup' && config.lifecycle !== 'installation-validation') throw new Error('启动配置校验只能由客户端启动流程执行')
        if (command.action === 'save' && (!browser || browser.protocol !== 1 || browser.session.expiresAt <= Date.now())) throw new Error('需要本机浏览器会话')
        if (!callPlugin) throw new Error('账号插件调用不可用')
        const status = await callPlugin('account-access', { action: 'status' } satisfies AccountCommand) as { available?: boolean; account?: unknown }
        if (!status || status.available !== true || status.account !== null) throw new Error('请先退出当前账号，再保存客户端环境配置')
        if (command.action === 'prepare-startup') { const state = await read(); operation.result({ outcome: 'startup-validated', configured: Boolean(state.saved) }); return state }
        const saved = checkedConfiguration({ schema: 1, serverUrl: command.serverUrl, businessUrl: command.businessUrl })
        const previous = writes
        let release!: () => void
        writes = new Promise<void>(done => { release = done })
        await previous
        try {
          if (typeof command.revision !== 'string' || (await read()).revision !== command.revision) throw new Error('配置已发生变化，请重新加载后再保存')
          await mkdir(config.dataDir, { recursive: true })
          const temp = join(config.dataDir, `configuration-${randomUUID()}.tmp`)
          const output = await open(temp, 'wx', 0o600)
          try {
            try { await output.writeFile(JSON.stringify(saved)); await output.sync() } finally { await output.close() }
            await rename(temp, file)
          } catch (error) { await unlink(temp); throw error }
          operation.result({ outcome: 'saved', effective: 'manual-restart' })
          return await read()
        } finally { release() }
      })
    }
  ctx.provide('client-configuration', {
    version, health: () => true,
    call,
  })
}
