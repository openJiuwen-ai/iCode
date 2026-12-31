// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, mkdir, realpath, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedConfiguration } from '../../../shared/plugin-contracts/client-configuration.js'
import type { ClientStartupConfigurationReader } from '../../../client/application/src/startup-configuration.js'
import { ClientEnvironmentSettings } from '../../../client/application/src/environment-settings.js'

export async function environmentFixture(profile: 'prod' | 'test' = 'test') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-environment-')))
  const dataDir = join(root, 'state')
  await mkdir(join(dataDir, 'plugins/account-access/data'), { recursive: true })
  const values = { ICODE_INSTALL_ROOT: root, ICODE_PROFILE: profile, ICODE_SERVER_URL: 'https://old.example', ICODE_BUSINESS_URL: 'https://old.example',
    ICODE_CORE_PORT: '46831', ICODE_DAEMON_PORT: '46832', ICODE_UI_PORT: '46833', ICODE_CORE_URL: 'http://127.0.0.1:46831',
    ICODE_NODE_ID: 'old-node', ICODE_NODE_CREDENTIAL: 'old-node-secret', ICODE_LOCAL_CREDENTIAL: 'local-secret', CUSTOM_SETTING: 'keep-me' }
  const file = join(dataDir, 'client.env')
  await writeFile(file, Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 })
  await writeFile(join(dataDir, 'client-management.json'), JSON.stringify({ schemaVersion: 1, root, profile, platform: process.platform,
    scope: 'user', owner: process.platform === 'win32' ? 'S-1-5-21-1-2-3-1001' : String(process.getuid!()), serviceDirectory: join(root, 'services'), commandPath: join(root, 'bin/icode-teams-test') }))
  const session = join(dataDir, 'plugins/account-access/data/session.json')
  await writeFile(session, JSON.stringify({ businessUrl: 'https://old.example', session: null }))
  const active = { active: { serverUrl: values.ICODE_SERVER_URL, businessUrl: values.ICODE_BUSINESS_URL }, profile,
    ports: { core: 46831, daemon: 46832, gateway: 46833 }, installRoot: root, dataDir, deviceBound: true }
  const configuration = join(dataDir, 'plugins/client-configuration/data/configuration.json')
  const configurationReader: ClientStartupConfigurationReader = { async read(input) {
    if (input.validate) {
      let stored: { session: unknown }
      try { stored = JSON.parse(await readFile(session, 'utf8')) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('账号会话文件缺失'); throw new Error('账号会话配置无效') }
      if (stored.session !== null) throw new Error('请先退出当前账号，再切换服务地址')
    }
    return checkedConfiguration(JSON.parse(await readFile(configuration, 'utf8')))
  } }
  const settings = new ClientEnvironmentSettings(active, configurationReader)
  const save = async (values: { serverUrl: string; businessUrl: string }) => { await mkdir(join(dataDir, 'plugins/client-configuration/data'), { recursive: true }); await writeFile(configuration, JSON.stringify({ schema: 1, ...values })) }
  return { root, dataDir, file, session, settings, active, configuration, configurationReader, save, cleanup: () => rm(root, { recursive: true, force: true }) }
}
