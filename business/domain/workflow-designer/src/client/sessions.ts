// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'


export interface SessionsRootOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  configDir?: string
  sessionRoot?: string
}

export function resolvePlatformConfigDir(options: SessionsRootOptions = {}): string {
  if (options.configDir?.trim()) return resolve(options.configDir)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  return platform === 'win32'
    ? join(env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'chrys')
    : join(home, '.chrys')
}

export function resolveSessionRoot(options: SessionsRootOptions = {}): string {
  if (options.sessionRoot?.trim()) return resolve(options.sessionRoot)
  const override = (options.env ?? process.env).CHRYS_SESSION_ROOT_DIR?.trim()
  return override ? resolve(override) : resolvePlatformConfigDir(options)
}

export function resolveSessionsRoot(options: SessionsRootOptions = {}): string {
  return join(resolveSessionRoot(options), 'sessions')
}
