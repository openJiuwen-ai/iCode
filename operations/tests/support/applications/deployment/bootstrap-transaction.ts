// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstallationBinding } from '../../../../../framework/client/installation/src/management/installation.js'
import { systemdUnit, launchdPlist } from '../../../../../framework/client/installation/src/management/service-definition.js'

export async function prepare() {
  const candidate = process.argv[6], live = process.argv[7]
  await cp(join(live, 'state'), join(candidate, 'state'), { recursive: true })
  await mkdir(join(candidate, 'chrys'))
}

export async function services() {
  const root = process.argv[2], darwin = process.argv[3] === 'Darwin'
  const directory = join(process.env.HOME!, darwin ? 'Library/LaunchAgents' : '.config/systemd/user')
  await mkdir(directory, { recursive: true })
  const binding: InstallationBinding = {
    schemaVersion: 1, root, profile: 'prod', platform: darwin ? 'darwin' : 'linux',
    scope: 'user', owner: '1234', serviceDirectory: directory, commandPath: join(root, 'bin/icode'),
  }
  for (const name of ['daemon', 'gateway'] as const) await writeFile(join(directory, darwin ? 'ai.icode-teams.' + name + '.plist' : 'icode-teams-' + name + '.service'), darwin ? launchdPlist(binding, name) : systemdUnit(binding, name))
}

export function transactionFixtureSource(action: 'prepare' | 'services') {
  return `import { ${action} } from ${JSON.stringify(import.meta.url)}; await ${action}();`
}
