// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { runCommand, successful, type RunCommand } from '../../../installation/src/management/process.js'

export async function openBrowser(address: string, options: { platform?: NodeJS.Platform; run?: RunCommand; systemRoot?: string } = {}): Promise<void> {
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('invalid client UI address')
  const platform = options.platform ?? process.platform
  const run = options.run ?? runCommand
  if (platform === 'darwin') await successful(run, '/usr/bin/open', [url.href])
  else if (platform === 'linux') await successful(run, 'xdg-open', [url.href])
  else if (platform === 'win32') {
    const systemRoot = options.systemRoot ?? process.env.SystemRoot
    if (!systemRoot) throw new Error('SystemRoot is required to open the browser')
    await successful(run, join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${url.href}'`])
  } else throw new Error(`unsupported browser platform: ${platform}`)
}
