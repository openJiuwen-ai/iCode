// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { runCommand, successful } from './process.js'
import type { InstallationBinding } from './installation.js'

export async function checkServiceOwnership(binding: InstallationBinding) {
  if (binding.platform !== 'win32') {
    for (const name of ['client', 'core', 'ui', 'daemon', 'gateway']) {
      const suffix = (binding.profile === 'test' ? '-test' : '') + (binding.instance ? `-${binding.instance}` : '')
      const file = join(binding.serviceDirectory, binding.platform === 'darwin' ? `ai.icode-teams${suffix}.${name}.plist` : `icode-teams${suffix}-${name}.service`)
      try { await lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      if (binding.platform === 'darwin') {
        const definition = JSON.parse(await successful(runCommand, '/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]))
        if (definition.EnvironmentVariables?.ICODE_INSTALL_ROOT !== binding.root) throw new Error(`service belongs to another root: ${file}`)
      } else {
        const name = file.slice(file.lastIndexOf('/') + 1)
        const environment = await successful(runCommand, 'systemctl', [...(binding.scope === 'user' ? ['--user'] : []), 'show', name, '--property=Environment', '--value'])
        const assignments = environment.trim().match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g)
        if (!assignments) throw new Error('service environment is unavailable')
        const decoded = assignments.map(value => value.startsWith('"') ? JSON.parse(value) : value)
        if (!decoded.includes(`ICODE_INSTALL_ROOT=${binding.root}`)) throw new Error(`service belongs to another root: ${file}`)
      }
    }
  }
}
