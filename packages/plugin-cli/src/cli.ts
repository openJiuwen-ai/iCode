// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runPluginCli } from './index.js'

const exitCode = await runPluginCli(process.argv.slice(2))
if (exitCode !== 0) {
  process.exitCode = exitCode
}
