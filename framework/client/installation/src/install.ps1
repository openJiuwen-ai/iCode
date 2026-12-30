# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param(
  [string]$ServerUrl = 'https://teams.example.com',
  [ValidateSet('prod','test')][string]$Profile = 'prod',
  [string]$Root = '',
  [string]$Instance = '',
  [int]$CorePort = 0,
  [int]$DaemonPort = 0,
  [int]$UiPort = 0,
  [string]$TargetUserSid = '',
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'

function Get-WindowsInstallCaller {
  $Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $Principal = [Security.Principal.WindowsPrincipal]::new($Identity)
    [pscustomobject]@{ Sid=$Identity.User.Value; Elevated=$Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }
  } finally { $Identity.Dispose() }
}

function Get-WindowsInstallSessionSid {
  if (!('ICodeInstallSessionUser' -as [type])) {
    Add-Type -TypeDefinition @"
public static class ICodeInstallSessionUser {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern System.IntPtr GetShellWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError=true)]
    private static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint processId);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
    private static extern System.IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool OpenProcessToken(System.IntPtr process, uint access, out System.IntPtr token);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern bool CloseHandle(System.IntPtr handle);
    public static string Sid() {
        var shell=GetShellWindow();
        if (shell == System.IntPtr.Zero) throw new System.InvalidOperationException("Run the installer from your Windows desktop session; unattended installation requires -TargetUserSid.");
        uint id;
        if (GetWindowThreadProcessId(shell,out id) == 0) throw new System.ComponentModel.Win32Exception();
        using (var desktop=System.Diagnostics.Process.GetProcessById((int)id))
        using (var current=System.Diagnostics.Process.GetCurrentProcess()) {
            if (desktop.SessionId != current.SessionId) throw new System.InvalidOperationException("Windows desktop belongs to a different session.");
        }
        System.IntPtr process=System.IntPtr.Zero, token=System.IntPtr.Zero;
        try {
            process=OpenProcess(0x1000,false,id);
            if (process == System.IntPtr.Zero || !OpenProcessToken(process,0x8,out token)) throw new System.ComponentModel.Win32Exception();
            using (var identity=new System.Security.Principal.WindowsIdentity(token)) { return identity.User.Value; }
        } finally {
            if (token != System.IntPtr.Zero) CloseHandle(token);
            if (process != System.IntPtr.Zero) CloseHandle(process);
        }
    }
}
"@
  }
  [ICodeInstallSessionUser]::Sid()
}

function Resolve-WindowsInstallUserSid([string]$RequestedSid, [string]$CallerSid) {
  if ($RequestedSid) {
    if ($RequestedSid -cne $CallerSid) { throw 'installer identity differs from target SID; cannot rebind installation to another Windows user' }
    return $RequestedSid
  }
  $DesktopSid = Get-WindowsInstallSessionSid
  if ($DesktopSid -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$' -or $DesktopSid -cne $CallerSid) {
    throw 'installer identity differs from the Windows desktop user; run the command as that user, not another administrator'
  }
  $DesktopSid
}

function Get-WindowsInstallEntrySource {
  $Tree = $MyInvocation.MyCommand.ScriptBlock.Ast
  while ($Tree.Parent) { $Tree = $Tree.Parent }
  $Tree.Extent.Text
}

