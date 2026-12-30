# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('client-daemon','client-web-gateway')]
  [string]$Component,
  [switch]$ManagedJob
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$Root = if ($env:ICODE_INSTALL_ROOT) { (Resolve-Path -LiteralPath $env:ICODE_INSTALL_ROOT).Path } else { (Resolve-Path "$PSScriptRoot\..\..\..").Path }
if (!(Test-Path "$Root\state\client-management.json") -and (Test-Path "$Root\installation\owner.json")) {
  & "$Root\runtime\node.exe" "$Root\app\dist\deploy\client-update.js" bootstrap $Root
  if ($LASTEXITCODE -ne 0) { throw 'interrupted installation state could not be restored' }
}
$Binding = Get-Content -LiteralPath "$Root\state\client-management.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Binding.schemaVersion -ne 1 -or $Binding.platform -ne 'win32' -or $Binding.scope -ne 'user' -or $Binding.root -cne $Root -or $Binding.owner -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$') { throw 'invalid Windows user binding; SYSTEM installations require explicit migration' }
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $Binding.owner) { throw 'entrypoint must run as the bound Windows user' }
$env:ICODE_INSTALL_ROOT = $Root
$DataDir = "$Root\state"
$LogDir = "$Root\logs\bootstrap"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = "$LogDir\$Component.log"
try {
  if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 262144) {
    Move-Item -Force $LogFile "$LogFile.1"
  }
  $Started = [DateTime]::UtcNow
  '[launcher] selecting installer' | Add-Content -LiteralPath $LogFile -Encoding UTF8
  if (!$env:ICODE_INSTALLER_SHA256) {
    $env:ICODE_INSTALLER_SHA256 = & "$Root\runtime\node.exe" "$Root\app\dist\deploy\platform-command.js" $Root client-installer --pin
    if ($LASTEXITCODE -ne 0) { throw 'could not select installer version' }
  }
  ('[launcher] installer selected: elapsed {0}ms' -f [int]([DateTime]::UtcNow - $Started).TotalMilliseconds) | Add-Content -LiteralPath $LogFile -Encoding UTF8
  $Selected = & "$Root\runtime\node.exe" "$Root\app\dist\deploy\platform-command.js" $Root client-installer --path deploy/windows-start.ps1
  if ($LASTEXITCODE -ne 0) { throw 'could not select installer launcher' }
  ('[launcher] launcher selected: elapsed {0}ms' -f [int]([DateTime]::UtcNow - $Started).TotalMilliseconds) | Add-Content -LiteralPath $LogFile -Encoding UTF8
  if ($PSCommandPath -ne $Selected) {
    if ($ManagedJob) { & $Selected -Component $Component -ManagedJob }
    else { & $Selected -Component $Component }
    exit $LASTEXITCODE
  }
  . "$PSScriptRoot\windows-job.ps1" -LibraryOnly:$ManagedJob
  if ($ManagedJob) { [ICodeTaskJob]::RequireExistingJob() }
  Get-Content "$DataDir\client.env" -Encoding UTF8 | ForEach-Object {
    $separator = $_.IndexOf('=')
    if ($separator -gt 0) {
      [Environment]::SetEnvironmentVariable($_.Substring(0, $separator), $_.Substring($separator + 1), 'Process')
    }
  }
  $entries = @{
    'client-daemon' = 'daemon\index.js'
    'client-web-gateway' = 'ui\server.js'
  }
  $env:ICODE_INSTALL_ROOT = $Root
  $env:ICODE_DATA_DIR = $DataDir
  $env:ICODE_RUNNER_COMPONENT = $Component
  $env:ICODE_RUNNER_ENTRY = "$Root\app\dist\$($entries[$Component])"
  $env:ICODE_BOOTSTRAP_LOG = $LogFile
  & "$env:SystemRoot\System32\cmd.exe" /d /v:off /s /c '""%ICODE_INSTALL_ROOT%\runtime\node.exe" "%ICODE_INSTALL_ROOT%\app\dist\deploy\platform-command.js" "%ICODE_INSTALL_ROOT%" client-installer deploy/component-runner.js "%ICODE_RUNNER_COMPONENT%" "%ICODE_RUNNER_ENTRY%" >> "%ICODE_BOOTSTRAP_LOG%" 2>&1"'
  exit $LASTEXITCODE
} catch {
  $_ | Out-String | Add-Content $LogFile
  exit 1
}
