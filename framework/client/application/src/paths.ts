// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export function clientPaths(environment: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  const configuredRoot = environment.ICODE_INSTALL_ROOT
  if (configuredRoot && !isAbsolute(configuredRoot)) throw new Error('ICODE_INSTALL_ROOT must be absolute')
  const installRoot = configuredRoot ? resolve(configuredRoot) : undefined
  const dataDir = environment.ICODE_DATA_DIR
    ? resolve(cwd, environment.ICODE_DATA_DIR)
    : installRoot ? join(installRoot, 'state') : resolve(cwd, '.icode-teams')
  if (installRoot) {
    const suffix = relative(installRoot, dataDir)
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new Error('ICODE_DATA_DIR must be inside ICODE_INSTALL_ROOT')
    }
  }
  const logDir = installRoot ? join(installRoot, 'logs') : join(dataDir, 'logs')
  return { installRoot, dataDir, logDir }
}
