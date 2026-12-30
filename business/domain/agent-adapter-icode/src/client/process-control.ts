// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readlink, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { ChrysOperationControl, ChrysProcessBlocker } from '../shared/chrys.js'
import { icodeProcessOwner } from './process-ownership.js'
import { runChrysCommand } from './runtime-command.js'

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const utf8 = '[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);$OutputEncoding=[Console]::OutputEncoding;'
const windowsIdentity = `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class IcodeProcessIdentity {
 [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
 [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder name, ref uint length);
 [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr handle, uint code);
 static IntPtr Open(uint pid, uint access) { var handle=OpenProcess(access,false,pid); if(handle==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error()); return handle; }
 static long Created(IntPtr handle) { long c,e,k,u; if(!GetProcessTimes(handle,out c,out e,out k,out u))throw new Win32Exception(Marshal.GetLastWin32Error()); return c; }
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
 [StructLayout(LayoutKind.Sequential)]
 struct BasicInfo { public IntPtr Reserved1,Peb,Reserved2a,Reserved2b,Pid,ParentPid; }
 [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr handle,int kind,out BasicInfo info,int size,out int returned);
 static uint ParentOf(IntPtr handle,uint pid) {
  BasicInfo info; int returned; int size=Marshal.SizeOf(typeof(BasicInfo));
  if(NtQueryInformationProcess(handle,0,out info,size,out returned)!=0 || returned!=size || info.Pid.ToInt64()!=pid)
   throw new Exception("无法确认进程父子关系");
  return checked((uint)info.ParentPid.ToInt64());
 }
 public static uint Parent(uint pid) {
  var handle=OpenProcess(0x1000,false,pid);
  if(handle==IntPtr.Zero){
   var code=Marshal.GetLastWin32Error();
   if(code==87)return 0;
   throw new Win32Exception(code);
  }
  try {return ParentOf(handle,pid);} finally {CloseHandle(handle);}
 }
 static string Owner(IntPtr handle) {
  IntPtr token;
  if(!OpenProcessToken(handle,8,out token))throw new Win32Exception(Marshal.GetLastWin32Error());
  try { using(var owner=new System.Security.Principal.WindowsIdentity(token)){return owner.User.Value;} }
  finally { CloseHandle(token); }
 }
 public static string[] Inspect(uint pid) {
  var handle=Open(pid,0x1000);
  try {
   var name=new StringBuilder(32768); uint length=32768;
   if(!QueryFullProcessImageName(handle,0,name,ref length))throw new Win32Exception(Marshal.GetLastWin32Error());
   return new[]{Created(handle).ToString(System.Globalization.CultureInfo.InvariantCulture),name.ToString(),Owner(handle),ParentOf(handle,pid).ToString()};
  } finally { CloseHandle(handle); }
 }
 public static void End(uint pid,string created,string path) { var handle=Open(pid,0x1001); try {
  var name=new StringBuilder(32768); uint length=32768;
  if(!QueryFullProcessImageName(handle,0,name,ref length))throw new Win32Exception(Marshal.GetLastWin32Error());
  using(var user=System.Security.Principal.WindowsIdentity.GetCurrent()){
   if(!String.Equals(Owner(handle),user.User.Value,StringComparison.Ordinal))throw new Exception("进程所属用户已变化");
  }
  if(Created(handle).ToString(System.Globalization.CultureInfo.InvariantCulture)!=created || !String.Equals(name.ToString(),path,StringComparison.OrdinalIgnoreCase))throw new Exception("进程身份已变化，请重新确认");
  if(!TerminateProcess(handle,1))throw new Win32Exception(Marshal.GetLastWin32Error());
 } finally { CloseHandle(handle); } }
}
'@;
`

