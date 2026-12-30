# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param(
  [Parameter(Mandatory=$true)][ValidateSet('inspect','inspect-owned','start','stop','stopped','owns')][string]$Action,
  [Parameter(Mandatory=$true)][string]$Root,
  [Parameter(Mandatory=$true)][ValidateSet('prod','test')][string]$Profile,
  [ValidateSet('daemon','gateway')][string]$Service,
  [Parameter(Mandatory=$true)][int]$ManagementPid,
  [int]$TargetPid,
  [int]$DaemonPid,
  [int]$GatewayPid,
  [string]$ManagementObservers = 'W10='
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$Suffix = if ($Profile -eq 'test') { ' Test' } else { '' }
$ExpectedPowerShell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$Binding = Get-Content -LiteralPath "$Root\state\client-management.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Binding.schemaVersion -ne 1 -or $Binding.platform -ne 'win32' -or $Binding.scope -ne 'user' -or $Binding.root -cne $Root -or $Binding.profile -cne $Profile -or $Binding.owner -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$') { throw 'invalid Windows user binding; SYSTEM installations require explicit migration' }
if ($Binding.instance) { if ($Binding.instance -cnotmatch '^[a-z][a-z0-9-]{0,31}$') { throw 'invalid installation instance' }; $Suffix += " ($($Binding.instance))" }
$OwnerSid = $Binding.owner
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $OwnerSid) { throw 'management command must run as the bound Windows user' }
function Get-AccountSid([string]$Account) {
  if ($Account -match '^S-1-') { return ([Security.Principal.SecurityIdentifier]::new($Account)).Value }
  return ([Security.Principal.NTAccount]::new($Account)).Translate([Security.Principal.SecurityIdentifier]).Value
}
$Names = @{ daemon = "iCode Teams$Suffix Daemon"; gateway = "iCode Teams$Suffix Web Gateway" }
$Components = @{ daemon = 'client-daemon'; gateway = 'client-web-gateway' }
function Test-OwnedProcess([int]$PidToCheck) {
  if ($PidToCheck -le 0) { return $false }
  $Processes = @(Get-CimInstance Win32_Process -Filter "ProcessId = $PidToCheck")
  if ($Processes.Count -ne 1 -or $Processes[0].ExecutablePath -ine "$Root\runtime\node.exe") { return $false }
  $Owner = Invoke-CimMethod -InputObject $Processes[0] -MethodName GetOwnerSid
  if ($Owner.ReturnValue -ne 0) { throw 'cannot determine health process owner' }
  return $Owner.Sid -ceq $OwnerSid
}
try {
  $Selected = @{}
  $States = @()
  foreach ($Name in @('daemon','gateway')) {
    $Matches = @(Get-ScheduledTask -TaskName $Names[$Name] -TaskPath '\' -ErrorAction Stop)
    if ($Matches.Count -ne 1) { throw "service definition missing or ambiguous: $($Names[$Name])" }
    $Task = $Matches[0]
    $ExpectedArguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\app\dist\deploy\windows-start.ps1`" -Component $($Components[$Name])"
    if (@($Task.Actions).Count -ne 1 -or $Task.Actions[0].Execute -ine $ExpectedPowerShell -or $Task.Actions[0].Arguments -cne $ExpectedArguments -or (Get-AccountSid $Task.Principal.UserId) -cne $OwnerSid -or $Task.Principal.LogonType -ne 'Interactive' -or $Task.Principal.RunLevel -ne 'Highest') {
      throw "service does not belong to this installation: $($Names[$Name])"
    }
    if (@($Task.Triggers).Count -ne 1 -or $Task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or (Get-AccountSid $Task.Triggers[0].UserId) -cne $OwnerSid) { throw "service logon trigger differs from installation binding: $($Names[$Name])" }
    $State = switch ("$($Task.State)") { 'Running' { 'running' }; 'Ready' { 'stopped' }; 'Disabled' { 'failed' }; default { 'failed' } }
    $Selected[$Name] = $Task
    $States += @{ name = $Name; state = $State; detail = "$($Task.State)" }
  }
  switch ($Action) {
    'inspect' { ConvertTo-Json -InputObject $States -Compress -Depth 4 }
    'inspect-owned' {
      if ($DaemonPid -lt 0 -or $GatewayPid -lt 0) { throw 'health PIDs must be nonnegative' }
      $Owned = @((Test-OwnedProcess $DaemonPid), (Test-OwnedProcess $GatewayPid))
      ConvertTo-Json -InputObject @{ services = $States; owned = $Owned } -Compress -Depth 4
    }
    'start' { if (!$Service) { throw 'service is required' }; Start-ScheduledTask -InputObject $Selected[$Service] }
    'stop' {
      if (!$Service) { throw 'service is required' }
      [IO.File]::WriteAllText((Join-Path $Root "state\runners\$($Components[$Service]).stop"), '')
      $Deadline = [DateTime]::UtcNow.AddSeconds(12)
      while ($Selected[$Service].State -eq 'Running' -and [DateTime]::UtcNow -lt $Deadline) {
        Start-Sleep -Milliseconds 100
        $Selected[$Service] = Get-ScheduledTask -TaskName $Names[$Service] -TaskPath '\'
      }
      if ($Selected[$Service].State -eq 'Running') { Stop-ScheduledTask -InputObject $Selected[$Service] }
    }
    'owns' {
      if ($TargetPid -le 0) { throw 'target PID is required' }
      ConvertTo-Json -InputObject (Test-OwnedProcess $TargetPid) -Compress
    }
    'stopped' {
      $Observers = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ManagementObservers)) | ConvertFrom-Json)
      $Remaining = @(Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.Equals("$Root\runtime\node.exe", [StringComparison]::OrdinalIgnoreCase) -and $_.ProcessId -ne $ManagementPid -and $(
          $Candidate = $_
          @($Observers | Where-Object { $_.pid -eq $Candidate.ProcessId -and $_.identity -ceq $Candidate.CreationDate.ToUniversalTime().Ticks.ToString() }).Count -eq 0
        )
      })
      ConvertTo-Json -InputObject ($Remaining.Count -eq 0) -Compress
    }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
