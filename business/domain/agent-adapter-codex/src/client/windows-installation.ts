// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'

export interface WindowsCodexPackage { identity: string; entry: string; root: string; version: string }
const execute = promisify(execFile)
export const windowsCodexPackageQuery = `$ErrorActionPreference='Stop'
$items=@(Get-AppxPackage -Name OpenAI.Codex | ForEach-Object {
  if ($_.PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0' -or $_.Publisher -ne 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B' -or $_.SignatureKind -ne 'Store') { throw 'Codex package identity or signature is unsupported' }
  [xml]$manifest=Get-Content -LiteralPath (Join-Path $_.InstallLocation 'AppxManifest.xml')
  $app=@($manifest.Package.Applications.Application | Where-Object { $_.Id -eq 'App' })
  if ($app.Count -ne 1 -or $app[0].Executable -ne 'app/ChatGPT.exe') { throw 'Unsupported Codex desktop entry' }
  @{identity=$_.PackageFamilyName;entry=(Join-Path $_.InstallLocation $app[0].Executable);root=$_.InstallLocation;version=$_.Version.ToString()}
})
ConvertTo-Json -InputObject $items -Compress`

export async function windowsCodexPackages(run = async () => (await execute(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', windowsCodexPackageQuery], { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 })).stdout): Promise<WindowsCodexPackage[]> {
  const rows: unknown = JSON.parse(await run())
  if (!Array.isArray(rows) || rows.some(row => !row || ['identity','entry','root','version'].some(key => typeof row[key] !== 'string' || !row[key]))) throw new Error('Codex 应用包查询结果无效')
  return rows
}
