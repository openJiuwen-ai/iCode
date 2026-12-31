// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const focusConsole = String.raw`import ctypes, sys, time
from ctypes import wintypes as w
k = ctypes.WinDLL('kernel32', use_last_error=True)
u = ctypes.WinDLL('user32', use_last_error=True)
k.AttachConsole.argtypes = [w.DWORD]
k.AttachConsole.restype = w.BOOL
k.GetConsoleWindow.restype = w.HWND
u.IsWindowVisible.argtypes = [w.HWND]
u.IsWindowVisible.restype = w.BOOL
u.IsIconic.argtypes = [w.HWND]
u.IsIconic.restype = w.BOOL
u.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
u.SetForegroundWindow.argtypes = [w.HWND]
u.SetForegroundWindow.restype = w.BOOL
u.GetForegroundWindow.restype = w.HWND
u.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
u.GetWindowThreadProcessId.restype = w.DWORD
u.AttachThreadInput.argtypes = [w.DWORD, w.DWORD, w.BOOL]
u.AttachThreadInput.restype = w.BOOL
k.GetCurrentThreadId.restype = w.DWORD
k.FreeConsole()
if not k.AttachConsole(int(sys.argv[1])):
    error = ctypes.get_last_error()
    # 5 = ERROR_ACCESS_DENIED (elevated target console from a non-elevated client / UIPI)
    # 6 = ERROR_INVALID_HANDLE (pseudoconsole without a visible console handle)
    if error in (5, 6):
        print('manual')
        sys.exit(0)
    raise ctypes.WinError(error)
try:
    window = k.GetConsoleWindow()
    if not window or not u.IsWindowVisible(window):
        print('manual')
    else:
        current = k.GetCurrentThreadId()
        foreground = u.GetWindowThreadProcessId(u.GetForegroundWindow(), None)
        attached = bool(foreground and foreground != current and u.AttachThreadInput(current, foreground, True))
        try:
            if u.IsIconic(window):
                u.ShowWindow(window, 9)
            u.SetForegroundWindow(window)
        finally:
            if attached:
                u.AttachThreadInput(current, foreground, False)
        result = 'manual'
        for _ in range(20):
            if u.GetForegroundWindow() == window and not u.IsIconic(window):
                result = 'focused'
                break
            time.sleep(0.05)
        print(result)
finally:
    k.FreeConsole()
`

export async function focusWindowsTerminalProcess(pid: number, pythonPath: string, environment?: Record<string, string>): Promise<'focused' | 'manual'> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid terminal process')
  const { stdout } = await promisify(execFile)(pythonPath, ['-I', '-c', focusConsole, String(pid)], {
    env: { ...process.env, ...environment }, windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
  })
  if (stdout.trim() === 'focused') return 'focused'
  if (stdout.trim() === 'manual') return 'manual'
  throw new Error('原终端未返回切换结果。')
}