function Read-WindowsInstallBinding([string]$InstallRoot) {
  $Path = Join-Path $InstallRoot 'state\client-management.json'
  if (!(Test-Path -LiteralPath $Path)) { return $null }
  $File = Get-Item -LiteralPath $Path -Force
  if ($File.PSIsContainer -or ($File.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $File.Length -gt 65536) { throw 'invalid stored installation binding' }
  [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
}

function Invoke-WindowsInstallElevation([string]$Source, [hashtable]$Parameters, [string]$CallerSid) {
  if ($Parameters.TargetUserSid -cne $CallerSid) { throw 'installer identity differs from target SID; elevate as the target Windows user, not another administrator' }
  $EntryPath = Join-Path ([IO.Path]::GetTempPath()) ('icode-teams-entry-' + [guid]::NewGuid().ToString('N') + '.ps1')
  $ResultPath = $EntryPath + '.result'
  $Stream = [IO.File]::Open($EntryPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::Read)
  $Child = $null
  try {
    $Bytes = [Text.Encoding]::UTF8.GetBytes($Source)
    $Stream.Write($Bytes,0,$Bytes.Length); $Stream.Flush($true)
    $Stream.Dispose()
    $Stream = [IO.File]::Open($EntryPath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $Hasher = [Security.Cryptography.SHA256]::Create()
    try { $Digest = ([BitConverter]::ToString($Hasher.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant() }
    finally { $Hasher.Dispose() }
    $Payload = @{ path=$EntryPath; result=$ResultPath; digest=$Digest; sid=$CallerSid; parameters=$Parameters; traceparent="$env:ICODE_INSTALL_TRACEPARENT" }
    $EncodedPayload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($Payload | ConvertTo-Json -Depth 5 -Compress)))
    $Command = @'
$ErrorActionPreference='Stop'
$Entry=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ICODE_ENTRY_PAYLOAD__')) | ConvertFrom-Json
try {
  $Identity=[Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    if ($Identity.User.Value -cne $Entry.sid) { throw 'elevated installer belongs to another Windows user' }
    if (!([Security.Principal.WindowsPrincipal]::new($Identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'installer elevation did not grant administrator permissions' }
  } finally { $Identity.Dispose() }
  $Bytes=[IO.File]::ReadAllBytes($Entry.path)
  $Hasher=[Security.Cryptography.SHA256]::Create()
  try { $Digest=([BitConverter]::ToString($Hasher.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant() }
  finally { $Hasher.Dispose() }
  if ($Digest -cne $Entry.digest) { throw 'installer changed during elevation' }
  $Parameters=@{}
  foreach ($Property in $Entry.parameters.PSObject.Properties) { $Parameters[$Property.Name]=$Property.Value }
  $env:ICODE_INSTALL_TRACEPARENT=$Entry.traceparent
  & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($Bytes))) @Parameters
  exit 0
} catch {
  $Message=$_.Exception.Message
  $Bytes=[Text.Encoding]::UTF8.GetBytes($Message)
  $Result=[IO.File]::Open(($Entry.result+'.pending'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try { $Result.Write($Bytes,0,$Bytes.Length); $Result.Flush($true) } finally { $Result.Dispose() }
  [IO.File]::Move(($Entry.result+'.pending'),$Entry.result)
  [Console]::Error.WriteLine($Message)
  exit 1
}
'@
    $Command = $Command.Replace('__ICODE_ENTRY_PAYLOAD__',$EncodedPayload)
    $EncodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
    $PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $Child = Start-Process -FilePath $PowerShell -Verb RunAs -Wait -PassThru -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $EncodedCommand)
    if ($Child.ExitCode -ne 0) {
      if (Test-Path -LiteralPath $ResultPath) { throw ([IO.File]::ReadAllText($ResultPath,[Text.Encoding]::UTF8)) }
      throw "elevated installation failed (exit $($Child.ExitCode))"
    }
  } finally {
    if ($Child) { $Child.Dispose() }
    $Stream.Dispose()
    foreach ($Path in @($EntryPath,$ResultPath,($ResultPath+'.pending'))) { if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force } }
  }
}

function Get-WindowsInstallPath([string]$Candidate) {
  $CandidatePath = [IO.Path]::GetFullPath($Candidate).TrimEnd('\')
  $Volume = [IO.Path]::GetPathRoot($CandidatePath)
  if ($CandidatePath -match '[\x00-\x1f\x7f]' -or
    $CandidatePath -in @('', $Volume.TrimEnd('\'), $env:ProgramData.TrimEnd('\'), $env:USERPROFILE.TrimEnd('\'), $env:SystemRoot.TrimEnd('\'))) {
    throw "refusing unsafe install root: $CandidatePath"
  }
  if (!(Test-Path -LiteralPath $Volume -PathType Container)) {
    throw "Installation drive is unavailable: $Volume. Choose another directory or specify -Root."
  }
  if (Test-Path -LiteralPath $CandidatePath) {
    $Directory = Get-Item -LiteralPath $CandidatePath -Force
    if (!$Directory.PSIsContainer -or ($Directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'install root must be a directory, not a link' }
  }
  $CandidatePath
}

function Get-WindowsInstallCommandName([string]$InstallProfile, [string]$InstallInstance) {
  if ($InstallProfile -eq 'test' -and $InstallInstance -eq 'main') { return 'icode-teams-main' }
  $Name = if ($InstallProfile -eq 'test') { 'icode-teams-test' } else { 'icode-teams' }
  if ($InstallInstance) { $Name += "-$InstallInstance" }
  $Name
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

function Remove-WindowsOwnedScriptFile([string]$Path, [string]$ExpectedRoot, [string]$ExpectedProfile) {
  if (![IO.File]::Exists($Path)) { return }
  $Item = Get-Item -LiteralPath $Path -Force
  if ($Item.PSIsContainer -or ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Item.Length -gt 65536) { return }
  $Lines = [IO.File]::ReadAllLines($Path, [Text.Encoding]::UTF8)
  foreach ($Line in $Lines | Select-Object -First 2) {
    if ($Line -cmatch '^# icode-teams-management:([A-Za-z0-9+/=]+)$') {
      $Marker = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[1])) | ConvertFrom-Json
      if ($Marker.profile -ceq $ExpectedProfile -and ([IO.Path]::GetFullPath([string]$Marker.root).TrimEnd('\') -ceq $ExpectedRoot)) {
        [IO.File]::Delete($Path)
      }
      return
    }
  }
}

function Remove-WindowsDanglingLauncher([string]$Command, [string]$ExpectedRoot, [string]$ExpectedProfile) {
  $BaseName = [IO.Path]::GetFileNameWithoutExtension($Command)
  $PosixWrapper = $Command -creplace '\.cmd$', ''
  $LegacyCompanion = $Command -creplace '\.cmd$', '.command.ps1'
  $RootCompanion = Join-Path $ExpectedRoot ("installation\$BaseName.command.ps1")
  foreach ($Candidate in @($PosixWrapper, $LegacyCompanion, $RootCompanion)) {
    if ($Candidate -and $Candidate -ine $Command) {
      Remove-WindowsOwnedScriptFile $Candidate $ExpectedRoot $ExpectedProfile
    }
  }
  [IO.File]::Delete($Command)
}

function Read-WindowsManagedRoot([string]$Command, [string]$InstallProfile, [string]$InstallInstance, [string]$Owner, [bool]$IsUnattended) {
  if (!(Test-Path -LiteralPath $Command)) { return }
  $Item = Get-Item -LiteralPath $Command -Force
  if ($Item.PSIsContainer -or ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Item.Length -gt 65536) {
    throw "invalid client launcher: $Command"
  }
  $Lines = [IO.File]::ReadAllLines($Command, [Text.Encoding]::UTF8)
  if ($Lines.Count -lt 2 -or $Lines[1] -cnotmatch '^rem icode-teams-management:([A-Za-z0-9+/=]+)$') {
    throw "command belongs to another installation: $Command"
  }
  $Marker = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[1])) | ConvertFrom-Json
  if ($Marker.profile -cne $InstallProfile -or ![IO.Path]::IsPathRooted([string]$Marker.root)) { throw "invalid installation marker: $Command" }
  $InstalledPath = Get-WindowsInstallPath $Marker.root
  $BindingPath = Join-Path $InstalledPath 'state\client-management.json'
  $RootMissing = ![IO.Directory]::Exists($InstalledPath) -and ![IO.File]::Exists($InstalledPath)
  $BindingMissing = !$RootMissing -and ![IO.File]::Exists($BindingPath) -and ![IO.Directory]::Exists($BindingPath)
  if ($RootMissing -or $BindingMissing) {
    if (!$RootMissing) {
      $RootDir = Get-Item -LiteralPath $InstalledPath -Force
      if (!$RootDir.PSIsContainer -or ($RootDir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "install root must be a directory, not a link: $InstalledPath"
      }
      $StateDir = Join-Path $InstalledPath 'state'
      if ([IO.Directory]::Exists($StateDir)) {
        [void][IO.Directory]::GetFileSystemEntries($StateDir)
      } elseif ([IO.File]::Exists($StateDir)) {
        throw "invalid stored installation state path (not a directory): $StateDir"
      }
    }
    $MissingDetail = if ($RootMissing) { "installation directory '$InstalledPath' does not exist" } else { "installation binding '$BindingPath' is missing" }
    $CleanupHint = "Run uninstall.ps1 -Root `"$InstalledPath`" -Profile $InstallProfile -Force -Purge (or remove '$Command' after stopping any leftover processes) and retry."
    if ($IsUnattended) {
      throw "dangling client launcher '$Command' points to '$InstalledPath', but $MissingDetail. $CleanupHint"
    }
    Write-Host "`nDetected dangling client launcher: $Command"
    Write-Host "Recorded installation directory:  $InstalledPath ($MissingDetail)"
    Write-Host "Cleanup hint: $CleanupHint"
    while ($true) {
      $Choice = Read-Host '[C] Remove stale launcher and continue fresh install    [Q] Cancel'
      if ($null -eq $Choice -or $Choice -ieq 'q') {
        throw "dangling client launcher '$Command' was not cleaned; installation cancelled."
      }
      if ($Choice -ieq 'c') {
        Remove-WindowsDanglingLauncher $Command $InstalledPath $InstallProfile
        Write-Host "Removed stale launcher: $Command"
        return
      }
    }
  }
  $Info = Get-Item -LiteralPath $BindingPath -Force
  if ($Info.PSIsContainer -or ($Info.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Info.Length -gt 65536) { throw "invalid stored installation binding: $BindingPath" }
  $Saved = [IO.File]::ReadAllText($BindingPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ($Saved.schemaVersion -ne 1 -or $Saved.platform -cne 'win32' -or $Saved.profile -cne $InstallProfile -or
    [string]$Saved.instance -cne $InstallInstance -or $Saved.root -cne $InstalledPath -or $Saved.commandPath -ine $Command) {
    throw "installation marker does not match local state: $Command (recorded root='$InstalledPath')"
  }
  if ($Saved.scope -ceq 'system' -and $Saved.owner -ceq 'SYSTEM') { throw 'legacy Windows SYSTEM installation is unsupported; uninstall and reinstall' }
  if ($Saved.scope -cne 'user' -or $Saved.owner -cne $Owner) { throw "installation belongs to another Windows user: $InstalledPath" }
  $InstalledPath
}

function Select-WindowsInstallPath([string]$Candidate, [bool]$CanChange) {
  while ($true) {
    Write-Host "`nInstallation directory  $Candidate"
    $Action = Read-Host $(if ($CanChange) { '[Enter] Install    [M] Change directory    [Q] Cancel' } else { '[Enter] Reinstall    [Q] Cancel' })
    if ($null -eq $Action) { throw 'Installation directory confirmation was interrupted.' }
    switch ($Action) {
      '' {
        try { return (Get-WindowsInstallPath $Candidate) }
        catch { Write-Host $_.Exception.Message }
      }
      'q' { return }
      'm' {
        if ($CanChange) {
          $NewPath = Read-Host 'New installation directory'
          if ($NewPath) {
            try {
              if ($NewPath -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)') { throw 'install root must be absolute' }
              $Candidate = Get-WindowsInstallPath $NewPath
            }
            catch { Write-Host $_.Exception.Message }
          }
        }
      }
    }
  }
}

$Unattended = $NonInteractive -or $TargetUserSid -or $env:CI -or
  [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or $Host.Name -ne 'ConsoleHost' -or
  [bool]([Environment]::GetCommandLineArgs() -match '^-noni(?:nteractive)?$')
$InstallCaller = Get-WindowsInstallCaller
if ($TargetUserSid -and $TargetUserSid -cne $InstallCaller.Sid) { throw 'cannot rebind installation to another Windows user' }
$ProductDirectory = if ($Profile -eq 'test') { 'iCodeTeamsTest' } else { 'iCodeTeams' }
$MachineRoot = Join-Path $env:ProgramData $ProductDirectory
$DefaultRoot = 'D:\' + $ProductDirectory
$UserCommandDirectory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft\WindowsApps'
$LegacyUserCommandDirectory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'iCodeTeamsCommands'
$MachineCommandDirectory = Join-Path $env:ProgramData 'iCodeTeamsCommands'
if (!$Instance -and $env:ICODE_INSTALL_INSTANCE) { $Instance = $env:ICODE_INSTALL_INSTANCE }
if ($Root) { $Root = Get-WindowsInstallPath $Root }
$InstalledRoot = $null
if ($Root -and !$Instance -and (Test-Path -LiteralPath "$Root\state\client.env" -PathType Leaf)) {
  $Instance = [string]((Get-Content -LiteralPath "$Root\state\client.env" | Where-Object { $_ -clike 'ICODE_INSTALL_INSTANCE=*' }) -creplace '^ICODE_INSTALL_INSTANCE=', '')
}
if ($Instance -and $Instance -cnotmatch '^[a-z][a-z0-9-]{0,31}$') { throw 'invalid installation instance' }
$CommandName = (Get-WindowsInstallCommandName $Profile $Instance) + '.cmd'
$BoundRoots = @(
  foreach ($Directory in @($UserCommandDirectory, $LegacyUserCommandDirectory, $MachineCommandDirectory)) {
    $BoundRoot = Read-WindowsManagedRoot (Join-Path $Directory $CommandName) $Profile $Instance $InstallCaller.Sid $Unattended
    if (!$BoundRoot -and $Profile -eq 'test' -and $Instance -eq 'main') {
      $BoundRoot = Read-WindowsManagedRoot (Join-Path $Directory 'icode-teams-test-main.cmd') $Profile $Instance $InstallCaller.Sid $Unattended
    }
    if ($BoundRoot) { $BoundRoot }
  }
)
if ($BoundRoots.Count -gt 1) { throw 'multiple Windows launchers claim the same installation instance' }
if ($BoundRoots.Count -eq 1) { $InstalledRoot = $BoundRoots[0] }
if (!$Root -and !$InstalledRoot -and !$Instance -and [IO.File]::Exists((Join-Path $MachineRoot 'state\client.env'))) {
  $InstalledRoot = $MachineRoot
}
if ($Root -and $InstalledRoot -and $Root -ine $InstalledRoot) { throw "This client is already installed at $InstalledRoot. Reinstall using that directory." }
if (!$Root -and !$InstalledRoot -and $Instance) { throw 'named instance requires an explicit -Root' }
if (!$Root -and !$Unattended) {
  $CandidateRoot = if ($InstalledRoot) { $InstalledRoot } else { $DefaultRoot }
  $MayChangeRoot = !$InstalledRoot -and !(Test-Path -LiteralPath ([IO.Path]::Combine($CandidateRoot, 'state\client.env')) -PathType Leaf)
  $Root = Select-WindowsInstallPath $CandidateRoot $MayChangeRoot
  if (!$Root) { Write-Host 'Installation cancelled.'; return }
}
if (!$Root) { $Root = if ($InstalledRoot) { $InstalledRoot } else { $DefaultRoot } }
$Root = Get-WindowsInstallPath $Root
$InitialBinding = Read-WindowsInstallBinding $Root
$NodeManaged = if ($InitialBinding) {
  $InitialBinding.serviceManager -ceq 'node'
} else {
  ![IO.File]::Exists([IO.Path]::Combine($Root, 'state\client.env'))
}
if ($NodeManaged) {
  if (($InitialBinding -and ($InitialBinding.root -cne $Root -or $InitialBinding.owner -cne $InstallCaller.Sid)) -or ($TargetUserSid -and $TargetUserSid -cne $InstallCaller.Sid)) {
    throw 'cannot rebind installation to another Windows user'
  }
  $TargetUserSid = $InstallCaller.Sid
} else {
  $TargetUserSid = Resolve-WindowsInstallUserSid $TargetUserSid $InstallCaller.Sid
}
if (!$InstallCaller.Elevated -and !$NodeManaged) {
  $EntryParameters = @{
    ServerUrl=$ServerUrl; Profile=$Profile; Root=$Root; Instance=$Instance
    CorePort=$CorePort; DaemonPort=$DaemonPort; UiPort=$UiPort; TargetUserSid=$TargetUserSid
  }
  Invoke-WindowsInstallElevation (Get-WindowsInstallEntrySource) $EntryParameters $InstallCaller.Sid
  Write-Host "Installation directory: $Root"
  return
}

Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
Add-Type -TypeDefinition @'
public sealed class ICodeInstallProgress : System.IDisposable {
    private readonly object gate = new object();
    private System.Threading.Timer timer;
    private string stage;
    private int generation;
    private System.Diagnostics.Stopwatch elapsed;
    private string detail;
    private System.Diagnostics.Stopwatch detailElapsed;
    public void Start(string name) {
        Stop();
        lock (gate) {
            int current = ++generation;
            stage = name;
            elapsed = System.Diagnostics.Stopwatch.StartNew();
            System.Console.Error.WriteLine("[install] " + stage);
            timer = new System.Threading.Timer(_ => {
                lock (gate) {
                    if (timer != null && current == generation) {
                        System.Console.Error.WriteLine("[install] " + stage + ": still running (elapsed " + (long)elapsed.Elapsed.TotalSeconds + "s)");
                        if (detailElapsed != null) System.Console.Error.WriteLine("[install] " + detail + ": still running (elapsed " + (long)detailElapsed.Elapsed.TotalSeconds + "s)");
                    }
                }
            }, null, 15000, 15000);
        }
    }
    public void Detail(string name) {
        lock (gate) {
            string completed = StopDetail();
            if (completed != null) System.Console.Error.WriteLine(completed);
            detail = name;
            detailElapsed = System.Diagnostics.Stopwatch.StartNew();
            System.Console.Error.WriteLine("[install] " + detail);
        }
    }
    private string StopDetail() {
        if (detailElapsed != null) {
            detailElapsed.Stop();
            string completed = "[install-timing] " + detail + ": elapsed " + detailElapsed.ElapsedMilliseconds + "ms";
            detailElapsed = null;
            detail = null;
            return completed;
        }
        return null;
    }
    public void Stop() {
        lock (gate) {
            if (timer != null) { timer.Dispose(); timer = null; }
            string completedDetail = StopDetail();
            string completedStage = null;
            if (elapsed != null) {
                elapsed.Stop();
                completedStage = "[install-timing] " + stage + ": elapsed " + elapsed.ElapsedMilliseconds + "ms";
                elapsed = null;
                stage = null;
            }
            if (completedDetail != null) System.Console.Error.WriteLine(completedDetail);
            if (completedStage != null) System.Console.Error.WriteLine(completedStage);
        }
    }
    public void Dispose() { Stop(); }
}
'@
$InstallProgress = New-Object ICodeInstallProgress
$InstallStage = 'Check installation prerequisites and recover pending transaction'
$InstallTraceEnded = $false
$InstallOperation = 'client.install'
function Write-InstallTraceRecord([string]$Kind, [string]$Name, [string]$Status, [hashtable]$Attributes) {
  if (!$script:InstallTracePath) { return }
  $Now = [DateTime]::UtcNow.ToString('o')
  $Record = [ordered]@{ kind=$Kind; operationId=$script:InstallTraceId; traceId=$script:InstallTraceId; spanId=if ($Kind -eq 'span') {$script:InstallTraceSpan} else {[guid]::NewGuid().ToString('N').Substring(0,16)}; name=$Name; componentId='installer'; nodeId='local'; version='bootstrap'; startedAt=$script:InstallTraceStarted; endedAt=$Now; status=$Status; attributes=$Attributes }
  if ($Kind -ne 'span') { $Record.parentSpanId = $script:InstallTraceSpan }
  elseif ($script:InstallTraceParentSpan) { $Record.parentSpanId = $script:InstallTraceParentSpan }
  if ($Status -eq 'error') { $Record['error'] = [ordered]@{ type='InstallerFailure'; message='native client operation failed' } }
  [IO.File]::AppendAllText($script:InstallTracePath, (($Record | ConvertTo-Json -Compress -Depth 4) + "`n"), [Text.UTF8Encoding]::new($false))
}
function Start-InstallTrace {
  $Incoming = "$env:ICODE_INSTALL_TRACEPARENT"
  if ($Incoming -match '^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$') { $script:InstallTraceId=$Matches[1]; $script:InstallTraceParentSpan=$Matches[2] }
  else { $script:InstallTraceId=[guid]::NewGuid().ToString('N'); $script:InstallTraceParentSpan=$null }
  $script:InstallTraceSpan=[guid]::NewGuid().ToString('N').Substring(0,16)
  $script:InstallTraceStarted=[DateTime]::UtcNow.ToString('o')
  $Directory=Join-Path $Root 'logs\operations'; [IO.Directory]::CreateDirectory($Directory) | Out-Null
  $script:InstallTracePath=Join-Path $Directory ($script:InstallTraceId + '.ndjson')
  $Stream=[IO.File]::Open($script:InstallTracePath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read); $Stream.Dispose()
  Write-InstallTraceRecord event operation.started ok @{name=$InstallOperation;profile=$Profile}
}
function Write-InstallTraceEvent([string]$Name) { Write-InstallTraceRecord event $Name ok @{profile=$Profile} }
function Complete-InstallTrace([int]$ExitCode) {
  if ($script:InstallTraceEnded -or !$script:InstallTracePath) { return }; $script:InstallTraceEnded=$true
  $Status=if ($ExitCode -eq 0) {'ok'} else {'error'}; $Terminal=if ($ExitCode -eq 0) {'operation.completed'} else {'operation.failed'}
  Write-InstallTraceRecord event $Terminal $Status @{name=$InstallOperation;profile=$Profile;exitCode=$ExitCode}
  Write-InstallTraceRecord span $InstallOperation $Status @{profile=$Profile;exitCode=$ExitCode}
}
function Start-InstallProgress([string]$Name, [switch]$Detail) {
  if ($Detail) { $InstallProgress.Detail($Name) }
  else { $script:InstallStage = $Name; $InstallProgress.Start($Name) }
}
function ConvertTo-WindowsExtendedPath([string]$Path) {
  $Full = [IO.Path]::GetFullPath($Path)
  if ($Full.StartsWith('\\?\')) { return $Full }
  if ($Full.StartsWith('\\')) { return '\\?\UNC\' + $Full.Substring(2) }
  return '\\?\' + $Full
}

function Remove-WindowsPathSafe([string]$Path) {
  if (!$Path) { return }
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

function Test-WindowsLoopbackPortListening([int]$Port) {
  $Client = New-Object System.Net.Sockets.TcpClient
  try {
    $Async = $Client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (!$Async.AsyncWaitHandle.WaitOne(500, $false)) { return $false }
    $Client.EndConnect($Async)
    return $true
  } catch [System.Net.Sockets.SocketException] {
    return $false
  } finally {
    $Client.Close()
  }
}

function Assert-WindowsFreshInstallPortsFree([hashtable]$Ports) {
  $Occupied = @()
  foreach ($Role in @('core', 'daemon', 'ui')) {
    $Port = [int]$Ports[$Role]
    if (Test-WindowsLoopbackPortListening $Port) {
      $Occupied += [pscustomobject]@{ Role = $Role; Port = $Port }
    }
  }
  if ($Occupied.Count -eq 0) { return }
  $TargetPorts = @($Occupied | ForEach-Object { $_.Port })
  $Owners = @{}
  try {
    $Connections = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in $TargetPorts })
    $Pids = @($Connections | Select-Object -ExpandProperty OwningProcess -Unique)
    $ProcMap = @{}
    if ($Pids.Count -gt 0) {
      foreach ($Proc in @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -in $Pids })) {
        $ProcMap[[int]$Proc.ProcessId] = [string]$Proc.Name
      }
    }
    foreach ($Conn in $Connections) {
      $ConnPort = [int]$Conn.LocalPort
      $ProcPid = [int]$Conn.OwningProcess
      $Label = if ($ProcMap.ContainsKey($ProcPid) -and $ProcMap[$ProcPid]) { "pid=$ProcPid, $($ProcMap[$ProcPid])" } else { "pid=$ProcPid" }
      if (!$Owners.ContainsKey($ConnPort)) { $Owners[$ConnPort] = @() }
      if ($Label -notin $Owners[$ConnPort]) { $Owners[$ConnPort] += $Label }
    }
  } catch {
  }
  $Details = @(foreach ($Entry in $Occupied) {
    $Info = if ($Owners.ContainsKey($Entry.Port) -and $Owners[$Entry.Port].Count -gt 0) { $Owners[$Entry.Port] -join '; ' } else { 'owner unavailable' }
    "$($Entry.Role):$($Entry.Port) ($Info)"
  }) -join ', '
  throw "fresh installation target ports are already in use: $Details. Stop the occupying process(es) (or run uninstall.ps1 -Force if left over from a deleted installation) and retry."
}

function Test-WindowsAppsCommandDirectory([string]$Directory) {
  $Normalized = [IO.Path]::GetFullPath($Directory).TrimEnd('\')
  $Exists = $false
  $Writable = $false
  $OnPath = $false
  $Reason = ''
  if ([IO.Directory]::Exists($Normalized)) {
    $DirItem = Get-Item -LiteralPath $Normalized -Force
    if ($DirItem.PSIsContainer -and !($DirItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $Exists = $true
    } else {
      $Reason = 'path is not a regular directory'
    }
  } else {
    $Reason = 'directory does not exist'
  }
  if ($Exists) {
    $ProbePath = Join-Path $Normalized ('.icode-teams-probe-' + [guid]::NewGuid().ToString('N'))
    try {
      $Stream = [IO.File]::Open($ProbePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try { $Stream.Flush($true) } finally { $Stream.Dispose() }
      [IO.File]::Delete($ProbePath)
      $Writable = $true
    } catch {
      if ([IO.File]::Exists($ProbePath)) { try { [IO.File]::Delete($ProbePath) } catch {} }
      $Reason = "directory is not writable ($($_.Exception.Message))"
    }
  }
  $RawPaths = @()
  if ($env:Path) { $RawPaths += $env:Path }
  try {
    $PersistedUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($PersistedUserPath) { $RawPaths += $PersistedUserPath }
  } catch {}
  try {
    $PersistedMachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    if ($PersistedMachinePath) { $RawPaths += $PersistedMachinePath }
  } catch {}
  foreach ($Block in $RawPaths) {
    foreach ($Segment in ($Block -split ';')) {
      $Trimmed = $Segment.Trim().Trim('"')
      if (!$Trimmed) { continue }
      $Expanded = [Environment]::ExpandEnvironmentVariables($Trimmed).TrimEnd('\')
      if ($Expanded -ieq $Normalized) {
        $OnPath = $true
        break
      }
    }
    if ($OnPath) { break }
  }
  if ($Exists -and $Writable -and !$OnPath) {
    $Reason = 'directory is not on PATH'
  }
  [pscustomobject]@{ Exists = $Exists; Writable = $Writable; OnPath = $OnPath; Reason = $Reason }
}

function Set-WindowsOwnedShortcut([object]$Shell, [string]$ShortcutPath, [string]$TargetPath, [string]$Arguments, [string]$ConflictLabel) {
  if (Test-Path -LiteralPath $ShortcutPath) {
    $Shortcut = $Shell.CreateShortcut($ShortcutPath)
    if ($Shortcut.TargetPath -ne $TargetPath -or $Shortcut.Arguments -cne $Arguments) {
      throw ($ConflictLabel + ': ' + (Format-WindowsShortcutDetail $Shortcut $ShortcutPath))
    }
    return
  }
  $ParentDir = [IO.Path]::GetDirectoryName($ShortcutPath)
  $TemporaryShortcut = Join-Path $ParentDir ('.icode-teams-' + [guid]::NewGuid().ToString('N') + '.lnk')
  try {
    $Shortcut = $Shell.CreateShortcut($TemporaryShortcut)
    $Shortcut.TargetPath = $TargetPath
    $Shortcut.Arguments = $Arguments
    $Shortcut.Save()
    [IO.File]::Move($TemporaryShortcut, $ShortcutPath)
  } finally {
    if ([IO.File]::Exists($TemporaryShortcut)) { [IO.File]::Delete($TemporaryShortcut) }
  }
}

$Temp=$null
try {
Start-InstallProgress $InstallStage
$env:ICODE_PROFILE = $Profile
Write-Host "[install] Installation directory: $Root"
$ProfileSuffix = if ($Profile -eq 'test') { ' Test' } else { '' }
if ($Instance -and !(Test-Path -LiteralPath (Join-Path $Root 'state\client.env') -PathType Leaf) -and (!$CorePort -or !$DaemonPort -or !$UiPort)) { throw 'named instance requires -CorePort, -DaemonPort and -UiPort' }
$RequestedPorts = @($CorePort, $DaemonPort, $UiPort)
if ($Instance) { $ProfileSuffix += " ($Instance)"; $env:ICODE_INSTALL_INSTANCE = $Instance }
if (!$CorePort) { $CorePort = if ($Profile -eq 'test') { 46831 } else { 45831 } }
if (!$DaemonPort) { $DaemonPort = if ($Profile -eq 'test') { 46832 } else { 45832 } }
if (!$UiPort) { $UiPort = if ($Profile -eq 'test') { 46833 } else { 45833 } }
$ServerUrl = $ServerUrl.TrimEnd('/')
if (Test-Path -LiteralPath "$Root\state\client.env" -PathType Leaf) {
  $StoredEnvironment = @{}
  foreach ($Line in (Get-Content -LiteralPath "$Root\state\client.env")) {
    if ($Line -match '^([^=]+)=(.*)$') { $StoredEnvironment[$Matches[1]] = $Matches[2] }
  }
  $StoredInstance = $StoredEnvironment['ICODE_INSTALL_INSTANCE']
  if ($Instance -and $StoredInstance -cne $Instance) { throw 'installation instance differs from stored ownership' }
  if (!$Instance -and $StoredInstance) { $Instance = $StoredInstance; $ProfileSuffix += " ($Instance)"; $env:ICODE_INSTALL_INSTANCE = $Instance }
  $StoredPorts = @($CorePort, $DaemonPort, $UiPort)
  $PortNames = @('ICODE_CORE_PORT','ICODE_DAEMON_PORT','ICODE_UI_PORT')
  for ($Index = 0; $Index -lt 3; $Index++) {
    if ($StoredEnvironment.ContainsKey($PortNames[$Index])) {
      if ($StoredEnvironment[$PortNames[$Index]] -notmatch '^[0-9]+$') { throw 'invalid installation port' }
      $StoredPorts[$Index] = [int]$StoredEnvironment[$PortNames[$Index]]
    } elseif ($Instance) { throw 'named installation is missing its bound ports' }
  }
  for ($Index = 0; $Index -lt 3; $Index++) { if ($RequestedPorts[$Index] -and $RequestedPorts[$Index] -ne $StoredPorts[$Index]) { throw 'installation port differs from stored ownership' } }
  $CorePort, $DaemonPort, $UiPort = $StoredPorts
}
if ($CorePort -lt 1 -or $CorePort -gt 65535 -or $DaemonPort -lt 1 -or $DaemonPort -gt 65535 -or $UiPort -lt 1 -or $UiPort -gt 65535 -or @(@($CorePort,$DaemonPort,$UiPort) | Select-Object -Unique).Count -ne 3) { throw 'installation requires three distinct valid ports' }
if (!(Test-Path -LiteralPath (Join-Path $Root 'state\client-management.json')) -and !(Test-Path -LiteralPath (Join-Path $Root 'state\client.env'))) {
  Assert-WindowsFreshInstallPortsFree @{ core = $CorePort; daemon = $DaemonPort; ui = $UiPort }
}
New-Item -ItemType Directory -Force -Path "$Root\state" | Out-Null
Start-InstallTrace
function Get-Sha256([string]$Path) {
  $Stream = [IO.File]::OpenRead($Path)
  $Hasher = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($Hasher.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant() }
  finally { $Hasher.Dispose(); $Stream.Dispose() }
}

function Assert-TransportArchive([string]$Archive) {
  $Zip = [IO.Compression.ZipFile]::OpenRead($Archive)
  try {
    if ($Zip.Entries.Count -eq 0) { throw 'empty bootstrap archive' }
    $Names = New-Object 'System.Collections.Generic.Dictionary[string,bool]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($Entry in $Zip.Entries) {
      $Name = $Entry.FullName
      if (!$Name -or $Name.Contains('\') -or $Name.StartsWith('/') -or $Name -match '[\x00-\x1f:<>"|?*]') { throw "unsafe bootstrap archive path: $Name" }
      $Directory = $Name.EndsWith('/')
      $Key = $Name.TrimEnd('/')
      foreach ($Part in $Key.Split('/')) {
        if (!$Part -or $Part -in @('.','..') -or $Part -match '[. ]$' -or $Part -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') { throw "unsafe bootstrap archive path: $Name" }
      }
      $Kind = ($Entry.ExternalAttributes -shr 16) -band 61440
      if ($Kind -notin @(0,16384,32768) -or ($Kind -eq 16384 -and !$Directory) -or ($Kind -eq 32768 -and $Directory)) { throw "unsupported bootstrap archive entry: $Name" }
      if ($Names.ContainsKey($Key)) { throw "duplicate bootstrap archive path: $Name" }
      $Names.Add($Key, $Directory)
    }
    foreach ($Key in $Names.Keys) {
      $Parent = $Key
      while ($Parent.Contains('/')) {
        $Parent = $Parent.Substring(0, $Parent.LastIndexOf('/'))
        if ($Names.ContainsKey($Parent) -and !$Names[$Parent]) { throw "bootstrap archive file used as directory: $Parent" }
      }
    }
  } finally { $Zip.Dispose() }
  Write-InstallTraceEvent client.install.archive.preflight
}

function New-VerifiedInstallTransport {
  Start-InstallProgress 'Get verified installer transport'
$ReleaseResponse = (Invoke-WebRequest "$ServerUrl/api/bootstrap/install-plan.json?platform=win32-x64&transport=1" -UseBasicParsing).Content
if ($ReleaseResponse -is [byte[]]) { $ReleaseResponse = [Text.Encoding]::UTF8.GetString($ReleaseResponse) }
$Release = "$ReleaseResponse" | ConvertFrom-Json
if ($Release.schemaVersion -ne 2 -or $Release.environment -cne $Profile -or $Release.platform -cne 'win32-x64') { throw 'invalid bootstrap release schema or recovery scope' }
$Version = "$($Release.version)"
if ($Version -notmatch '^\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.-]+)?$') { throw 'invalid bootstrap version' }
$Temp = (New-Item -ItemType Directory -Path (Join-Path $Root ".base-download-$([guid]::NewGuid())")).FullName
try {
  [IO.File]::WriteAllText("$Temp\install-plan.json", "$ReleaseResponse", (New-Object Text.UTF8Encoding($false)))
  Start-InstallProgress 'Download and verify client base and artifacts'
  $TransportIndex = 0
  foreach ($Item in @('app','node')) {
    $TransportIndex++
    Start-InstallProgress "Base transport $TransportIndex/2: $Item"
    $Artifact = $Release.transport.$Item
    $File = if ($Item -eq 'app') { 'app.zip' } else { 'runtime.zip' }
    if (!$Artifact -or "$($Artifact.sha256)" -notmatch '^[a-f0-9]{64}$' -or "$($Artifact.url)" -notmatch '^https?://' -or $Artifact.size -le 0) { throw "invalid bootstrap transport: $File" }
    $PreviousProgressPreference = $ProgressPreference
    try {
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest "$($Artifact.url)" -OutFile "$Temp\$File" -UseBasicParsing
    } finally { $ProgressPreference = $PreviousProgressPreference }
    if ((Get-Sha256 "$Temp\$File") -ne "$($Artifact.sha256)" -or (Get-Item "$Temp\$File").Length -ne $Artifact.size) { throw "manifest checksum failed: $File" }
  }
  Start-InstallProgress 'Validate and expand base archives'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Assert-TransportArchive "$Temp\app.zip"
  Assert-TransportArchive "$Temp\runtime.zip"
  [IO.Compression.ZipFile]::ExtractToDirectory("$Temp\app.zip", "$Temp\app")
  [IO.Compression.ZipFile]::ExtractToDirectory("$Temp\runtime.zip", "$Temp\runtime")
  $RuntimeEntries = @(Get-ChildItem "$Temp\runtime" -Force)
  if ($RuntimeEntries.Count -ne 1 -or !$RuntimeEntries[0].PSIsContainer) { throw 'invalid runtime archive layout' }
  $RuntimeRoot = $RuntimeEntries[0]
  foreach ($Entry in @('daemon\index.js','core\index.js','ui\server.js','ui\app.js','ui\style.css','deploy\component-runner.js','deploy\bootstrap-client.js','deploy\client-install.js','deploy\plugin-worker.js','deploy\windows-start.ps1','deploy\windows-desktop.ps1','deploy\windows-job.ps1','deploy\windows-service.ps1','deploy\client-desktop.js','deploy\management-install.js','cli\index.js')) {
    if (!(Test-Path "$Temp\app\dist\$Entry" -PathType Leaf)) { throw "missing bootstrap entry: $Entry" }
  }
  if (!(Test-Path "$($RuntimeRoot.FullName)\node.exe" -PathType Leaf)) { throw 'missing bootstrap runtime' }
  & "$($RuntimeRoot.FullName)\node.exe" --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Bootstrap runtime could not start' }
  return [pscustomobject]@{ Temp=$Temp; Release=$Release; Version=$Version; RuntimeRoot=$RuntimeRoot }
} catch {
  Remove-WindowsPathSafe $Temp
  throw
}
}

$PreviousBinding = Read-WindowsInstallBinding $Root
$WindowsAppsCheck = $null
if ($NodeManaged -and !$PreviousBinding) {
  $WindowsAppsCheck = Test-WindowsAppsCommandDirectory $UserCommandDirectory
  $CommandDirectory = if ($WindowsAppsCheck.Exists -and $WindowsAppsCheck.Writable) { $UserCommandDirectory } else { Join-Path $Root 'bin' }
} else {
  $CommandDirectory = if ($NodeManaged) { $UserCommandDirectory } else { $MachineCommandDirectory }
}
$CommandName = Get-WindowsInstallCommandName $Profile $Instance
$Binding = @{schemaVersion=1;root=$Root;profile=$Profile;platform='win32';scope='user';owner=$TargetUserSid;serviceDirectory=$CommandDirectory;commandPath=(Join-Path $CommandDirectory ($CommandName+'.cmd'))}
if ($Instance) {$Binding.instance=$Instance}
if ($NodeManaged) {$Binding.serviceManager='node'}
if (($PreviousBinding -and ([bool]($PreviousBinding.serviceManager -ceq 'node') -ne [bool]$NodeManaged)) -or ($InitialBinding -and !$PreviousBinding)) {
  throw 'installation service manager changed during bootstrap'
}
if ($PreviousBinding) {
  if ($PreviousBinding.serviceManager -and !$NodeManaged) { throw 'unknown Windows service manager' }
  if ($PreviousBinding.scope -ceq 'system' -and $PreviousBinding.owner -ceq 'SYSTEM') { throw 'legacy Windows SYSTEM installation is unsupported; uninstall and reinstall' }
  if ($PreviousBinding.schemaVersion -ne 1 -or $PreviousBinding.root -cne $Root -or $PreviousBinding.profile -cne $Profile -or $PreviousBinding.platform -cne 'win32' -or [string]$PreviousBinding.instance -cne $Instance -or $PreviousBinding.scope -cne 'user' -or $PreviousBinding.owner -cne $TargetUserSid) { throw 'existing installation binding conflicts with candidate' }
  foreach ($PathField in @('serviceDirectory','commandPath')) {
    $SavedPath = $PreviousBinding.$PathField
    if ($SavedPath -isnot [string] -or !$SavedPath -or $SavedPath -match '[\x00-\x1f\x7f]' -or ![IO.Path]::IsPathRooted($SavedPath)) { throw 'invalid stored installation binding path' }
    $Binding[$PathField] = $SavedPath
  }
  if ($Profile -eq 'test' -and $Instance -eq 'main' -and [IO.Path]::GetFileName($Binding.commandPath) -ceq 'icode-teams-test-main.cmd') {
    $Binding.commandPath = Join-Path ([IO.Path]::GetDirectoryName($Binding.commandPath)) 'icode-teams-main.cmd'
  }
}
$env:ICODE_CORE_PORT="$CorePort"; $env:ICODE_DAEMON_PORT="$DaemonPort"; $env:ICODE_UI_PORT="$UiPort"
  $Transport=New-VerifiedInstallTransport
  $Temp=$Transport.Temp
  $BindingArgument=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($Binding | ConvertTo-Json -Compress)))
  Start-InstallProgress 'Install and verify client'
  & "$($Transport.RuntimeRoot.FullName)\node.exe" "$Temp\app\dist\deploy\client-install.js" full "$Temp\install-plan.json" $Root $ServerUrl $Transport.RuntimeRoot.FullName $BindingArgument
  if($LASTEXITCODE -ne 0){throw 'installation did not commit; inspect the Installer transaction'}
  if ($NodeManaged) {
    $ShortcutTarget = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $QuotedRoot = $Root.Replace("'","''")
    $LaunchShortcutCommand = "& '$QuotedRoot\desktop\launch.ps1'"
    $LaunchShortcutArguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($LaunchShortcutCommand))
    $UninstallShortcutCommand = "& '$QuotedRoot\uninstall.ps1' -Root '$QuotedRoot' -Profile '$Profile'"
    if ($Instance) { $UninstallShortcutCommand += " -Instance '$($Instance.Replace("'","''"))'" }
    $UninstallShortcutArguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($UninstallShortcutCommand))
    $Shell = New-Object -ComObject WScript.Shell
    $Desktop = [Environment]::GetFolderPath('DesktopDirectory')
    if ($Desktop) {
      $ShortcutPath = Join-Path $Desktop "iCode Teams$ProfileSuffix.lnk"
      Set-WindowsOwnedShortcut $Shell $ShortcutPath $ShortcutTarget $LaunchShortcutArguments 'desktop shortcut belongs to another installation'
    }
    $Programs = [Environment]::GetFolderPath('Programs')
    if ($Programs) {
      $StartMenuDir = Join-Path $Programs "iCode Teams$ProfileSuffix"
      if (Test-Path -LiteralPath $StartMenuDir) {
        $StartMenuItem = Get-Item -LiteralPath $StartMenuDir -Force
        if (!$StartMenuItem.PSIsContainer -or ($StartMenuItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          throw "start menu entry is not a directory: $StartMenuDir"
        }
      } else {
        New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null
      }
      Set-WindowsOwnedShortcut $Shell (Join-Path $StartMenuDir 'iCode Teams.lnk') $ShortcutTarget $LaunchShortcutArguments 'start menu launch shortcut belongs to another installation'
      Set-WindowsOwnedShortcut $Shell (Join-Path $StartMenuDir ([char]0x5378 + [char]0x8F7D + ' iCode Teams.lnk')) $ShortcutTarget $UninstallShortcutArguments 'start menu uninstall shortcut belongs to another installation'
    }
  }
  Complete-InstallTrace 0
  Write-Host "Installation directory: $Root"
  if ($WindowsAppsCheck -and (!$WindowsAppsCheck.Exists -or !$WindowsAppsCheck.Writable)) {
    Write-Warning "WindowsApps directory '$UserCommandDirectory' is unavailable ($($WindowsAppsCheck.Reason)). Placed CLI launcher at '$($Binding.commandPath)' without modifying Windows registry PATH."
    Write-Host "CLI command: $($Binding.commandPath)"
  } elseif ($WindowsAppsCheck -and !$WindowsAppsCheck.OnPath) {
    Write-Warning "WindowsApps directory '$UserCommandDirectory' is not on Windows PATH. Add it to PATH manually or run the CLI via full path: $($Binding.commandPath)"
    Write-Host "CLI command: $($Binding.commandPath)"
  }
  Write-Host "iCode Teams installed: http://127.0.0.1:$UiPort"
} catch {Complete-InstallTrace 1; throw}
finally {$InstallProgress.Stop(); if($Temp){Remove-WindowsPathSafe $Temp}}
