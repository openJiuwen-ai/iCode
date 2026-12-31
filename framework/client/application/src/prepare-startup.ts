// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readBoundInstallation, parseClientEnvironment } from './bound-installation.js'
import { ClientEnvironmentSettings, applyPendingClientEnvironment } from './environment-settings.js'
import { acquireManagementLock } from '../../installation/src/management/lock.js'
import { clientPortsAreStopped } from '../../installation/src/management/execute.js'
import { coreInstanceAlive, readCoreInstance } from '../../shared/core-instance/core-instance.js'
import type { ClientStartupConfigurationReader } from './startup-configuration.js'

export async function prepareClientStartup(root: string, profile: 'prod' | 'test', options: {
  configuration?: ClientStartupConfigurationReader; stopped?: () => Promise<boolean>
} = {}): Promise<Record<string, string>> {
  const present = async (file: string) => {
    try { await stat(file); return true }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  }
  const interrupted = await present(join(root, 'state/environment-switch.json'))
  const configured = await present(join(root, 'state/plugins/client-configuration/data/configuration.json'))
  if (!configured && !interrupted) return {}
  const installation = await readBoundInstallation(root, profile)
  const file = join(root, 'state/client.env')
  const settings = new ClientEnvironmentSettings({ active: { serverUrl: '', businessUrl: '' }, profile, installRoot: root, deviceBound: false, ports: installation.ports }, options.configuration)
  if (!interrupted && !await settings.needsApply()) return parseClientEnvironment(await readFile(file, 'utf8'))
  const release = await acquireManagementLock(root)
  try {
    await applyPendingClientEnvironment(root, profile, options.stopped ?? (async () => {
      for (const name of ['client-daemon', 'client-web-gateway']) {
        let text: string
        try { text = await readFile(join(root, 'state/runners', `${name}.pid`), 'utf8') }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
        const pid = Number(text)
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid client runner PID')
        try { process.kill(pid, 0); return false }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      const core = await readCoreInstance(join(root, 'state'))
      if (core && await coreInstanceAlive(join(root, 'state'), core)) return false
      return clientPortsAreStopped(root, installation.ports)
    }), options.configuration)
    return parseClientEnvironment(await readFile(file, 'utf8'))
  } finally { await release() }
}
