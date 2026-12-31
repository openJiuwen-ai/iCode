// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import type { BigIntStats } from 'node:fs'
import { basename, isAbsolute, join, relative, sep, toNamespacedPath } from 'node:path'

const dispose = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class McpRetiredEntry {
  [StructLayout(LayoutKind.Sequential)]
  struct Info {
    public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref int value, uint length);

  public static void Remove(string path, uint volume, ulong index, ulong created, bool directory) {
    using (var file = CreateFileW(path, 0x10080, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      Info info;
      if (file.IsInvalid || !GetFileInformationByHandle(file, out info))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (info.Volume != volume || ((ulong)info.IndexHigh << 32 | info.IndexLow) != index ||
          ((ulong)info.CreatedHigh << 32 | info.CreatedLow) != created ||
          (info.Attributes & 0x400) != 0 || ((info.Attributes & 0x10) != 0) != directory ||
          (!directory && info.Links != 1)) throw new InvalidOperationException("MCP entry identity changed");
      int remove = 1;
      if (!SetFileInformationByHandle(file, 4, ref remove, 4))
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
$removed = 0
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $row = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  [McpRetiredEntry]::Remove($row.path, $row.volume, $row.index, $row.created, $row.directory)
  $removed++
}
[Console]::Out.Write($removed)
`

export type RetiredEntry = { path: string; stat: BigIntStats }

export function windowsCleanupCommand(root: string) {
  if (!isAbsolute(root)) throw new Error('Windows 系统目录无效，无法清理程序')
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export async function removeWindowsProgram(root: string, entries: RetiredEntry[], systemRoot: string) {
  if (process.platform !== 'win32' || !isAbsolute(root) || !/^\.deleting-[a-f0-9-]{36}$/.test(basename(root))) throw new Error('待清理的程序目录无效')
  if (entries.at(-1)?.path !== root) throw new Error('文件清单与待清理目录不符')
  const command = windowsCleanupCommand(systemRoot)
  const lines = entries.map(({ path, stat }) => {
    const name = relative(root, path)
    if (name && (isAbsolute(name) || name.split(sep).includes('..') ||
      name !== 'manifest.json' && name !== 'files' && !name.startsWith('files' + sep))) throw new Error('程序清理路径越界')
    if (!stat.ino || stat.isSymbolicLink() || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('无法核对待清理文件身份')
    return Buffer.from(JSON.stringify({
      path: toNamespacedPath(path), volume: String(stat.dev), index: String(stat.ino),
      created: String(stat.birthtimeNs / 100n + 116444736000000000n), directory: stat.isDirectory(),
    })).toString('base64')
  })
  await new Promise<void>((resolve, reject) => {
    const child = execFile(command,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', dispose], { windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => {
        if (error || stdout.trim() !== String(entries.length)) reject(new Error('Windows 无法核实或清理程序，已停止。' + stderr.slice(-500), { cause: error }))
        else resolve()
      })
    const input = child.stdin
    if (!input) { child.kill(); reject(new Error('Windows 清理进程无法接收文件清单')); return }
    input.on('error', () => child.kill()).end(lines.join('\n') + '\n')
  })
}