export async function windowsIcodeProcesses(entry: string, runtime: string | undefined, execute = runChrysCommand, scope: 'installation' | 'user' = 'installation'): Promise<ChrysProcessBlocker[]> {
  const targets = [resolve(entry), ...(runtime ? [resolve(runtime)] : [])].map(quote).join(',')
  const script = `$ErrorActionPreference='Stop'; ${utf8}
$targets=@(${targets}); $selected=${quote(resolve(entry))}; $scope=${quote(scope)};
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
$all=@(Get-CimInstance Win32_Process); $skip=New-Object 'System.Collections.Generic.HashSet[uint32]'; $id=[uint32]$PID;
while($id -and $skip.Add($id)){ $id=[uint32](($all | Where-Object ProcessId -eq $id | Select-Object -First 1).ParentProcessId) };
function IsTarget([string]$path){if(-not $path){return $false};foreach($root in $targets){if($path -ieq $root -or $path.StartsWith($root.TrimEnd([char]92)+[char]92,[StringComparison]::OrdinalIgnoreCase)){return $true}};return $false}
$candidates=@{};
foreach($p in $all){
 $path=[string]$p.ExecutablePath; $line=[string]$p.CommandLine;
 $named=$p.Name -in @('icode.exe','chrys.exe','chrys-runtime.exe','chrys-runtimew.exe');
 $tokens=@([regex]::Matches($line,'"[^"]*"|[^\\s]+') | ForEach-Object {$_.Value.Trim([char]34,[char]39)});
 $scriptPath=''; if($p.Name -match '^python([0-9.]+)?(\\.exe)?$' -and $tokens.Count -gt 1){$scriptPath=@($tokens | Select-Object -Skip 1 | Where-Object {-not $_.StartsWith('-')} | Select-Object -First 1)[0]};
 $exact=(IsTarget $path) -or (IsTarget $scriptPath); $module=$p.Name -match '^python' -and $tokens.Count -gt 2 -and $tokens[1] -eq '-m' -and $tokens[2] -match '^chrys\\.(cli|app\\.cli|app\\.tui)$';
 if(($named -or $exact -or $module) -and $p.ProcessId -ne $PID){$candidates[[int]$p.ProcessId]=[pscustomobject]@{exact=$exact;named=$named;child=$false}}
};
do{$added=$false;foreach($p in $all){if($p.ProcessId -ne $PID -and -not $candidates.ContainsKey([int]$p.ProcessId) -and $candidates.ContainsKey([int]$p.ParentProcessId) -and -not $skip.Contains([uint32]$p.ParentProcessId)){$candidates[[int]$p.ProcessId]=[pscustomobject]@{exact=$false;named=$false;child=$true};$added=$true}}}while($added);
$rows=@(foreach($p in $all){
 if(-not $candidates.ContainsKey([int]$p.ProcessId)){continue};$candidate=$candidates[[int]$p.ProcessId];$exact=$candidate.exact;$named=$candidate.named;$path=[string]$p.ExecutablePath;
 $owner=''; $problem=''; $created='';
 try{$o=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid;if($o.ReturnValue -ne 0){throw '无法读取进程所属用户'};$owner=[string]$o.Sid}catch{$problem='无法确认进程所属用户：'+$_.Exception.Message};
 if($owner -and $owner -ne $user){continue};
 try{$handle=[Diagnostics.Process]::GetProcessById([int]$p.ProcessId);try{$created=$handle.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()}finally{$handle.Dispose()}}catch{$problem='无法核对进程创建身份：'+$_.Exception.Message};
 $launcher=$p.Name -in @('icode.exe','chrys.exe');
 $verified=$owner -eq $user -and $created -and $path -and ($exact -or $named -or $candidate.child);
 if($skip.Contains([uint32]$p.ProcessId)){$verified=$false;$problem='Teams 的上级进程，必须手动退出'};
 if(-not $verified -and -not $problem){$problem='无法确认该进程的可执行文件或 iCode 归属'};
 [pscustomobject]@{pid=[int]$p.ProcessId;parentPid=[int]$p.ParentProcessId;executable=[string]$p.Name;executablePath=$path;userId=$owner;createdAt=$created;installationEntry=$(if($exact){$selected}elseif($launcher){$path}else{''});reason=$(if($candidate.child){'descendant'}elseif($exact){'launcher'}else{'process-name'});canTerminate=[bool]$verified;protectedReason=$problem}
}); ConvertTo-Json -InputObject $rows -Depth 4 -Compress`
  const result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 20_000, maxOutputBytes: 1024 * 1024, rejectTruncated: true })
  if (result.code !== 0) throw new Error(`iCode 进程检测失败 (${result.code})：${result.output.slice(0, 300)}`)
  const rows: unknown = JSON.parse(result.output)
  if (!Array.isArray(rows) || rows.length > 512) throw new Error('iCode 进程清单无效或超过可处理上限')
  const checked = rows.map((raw): ChrysProcessBlocker => {
    if (!raw || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || !Number.isSafeInteger(raw.parentPid) || typeof raw.executable !== 'string' || typeof raw.canTerminate !== 'boolean'
      || !['launcher', 'process-name', 'descendant'].includes(raw.reason) || ['executablePath', 'userId', 'createdAt', 'installationEntry', 'protectedReason'].some(key => typeof raw[key] !== 'string')) throw new Error('iCode 进程清单字段无效')
    return raw
  })
  const byPid = new Map(checked.map(row => [row.pid, row]))
  return checked.flatMap(row => {
    let current: ChrysProcessBlocker | undefined = row
    const visited = new Set<number>()
    while (current && !visited.has(current.pid)) {
      visited.add(current.pid)
      const owner = icodeProcessOwner(current.pid)
      if (owner?.kind === 'maintenance') return []
      if (owner) {
        if (scope === 'installation' && resolve(owner.entry).toLowerCase() !== resolve(entry).toLowerCase()) return []
        return [{ ...row, installationEntry: owner.entry, sessions: owner.sessions?.() }]
      }
      if (current.installationEntry && !row.installationEntry) row.installationEntry = current.installationEntry
      current = byPid.get(current.parentPid ?? 0)
    }
    if (scope === 'installation' && row.installationEntry && row.installationEntry.toLowerCase() !== resolve(entry).toLowerCase()) return []
    if (!row.installationEntry) return [{ ...row, canTerminate: false, protectedReason: row.protectedReason || '运行时未能关联到具体安装，请手动退出' }]
    return [row]
  })
}

