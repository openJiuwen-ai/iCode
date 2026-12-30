// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { hostname, platform } from 'node:os'
import { join } from 'node:path'
import { checkedConfiguration, clientServiceOrigin, type ClientEnvironmentState } from '../../../shared/plugin-contracts/client-configuration.js'
export { clientServiceOrigin } from '../../../shared/plugin-contracts/client-configuration.js'
import { atomicWrite } from '../../../shared/atomic-file/atomic-file.js'
import { readBoundInstallation, parseClientEnvironment } from './bound-installation.js'
import { assertEnvironmentIdle, switchEnvironment, recoverEnvironmentSwitch } from './environment-history.js'
import { clientStartupConfiguration, type ClientStartupConfigurationReader } from './startup-configuration.js'


export class ClientEnvironmentSettings {
  constructor(private readonly active: Omit<ClientEnvironmentState, 'editable' | 'revision' | 'saved' | 'restartRequired'>,
    private readonly configuration: ClientStartupConfigurationReader = clientStartupConfiguration) {}

  private async read() {
    if (!this.active.installRoot) throw new Error('开发预览的配置由启动器管理，请修改启动配置并重新启动预览')
    const installation = await readBoundInstallation(this.active.installRoot, this.active.profile)
    const file = join(installation.root, 'state', 'client.env')
    const text = await readFile(file, 'utf8')
    if (Buffer.byteLength(text) > 65_536) throw new Error('本地环境配置文件过大')
    let pendingText: string | undefined
    try { pendingText = await readFile(join(installation.root, 'state', 'plugins', 'client-configuration', 'data', 'configuration.json'), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (pendingText !== undefined && Buffer.byteLength(pendingText) > 8192) throw new Error('客户端配置文件过大')
    const values = parseClientEnvironment(text)
    let stored: unknown
    if (pendingText !== undefined) { try { stored = JSON.parse(pendingText) } catch { throw new Error('客户端配置文件无效') } }
    const pending = pendingText === undefined ? undefined : checkedConfiguration(stored)
    return { file, text, values, pending }
  }

  async state(): Promise<ClientEnvironmentState> {
    if (!this.active.installRoot) return { ...this.active, editable: false, saved: this.active.active, restartRequired: false }
    const { values, pending } = await this.read()
    const saved = { serverUrl: clientServiceOrigin(pending?.serverUrl ?? values.ICODE_SERVER_URL), businessUrl: clientServiceOrigin(pending?.businessUrl ?? values.ICODE_BUSINESS_URL) }
    return { ...this.active, editable: true, saved,
      restartRequired: saved.serverUrl !== this.active.active.serverUrl || saved.businessUrl !== this.active.active.businessUrl }
  }

  async needsApply() {
    const { values, pending } = await this.read()
    return Boolean(pending && (pending.serverUrl !== clientServiceOrigin(values.ICODE_SERVER_URL) || pending.businessUrl !== clientServiceOrigin(values.ICODE_BUSINESS_URL)))
  }

  async applyPending() {
    const { file, text, values, pending } = await this.read()
    if (!pending) return
    if (values.ICODE_SERVER_URL === pending.serverUrl && values.ICODE_BUSINESS_URL === pending.businessUrl) {
      return
    }
    const verified = await this.configuration.read({ dataDir: join(this.active.installRoot!, 'state'), businessUrl: values.ICODE_BUSINESS_URL,
      nodeId: values.ICODE_NODE_ID ?? values.ICODE_PENDING_NODE_ID, pending: !values.ICODE_NODE_ID, validate: true })
    if (!verified || JSON.stringify(verified) !== JSON.stringify(pending)) throw new Error('启动配置在校验期间发生变化')
    await assertEnvironmentIdle(join(this.active.installRoot!, 'state'))
    const resetDevice = pending.serverUrl !== clientServiceOrigin(values.ICODE_SERVER_URL)
    if (resetDevice) {
      delete values.ICODE_NODE_ID
      delete values.ICODE_NODE_CREDENTIAL
      values.ICODE_PENDING_NODE_ID = randomUUID()
      values.ICODE_PENDING_NODE_CREDENTIAL = randomBytes(32).toString('base64url')
      values.ICODE_NODE_HOSTNAME ??= hostname()
      values.ICODE_NODE_PLATFORM ??= platform()
    }
    values.ICODE_SERVER_URL = pending.serverUrl
    values.ICODE_BUSINESS_URL = pending.businessUrl
    const output = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n'
    if (resetDevice) await switchEnvironment(join(this.active.installRoot!, 'state'), text, output)
    else if (output !== text) await atomicWrite(file, output, 0o600)
  }
}

export async function applyPendingClientEnvironment(root: string, profile: 'prod' | 'test', stopped: () => Promise<boolean>, configuration = clientStartupConfiguration) {
  const present = async (path: string) => { try { await stat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error } }
  const configured = await present(join(root, 'state', 'plugins', 'client-configuration', 'data', 'configuration.json'))
  const interrupted = await present(join(root, 'state', 'environment-switch.json'))
  if (!configured && !interrupted) return
  const settings = new ClientEnvironmentSettings({ active: { serverUrl: '', businessUrl: '' }, profile, installRoot: root, deviceBound: false, ports: { core: 0, daemon: 0, gateway: 0 } }, configuration)
  if (!interrupted && !await settings.needsApply()) return
  if (!await stopped()) throw new Error('请使用客户端管理命令 restart，停止客户端后应用待生效配置')
  await recoverEnvironmentSwitch(join(root, 'state'))
  await settings.applyPending()
}
