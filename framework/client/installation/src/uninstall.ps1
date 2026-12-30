# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param(
  [string]$Root = '',
  [string]$Profile = '',
  [string]$Instance = '',
  [switch]$Purge,
  [switch]$Force,
  [switch]$Detached,
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'

function ConvertTo-WindowsExtendedPath([string]$Path) {
  $Full = [IO.Path]::GetFullPath($Path)
  if ($Full.StartsWith('\\?\')) { return $Full }
  if ($Full.StartsWith('\\')) { return '\\?\UNC\' + $Full.Substring(2) }
  return '\\?\' + $Full
}

function Remove-WindowsPathSafe([string]$Path) {
  if (!$Path) { return }
  try {
    Remove-Item -LiteralPath $Path -Recurse -Force
    return
  } catch {
    $Base = $_.Exception.GetBaseException()
    if ($Base -isnot [IO.PathTooLongException] -and $Base -isnot [IO.DirectoryNotFoundException]) {
      throw
    }
  }
  $Extended = ConvertTo-WindowsExtendedPath $Path
  if ([IO.File]::Exists($Extended)) {
    [IO.File]::SetAttributes($Extended, [IO.FileAttributes]::Normal)
    [IO.File]::Delete($Extended)
    return
  }
  if (![IO.Directory]::Exists($Extended)) { return }
  $Stack = New-Object 'System.Collections.Generic.Stack[string]'
  $Directories = New-Object 'System.Collections.Generic.List[string]'
  $Stack.Push($Extended)
  while ($Stack.Count -gt 0) {
    $Current = $Stack.Pop()
    $Attrs = [IO.File]::GetAttributes($Current)
    if (($Attrs -band [IO.FileAttributes]::ReadOnly) -ne 0) {
      [IO.File]::SetAttributes($Current, ($Attrs -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    $Directories.Add($Current)
    if (($Attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
    foreach ($File in [IO.Directory]::GetFiles($Current)) {
      $FileAttrs = [IO.File]::GetAttributes($File)
      if (($FileAttrs -band [IO.FileAttributes]::ReadOnly) -ne 0) {
        [IO.File]::SetAttributes($File, ($FileAttrs -band (-bnot [IO.FileAttributes]::ReadOnly)))
      }
      [IO.File]::Delete($File)
    }
    foreach ($SubDir in [IO.Directory]::GetDirectories($Current)) {
      $Stack.Push($SubDir)
    }
  }
  for ($Index = $Directories.Count - 1; $Index -ge 0; $Index--) {
    [IO.Directory]::Delete($Directories[$Index], $false)
  }
}

function Test-WindowsPathUnderRoot([string]$Candidate, [string]$TargetRoot) {
  if (!$Candidate -or !$TargetRoot) { return $false }
  $NormCandidate = [IO.Path]::GetFullPath($Candidate).TrimEnd('\')
  $NormRoot = [IO.Path]::GetFullPath($TargetRoot).TrimEnd('\')
  return $NormCandidate.Equals($NormRoot, [StringComparison]::OrdinalIgnoreCase) -or
    $NormCandidate.StartsWith($NormRoot + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Format-WindowsShortcutDetail([object]$Shortcut, [string]$ShortcutPath) {
  $Target = [string]$Shortcut.TargetPath
  $RawArgs = [string]$Shortcut.Arguments
  $Decoded = $RawArgs
  if ($RawArgs -match '-EncodedCommand\s+([A-Za-z0-9+/=]+)') {
    try { $Decoded = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])) }
    catch { $Decoded = $RawArgs }
  }
  "$ShortcutPath (target='$Target', command='$Decoded')"
}

function Remove-WindowsUninstallRegistryEntry([string]$InstallRoot, [string]$InstallProfile, [string]$InstallInstance) {
  $KeyName = 'iCodeTeams' + $(if ($InstallProfile -eq 'test') { 'Test' } else { '' }) + $(if ($InstallInstance) { '-' + $InstallInstance } else { '' })
  $SubKeyPath = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$KeyName"
  $Child = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($SubKeyPath, $false)
  if (!$Child) { return }
  $Location = $null
  try { $Location = [string]$Child.GetValue('InstallLocation', '') }
  finally { $Child.Dispose() }
  if (!$Location -or ([IO.Path]::GetFullPath($Location).TrimEnd('\') -ine $InstallRoot)) { return }
  $Parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall', $true)
  if (!$Parent) { return }
  try {
    $Parent.DeleteSubKeyTree($KeyName, $false)
  } finally {
    $Parent.Dispose()
  }
}

function Get-WindowsAncestorPids([int]$StartPid) {
  $Protected = New-Object 'System.Collections.Generic.HashSet[int]'
  $ByPid = @{}
  foreach ($Proc in @(Get-CimInstance Win32_Process)) {
    $ByPid[[int]$Proc.ProcessId] = [int]$Proc.ParentProcessId
  }
  $Cursor = $StartPid
  while ($Cursor -gt 0 -and $Protected.Add($Cursor)) {
    if ($ByPid.ContainsKey($Cursor)) { $Cursor = $ByPid[$Cursor] } else { break }
  }
  $Protected
}

function Test-WindowsCommandLineMatchesRoot([string]$CommandLine, [string]$TargetRoot) {
  if (!$CommandLine) { return $false }
  $EscapedPlain = [regex]::Escape($TargetRoot)
  $EscapedJson = [regex]::Escape($TargetRoot.Replace('\', '\\'))
  $Pattern = "(?:^|[\s`"''=({,;]|\\\\\?\\)(?:$EscapedPlain|$EscapedJson)(?:$|\\|/|`"|'|[\s,}\]) ;])"
  return [regex]::IsMatch($CommandLine, $Pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
}

function Stop-WindowsOwnedProcessTreeForce([string]$TargetRoot, [string]$ExpectedOwnerSid) {
  $ProtectedPids = Get-WindowsAncestorPids $PID
  $PriorityPattern = '(?:user-supervisor\.js|control-pipe\.exe|windows-managed-service\.ps1|windows-start\.ps1|windows-job\.ps1|windows-service\.ps1)'
  for ($Round = 1; $Round -le 5; $Round++) {
    $MatchedProcesses = @()
    foreach ($Proc in @(Get-CimInstance Win32_Process)) {
      $ProcPid = [int]$Proc.ProcessId
      if ($ProtectedPids.Contains($ProcPid)) { continue }
      $Exe = if ($Proc.ExecutablePath) { ([string]$Proc.ExecutablePath) -replace '^\\\\\?\\', '' } else { '' }
      $Cmd = if ($Proc.CommandLine) { [string]$Proc.CommandLine } else { '' }
      $ExeUnderRoot = $Exe -and $Exe.StartsWith($TargetRoot + '\', [StringComparison]::OrdinalIgnoreCase)
      $CmdUnderRoot = Test-WindowsCommandLineMatchesRoot $Cmd $TargetRoot
      if (!$ExeUnderRoot -and !$CmdUnderRoot) { continue }
      $OwnerResult = Invoke-CimMethod -InputObject $Proc -MethodName GetOwnerSid
      if ($OwnerResult.ReturnValue -ne 0 -or $OwnerResult.Sid -cne $ExpectedOwnerSid) {
        if ($ExeUnderRoot) { throw "installed process does not belong to the bound Windows user: pid=$ProcPid ($($Proc.Name))" }
        continue
      }
      $IsPriority = ($Exe -match 'control-pipe\.exe$') -or ($Cmd -match $PriorityPattern)
      $MatchedProcesses += [pscustomobject]@{ Pid = $ProcPid; Name = [string]$Proc.Name; Priority = $IsPriority }
    }
    if ($MatchedProcesses.Count -eq 0) { return }
    $Ordered = @($MatchedProcesses | Where-Object { $_.Priority }) + @($MatchedProcesses | Where-Object { !$_.Priority })
    foreach ($Item in $Ordered) {
      $Stopped = Stop-Process -Id $Item.Pid -Force -PassThru -ErrorAction SilentlyContinue
      if ($Stopped) {
        try {
          if (!$Stopped.WaitForExit(10000)) {
            throw "installed process did not exit: pid=$($Item.Pid) ($($Item.Name))"
          }
        } finally { $Stopped.Dispose() }
      }
    }
    Start-Sleep -Milliseconds 250
  }
  $Remaining = @()
  foreach ($Proc in @(Get-CimInstance Win32_Process)) {
    $ProcPid = [int]$Proc.ProcessId
    if ($ProtectedPids.Contains($ProcPid)) { continue }
    $Exe = if ($Proc.ExecutablePath) { ([string]$Proc.ExecutablePath) -replace '^\\\\\?\\', '' } else { '' }
    $Cmd = if ($Proc.CommandLine) { [string]$Proc.CommandLine } else { '' }
    if (($Exe -and $Exe.StartsWith($TargetRoot + '\', [StringComparison]::OrdinalIgnoreCase)) -or (Test-WindowsCommandLineMatchesRoot $Cmd $TargetRoot)) {
      $OwnerResult = Invoke-CimMethod -InputObject $Proc -MethodName GetOwnerSid
      if ($OwnerResult.ReturnValue -eq 0 -and $OwnerResult.Sid -ceq $ExpectedOwnerSid) {
        $Remaining += "pid=$ProcPid ($($Proc.Name))"
      }
    }
  }
  if ($Remaining.Count -gt 0) {
    throw ("force uninstall could not stop processes owned by '$TargetRoot': " + ($Remaining -join ', '))
  }
}

function Remove-WindowsOwnedMarkerFileForce([string]$FilePath, [string]$TargetRoot, [string]$InstallProfile, [string]$PrefixPattern) {
  if (!(Test-Path -LiteralPath $FilePath -PathType Leaf)) { return }
  $Item = Get-Item -LiteralPath $FilePath -Force
  if ($Item.PSIsContainer -or ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Item.Length -gt 65536) { return }
  $Lines = [IO.File]::ReadAllLines($FilePath, [Text.Encoding]::UTF8)
  foreach ($Line in $Lines | Select-Object -First 2) {
    if ($Line -cmatch $PrefixPattern) {
      try {
        $Marker = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[1])) | ConvertFrom-Json
        if ($Marker.profile -ceq $InstallProfile -and ([IO.Path]::GetFullPath([string]$Marker.root).TrimEnd('\') -ieq $TargetRoot)) {
          [IO.File]::Delete($FilePath)
        }
      } catch {
        Write-Warning "Skipping unreadable launcher marker: $FilePath"
      }
      return
    }
  }
}

function Remove-WindowsOwnedLaunchersForce([string]$TargetRoot, [string]$InstallProfile, [string]$InstallInstance) {
  $CommandName = if ($InstallProfile -eq 'test' -and $InstallInstance -eq 'main') { 'icode-teams-main' } else {
    $(if ($InstallProfile -eq 'test') { 'icode-teams-test' } else { 'icode-teams' }) + $(if ($InstallInstance) { "-$InstallInstance" } else { '' })
  }
  $BaseNames = @($CommandName)
  if ($InstallProfile -eq 'test' -and $InstallInstance -eq 'main') { $BaseNames += 'icode-teams-test-main' }
  $Dirs = @(
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft\WindowsApps'),
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'iCodeTeamsCommands'),
    (Join-Path $env:ProgramData 'iCodeTeamsCommands'),
    (Join-Path $TargetRoot 'bin')
  )
  foreach ($Dir in $Dirs) {
    if (!$Dir -or !(Test-Path -LiteralPath $Dir -PathType Container)) { continue }
    foreach ($BaseName in $BaseNames) {
      Remove-WindowsOwnedMarkerFileForce (Join-Path $Dir ($BaseName + '.cmd')) $TargetRoot $InstallProfile '^rem icode-teams-management:([A-Za-z0-9+/=]+)$'
      Remove-WindowsOwnedMarkerFileForce (Join-Path $Dir $BaseName) $TargetRoot $InstallProfile '^# icode-teams-management:([A-Za-z0-9+/=]+)$'
      Remove-WindowsOwnedMarkerFileForce (Join-Path $Dir ($BaseName + '.command.ps1')) $TargetRoot $InstallProfile '^# icode-teams-management:([A-Za-z0-9+/=]+)$'
    }
  }
  $InstallationDir = Join-Path $TargetRoot 'installation'
  if (Test-Path -LiteralPath $InstallationDir -PathType Container) {
    foreach ($BaseName in $BaseNames) {
      Remove-WindowsOwnedMarkerFileForce (Join-Path $InstallationDir ($BaseName + '.command.ps1')) $TargetRoot $InstallProfile '^# icode-teams-management:([A-Za-z0-9+/=]+)$'
    }
  }
}

function Remove-WindowsOwnedShortcutsForce([string]$TargetRoot, [string]$Suffix) {
  $Shell = New-Object -ComObject WScript.Shell
  $DecodeShortcutArgs = {
    param([object]$ShortcutObj)
    $ArgsText = [string]$ShortcutObj.Arguments
    if ($ArgsText -match '-EncodedCommand\s+([A-Za-z0-9+/=]+)') {
      try { $ArgsText = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])) }
      catch { $ArgsText = [string]$ShortcutObj.Arguments }
    }
    $ArgsText
  }
  foreach ($Desktop in @([Environment]::GetFolderPath('DesktopDirectory'), [Environment]::GetFolderPath('CommonDesktopDirectory'))) {
    if (!$Desktop) { continue }
    $ShortcutPath = Join-Path $Desktop "iCode Teams$Suffix.lnk"
    if (!(Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { continue }
    $ArgsText = & $DecodeShortcutArgs ($Shell.CreateShortcut($ShortcutPath))
    $ExpectedLaunch = "$TargetRoot\desktop\launch.ps1"
    if ($ArgsText.IndexOf($ExpectedLaunch, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      [IO.File]::Delete($ShortcutPath)
    }
  }
  $Programs = [Environment]::GetFolderPath('Programs')
  if ($Programs) {
    $StartMenuDir = Join-Path $Programs "iCode Teams$Suffix"
    if (Test-Path -LiteralPath $StartMenuDir -PathType Container) {
      $StartMenuItem = Get-Item -LiteralPath $StartMenuDir -Force
      if (!($StartMenuItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $Checks = @(
          @{ Name = 'iCode Teams.lnk'; Marker = "$TargetRoot\desktop\launch.ps1" },
          @{ Name = ([char]0x5378 + [char]0x8F7D + ' iCode Teams.lnk'); Marker = "$TargetRoot\uninstall.ps1" }
        )
        foreach ($Check in $Checks) {
          $LinkPath = Join-Path $StartMenuDir $Check.Name
          if (!(Test-Path -LiteralPath $LinkPath -PathType Leaf)) { continue }
          $ArgsText = & $DecodeShortcutArgs ($Shell.CreateShortcut($LinkPath))
          if ($ArgsText.IndexOf($Check.Marker, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            [IO.File]::Delete($LinkPath)
          }
        }
        if (@(Get-ChildItem -LiteralPath $StartMenuDir -Force).Count -eq 0) {
          Remove-Item -LiteralPath $StartMenuDir -Force
        }
      }
    }
  }
}

function Remove-WindowsOwnedTasksForce([string]$TargetRoot, [string]$ExpectedOwnerSid, [string]$Suffix) {
  $Tasks = @()
  try { $Tasks = @(Get-ScheduledTask) } catch { return }
  $Names = @('Client','Core','UI','Daemon','Web Gateway') | ForEach-Object { "iCode Teams$Suffix $_" }
  foreach ($Task in $Tasks) {
    $IsManagedName = ($Task.TaskName -in $Names) -or $Task.TaskName.StartsWith('icode-teams-install-', [StringComparison]::OrdinalIgnoreCase)
    if (!$IsManagedName) { continue }
    $TaskSid = try {
      if ($Task.Principal.UserId -match '^S-1-') { $Task.Principal.UserId }
      else { ([Security.Principal.NTAccount]::new($Task.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value }
    } catch { '' }
    if ($TaskSid -cne $ExpectedOwnerSid) { continue }
    $Actions = @($Task.Actions)
    $Owned = $false
    foreach ($Action in $Actions) {
      $Exec = if ($Action.Execute) { [string]$Action.Execute } else { '' }
      $Arg = if ($Action.Arguments) { [string]$Action.Arguments } else { '' }
      if ($Exec.StartsWith($TargetRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or (Test-WindowsCommandLineMatchesRoot $Arg $TargetRoot)) {
        $Owned = $true
        break
      }
    }
    if ($Owned) {
      Stop-ScheduledTask -InputObject $Task -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -InputObject $Task -Confirm:$false
    }
  }
}

function Invoke-WindowsForceUninstall([string]$TargetRoot, [string]$InstallProfile, [string]$InstallInstance, [string]$Suffix, [string]$ExpectedOwnerSid, [bool]$PurgeMode) {
  Stop-WindowsOwnedProcessTreeForce $TargetRoot $ExpectedOwnerSid
  Remove-WindowsOwnedTasksForce $TargetRoot $ExpectedOwnerSid $Suffix
  Remove-WindowsOwnedLaunchersForce $TargetRoot $InstallProfile $InstallInstance
  Remove-WindowsOwnedShortcutsForce $TargetRoot $Suffix
  Remove-WindowsUninstallRegistryEntry $TargetRoot $InstallProfile $InstallInstance
  if (Test-Path -LiteralPath $TargetRoot) {
    if ($PurgeMode) {
      Get-ChildItem -LiteralPath $TargetRoot -Force | Where-Object { $_.Name -notin @('chrys') } | ForEach-Object { Remove-WindowsPathSafe $_.FullName }
      Write-Host 'iCode Teams force-uninstalled; Teams data purged. Chrys retained if present.'
    } else {
      foreach ($Directory in @('app', 'runtime', 'electron', 'desktop', 'base-previous')) {
        $Path = Join-Path $TargetRoot $Directory
        if (Test-Path -LiteralPath $Path) { Remove-WindowsPathSafe $Path }
      }
      $Entry = Join-Path $TargetRoot 'uninstall.ps1'
      if (Test-Path -LiteralPath $Entry) { Remove-WindowsPathSafe $Entry }
      Write-Host 'iCode Teams force-uninstalled; state, device identity, plugin data and Core/plugin caches retained.'
    }
  } else {
    Write-Host "iCode Teams force-uninstalled; leftover processes, launchers and shortcuts for '$TargetRoot' were cleaned."
  }
}

$DefaultCommand = $null
if (!$Root -and $PSScriptRoot -and ((Test-Path -LiteralPath (Join-Path $PSScriptRoot 'state') -PathType Container) -or (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'uninstall.ps1') -PathType Leaf))) {
  $Root = $PSScriptRoot
}
if (!$Root) {
  $Name = if ($Profile -eq 'test' -and $Instance -eq 'main') { 'icode-teams-main.cmd' } elseif ($Profile -eq 'test') { if ($Instance) { "icode-teams-test-$Instance.cmd" } else { 'icode-teams-test.cmd' } } else { if ($Instance) { "icode-teams-$Instance.cmd" } else { 'icode-teams.cmd' } }
  $CommandPaths = @(
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Microsoft\WindowsApps\$Name"),
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "iCodeTeamsCommands\$Name"),
    (Join-Path $env:ProgramData "iCodeTeamsCommands\$Name")
  )
  $Candidates = @($CommandPaths | Where-Object { Test-Path -LiteralPath $_ })
  if ($Candidates.Count -gt 1) { throw 'multiple Windows launchers claim the same installation instance; specify -Root' }
  $DefaultCommandPath = if ($Candidates.Count -eq 1) { $Candidates[0] }
  if ($DefaultCommandPath) {
    $Item = Get-Item -LiteralPath $DefaultCommandPath -Force
    if ($Item.PSIsContainer -or ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Item.Length -gt 65536) { throw 'invalid client launcher' }
    $Lines = [IO.File]::ReadAllLines($DefaultCommandPath, [Text.Encoding]::UTF8)
    if ($Lines.Count -lt 2 -or $Lines[1] -cnotmatch '^rem icode-teams-management:([A-Za-z0-9+/=]+)$') { throw 'invalid installation marker' }
    $Marker = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[1])) | ConvertFrom-Json
    $DefaultProfile = if ($Profile -eq 'test') { 'test' } else { 'prod' }
    if ($Marker.profile -cne $DefaultProfile -or ![IO.Path]::IsPathRooted([string]$Marker.root)) { throw 'invalid installation marker' }
    $DefaultCommand = $DefaultCommandPath
    $Root = $Marker.root
  } else {
    $ProductDirectory = if ($Profile -eq 'test') { 'iCodeTeamsTest' } else { 'iCodeTeams' }
    $MachineRoot = Join-Path $env:ProgramData $ProductDirectory
    $Root = if ([IO.File]::Exists((Join-Path $MachineRoot 'state\client-management.json'))) { $MachineRoot } else { 'D:\' + $ProductDirectory }
  }
}

$FullRoot = [IO.Path]::GetFullPath($Root).TrimEnd('\')
if ($FullRoot -in @('', [IO.Path]::GetPathRoot($FullRoot).TrimEnd('\'), $env:ProgramData.TrimEnd('\'), $env:USERPROFILE.TrimEnd('\'), $env:SystemRoot.TrimEnd('\'))) { throw "refusing unsafe install root: $FullRoot" }

$Unattended = [bool]($NonInteractive -or $Force -or $Detached -or $env:CI -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or $Host.Name -ne 'ConsoleHost' -or ([Environment]::GetCommandLineArgs() -match '^-noni(?:nteractive)?$'))
if (!$Unattended) {
  $DisplayProfile = $Profile
  if (!$DisplayProfile -and (Test-Path -LiteralPath "$FullRoot\state\client.env" -PathType Leaf)) {
    $ProfileLine = Get-Content -LiteralPath "$FullRoot\state\client.env" | Where-Object { $_ -like 'ICODE_PROFILE=*' } | Select-Object -First 1
    if ($ProfileLine) { $DisplayProfile = $ProfileLine.Substring('ICODE_PROFILE='.Length) }
  }
  $DisplayInstance = $Instance
  if (!$DisplayInstance -and (Test-Path -LiteralPath "$FullRoot\state\client.env" -PathType Leaf)) {
    $InstanceLine = Get-Content -LiteralPath "$FullRoot\state\client.env" | Where-Object { $_ -like 'ICODE_INSTALL_INSTANCE=*' } | Select-Object -First 1
    if ($InstanceLine) { $DisplayInstance = $InstanceLine.Substring('ICODE_INSTALL_INSTANCE='.Length) }
  }
  $DisplaySuffix = if ($DisplayProfile -eq 'test') { ' Test' } else { '' }
  if ($DisplayInstance) { $DisplaySuffix += " ($DisplayInstance)" }
  Write-Host "`nUninstall iCode Teams$DisplaySuffix"
  Write-Host "Installation directory: $FullRoot"
  if ($Purge) { Write-Host 'Mode: Purge Teams data (Chrys retained if present).' }
  else { Write-Host 'Mode: Remove program and shortcuts (state and plugin data retained).' }
  $ConfirmUninstall = Read-Host '[Y] Confirm uninstall    [N] Cancel'
  if ($ConfirmUninstall -ine 'y') {
    Write-Host 'Uninstall cancelled.'
    return
  }
}

if (!$Detached) {
  $CurrentLocation = try { (Get-Location).ProviderPath } catch { '' }
  $ScriptInsideRoot = $PSCommandPath -and (Test-WindowsPathUnderRoot $PSCommandPath $FullRoot)
  $CwdInsideRoot = $CurrentLocation -and (Test-WindowsPathUnderRoot $CurrentLocation $FullRoot)
  if ($ScriptInsideRoot) {
    $TempScript = Join-Path ([IO.Path]::GetTempPath()) ('icode-teams-uninstall-' + [guid]::NewGuid().ToString('N') + '.ps1')
    [IO.File]::Copy($PSCommandPath, $TempScript, $false)
    $OriginalLocation = $CurrentLocation
    if ($CwdInsideRoot) { Push-Location -LiteralPath ([IO.Path]::GetTempPath()) }
    try {
      $Forward = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $TempScript, '-Root', $FullRoot, '-Detached')
      if ($Profile) { $Forward += @('-Profile', $Profile) }
      if ($Instance) { $Forward += @('-Instance', $Instance) }
      if ($Purge.IsPresent) { $Forward += '-Purge' }
      if ($Force.IsPresent) { $Forward += '-Force' }
      if ($NonInteractive.IsPresent) { $Forward += '-NonInteractive' }
      $PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
      & $PowerShellExe @Forward
      $ChildExit = $LASTEXITCODE
    } finally {
      if (Test-Path -LiteralPath $TempScript) { Remove-Item -LiteralPath $TempScript -Force -ErrorAction SilentlyContinue }
      if ($CwdInsideRoot -and $OriginalLocation -and (Test-Path -LiteralPath $OriginalLocation -PathType Container)) { Pop-Location }
    }
    exit $ChildExit
  } elseif ($CwdInsideRoot) {
    Set-Location -LiteralPath ([IO.Path]::GetTempPath())
  }
}

$CurrentUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$RootExists = Test-Path -LiteralPath $FullRoot
if ($RootExists) {
  $RootItem = Get-Item -LiteralPath $FullRoot -Force
  if (!$RootItem.PSIsContainer -or ($RootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'install root must be an existing directory, not a link' }
}

if (!$Profile -and $RootExists -and (Test-Path -LiteralPath "$FullRoot\state\client.env" -PathType Leaf)) {
  $ProfileLine = Get-Content -LiteralPath "$FullRoot\state\client.env" | Where-Object { $_ -like 'ICODE_PROFILE=*' } | Select-Object -First 1
  if ($ProfileLine) { $Profile = $ProfileLine.Substring('ICODE_PROFILE='.Length) }
}
if (!$Profile) { $Profile = 'prod' }
if ($Profile -notin @('prod','test')) { throw 'profile must be prod or test' }

$BindingPath = Join-Path $FullRoot 'state\client-management.json'
$Binding = $null
$DamageReason = $null
if (!$RootExists) {
  $DamageReason = "installation root does not exist: $FullRoot"
} elseif (![IO.File]::Exists($BindingPath)) {
  $DamageReason = "installation binding is missing: $BindingPath"
} else {
  try {
    $Binding = Get-Content -LiteralPath $BindingPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    $DamageReason = "installation binding is corrupt ($BindingPath): $($_.Exception.Message)"
  }
}

if ($Binding) {
  if ($DefaultCommand -and ($Binding.commandPath -ine $DefaultCommand -or $Binding.instance)) { throw 'installation marker does not match local state' }
  if ($Binding.schemaVersion -ne 1 -or $Binding.platform -ne 'win32' -or $Binding.scope -ne 'user' -or $Binding.root -cne $FullRoot -or $Binding.owner -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$') { throw 'invalid Windows user binding; SYSTEM installations require explicit migration' }
  if ($CurrentUserSid -cne $Binding.owner) { throw 'entrypoint must run as the bound Windows user' }
  if ($Binding.profile -cne $Profile) { throw 'uninstall profile differs from installation binding' }
  if ($Instance -and $Instance -cne [string]$Binding.instance) { throw 'uninstall instance differs from installation binding' }
  if ($Binding.instance -and $Binding.instance -cnotmatch '^[a-z][a-z0-9-]{0,31}$') { throw 'invalid installation instance' }
  $Instance = [string]$Binding.instance
} else {
  if (!$Instance -and $RootExists -and (Test-Path -LiteralPath "$FullRoot\state\client.env" -PathType Leaf)) {
    $InstanceLine = Get-Content -LiteralPath "$FullRoot\state\client.env" | Where-Object { $_ -like 'ICODE_INSTALL_INSTANCE=*' } | Select-Object -First 1
    if ($InstanceLine) { $Instance = $InstanceLine.Substring('ICODE_INSTALL_INSTANCE='.Length) }
  }
  if ($Instance -and $Instance -cnotmatch '^[a-z][a-z0-9-]{0,31}$') { throw 'invalid installation instance' }
}

$ProfileSuffix = if ($Profile -eq 'test') { ' Test' } else { '' }
if ($Instance) { $ProfileSuffix += " ($Instance)" }

if ($DamageReason -and !$Force) {
  $Unattended = [bool]($env:CI -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or $Host.Name -ne 'ConsoleHost' -or ([Environment]::GetCommandLineArgs() -match '^-noni(?:nteractive)?$'))
  $Hint = "Re-run with -Force$(if($Purge){' -Purge'}else{''}) to perform OS-native cleanup for '$FullRoot'."
  if ($Unattended) {
    throw "installation is incomplete or damaged ($DamageReason). $Hint"
  }
  Write-Host "`nInstallation is incomplete or damaged: $DamageReason"
  Write-Host $Hint
  $Confirm = Read-Host '[F] Force OS-native cleanup now    [Q] Cancel'
  if ($Confirm -ieq 'f') {
    $Force = $true
  } else {
    throw "installation is incomplete or damaged ($DamageReason). Uninstall cancelled."
  }
}

if ($Force) {
  $ExpectedOwner = if ($Binding) { $Binding.owner } else { $CurrentUserSid }
  Invoke-WindowsForceUninstall $FullRoot $Profile $Instance $ProfileSuffix $ExpectedOwner ([bool]$Purge)
  return
}

$UninstallTraceEnded = $false
$UninstallTraceAvailable = $false
function Write-UninstallTraceRecord([string]$Kind, [string]$Name, [string]$Status, [hashtable]$Attributes) {
  $Now=[DateTime]::UtcNow.ToString('o'); $Record=[ordered]@{kind=$Kind;operationId=$script:UninstallTraceId;traceId=$script:UninstallTraceId;spanId=if($Kind -eq 'span'){$script:UninstallTraceSpan}else{[guid]::NewGuid().ToString('N').Substring(0,16)};name=$Name;componentId='installer';nodeId='local';version='bootstrap';startedAt=$script:UninstallTraceStarted;endedAt=$Now;status=$Status;attributes=$Attributes}
  if($Kind -ne 'span'){$Record.parentSpanId=$script:UninstallTraceSpan}elseif($script:UninstallTraceParentSpan){$Record.parentSpanId=$script:UninstallTraceParentSpan}
  if($Status -eq 'error'){$Record['error']=[ordered]@{type='InstallerFailure';message='native client operation failed'}}
  [IO.File]::AppendAllText($script:UninstallTracePath,(($Record|ConvertTo-Json -Compress -Depth 4)+"`n"),[Text.UTF8Encoding]::new($false))
}
function Start-UninstallTrace {
  if("$env:ICODE_INSTALL_TRACEPARENT" -match '^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$'){$script:UninstallTraceId=$Matches[1];$script:UninstallTraceParentSpan=$Matches[2]}else{$script:UninstallTraceId=[guid]::NewGuid().ToString('N');$script:UninstallTraceParentSpan=$null}
  $script:UninstallTraceSpan=[guid]::NewGuid().ToString('N').Substring(0,16);$script:UninstallTraceStarted=[DateTime]::UtcNow.ToString('o')
  $Directory=Join-Path $FullRoot 'logs\operations';[IO.Directory]::CreateDirectory($Directory)|Out-Null;$script:UninstallTracePath=Join-Path $Directory ($script:UninstallTraceId+'.ndjson')
  $Stream=[IO.File]::Open($script:UninstallTracePath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read);$Stream.Dispose()
  Write-UninstallTraceRecord event operation.started ok @{name='client.uninstall';profile=$Profile}
}
function Complete-UninstallTrace([int]$ExitCode){if($script:UninstallTraceEnded -or !$script:UninstallTraceAvailable){return};$script:UninstallTraceEnded=$true;$Status=if($ExitCode -eq 0){'ok'}else{'error'};$Terminal=if($ExitCode -eq 0){'operation.completed'}else{'operation.failed'};try{Write-UninstallTraceRecord event $Terminal $Status @{name='client.uninstall';profile=$Profile;exitCode=$ExitCode};Write-UninstallTraceRecord span client.uninstall $Status @{profile=$Profile;exitCode=$ExitCode}}catch{Write-Warning 'optional uninstall Trace could not be completed'}}
try { Start-UninstallTrace; $UninstallTraceAvailable=$true } catch { Write-Warning 'optional uninstall Trace could not be started' }
$UninstallFailure=$null
try {
$ManagementLock = Join-Path $FullRoot 'client-management.lock'
$ManagementLockHandle = [IO.File]::Open($ManagementLock, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try {
$NodeManaged = $Binding.serviceManager -ceq 'node'
if ($Binding.serviceManager -and !$NodeManaged) { throw 'unknown Windows service manager' }
if (!$NodeManaged) {
$Tasks = @(Get-ScheduledTask)
$OwnedTasks = @()
foreach ($Name in (@('Client','Core','UI','Daemon','Web Gateway') | ForEach-Object { "iCode Teams$ProfileSuffix $_" })) {
  foreach ($Task in $Tasks | Where-Object { $_.TaskName -eq $Name }) {
    $TaskSid = if ($Task.Principal.UserId -match '^S-1-') { $Task.Principal.UserId } else { ([Security.Principal.NTAccount]::new($Task.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value }
    if ($TaskSid -cne $Binding.owner -or @($Task.Actions).Count -ne 1 -or !$Task.Actions[0].Arguments.Contains('-File "' + $FullRoot + '\')) { throw "task does not belong to installation: $Name" }
    $OwnedTasks += $Task
  }
}
}
$Shell = New-Object -ComObject WScript.Shell
$PowerShellTarget = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$QuotedRoot = $FullRoot.Replace("'", "''")
$LaunchCommand = "& '$QuotedRoot\desktop\launch.ps1'"
$ShortcutArguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($LaunchCommand))
$PreviousShortcutArguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$FullRoot\desktop\launch.ps1`""
$UninstallShortcutCommand = "& '$QuotedRoot\uninstall.ps1' -Root '$QuotedRoot' -Profile '$Profile'"
if ($Instance) { $UninstallShortcutCommand += " -Instance '$($Instance.Replace("'","''"))'" }
$UninstallShortcutArguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($UninstallShortcutCommand))
$Desktop = if ($NodeManaged) { [Environment]::GetFolderPath('DesktopDirectory') } else { [Environment]::GetFolderPath('CommonDesktopDirectory') }
$Shortcut = if ($Desktop) { Join-Path $Desktop "iCode Teams$ProfileSuffix.lnk" }
if ($Shortcut -and (Test-Path -LiteralPath $Shortcut)) {
  $InstalledShortcut = $Shell.CreateShortcut($Shortcut)
  if ($NodeManaged -and $InstalledShortcut.TargetPath -ne $PowerShellTarget) { throw ('desktop shortcut belongs to another installation: ' + (Format-WindowsShortcutDetail $InstalledShortcut $Shortcut)) }
  if ($InstalledShortcut.Arguments -cne $ShortcutArguments -and $InstalledShortcut.Arguments -cne $PreviousShortcutArguments) { throw ('desktop shortcut belongs to another installation: ' + (Format-WindowsShortcutDetail $InstalledShortcut $Shortcut)) }
}
$StartMenuDir = $null
$StartMenuLaunchShortcut = $null
$StartMenuUninstallShortcut = $null
if ($NodeManaged) {
  $Programs = [Environment]::GetFolderPath('Programs')
  if ($Programs) {
    $StartMenuDir = Join-Path $Programs "iCode Teams$ProfileSuffix"
    if (Test-Path -LiteralPath $StartMenuDir) {
      $StartMenuItem = Get-Item -LiteralPath $StartMenuDir -Force
      if (!$StartMenuItem.PSIsContainer -or ($StartMenuItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "start menu entry is not a directory: $StartMenuDir"
      }
      $StartMenuLaunchShortcut = Join-Path $StartMenuDir 'iCode Teams.lnk'
      if (Test-Path -LiteralPath $StartMenuLaunchShortcut) {
        $InstalledStartLaunch = $Shell.CreateShortcut($StartMenuLaunchShortcut)
        if ($InstalledStartLaunch.TargetPath -ne $PowerShellTarget -or ($InstalledStartLaunch.Arguments -cne $ShortcutArguments -and $InstalledStartLaunch.Arguments -cne $PreviousShortcutArguments)) {
          throw ('start menu launch shortcut belongs to another installation: ' + (Format-WindowsShortcutDetail $InstalledStartLaunch $StartMenuLaunchShortcut))
        }
      }
      $StartMenuUninstallShortcut = Join-Path $StartMenuDir ([char]0x5378 + [char]0x8F7D + ' iCode Teams.lnk')
      if (Test-Path -LiteralPath $StartMenuUninstallShortcut) {
        $InstalledStartUninstall = $Shell.CreateShortcut($StartMenuUninstallShortcut)
        if ($InstalledStartUninstall.TargetPath -ne $PowerShellTarget -or $InstalledStartUninstall.Arguments -cne $UninstallShortcutArguments) {
          throw ('start menu uninstall shortcut belongs to another installation: ' + (Format-WindowsShortcutDetail $InstalledStartUninstall $StartMenuUninstallShortcut))
        }
      }
    }
  }
}
if (Test-Path "$FullRoot\state\client-management.json" -PathType Leaf) {
  if (!(Test-Path -LiteralPath "$FullRoot\runtime\node.exe" -PathType Leaf)) {
    throw "installation is incomplete or damaged (installed Node runtime is missing: $FullRoot\runtime\node.exe). Re-run with -Force$(if($Purge){' -Purge'}else{''}) to perform OS-native cleanup."
  }
  if (!(Test-Path -LiteralPath "$FullRoot\app\dist\deploy\platform-command.js" -PathType Leaf)) {
    throw "installation is incomplete or damaged (installed platform dispatcher is missing: $FullRoot\app\dist\deploy\platform-command.js). Re-run with -Force$(if($Purge){' -Purge'}else{''}) to perform OS-native cleanup."
  }
  $UninstallNotifyMode = if ($Purge) { 'purge' } else { 'retain' }
  $UninstallNotifyOutcome = & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer deploy/management-install.js notify-uninstall $FullRoot $Profile $UninstallNotifyMode
  if ($LASTEXITCODE -ne 0) { $UninstallNotifyOutcome = 'failed'; Write-Warning 'server uninstall notification could not be completed' }
  try { Write-UninstallTraceRecord event 'client.uninstall.server.notified' ok @{profile=$Profile; purge=[bool]$Purge; outcome="$UninstallNotifyOutcome"} } catch { Write-Warning 'optional uninstall Trace stage could not be written' }
  $env:ICODE_INSTALLER_SHA256 = & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer --pin
  if ($LASTEXITCODE -ne 0) { throw "could not select installer version; if the installation is damaged, re-run with -Force" }
  & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer deploy/management-install.js stop $FullRoot $Profile
  if ($LASTEXITCODE -ne 0) { throw 'client services did not stop' }
  if ($NodeManaged) {
    & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer deploy/management-install.js shutdown-supervisor $FullRoot $Profile
    if ($LASTEXITCODE -ne 0) { throw 'Teams supervisor did not shut down' }
  }
  & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer deploy/management-install.js uninstall-hooks $FullRoot $Profile
  if ($LASTEXITCODE -ne 0) { throw 'git Hooks were not cleaned up' }
  try { Write-UninstallTraceRecord event 'client.uninstall.hooks.cleaned' ok @{profile=$Profile} } catch { Write-Warning 'optional uninstall Trace stage could not be written' }
}
if (!$NodeManaged) {
foreach ($Task in $OwnedTasks) {
  Stop-ScheduledTask -InputObject $Task
  Unregister-ScheduledTask -InputObject $Task -Confirm:$false
}
}
if ($Shortcut -and (Test-Path -LiteralPath $Shortcut)) {
  Remove-Item -LiteralPath $Shortcut -Force
}
if ($StartMenuLaunchShortcut -and (Test-Path -LiteralPath $StartMenuLaunchShortcut)) {
  Remove-Item -LiteralPath $StartMenuLaunchShortcut -Force
}
if ($StartMenuUninstallShortcut -and (Test-Path -LiteralPath $StartMenuUninstallShortcut)) {
  Remove-Item -LiteralPath $StartMenuUninstallShortcut -Force
}
if ($StartMenuDir -and (Test-Path -LiteralPath $StartMenuDir -PathType Container) -and @(Get-ChildItem -LiteralPath $StartMenuDir -Force).Count -eq 0) {
  Remove-Item -LiteralPath $StartMenuDir -Force
}
Remove-WindowsUninstallRegistryEntry $FullRoot $Profile $Instance
if (Test-Path "$FullRoot\state\client-management.json" -PathType Leaf) {
  & "$FullRoot\runtime\node.exe" "$FullRoot\app\dist\deploy\platform-command.js" $FullRoot client-installer deploy/management-install.js remove $FullRoot $Profile
  if ($LASTEXITCODE -ne 0) { throw 'could not remove management command' }
}
if (!$NodeManaged) {
Get-CimInstance Win32_Process | Where-Object {
  $_.ExecutablePath -and (($_.ExecutablePath -replace '^\\\\\?\\', '').StartsWith("$FullRoot\", [StringComparison]::OrdinalIgnoreCase))
} | ForEach-Object {
  $Owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid
  if ($Owner.ReturnValue -ne 0 -or $Owner.Sid -cne $Binding.owner) { throw 'installed process does not belong to the bound Windows user' }
  $StoppedProcess = Stop-Process -Id $_.ProcessId -Force -PassThru
  try {
    if (!$StoppedProcess.WaitForExit(30000)) { throw "installed process did not exit: $($_.ProcessId)" }
  } finally { $StoppedProcess.Dispose() }
}
}
if ($Purge) {
  try { Write-UninstallTraceRecord event 'client.uninstall.purge.started' ok @{profile=$Profile} } catch { Write-Warning 'optional uninstall Trace stage could not be written' }
  Get-ChildItem -LiteralPath $FullRoot -Force | Where-Object { $_.Name -notin @('chrys','client-management.lock') } | ForEach-Object { Remove-WindowsPathSafe $_.FullName }
} else {
  foreach ($Directory in @('app', 'runtime', 'electron', 'desktop', 'base-previous')) {
    $Path = Join-Path $FullRoot $Directory
    if (Test-Path -LiteralPath $Path) { Remove-WindowsPathSafe $Path }
  }
  $Entry = Join-Path $FullRoot 'uninstall.ps1'
  if (Test-Path -LiteralPath $Entry) { Remove-WindowsPathSafe $Entry }
}
} finally {
  $ManagementLockHandle.Dispose()
}
if ($Purge) {
  Remove-Item -LiteralPath $ManagementLock -Force
  Write-Host 'iCode Teams uninstalled; Teams data purged. Chrys retained if present.'
} else {
  Write-Host 'iCode Teams uninstalled; state, device identity, plugin data and Core/plugin caches retained.'
}
} catch { $UninstallFailure=$_ } finally { if (!$Purge -or $UninstallFailure) { Complete-UninstallTrace $(if($UninstallFailure){1}else{0}) } }
if($UninstallFailure){throw $UninstallFailure}
