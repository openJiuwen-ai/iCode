// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { focusWindowsTerminalProcess } from '@icode-teams/plugin-sdk/node/local-terminal'
import { ensureSessionTerminal, readWindowsProcessSnapshot, windowsProcessDescendsFrom } from '../../domain/agent-adapter-icode/src/client/session-terminal.js'

const execute = promisify(execFile)
type WindowState = { minimized: boolean; foreground: boolean }
export interface WindowsTerminalFocusResult {
  initial: string
  before: WindowState
  returns: Array<{ status: string; focus?: string; window: WindowState; pid?: number }>
  pid: number
  starts: number
}

export async function probeWindowsTerminalFocus(pythonPath: string): Promise<WindowsTerminalFocusResult> {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) throw new Error('SystemRoot is required')
  const powershellPath = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const root = await mkdtemp(join(tmpdir(), 'teams-console-focus-')), ownerPath = join(root, 'owner.json')
  const agent = join(root, 'agent.cjs')
  await writeFile(agent, `require('node:fs').writeFileSync(${JSON.stringify(ownerPath)}, JSON.stringify({pid:process.pid})); setInterval(() => {}, 1000)`)
  let launcher: number | undefined, starts = 0
  const inspect = async (pid: number, minimize = false): Promise<WindowState> => {
    const { stdout } = await execute(pythonPath, ['-I', '-c', `import ctypes, json, sys, time
from ctypes import wintypes as w
k = ctypes.WinDLL('kernel32', use_last_error=True)
u = ctypes.WinDLL('user32', use_last_error=True)
k.AttachConsole.argtypes = [w.DWORD]
k.GetConsoleWindow.restype = w.HWND
u.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
u.IsIconic.argtypes = [w.HWND]
u.GetForegroundWindow.restype = w.HWND
k.FreeConsole()
if not k.AttachConsole(int(sys.argv[1])): raise ctypes.WinError(ctypes.get_last_error())
try:
    window = k.GetConsoleWindow()
    if sys.argv[2] == 'minimize':
        u.ShowWindow(window, 6)
        time.sleep(0.1)
    print(json.dumps({'minimized': bool(u.IsIconic(window)), 'foreground': u.GetForegroundWindow() == window}))
finally:
    k.FreeConsole()
`, String(pid), minimize ? 'minimize' : 'read'], { windowsHide: true, timeout: 5000 })
    return JSON.parse(stdout)
  }
  const active = async () => {
    try { return JSON.parse(await readFile(ownerPath, 'utf8')) as { pid: number } }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  }
  const ports = {
    active,
    matchesLaunch: async (owner: { pid: number }, receipt: Record<string, unknown> | undefined) => {
      if (!receipt || !Number.isSafeInteger(receipt.pid)) return false
      return windowsProcessDescendsFrom(owner.pid, receipt.pid as number, await readWindowsProcessSnapshot(pythonPath))
    },
    focus: (owner: { pid: number }) => focusWindowsTerminalProcess(owner.pid, pythonPath),
    validate: async () => {},
    start: async (receiptPath: string) => {
      starts++
      await launchCliTerminal({
        entry: process.execPath,
        args: [agent],
        cwd: root,
        dataDir: root,
        terminal: 'powershell',
        desktopTerminals: async () => [{ id: 'powershell', name: 'Windows PowerShell', path: powershellPath }],
        receiptPath,
      })
      for (let attempt = 0; attempt < 100; attempt++) {
        try { launcher = JSON.parse(await readFile(receiptPath, 'utf8')).pid; return }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error('Terminal did not record its launcher')
    },
  }
  try {
    const initial = (await ensureSessionTerminal(root, 'exact-native', ports)).status
    const owner = await active()
    if (!owner) throw new Error('Agent did not record its PID')
    const before = await inspect(owner.pid, true)
    const returns: WindowsTerminalFocusResult['returns'] = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const returned = await ensureSessionTerminal(root, 'exact-native', ports)
      returns.push({ status: returned.status, ...('focus' in returned ? { focus: returned.focus } : {}), window: await inspect(owner.pid), pid: (await active())?.pid })
    }
    return { initial, before, returns, pid: owner.pid, starts }
  } finally {
    if (launcher) await execute('taskkill.exe', ['/PID', String(launcher), '/T', '/F'], { windowsHide: true })
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await probeWindowsTerminalFocus(process.argv[3]).then(value => ({ ok: true, value }), error => ({ ok: false, error: error instanceof Error ? error.stack : String(error) }))
  const destination = process.argv[2], temporary = destination + '.tmp'
  const handle = await open(temporary, 'wx')
  try { await handle.writeFile(JSON.stringify(result)); await handle.sync() } finally { await handle.close() }
  await rename(temporary, destination)
}
