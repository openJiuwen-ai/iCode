// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ownedPowerShell } from './windows-command.js'

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const windowsRuntimeTokenFixture = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class RuntimeQueryTokenSnapshot {
  [StructLayout(LayoutKind.Sequential)] public struct Luid {public uint Low; public int High;}
  [StructLayout(LayoutKind.Sequential)] public struct LuidAttributes {public Luid Luid;public uint Attributes;}
  [StructLayout(LayoutKind.Sequential)] private struct Statistics {
    public Luid TokenId, AuthenticationId; public long ExpirationTime;
    public int TokenType, ImpersonationLevel; public uint DynamicCharged, DynamicAvailable, GroupCount, PrivilegeCount; public Luid ModifiedId;
  }
  public sealed class Privilege {public string Name; public uint Attributes; public bool Enabled, EnabledByDefault, UsedForAccess, Removed;}
  public sealed class Token {public string TokenId;public int TokenType;public bool Elevated;public Privilege[] Privileges;}
  public sealed class Snapshot {public uint ProcessId,ThreadId;public bool ThreadTokenPresent;public Token ProcessToken,ThreadToken;}
  [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentThread();
  [DllImport("kernel32.dll")] private static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
  [DllImport("advapi32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool OpenThreadToken(IntPtr thread,uint access,[MarshalAs(UnmanagedType.Bool)]bool openAsSelf,out IntPtr token);
  [DllImport("advapi32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr data,uint size,out uint length);
  [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true,ExactSpelling=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool LookupPrivilegeNameW(string system,ref Luid luid,StringBuilder name,ref uint size);
  private static IntPtr Information(IntPtr token,int kind,out uint size) {
    uint required; bool initial=GetTokenInformation(token,kind,IntPtr.Zero,0,out required);int error=Marshal.GetLastWin32Error();
    if(initial || error!=122 || required<4 || required>65536)throw new Win32Exception(error,"unexpected token information sizing result: "+kind);
    IntPtr data=Marshal.AllocHGlobal((int)required);
    try {if(!GetTokenInformation(token,kind,data,required,out size))throw new Win32Exception(Marshal.GetLastWin32Error(),"token information read failed: "+kind);
      if(size<4 || size>required)throw new InvalidOperationException("invalid token information length");return data;
    } catch {Marshal.FreeHGlobal(data);throw;}
  }
  private static string Name(Luid luid) {
    uint size=0;bool initial=LookupPrivilegeNameW(null,ref luid,null,ref size);int error=Marshal.GetLastWin32Error();
    if(initial || error!=122 || size==0 || size>1024)throw new Win32Exception(error,"unexpected privilege name sizing result");
    StringBuilder name=new StringBuilder((int)size+1);uint capacity=(uint)name.Capacity;
    if(!LookupPrivilegeNameW(null,ref luid,name,ref capacity))throw new Win32Exception(Marshal.GetLastWin32Error(),"privilege name lookup failed");return name.ToString();
  }
  private static Token Read(IntPtr token) {
    uint size;IntPtr data=Information(token,3,out size);Privilege[] privileges;
    try {
      uint count=(uint)Marshal.ReadInt32(data);int stride=Marshal.SizeOf(typeof(LuidAttributes));
      if(count>128 || 4L+(long)count*stride>size)throw new InvalidOperationException("invalid token privilege inventory");
      privileges=new Privilege[count];
      for(int i=0;i<count;i++){LuidAttributes entry=(LuidAttributes)Marshal.PtrToStructure(IntPtr.Add(data,4+i*stride),typeof(LuidAttributes));uint a=entry.Attributes;
        privileges[i]=new Privilege{Name=Name(entry.Luid),Attributes=a,Enabled=(a&2)!=0,EnabledByDefault=(a&1)!=0,UsedForAccess=(a&0x80000000U)!=0,Removed=(a&4)!=0};}
      Array.Sort(privileges,delegate(Privilege a,Privilege b){return StringComparer.Ordinal.Compare(a.Name,b.Name);});
    } finally {Marshal.FreeHGlobal(data);}
    Token result=new Token{Privileges=privileges};data=Information(token,10,out size);
    try {if(size<Marshal.SizeOf(typeof(Statistics)))throw new InvalidOperationException("short token statistics");Statistics stats=(Statistics)Marshal.PtrToStructure(data,typeof(Statistics));result.TokenId=stats.TokenId.High.ToString("X8")+":"+stats.TokenId.Low.ToString("X8");result.TokenType=stats.TokenType;}finally{Marshal.FreeHGlobal(data);}
    data=Marshal.AllocHGlobal(4);
    try {
      if(!GetTokenInformation(token,20,data,4,out size))throw new Win32Exception(Marshal.GetLastWin32Error(),"fixed TOKEN_ELEVATION read failed");
      if(size!=4)throw new InvalidOperationException("invalid fixed token elevation length: "+size);
      result.Elevated=Marshal.ReadInt32(data)!=0;
    } finally {Marshal.FreeHGlobal(data);}
    return result;
  }
  public static Snapshot Capture() {
    Snapshot result=new Snapshot{ProcessId=GetCurrentProcessId(),ThreadId=GetCurrentThreadId()};IntPtr process=IntPtr.Zero,thread=IntPtr.Zero;List<Exception> failures=new List<Exception>();
    try {
      if(!OpenProcessToken(GetCurrentProcess(),8,out process))throw new Win32Exception(Marshal.GetLastWin32Error(),"current process token query open failed");result.ProcessToken=Read(process);
      if(OpenThreadToken(GetCurrentThread(),8,true,out thread)){result.ThreadTokenPresent=true;result.ThreadToken=Read(thread);}else{int error=Marshal.GetLastWin32Error();if(error!=1008)throw new Win32Exception(error,"current thread token query open failed");}
    }catch(Exception error){failures.Add(error);}finally{
      if(thread!=IntPtr.Zero&&!CloseHandle(thread))failures.Add(new Win32Exception(Marshal.GetLastWin32Error(),"thread token close failed"));
      if(process!=IntPtr.Zero&&!CloseHandle(process))failures.Add(new Win32Exception(Marshal.GetLastWin32Error(),"process token close failed"));
    }
    if(failures.Count!=0)throw new AggregateException("token capture failed",failures);return result;
  }
}
'@
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class RuntimeQueryTokenControl {
  [StructLayout(LayoutKind.Sequential)] private struct Luid {public uint Low;public int High;}
  [StructLayout(LayoutKind.Sequential)] private struct OnePrivilege {public uint Count;public Luid Luid;public uint Attributes;}
  [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll",EntryPoint="SetLastError")] private static extern void ClearNativeLastError(uint error);
  [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
  [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true,ExactSpelling=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool LookupPrivilegeValueW(string system,string name,out Luid luid);
  [DllImport("advapi32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool AdjustTokenPrivileges(IntPtr token,[MarshalAs(UnmanagedType.Bool)]bool all,ref OnePrivilege state,uint size,out OnePrivilege previous,out uint returned);
  [DllImport("advapi32.dll",SetLastError=true,EntryPoint="AdjustTokenPrivileges")] [return:MarshalAs(UnmanagedType.Bool)] private static extern bool RestoreTokenPrivileges(IntPtr token,[MarshalAs(UnmanagedType.Bool)]bool all,ref OnePrivilege state,uint size,IntPtr previous,IntPtr returned);
  public sealed class Change {
    private IntPtr token=IntPtr.Zero;private OnePrivilege previous;private bool applied;
    internal Change(bool enabled) {
      if(!OpenProcessToken(GetCurrentProcess(),0x28,out token))throw new Win32Exception(Marshal.GetLastWin32Error(),"current experiment process token adjust open failed");
      List<Exception> failures=new List<Exception>();
      try {
        Luid backup;if(!LookupPrivilegeValueW(null,"SeBackupPrivilege",out backup))throw new Win32Exception(Marshal.GetLastWin32Error(),"SeBackupPrivilege lookup failed");
        OnePrivilege next=new OnePrivilege{Count=1,Luid=backup,Attributes=enabled?2U:0U};uint returned;
        ClearNativeLastError(0);bool success=AdjustTokenPrivileges(token,false,ref next,(uint)Marshal.SizeOf(typeof(OnePrivilege)),out previous,out returned);int error=Marshal.GetLastWin32Error();
        applied=success&&previous.Count==1;
        if(!success||error!=0)throw new Win32Exception(error,"SeBackupPrivilege adjustment failed, including ERROR_NOT_ALL_ASSIGNED");
        if(previous.Count!=1||previous.Luid.Low!=backup.Low||previous.Luid.High!=backup.High||((previous.Attributes&2)!=0)==enabled)throw new InvalidOperationException("adjustment did not capture exactly one changed SeBackupPrivilege");
      }catch(Exception error){failures.Add(error);try{RestoreAndClose();}catch(Exception cleanup){failures.Add(cleanup);}throw new AggregateException("owned token adjustment failed",failures);}
    }
    public void RestoreAndClose() {
      List<Exception> failures=new List<Exception>();
      try {
        if(applied){ClearNativeLastError(0);bool success=RestoreTokenPrivileges(token,false,ref previous,0,IntPtr.Zero,IntPtr.Zero);int error=Marshal.GetLastWin32Error();if(!success||error!=0)throw new Win32Exception(error,"SeBackupPrivilege restoration failed");applied=false;}
      }catch(Exception error){failures.Add(error);}finally{if(token!=IntPtr.Zero){if(!CloseHandle(token))failures.Add(new Win32Exception(Marshal.GetLastWin32Error(),"owned adjustment token close failed"));token=IntPtr.Zero;}}
      if(failures.Count!=0)throw new AggregateException("owned token cleanup failed",failures);
    }
  }
  public static Change SetOwnBackupPrivilege(bool enabled) {return new Change(enabled);}
}
'@
function Add-RuntimeTokenFailure($failures, $failure) {
  $failures.Add($failure.Exception)
  try {[Console]::Error.WriteLine($failure.Exception.ToString())}
  catch {$failures.Add($_.Exception)}
}
function Write-RuntimeTokenEvidence($failures, [string]$stage, $snapshot) {
  try {[Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-token';stage=$stage;snapshot=$snapshot} | ConvertTo-Json -Compress -Depth 8))}
  catch {$failures.Add($_.Exception)}
}
function Assert-RuntimeTokenState($expected, $actual, $backupEnabled) {
  if($expected.ProcessId -ne $actual.ProcessId -or $expected.ProcessToken.TokenId -cne $actual.ProcessToken.TokenId -or $expected.ProcessToken.TokenType -ne $actual.ProcessToken.TokenType -or $expected.ProcessToken.Elevated -ne $actual.ProcessToken.Elevated -or $actual.ThreadTokenPresent){throw 'runtime query token identity or impersonation changed'}
  $left=@($expected.ProcessToken.Privileges);$right=@($actual.ProcessToken.Privileges)
  if($left.Count -ne $right.Count){throw 'runtime query token privilege inventory changed'}
  for($i=0;$i -lt $left.Count;$i++) {
    $a=$left[$i];$b=$right[$i];$enabled=$a.Enabled
    if($null -ne $backupEnabled -and $a.Name -ceq 'SeBackupPrivilege'){$enabled=[bool]$backupEnabled}
    # USED_FOR_ACCESS is a kernel observation bit, retained in raw evidence.
    if($a.Name -cne $b.Name -or $enabled -ne $b.Enabled -or $a.EnabledByDefault -ne $b.EnabledByDefault -or $a.Removed -ne $b.Removed){throw ('unexpected runtime query privilege permission-state difference: '+$a.Name)}
  }
}
`



export const windowsRuntimeQueries = String.raw`
# Read directory-entry metadata directly. Get-Item can return access denied for a
# delete-pending marker even while its directory entry still has valid metadata.
# This observes the entry itself (including file reparse entries), not content
# access or target ACL health. Directory entries with the directory bit are invalid.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
public static class RuntimeMarkerMetadata {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct FindData {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
    public uint SizeHigh, SizeLow, Reserved0, Reserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string FileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateFileName;
  }
  public sealed class Entry {
    public DateTime Modified;
    public ulong Length;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  private static extern IntPtr FindFirstFileW(string path, out FindData data);
  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool FindClose(IntPtr handle);
  public static Entry Read(string path) {
    if (String.IsNullOrEmpty(path) || path.IndexOfAny(new char[] {'*', '?'}) >= 0)
      throw new ArgumentException("runtime marker path must be a nonempty literal path");
    FindData data;
    IntPtr handle = FindFirstFileW(path, out data);
    if (handle == new IntPtr(-1)) {
      int error = Marshal.GetLastWin32Error();
      if (error == 2 || error == 3) return null;
      throw new Win32Exception(error, "runtime marker metadata query failed: " + path);
    }
    try {
      if ((data.Attributes & 16) != 0) throw new IOException("runtime marker is a directory");
      long written = ((long)data.LastWriteTime.dwHighDateTime << 32) | (uint)data.LastWriteTime.dwLowDateTime;
      return new Entry { Modified = DateTime.FromFileTimeUtc(written), Length = ((ulong)data.SizeHigh << 32) | data.SizeLow };
    } finally {
      if (!FindClose(handle)) throw new Win32Exception(Marshal.GetLastWin32Error(), "runtime marker search handle close failed");
    }
  }
}
'@
function Read-RuntimeMarkerMetadata([string]$file) { [RuntimeMarkerMetadata]::Read($file) }
function Select-RuntimeProcesses($inventory, $known, [string]$root, [int]$observerPid) {
  $current=@{}
  foreach($item in $inventory){$current[[int]$item.ProcessId]=$item}
  foreach($item in $inventory){
    if($known.ContainsKey([int]$item.ProcessId) -and $known[[int]$item.ProcessId] -ne $item.CreationDate.ToUniversalTime().Ticks){$known.Remove([int]$item.ProcessId)}
  }
  foreach($item in $inventory){
    if($item.ProcessId -ne $observerPid -and (($item.ExecutablePath -and $item.ExecutablePath.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) -or ($item.CommandLine -and $item.CommandLine.IndexOf($root,[StringComparison]::OrdinalIgnoreCase) -ge 0))){$known[[int]$item.ProcessId]=$item.CreationDate.ToUniversalTime().Ticks}
  }
  do {
    $before=$known.Count
    foreach($item in $inventory){
      # A reused parent PID cannot own children born before that process.
      # An absent historical parent cannot establish a new descendant either.
      $parent=$current[[int]$item.ParentProcessId]
      if($parent -and $known.ContainsKey([int]$parent.ProcessId) -and $item.CreationDate -ge $parent.CreationDate){$known[[int]$item.ProcessId]=$item.CreationDate.ToUniversalTime().Ticks}
    }
  } while($known.Count -ne $before)
  @($inventory | Where-Object {$known.ContainsKey([int]$_.ProcessId)} | Select-Object ProcessId,ParentProcessId,Name,CreationDate,UserModeTime,KernelModeTime)
}
function Read-RuntimeExit($trace, $known) {
  $eventAt=[DateTime]::FromFileTimeUtc([long]$trace.TIME_CREATED)
  $processId=[int]$trace.ProcessID
  # Exit time and a parent PID cannot prove the child's process instance.
  if(!$known.ContainsKey($processId) -or $eventAt.Ticks -lt $known[$processId]){return}
  $createdAt=[DateTime]::new($known[$processId], [DateTimeKind]::Utc)
  $known.Remove($processId)
  [pscustomobject]@{kind='process-exited';at=$eventAt.ToString('o');observedCreatedAt=$createdAt.ToString('o');pid=$processId;parentPid=$trace.ParentProcessID;name=$trace.ProcessName;exitStatus=$trace.ExitStatus}
}
function Read-RuntimeTask($folder, [string]$name) {
  try {
    $task=$folder.GetTask($name)
    # PowerShell's COM adapter turns failed property getters into null. Invoke the
    # native getter explicitly so deletion, permission and RPC HRESULTs survive.
    $values=@{}
    foreach($property in @('Path','State','LastTaskResult','LastRunTime','NumberOfMissedRuns')){
      $values[$property]=$task.GetType().InvokeMember($property,[Reflection.BindingFlags]::GetProperty,$null,$task,$null)
    }
    [pscustomobject]@{name=$name;present=$true;path=$values.Path;state=[int]$values.State;lastTaskResult=$values.LastTaskResult;lastRunTime=$values.LastRunTime.ToUniversalTime().ToString('o');missedRuns=$values.NumberOfMissedRuns}
  } catch {
    $cause=$_.Exception
    while($cause.InnerException){$cause=$cause.InnerException}
    # HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND), from this exact scheduler lookup.
    # Windows PowerShell 5.1 maps this COM HRESULT to FileNotFoundException.
    if($cause.HResult -eq -2147024894 -and ($cause -is [Runtime.InteropServices.COMException] -or $cause -is [IO.FileNotFoundException])){
      [pscustomobject]@{name=$name;present=$false;reason='task-not-found'}
    } else {throw}
  }
}
function Read-RuntimeMarker([string]$file, [string]$component, [string]$kind) {
  $entry=Read-RuntimeMarkerMetadata $file
  if($null -eq $entry){
    [pscustomobject]@{component=$component;kind=$kind;present=$false;reason='file-not-found'}
  } else {
    [pscustomobject]@{component=$component;kind=$kind;present=$true;modified=$entry.Modified.ToString('o');length=$entry.Length}
  }
}
`

export const windowsRuntimeLineageChecks = String.raw`
$testRoot='C:\runtime-query-fixture'
$node=[pscustomobject]@{ProcessId=6328;ParentProcessId=1;Name='node.exe';CreationDate=[DateTime]'2026-10-16T08:22:35Z';ExecutablePath=$testRoot+'\runtime\node.exe';CommandLine=''}
$console=[pscustomobject]@{ProcessId=6168;ParentProcessId=6328;Name='conhost.exe';CreationDate=[DateTime]'2026-10-16T08:22:37.549Z';ExecutablePath='C:\Windows\System32\conhost.exe';CommandLine=''}
$oldChild=[pscustomobject]@{ProcessId=284;ParentProcessId=6168;Name='winlogon.exe';CreationDate=[DateTime]'2026-10-16T08:18:16.545Z';ExecutablePath='C:\Windows\System32\winlogon.exe';CommandLine=''}
$child=[pscustomobject]@{ProcessId=9999;ParentProcessId=6168;Name='cmd.exe';CreationDate=[DateTime]'2026-10-16T08:22:38Z';ExecutablePath='C:\Windows\System32\cmd.exe';CommandLine=''}
$known=@{}
$selected=@(Select-RuntimeProcesses @($oldChild,$child,$console,$node) $known $testRoot 99998)
if($selected.Count -ne 3 -or $known.ContainsKey(284) -or !$known.ContainsKey(9999)){throw 'reused parent PID incorrectly attributed an older child or lost a real descendant'}
$allowedFields=@('ProcessId','ParentProcessId','Name','CreationDate','UserModeTime','KernelModeTime')
foreach($entry in $selected){
  if(@($entry.PSObject.Properties).Count -ne $allowedFields.Count -or @($entry.PSObject.Properties | Where-Object {$_.Name -notin $allowedFields}).Count){throw 'runtime process evidence exposed command arguments or other CIM metadata'}
}
$replacement=[pscustomobject]@{ProcessId=6328;ParentProcessId=1;Name='other.exe';CreationDate=[DateTime]'2026-10-16T08:25:00Z';ExecutablePath='C:\Windows\other.exe';CommandLine=''}
$replacementChild=[pscustomobject]@{ProcessId=7000;ParentProcessId=6328;Name='other-child.exe';CreationDate=[DateTime]'2026-10-16T08:25:01Z';ExecutablePath='C:\Windows\other-child.exe';CommandLine=''}
$known=@{};$known[6328]=$node.CreationDate.ToUniversalTime().Ticks
if(@(Select-RuntimeProcesses @($replacement,$replacementChild) $known $testRoot 99998).Count){throw 'a reused process PID retained old ownership'}
$known=@{};$known[6328]=$node.CreationDate.ToUniversalTime().Ticks
if(@(Select-RuntimeProcesses @($replacementChild) $known $testRoot 99998).Count){throw 'an exited historical parent established a new descendant'}
$lineageChecks=3
$known=@{};$known[6168]=$console.CreationDate.ToUniversalTime().Ticks
$lateOldChildExit=[pscustomobject]@{ProcessID=284;ParentProcessID=6168;ProcessName='winlogon.exe';ExitStatus=0;TIME_CREATED=$console.CreationDate.AddSeconds(2).ToUniversalTime().ToFileTimeUtc()}
if(@(Read-RuntimeExit $lateOldChildExit $known).Count -or !$known.ContainsKey(6168)){throw 'an older unowned child exit was attributed from a reused parent PID'}
$known[9999]=$child.CreationDate.ToUniversalTime().Ticks
$ownedExit=[pscustomobject]@{ProcessID=9999;ParentProcessID=6168;ProcessName='cmd.exe';ExitStatus=23;TIME_CREATED=$child.CreationDate.AddSeconds(1).ToUniversalTime().ToFileTimeUtc()}
$exit=@(Read-RuntimeExit $ownedExit $known)
if($exit.Count -ne 1 -or $exit[0].exitStatus -ne 23 -or $known.ContainsKey(9999) -or @(Read-RuntimeExit $ownedExit $known).Count){throw 'an observed exit was lost or an unobserved reused PID retained ownership'}
$known[9999]=$child.CreationDate.AddSeconds(5).ToUniversalTime().Ticks
if(@(Read-RuntimeExit $ownedExit $known).Count -or !$known.ContainsKey(9999)){throw 'a delayed exit was attributed to a later process instance'}
$exitChecks=3
`

export async function runWindowsRuntimeQueryScript(workspace: string, script: string, timeout: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const directory = await mkdtemp(join(workspace, 'runtime-query-script-'))
  return withWindowsRuntimeQueryCleanup(async () => {
    const entry = join(directory, 'query.ps1')
    await writeFile(entry, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${script}\nif (!$?) { exit 1 }\nexit 0\n`, 'utf8')]), { flag: 'wx', signal })
    signal.throwIfAborted()
    return ownedPowerShell(`. ${quote(entry)}; exit $LASTEXITCODE`, timeout, signal)
  }, async () => { await rm(directory, { recursive: true, maxRetries: 5, retryDelay: 200 }) })
}

export async function verifyWindowsRuntimeQueries(workspace: string, signal: AbortSignal, options: { privilegedCounterexample?: true } = {}) {
  const name = `icode-runtime-query-${process.pid}-${Date.now()}`
  const file = join(workspace, 'query-marker.stop')
  const result = await runWindowsRuntimeQueryScript(workspace, `${windowsRuntimeTokenFixture}
$tokenFailures=[Collections.Generic.List[Exception]]::new()
$tokenBefore=$null;$tokenRestricted=$null;$tokenAfter=$null;$tokenRestored=$null;$tokenChange=$null
$privilegedCounterexample=${options.privilegedCounterexample === true ? '$true' : '$false'}
$counterexampleVerified=$false
try {
  $tokenBefore=[RuntimeQueryTokenSnapshot]::Capture()
  Write-RuntimeTokenEvidence $tokenFailures 'before' $tokenBefore
  if($tokenBefore.ThreadTokenPresent){throw 'runtime query fixture refuses an impersonated thread token'}
  $backup=@($tokenBefore.ProcessToken.Privileges | Where-Object {$_.Name -ceq 'SeBackupPrivilege'})
  if($backup.Count -gt 1){throw 'duplicate assigned SeBackupPrivilege'}
  if($backup.Count -eq 1 -and $backup[0].Enabled){$tokenChange=[RuntimeQueryTokenControl]::SetOwnBackupPrivilege($false)}
  $tokenRestricted=[RuntimeQueryTokenSnapshot]::Capture()
  Write-RuntimeTokenEvidence $tokenFailures 'restricted' $tokenRestricted
  Assert-RuntimeTokenState $tokenBefore $tokenRestricted $false
${windowsRuntimeQueries}
$markerPath=${quote(file)}
$scheduler=New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder=$scheduler.GetFolder('\\')
$name=${quote(name)}
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\cmd.exe" -Argument '/d /c exit 0'
Register-ScheduledTask -TaskName $name -Action $action | Out-Null
try {
  $beforeTask=Read-RuntimeTask $folder $name
  $heldTask=$folder.GetTask($name)
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  $afterTask=Read-RuntimeTask $folder $name
  $staleFolder=[pscustomobject]@{heldTask=$heldTask}
  $staleFolder | Add-Member ScriptMethod GetTask {param($name); return $this.heldTask}
  $afterLookup=Read-RuntimeTask $staleFolder $name
  if(!$beforeTask.present -or $afterTask.present -or $afterTask.reason -ne 'task-not-found'){throw 'task disappearance was not recorded precisely'}
  if($afterLookup.present -or $afterLookup.reason -ne 'task-not-found'){throw 'task deletion between lookup and property read was not recorded precisely'}
} finally {
  @(Get-ScheduledTask | Where-Object {$_.TaskName -eq $name}) | Unregister-ScheduledTask -Confirm:$false
}
[IO.File]::WriteAllText($markerPath, '')
$beforeMarker=Read-RuntimeMarker $markerPath 'test' 'stop'
Remove-Item -LiteralPath $markerPath
$afterMarker=Read-RuntimeMarker $markerPath 'test' 'stop'
if(!$beforeMarker.present -or $afterMarker.present -or $afterMarker.reason -ne 'file-not-found'){throw 'marker disappearance was not recorded precisely'}
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public sealed class RuntimeTaskGetterFailure {
  private readonly int code;
  public RuntimeTaskGetterFailure(int code) { this.code = code; }
  public string Path { get { return "fixture"; } }
  public int State { get { throw new COMException("injected scheduler getter failure", code); } }
}
'@
$taskErrors=0
foreach($code in @(-2147024891,-2147023174)){
  $broken=[pscustomobject]@{failureCode=$code}
  $broken | Add-Member ScriptMethod GetTask {param($name); throw [Runtime.InteropServices.COMException]::new('injected scheduler failure', $this.failureCode)}
  try {Read-RuntimeTask $broken $name | Out-Null; throw 'unexpectedly accepted scheduler failure'}
  catch {
    $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    if($cause -isnot [Runtime.InteropServices.COMException] -or $cause.HResult -ne $code){throw}
    $taskErrors++
  }
  $brokenGetter=[pscustomobject]@{task=[RuntimeTaskGetterFailure]::new($code)}
  $brokenGetter | Add-Member ScriptMethod GetTask {param($name); return $this.task}
  try {Read-RuntimeTask $brokenGetter $name | Out-Null; throw 'unexpectedly accepted scheduler property failure'}
  catch {
    $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    if($cause -isnot [Runtime.InteropServices.COMException] -or $cause.HResult -ne $code){throw}
    $taskErrors++
  }
}
$markerErrors=0
foreach($code in @(5,1117)){
  $propagated=& {
    function Read-RuntimeMarkerMetadata {throw [ComponentModel.Win32Exception]::new($code, 'injected native marker query failure')}
    try {Read-RuntimeMarker $markerPath 'test' 'stop' | Out-Null; throw 'unexpectedly accepted marker access failure'}
    catch {
      $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
      if($cause -isnot [ComponentModel.Win32Exception] -or $cause.NativeErrorCode -ne $code){throw}
      1
    }
  }
  $markerErrors+=$propagated
}
# Keep a DELETE-capable native handle and use classic FileDispositionInfo.
# DeleteFileW removed the directory link on the observed Windows 2025 VM even
# while StandardInfo.DeletePending stayed true; that is a different lifecycle.
# Verify the pending entry independently of PowerShell's error projection.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class RuntimeMarkerDeletionFixture {
  [StructLayout(LayoutKind.Sequential)]
  public struct StandardInfo {
    public long AllocationSize, EndOfFile;
    public uint NumberOfLinks;
    public byte DeletePending, Directory;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct FindData {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
    public uint SizeHigh, SizeLow, Reserved0, Reserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string FileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateFileName;
  }
  public sealed class Probe {
    public bool StandardInfoSucceeded, DeletePending, FindSucceeded;
    public int StandardInfoError, AttributesError, FindError, FindCloseError;
    public uint NumberOfLinks, Attributes;
    public ulong FindLength;
    public string FindModified;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct DispositionInfo { public byte DeleteFile; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref DispositionInfo info, uint size);
  public static SafeFileHandle OpenForDeletion(string path) {
    SafeFileHandle handle = CreateFileW(path, 0x80010000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (handle.IsInvalid) {
      int error = Marshal.GetLastWin32Error();
      handle.Dispose();
      throw new System.ComponentModel.Win32Exception(error, "pending-deletion fixture open failed");
    }
    return handle;
  }
  public static int MarkPending(SafeFileHandle held) {
    DispositionInfo disposition = new DispositionInfo { DeleteFile = 1 };
    bool marked = SetFileInformationByHandle(held, 4, ref disposition, (uint)Marshal.SizeOf(typeof(DispositionInfo)));
    return marked ? 0 : Marshal.GetLastWin32Error();
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out StandardInfo info, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  private static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  private static extern IntPtr FindFirstFileW(string path, out FindData data);
  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool FindClose(IntPtr handle);
  public static Probe Inspect(SafeFileHandle held, string path) {
    Probe probe = new Probe();
    StandardInfo standard;
    probe.StandardInfoSucceeded = GetFileInformationByHandleEx(held, 1, out standard, (uint)Marshal.SizeOf(typeof(StandardInfo)));
    if (!probe.StandardInfoSucceeded) probe.StandardInfoError = Marshal.GetLastWin32Error();
    probe.DeletePending = standard.DeletePending != 0;
    probe.NumberOfLinks = standard.NumberOfLinks;
    probe.Attributes = GetFileAttributesW(path);
    if (probe.Attributes == UInt32.MaxValue) probe.AttributesError = Marshal.GetLastWin32Error();
    FindData data;
    IntPtr search = FindFirstFileW(path, out data);
    probe.FindSucceeded = search != new IntPtr(-1);
    if (!probe.FindSucceeded) probe.FindError = Marshal.GetLastWin32Error();
    else {
      try {
        probe.FindLength = ((ulong)data.SizeHigh << 32) | data.SizeLow;
        long written = ((long)data.LastWriteTime.dwHighDateTime << 32) | (uint)data.LastWriteTime.dwLowDateTime;
        probe.FindModified = DateTime.FromFileTimeUtc(written).ToString("o");
      } finally {
        if (!FindClose(search)) probe.FindCloseError = Marshal.GetLastWin32Error();
      }
    }
    return probe;
  }
}
'@
[IO.File]::WriteAllText($markerPath, 'marker-pending-fixture')
$expected=Get-Item -LiteralPath $markerPath
$expectedLength=$expected.Length
$expectedModified=$expected.LastWriteTimeUtc.ToString('o')
$held=[RuntimeMarkerDeletionFixture]::OpenForDeletion($markerPath)
try {
  $deleteError=[RuntimeMarkerDeletionFixture]::MarkPending($held)
  $deleteRequested=$deleteError -eq 0
  $native=[RuntimeMarkerDeletionFixture]::Inspect($held, $markerPath)
  $oldQueryError=$null
  try {
    $oldEntry=Get-Item -LiteralPath $markerPath -ErrorAction Stop
    $oldQuery=[ordered]@{outcome='metadata';exceptionType=$null;category=$null;fullyQualifiedErrorId=$null}
  } catch {
    $oldQueryError=$_
    $oldQuery=[ordered]@{outcome='error';exceptionType=$_.Exception.GetType().FullName;category=$_.CategoryInfo.Category.ToString();fullyQualifiedErrorId=$_.FullyQualifiedErrorId}
  }
  $canonicalError=$null
  try {
    $pending=Read-RuntimeMarker $markerPath 'test' 'stop'
    $canonical=[ordered]@{outcome='metadata';present=$pending.present;length=$pending.length;modified=$pending.modified}
  } catch {
    $canonicalError=$_
    $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    $canonical=[ordered]@{outcome='error';exceptionType=$cause.GetType().FullName;nativeErrorCode=$(if($cause -is [ComponentModel.Win32Exception]){$cause.NativeErrorCode}else{$null})}
  }
  # Emit fixed diagnostic fields before assertions, including failure paths.
  [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-delete-pending-probe';deletionPrimitive='FileDispositionInfo';deleteRequested=$deleteRequested;deleteError=$deleteError;native=$native;getItem=$oldQuery;canonical=$canonical} | ConvertTo-Json -Compress -Depth 5))
  if(!$deleteRequested){throw [ComponentModel.Win32Exception]::new($deleteError)}
  if(!$native.StandardInfoSucceeded -or !$native.DeletePending -or $native.AttributesError -ne 5 -or !$native.FindSucceeded -or $native.FindCloseError -ne 0 -or $native.FindLength -ne $expectedLength -or $native.FindModified -ne $expectedModified){throw 'fixture did not establish a delete-pending directory entry with intact native metadata'}
  if($canonicalError){throw $canonicalError}
  if(!$pending.present -or $pending.length -ne $expectedLength -or $pending.modified -ne $expectedModified){throw 'delete-pending marker metadata was lost or changed'}
  if(!$oldQueryError){throw 'original Get-Item unexpectedly retained delete-pending marker metadata'}
  if($oldQuery.exceptionType -eq 'System.UnauthorizedAccessException' -and $oldQuery.category -eq 'PermissionDenied' -and $oldQuery.fullyQualifiedErrorId -eq 'ItemExistsUnauthorizedAccessError,Microsoft.PowerShell.Commands.GetItemCommand'){
    $oldQueryOutcome='access-denied'
  } elseif($oldQuery.exceptionType -eq 'System.Management.Automation.ItemNotFoundException' -and $oldQuery.category -eq 'ObjectNotFound' -and $oldQuery.fullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand'){
    $oldQueryOutcome='path-not-found'
  } else {throw $oldQueryError}
} finally {$held.Dispose()}
$deleted=Read-RuntimeMarker $markerPath 'test' 'stop'
$missingParent=Read-RuntimeMarker (Join-Path ($markerPath+'-missing-parent') 'marker.pid') 'test' 'pid'
if($deleted.present -or $missingParent.present -or $deleted.reason -ne 'file-not-found' -or $missingParent.reason -ne 'file-not-found'){throw 'file or parent disappearance was not recorded precisely'}
$blocked=$markerPath+'-restricted'
$directory=$markerPath+'-directory'
[IO.Directory]::CreateDirectory($directory) | Out-Null
try {
  try {Read-RuntimeMarker $directory 'test' 'pid' | Out-Null; throw 'unexpectedly accepted a directory marker'}
  catch {
    $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    if($cause -isnot [IO.IOException] -or $cause.Message -ne 'runtime marker is a directory'){throw}
  }
  try {Read-RuntimeMarker ($markerPath+'*') 'test' 'pid' | Out-Null; throw 'unexpectedly accepted a wildcard marker'}
  catch {
    $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    if($cause -isnot [ArgumentException] -or $cause.Message -notlike 'runtime marker path must be a nonempty literal path*'){throw}
  }
} finally {[IO.Directory]::Delete($directory)}
function Read-RuntimeAclDescriptor($security) {
  $raw=[Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(), 0)
  if($raw.DiscretionaryAcl.Count -gt 128){throw 'fixture DACL diagnostic exceeds 128 ACEs'}
  $aces=@(foreach($ace in $raw.DiscretionaryAcl){
    if($ace -isnot [Security.AccessControl.KnownAce]){throw 'fixture DACL diagnostic encountered an unsupported ACE'}
    [ordered]@{type=$ace.AceType.ToString();flags=$ace.AceFlags.ToString();accessMask=$ace.AccessMask;sid=$ace.SecurityIdentifier.Value}
  })
  [ordered]@{accessSddl=$security.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access);protected=$security.AreAccessRulesProtected;canonical=$security.AreAccessRulesCanonical;controlFlags=[int]$raw.ControlFlags;controlFlagNames=$raw.ControlFlags.ToString();aces=$aces}
}
function Assert-RuntimeAclInitialization($before, $after, [string]$stage) {
  $original=[Security.AccessControl.RawSecurityDescriptor]::new($before.GetSecurityDescriptorBinaryForm(), 0)
  $initialized=[Security.AccessControl.RawSecurityDescriptor]::new($after.GetSecurityDescriptorBinaryForm(), 0)
  $originalBytes=[byte[]]::new($original.DiscretionaryAcl.BinaryLength)
  $initializedBytes=[byte[]]::new($initialized.DiscretionaryAcl.BinaryLength)
  $original.DiscretionaryAcl.GetBinaryForm($originalBytes, 0)
  $initialized.DiscretionaryAcl.GetBinaryForm($initializedBytes, 0)
  [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-baseline';stage=$stage;original=(Read-RuntimeAclDescriptor $before);initialized=(Read-RuntimeAclDescriptor $after)} | ConvertTo-Json -Compress -Depth 6))
  if([Convert]::ToBase64String($originalBytes) -cne [Convert]::ToBase64String($initializedBytes) -or $before.AreAccessRulesProtected -ne $after.AreAccessRulesProtected -or $before.AreAccessRulesCanonical -ne $after.AreAccessRulesCanonical){throw 'fixture DACL initialization changed permissions or protection'}
}
function Add-RuntimeAclFailure($failures, [string]$stage, $failure) {
  $failures.Add($failure.Exception)
  try {
    $cause=$failure.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-failure';stage=$stage;exceptionType=$cause.GetType().FullName;category=$failure.CategoryInfo.Category.ToString();fullyQualifiedErrorId=$failure.FullyQualifiedErrorId;message=$cause.Message} | ConvertTo-Json -Compress))
  } catch {$failures.Add($_.Exception)}
}
# Denying a file's READ_ATTRIBUTES is distinct from denying its parent lookup.
# Enumeration observes the directory entry; it does not certify file access.
[IO.File]::WriteAllText($markerPath, 'file-acl-fixture')
# Establish the persisted inheritance model before capturing the restoration baseline.
# Windows security setters can add AutoInherited even when ACEs do not change.
$fileAclInitial=[IO.File]::GetAccessControl($markerPath)
$initialize=[Security.AccessControl.FileSecurity]::new()
$initialize.SetSecurityDescriptorBinaryForm($fileAclInitial.GetSecurityDescriptorBinaryForm(), [Security.AccessControl.AccessControlSections]::Access)
[IO.File]::SetAccessControl($markerPath, $initialize)
$fileAclOriginal=[IO.File]::GetAccessControl($markerPath)
Assert-RuntimeAclInitialization $fileAclInitial $fileAclOriginal 'file'
$fileAclSnapshot=$fileAclOriginal.GetSecurityDescriptorBinaryForm()
$fileAclSddl=$fileAclOriginal.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
$fileAclFailures=[Collections.Generic.List[Exception]]::new()
$fileAclRestricted=[IO.File]::GetAccessControl($markerPath)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$fileRule=[Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::ReadAttributes, [Security.AccessControl.AccessControlType]::Deny)
$fileAclRestricted.AddAccessRule($fileRule)
$fileAclGetItemOutcome='present'
try {
  [IO.File]::SetAccessControl($markerPath, $fileAclRestricted)
  try {Get-Item -LiteralPath $markerPath -ErrorAction Stop | Out-Null}
  catch {
    if($_.Exception -isnot [UnauthorizedAccessException] -or $_.CategoryInfo.Category -ne 'PermissionDenied'){throw}
    $fileAclGetItemOutcome='access-denied'
  }
  $fileAclMetadata=Read-RuntimeMarker $markerPath 'test' 'stop'
  if(!$fileAclMetadata.present -or $fileAclMetadata.length -ne 16){throw 'parent-readable file ACL fixture lost directory-entry metadata'}
} catch {Add-RuntimeAclFailure $fileAclFailures 'file-verify' $_}
finally {
  try {
    # Framework persists only modified sections; a read-only snapshot is not dirty.
    $restore=[Security.AccessControl.FileSecurity]::new()
    $restore.SetSecurityDescriptorBinaryForm($fileAclSnapshot, [Security.AccessControl.AccessControlSections]::Access)
    [IO.File]::SetAccessControl($markerPath, $restore)
    $restored=[IO.File]::GetAccessControl($markerPath)
    [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-restoration';stage='file';original=(Read-RuntimeAclDescriptor $fileAclOriginal);restored=(Read-RuntimeAclDescriptor $restored)} | ConvertTo-Json -Compress -Depth 6))
    if($restored.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -cne $fileAclSddl){throw 'file fixture DACL was not restored exactly'}
  } catch {Add-RuntimeAclFailure $fileAclFailures 'file-restore' $_}
  try {[IO.File]::Delete($markerPath)} catch {Add-RuntimeAclFailure $fileAclFailures 'file-cleanup' $_}
}
# The independent parent fixture still runs so both restoration differences are retained.
[IO.Directory]::CreateDirectory($blocked) | Out-Null
$blockedMarker=Join-Path $blocked 'marker.pid'
[IO.File]::WriteAllText($blockedMarker, 'restricted')
$blockedExpected=Read-RuntimeMarker $blockedMarker 'test' 'pid'
$initialAcl=[IO.Directory]::GetAccessControl($blocked)
$initialize=[Security.AccessControl.DirectorySecurity]::new()
$initialize.SetSecurityDescriptorBinaryForm($initialAcl.GetSecurityDescriptorBinaryForm(), [Security.AccessControl.AccessControlSections]::Access)
[IO.Directory]::SetAccessControl($blocked, $initialize)
$originalAcl=[IO.Directory]::GetAccessControl($blocked)
Assert-RuntimeAclInitialization $initialAcl $originalAcl 'parent'
$parentAclSnapshot=$originalAcl.GetSecurityDescriptorBinaryForm()
$parentAclSddl=$originalAcl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
$parentAclFailures=[Collections.Generic.List[Exception]]::new()
$restrictedAcl=[IO.Directory]::GetAccessControl($blocked)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::ReadAndExecute, ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit), [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Deny)
$restrictedAcl.AddAccessRule($rule)
$aclDenied=$false
try {
  [IO.Directory]::SetAccessControl($blocked, $restrictedAcl)
  if($privilegedCounterexample) {
    $enabledChange=$null
    try {
      if($backup.Count -ne 1 -or $backup[0].Removed){throw 'native admin counterexample requires assigned SeBackupPrivilege'}
      $enabledChange=[RuntimeQueryTokenControl]::SetOwnBackupPrivilege($true)
      $tokenEnabled=[RuntimeQueryTokenSnapshot]::Capture()
      Write-RuntimeTokenEvidence $parentAclFailures 'counterexample-enabled' $tokenEnabled
      Assert-RuntimeTokenState $tokenRestricted $tokenEnabled $true
      $privilegedOld=Get-Item -LiteralPath $blockedMarker -ErrorAction Stop
      $privilegedEntry=Read-RuntimeMarker $blockedMarker 'test' 'pid'
      if(!$privilegedEntry.present -or $privilegedEntry.length -ne $blockedExpected.length -or $privilegedEntry.modified -cne $blockedExpected.modified -or $privilegedOld.Length -ne $blockedExpected.length){throw 'assigned Backup privilege did not demonstrate the controlled metadata counterexample'}
      $counterexampleVerified=$true
      [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-privileged-counterexample';oldGetItem='metadata';canonical=$privilegedEntry;scope='explicit assigned privilege in this owned admin test process only'} | ConvertTo-Json -Compress -Depth 5))
    } catch {Add-RuntimeAclFailure $parentAclFailures 'privileged-counterexample' $_}
    finally {
      if($null -ne $enabledChange){try{$enabledChange.RestoreAndClose()}catch{Add-RuntimeAclFailure $parentAclFailures 'counterexample-token-restore' $_}}
      try {
        $tokenCounterRestored=[RuntimeQueryTokenSnapshot]::Capture()
        Write-RuntimeTokenEvidence $parentAclFailures 'counterexample-restricted' $tokenCounterRestored
        Assert-RuntimeTokenState $tokenRestricted $tokenCounterRestored $null
      } catch {Add-RuntimeAclFailure $parentAclFailures 'counterexample-token-state' $_}
    }
  }
  $parentAclGetItemDenied=$false; $oldFailure=$null; $oldResult=[ordered]@{outcome='metadata'}
  try {Get-Item -LiteralPath $blockedMarker -ErrorAction Stop | Out-Null}
  catch {
    $oldFailure=$_
    $parentAclGetItemDenied=$_.Exception -is [UnauthorizedAccessException] -and $_.CategoryInfo.Category -eq 'PermissionDenied'
    $oldResult=[ordered]@{outcome='error';exceptionType=$_.Exception.GetType().FullName;category=$_.CategoryInfo.Category.ToString();fullyQualifiedErrorId=$_.FullyQualifiedErrorId}
  }
  $queryFailure=$null; $queryResult=$null
  try {$entry=Read-RuntimeMarker $blockedMarker 'test' 'pid'; $queryResult=[ordered]@{outcome='metadata';present=$entry.present;length=$entry.length;modified=$entry.modified}}
  catch {
    $queryFailure=$_; $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}
    $aclDenied=$cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 5
    $queryResult=[ordered]@{outcome='error';exceptionType=$cause.GetType().FullName;nativeError=$cause.NativeErrorCode}
  }
  try {
    [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-restricted';sid=$sid.Value;parentPath=$blocked;childPath=$blockedMarker;parent=(Read-RuntimeAclDescriptor ([IO.Directory]::GetAccessControl($blocked)));child=(Read-RuntimeAclDescriptor ([IO.File]::GetAccessControl($blockedMarker)))} | ConvertTo-Json -Compress -Depth 6))
  } catch {Add-RuntimeAclFailure $parentAclFailures 'parent-diagnostic' $_}
  try {
    if($oldFailure -and !$parentAclGetItemDenied){throw $oldFailure}
    if(!$parentAclGetItemDenied){throw 'parent ACL fixture did not deny the original Get-Item query'}
  } catch {Add-RuntimeAclFailure $parentAclFailures 'parent-old-query' $_}
  try {
    if($queryFailure -and !$aclDenied){throw $queryFailure}
    if(!$aclDenied){throw 'unexpectedly accepted ACL-protected marker metadata'}
  } catch {Add-RuntimeAclFailure $parentAclFailures 'parent-canonical-query' $_}
  try {
    [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-queries';sid=$sid.Value;getItem=$oldResult;canonical=$queryResult} | ConvertTo-Json -Compress -Depth 4))
  } catch {Add-RuntimeAclFailure $parentAclFailures 'parent-query-diagnostic' $_}
} catch {Add-RuntimeAclFailure $parentAclFailures 'parent-verify' $_}
finally {
  try {
    $restore=[Security.AccessControl.DirectorySecurity]::new()
    $restore.SetSecurityDescriptorBinaryForm($parentAclSnapshot, [Security.AccessControl.AccessControlSections]::Access)
    [IO.Directory]::SetAccessControl($blocked, $restore)
    $restored=[IO.Directory]::GetAccessControl($blocked)
    [Console]::Error.WriteLine(([ordered]@{kind='runtime-marker-acl-restoration';stage='parent';original=(Read-RuntimeAclDescriptor $originalAcl);restored=(Read-RuntimeAclDescriptor $restored)} | ConvertTo-Json -Compress -Depth 6))
    if($restored.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -cne $parentAclSddl){throw 'parent fixture DACL was not restored exactly'}
  } catch {Add-RuntimeAclFailure $parentAclFailures 'parent-restore' $_}
  try {Remove-Item -LiteralPath $blocked -Recurse} catch {Add-RuntimeAclFailure $parentAclFailures 'parent-cleanup' $_}
}
$aclFailures=[Collections.Generic.List[Exception]]::new()
$aclFailures.AddRange($fileAclFailures)
$aclFailures.AddRange($parentAclFailures)
if($aclFailures.Count){throw [AggregateException]::new('runtime marker ACL fixtures failed', $aclFailures)}
${windowsRuntimeLineageChecks}
$verification=[pscustomobject]@{lineageChecks=$lineageChecks;exitChecks=$exitChecks;taskDisappearance=(!$afterTask.present);taskPropertyDisappearance=(!$afterLookup.present);markerDisappearance=(!$afterMarker.present);taskErrorsPropagated=$taskErrors;markerErrorsPropagated=$markerErrors;deletePendingGetItemOutcome=$oldQueryOutcome;deletePendingKernelVerified=$true;deletePendingMetadataPresent=$pending.present;deletePendingDisappearance=(!$deleted.present);missingParentDisappearance=(!$missingParent.present);directoryRejected=$true;wildcardRejected=$true;aclDenied=$aclDenied;parentAclGetItemDenied=$parentAclGetItemDenied;fileAclGetItemOutcome=$fileAclGetItemOutcome;fileAclMetadataPresent=$fileAclMetadata.present;deletePendingProbe=[ordered]@{deletionPrimitive='FileDispositionInfo';native=$native;getItem=$oldQuery;canonical=$canonical}}
} catch {Add-RuntimeTokenFailure $tokenFailures $_}
finally {
  try {
    $tokenAfter=[RuntimeQueryTokenSnapshot]::Capture()
    Write-RuntimeTokenEvidence $tokenFailures 'after' $tokenAfter
    if($null -ne $tokenRestricted){Assert-RuntimeTokenState $tokenRestricted $tokenAfter $null}
  } catch {Add-RuntimeTokenFailure $tokenFailures $_}
  if($null -ne $tokenChange){try{$tokenChange.RestoreAndClose()}catch{Add-RuntimeTokenFailure $tokenFailures $_}}
  try {
    $tokenRestored=[RuntimeQueryTokenSnapshot]::Capture()
    Write-RuntimeTokenEvidence $tokenFailures 'restored' $tokenRestored
    if($null -ne $tokenBefore){Assert-RuntimeTokenState $tokenBefore $tokenRestored $null}
  } catch {Add-RuntimeTokenFailure $tokenFailures $_}
}
if($tokenFailures.Count){throw [AggregateException]::new('runtime query fixture or token restoration failed', $tokenFailures)}
$verification | Add-Member NoteProperty tokenVerification ([ordered]@{backupDisabled=$true;restored=$true;privilegedCounterexample=$counterexampleVerified;before=$tokenBefore;restricted=$tokenRestricted;after=$tokenAfter;restoredSnapshot=$tokenRestored})
$verification | ConvertTo-Json -Compress -Depth 9`, 30_000, signal)
  for (const line of result.stderr.split(/\r?\n/)) {
    if (/^\{"kind":"runtime-marker-(?:acl-(?:restricted|queries)|token|privileged-counterexample)",/.test(line)) console.error(line)
  }
  return JSON.parse(result.stdout) as { lineageChecks: number; exitChecks: number; taskDisappearance: boolean; taskPropertyDisappearance: boolean; markerDisappearance: boolean; taskErrorsPropagated: number; markerErrorsPropagated: number; deletePendingGetItemOutcome: 'access-denied' | 'path-not-found'; deletePendingKernelVerified: boolean; deletePendingMetadataPresent: boolean; deletePendingDisappearance: boolean; missingParentDisappearance: boolean; directoryRejected: boolean; wildcardRejected: boolean; aclDenied: boolean; parentAclGetItemDenied: boolean; fileAclGetItemOutcome: 'present' | 'access-denied'; fileAclMetadataPresent: boolean; tokenVerification: { backupDisabled: boolean; restored: boolean; privilegedCounterexample: boolean; before: Record<string, unknown>; restricted: Record<string, unknown>; after: Record<string, unknown>; restoredSnapshot: Record<string, unknown> }; deletePendingProbe: { deletionPrimitive: 'FileDispositionInfo'; native: Record<string, unknown>; getItem: Record<string, string>; canonical: Record<string, unknown> } }
}

export async function withWindowsRuntimeQueryCleanup<T>(verify: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  const failures: unknown[] = []
  let value!: T
  try { value = await verify() } catch (error) { failures.push(error) }
  try { await cleanup() } catch (error) { failures.push(error) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Windows runtime query verification and cleanup failed')
  return value
}
