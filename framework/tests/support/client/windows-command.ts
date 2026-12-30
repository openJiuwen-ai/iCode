// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export function ownedPowerShell(script: string, timeout = 120_000, signal?: AbortSignal) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Windows PowerShell is required')
  signal?.throwIfAborted()
  const job = resolve('framework/client/installation/src/windows-job.ps1').replaceAll("'", "''")
  const command = exec(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; . '${job}'\n${script}`], {
      timeout, signal, env: { ...process.env, PATH: `${join(process.env.SystemRoot, 'System32')};${process.env.PATH}` },
    })
  const closed = new Promise<void>(resolve => command.child.once('close', () => resolve()))
  return command.catch(async error => { await closed; throw error })
}
