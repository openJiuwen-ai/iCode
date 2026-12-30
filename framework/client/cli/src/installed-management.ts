// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CliRegistry } from './registry.js'
import { registerManagementCommands } from './management/commands.js'
import type { CliResult } from '../../../shared/cli/cli-registry.js'

export async function runInstalledManagementCommand(root: string, profile: string, argv: string[], options: Parameters<typeof registerManagementCommands>[3] = {}): Promise<CliResult & { json: boolean }> {
  const registry = new CliRegistry()
  registerManagementCommands(registry, root, profile, options)
  return registry.run(argv, profile === 'test' ? 'icode-teams-test' : 'icode-teams')
}

export { openBrowser as openInstalledBrowser } from './management/browser.js'