export function parseDarwinProcess(output: string) {
  const match = output.trim().match(/^(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\/.+)$/)
  if (!match) throw new Error('无法核对进程创建时间和路径')
  return { parentPid: Number(match[1]), userId: match[2], createdAt: match[3].replace(/\s+/g, ' '), executablePath: match[4] }
}

async function linuxProcessStat(pid: number) {
  const data = await readFile('/proc/' + pid + '/stat', 'utf8')
  const fields = data.slice(data.lastIndexOf(')') + 2).split(' ')
  const parentPid = Number(fields[1])
  if (!Number.isSafeInteger(parentPid) || parentPid < 0 || !/^\d+$/.test(fields[19])) throw new Error('无法核对进程创建时间和父进程')
  return { parentPid, createdAt: fields[19] }
}

export async function identifyPosixProcess(row: ChrysProcessBlocker): Promise<ChrysProcessBlocker | undefined> {
  try {
    if (process.platform === 'linux') {
      const root = `/proc/${row.pid}`
      const [info, identity, path] = await Promise.all([stat(root), linuxProcessStat(row.pid), readlink(`${root}/exe`)])
      return { ...row, ...identity, userId: String(info.uid), executablePath: path, canTerminate: info.uid === process.getuid!(), ...(info.uid !== process.getuid!() ? { protectedReason: '进程不属于当前用户' } : {}) }
    }
    const value = await runChrysCommand('/bin/ps', ['-ww', '-p', String(row.pid), '-o', 'ppid=', '-o', 'uid=', '-o', 'lstart=', '-o', 'comm='], { env: { LC_ALL: 'C' }, timeoutMs: 5_000, rejectTruncated: true })
    if (value.code !== 0 && !value.output.trim()) return undefined
    if (value.code !== 0) throw new Error('无法核对进程身份')
    const info = parseDarwinProcess(value.output)
    const own = info.userId === String(process.getuid!())
    return { ...row, ...info, canTerminate: own, ...(!own ? { protectedReason: '进程不属于当前用户' } : {}) }
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return { ...row, canTerminate: false, protectedReason: '权限不足，无法核对进程身份' }
    throw error
  }
}

