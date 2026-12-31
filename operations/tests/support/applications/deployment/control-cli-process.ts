// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export async function controlCliProcess<T>(entry: string, config: string, args: string[], options: {
  nodeArgs?: string[]
  password?: string
  timeoutMs?: number
} = {}): Promise<T> {
  const command = args.slice(0, 2).join(' ')
  const { stdout } = await execute(process.execPath, [...(options.nodeArgs ?? []), entry, ...args, '--json'], {
    env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: config,
      ...(options.password ? { ICODE_TEAMS_CONTROL_PASSWORD: options.password } : {}) },
    timeout: options.timeoutMs ?? 180_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  try { return JSON.parse(stdout) as T }
  catch { throw new Error(`Control CLI returned invalid JSON for ${command}`) }
}
