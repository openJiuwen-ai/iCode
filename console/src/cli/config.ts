// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'

export interface ControlContext {
  server: string
  environment: string
  accessToken?: string
  refreshToken?: string
}
export interface ControlCliConfig { current?: string; contexts: Record<string, ControlContext> }

export const controlConfigPath = () => process.env.ICODE_TEAMS_CONTROL_CONFIG ?? join(homedir(), '.config', 'icode-teams', 'control.json')

export async function readControlConfig(path = controlConfigPath()): Promise<ControlCliConfig> {
  let raw: string
  try { raw = await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { contexts: {} }
    throw error
  }
  const value = JSON.parse(raw) as ControlCliConfig
  if (!value || typeof value !== 'object' || Array.isArray(value) || !value.contexts || typeof value.contexts !== 'object' || Array.isArray(value.contexts)
    || value.current !== undefined && typeof value.current !== 'string') throw new Error('invalid Control CLI config')
  for (const [name, context] of Object.entries(value.contexts)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || !context || typeof context.server !== 'string' || typeof context.environment !== 'string'
      || context.accessToken !== undefined && typeof context.accessToken !== 'string' || context.refreshToken !== undefined && typeof context.refreshToken !== 'string') throw new Error('invalid Control CLI context')
  }
  if (value.current && !value.contexts[value.current]) throw new Error('current Control context does not exist')
  return value
}

export async function writeControlConfig(config: ControlCliConfig, path = controlConfigPath()): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const temporary = `${path}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2), { mode: 0o600, flush: true, flag: 'wx' })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

export function checkedControlServer(value: string): string {
  const url = new URL(value)
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Control server must be an HTTPS origin or loopback HTTP origin')
  return url.href
}
