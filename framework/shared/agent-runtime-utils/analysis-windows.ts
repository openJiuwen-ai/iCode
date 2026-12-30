// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute, join } from 'node:path'

const launcher = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AnalysisJob {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int type, byte[] data, int length);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Enter() {
    if (IntPtr.Size != 8) throw new PlatformNotSupportedException();
    var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    var info = new byte[144];
    BitConverter.GetBytes(0x2000).CopyTo(info, 16);
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, info, info.Length)
        || !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
[AnalysisJob]::Enter()
$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.UseShellExecute = $false
$start.FileName = $data.file
$start.Arguments = $data.arguments
$start.WorkingDirectory = $data.cwd
$child = [Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode
`

export function windowsAnalysis(file: string, args: string[], cwd: string) {
  if (/\.(cmd|bat|ps1)$/i.test(file)) throw new Error('Windows analysis requires a resolved executable')
  const root = process.env.SystemRoot
  if (!root || !isAbsolute(root)) throw new Error('Windows system directory unavailable')
  const quote = (value: string) => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
  return {
    file: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', launcher],
    input: Buffer.from(JSON.stringify({ file, cwd, arguments: args.map(quote).join(' ') })).toString('base64'),
  }
}
