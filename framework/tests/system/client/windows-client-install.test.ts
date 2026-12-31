// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'

import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { windowsClientInstallScenario } from '../../support/client/windows-client-install-scenario.js'
import { ownedPowerShell } from '../../support/client/windows-command.js'
import { runWindowsRuntimeQueryScript, verifyWindowsRuntimeQueries, withWindowsRuntimeQueryCleanup } from '../../support/client/windows-runtime-evidence.js'
import { executorDirectory, installerProgramFiles } from '../../../client/installation/src/installer-material.js'
import { secureInstallerDirectory } from '../../../client/installation/src/installer-executor.js'
import { NodeSupervisorAdapter, querySupervisor, setSupervisorProgram, startNodeSupervisor } from '../../../client/installation/src/management/node-supervisor.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { acquireFileLock, windowsFileLockHeld } from '../../../shared/file-lock/file-lock.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import type { InstallationBinding } from '../../../client/installation/src/management/installation.js'

const exec = promisify(execFile)
const ps = (script: string, timeout = 120_000) => exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
  timeout, env: { ...process.env, PATH: `${join(process.env.SystemRoot!, 'System32')};${process.env.PATH}` },
})

async function installerEntryHarness(scenario: string) {
  const root = await mkdtemp(join(tmpdir(), 'icode-windows-entry-'))
  const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const helpers = source.slice(source.indexOf('function Get-WindowsInstallCaller'), source.indexOf('\n$Unattended = '))
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  try {
    const script = join(root, 'entry.ps1')
    await writeFile(script, '\ufeff' + `$ErrorActionPreference='Stop'\n${helpers}\n$Workspace=${quote(root)}\n$Installer=${quote(resolve('framework/client/installation/src/install.ps1'))}\n${scenario}`)
    return await ownedPowerShell(`& ${quote(script)}`, 60_000)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}

caseTest('Windows installer entry resolves its desktop user, preserves parameters and captures piped source', {
  category: 'harness', reason: 'Runs the real parameter/elevation dispatch through Invoke-Expression and ScriptBlock without changing system installation state; native user lookup and process launch are isolated boundaries.',
}, async () => {
  const result = await installerEntryHarness(String.raw`
$Original=[IO.File]::ReadAllText($Installer)
$Newline=[string][char]10
$Marker=$Newline+'$Unattended = '
$ParamText=$Original.Substring(0,$Original.IndexOf('$ErrorActionPreference'))
$Functions=$Original.Substring($Original.IndexOf('function Get-WindowsInstallCaller'),$Original.IndexOf($Marker)-$Original.IndexOf('function Get-WindowsInstallCaller'))
$Dispatch=$Original.Substring($Original.IndexOf($Marker),$Original.IndexOf('Import-Module (Join-Path $PSHOME')-$Original.IndexOf($Marker))
$RealSid=(Get-WindowsInstallCaller).Sid
$script:DesktopSid=$RealSid; $script:Admin=$false; $script:DesktopCalls=0; $script:Legacy=$true; $script:InstalledPath=$null
$Overrides=@'
function Get-WindowsInstallCaller { [pscustomobject]@{Sid=$RealSid;Elevated=$script:Admin} }
function Get-WindowsInstallSessionSid { $script:DesktopCalls++; if($script:DesktopSid -eq 'missing'){throw 'desktop lookup failed'}; $script:DesktopSid }
function Read-WindowsInstallBinding([string]$InstallRoot) { if($script:Legacy){[pscustomobject]@{root=$InstallRoot;owner=$RealSid}} }
function Invoke-WindowsInstallElevation($Source,$Parameters,$CallerSid) { $script:Forwarded=@{source=$Source;parameters=$Parameters;sid=$CallerSid} }
function Get-WindowsInstallPath($Candidate) { $Candidate }
function Read-WindowsManagedRoot($Command) { if($Command.StartsWith($env:ProgramData,[StringComparison]::OrdinalIgnoreCase)) { $script:InstalledPath } }
function Select-WindowsInstallPath { throw 'unattended entry tried to prompt' }
'@
$Fixture=$ParamText+$Newline+$Functions+$Newline+$Overrides+$Newline+$Dispatch+$Newline+'$script:Continued=$true'
$script:Continued=$false
# A parent function's bound parameters must not leak into an IEX installer.
function Invoke-Piped([string]$Unrelated) { Invoke-Expression $Fixture }
Invoke-Piped -Unrelated 'parent-only'
if($script:Forwarded.source -cne $Fixture){throw 'piped source captured its caller instead of the installer'}
$Values=$script:Forwarded.parameters
if($Values.Count -ne 8 -or $Values.ContainsKey('Unrelated')){throw 'installer forwarded parent arguments'}
if($Values.ServerUrl -cne 'https://teams.example.com' -or $Values.Profile -cne 'prod' -or $Values.TargetUserSid -cne $RealSid){throw 'incorrect production defaults or desktop owner'}
if($Values.Root -cne 'D:\iCodeTeams'){throw 'new Windows production installations must default to D:'}
if($script:Forwarded.sid -cne $RealSid -or $script:Continued){throw 'parent continued installation after handing off'}
& ([scriptblock]::Create($Fixture)) -Profile test -NonInteractive
if($script:Forwarded.parameters.Root -cne 'D:\iCodeTeamsTest'){throw 'new test installations must default to D:'}
$script:InstalledPath='C:\legacy Teams'
& ([scriptblock]::Create($Fixture)) -NonInteractive
if($script:Forwarded.parameters.Root -cne $script:InstalledPath){throw 'reinstall changed the original Windows location'}
$script:Forwarded=$null
$Failure=$null
try { & ([scriptblock]::Create($Fixture)) -Root 'D:\iCodeTeams' } catch { $Failure=$_.Exception.Message }
if($Failure -notlike '*already installed at C:\legacy Teams*' -or $script:Forwarded){throw 'conflicting root reached UAC'}
$script:InstalledPath=$null
$Arguments=@{ServerUrl='https://test.example';Profile='test';Root='C:\literal root 测试\a''b & $(untouched)';Instance='sample';CorePort=47831;DaemonPort=47832;UiPort=47833;TargetUserSid=$RealSid}
& ([scriptblock]::Create($Fixture)) @Arguments
foreach($Key in $Arguments.Keys){if($script:Forwarded.parameters[$Key] -cne $Arguments[$Key]){throw "changed installer parameter: $Key"}}
$script:Admin=$true; $script:Continued=$false; $script:Forwarded=$null
& ([scriptblock]::Create($Fixture)) -TargetUserSid $RealSid
if(!$script:Continued -or $script:Forwarded){throw 'already elevated installation launched another process'}
$script:Continued=$false; $Failure=$null
try { & ([scriptblock]::Create($Fixture)) -TargetUserSid 'S-1-5-21-1-2-3-1001' } catch { $Failure=$_.Exception.Message }
if($Failure -notlike '*cannot rebind installation to another Windows user*' -or $script:Continued){throw 'explicit different owner reached installation'}
foreach($Desktop in @('missing','S-1-5-21-1-2-3-1001')) {
  $script:DesktopSid=$Desktop; $script:Continued=$false; $Failure=$null
  try { Invoke-Expression $Fixture } catch { $Failure=$_.Exception.Message }
  if(!$Failure -or $script:Continued){throw 'unverified desktop user continued installation'}
}
# Explicit unattended ownership remains available and does not guess a desktop.
$Calls=$script:DesktopCalls; $script:Continued=$false
& ([scriptblock]::Create($Fixture)) -TargetUserSid $RealSid
if(!$script:Continued -or $script:DesktopCalls -ne $Calls){throw 'explicit owner required a desktop lookup'}
$script:Legacy=$false; $script:Admin=$false; $script:Continued=$false; $script:Forwarded=$null
& ([scriptblock]::Create($Fixture)) -Root (Join-Path $Workspace 'new user installation')
if(!$script:Continued -or $script:Forwarded){throw 'new ordinary-user installation requested elevation'}
'PASS Windows installer entry dispatch'
`)
  checkpoint.match(result.stdout, /PASS Windows installer entry dispatch/)
})

caseTest('Windows installation directory preflight reads the bound root and handles confirm, edit and cancel', {
  category: 'harness', reason: 'Runs the public PowerShell installer helpers with real Windows filesystem paths and scripted console input, without elevation or mutations by the installer.',
}, async () => {
  const result = await installerEntryHarness(String.raw`
$Owner=(Get-WindowsInstallCaller).Sid
$Old=Join-Path $Workspace '旧 安装 & existing'
$New=Join-Path $Workspace '新 安装 & target'
$Command=Join-Path $Workspace 'icode-teams.cmd'
[void][IO.Directory]::CreateDirectory((Join-Path $Old 'state'))
$Marker=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{root=$Old;profile='prod'} | ConvertTo-Json -Compress)))
[IO.File]::WriteAllLines($Command,@('@echo off',"rem icode-teams-management:$Marker",'exit /b 99'))
$Binding=@{schemaVersion=1;root=$Old;profile='prod';platform='win32';scope='user';owner=$Owner;commandPath=$Command}
[IO.File]::WriteAllText((Join-Path $Old 'state\client-management.json'),($Binding | ConvertTo-Json -Compress))
if((Read-WindowsManagedRoot $Command prod '' $Owner) -cne $Old){throw 'existing custom location was lost'}
function Read-Host { param($Prompt); if(!$Answers.Count){throw 'unexpected prompt'}; $Answers.Dequeue() }
$Answers=[Collections.Generic.Queue[string]]::new()
$Answers.Enqueue('q')
if(Select-WindowsInstallPath $New $true){throw 'cancel returned an install directory'}
$Answers.Enqueue('m'); $Answers.Enqueue($New); $Answers.Enqueue('')
if((Select-WindowsInstallPath $Old $true) -cne $New){throw 'selected path was not preserved'}
if(Test-Path -LiteralPath $New){throw 'directory selection wrote installation files'}
$Answers.Enqueue('m'); $Answers.Enqueue('')
if((Select-WindowsInstallPath $Old $false) -cne $Old){throw 'reinstall allowed a different directory'}
$Binding.root=$New
[IO.File]::WriteAllText((Join-Path $Old 'state\client-management.json'),($Binding | ConvertTo-Json -Compress))
$Failure=$null
try { Read-WindowsManagedRoot $Command prod '' $Owner } catch { $Failure=$_.Exception.Message }
if($Failure -notlike '*does not match local state*'){throw 'stale marker could silently change the destination'}
'PASS Windows directory preflight'
`)
  checkpoint.match(result.stdout, /PASS Windows directory preflight/)
})

caseTest('Windows installer entry verifies elevated source and identity, preserves literal parameters and cleans every handoff', {
  category: 'harness', reason: 'Executes the real encoded handoff in Windows PowerShell; UAC launch itself is intercepted so an unattended test never opens a consent dialog or installs a client.',
}, async () => {
  const result = await installerEntryHarness(String.raw`
$Sid=(Get-WindowsInstallCaller).Sid
$script:Mode='success'; $script:Launches=0
$script:Cancelled=[ComponentModel.Win32Exception]::new(1223)
function Start-Process {
  param($FilePath,$Verb,[switch]$Wait,[switch]$PassThru,[string]$ArgumentList)
  if($Verb -cne 'RunAs' -or !$Wait -or !$PassThru -or $FilePath -cne (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')){throw 'invalid UAC launch'}
  $script:Launches++
  if($ArgumentList -notmatch '^-NoProfile -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+)$'){throw 'unencoded handoff'}
  $Command=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))
  if($Command -notmatch "FromBase64String\('([A-Za-z0-9+/=]+)'\)"){throw 'missing payload'}
  $Encoded=$Matches[1]
  $Entry=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Encoded)) | ConvertFrom-Json
  $script:Entry=$Entry
  if($script:Mode -eq 'cancel'){throw $script:Cancelled}
  $Locked=$false
  try { $Handle=[IO.File]::Open($Entry.path,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite); $Handle.Dispose() }
  catch [IO.IOException] { $Locked=$true }
  if(!$Locked){throw 'source was writable during elevation'}
  if($script:Mode -eq 'digest'){$Entry.digest='0'*64}
  if($script:Mode -eq 'identity'){$Entry.sid='S-1-5-21-1-2-3-1001'}
  $Replacement=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($Entry|ConvertTo-Json -Depth 5 -Compress)))
  $Command=$Command.Replace($Encoded,$Replacement)
  $ArgumentList='-NoProfile -ExecutionPolicy Bypass -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
  Microsoft.PowerShell.Management\Start-Process -FilePath $FilePath -Wait -PassThru -NoNewWindow -ArgumentList $ArgumentList
}
$Output=Join-Path $Workspace 'executed.json'
$Quote=$Output.Replace("'","''")
$Probe=@'
param([string]$ServerUrl,[string]$Profile,[string]$Root,[string]$Instance,[int]$CorePort,[int]$DaemonPort,[int]$UiPort,[string]$TargetUserSid)
$Value=@{server=$ServerUrl;profile=$Profile;root=$Root;instance=$Instance;ports=@($CorePort,$DaemonPort,$UiPort);owner=$TargetUserSid;traceparent=$env:ICODE_INSTALL_TRACEPARENT}
'@
# Larger than Windows' command-line limit: original code travels in a locked file.
$Probe+=([string][char]10)+'#'+('x'*40000)+([string][char]10)+"[IO.File]::WriteAllText('$Quote',"+'($Value|ConvertTo-Json -Compress),[Text.Encoding]::UTF8)'
$Parameters=@{ServerUrl='https://test.example';Profile='test';Root='C:\literal root 测试\a''b & $(untouched)';Instance='sample';CorePort=47831;DaemonPort=47832;UiPort=47833;TargetUserSid=$Sid}
$env:ICODE_INSTALL_TRACEPARENT='00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01'
Invoke-WindowsInstallElevation $Probe $Parameters $Sid
foreach($Path in @($script:Entry.path,$script:Entry.result,($script:Entry.result+'.pending'))){if(Test-Path -LiteralPath $Path){throw 'handoff file survived success'}}
$Actual=[IO.File]::ReadAllText($Output,[Text.Encoding]::UTF8)|ConvertFrom-Json
if($Actual.root -cne $Parameters.Root -or $Actual.server -cne $Parameters.ServerUrl -or $Actual.profile -cne 'test' -or $Actual.instance -cne 'sample' -or $Actual.owner -cne $Sid -or ($Actual.ports -join ',') -cne '47831,47832,47833' -or $Actual.traceparent -cne $env:ICODE_INSTALL_TRACEPARENT){throw 'handoff changed literal parameters or trace identity'}
Remove-Item -LiteralPath $Output
foreach($Mode in @('digest','identity','cancel','installer')) {
  $script:Mode=$Mode; $script:Entry=$null; $Failure=$null
  $Before=$script:Launches
  $Selected=if($Mode -eq 'installer'){"throw 'original controlled installer failure'"}else{$Probe}
  try { Invoke-WindowsInstallElevation $Selected $Parameters $Sid } catch { $Failure=$_ }
  if(!$Failure -or $script:Launches -ne ($Before+1) -or (Test-Path -LiteralPath $Output)){throw 'failed handoff retried, executed, or reported success'}
  $Expected=@{digest='*installer changed during elevation*';identity='*another Windows user*';cancel='*canceled*';installer='*original controlled installer failure*'}
  if($Mode -eq 'cancel') {
    if(![object]::ReferenceEquals($Failure.Exception.GetBaseException(),$script:Cancelled)){throw 'UAC cancellation was replaced'}
  } elseif($Failure.Exception.Message -notlike $Expected[$Mode]) {throw "wrong handoff failure: $($Failure.Exception.Message)"}
  if($script:Entry){foreach($Path in @($script:Entry.path,$script:Entry.result,($script:Entry.result+'.pending'))){if(Test-Path -LiteralPath $Path){throw 'handoff file survived failure'}}}
}
$Before=$script:Launches; $Failure=$null
try { Invoke-WindowsInstallElevation $Probe $Parameters 'S-1-5-21-1-2-3-1001' } catch {$Failure=$_.Exception.Message}
if(!$Failure -or $script:Launches -ne $Before){throw 'different target user reached UAC'}
'PASS Windows installer elevated handoff'
`)
  checkpoint.match(result.stdout, /PASS Windows installer elevated handoff/)
})

caseTest('Windows installer entry queries the native desktop owner without guessing another session', {
  category: 'harness', reason: 'Compiles and calls the real Windows desktop/token API; a headless qualified runner must fail explicitly instead of inventing an interactive user.',
}, async t => {
  const result = await installerEntryHarness(String.raw`
try {
  $DesktopSid=Get-WindowsInstallSessionSid
  if($DesktopSid -notmatch '^S-1-(5-21-\d+-\d+-\d+-[1-9]\d*|12-1-\d+-\d+-\d+-\d+)$'){throw 'invalid native desktop SID'}
  'PASS Windows native desktop owner queried'
} catch {
  if($_.Exception.GetBaseException().Message -notlike '*Run the installer from your Windows desktop session*'){throw}
  'PASS Windows native desktop absent and rejected'
}
`)
  checkpoint.match(result.stdout, /PASS Windows native desktop (?:owner queried|absent and rejected)/)
  t.diagnostic(result.stdout.trim())
})

caseTest('Windows installer detail progress preserves parent timing transaction scope and native failures', { category: 'harness', reason: 'Executes the actual installer C# reporter and PowerShell dispatch function; details must retain the parent duration and original transaction/error behavior.' }, async () => {
  const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const reporter = source.slice(source.indexOf("Add-Type -TypeDefinition @'"), source.indexOf('$InstallProgress ='))
  const dispatch = source.slice(source.indexOf('function Start-InstallProgress('), source.indexOf('\ntry {\nStart-InstallProgress'))
  const fastReporter = reporter.replace('}, null, 15000, 15000);', '}, null, 20, 20);')
  checkpoint.notEqual(fastReporter, reporter)
  const root = await mkdtemp(join(tmpdir(), 'icode-windows-progress-'))
  const script = join(root, 'progress.ps1')
  try {
    await writeFile(script, String.raw`param([string]$NodePath, [int]$ExitCode)
$ErrorActionPreference='Stop'
${fastReporter}
$InstallProgress=New-Object ICodeInstallProgress
$InstallStage='before'
${dispatch}
$PreviousOwned=$false; $ManagementPrepared=$false; $NativeExit=0; $ErrorLabel=$null
$OriginalFailure=[InvalidOperationException]::new('original native preparation failure')
$OriginalStderr=[Console]::Error
$CaptureBuffer=[IO.StringWriter]::new()
[Console]::SetError($CaptureBuffer)
$Captured=[Console]::Error
function Read-ProgressCapture {
  [Threading.Monitor]::Enter($Captured)
  try { $CaptureBuffer.ToString() } finally { [Threading.Monitor]::Exit($Captured) }
}
function Wait-DetailHeartbeat([string]$Name) {
  $Watch=[Diagnostics.Stopwatch]::StartNew()
  while($true) {
    $Text=Read-ProgressCapture
    if($Text.Contains('[install] '+$Name+': still running')) { return }
    if($Watch.ElapsedMilliseconds -ge 3000) { throw 'progress heartbeat did not arrive' }
    Start-Sleep -Milliseconds 10
  }
}
try {
  Start-InstallProgress 'Prepare client runtime directory'
  Start-InstallProgress 'Protect installation backup directory' -Detail
  $PreviousOwned=$true
  Wait-DetailHeartbeat 'Protect installation backup directory'
  Start-InstallProgress 'Copy management runtime' -Detail
  $ManagementPrepared=$true
  Wait-DetailHeartbeat 'Copy management runtime'
  & $NodePath -e "process.stderr.write('native diagnostic\n'); process.exit($ExitCode)"
  $NativeExit=$LASTEXITCODE
  Start-InstallProgress 'Back up installation state' -Detail
  if($LASTEXITCODE -ne $NativeExit){throw 'detail progress changed native exit status'}
  if($NativeExit -ne 0){throw $OriginalFailure}
  Start-InstallProgress 'Prepare complete client installation'
} catch {
  if($ExitCode -eq 0 -or ![object]::ReferenceEquals($_.Exception.GetBaseException(),$OriginalFailure)){throw}
  $ErrorLabel=$_.Exception.Message
} finally {
  try {
    $InstallProgress.Stop()
    $Stopped=Read-ProgressCapture
    Start-Sleep -Milliseconds 80
    if((Read-ProgressCapture) -cne $Stopped) { throw 'progress timer survived stop' }
  } finally {
    [Console]::SetError($OriginalStderr)
    $OriginalStderr.Write((Read-ProgressCapture))
    $CaptureBuffer.Dispose()
  }
}
[Console]::Error.WriteLine('progress-stopped')
Start-Sleep -Milliseconds 80
[Console]::Out.WriteLine((@{previousOwned=$PreviousOwned;managementPrepared=$ManagementPrepared;stage=$InstallStage;nativeExit=$NativeExit;error=$ErrorLabel}|ConvertTo-Json -Compress))
exit $NativeExit
`)
    for (const code of [0, 23]) {
      const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-NodePath', process.execPath, '-ExitCode', String(code)], { timeout: 15_000 })
        .then(output => ({ ...output, code: 0 }), error => error as { stdout: string; stderr: string; code: number })
      checkpoint.equal(result.code, code, result.stderr)
      checkpoint.deepEqual(JSON.parse(result.stdout.trim()), { previousOwned: true, managementPrepared: true,
        stage: code ? 'Prepare client runtime directory' : 'Prepare complete client installation', nativeExit: code,
        error: code ? 'original native preparation failure' : null })
      const timing = (name: string) => [...result.stderr.matchAll(new RegExp(`\\[install-timing\\] ${name}: elapsed (\\d+)ms`, 'g'))].map(match => Number(match[1]))
      const parent = timing('Prepare client runtime directory')
      checkpoint.equal(parent.length, 1, 'the parent total is not reset for each detail')
      const first = timing('Protect installation backup directory'), second = timing('Copy management runtime'), last = timing('Back up installation state')
      checkpoint.equal(first.length, 1); checkpoint.equal(second.length, 1); checkpoint.equal(last.length, 1)
      checkpoint.ok(first[0]! > 0 && second[0]! > 0)
      checkpoint.ok(parent[0]! >= first[0]! + second[0]! + last[0]!)
      checkpoint.match(result.stderr, /\[install\] Prepare client runtime directory: still running/)
      checkpoint.match(result.stderr, /\[install\] (?:Protect installation backup directory|Copy management runtime): still running/)
      checkpoint.match(result.stderr, /native diagnostic/)
      checkpoint.match(result.stderr, /progress-stopped\r?\n$/, 'neither parent nor detail timer survives stop')
    }
    await writeFile(script, String.raw`$ErrorActionPreference='Stop'
${fastReporter}
Add-Type -TypeDefinition @'
public sealed class ProgressStopFailureWriter : System.IO.TextWriter {
  private readonly System.IO.TextWriter target;
  public readonly System.IO.IOException Failure = new System.IO.IOException("controlled detail output failure");
  public ProgressStopFailureWriter(System.IO.TextWriter target) { this.target = target; }
  public override System.Text.Encoding Encoding { get { return target.Encoding; } }
  public override void Write(char value) { target.Write(value); }
  public override void WriteLine(string value) {
    if (value.StartsWith("[install-timing] child:")) throw Failure;
    target.WriteLine(value);
  }
}
'@
$OriginalStderr=[Console]::Error
$CaptureBuffer=[IO.StringWriter]::new()
[Console]::SetError($CaptureBuffer)
$Captured=[Console]::Error
function Read-ProgressCapture {
  [Threading.Monitor]::Enter($Captured)
  try { $CaptureBuffer.ToString() } finally { [Threading.Monitor]::Exit($Captured) }
}
$Progress=New-Object ICodeInstallProgress
$Writer=[ProgressStopFailureWriter]::new($Captured)
$Caught=$null
try {
  $Progress.Start('parent')
  $Progress.Detail('child')
  # Only the child timing write fails; heartbeats can safely race with arming.
  [Console]::SetError($Writer)
  try { $Progress.Stop() } catch { $Caught=$_.Exception.GetBaseException() }
  [Console]::SetError($Captured)
  if(![object]::ReferenceEquals($Caught,$Writer.Failure)){throw 'detail output failure was replaced or hidden'}
  $Stopped=Read-ProgressCapture
  Start-Sleep -Milliseconds 80
  if((Read-ProgressCapture) -cne $Stopped){throw 'progress survived failed stop output'}
  $Progress.Stop()
  if((Read-ProgressCapture) -cne $Stopped){throw 'failed stop left elapsed state for a second stop'}
  [Console]::Out.WriteLine('original-io-error-preserved-and-progress-stopped')
} finally {
  [Console]::SetError($Captured)
  try { $Progress.Stop() } finally {
    [Console]::SetError($OriginalStderr)
    $CaptureBuffer.Dispose()
  }
}
`)
    const stopped = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { timeout: 15_000 })
    checkpoint.equal(stopped.stdout.trim(), 'original-io-error-preserved-and-progress-stopped')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows launcher preserves native stderr and exit codes under strict PowerShell', { category: 'trace-contract', reason: 'An optional journal diagnostic must not terminate the actual native launcher or hide a nonzero process exit.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-launcher-stderr-'))
  const root = join(directory, '安装 %literal% & root')
  const deploy = join(root, 'app', 'dist', 'deploy')
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  try {
    await mkdir(deploy, { recursive: true })
    await mkdir(join(root, 'runtime'))
    await mkdir(join(root, 'state'))
    const owner = (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim()
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root, platform: 'win32', scope: 'user', owner }))
    await cp(process.execPath, join(root, 'runtime', 'node.exe'))
    for (const file of ['windows-start.ps1', 'windows-job.ps1']) await cp(join('framework/client/installation/src', file), join(deploy, file))
    const selectedDeploy = join(root, 'state', 'selected-installer', 'deploy')
    await mkdir(selectedDeploy, { recursive: true })
    for (const file of ['windows-start.ps1', 'windows-job.ps1']) await cp(join(deploy, file), join(selectedDeploy, file))
    const selections = join(root, 'state', 'launcher-selections')
    await writeFile(join(deploy, 'platform-command.js'), `
      const fs = require('node:fs');
      const [root, component, entry] = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(selections)}, entry + '\\n');
      if (entry === '--pin' && process.env.ICODE_TEST_LAUNCHER_STDERR_PHASE === 'failed-pin') process.exit(17);
      if (entry === '--pin') {
        if (process.env.ICODE_TEST_LAUNCHER_STDERR_PHASE === 'pin') console.error('[trace] controlled selection diagnostic');
        console.log('a'.repeat(64));
      } else if (entry === '--path') {
        if (process.env.ICODE_INSTALLER_SHA256 !== 'a'.repeat(64)) process.exit(18);
        if (process.env.ICODE_TEST_LAUNCHER_STDERR_PHASE === 'path') console.error('[trace] controlled path diagnostic');
        console.log(fs.realpathSync.native(${JSON.stringify(join(selectedDeploy, 'windows-start.ps1'))}));
      }
      else {
        console.error('[trace] controlled journal diagnostic');
        setTimeout(() => { console.log('runner continued after stderr'); process.exit(Number(process.env.ICODE_TEST_RUNNER_EXIT)); }, 50);
      }
    `)
    let invocations = 0
    for (const phase of ['pin', 'path', 'runner']) for (const code of [0, 23]) {
      await writeFile(join(root, 'state', 'client.env'), `ICODE_TEST_RUNNER_EXIT=${code}\n`)
      const selectPhase = `$env:ICODE_INSTALLER_SHA256=''; $env:ICODE_TEST_LAUNCHER_STDERR_PHASE='${phase}'; `
      const command = `${selectPhase}$env:ICODE_INSTALL_ROOT=${quote(root)}; & ${quote(join(deploy, 'windows-start.ps1'))} -Component client-web-gateway; exit $LASTEXITCODE`
      const result = await ps(command).then(value => ({ ...value, code: 0 }), error => error as { code: number; stderr: string })
      if (result.code !== code) console.error('[Windows launcher exit]', result)
      checkpoint.equal(result.code, code, 'only the native exit code decides launcher success')
      if (phase !== 'runner') checkpoint.match(result.stderr ?? '', phase === 'pin' ? /controlled selection diagnostic/ : /controlled path diagnostic/, 'the selection diagnostic must actually be emitted')
      const log = await readFile(join(root, 'logs', 'bootstrap', 'client-web-gateway.log'), 'utf8')
      invocations++
      checkpoint.equal(log.split('controlled journal diagnostic').length - 1, invocations, 'stderr remains in the appended bootstrap log')
      checkpoint.equal(log.split('runner continued after stderr').length - 1, invocations)
      const commands = (await readFile(selections, 'utf8')).trim().split('\n')
      checkpoint.equal(commands.filter(entry => entry === '--pin').length, invocations,
        'redirecting to the selected launcher retains the pin without repeating selection')
      checkpoint.equal(commands.filter(entry => entry === '--path').length, invocations * 2,
        'both launcher entries verify the pinned native path')
    }
    await checkpoint.rejects(ps(`$env:ICODE_INSTALLER_SHA256=''; $env:ICODE_TEST_LAUNCHER_STDERR_PHASE='failed-pin'; $env:ICODE_INSTALL_ROOT=${quote(root)}; & ${quote(join(deploy, 'windows-start.ps1'))} -Component client-web-gateway; exit $LASTEXITCODE`))
    const failedSelectionLog = await readFile(join(root, 'logs/bootstrap/client-web-gateway.log'), 'utf8')
    checkpoint.match(failedSelectionLog, /could not select installer version/)
    checkpoint.equal(failedSelectionLog.split('runner continued after stderr').length - 1, invocations, 'selection failure does not start a runner')
    await checkpoint.rejects(ps(`$env:ICODE_INSTALLER_SHA256='invalid'; $env:ICODE_INSTALL_ROOT=${quote(root)}; & ${quote(join(deploy, 'windows-start.ps1'))} -Component client-web-gateway; exit $LASTEXITCODE`))
    const invalidPinLog = await readFile(join(root, 'logs/bootstrap/client-web-gateway.log'), 'utf8')
    checkpoint.match(invalidPinLog, /could not select installer launcher/)
    checkpoint.equal(invalidPinLog.split('runner continued after stderr').length - 1, invocations, 'an invalid inherited pin must fail before starting a runner')
  } catch (error) {
    console.error('[Windows launcher regression failed]', error)
    const log = join(root, 'logs', 'bootstrap', 'client-web-gateway.log')
    try { console.error('[Windows launcher bootstrap log]', await readFile(log, 'utf8')) }
    catch (diagnosticError) { console.error('[Windows launcher bootstrap log unavailable]', diagnosticError) }
    throw error
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows purge failure keeps the original error and records no success terminal', { category: 'trace-contract', reason: 'Runs the native uninstall script with an isolated root and a controlled deletion failure.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-purge-failure-')))
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const script = resolve('framework/client/installation/src/uninstall.ps1')
  const owner = (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim()
  await mkdir(join(root, 'state'))
  await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root, profile: 'test', platform: 'win32', scope: 'user', owner }))
  const command = `
function Get-ScheduledTask { @() }
function Get-CimInstance { @() }
# This isolated purge fixture must not inspect or delete a real public desktop shortcut.
function Test-Path {
  param([Parameter(Position=0)][string]$Path, [string]$LiteralPath, [string]$PathType)
  $Shortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'iCode Teams Test.lnk'
  if ($LiteralPath -eq $Shortcut -or $Path -eq (${quote(root)} + '\\state\\client-management.json')) { return $false }
  Microsoft.PowerShell.Management\\Test-Path @PSBoundParameters
}
function Remove-Item {
  [CmdletBinding()]
  param([Parameter(ValueFromPipeline=$true)]$InputObject, [string]$LiteralPath, [switch]$Recurse, [switch]$Force)
  process {
    $Target = if ($LiteralPath) { $LiteralPath } elseif ($InputObject) { $InputObject.FullName } else { '' }
    if ($Target.StartsWith(${quote(root)}, [StringComparison]::OrdinalIgnoreCase)) { throw 'controlled purge deletion failure' }
    throw "unexpected Remove-Item target: $Target"
  }
}
& ${quote(script)} -Root ${quote(root)} -Profile test -Purge
`
  try {
    await checkpoint.rejects(ps(command), (error: Error & { stderr?: string }) => {
      checkpoint.match(error.stderr ?? '', /controlled purge deletion failure/)
      checkpoint.doesNotMatch(error.stderr ?? '', /unexpected Remove-Item target/)
      return true
    })
    const files = await readdir(join(root, 'logs', 'operations'))
    checkpoint.equal(files.length, 1)
    const records = (await readFile(join(root, 'logs', 'operations', files[0]!), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    checkpoint.deepEqual(records.map(record => record.name), ['operation.started', 'client.uninstall.purge.started', 'operation.failed', 'client.uninstall'])
    checkpoint.equal(records.at(-1)?.status, 'error')
    checkpoint.equal(records.some(record => record.name === 'operation.completed' || record.status === 'ok' && record.kind === 'span'), false)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows cancelled native commands terminate owned descendants and admit no subsequent command', { category: 'harness', reason: 'The native installation CI exceeded its deadline while its async body continued launching installers. Exercise cancellation with real Windows Job descendants.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-windows-cancel-'))
  const controller = new AbortController()
  const ready = join(root, 'ready.json'), next = join(root, 'next-command')
  const entry = join(root, 'child.cjs')
  await writeFile(entry, `const {spawn}=require('node:child_process'),fs=require('node:fs'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); const tmp=${JSON.stringify(ready + '.tmp')}; fs.writeFileSync(tmp,JSON.stringify([process.pid,child.pid])); fs.renameSync(tmp,${JSON.stringify(ready)}); setInterval(()=>{},1000);`)
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const running = ownedPowerShell(`& ${quote(process.execPath)} ${quote(entry)}; exit $LASTEXITCODE`, 45_000, controller.signal)
  const rejected = checkpoint.rejects(running, { name: 'AbortError' })
  try {
    const deadline = Date.now() + 20_000
    while (!await stat(ready).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false })) {
      if (Date.now() >= deadline) throw new Error('cancellation fixture did not start')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const pids = JSON.parse(await readFile(ready, 'utf8')) as number[]
    controller.abort()
    await rejected
    for (const pid of pids) await checkpoint.rejects(async () => process.kill(pid, 0), { code: 'ESRCH' })
    await checkpoint.rejects(async () => ownedPowerShell(`Set-Content -LiteralPath ${quote(next)} 'unexpected'`, 5_000, controller.signal))
    await checkpoint.rejects(stat(next), { code: 'ENOENT' })
  } finally {
    controller.abort()
    await Promise.allSettled([running, rejected])
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows managed jobs prove detached descendants have drained without touching another job', {
  category: 'harness', reason: 'Use the bundled Win32 job implementation with real detached descendants, distinct job handles and the Windows argv parser.', timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-managed-job-'))
  const entry = join(root, 'launch.cjs')
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const flags = ['with spaces', 'quote"and\\', '', '末尾\\']
  const encodedFlags = Buffer.from(JSON.stringify(flags)).toString('base64')
  try {
    const detached = `const { existsSync, writeFileSync } = require('node:fs'), { spawn } = require('node:child_process');
let checked = false;
setInterval(() => {
  const marker = process.argv[1];
  if (checked || !existsSync(marker + '.seal')) return;
  checked = true;
  try {
    const probe = spawn(process.execPath, ['-e', 'process.exit(0)'], { detached: true, windowsHide: true, stdio: 'ignore' });
    probe.once('spawn', () => writeFileSync(marker + '.admission', 'allowed'));
    probe.once('error', () => writeFileSync(marker + '.admission', 'denied'));
  } catch (error) {
    if (error.syscall !== 'spawn') throw error;
    writeFileSync(marker + '.admission', 'denied');
  }
}, 25);`
    await writeFile(entry, `const { spawn } = require('node:child_process'); const { writeFileSync, renameSync } = require('node:fs');
const [marker, ...args] = process.argv.slice(2);
const child = spawn(process.execPath, ['-e', ${JSON.stringify(detached)}, marker], { detached: true, windowsHide: true, stdio: 'ignore' });
child.once('spawn', () => { writeFileSync(marker + '.tmp', JSON.stringify({ pid: child.pid, args })); renameSync(marker + '.tmp', marker); child.unref(); });`)
    const result = await ownedPowerShell(`
$First=$null; $Second=$null
function Until([scriptblock]$Check) {
  $deadline=[DateTime]::UtcNow.AddSeconds(10)
  while(!(& $Check)){if([DateTime]::UtcNow -ge $deadline){throw 'Job Object did not reach the expected state'}; Start-Sleep -Milliseconds 50}
}
try {
  $One=${quote(join(root, 'one.json'))}; $Two=${quote(join(root, 'two.json'))}
  $Node=${quote(process.execPath)}; $Entry=${quote(entry)}; $Directory=${quote(root)}
  $Flags=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedFlags}')) | ConvertFrom-Json
  $First=[ICodeManagedJob]::Start($Node, [string[]](@($Entry, $One) + $Flags), $Directory)
  $Second=[ICodeManagedJob]::Start($Node, [string[]]@($Entry, $Two), $Directory)
  Until { (Test-Path -LiteralPath $One) -and (Test-Path -LiteralPath $Two) }
  $Left=Get-Content -LiteralPath $One -Raw -Encoding UTF8 | ConvertFrom-Json
  $Right=Get-Content -LiteralPath $Two -Raw -Encoding UTF8 | ConvertFrom-Json
  Until { $First.ActiveProcesses() -eq 1 -and $Second.ActiveProcesses() -eq 1 }
  if (!$First.Owns($Left.pid) -or !$Second.Owns($Right.pid) -or $First.Owns($Right.pid) -or $First.Owns($PID)) { throw 'job did not preserve ownership isolation' }
  $First.Seal()
  [IO.File]::WriteAllText(($One+'.seal'), '')
  Until { (Test-Path -LiteralPath ($One+'.admission')) -and (Get-Item -LiteralPath ($One+'.admission')).Length -gt 0 }
  if ([IO.File]::ReadAllText($One+'.admission') -cne 'denied') { throw 'sealed job could still create new descendants' }
  $First.Drain(10000)
  if ($First.ActiveProcesses() -ne 0) { throw 'drained job still reported active processes' }
  if ($First.Owns($Left.pid)) { throw 'exited process was still reported as a live job member' }
  if (!$Second.Owns($Right.pid)) { throw 'draining a job stopped an unrelated process' }
  $Second.Dispose()
  Until { !(Get-Process -Id $Right.pid -ErrorAction SilentlyContinue) }
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  [Console]::WriteLine((ConvertTo-Json -InputObject @($Left.args) -Compress))
} finally { if ($First) { $First.Dispose() }; if ($Second) { $Second.Dispose() } }
`, 35_000)
    checkpoint.deepEqual(JSON.parse(result.stdout.trim()), flags)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows legacy Job can be captured and drained using the exact launcher identity', {
  category: 'harness', reason: 'Uses the existing anonymous legacy Job, an independently launched owner and a detached descendant to exercise the native migration barrier.', timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-win-legacy-job-')))
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const library = resolve('framework/client/installation/src/windows-job.ps1')
  const entry = join(root, 'legacy.ps1')
  const script = join(root, 'component.cjs')
  const marker = join(root, 'detached.pid')
  try {
    await writeFile(entry, '\ufeff' + `$ErrorActionPreference='Stop'\n. ${literal(library)}\n& ${literal(process.execPath)} ${literal(script)}\nexit $LASTEXITCODE\n`)
    await writeFile(script, `
const child = require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{ detached:true, windowsHide:true, stdio:'ignore' });
child.once('spawn',()=>{const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker + '.tmp')},String(child.pid));fs.renameSync(${JSON.stringify(marker + '.tmp')},${JSON.stringify(marker)});child.unref()});
setInterval(()=>{},1000);
`)
    const native = await ps(`
$ErrorActionPreference='Stop'
. ${literal(library)} -LibraryOnly
$Argument='-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+${literal(entry)}+'"'
$Launcher=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $Argument -PassThru -WindowStyle Hidden
$Job=$null
try {
  $Until=[DateTime]::UtcNow.AddSeconds(15)
  while(!(Test-Path -LiteralPath ${literal(marker)})){
    if($Launcher.HasExited -or [DateTime]::UtcNow -ge $Until){throw 'legacy fixture did not start'}
    Start-Sleep -Milliseconds 50
  }
  $Birth=$Launcher.StartTime.ToUniversalTime().ToFileTimeUtc()
  $Owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $NotOwned=$false
  try { $Unexpected=[ICodeManagedJob]::CaptureLegacy($Launcher.Id,$Birth+1,$Owner); $Unexpected.Dispose() }
  catch { $NotOwned=$_.Exception.GetBaseException().Message -eq 'legacy launcher identity changed' }
  if(!$NotOwned){throw 'legacy Job accepted a different process identity'}
  $Descendant=[int]([IO.File]::ReadAllText(${literal(marker)}))
  $Job=[ICodeManagedJob]::CaptureLegacy($Launcher.Id,$Birth,$Owner)
  if(!$Job.Owns($Launcher.Id) -or !$Job.Owns($Descendant)){throw 'verified Job does not own both fixture processes'}
  $Job.Drain(10000)
  if(!$Launcher.WaitForExit(10000) -or $Job.Owns($Descendant)){throw 'legacy job did not drain'}
  Write-Output 'legacy Job drained'
} finally {
  if($Job){$Job.Dispose()}
  if(!$Launcher.HasExited){$Launcher.Kill(); $Launcher.WaitForExit(5000)|Out-Null}
  $Launcher.Dispose()
}
`, 45_000)
    checkpoint.equal(native.stdout.trim(), 'legacy Job drained')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
})

caseTest('Windows managed service requests graceful shutdown and drains on both stop and parent EOF', {
  category: 'harness', reason: 'Runs the PowerShell entry point, native job and detached child using the same control stream available to the manager.', timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-managed-service-')))
  const script = resolve('framework/client/installation/src/windows-managed-service.ps1')
  const systemPowerShell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
  const ownerSid = stdout.trim()
  const managerBirth = (await ps(`(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().ToFileTimeUtc()`)).stdout.trim()
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  async function waitFor(check: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 10_000
    while (!await check()) {
      if (Date.now() >= deadline) throw new Error('managed service fixture did not reach the expected state')
      await delay(50)
    }
  }
  try {
    for (const mode of ['stop', 'eof']) {
      const instance = join(root, `${mode} instance`)
      const deploy = join(instance, 'app/dist/deploy'), state = join(instance, 'state/runners')
      await mkdir(deploy, { recursive: true }); await mkdir(state, { recursive: true })
      const reservation = randomUUID()
      const receipt = join(instance, 'installation/supervisor/daemon.json')
      await mkdir(join(instance, 'installation/supervisor'), { recursive: true })
      await writeFile(receipt, JSON.stringify({ boot: `${'1'.repeat(32)}:1`, launch: reservation, drained: false }))
      const childScript = join(instance, 'component.cjs')
      await writeFile(join(deploy, 'windows-start.ps1'), '\ufeff' + `param([string]$Component,[switch]$ManagedJob)\nif (!$ManagedJob) { throw 'launcher did not receive its managed job flag' }\n& ${quote(process.execPath)} ${quote(childScript)}\nexit $LASTEXITCODE\n`)
      await writeFile(childScript, `const fs = require('node:fs'), path = require('node:path');
const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
child.once('spawn', () => {
  fs.writeFileSync(path.join(__dirname, 'detached.pid'), String(child.pid));
  fs.writeFileSync(path.join(__dirname, 'state/runners/client-daemon.pid'), String(process.pid));
  child.unref();
});
setInterval(() => {
  if (fs.existsSync(path.join(__dirname, 'state/runners/client-daemon.stop'))) {
    fs.writeFileSync(path.join(__dirname, 'graceful'), 'yes');
    process.exit(0);
  }
}, 25);`)
      const child = spawn(systemPowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-JobLibrary', resolve('framework/client/installation/src/windows-job.ps1'),
        '-Root', instance, '-Owner', ownerSid, '-Component', 'client-daemon', '-Reservation', reservation,
        '-ManagerPid', String(process.pid), '-ManagerBirth', managerBirth], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      const closed = once(child, 'close')
      let output = '', error = ''
      child.stdout.on('data', bytes => { output += bytes })
      child.stderr.on('data', bytes => { error += bytes })
      try {
        await waitFor(() => /^ready [0-9]+/m.test(output) || child.exitCode !== null)
        checkpoint.match(output, /^ready [0-9]+/m, error)
        const pidFile = join(instance, 'detached.pid')
        await waitFor(() => stat(pidFile).then(info => info.size > 0, failure => {
          if (failure.code === 'ENOENT') return false
          throw failure
        }))
        const pid = Number(await readFile(pidFile, 'utf8'))
        child.stdin.write(`owns ${pid}\n`)
        const owns = new RegExp(`^owned ${pid} true`, 'm')
        await waitFor(() => owns.test(output) || child.exitCode !== null)
        checkpoint.match(output, owns, error)
        child.stdin.end(mode === 'stop' ? 'stop\n' : undefined)
        await waitFor(() => child.exitCode !== null)
        const [code] = await closed
        checkpoint.equal(code, 0, error)
        checkpoint.match(output, /^drained/m, error)
        const settledReceipt = JSON.parse(await readFile(receipt, 'utf8'))
        checkpoint.equal(settledReceipt.drained, true)
        checkpoint.equal(settledReceipt.runner?.pid, child.pid)
        checkpoint.equal(await readFile(join(instance, 'graceful'), 'utf8'), 'yes')
        await checkpoint.rejects(async () => process.kill(pid, 0), { code: 'ESRCH' })
      } finally {
        if (child.exitCode === null) child.kill()
        await closed
      }
    }

    const failedInstance = join(root, 'early failure instance')
    const failedReservation = randomUUID()
    const failedReceipt = join(failedInstance, 'installation/supervisor/daemon.json')
    const brokenJobLibrary = join(failedInstance, 'broken-job.ps1')
    await mkdir(join(failedInstance, 'installation/supervisor'), { recursive: true })
    await writeFile(failedReceipt, JSON.stringify({ boot: `${'1'.repeat(32)}:1`, launch: failedReservation, drained: false }))
    await writeFile(brokenJobLibrary, "throw 'simulated JobLibrary failure'\n")
    const failedChild = spawn(systemPowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-JobLibrary', brokenJobLibrary,
      '-Root', failedInstance, '-Owner', ownerSid, '-Component', 'client-daemon', '-Reservation', failedReservation,
      '-ManagerPid', String(process.pid), '-ManagerBirth', managerBirth], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const [failedCode] = await once(failedChild, 'close')
    checkpoint.notEqual(failedCode, 0)
    const failedReceiptData = JSON.parse(await readFile(failedReceipt, 'utf8'))
    checkpoint.equal(failedReceiptData.runner?.pid, failedChild.pid)
    checkpoint.equal(failedReceiptData.drained, true)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows installer pipe verifies the bound user and releases its exclusive listener on EOF', {
  category: 'harness', reason: 'Exercise the exact packaged bridge across independent native processes, including request framing, lock collision and read-only absence.', timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-supervisor-pipe-'))
  try {
    const artifact = JSON.parse(await readFile('dist/components/client-installer/artifact.json', 'utf8'))
    const binary = join(root, 'control-pipe.exe')
    await writeFile(binary, Buffer.from(artifact.files['deploy/win32-x64/control-pipe.exe'], 'base64'))
    const { stdout } = await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
    const owner = stdout.trim(), key = randomBytes(32).toString('hex')
    function start(action: 'serve' | 'request' | 'boot', sid = owner) {
      const child = spawn(binary, [action, key, sid], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], timeout: 12_000 })
      const closed = once(child, 'close')
      let output = '', error = ''
      child.stdout.on('data', bytes => { output += bytes })
      child.stderr.on('data', bytes => { error += bytes })
      return { child, closed, output: () => output, error: () => error }
    }
    const bootReg = (await ps('(Get-ItemPropertyValue -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters" -Name BootId)')).stdout.trim()
    const bootFirst = start('boot')
    const [bootFirstCode] = await bootFirst.closed
    checkpoint.equal(bootFirstCode, 0, bootFirst.error())
    const bootSecond = start('boot')
    const [bootSecondCode] = await bootSecond.closed
    checkpoint.equal(bootSecondCode, 0, bootSecond.error())
    const bootValue = bootFirst.output().trim()
    checkpoint.equal(bootSecond.output().trim(), bootValue)
    checkpoint.match(bootValue, /^[a-f0-9]{32}:[1-9]\d*$/)
    checkpoint.equal(bootValue.endsWith(`:${bootReg}`), true, `expected boot identity ${bootValue} to include BootId ${bootReg}`)
    async function query(sid?: string) {
      const request = start('request', sid)
      request.child.stdin.end('{"version":1,"action":"inspect"}\n')
      const [code] = await request.closed
      return { code, output: request.output(), error: request.error() }
    }
    async function waitForOutput(relay: ReturnType<typeof start>, message: string) {
      const deadline = Date.now() + 5_000
      while (!relay.output().includes(message) && relay.child.exitCode === null && Date.now() < deadline) await delay(25)
      checkpoint.ok(relay.output().includes(message), relay.error())
    }
    checkpoint.equal((await query()).code, 3)
    const relay = start('serve')
    try {
      await waitForOutput(relay, 'ready\n')
      const conflicting = start('serve')
      const [conflictExit] = await conflicting.closed
      checkpoint.equal(conflictExit, 1)
      const rejected = await query('S-1-5-21-1-2-3-1001')
      checkpoint.equal(rejected.code, 1)
      checkpoint.match(rejected.error, /requires the bound Windows user/)
      const requested = query()
      await waitForOutput(relay, '{"version":1,"action":"inspect"}\n')
      relay.child.stdin.write('{"result":true}\n')
      checkpoint.deepEqual(await requested, { code: 0, output: '{"result":true}\n', error: '' })
      relay.child.stdin.end()
      checkpoint.equal((await relay.closed)[0], 0)
      checkpoint.equal((await query()).code, 3)
    } finally {
      if (relay.child.exitCode === null) relay.child.kill()
      await relay.closed
    }

    const deepDir = join(root, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64))
    await mkdir(deepDir, { recursive: true })
    const longLock = join(deepDir, `${'d'.repeat(64)}.lock`)
    checkpoint.ok(longLock.length > 260)
    checkpoint.equal(await windowsFileLockHeld(longLock, { helper: binary }), false)
    await checkpoint.rejects(stat(longLock), { code: 'ENOENT' })
    const releaseNativeLock = await acquireFileLock(longLock, { windowsHelper: binary })
    try {
      checkpoint.equal(await windowsFileLockHeld(longLock, { helper: binary }), true)
      await checkpoint.rejects(acquireFileLock(longLock, { waitMs: 200, windowsHelper: binary }), /client operation lock failed \(75\)/)
    } finally {
      await releaseNativeLock()
    }
    checkpoint.equal(await windowsFileLockHeld(longLock, { helper: binary }), false)
    await checkpoint.rejects(acquireFileLock(join(root, 'no-such-parent', 'x.lock'), { windowsHelper: binary }), /client operation lock failed \(1\)/)
    await checkpoint.rejects(acquireFileLock(longLock, { windowsHelper: join(root, 'missing-control-pipe.exe') }))

    const envChild = spawn(binary, ['read-env'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000 })
    const envClosed = once(envChild, 'close')
    let envStdout = '', envStderr = ''
    envChild.stdout.on('data', bytes => { envStdout += bytes })
    envChild.stderr.on('data', bytes => { envStderr += bytes })
    const [envExit] = await envClosed
    checkpoint.equal(envExit, 0, envStderr)
    const envPayload = JSON.parse(envStdout) as { machine: Array<{ name: string; value: string; kind: string }>; user: Array<{ name: string; value: string; kind: string }>; volatile: Array<{ name: string; value: string; kind: string }> }
    checkpoint.ok(Array.isArray(envPayload.machine) && envPayload.machine.length > 0)
    checkpoint.ok(Array.isArray(envPayload.user))
    checkpoint.ok(Array.isArray(envPayload.volatile))
    checkpoint.ok(envPayload.machine.some(entry => entry.name.toLowerCase() === 'path' && (entry.kind === 'REG_SZ' || entry.kind === 'REG_EXPAND_SZ')))
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows Node supervisor keeps lifecycle ownership through named pipe and manager loss', {
  category: 'harness', reason: 'Runs packaged supervisor code and the bound-SID native Job bridge from a per-user root against real detached processes and listening ports without PowerShell or component-runner wrappers.', timeout: 180_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-win-node-')))
  const { stdout } = await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
  const binding: InstallationBinding = {
    schemaVersion: 1, platform: 'win32', scope: 'user', profile: 'test', instance: 'native-fixture', root,
    owner: stdout.trim(), commandPath: join(root, 'bin/icode-teams.cmd'), serviceDirectory: root, serviceManager: 'node',
  }
  const bytes = await readFile('dist/components/client-installer/artifact.json')
  const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex')
  const program = { sha256: hash(bytes), nodeSha256: hash(await readFile(process.execPath)) }
  const pin = executorDirectory(root, program)
  const adapter = new NodeSupervisorAdapter(binding, current => startNodeSupervisor(current, program))
  const stateDir = join(root, 'state')
  const runnerDirectory = join(stateDir, 'runners')
  const receipt = join(root, 'installation/supervisor/daemon.json')
  let manager: ReturnType<typeof spawn> | undefined
  let managerClosed: Promise<unknown> | undefined
  let managerError = ''
  let testFailure: unknown
  const waitFor = async <T,>(probe: () => Promise<T | undefined>, limit = 30_000) => {
    const deadline = Date.now() + limit
    for (;;) {
      const value = await probe()
      if (value !== undefined) return value
      if (Date.now() >= deadline) throw new Error('Windows Node supervisor fixture timed out')
      await delay(100)
    }
  }
  const readJson = (file: string) => readFile(file, 'utf8').then(value => JSON.parse(value), error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  const marker = join(root, 'ready.json')
  try {
    await secureInstallerDirectory(root, binding.owner)
    await mkdir(pin, { recursive: true })
    for (const [name, contents] of installerProgramFiles(bytes)) {
      const file = join(pin, name)
      await mkdir(join(file, '..'), { recursive: true })
      await writeFile(file, contents)
    }
    await writeFile(join(pin, 'artifact.json'), bytes)
    await cp(process.execPath, join(pin, 'node.exe'))
    await setSupervisorProgram(binding, program)
    await mkdir(join(root, 'runtime'), { recursive: true })
    await cp(process.execPath, join(root, 'runtime/node.exe'))
    await mkdir(runnerDirectory, { recursive: true })
    await writeFile(join(stateDir, 'client-management.json'), JSON.stringify(binding))
    await writeFile(join(stateDir, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_DATA_DIR=${stateDir}\nICODE_PROFILE=test\n`)
    const detached = `const fs=require('node:fs');const server=require('node:net').createServer();server.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,port:server.address().port,pin:process.env.ICODE_INSTALLER_SHA256??null,lockHelper:process.env.ICODE_FILE_LOCK_HELPER??null})));`
    const daemonCode = Buffer.from(`import { spawn } from 'node:child_process';
if (process.env.ICODE_INSTALLER_SHA256) throw new Error('stale installer pin leaked: ' + process.env.ICODE_INSTALLER_SHA256);
const child = spawn(process.execPath, ['-e', ${JSON.stringify(detached)}], { detached: true, windowsHide: true, stdio: 'ignore' });
child.unref();
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);`)
    const references = []
    for (const componentId of clientPlatformIds) {
      const files = Object.fromEntries(clientPlatformFiles[componentId].map(name => [
        name, (name === 'daemon/index.js' ? daemonCode : Buffer.from('export {};')).toString('base64'),
      ]))
      const artifactBytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
      const reference = { componentId, version: '1.0.0', sha256: hash(artifactBytes) }
      await stagePlatformComponent(stateDir, reference, artifactBytes)
      references.push(reference)
    }
    await writePlatformInventory(stateDir, references)
    checkpoint.deepEqual((await adapter.inspect()).map(({ state }) => state), ['stopped', 'stopped'])
    checkpoint.equal(await readJson(receipt), undefined)
    manager = spawn(join(pin, 'node.exe'), [join(pin, 'deploy/user-supervisor.js'), JSON.stringify(binding)],
      { detached: true, windowsHide: true, env: { ...process.env, ICODE_INSTALLER_SHA256: 'e'.repeat(64) }, stdio: ['ignore', 'ignore', 'pipe'] })
    managerClosed = once(manager, 'close')
    manager.stderr?.on('data', chunk => { managerError += chunk })
    await waitFor(async () => {
      if (manager?.exitCode !== null) throw new Error(managerError)
      return querySupervisor(binding, { action: 'inspect' })
    })
    await adapter.start('daemon')
    const first = await waitFor(() => readJson(marker))
    checkpoint.equal(first.pin, null)
    checkpoint.ok(typeof first.lockHelper === 'string' && first.lockHelper.endsWith('control-pipe.exe'))
    checkpoint.equal(await adapter.owns(first.pid), true)
    await adapter.start('daemon')
    checkpoint.equal((await readJson(marker)).pid, first.pid)
    checkpoint.equal((await adapter.inspect())[0]?.state, 'running')
    await checkpoint.rejects(() => querySupervisor(binding, { action: 'shutdown' }), /stop both services/)
    manager.kill()
    await managerClosed
    await waitFor(async () => (await readJson(receipt))?.drained === true ? true : undefined)
    await checkpoint.rejects(async () => process.kill(first.pid, 0), { code: 'ESRCH' })
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(first.port, '127.0.0.1', resolve)
    })
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
    await rm(marker)
    await adapter.start('daemon')
    const second = await waitFor(() => readJson(marker))
    checkpoint.notEqual(second.pid, first.pid)
    checkpoint.equal(await adapter.owns(second.pid), true)
    await adapter.stop('daemon')
    checkpoint.equal((await readJson(receipt)).drained, true)
    await checkpoint.rejects(async () => process.kill(second.pid, 0), { code: 'ESRCH' })
  } catch (error) {
    testFailure = error
    process.stderr.write(`Initial Windows supervisor output: ${managerError}\n`)
    for (const name of ['supervisor.log', 'daemon.log', 'daemon.json']) {
      const content = await readFile(join(root, 'installation/supervisor', name), 'utf8').catch(failure => {
        if (failure.code === 'ENOENT') return '[absent]'
        throw failure
      })
      process.stderr.write(`${name}: ${content}\n`)
    }
    throw error
  } finally {
    if (manager?.exitCode === null && manager.signalCode === null) manager.kill()
    await managerClosed
    try {
      await waitFor(async () => (await readJson(receipt))?.drained === false ? undefined : true)
      await adapter.stop('daemon')
      await querySupervisor(binding, { action: 'shutdown' })
      await waitFor(async () => await querySupervisor(binding, { action: 'inspect' }) === undefined ? true : undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch (error) {
      if (!testFailure) throw error
      throw new AggregateError([testFailure, error], `Could not clean Windows supervisor test root ${root}`)
    }
  }
})

flowTest('Windows installs isolated full clients with real tasks, ACLs, Workers and lifecycle commands', {
  category: 'business',
  caseId: 'dlv-win-native-fresh-install',
  quality: {
    title: 'Windows 原生首次安装、ACL 隔离与生命周期验收',
    summary: '在真实 Windows 主机验证全新隔离安装客户端（含原生任务、私有 ACL、Worker 启动与生命周期命令）。',
    domainKey: 'plat-client',
    relatedDomainKeys: ['mod-framework-client', 'ops-deployment-devices'],
    flowRefs: [{ flowKey: 'product-release-delivery', stepKey: 'install-deploy' }],
    actors: ['user', 'system'],
    steps: [
      '在隔离 Windows 目录执行原生安装脚本并校验启动产物与私有 ACL 绑定',
      '验证 Daemon/Core/Gateway 与业务 Worker 正常就绪并响应健康检查',
      '执行原生生命周期启停与卸载清理命令，确认无残留进程与句柄',
    ],
  },
  timeout: 600_000,
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows service and filesystem environment',
}, async (flow, t) => { await windowsClientInstallScenario(flow, t, 'lifecycle') })

flowTest('PowerShell timer stops on success and failure while preserving native exit status', { category: 'business',  skip: process.platform !== 'win32' && 'requires Windows PowerShell' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-windows-timer-'))
  const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: {
    stopped: { event: 'operation.completed', attributes: { name: 'client.install', exitCode: 0 } },
  } })
  await traced.operation.checkpoint('stopped', async (checkpoint: Assertions) => {
  const source = await readFile('framework/client/installation/src/install.ps1', 'utf8')
  const start = source.indexOf("Add-Type -TypeDefinition @'\npublic sealed class ICodeInstallProgress")
  const end = source.indexOf('try {\nStart-InstallProgress')
  checkpoint.ok(start >= 0 && end > start)
  const helpers = source.slice(start, end)
  for (const code of [0, 23]) {
    const script = `${helpers.replace('15000, 15000', '20, 20')}\n$Root=${JSON.stringify(root)}; Start-InstallTrace; try { Start-InstallProgress 'Fixture slow step'; Start-Sleep -Milliseconds 150; & cmd.exe /c exit ${code}; $code=$LASTEXITCODE } finally { $InstallProgress.Dispose(); Complete-InstallTrace $code }; [Console]::Error.WriteLine('STOPPED'); Start-Sleep -Milliseconds 100; exit $code`
    const result = await exec('powershell.exe', ['-NoProfile', '-Command', script], { timeout: 15_000, env: code === 0 ? traced.env : process.env }).then(value => ({ ...value, code: 0 }), error => error as { stderr: string; code: number })
    checkpoint.equal(result.code, code)
    checkpoint.match(result.stderr, /still running \(elapsed \d+s\)/)
    checkpoint.match(result.stderr, /\[install-timing\] Fixture slow step: elapsed \d+ms/)
    checkpoint.equal((result.stderr.match(/\[install-timing\] Fixture slow step/g) ?? []).length, 1)
    checkpoint.match(result.stderr, /STOPPED\r?\n$/)
  }
  await traced.collect()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
})

caseTest('Windows scheduled launcher passes the bound user token to child and Worker without bypassing private ACLs', { category: 'harness', reason: 'Native Windows security harness runs the production launcher with a controlled child/Worker, independent of unavailable Chrys capture sources.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-user-token-')))
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const deploy = join(root, 'app/dist/deploy')
  const name = `iCode Teams Identity Test ${randomUUID()}`
  const owner = (await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).stdout.trim()
  try {
    await mkdir(deploy, { recursive: true })
    await mkdir(join(root, 'runtime'))
    await mkdir(join(root, 'state'))
    await cp(process.execPath, join(root, 'runtime/node.exe'))
    for (const file of ['windows-start.ps1', 'windows-job.ps1']) await cp(join('framework/client/installation/src', file), join(deploy, file))
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root, platform: 'win32', scope: 'user', owner }))
    await writeFile(join(root, 'state/client.env'), '')
    const owned = join(root, 'owner-only.json'), denied = join(root, 'other-user.json')
    await writeFile(owned, 'owner private data')
    await writeFile(denied, 'must not be read')
    await ps(`$ErrorActionPreference='Stop'; foreach($entry in @(@(${quote(owned)},'${owner}'),@(${quote(denied)},'S-1-5-18'))) { $acl=[Security.AccessControl.FileSecurity]::new(); $acl.SetAccessRuleProtection($true,$false); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($entry[1]),'FullControl','Allow')); [IO.File]::SetAccessControl($entry[0],$acl) }`)
    const resultPath = join(root, 'result.json')
    const workerPath = join(root, 'worker.cjs')
    await writeFile(workerPath, `const {parentPort}=require('node:worker_threads'); const fs=require('node:fs');
      const result={text:fs.readFileSync(${JSON.stringify(owned)},'utf8')};
      try { fs.readFileSync(${JSON.stringify(denied)}); result.denied='unexpected success'; }
      catch(error) { result.denied={code:error.code,syscall:error.syscall,path:error.path}; }
      parentPort.postMessage(result);`)
    const childPath = join(root, 'child.cjs')
    await writeFile(childPath, `const {Worker}=require('node:worker_threads'); const fs=require('node:fs');
      new Worker(${JSON.stringify(workerPath)}).on('message',result=>{ result.pid=process.pid; const tmp=${JSON.stringify(resultPath + '.tmp')}; fs.writeFileSync(tmp,JSON.stringify(result)); fs.renameSync(tmp,${JSON.stringify(resultPath)}); });`)
    await writeFile(join(deploy, 'platform-command.js'), `const path=require('node:path'); const [root,component,entry]=process.argv.slice(2);
      if(entry==='--pin') console.log('a'.repeat(64));
      else if(entry==='--path') console.log(path.join(root,'app/dist/deploy/windows-start.ps1'));
      else { const child=require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(childPath)}],{stdio:'inherit'}); if(child.error) throw child.error; process.exit(child.status ?? 1); }`)
    const launcher = join(deploy, 'windows-start.ps1')
    await ps(`$ErrorActionPreference='Stop'; $action=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Argument ${quote(`-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcher}" -Component client-daemon`)}; $task=Register-ScheduledTask -TaskName '${name}' -Action $action -Principal (New-ScheduledTaskPrincipal -UserId '${owner}' -LogonType Interactive -RunLevel Highest); Start-ScheduledTask -InputObject $task; $deadline=[DateTime]::UtcNow.AddSeconds(20); while(!(Test-Path -LiteralPath ${quote(resultPath)})){if([DateTime]::UtcNow -ge $deadline){$info=Get-ScheduledTaskInfo -TaskName '${name}'; throw ('identity harness timed out; last task result: '+$info.LastTaskResult)}; Start-Sleep -Milliseconds 100}`)
    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    checkpoint.equal(result.text, 'owner private data')
    checkpoint.deepEqual(result.denied, { code: 'EPERM', syscall: 'open', path: denied }, 'Windows denies opening the other identity file even with elevation')
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, root, platform: 'win32', scope: 'user', owner: 'S-1-5-21-1-2-3-1001' }))
    await checkpoint.rejects(ps(`& ${quote(launcher)} -Component client-daemon`), /bound Windows user/)
  } finally {
    await ps(`Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue | ForEach-Object { Stop-ScheduledTask -InputObject $_; Unregister-ScheduledTask -InputObject $_ -Confirm:$false }; if(Test-Path -LiteralPath ${quote(join(root, 'other-user.json'))}) { $acl=[Security.AccessControl.FileSecurity]::new(); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('${owner}'),'FullControl','Allow')); [IO.File]::SetAccessControl(${quote(join(root, 'other-user.json'))},$acl) }`)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

caseTest('Windows runtime marker metadata preserves delete-pending entries and propagates native failures', { category: 'harness',
  reason: 'The native observer must distinguish delete-pending metadata and ACL/I/O failures in an owned Backup-disabled process; an explicit admin counterexample and private script transport preserve that input contract without running client recovery.',
  skip: process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS !== 'true' && 'requires an explicitly isolated Windows service and filesystem environment',
}, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode-runtime-marker-'))
  await withWindowsRuntimeQueryCleanup(async () => {
    const unicode = join(workspace, "脚本 %literal% & '目录")
    await mkdir(unicode)
    const longScript = '# ' + 'x'.repeat(40_000) + "\n$literal='汉'; if([int][char]$literal -ne 0x6c49){throw 'script encoding changed'}; 'transport-ok'"
    checkpoint.equal((await runWindowsRuntimeQueryScript(unicode, longScript, 5_000, t.signal)).stdout.trim(), 'transport-ok')
    checkpoint.deepEqual(await readdir(unicode), [])
    await checkpoint.rejects(runWindowsRuntimeQueryScript(unicode, "[Console]::Error.WriteLine('controlled transport failure'); exit 23", 5_000, t.signal), (error: unknown) => {
      const failure = error as { code?: number; stderr?: string }
      return failure.code === 23 && failure.stderr?.includes('controlled transport failure') === true
    })
    checkpoint.deepEqual(await readdir(unicode), [])
    checkpoint.equal((await runWindowsRuntimeQueryScript(unicode, "& $env:ComSpec /d /c exit 23; 'handled native failure'", 5_000, t.signal)).stdout.trim(), 'handled native failure')
    checkpoint.deepEqual(await readdir(unicode), [])
    await checkpoint.rejects(runWindowsRuntimeQueryScript(unicode, '& $env:ComSpec /d /c exit 23', 5_000, t.signal), (error: unknown) => (error as { code?: number }).code === 1)
    checkpoint.deepEqual(await readdir(unicode), [])
    await rm(unicode, { recursive: true, maxRetries: 5, retryDelay: 200 })
    const result = await verifyWindowsRuntimeQueries(workspace, t.signal, { privilegedCounterexample: true })
    t.diagnostic(JSON.stringify(result))
    const { fileAclGetItemOutcome, deletePendingGetItemOutcome, deletePendingProbe, tokenVerification, ...verified } = result
    checkpoint.ok(['present', 'access-denied'].includes(fileAclGetItemOutcome))
    checkpoint.ok(['access-denied', 'path-not-found'].includes(deletePendingGetItemOutcome))
    checkpoint.equal(tokenVerification.backupDisabled, true)
    checkpoint.equal(tokenVerification.restored, true)
    checkpoint.equal(tokenVerification.privilegedCounterexample, true)
    checkpoint.equal(deletePendingProbe.deletionPrimitive, 'FileDispositionInfo')
    checkpoint.equal(deletePendingProbe.native.DeletePending, true)
    checkpoint.equal(deletePendingProbe.native.AttributesError, 5)
    checkpoint.equal(deletePendingProbe.native.FindSucceeded, true)
    checkpoint.equal(deletePendingProbe.canonical.present, true)
    checkpoint.deepEqual(verified, {
      lineageChecks: 3, exitChecks: 3, taskDisappearance: true, taskPropertyDisappearance: true, markerDisappearance: true,
      taskErrorsPropagated: 4, markerErrorsPropagated: 2, deletePendingKernelVerified: true,
      deletePendingMetadataPresent: true, deletePendingDisappearance: true, missingParentDisappearance: true,
      directoryRejected: true, wildcardRejected: true, aclDenied: true,
      parentAclGetItemDenied: true, fileAclMetadataPresent: true,
    })
  }, async () => { await rm(workspace, { recursive: true, maxRetries: 5, retryDelay: 200 }) })
})