export async function identifySessionProcesses(pids: number[], execute = runChrysCommand): Promise<ChrysProcessBlocker[]> {
  const unique = [...new Set(pids)]
  if (!unique.length) return []
  if (unique.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('原生会话进程编号无效')
  if (process.platform !== 'win32') {
    const ancestors = new Set<number>()
    let pid: number | undefined = process.pid
    while (pid && !ancestors.has(pid)) {
      ancestors.add(pid)
      if (process.platform === 'darwin') {
        const result = await execute('/bin/ps', ['-p', String(pid), '-o', 'ppid='], {timeoutMs:5000,rejectTruncated:true})
        if (result.code !== 0 || !/^\d+$/.test(result.output.trim())) throw new Error('无法确认 Teams 父进程')
        pid = Number(result.output.trim())
      } else {
        const { parentPid } = await linuxProcessStat(pid)
        if (!parentPid && pid !== 1) throw new Error('无法确认 Teams 父进程')
        pid = parentPid
      }
    }
    const rows = await Promise.all(unique.map(async pid => {
      const row = { pid, executable: 'iCode', reason: 'injected' as const }
      try { return await identifyPosixProcess(row) }
      catch (error) { return { ...row, canTerminate: false, protectedReason: error instanceof Error ? error.message : '无法核对进程身份' } }
    }))
    return rows.filter((row): row is ChrysProcessBlocker => Boolean(row)).map(row => ancestors.has(row.pid) ? { ...row, canTerminate: false, protectedReason: '不能结束 Teams 或其父进程' } : row)
  }
  const script = `$ErrorActionPreference='Stop';${utf8}${windowsIdentity}
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
$ancestors=[Collections.Generic.HashSet[int]]::new();$ancestor=${process.pid};
$teamsCreated=[long]([IcodeProcessIdentity]::Inspect($ancestor)[0])
$complete=$true
try {
 while($ancestor -gt 0 -and $ancestors.Add($ancestor)){
  $ancestor=[int][IcodeProcessIdentity]::Parent($ancestor)
 }
} catch {
 $complete=$false
}
$rows=@(foreach($id in @(${unique.join(',')})){
 try {
  $item=[IcodeProcessIdentity]::Inspect($id)
  [pscustomobject]@{pid=$id;parentPid=[int]$item[3];executable=[IO.Path]::GetFileName($item[1]);executablePath=$item[1];userId=$item[2];createdAt=$item[0];reason='injected';canTerminate=[bool]($item[2] -eq $user -and -not $ancestors.Contains($id) -and ($complete -or [long]$item[0] -gt $teamsCreated))}
 }catch{
  [pscustomobject]@{pid=$id;executable='iCode';reason='injected';canTerminate=$false;protectedReason='无法读取进程身份，请在原终端退出'}
 }
});ConvertTo-Json -InputObject $rows -Compress`
  const result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15000, maxOutputBytes: 1024 * 1024, rejectTruncated: true })
  if (result.code !== 0) throw new Error(`无法核对活跃会话进程：${result.output.slice(0, 300)}`)
  const rows: unknown = JSON.parse(result.output)
  if (!Array.isArray(rows) || rows.some(row => !row || !unique.includes(row.pid) || typeof row.canTerminate !== 'boolean' || (row.canTerminate && (typeof row.executablePath !== 'string' || !row.executablePath || !/^\d+$/.test(row.createdAt) || typeof row.userId !== 'string')))) throw new Error('会话进程身份响应无效')
  return rows
}

