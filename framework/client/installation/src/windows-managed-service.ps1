# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param(
  [Parameter(Mandatory=$true)][string]$Root,
  [Parameter(Mandatory=$true)][string]$JobLibrary,
  [Parameter(Mandatory=$true)][string]$Owner,
  [Parameter(Mandatory=$true)][ValidateSet('client-daemon','client-web-gateway')][string]$Component,
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9-]{36}$')][string]$Reservation,
  [Parameter(Mandatory=$true)][ValidateRange(2,2147483647)][int]$ManagerPid,
  [Parameter(Mandatory=$true)][ValidatePattern('^[0-9]{17,19}$')][string]$ManagerBirth
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $Owner) {
  throw 'service runner requires the bound Windows user'
}
if ((Resolve-Path -LiteralPath $Root).Path -cne $Root) { throw 'service runner requires a canonical installation root' }
if (![IO.Path]::IsPathRooted($JobLibrary)) { throw 'managed service requires an absolute Job library path' }

function Commit-Receipt([string]$Path, [string]$Tag, [string]$Content) {
  $Temporary = "$Path.$Tag.tmp"
  try {
    $Stream = [IO.FileStream]::new($Temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $Bytes = [Text.UTF8Encoding]::new($false).GetBytes($Content)
      $Stream.Write($Bytes, 0, $Bytes.Length)
      $Stream.Flush($true)
    } finally {
      $Stream.Dispose()
    }
    [IO.File]::Replace($Temporary, $Path, [NullString]::Value)
  } finally {
    [IO.File]::Delete($Temporary)
  }
}

$Service = if ($Component -eq 'client-daemon') { 'daemon' } else { 'gateway' }
$Receipt = Join-Path $Root "installation\supervisor\$Service.json"
$Lease = [IO.File]::ReadAllText($Receipt) | ConvertFrom-Json
$BootParts = if ($Lease.boot -is [string]) { $Lease.boot.Split(':') } else { @() }
[uint32]$BootCounter = 0
$ValidBoot = $BootParts.Count -eq 2 -and $BootParts[0] -cmatch '^[a-f0-9]{32}$' -and $BootParts[0] -cne ('0' * 32) -and $BootParts[1] -cmatch '^[1-9][0-9]*$' -and [uint32]::TryParse($BootParts[1], [ref]$BootCounter) -and $BootCounter -gt 0
if ($Lease.launch -cne $Reservation -or !$ValidBoot -or $Lease.drained -cne $false) {
  throw 'Windows service runner has no matching reservation'
}
$OwnerProcess = [Diagnostics.Process]::GetProcessById($PID)
$Lease | Add-Member -NotePropertyName runner -NotePropertyValue ([pscustomobject]@{ pid = $PID; birth = $OwnerProcess.StartTime.ToUniversalTime().ToString('o') }) -Force
$Current = [IO.File]::ReadAllText($Receipt) | ConvertFrom-Json
if ($Current.launch -cne $Reservation -or $Current.drained -cne $false) { throw 'service runner reservation changed' }
Commit-Receipt $Receipt $Reservation ($Lease | ConvertTo-Json -Compress -Depth 3)

$Manager = $null
$Job = $null
$Grace = $null
try {
  . ([scriptblock]::Create([IO.File]::ReadAllText($JobLibrary))) -LibraryOnly

  Remove-Item Env:ICODE_INSTALLER_SHA256 -ErrorAction SilentlyContinue
  $env:ICODE_INSTALL_ROOT = $Root
  $Launcher = Join-Path $Root 'app\dist\deploy\windows-start.ps1'
  $PowerShell = Join-Path $PSHOME 'powershell.exe'
  $RunnerDirectory = Join-Path $Root 'state\runners'
  $StopFile = Join-Path $RunnerDirectory ($Component + '.stop')
  $ProcessFile = Join-Path $RunnerDirectory ($Component + '.pid')
  $ChildArguments = [string[]]@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$Launcher,'-Component',$Component,'-ManagedJob')

  $Manager = [ICodeManagedJob]::TrackManager($ManagerPid, [long]$ManagerBirth)
  if ([ICodeManagedJob]::ManagerStopped($Manager)) { return }
  $Job = [ICodeManagedJob]::Start($PowerShell, $ChildArguments, $Root)
  [Console]::WriteLine("ready $($Job.ProcessId)")
  $Control = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false))
  $Request = $Control.ReadLineAsync()
  $StopSent = $false
  while ($Job.Owns($Job.ProcessId)) {
    if (!$Grace -and [ICodeManagedJob]::ManagerStopped($Manager)) {
      $Grace = [DateTime]::UtcNow.AddSeconds(12)
    }
    if (!$Grace -and $Request.IsCompleted) {
      $Line = $Request.GetAwaiter().GetResult()
      if ($null -eq $Line -or $Line -ceq 'stop') {
        $Grace = [DateTime]::UtcNow.AddSeconds(12)
      } elseif ($Line -cmatch '^owns ([1-9][0-9]{0,9})$') {
        $Target = [int]$Matches[1]
        $Answer = $Job.Owns($Target).ToString().ToLowerInvariant()
        [Console]::WriteLine("owned $Target $Answer")
        $Request = $Control.ReadLineAsync()
      } else { throw 'invalid service runner command' }
    }
    if ($Grace) {
      if ([DateTime]::UtcNow -ge $Grace) { break }
      if (!$StopSent -and (Test-Path -LiteralPath $ProcessFile)) {
        $RunnerPid = 0
        if ([int]::TryParse([IO.File]::ReadAllText($ProcessFile), [ref]$RunnerPid) -and $RunnerPid -gt 0 -and $Job.Owns($RunnerPid)) {
          [IO.File]::WriteAllText($StopFile, '')
          $StopSent = $true
        }
      }
    }
    Start-Sleep -Milliseconds 50
  }
} finally {
  try {
    if ($Job) { $Job.Drain(10000) }
    $Lease.drained = $true
    Commit-Receipt $Receipt $Reservation ($Lease | ConvertTo-Json -Compress -Depth 3)
  } finally {
    if ($Job) { $Job.Dispose() }
    if ($Manager) { $Manager.Dispose() }
  }
}
[Console]::WriteLine('drained')
if (!$Grace) { exit 1 }
