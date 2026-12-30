// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

function windowsSystemRoot(environment: NodeJS.ProcessEnv): string {
  const roots = Object.entries(environment).filter(([name]) => name.toLowerCase() === 'systemroot').map(([, value]) => value)
  if (!roots.length || roots.some(value => !value)) throw new Error('SystemRoot is required to open the browser')
  if (new Set(roots).size !== 1) throw new Error('conflicting SystemRoot environment entries')
  return roots[0]!
}

export function browserOpenCommand(url: string, platform: NodeJS.Platform = process.platform, systemRoot?: string): { command: string; args: string[] } {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? join(windowsSystemRoot(systemRoot === undefined ? process.env : { SystemRoot: systemRoot }), 'System32/WindowsPowerShell/v1.0/powershell.exe') : 'xdg-open'
  const args = platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Start-Process '${url.replace(/'/g, "''")}'`] : [url]
  return { command, args }
}

export async function openBrowser(url: string, options: {
  platform?: NodeJS.Platform
  systemRoot?: string
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
} = {}): Promise<void> {
  if (process.env.ICODE_AUTH_BROWSER === 'off') throw new Error('automatic browser opening is disabled (ICODE_AUTH_BROWSER=off); open the authorize link manually')
  const platform = options.platform ?? process.platform
  const { command, args } = browserOpenCommand(url, platform, options.systemRoot)
  await new Promise<void>((resolve, reject) => {
    const child = (options.spawn ?? spawn)(command, args, {
      stdio: platform === 'win32' ? ['ignore', 'ignore', 'pipe'] : 'ignore',
      windowsHide: true, timeout: platform === 'win32' ? 10_000 : undefined,
    })
    child.once('error', error => reject(new Error(`system browser could not be opened (${command}): ${error.message}`)))
    if (platform !== 'win32') { child.once('spawn', () => { child.unref(); resolve() }); return }
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`system browser could not be opened (${command}, ${signal ?? code}): ${stderr.trim()}`))
    })
  })
}