export async function windowsLauncherInUse(entry: string, execute = runChrysCommand): Promise<boolean> {
  const path = resolve(entry).replaceAll('\\', '\\\\').replaceAll("'", "\\'")
  const script = `$ErrorActionPreference='Stop';${utf8}
$matches=@(Get-CimInstance Win32_Process -Property ProcessId -Filter ${quote("ExecutablePath='" + path + "'")})
[Console]::Write($matches.Count)`
  const result = await execute('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script], {timeoutMs:10000,rejectTruncated:true,maxOutputBytes:1024})
  if (result.code !== 0 || !/^\d+$/.test(result.output.trim())) throw new Error('无法检查启动文件占用')
  return Number(result.output.trim()) > 0
}

function checkConsent(row: ChrysProcessBlocker) {
  if (!row.canTerminate || !row.createdAt || !row.userId || !row.executablePath || !Number.isSafeInteger(row.pid) || row.pid <= 0) throw new Error('进程没有完整的确认身份，不能自动结束')
}

export async function terminateWindowsSessions(rows: ChrysProcessBlocker[], execute = runChrysCommand): Promise<NonNullable<ChrysOperationControl['results']>> {
  const batches: string[][] = []
  for (const row of rows) {
    checkConsent(row)
    const input = Buffer.from(JSON.stringify([row.pid, row.createdAt, row.executablePath])).toString('base64')
    if (input.length > 20000) throw new Error('程序路径过长，无法自动退出')
    if (!batches.length || batches.at(-1)!.join(',').length + input.length > 20000) batches.push([])
    batches.at(-1)!.push(input)
  }
  const results: NonNullable<ChrysOperationControl['results']> = []
  for (const batch of batches) {
    const script = `$ErrorActionPreference='Stop'; ${utf8} ${windowsIdentity}
$rows=@(foreach($encoded in @(${batch.map(quote).join(',')})){
 $item=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
 try {
  [IcodeProcessIdentity]::End($item[0],$item[1],$item[2])
  [pscustomobject]@{pid=$item[0];state='terminated'}
 } catch {
  [pscustomobject]@{pid=$item[0];state='failed';error=$_.Exception.Message}
 }
});ConvertTo-Json -InputObject $rows -Compress`
    const response = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15_000, rejectTruncated: true })
    if (response.code !== 0) throw new Error(`无法确认会话退出结果：${response.output.slice(0, 300)}`)
    const items: unknown = JSON.parse(response.output)
    if (!Array.isArray(items) || items.length !== batch.length) throw new Error('会话退出结果不完整')
    for (const item of items) {
      if (item?.pid !== rows[results.length]?.pid || !['terminated', 'failed'].includes(item.state)) throw new Error('会话退出结果不匹配')
      results.push({ pid:item.pid, state:item.state, ...(item.state === 'failed' ? {error:String(item.error).slice(0,512)} : {}) })
    }
  }
  return results
}

export async function terminateIdentifiedIcodeProcess(row: ChrysProcessBlocker, execute = runChrysCommand): Promise<'exited' | 'terminated'> {
  checkConsent(row)
  if (process.platform === 'win32') {
    const [result] = await terminateWindowsSessions([row], execute)
    if (result.state === 'failed') throw new Error(result.error)
    return result.state
  }
  const current = await identifyPosixProcess(row)
  if (!current) return 'exited'
  if (!current.canTerminate || current.createdAt !== row.createdAt || current.userId !== row.userId || current.executablePath !== row.executablePath) throw new Error('进程身份已变化，请重新确认')
  try { process.kill(row.pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'exited'; throw error }
  return 'terminated'
}

export const processIdentity = (row: ChrysProcessBlocker) => JSON.stringify([row.pid, row.createdAt, row.userId, row.executablePath])
export const processLabel = (row: ChrysProcessBlocker) => `${basename(row.executable)} (${row.pid})`
