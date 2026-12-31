# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$Root = if ($env:ICODE_INSTALL_ROOT) { (Resolve-Path -LiteralPath $env:ICODE_INSTALL_ROOT).Path } else { (Resolve-Path "$PSScriptRoot\..\..\..").Path }
$Binding = Get-Content -LiteralPath "$Root\state\client-management.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Binding.schemaVersion -ne 1 -or $Binding.platform -ne 'win32' -or $Binding.scope -ne 'user' -or $Binding.root -cne $Root -or $Binding.owner -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$') { throw 'invalid Windows user binding; SYSTEM installations require explicit migration' }
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $Binding.owner) { throw 'entrypoint must run as the bound Windows user' }
if ($Binding.serviceManager -ceq 'node') {
  & "$Root\installation\supervisor\launch.ps1" open
  exit $LASTEXITCODE
}
$Principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $PowerShell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $Child = Start-Process -FilePath $PowerShell -Verb RunAs -Wait -PassThru -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  exit $Child.ExitCode
}
$env:ICODE_INSTALL_ROOT = $Root
$env:ICODE_INSTALLER_SHA256 = & "$Root\runtime\node.exe" "$Root\app\dist\deploy\platform-command.js" $Root client-installer --pin
if ($LASTEXITCODE -ne 0) { throw 'could not select installer version' }
$Selected = & "$Root\runtime\node.exe" "$Root\app\dist\deploy\platform-command.js" $Root client-installer --path deploy/windows-desktop.ps1
if ($LASTEXITCODE -ne 0) { throw 'could not select installer desktop entry' }
if ($PSCommandPath -ne $Selected) { & $Selected; exit $LASTEXITCODE }
& "$Root\runtime\node.exe" "$Root\app\dist\deploy\platform-command.js" $Root client-installer deploy/client-desktop.js $Root
exit $LASTEXITCODE
