// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { windowsSystemRoot } from '../../../shared/file-lock/file-lock.js'

export async function currentInstallationOwner(): Promise<string> {
  if (process.platform !== 'win32') return String(process.getuid!())
  const { stdout } = await promisify(execFile)(
    join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
  )
  const sid = stdout.trim()
  if (!/^S-1-[0-9-]+$/.test(sid)) throw new Error('OS did not return a Windows SID')
  return sid
}
