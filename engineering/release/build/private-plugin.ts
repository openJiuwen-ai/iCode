// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { existsSync, realpathSync } from 'node:fs'
import { runPluginCli } from '../../../packages/plugin-cli/src/index.js'

export * from '../../../packages/plugin-cli/src/index.js'

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  const exitCode = await runPluginCli(process.argv.slice(2))
  if (exitCode !== 0) process.exitCode = exitCode
}
